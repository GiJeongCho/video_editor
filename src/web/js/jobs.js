// Background jobs (exports and other long work): a panel with progress,
// time left, cancel, and "show in folder" when an export is done.

import {$, app, button, element, getJson, pixelBox, post} from "./util.js";
import {outputSize, state, toEdit, total} from "./model.js";
import {captionOverlay, captionSegments, drawOverlay} from "./text.js";

const watched = new Map();  // job id -> {job, onDone}
let polling = 0;

function duration(seconds) {
  if (seconds === null || seconds === undefined) return "";
  const whole = Math.max(0, Math.round(seconds));
  return whole >= 60 ? `${Math.floor(whole / 60)}분 ${whole % 60}초` : `${whole}초`;
}

function renderJobs() {
  const panel = $("jobs");
  panel.replaceChildren();
  for (const {job} of watched.values()) {
    const percent = Math.round(job.progress * 100);
    const running = job.state === "running" || job.state === "queued";
    const label = {queued: "기다리는 중", running: `${percent}%` + (job.eta !== null ? ` · 남은 시간 ${duration(job.eta)}` : ""),
                   done: `완료 · ${duration(job.elapsed)}`, failed: "실패", cancelled: "취소됨"}[job.state];
    const bar = element("div", {className: "bar"}, element("span", {style: `width:${job.state === "done" ? 100 : percent}%`}));
    const controls = element("div", {className: "job-actions"});
    if (running) controls.append(button("취소", () => post(`/api/jobs/${job.id}/cancel`, {}).catch(() => {})));
    if (job.state === "done" && job.result?.path) {
      controls.append(button("폴더 열기", () => post("/api/reveal", {job: job.id}).catch(error => app.setStatus(error.message))));
    }
    if (!running) controls.append(button("닫기", () => { watched.delete(job.id); renderJobs(); }));
    panel.append(element("div", {className: `job ${job.state}`},
                         element("div", {className: "job-title", textContent: job.title}),
                         bar,
                         element("div", {className: "job-state", textContent: job.error || label}),
                         controls));
  }
  panel.hidden = watched.size === 0;
}

async function poll() {
  const active = [...watched.values()].filter(({job}) => job.state === "queued" || job.state === "running");
  for (const entry of active) {
    try {
      entry.job = await getJson(`/api/jobs/${entry.job.id}`);
    } catch {
      continue;
    }
    notifyFinished(entry);
  }
  renderJobs();
  polling = active.length ? setTimeout(poll, 400) : 0;
}

export function watchJob(job, handlers = {}) {
  const entry = {job, ...handlers};
  watched.set(job.id, entry);
  renderJobs();
  if (!notifyFinished(entry) && !polling) polling = setTimeout(poll, 300);
}

function notifyFinished(entry) {
  const {job} = entry;
  if (job.state === "done") entry.onDone?.(job);
  else if (job.state === "failed") entry.onFail?.(job);
  else if (job.state === "cancelled") entry.onCancel?.(job);
  else return false;
  return true;
}

// The edit as the export takes it: captions and shapes drawn as pictures.
async function exportProject() {
  const edit = structuredClone(toEdit()), size = outputSize();
  const {style, items} = edit.subtitles;
  const captions = edit.tracks.captionsHidden ? [] : captionSegments(items, total());
  const effects = edit.tracks.effectsHidden ? [] : edit.overlays;
  const overlays = [], captionImages = [];
  for (const item of effects) {
    if (item.type !== "text" && item.type !== "shape") {
      overlays.push(item);
      continue;
    }
    const picture = await uploadDrawing(drawOverlay(item, size));
    const {start, end, x, y, w, h, opacity, fadeIn, fadeOut, blend, keys, ease} = item;
    overlays.push({type: "image", source: picture.id, start, end, x, y, w, h, opacity, fadeIn, fadeOut, blend, keys, ease});
  }
  const drawings = new Map();
  const frame = captions.length ? element("canvas", size) : null, context = frame?.getContext("2d");
  for (const {cue, start, end} of captions) {
    if (!drawings.has(cue)) {
      const item = captionOverlay(cue, style, size);
      const {x, y, w, h} = pixelBox(item, size.width, size.height);
      context.clearRect(0, 0, size.width, size.height);
      context.drawImage(drawOverlay(item, size), x, y, w, h);
      const picture = await uploadDrawing(frame);
      drawings.set(cue, picture.id);
    }
    captionImages.push({source: drawings.get(cue), start, end});
  }
  return {project: {...edit, overlays, subtitles: {style, items: []}}, captionImages};
}

async function uploadDrawing(canvas) {
  const png = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
  if (!png) throw new Error("텍스트나 도형을 그림으로 만들 수 없습니다.");
  return post("/api/picture", png, "image/png");
}

let preparing = false;

export async function exportVideo(options = {}) {
  if (preparing || !state.clips.length || !app.engineReady()) return;
  preparing = true;
  app.pause();
  app.setStatus("내보내기를 준비하는 중입니다…");
  try {
    const job = await post("/api/export", {...await exportProject(), options});
    const format = (options.format || "mp4").toUpperCase();
    app.setStatus(`${format}를 내보내는 중입니다… 진행 상황은 오른쪽 아래에 표시됩니다. 그동안 편집을 계속해도 됩니다.`);
    watchJob(job, {
      onDone: done => {
        const fallback = options.encoder === "auto" && options.format !== "webm" && done.result.encoder !== "h264_nvenc";
        app.setStatus("저장했습니다 · " + done.result.path + (fallback ? " · GPU를 사용할 수 없어 CPU로 인코딩했습니다." : ""));
      },
      onFail: failed => app.setStatus("내보내기 실패 · " + failed.error),
      onCancel: () => app.setStatus("내보내기를 취소했습니다."),
    });
  } catch (error) {
    app.setStatus("내보내기 실패 · " + error.message);
  } finally {
    preparing = false;
  }
}

const EXPORT_PRESETS = {
  youtube1080: {width: 1920, height: 1080, quality: "high"},
  youtube1440: {width: 2560, height: 1440, quality: "high"},
  youtube2160: {width: 3840, height: 2160, quality: "high"},
  shorts: {width: 1080, height: 1920, fit: "crop"},
  compact: {width: 1280, height: 720, quality: "compact"},
};

const exportField = name => $("export-" + name);
const exportNames = ["format", "width", "height", "fit", "fps", "quality", "encoder"];

function exportSummary() {
  const webm = exportField("format").value === "webm";
  exportField("encoder").disabled = webm;
  const gpu = !webm && exportField("encoder").value === "auto";
  const size = `${exportField("width").value} × ${exportField("height").value}`;
  const rate = exportField("fps").value;
  exportField("summary").textContent = `${size} · ${rate ? rate + "fps" : "프로젝트 FPS"} · ${gpu ? "GPU 우선" : "CPU"}`;
}

function applyExportPreset() {
  const name = exportField("preset").value;
  if (name === "custom") return;
  const source = name === "source", size = outputSize();
  const values = {format: "mp4", width: size.width, height: size.height, fit: "pad", fps: "",
                  quality: "standard", encoder: source ? "cpu" : "auto", ...EXPORT_PRESETS[name]};
  for (const key of exportNames) exportField(key).value = values[key];
  exportSummary();
}

export function openExportOptions() {
  exportField("preset").value = "source";
  applyExportPreset();
  exportField("dialog").showModal();
}

exportField("preset").addEventListener("change", applyExportPreset);
for (const name of exportNames) {
  exportField(name).addEventListener("input", () => {
    exportField("preset").value = "custom";
    exportSummary();
  });
}
exportField("close").addEventListener("click", () => exportField("dialog").close());
exportField("form").addEventListener("submit", event => {
  event.preventDefault();
  const options = Object.fromEntries(exportNames.map(key => [key, exportField(key).value]));
  options.width = Number(options.width);
  options.height = Number(options.height);
  options.fps = options.fps ? Number(options.fps) : null;
  if (options.format === "webm") options.encoder = "cpu";
  exportField("dialog").close();
  exportVideo(options);
});

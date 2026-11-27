// Background jobs (exports and other long work): a panel with progress,
// time left, cancel, and "show in folder" when an export is done.

import {$, app, button, element, getJson, post} from "./util.js";
import {state, toEdit} from "./model.js";
import {drawOverlay} from "./text.js";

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
    if (entry.job.state === "done") entry.onDone?.(entry.job);
    else if (entry.job.state === "failed") entry.onFail?.(entry.job);
    else if (entry.job.state === "cancelled") entry.onCancel?.(entry.job);
  }
  renderJobs();
  polling = active.length ? setTimeout(poll, 400) : 0;
}

export function watchJob(job, handlers = {}) {
  watched.set(job.id, {job, ...handlers});
  renderJobs();
  if (!polling) polling = setTimeout(poll, 300);
}

// The edit as the export takes it: captions and shapes drawn as pictures.
async function exportProject() {
  const edit = toEdit();
  const overlays = [];
  for (const item of edit.overlays) {
    if (item.type !== "text" && item.type !== "shape") {
      overlays.push(item);
      continue;
    }
    const canvas = drawOverlay(item);
    const png = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
    const picture = await post("/api/picture", png, "image/png");
    const {start, end, x, y, w, h, opacity, fadeIn, fadeOut, blend, keys} = item;
    overlays.push({type: "image", source: picture.id, start, end, x, y, w, h, opacity, fadeIn, fadeOut, blend, keys});
  }
  return {...edit, overlays};
}

export async function exportVideo() {
  if (!state.clips.length || !app.engineReady()) return;
  app.pause();
  app.setStatus("내보내기를 준비하는 중입니다…");
  try {
    const job = await post("/api/export", {project: await exportProject()});
    app.setStatus("MP4를 내보내는 중입니다… 진행 상황은 오른쪽 아래에 표시됩니다. 그동안 편집을 계속해도 됩니다.");
    watchJob(job, {
      onDone: done => app.setStatus("저장했습니다 · " + done.result.path),
      onFail: failed => app.setStatus("내보내기 실패 · " + failed.error),
      onCancel: () => app.setStatus("내보내기를 취소했습니다."),
    });
  } catch (error) {
    app.setStatus("내보내기 실패 · " + error.message);
  }
}

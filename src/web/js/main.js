// Wires the page together: buttons, shortcuts, and redrawing after edits.

import {US, $, app, clamp, clock, frameClock, parseClock, setStatus} from "./util.js";
import {MIN_ITEM, canRedo, canUndo, change, clipStart, frameOf, insertClips, locate, markedRange,
        newClip, newOverlay, newSound, outputSize, redo, removeRange, selected, span, splitAt, state,
        total, undo} from "./model.js";
import {createCompositor} from "./gl.js";
import {engine, forgetClipFrame, pause, renderFrame, seek, setupPlayback, showFrame, syncMedia,
        togglePlay} from "./playback.js";
import {isDrawing, layoutStage, renderLayer, startDrawing, stopDrawing, updateLayer} from "./stage.js";
import {renderTimeline, setZoom, showItem, updatePlayhead} from "./timeline.js";
import {actions as inspectorActions, renderInspector} from "./inspector.js";
import {dirty, offerRestore, openFile, openProject, pickFile, renderTitle, restoreAutosave,
        saveProject, scheduleAutosave} from "./project.js";
import {exportVideo} from "./jobs.js";
import {textWidth} from "./text.js";

let engineReady = false, busy = false, shownClips = "", showFrames = false;

// ---------- drawing the page ----------

function renderTime() {
  const clip = state.clips.length ? state.clips[locate(state.playhead).index] : null;
  const now = showFrames && clip ? frameClock(state.playhead, frameOf(clip)) : clock(state.playhead);
  $("time-now").textContent = now;
  $("time-total").textContent = " / " + (showFrames && clip ? frameClock(total(), frameOf(state.clips[0])) : clock(total()));
  $("timecode").textContent = $("show-timecode").getAttribute("aria-pressed") === "true" && state.clips.length ? now : "";
}

// Everything that follows the playhead; runs every frame while playing.
function renderFrameState() {
  renderTime();
  updatePlayhead(engine.playing);
  updateLayer();
  renderFrame();
}

function select(next) {
  state.selection = next;
  renderTimeline();
  renderLayer();
  renderInspector(true);
  renderControls();
}

function renderControls() {
  const has = state.clips.length > 0, idle = engineReady && !busy;
  const enable = (id, on) => { $(id).disabled = !on; };
  enable("open-video", idle);
  enable("open-path", idle);
  for (const id of ["open-project", "open-project-empty", "restore"]) enable(id, idle);
  enable("save-project", idle && has);
  enable("save-as", idle && has);
  enable("add-video", idle && has);
  enable("export", engineReady && has);
  for (const id of ["split", "mark-in", "mark-out", "add-mosaic", "add-text", "play"]) enable(id, has && !busy);
  enable("add-image", idle && has);
  enable("add-sound", idle && has);
  enable("delete", Boolean(selected()) && !busy);
  enable("copy", state.selection?.kind === "clip" && !busy);
  enable("paste", Boolean(state.clipboard) && has && !busy);
  enable("delete-range", Boolean(markedRange()) && !busy);
  enable("undo", canUndo() && !busy);
  enable("redo", canRedo() && !busy);
  $("play").textContent = engine.playing ? "❚❚" : "▶";
  $("play").setAttribute("aria-label", engine.playing ? "정지" : "재생");
}

function refresh(forceInspector = false) {
  const signature = JSON.stringify(state.clips);
  $("empty").hidden = state.clips.length > 0;
  $("stage").hidden = state.clips.length === 0;
  renderTitle();
  scheduleAutosave();
  if (signature !== shownClips) {
    shownClips = signature;
    if (engine.playing) pause();
    state.playhead = Math.min(state.playhead, total());
    forgetClipFrame();
    layoutStage();
    if (state.clips.length) showFrame(state.playhead);
  }
  renderTimeline();
  renderLayer();
  renderInspector(forceInspector);
  renderControls();
  renderTime();
  syncMedia();
  renderFrame();
}

async function withBusy(task) {
  if (busy || !engineReady) return;
  busy = true;
  renderControls();
  try {
    await task();
  } catch (error) {
    setStatus(error.message);
  } finally {
    busy = false;
    renderControls();
  }
}

Object.assign(app, {
  refresh, select, setStatus, renderControls, renderTimeline, withBusy,
  renderFrame: () => { renderFrameState(); },
  seek: t => { seek(t); renderFrameState(); },
  pause, isBusy: () => busy, engineReady: () => engineReady,
});

// ---------- edits ----------

function splitAtPlayhead() {
  if (!state.clips.length) return;
  change(() => {
    const index = splitAt(state.playhead);
    if (state.clips[index]) state.selection = {kind: "clip", id: state.clips[index].id};
  });
}

function deleteSelection() {
  const item = selected();
  if (!item) return;
  change(() => {
    const kind = state.selection.kind;
    if (kind === "clip") {
      const start = clipStart(state.clips.indexOf(item));
      removeRange(start, start + span(item));
      state.playhead = Math.min(start, total());
    } else if (kind === "overlay") {
      state.overlays = state.overlays.filter(other => other !== item);
    } else if (kind === "sound") {
      state.sounds = state.sounds.filter(other => other !== item);
    }
    state.selection = null;
  });
}

function setMark(which) {
  state.marks[which] = state.playhead;
  renderTimeline();
  renderControls();
}

function deleteMarked() {
  const range = markedRange();
  if (!range) return;
  change(() => {
    removeRange(...range);
    state.playhead = Math.min(range[0], total());
    state.marks = {in: null, out: null};
    state.selection = null;
  });
}

function copySelection() {
  const item = state.selection?.kind === "clip" ? selected() : null;
  if (!item) return false;
  state.clipboard = JSON.parse(JSON.stringify(item));
  setStatus("클립을 복사했습니다. 넣을 위치로 재생 위치를 옮긴 뒤 붙여넣기(Ctrl+V)를 누르세요.");
  renderControls();
  return true;
}

function cutSelection() { if (copySelection()) deleteSelection(); }

function paste() {
  if (!state.clipboard || !state.clips.length) return;
  change(() => {
    const [clip] = insertClips(state.playhead, [state.clipboard]);
    const index = state.clips.indexOf(clip);
    state.selection = {kind: "clip", id: clip.id};
    state.playhead = clipStart(index) + span(clip);
  });
}

function defaultSpan() {
  const length = total(), range = Math.min(3 * US, length);
  const start = Math.round(clamp(state.playhead, 0, Math.max(0, length - range)));
  return {start, end: start + range};
}

function addOverlay(type, fields) {
  if (!state.clips.length) return;
  let added;
  change(() => {
    added = newOverlay(type, {...defaultSpan(), ...fields});
    state.overlays.push(added);
    state.selection = {kind: "overlay", id: added.id};
  });
  showItem(added);
}

function toggleMosaicDraw() {
  if (isDrawing()) { stopDrawing(""); return; }
  if (!state.clips.length) return;
  startDrawing(box => addOverlay("mosaic", {...box, style: "pixel", strength: 50, shape: "rect"}));
}

function addText() {
  const h = 0.09, item = newOverlay("text", {text: "텍스트", color: "#ffffff"});
  const w = textWidth(item, h);
  addOverlay("text", {text: "텍스트", color: "#ffffff", x: (1 - w) / 2, y: 0.8, w, h});
}

function addVideo(getPath) {
  return withBusy(async () => {
    const path = await getPath();
    if (!path) return;
    setStatus("영상을 여는 중입니다…");
    const info = await openFile("video", path);
    change(() => {
      const [clip] = insertClips(state.clips.length ? state.playhead : 0,
                                 [newClip("video", {source: info.id, out: info.duration})]);
      state.selection = {kind: "clip", id: clip.id};
      state.playhead = clipStart(state.clips.indexOf(clip));
    });
    $("path-form").reset();
    setStatus(`${info.name}을(를) 넣었습니다.`);
  });
}

const addImage = () => withBusy(async () => {
  const path = await pickFile("image");
  if (!path) return;
  const info = await openFile("image", path);
  const {width, height} = outputSize();
  let w = 0.3, h = w * width * info.height / info.width / height;
  if (h > 0.8) { w *= 0.8 / h; h = 0.8; }
  addOverlay("image", {source: info.id, x: 1 - w - 0.03, y: 0.04, w, h});
});

const addSound = () => withBusy(async () => {
  const path = await pickFile("audio");
  if (!path) return;
  const info = await openFile("audio", path);
  change(() => {
    const sound = newSound({source: info.id, start: Math.round(clamp(state.playhead, 0, Math.max(0, total() - MIN_ITEM))),
                            length: info.duration});
    state.sounds.push(sound);
    state.selection = {kind: "sound", id: sound.id};
  });
});

Object.assign(inspectorActions, {split: splitAtPlayhead, copy: copySelection, cut: cutSelection,
                                 remove: deleteSelection});

// ---------- buttons and keys ----------

const actions = {
  "open-video": () => addVideo(() => pickFile("video")),
  "add-video": () => addVideo(() => pickFile("video")),
  split: splitAtPlayhead, delete: deleteSelection, copy: copySelection, paste,
  "mark-in": () => setMark("in"), "mark-out": () => setMark("out"), "delete-range": deleteMarked,
  "add-mosaic": toggleMosaicDraw, "add-image": addImage, "add-text": addText, "add-sound": addSound,
  "zoom-in": () => setZoom(1.5), "zoom-out": () => setZoom(1 / 1.5), "zoom-fit": () => setZoom(null),
  play: togglePlay, undo, redo, export: exportVideo,
  "open-project": openProject, "open-project-empty": openProject, restore: restoreAutosave,
  "save-project": () => saveProject(false), "save-as": () => saveProject(true),
  time: () => { showFrames = !showFrames; renderTime(); },
  "show-timecode": () => {
    const on = $("show-timecode").getAttribute("aria-pressed") !== "true";
    $("show-timecode").setAttribute("aria-pressed", String(on));
    $("show-timecode").classList.toggle("active", on);
    renderTime();
  },
};
for (const [id, action] of Object.entries(actions)) $(id).addEventListener("click", action);

$("path-form").addEventListener("submit", event => {
  event.preventDefault();
  addVideo(async () => $("path").value);
});
$("jump-form").addEventListener("submit", event => {
  event.preventDefault();
  const t = parseClock($("jump").value);
  if (Number.isFinite(t)) { app.seek(t); $("jump").value = ""; $("jump").blur(); }
  else setStatus("시간은 83.5, 1:23.5, 1:02:03 형식으로 입력하세요.");
});

// A mouse click leaves focus on the button, where Space would press it again;
// drop that focus so Space and the other keys reach the editor.
document.addEventListener("click", event => {
  if (event.detail > 0) event.target.closest("button")?.blur();
});

document.addEventListener("keydown", event => {
  const key = event.key.toLowerCase(), ctrl = event.ctrlKey || event.metaKey;
  if (ctrl && (key === "s" || key === "o")) {  // Also while typing, instead of the browser's own.
    event.preventDefault();
    if (key === "s") saveProject(event.shiftKey);
    else openProject();
    return;
  }
  if (event.target.closest("input, select, textarea") || busy) return;
  if (event.target.closest("button") && (event.key === " " || event.key === "Enter")) return;
  const frame = state.clips.length ? frameOf(state.clips[locate(state.playhead).index]) : 33_334;
  if (ctrl && key === "z") event.shiftKey ? redo() : undo();
  else if (ctrl && key === "y") redo();
  else if (ctrl && key === "c") copySelection();
  else if (ctrl && key === "x") cutSelection();
  else if (ctrl && key === "v") paste();
  else if (ctrl) return;
  else if (key === " ") togglePlay();
  else if (key === "s") splitAtPlayhead();
  else if (key === "i") setMark("in");
  else if (key === "o") setMark("out");
  else if (key === "delete" || key === "backspace") event.shiftKey ? deleteMarked() : deleteSelection();
  else if (key === "arrowleft") app.seek(state.playhead - (event.shiftKey ? US : frame));
  else if (key === "arrowright") app.seek(state.playhead + (event.shiftKey ? US : frame));
  else if (key === "escape") isDrawing() ? stopDrawing("") : select(null);
  else return;
  event.preventDefault();
});

// Browsers hide a dropped file's path, so explain how to open it instead of
// letting the drop navigate away from the editor.
window.addEventListener("dragover", event => event.preventDefault());
window.addEventListener("drop", event => {
  event.preventDefault();
  setStatus("브라우저는 끌어다 놓은 파일의 경로를 알려 주지 않습니다. ‘파일 선택’이나 ‘영상 추가’를 누르거나 경로를 붙여 넣으세요.");
});
window.addEventListener("beforeunload", event => {
  if (state.clips.length && dirty()) event.preventDefault();
});

// ---------- start ----------

let previewError = null;
try {
  setupPlayback(createCompositor);
} catch (error) {
  previewError = error.message;
  console.error(error);
}
const resized = new ResizeObserver(() => { layoutStage(); renderTimeline(); renderLayer(); renderFrame(); });
resized.observe($("viewer"));
resized.observe($("tracks-scroll"));

fetch("/api/status").then(async response => {
  engineReady = response.ok;
  const body = await response.json();
  $("engine").textContent = engineReady ? body.message : "FFmpeg 설정 필요";
  if (!engineReady) setStatus(body.message);
  else if (previewError) setStatus("미리보기를 그릴 수 없습니다: " + previewError);
}).catch(() => {
  $("engine").textContent = "편집 서버 연결 실패";
}).finally(() => {
  refresh(true);
  offerRestore();
});

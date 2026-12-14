// Wires the page together: buttons, shortcuts, and redrawing after edits.

import {US, $, app, clamp, clock, element, frameClock, parseClock, post, setStatus} from "./util.js";
import {MIN_ITEM, allSelected, canRedo, canUndo, change, clipStart, fadeName, frameOf, insertClips, isVideo,
        locate, markedRange, newClip, newId, newOverlay, newSound, outputSize, redo, removeRange,
        selected, span, splitAt, state, total, undo} from "./model.js";
import {createCompositor} from "./gl.js";
import {compositor, engine, forgetClipFrame, pause, play, renderFrame, seek, setRate, setupPlayback, showFrame,
        shuttleBack, stopReverse, syncMedia, togglePlay} from "./playback.js";
import {isDrawing, layoutStage, renderLayer, startDrawing, stopDrawing, updateLayer} from "./stage.js";
import {renderTimeline, setZoom, showItem, updatePlayhead, view} from "./timeline.js";
import {TRANSITION_NAMES, actions as inspectorActions, renderInspector} from "./inspector.js";
import {PRESET_NAMES} from "./grade.js";
import {watchJob} from "./jobs.js";
import {panelActions} from "./panels.js";
import {dirty, offerRestore, openFile, openProject, pickFile, renderTitle, restoreAutosave,
        saveProject, scheduleAutosave} from "./project.js";
import {exportVideo, openExportOptions} from "./jobs.js";
import {renderPanel} from "./panels.js";
import {TEXT_TEMPLATES, textWidth} from "./text.js";
import {openThumbnail} from "./thumbnail.js";
import "./captions.js";
import "./audio.js";

let engineReady = false, busy = false, shownClips = "", showFrames = false;

export const KEYS = [
  ["Space", "재생 / 정지"], ["J / K / L", "뒤로 / 정지 / 앞으로 (누를수록 빠르게)"],
  ["← / →", "1프레임 이동 (Shift: 1초)"], ["↑ / ↓", "이전 / 다음 편집 지점"],
  ["Alt+← / →", "이전 / 다음 마커"], ["Home / End", "처음 / 끝으로"],
  ["S", "재생 위치에서 분할"], ["Q / W", "재생 위치까지 앞 / 뒤 잘라내기"],
  ["I / O", "구간 시작 / 끝 표시"], ["Shift+Delete", "표시 구간 삭제"],
  ["Delete", "선택 항목 삭제"], ["Ctrl+클릭, 빈 곳 끌기", "여러 개 고르기"],
  ["Ctrl+C / X / V", "복사 / 잘라내기 / 붙여넣기"], ["Ctrl+D", "복제"],
  ["M", "마커 넣기"], ["N", "자석 켜기 / 끄기"], ["F", "전체 화면"],
  ["Ctrl+Z / Y", "되돌리기 / 다시 실행"], ["Ctrl+S", "저장 (Shift: 다른 이름)"],
  ["Ctrl+O", "프로젝트 열기"], ["Ctrl+휠", "타임라인 확대 / 축소"],
  ["Alt+클립 끝 끌기", "두 클립의 경계만 옮기기"], ["Esc", "선택 해제 / 그리기 취소"], ["?", "단축키 보기"],
];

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

function select(next, keepPicked = false) {
  state.selection = next;
  if (!keepPicked) state.picked = [];
  renderTimeline();
  renderLayer();
  renderInspector(true);
  renderControls();
}

// Ctrl/Shift+click: add an item to the selection, or take it out.
function pick(next) {
  const same = item => item && item.id === next.id;
  if (same(state.selection)) {
    state.selection = state.picked.shift() ?? null;
  } else if (state.picked.some(same)) {
    state.picked = state.picked.filter(item => !same(item));
  } else if (!state.selection) {
    state.selection = next;
  } else {
    state.picked.push(next);
  }
  select(state.selection, true);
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
  enable("export-options", engineReady && has);
  for (const id of ["split", "mark-in", "mark-out", "add-mosaic", "add-text", "play", "add-marker", "add-color"]) {
    enable(id, has && !busy);
  }
  enable("add-image", idle && has);
  enable("add-sound", idle && has);
  enable("add-pip", idle && has);
  enable("add-shape", has && !busy);
  enable("canvas-settings", has && !busy);
  enable("thumbnail", has && !busy && Boolean(compositor));
  for (const id of ["fade-in", "fade-out"]) enable(id, has && !busy && !state.tracks.effectsLocked);
  const clip = state.clips.length ? state.clips[locate(state.playhead).index] : null;
  enable("freeze", idle && Boolean(clip && isVideo(clip)));
  const chosen = state.selection?.kind === "clip" ? selected() : null;
  enable("detach-audio", Boolean(chosen && isVideo(chosen) && state.sources[chosen.source].audio && !chosen.muted) && !busy);
  enable("delete", Boolean(selected()) && !busy);
  enable("copy", Boolean(selected()) && !busy);
  enable("paste", Boolean(state.clipboard) && has && !busy);
  enable("delete-range", Boolean(markedRange()) && !busy);
  enable("undo", canUndo() && !busy);
  enable("redo", canRedo() && !busy);
  $("play").textContent = engine.playing ? "❚❚" : "▶";
  $("play").setAttribute("aria-label", engine.playing ? "정지" : "재생");
  for (const [id, on] of [["loop", engine.loop], ["snap", view.snap], ["show-guides", !$("guides").hidden]]) {
    $(id).classList.toggle("active", on);
    $(id).setAttribute("aria-pressed", String(on));
  }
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
  renderPanel();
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

// ---------- edits ----------

function splitAtPlayhead() {
  if (!state.clips.length) return;
  change(() => {
    const index = splitAt(state.playhead);
    if (state.clips[index]) state.selection = {kind: "clip", id: state.clips[index].id};
    state.picked = [];
  });
}

function deleteSelection() {
  const items = allSelected();
  if (!items.length) return;
  change(() => {
    const clipRanges = items.filter(({kind}) => kind === "clip")
      .map(({item}) => { const start = clipStart(state.clips.indexOf(item)); return [start, start + span(item)]; })
      .sort((a, b) => b[0] - a[0]);
    const ids = new Set(items.map(({item}) => item.id));
    state.overlays = state.overlays.filter(item => !ids.has(item.id));
    state.sounds = state.sounds.filter(item => !ids.has(item.id));
    state.markers = state.markers.filter(item => !ids.has(item.id));
    state.subtitles.items = state.subtitles.items.filter(item => !ids.has(item.id));
    for (const [start, end] of clipRanges) removeRange(start, end);
    if (clipRanges.length) state.playhead = Math.min(clipRanges.at(-1)[0], total());
    state.selection = null;
    state.picked = [];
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

const copy = value => JSON.parse(JSON.stringify(value));

// Copy the selection: clips in timeline order, timed items relative to the earliest start.
function copySelection() {
  const items = allSelected();
  if (!items.length) return false;
  const starts = items.map(({kind, item}) => (kind === "clip" ? clipStart(state.clips.indexOf(item))
    : kind === "marker" ? item.t : item.start));
  const origin = Math.min(...starts);
  const of = kind => items.filter(each => each.kind === kind).map(({item}) => item);
  state.clipboard = {
    clips: of("clip").sort((a, b) => state.clips.indexOf(a) - state.clips.indexOf(b)).map(copy),
    overlays: of("overlay").map(item => ({...copy(item), start: item.start - origin, end: item.end - origin})),
    sounds: of("sound").map(item => ({...copy(item), start: item.start - origin})),
    captions: of("caption").map(item => ({...copy(item), start: item.start - origin, end: item.end - origin})),
  };
  setStatus(`${items.length}개를 복사했습니다. 넣을 위치로 재생 위치를 옮긴 뒤 붙여넣기(Ctrl+V)를 누르세요.`);
  renderControls();
  return true;
}

function cutSelection() { if (copySelection()) deleteSelection(); }

function pasteAt(at) {
  const board = state.clipboard;
  if (!board || !state.clips.length) return;
  change(() => {
    const placed = [];
    if (board.clips.length) {
      const added = insertClips(at, board.clips);
      placed.push(...added.map(clip => ({kind: "clip", id: clip.id})));
      state.playhead = clipStart(state.clips.indexOf(added.at(-1))) + span(added.at(-1));
    }
    const length = total();
    for (const item of board.overlays) {
      const added = {...copy(item), id: newId(), start: at + item.start, end: Math.min(length, at + item.end)};
      if (added.end - added.start >= MIN_ITEM) { state.overlays.push(added); placed.push({kind: "overlay", id: added.id}); }
    }
    for (const item of board.sounds) {
      const added = {...copy(item), id: newId(), start: at + item.start};
      if (added.start < length) { state.sounds.push(added); placed.push({kind: "sound", id: added.id}); }
    }
    for (const item of board.captions) {
      const added = {...copy(item), id: newId(), start: at + item.start, end: Math.min(length, at + item.end)};
      if (added.end > added.start) { state.subtitles.items.push(added); placed.push({kind: "caption", id: added.id}); }
    }
    state.selection = placed[0] ?? null;
    state.picked = placed.slice(1);
  });
}

const paste = () => pasteAt(state.playhead);

// Ctrl+D: a copy right after the selection.
function duplicate() {
  const items = allSelected();
  if (!items.length || !copySelection()) return;
  const end = Math.max(...items.map(({kind, item}) => (kind === "clip"
    ? clipStart(state.clips.indexOf(item)) + span(item)
    : kind === "sound" ? item.start + item.length : kind === "marker" ? item.t : item.end)));
  const hasClips = items.some(({kind}) => kind === "clip");
  pasteAt(hasClips ? end : Math.min(end, Math.max(0, total() - MIN_ITEM)));
}

function defaultSpan() {
  const length = total(), range = Math.min(3 * US, length);
  const start = Math.round(clamp(state.playhead, 0, Math.max(0, length - range)));
  return {start, end: start + range};
}

function addOverlay(type, fields, at = null) {
  if (!state.clips.length) return;
  let added;
  change(() => {
    const timing = defaultSpan();
    if (at !== null) {
      timing.start = Math.round(clamp(at, 0, Math.max(0, total() - MIN_ITEM)));
      timing.end = Math.min(total(), timing.start + 3 * US);
    }
    added = newOverlay(type, {...timing, ...fields});
    state.overlays.push(added);
    state.selection = {kind: "overlay", id: added.id};
    state.picked = [];
  });
  showItem(added);
}

function addFade(direction) {
  const length = total();
  if (!length || state.tracks.effectsLocked) return;
  const at = clamp(state.playhead, 0, Math.max(0, length - US));
  const marks = markedRange();
  const [start, end] = marks && marks[0] < length
    ? [marks[0], Math.min(marks[1], length)]
    : [at, Math.min(length, at + US)];
  pause();
  change(() => {
    const item = newOverlay("fade", {direction, start, end});
    state.overlays.push(item);
    state.selection = {kind: "overlay", id: item.id};
    state.picked = [];
  });
  app.seek(start);
  setStatus(`${fadeName(direction)} · ${clock(start)} – ${clock(end)}`);
}

function toggleMosaicDraw() {
  if (isDrawing()) { stopDrawing(""); return; }
  if (!state.clips.length) return;
  startDrawing(box => addOverlay("mosaic", {...box, style: "pixel", strength: 50, shape: "rect"}));
}

function addText(template = "plain") {
  const {h, y, style} = TEXT_TEMPLATES[template];
  const item = newOverlay("text", {text: "텍스트", ...style});
  const w = textWidth(item, h);
  addOverlay("text", {text: "텍스트", ...style, x: (1 - w) / 2, y, w, h});
}

function insertClipAt(at, clip) {
  change(() => {
    const [added] = insertClips(state.clips.length ? at : 0, [clip]);
    state.selection = {kind: "clip", id: added.id};
    state.picked = [];
    state.playhead = clipStart(state.clips.indexOf(added));
  });
}

function addToBin(info) {
  if (!state.bin.includes(info.id)) state.bin.push(info.id);
}

function addVideo(getPath) {
  return withBusy(async () => {
    const path = await getPath();
    if (!path) return;
    setStatus("영상을 여는 중입니다…");
    const info = await openFile("video", path);
    addToBin(info);
    insertClipAt(state.playhead, newClip("video", {source: info.id, out: info.duration}));
    $("path-form").reset();
    setStatus(`${info.name}을(를) 넣었습니다.`);
  });
}

function pictureBox(info) {
  const {width, height} = outputSize();
  let w = 0.3, h = w * width * info.height / info.width / height;
  if (h > 0.8) { w *= 0.8 / h; h = 0.8; }
  return {x: 1 - w - 0.03, y: 0.04, w, h};
}

const addImage = () => withBusy(async () => {
  const path = await pickFile("image");
  if (!path) return;
  const info = await openFile("image", path);
  addToBin(info);
  addOverlay("image", {source: info.id, ...pictureBox(info)});
});

function addSoundAt(info, at) {
  change(() => {
    const sound = newSound({source: info.id, start: Math.round(clamp(at, 0, Math.max(0, total() - MIN_ITEM))),
                            length: info.duration});
    state.sounds.push(sound);
    state.selection = {kind: "sound", id: sound.id};
    state.picked = [];
  });
}

const addSound = () => withBusy(async () => {
  const path = await pickFile("audio");
  if (!path) return;
  const info = await openFile("audio", path);
  addToBin(info);
  addSoundAt(info, state.playhead);
});

// Put an imported file on the timeline: lane null picks the usual place for its kind.
function placeSource(sourceId, lane, at) {
  const info = state.sources[sourceId];
  if (!info) return;
  if (!state.clips.length) {
    if (info.kind === "video") insertClipAt(0, newClip("video", {source: info.id, out: info.duration}));
    else if (info.kind === "image") insertClipAt(0, newClip("image", {source: info.id, out: 5 * US}));
    else setStatus("먼저 영상이나 사진을 넣어 주세요.");
    return;
  }
  if (info.kind === "audio" || (lane === "lane-sounds" && info.kind === "video")) {
    if (info.kind === "video" && !info.audio) { setStatus(`${info.name}에는 소리가 없습니다.`); return; }
    addSoundAt(info, at);
  } else if (info.kind === "video") {
    if (lane === "lane-effects") {
      const {width, height} = outputSize();
      const w = 0.35, h = Math.min(0.9, w * width * info.height / info.width / height);
      addOverlay("video", {source: info.id, x: 1 - w - 0.03, y: 1 - h - 0.05, w, h}, at);
    } else {
      insertClipAt(at, newClip("video", {source: info.id, out: info.duration}));
    }
  } else if (lane === "lane-video") {
    insertClipAt(at, newClip("image", {source: info.id, out: 5 * US}));
  } else {
    addOverlay("image", {source: info.id, ...pictureBox(info)}, at);
  }
}

const importDialog = () => withBusy(async () => {
  const {paths} = await post("/api/browse", {kind: "media", multiple: true});
  if (!paths?.length) return;
  const opened = [];
  for (const path of paths) {
    try {
      opened.push(await openFile(null, path));
    } catch (error) {
      setStatus(error.message);
    }
  }
  if (!opened.length) return;
  change(() => opened.forEach(addToBin));
  if (!state.clips.length) {
    const first = opened.find(info => info.kind === "video" || info.kind === "image");
    if (first) placeSource(first.id, null, 0);
  }
  setStatus(`${opened.length}개 파일을 가져왔습니다. 미디어 목록에서 타임라인으로 끌어 놓으세요.`);
});

// Files dropped from Explorer: the browser hides their paths, so copy them in.
function upload(file, recorded = false) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    const query = new URLSearchParams({name: file.name});
    if (recorded) query.set("recorded", "1");
    request.open("POST", "/api/upload?" + query);
    request.upload.onprogress = event => {
      if (event.lengthComputable) setStatus(`${file.name} 가져오는 중… ${Math.round(event.loaded / event.total * 100)}%`);
    };
    request.onload = () => {
      let data = {};
      try { data = JSON.parse(request.responseText || "{}"); } catch { /* Not JSON. */ }
      if (request.status === 200) resolve(data);
      else reject(new Error(data.message || request.statusText));
    };
    request.onerror = () => reject(new Error(`${file.name}을(를) 가져오지 못했습니다.`));
    request.send(file);
  });
}

async function importFiles(files, lane = null, at = 0) {
  if (!engineReady) return;
  const opened = [];
  for (const file of files) {
    try {
      const info = await upload(file);
      state.sources[info.id] = info;
      opened.push(info);
    } catch (error) {
      setStatus(error.message);
    }
  }
  if (!opened.length) return;
  change(() => opened.forEach(addToBin));
  if (lane || !state.clips.length) for (const info of opened) placeSource(info.id, lane, at);
  setStatus(`${opened.map(info => info.name).join(", ")}을(를) 가져왔습니다. 끌어 놓은 파일은 복사본으로 보관합니다.`);
}

async function saveNarration(file, at, first) {
  const info = await upload(file, true);
  if (state.clips[0]?.id !== first) {
    setStatus("녹음 파일을 저장했습니다 · " + info.path);
    return;
  }
  state.sources[info.id] = info;
  addToBin(info);
  addSoundAt(info, at);
  setStatus("내레이션을 소리 트랙에 넣었습니다.");
}

function addShape() {
  const {width, height} = outputSize();
  const w = 0.25, h = Math.min(0.6, w * width / height * 0.6);
  addOverlay("shape", {shape: "rect", color: "#ffdd00", fill: false, thickness: 6, x: (1 - w) / 2, y: (1 - h) / 2, w, h});
}

// Another video over the picture (picture-in-picture; green screen with the colour key).
const addPip = () => withBusy(async () => {
  const path = await pickFile("video");
  if (!path) return;
  const info = await openFile("video", path);
  addToBin(info);
  placeSource(info.id, "lane-effects", state.playhead);
});

// The clip a panel action applies to: the selected one, else the one at the playhead.
function targetClip() {
  if (state.selection?.kind === "clip") return selected();
  const spot = locate(state.playhead);
  return spot ? state.clips[spot.index] : null;
}

function applyTransition(type) {
  let clip = state.selection?.kind === "clip" ? selected() : null;
  if (!clip) {  // The cut nearest the playhead.
    let best = null, start = 0;
    state.clips.slice(0, -1).forEach(each => {
      start += span(each);
      if (!best || Math.abs(start - state.playhead) < best[0]) best = [Math.abs(start - state.playhead), each];
    });
    clip = best?.[1];
  }
  if (!clip || state.clips.indexOf(clip) === state.clips.length - 1) {
    setStatus("전환은 두 클립 사이에 들어갑니다. 먼저 분할(S)하거나 다른 클립을 넣으세요.");
    return;
  }
  change(() => {
    clip.transition = {type, duration: clip.transition?.duration ?? 500_000};
    state.selection = {kind: "clip", id: clip.id};
    state.picked = [];
  });
  const cut = clipStart(state.clips.indexOf(clip)) + span(clip);
  app.seek(Math.max(0, cut - 600_000));
  setStatus(`‘${TRANSITION_NAMES[type]}’ 전환을 넣었습니다. 길이는 오른쪽 ‘전환’에서 바꿉니다.`);
}

function applyFilter(preset) {
  const clip = targetClip();
  if (!clip || clip.kind === "color") return;
  change(() => {
    clip.grade.preset = preset;
    state.selection = {kind: "clip", id: clip.id};
    state.picked = [];
  });
}

const pickLut = () => withBusy(async () => {
  const clip = state.selection?.kind === "clip" ? selected() : null;
  if (!clip) return;
  const path = await pickFile("lut");
  if (!path) return;
  const info = await openFile("lut", path);
  change(() => { clip.grade.lut = info.id; });
});

// Reverse or steady a clip with a copy the server makes in the background.
async function deriveClip(op) {
  const clip = state.selection?.kind === "clip" ? selected() : null;
  if (!clip || !isVideo(clip)) return;
  const source = state.sources[clip.source];
  if (op === "reverse" && source.derived === "reverse") {  // Back to the original, forwards.
    const original = Object.values(state.sources).find(info => info.path === source.path && !info.derived)
      ?? await openFile("video", source.path);
    change(() => {
      const length = source.duration;
      [clip.in, clip.out] = [length - clip.out, length - clip.in];
      clip.source = original.id;
    });
    return;
  }
  try {
    const job = await post("/api/derive", {source: clip.source, op});
    setStatus(op === "reverse" ? "거꾸로 재생되는 사본을 만드는 중입니다… (오른쪽 아래 진행 상황)"
      : "흔들림을 보정하는 중입니다… 영상 길이에 따라 몇 분 걸립니다.");
    watchJob(job, {
      onDone: done => {
        const info = done.result;
        state.sources[info.id] = info;
        change(() => {
          addToBin(info);
          const target = state.clips.find(each => each.id === clip.id);
          if (!target) return;
          if (op === "reverse") {
            const length = info.duration;
            [target.in, target.out] = [Math.max(0, length - target.out), Math.min(length, length - target.in)];
          }
          target.source = info.id;
        });
        setStatus(op === "reverse" ? "역재생을 적용했습니다." : "흔들림 보정을 적용했습니다.");
      },
      onFail: failed => setStatus("만들지 못했습니다 · " + failed.error),
    });
  } catch (error) {
    setStatus(error.message);
  }
}

const CANVAS_RATES = {"23.976": 24000 / 1001, "29.97": 30000 / 1001, "59.94": 60000 / 1001};

function openCanvasDialog() {
  const {width, height} = outputSize();
  const canvas = state.canvas;
  const preset = canvas ? `${canvas.width}x${canvas.height}` : "auto";
  $("canvas-preset").value = [...$("canvas-preset").options].some(option => option.value === preset) ? preset : "custom";
  $("canvas-width").value = width;
  $("canvas-height").value = height;
  const rate = canvas ? Object.entries(CANVAS_RATES).find(([, value]) => Math.abs(value - canvas.fps) < 0.01)?.[0]
    ?? String(canvas.fps) : "auto";
  $("canvas-fps").value = [...$("canvas-fps").options].some(option => option.value === rate) ? rate : "auto";
  $("canvas-background").value = canvas?.background ?? "#000000";
  $("canvas-dialog").showModal();
}

$("canvas-preset").addEventListener("change", () => {
  const [width, height] = $("canvas-preset").value.split("x").map(Number);
  if (width) { $("canvas-width").value = width; $("canvas-height").value = height; }
});

$("canvas-dialog").addEventListener("close", () => {
  if ($("canvas-dialog").returnValue !== "apply") return;
  const preset = $("canvas-preset").value, fps = $("canvas-fps").value;
  const background = $("canvas-background").value;
  if (preset === "auto" && fps === "auto" && background === "#000000") {
    change(() => { state.canvas = null; });
    return;
  }
  const even = value => Math.max(16, Math.min(8192, Math.round(Number(value) / 2) * 2));
  const first = state.clips.find(clip => isVideo(clip));
  const sourceFps = first ? 1_000_000 / state.sources[first.source].frame : 30;
  const {width, height} = outputSize();
  change(() => {
    state.canvas = {
      width: preset === "auto" ? width : even($("canvas-width").value),
      height: preset === "auto" ? height : even($("canvas-height").value),
      fps: fps === "auto" ? Math.round(sourceFps * 1000) / 1000 : (CANVAS_RATES[fps] ?? Number(fps)),
      background,
    };
  });
  setStatus("화면 설정을 바꿨습니다. 크기가 다른 영상은 각 클립의 ‘화면 맞춤’대로 들어갑니다.");
});

// Hooks for tests: build edits directly and redraw.
window.__editorModel = {newClip, newOverlay, newSound, refresh, change};

Object.assign(panelActions, {transition: applyTransition, filter: applyFilter, text: addText,
                             transitionNames: TRANSITION_NAMES, presetNames: PRESET_NAMES});

// Hold the picture at the playhead for two seconds.
const freezeFrame = () => withBusy(async () => {
  const spot = locate(state.playhead);
  const clip = spot && state.clips[spot.index];
  if (!clip || !isVideo(clip)) return;
  const offset = clamp(state.playhead - spot.start, 0, span(clip) - frameOf(clip));
  const info = await post("/api/frame", {source: clip.source, t: Math.round(clip.in + offset * clip.speed)});
  state.sources[info.id] = info;
  addToBin(info);
  insertClipAt(state.playhead, newClip("image", {source: info.id, out: 2 * US, fit: clip.fit}));
  setStatus("정지 화면을 넣었습니다. 길이는 오른쪽 속성이나 클립 끝을 끌어 바꿉니다.");
});

function addColorClip() {
  insertClipAt(state.playhead, newClip("color", {color: "#000000", out: 3 * US}));
  setStatus("단색 화면을 넣었습니다. 색과 길이는 오른쪽 속성에서 바꿉니다.");
}

// Move a clip's sound to the sounds track, so it can start before or after the picture.
function detachAudio() {
  const clip = state.selection?.kind === "clip" ? selected() : null;
  if (!clip || !isVideo(clip) || !state.sources[clip.source].audio) return;
  if (clip.speed !== 1) { setStatus("속도를 바꾼 클립은 소리를 분리할 수 없습니다."); return; }
  change(() => {
    const sound = newSound({source: clip.source, in: clip.in, start: clipStart(state.clips.indexOf(clip)),
                            length: span(clip), volume: clip.volume, fadeIn: clip.audioFadeIn, fadeOut: clip.audioFadeOut});
    clip.muted = true;
    state.sounds.push(sound);
    state.selection = {kind: "sound", id: sound.id};
    state.picked = [];
  });
  setStatus("소리를 분리했습니다. 소리 트랙에서 따로 옮기거나 자를 수 있습니다.");
}

export const MARKER_COLORS = ["#ffcc00", "#ff6b81", "#66ddff", "#7bd88f", "#b5a3ff", "#ff9f43"];

function addMarker() {
  if (!state.clips.length) return;
  change(() => {
    const marker = {id: newId(), t: state.playhead, name: `마커 ${state.markers.length + 1}`,
                    color: MARKER_COLORS[state.markers.length % MARKER_COLORS.length]};
    state.markers.push(marker);
    state.markers.sort((a, b) => a.t - b.t);
    state.selection = {kind: "marker", id: marker.id};
    state.picked = [];
  });
}

// Q / W: cut away the clip under the playhead before / after it.
function trimToPlayhead(before) {
  const spot = locate(state.playhead);
  if (!spot) return;
  const end = spot.start + span(state.clips[spot.index]);
  const range = before ? [spot.start, state.playhead] : [state.playhead, end];
  if (range[1] - range[0] < 1000) return;
  change(() => {
    removeRange(...range);
    state.playhead = Math.min(range[0], total());
  });
}

function editPoints() {
  const points = [0];
  let start = 0;
  for (const clip of state.clips) points.push(start += span(clip));
  return points;
}

function jumpTo(points, forward) {
  const t = state.playhead;
  const target = forward ? points.filter(point => point > t + 1000).sort((a, b) => a - b)[0]
    : points.filter(point => point < t - 1000).sort((a, b) => b - a)[0];
  if (target !== undefined) app.seek(target);
}

function toggleTrack(key) {
  change(() => { state.tracks[key] = !state.tracks[key]; });
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else $("viewer").requestFullscreen?.().catch(() => {});
}

function shuttleForward() {
  stopReverse();
  const base = Number($("preview-rate").value);
  if (!engine.playing) { setRate(base); play(); }
  else setRate(Math.min(engine.rate * 2, 4));
  setStatus(`재생 속도 ${engine.rate}배`);
}

function shuttleStop() {
  pause();
  setRate(Number($("preview-rate").value));
}

function showHelp() {
  $("help-keys").replaceChildren(...KEYS.flatMap(([key, text]) => [
    element("kbd", {textContent: key}), element("span", {textContent: text})]));
  $("help-dialog").showModal();
}

Object.assign(app, {
  refresh, select, pick, setStatus, renderControls, renderTimeline, withBusy,
  renderFrame: () => { renderFrameState(); },
  seek: t => { seek(t); renderFrameState(); renderControls(); },
  pause, isBusy: () => busy, engineReady: () => engineReady,
  placeSource, importFiles, importDialog, toggleTrack, saveNarration,
});

Object.assign(inspectorActions, {split: splitAtPlayhead, copy: copySelection, cut: cutSelection,
                                 remove: deleteSelection, freeze: freezeFrame, detach: detachAudio,
                                 duplicate, markerColors: MARKER_COLORS, derive: deriveClip, pickLut});

// ---------- buttons and keys ----------

const actions = {
  "open-video": () => addVideo(() => pickFile("video")),
  "add-video": () => addVideo(() => pickFile("video")),
  split: splitAtPlayhead, delete: deleteSelection, copy: copySelection, paste,
  "mark-in": () => setMark("in"), "mark-out": () => setMark("out"), "delete-range": deleteMarked,
  "add-marker": addMarker, "add-mosaic": toggleMosaicDraw, "add-image": addImage, "add-text": () => addText(),
  "add-sound": addSound, freeze: freezeFrame, "add-color": addColorClip, "detach-audio": detachAudio,
  "add-shape": addShape, "add-pip": addPip, "canvas-settings": openCanvasDialog,
  "fade-in": () => addFade("in"), "fade-out": () => addFade("out"), thumbnail: openThumbnail,
  "zoom-in": () => setZoom(1.5), "zoom-out": () => setZoom(1 / 1.5), "zoom-fit": () => setZoom(null),
  snap: () => { view.snap = !view.snap; renderControls(); },
  play: togglePlay, undo, redo, export: () => exportVideo(), "export-options": openExportOptions, help: showHelp,
  "open-project": openProject, "open-project-empty": openProject, restore: restoreAutosave,
  "save-project": () => saveProject(false), "save-as": () => saveProject(true),
  time: () => { showFrames = !showFrames; renderTime(); },
  "show-timecode": () => {
    const on = $("show-timecode").getAttribute("aria-pressed") !== "true";
    $("show-timecode").setAttribute("aria-pressed", String(on));
    $("show-timecode").classList.toggle("active", on);
    renderTime();
  },
  "show-guides": () => { $("guides").hidden = !$("guides").hidden; renderControls(); },
  loop: () => {
    engine.loop = !engine.loop;
    if (engine.loop && !markedRange()) setStatus("반복할 구간을 시작 표시(I)와 끝 표시(O)로 정하세요.");
    renderControls();
  },
  fullscreen: toggleFullscreen,
};
for (const [id, action] of Object.entries(actions)) $(id).addEventListener("click", action);
$("preview-rate").addEventListener("change", () => { setRate(Number($("preview-rate").value)); $("preview-rate").blur(); });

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
  if (event.target.closest("input, select, textarea, dialog") || busy) return;
  if (event.target.closest("button") && (event.key === " " || event.key === "Enter")) return;
  const frame = state.clips.length ? frameOf(state.clips[locate(state.playhead).index]) : 33_334;
  if (ctrl && key === "z") event.shiftKey ? redo() : undo();
  else if (ctrl && key === "y") redo();
  else if (ctrl && key === "c") copySelection();
  else if (ctrl && key === "x") cutSelection();
  else if (ctrl && key === "v") paste();
  else if (ctrl && key === "d") duplicate();
  else if (ctrl) return;
  else if (key === " ") togglePlay();
  else if (key === "s") splitAtPlayhead();
  else if (key === "i") setMark("in");
  else if (key === "o") setMark("out");
  else if (key === "m") addMarker();
  else if (key === "n") actions.snap();
  else if (key === "f") toggleFullscreen();
  else if (key === "q") trimToPlayhead(true);
  else if (key === "w") trimToPlayhead(false);
  else if (key === "l") shuttleForward();
  else if (key === "k") shuttleStop();
  else if (key === "j") shuttleBack();
  else if (event.key === "?") showHelp();
  else if (key === "home") app.seek(0);
  else if (key === "end") app.seek(total());
  else if (key === "arrowup") jumpTo(editPoints(), false);
  else if (key === "arrowdown") jumpTo(editPoints(), true);
  else if (key === "delete" || key === "backspace") event.shiftKey ? deleteMarked() : deleteSelection();
  else if (key === "arrowleft" && event.altKey) jumpTo(state.markers.map(marker => marker.t), false);
  else if (key === "arrowright" && event.altKey) jumpTo(state.markers.map(marker => marker.t), true);
  else if (key === "arrowleft") app.seek(state.playhead - (event.shiftKey ? US : frame));
  else if (key === "arrowright") app.seek(state.playhead + (event.shiftKey ? US : frame));
  else if (key === "escape") isDrawing() ? stopDrawing("") : select(null);
  else return;
  event.preventDefault();
});

// Files dropped anywhere but the timeline go to the media list (the timeline
// places them where they land).
window.addEventListener("dragover", event => event.preventDefault());
window.addEventListener("drop", event => {
  event.preventDefault();
  if (event.dataTransfer.files.length) importFiles([...event.dataTransfer.files]);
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

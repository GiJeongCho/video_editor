"use strict";
// Times are integer microseconds on the output timeline; boxes are fractions
// (0-1) of the output frame, which takes the first clip's picture size.

const US = 1_000_000;
const MIN_ITEM = 100_000;  // Shortest overlay or sound the timeline lets you drag to.
const PAD = 12;  // Timeline padding before 0:00, in pixels.
const ROW = 28;  // Height of one effects or sounds row, in pixels.
const FONT = '"Malgun Gothic", "Apple SD Gothic Neo", "Noto Sans KR", sans-serif';
const $ = id => document.getElementById(id);
const video = $("video"), stage = $("stage"), layer = $("layer"), viewer = $("viewer");
const scroller = $("tracks-scroll"), content = $("tracks-content");
const measure = document.createElement("canvas").getContext("2d");

const sources = {};  // id -> {id, name, path, kind, duration, width, height, frame, audio}
let clips = [];      // {id, src, in, out}: pieces of source videos, played in order
let overlays = [];   // {id, type: "mosaic"|"image"|"text", start, end, x, y, w, h, ...}
let sounds = [];     // {id, src, start, length, volume}
let selection = null;  // {kind: "clip"|"overlay"|"sound", id}
let playhead = 0;
let marks = {in: null, out: null};
let clipboard = null;
let undoStack = [], redoStack = [], pending = null;
let engineReady = false, busy = false, nextId = 1;
let projectPath = null;  // The .vedit file this edit was opened from or saved to.
// Snapshots of the edit when last saved and last autosaved; both start as the empty edit,
// so opening the page never overwrites the previous session's autosave.
let savedSnapshot = '{"clips":[],"overlays":[],"sounds":[]}', autosaved = savedSnapshot, autosaveTimer = 0;
let zoom = null, pps = 50;  // Pixels per second; zoom null fits the whole edit.
let current = -1, playing = false, playLoop = 0, switching = false, pendingTime = null, shownClips = "";
const players = new Map();  // Sound id -> <audio> used by the preview.
const textImages = new Map();

// ---------- helpers ----------

const newId = () => "n" + nextId++;
const clamp = (value, low, high) => Math.min(Math.max(value, low), high);
const lengthOf = clip => clip.out - clip.in;
const setStatus = text => { $("status").textContent = text; };

function clock(t) {
  const centis = Math.max(0, Math.floor(t / 10_000));
  const hours = Math.floor(centis / 360_000);
  const minutes = String(Math.floor(centis / 6000) % 60).padStart(2, "0");
  const secs = String(Math.floor(centis / 100) % 60).padStart(2, "0");
  return (hours ? hours + ":" : "") + minutes + ":" + secs + "." + String(centis % 100).padStart(2, "0");
}

// Timecode with frames, as editors show it: 00:01:23:15 is frame 15 of second 83.
function frameClock(t, frame) {
  const whole = Math.max(0, Math.floor(t / US));
  const frames = Math.floor(Math.max(0, t - whole * US) / frame + 1e-6);
  const two = value => String(value).padStart(2, "0");
  return [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60, frames].map(two).join(":");
}

let showFrames = false;  // The transport time shows frames instead of hundredths.

function parseClock(text) {
  const parts = text.trim().split(":");
  if (parts.length > 3 || !parts.every((part, i) => (i === parts.length - 1 ? /^\d+(\.\d+)?$/ : /^\d+$/).test(part))) {
    return NaN;
  }
  return Math.round(parts.reduce((sum, part) => sum * 60 + Number(part), 0) * US);
}

function total() { return clips.reduce((sum, clip) => sum + lengthOf(clip), 0); }

function clipStart(index) {
  let start = 0;
  for (let i = 0; i < index; i++) start += lengthOf(clips[i]);
  return start;
}

function locate(t) {
  let start = 0;
  for (let index = 0; index < clips.length; index++) {
    const end = start + lengthOf(clips[index]);
    if (t < end || index === clips.length - 1) return {index, start};
    start = end;
  }
  return null;
}

function outputSize() {
  const first = clips.length ? sources[clips[0].src] : null;
  return first ? {width: first.width, height: first.height} : {width: 1920, height: 1080};
}

function find(kind, id) {
  const list = kind === "clip" ? clips : kind === "overlay" ? overlays : sounds;
  return list.find(item => item.id === id) || null;
}

const selected = () => (selection ? find(selection.kind, selection.id) : null);

async function post(path, body, type = "application/json") {
  const response = await fetch(path, {
    method: "POST",
    headers: {"Content-Type": type},
    body: type === "application/json" ? JSON.stringify(body) : body,
  });
  const data = await response.json().catch(() => ({message: response.statusText}));
  if (!response.ok) throw new Error(data.message);
  return data;
}

// ---------- history ----------

const snapshot = () => JSON.stringify({clips, overlays, sounds});

function beginChange() { if (pending === null) pending = snapshot(); }

function endChange() {
  if (pending !== null && pending !== snapshot()) {
    undoStack.push(pending);
    if (undoStack.length > 200) undoStack.shift();
    redoStack = [];
  }
  pending = null;
}

function change(apply) {
  beginChange();
  apply();
  endChange();
  refresh();
}

function travel(from, to) {
  if (!from.length) return;
  to.push(snapshot());
  ({clips, overlays, sounds} = JSON.parse(from.pop()));
  if (selection && !selected()) selection = null;
  playhead = Math.min(playhead, total());
  refresh(true);
}

const undo = () => travel(undoStack, redoStack);
const redo = () => travel(redoStack, undoStack);

// ---------- project files and autosave ----------

const dirty = () => snapshot() !== savedSnapshot;

// The edit as the server stores it: sources by id, captions as text.
function toEdit() {
  return {
    clips: clips.map(clip => ({source: clip.src, in: clip.in, out: clip.out})),
    overlays: overlays.map(({id, src, ...item}) => (src ? {...item, source: src} : item)),
    sounds: sounds.map(sound => ({source: sound.src, start: sound.start, length: sound.length, volume: sound.volume})),
  };
}

function renderTitle() {
  const name = projectPath ? projectPath.split(/[\\/]/).pop() : clips.length ? sources[clips[0].src].name : "";
  const changed = clips.length > 0 && dirty();
  $("filename").textContent = name + (changed ? " • 저장 안 됨" : "");
  document.title = (changed ? "• " : "") + (name ? name + " — " : "") + "영상 편집기";
}

function saveProject(saveAs = false) {
  if (!clips.length) return;
  return withBusy(async () => {
    const result = await post("/api/project/save", {edit: toEdit(), path: saveAs ? null : projectPath});
    if (!result.path) return;  // The save dialog was cancelled.
    projectPath = result.path;
    savedSnapshot = snapshot();
    setStatus("프로젝트를 저장했습니다 · " + result.path);
    renderTitle();
  });
}

// Load a project the server opened. Files that moved are asked for again; a
// replacement of another length still opens, with a warning.
async function applyProject(result, clean) {
  const ids = {}, notes = [];
  for (const [key, info] of Object.entries(result.files)) {
    sources[info.id] = info;
    ids[key] = info.id;
  }
  for (const missing of result.missing) {
    setStatus(`파일을 찾을 수 없습니다: ${missing.path} — 옮긴 위치에서 다시 고르세요.`);
    const path = await pickFile(missing.kind);
    if (!path) throw new Error(`${missing.name}의 새 위치를 고르지 않아 프로젝트를 열지 못했습니다.`);
    const info = await openFile(missing.kind, path);
    if (missing.duration && Math.abs(info.duration - missing.duration) > 100_000) {
      notes.push(`${info.name}의 길이(${clock(info.duration)})가 원래 파일(${clock(missing.duration)})과 다릅니다.`);
    }
    ids[missing.key] = info.id;
  }
  pause();
  clips = result.edit.clips.map(clip => ({id: newId(), src: ids[clip.source], in: clip.in, out: clip.out}));
  overlays = result.edit.overlays.map(({source, ...item}) => ({id: newId(), ...item, ...(source ? {src: ids[source]} : {})}));
  sounds = result.edit.sounds.map(({source, ...item}) => ({id: newId(), src: ids[source], ...item}));
  undoStack = [];
  redoStack = [];
  pending = null;
  selection = null;
  playhead = 0;
  marks = {in: null, out: null};
  projectPath = result.path;
  savedSnapshot = clean ? snapshot() : "";
  refresh(true);
  return notes;
}

function openProject() {
  if (busy || !engineReady) return;
  if (clips.length && dirty() && !confirm("저장하지 않은 편집이 있습니다. 닫고 프로젝트를 열까요?")) return;
  return withBusy(async () => {
    const result = await post("/api/project/open", {path: null});
    if (!result.path) return;  // The open dialog was cancelled.
    const notes = await applyProject(result, true);
    setStatus([`${result.name}을(를) 열었습니다.`, ...notes].join(" "));
  });
}

const restoreAutosave = () => withBusy(async () => {
  const result = await post("/api/autosave/restore", {});
  const notes = await applyProject(result, false);
  setStatus(["마지막 편집을 복구했습니다. 저장(Ctrl+S)해야 프로젝트 파일에 남습니다.", ...notes].join(" "));
});

// Write the edit to the per-user autosave shortly after it changes.
function scheduleAutosave() {
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(async () => {
    const state = snapshot();
    if (state === autosaved) return;
    $("restore").hidden = true;  // This session's work now replaces the older autosave.
    try {
      await post("/api/autosave", {edit: toEdit(), project: projectPath});
      autosaved = state;
    } catch {
      // Keep editing; the next change tries again.
    }
  }, 1500);
}

function savedAtLabel(text) {
  const match = /^\d{4}-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(text);
  return match ? ` (${Number(match[1])}월 ${Number(match[2])}일 ${match[3]}:${match[4]})` : "";
}

async function offerRestore() {
  try {
    const summary = await (await fetch("/api/autosave")).json();
    if (summary.available && !clips.length) {
      $("restore").textContent = "마지막 편집 복구" + savedAtLabel(summary.saved_at);
      $("restore").hidden = false;
    }
  } catch {
    // Without an autosave there is nothing to offer.
  }
}

// ---------- edits ----------

// Split the clip under t and return the index of the clip that starts at t.
// Points within a frame of a clip edge snap to it instead of leaving a sliver.
function splitAt(t) {
  let start = 0;
  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i], end = start + lengthOf(clip);
    if (t <= start) return i;
    if (t < end) {
      const frame = sources[clip.src].frame;
      if (t - start < frame) return i;
      if (end - t < frame) return i + 1;
      const cut = clip.in + Math.round(t - start);
      clips.splice(i, 1, {...clip, out: cut}, {...clip, id: newId(), in: cut});
      return i + 1;
    }
    start = end;
  }
  return clips.length;
}

// Insert clips at t; overlays and sounds after t move right with the video,
// and an overlay spanning t stretches so it keeps covering the same picture.
function insertClips(t, pieces) {
  const index = splitAt(t);
  const at = clipStart(index);
  const added = pieces.map(piece => ({...piece, id: newId()}));
  clips.splice(index, 0, ...added);
  const length = added.reduce((sum, clip) => sum + lengthOf(clip), 0);
  for (const item of overlays) {
    if (item.start >= at) item.start += length;
    if (item.end > at) item.end += length;
  }
  for (const item of sounds) if (item.start >= at) item.start += length;
  return added;
}

// Remove [a, b) from the edit; everything after it moves left with the video.
function removeRange(a, b) {
  const first = splitAt(a), last = splitAt(b);
  const from = clipStart(first);
  const removed = clips.slice(first, last).reduce((sum, clip) => sum + lengthOf(clip), 0);
  clips.splice(first, last - first);
  if (!removed) return;
  const to = from + removed;
  const move = t => (t <= from ? t : t < to ? from : t - removed);
  for (const item of overlays) { item.start = move(item.start); item.end = move(item.end); }
  overlays = overlays.filter(item => item.end - item.start >= MIN_ITEM / 10);
  for (const item of sounds) item.start = move(item.start);
}

function splitAtPlayhead() {
  if (!clips.length) return;
  change(() => {
    const index = splitAt(playhead);
    if (clips[index]) selection = {kind: "clip", id: clips[index].id};
  });
}

function deleteSelection() {
  const item = selected();
  if (!item) return;
  change(() => {
    if (selection.kind === "clip") {
      const start = clipStart(clips.indexOf(item));
      removeRange(start, start + lengthOf(item));
      playhead = Math.min(start, total());
    } else if (selection.kind === "overlay") {
      overlays = overlays.filter(other => other !== item);
    } else {
      sounds = sounds.filter(other => other !== item);
    }
    selection = null;
  });
}

function markedRange() {
  if (marks.in === null || marks.out === null) return null;
  const [a, b] = [Math.min(marks.in, marks.out), Math.max(marks.in, marks.out)];
  return b > a ? [a, b] : null;
}

function setMark(which) {
  marks[which] = playhead;
  renderTimeline();
  renderControls();
}

function deleteMarked() {
  const range = markedRange();
  if (!range) return;
  change(() => {
    removeRange(...range);
    playhead = Math.min(range[0], total());
    marks = {in: null, out: null};
    selection = null;
  });
}

function copySelection() {
  const item = selection && selection.kind === "clip" ? selected() : null;
  if (!item) return false;
  clipboard = {src: item.src, in: item.in, out: item.out};
  setStatus("클립을 복사했습니다. 넣을 위치로 재생 위치를 옮긴 뒤 붙여넣기(Ctrl+V)를 누르세요.");
  renderControls();
  return true;
}

function cutSelection() { if (copySelection()) deleteSelection(); }

function paste() {
  if (!clipboard || !clips.length) return;
  change(() => {
    const [clip] = insertClips(playhead, [clipboard]);
    const index = clips.indexOf(clip);
    selection = {kind: "clip", id: clip.id};
    playhead = clipStart(index) + lengthOf(clip);
  });
}

function defaultSpan() {
  const length = total(), span = Math.min(3 * US, length);
  const start = Math.round(clamp(playhead, 0, Math.max(0, length - span)));
  return {start, end: start + span};
}

function addOverlay(item) {
  if (!clips.length) return;
  change(() => {
    overlays.push({id: newId(), ...defaultSpan(), ...item});
    selection = {kind: "overlay", id: overlays.at(-1).id};
  });
  showItem(selected());
}

function textFont(pixels) { return `bold ${Math.round(pixels * 0.72)}px ${FONT}`; }

function textWidth(text, h) {
  const {width, height} = outputSize();
  measure.font = textFont(h * height);
  return Math.min(0.96, (measure.measureText(text || " ").width + h * height * 0.5) / width);
}

// The mosaic button arms the preview: the next drag there marks the part to
// hide, and a plain click drops a default-sized square at that point.
let drawing = false;

function toggleMosaicDraw() {
  if (drawing) { stopDrawing(""); return; }
  if (!clips.length) return;
  pause();
  drawing = true;
  stage.classList.add("drawing");
  $("add-mosaic").classList.add("active");
  setStatus("미리보기에서 가릴 부분을 끌어서 지정하세요. 클릭만 하면 그 자리에 기본 크기로 넣습니다. (Esc: 취소)");
}

function stopDrawing(message) {
  drawing = false;
  stage.classList.remove("drawing");
  $("add-mosaic").classList.remove("active");
  setStatus(message);
}

function drawMosaic(event) {
  const rect = stage.getBoundingClientRect();
  const at = moveEvent => [clamp((moveEvent.clientX - rect.left) / rect.width, 0, 1),
                           clamp((moveEvent.clientY - rect.top) / rect.height, 0, 1)];
  const [x0, y0] = at(event);
  let box = {x: x0, y: y0, w: 0, h: 0};
  const ghost = element("div", {className: "overlay mosaic ghost"});
  layer.append(ghost);
  place(ghost, box);
  layer.setPointerCapture(event.pointerId);
  const move = moveEvent => {
    const [x1, y1] = at(moveEvent);
    box = {x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0)};
    place(ghost, box);
  };
  const up = () => {
    layer.removeEventListener("pointermove", move);
    layer.removeEventListener("pointerup", up);
    layer.removeEventListener("pointercancel", up);
    ghost.remove();
    if (box.w * rect.width < 8 || box.h * rect.height < 8) {  // A click, not a drag.
      const {width, height} = outputSize();
      const w = 0.15, h = Math.min(0.9, w * width / height);
      box = {x: clamp(x0 - w / 2, 0, 1 - w), y: clamp(y0 - h / 2, 0, 1 - h), w, h};
    }
    stopDrawing("모자이크를 넣었습니다. 가리는 시간은 타임라인 막대나 오른쪽 속성에서 바꿉니다.");
    addOverlay({type: "mosaic", ...box, style: "pixel", strength: 50, shape: "rect"});
  };
  layer.addEventListener("pointermove", move);
  layer.addEventListener("pointerup", up);
  layer.addEventListener("pointercancel", up);
  event.preventDefault();
}

function addText() {
  const h = 0.09, text = "텍스트", w = textWidth(text, h);
  addOverlay({type: "text", text, color: "#ffffff", x: (1 - w) / 2, y: 0.8, w, h});
}

// ---------- files ----------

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

async function pickFile(kind) { return (await post("/api/browse", {kind})).path; }

async function openFile(kind, path) {
  const info = await post("/api/open", {path, kind});
  sources[info.id] = info;
  return info;
}

function addVideo(getPath) {
  return withBusy(async () => {
    const path = await getPath();
    if (!path) return;
    setStatus("영상을 여는 중입니다…");
    const info = await openFile("video", path);
    change(() => {
      const [clip] = insertClips(clips.length ? playhead : 0, [{src: info.id, in: 0, out: info.duration}]);
      selection = {kind: "clip", id: clip.id};
      playhead = clipStart(clips.indexOf(clip));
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
  addOverlay({type: "image", src: info.id, x: 1 - w - 0.03, y: 0.04, w, h});
});

const addSound = () => withBusy(async () => {
  const path = await pickFile("audio");
  if (!path) return;
  const info = await openFile("audio", path);
  change(() => {
    sounds.push({id: newId(), src: info.id, start: Math.round(clamp(playhead, 0, Math.max(0, total() - MIN_ITEM))),
                 length: info.duration, volume: 1});
    selection = {kind: "sound", id: sounds.at(-1).id};
  });
});

// ---------- preview playback ----------

video.addEventListener("loadedmetadata", () => {
  if (pendingTime !== null) video.currentTime = pendingTime;
  pendingTime = null;
});
video.addEventListener("seeked", () => {
  switching = false;
  if (playing && video.paused) video.play().catch(() => {});
  renderFrameState();
});
video.addEventListener("error", () => {
  const source = sources[video.dataset.src];
  setStatus(`브라우저에서 재생할 수 없는 파일입니다${source ? ` (${source.name})` : ""}. H.264 MP4로 변환한 뒤 열어 주세요.`);
});

function loadAndSeek(src, time) {
  if (video.dataset.src !== src) {
    video.dataset.src = src;
    switching = true;
    pendingTime = time;
    video.src = "/api/media/" + src;
  } else if (pendingTime !== null) {
    pendingTime = time;  // Still loading this file; seek once it is ready.
  } else {
    video.currentTime = time;
  }
}

// Show the picture at timeline time t; the last frame stands in for the end.
function showFrame(t) {
  const spot = locate(t);
  if (!spot) { current = -1; return; }
  current = spot.index;
  const clip = clips[current];
  const offset = Math.min(t - spot.start, Math.max(0, lengthOf(clip) - sources[clip.src].frame));
  loadAndSeek(clip.src, (clip.in + offset) / US);
}

function seek(t) {
  playhead = Math.round(clamp(t, 0, total()));
  showFrame(playhead);
  renderFrameState();
}

function play() {
  if (playing || !clips.length) return;
  if (playhead >= total() - 10_000) playhead = 0;
  playing = true;
  showFrame(playhead);
  if (!switching) video.play().catch(() => {});
  const loop = ++playLoop;  // A pause and play within one frame must not leave two loops.
  requestAnimationFrame(() => tick(loop));
  renderControls();
}

function pause() {
  playing = false;
  video.pause();
  syncSounds();
  renderControls();
}

const togglePlay = () => (playing ? pause() : play());

// Runs every animation frame while playing. Moving to the next clip starts one
// frame early, while the last kept frame is still on screen: seeking takes a
// moment, and starting it late shows frames that were cut out.
function tick(loop) {
  if (!playing || loop !== playLoop) return;
  const clip = clips[current];
  if (!clip) { pause(); return; }
  if (!switching && !video.seeking) {
    const time = Math.round(video.currentTime * US);
    playhead = clipStart(current) + clamp(time - clip.in, 0, lengthOf(clip));
    if (time >= clip.out - sources[clip.src].frame || video.ended) advance();
  }
  syncSounds();
  renderFrameState();
  requestAnimationFrame(() => tick(loop));
}

function advance() {
  const clip = clips[current], next = clips[current + 1];
  if (!next) {
    playhead = total();
    pause();
    return;
  }
  current += 1;
  playhead = clipStart(current);
  if (next.src !== clip.src || next.in !== clip.out) loadAndSeek(next.src, next.in / US);
}

function syncSounds() {
  for (const [id, audio] of players) {
    if (!sounds.some(sound => sound.id === id)) { audio.pause(); players.delete(id); }
  }
  for (const sound of sounds) {
    let audio = players.get(sound.id);
    if (!audio) {
      audio = new Audio("/api/media/" + sound.src);
      audio.preload = "auto";
      players.set(sound.id, audio);
    }
    audio.volume = Math.min(1, sound.volume);
    const offset = playhead - sound.start;
    if (playing && !switching && offset >= 0 && offset < sound.length) {
      if (audio.paused) {
        audio.currentTime = offset / US;
        audio.play().catch(() => {});
      } else if (Math.abs(audio.currentTime * US - offset) > 250_000) {
        audio.currentTime = offset / US;
      }
    } else if (!audio.paused) {
      audio.pause();
    }
  }
}

// ---------- preview overlays ----------

function layoutStage() {
  const {width, height} = outputSize();
  const box = viewer.getBoundingClientRect();
  const scale = Math.min(box.width / width, box.height / height);
  stage.style.width = Math.floor(width * scale) + "px";
  stage.style.height = Math.floor(height * scale) + "px";
}

function textImage(item) {
  const {width, height} = outputSize();
  const w = Math.max(2, Math.round(item.w * width)), h = Math.max(2, Math.round(item.h * height));
  const key = `${item.text}|${item.color}|${w}x${h}`;
  if (!textImages.has(key)) {
    if (textImages.size > 100) textImages.clear();
    textImages.set(key, drawText(item, w, h).toDataURL("image/png"));
  }
  return textImages.get(key);
}

// Draw a caption at its exported pixel size; the export overlays this PNG.
function drawText(item, w, h) {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const context = canvas.getContext("2d");
  context.font = textFont(h);
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.lineJoin = "round";
  context.lineWidth = Math.max(2, h * 0.1);
  context.strokeStyle = "rgba(0, 0, 0, 0.85)";
  context.fillStyle = item.color;
  const maxWidth = Math.max(1, w - context.lineWidth * 2);
  context.strokeText(item.text, w / 2, h / 2, maxWidth);
  context.fillText(item.text, w / 2, h / 2, maxWidth);
  return canvas;
}

function blurPixels(item) {
  const {height} = outputSize();
  return Math.max(1, height * item.strength / 4000) * stage.clientHeight / height;
}

function place(element, item) {
  element.style.left = item.x * 100 + "%";
  element.style.top = item.y * 100 + "%";
  element.style.width = item.w * 100 + "%";
  element.style.height = item.h * 100 + "%";
}

function renderLayer() {
  layer.replaceChildren();
  for (const item of overlays) {
    const element = document.createElement("div");
    element.className = `overlay ${item.type}` + (selection?.id === item.id ? " selected" : "")
      + (item.shape === "ellipse" ? " ellipse" : "");
    element.dataset.id = item.id;
    place(element, item);
    if (item.type === "mosaic") {
      if (item.style === "pixel") element.append(document.createElement("canvas"));
      else element.style.backdropFilter = element.style.webkitBackdropFilter = `blur(${blurPixels(item)}px)`;
    } else {
      const image = document.createElement("img");
      image.alt = "";
      image.draggable = false;
      image.src = item.type === "image" ? "/api/media/" + item.src : textImage(item);
      element.append(image);
    }
    if (selection?.id === item.id) {
      const handle = document.createElement("span");
      handle.className = "handle";
      element.append(handle);
    }
    layer.append(element);
  }
  renderFrameState();
}

// Pixel mosaic preview: draw the covered part of the picture into a tiny
// canvas that the page scales up without smoothing, like the export does.
function drawMosaics() {
  if (!video.videoWidth || stage.hidden) return;
  const {height} = outputSize();
  const sw = stage.clientWidth, sh = stage.clientHeight;
  const scale = Math.min(sw / video.videoWidth, sh / video.videoHeight);
  const left = (sw - video.videoWidth * scale) / 2, top = (sh - video.videoHeight * scale) / 2;
  for (const element of layer.children) {
    const item = find("overlay", element.dataset.id);
    const canvas = element.querySelector("canvas");
    if (!item || !canvas || element.hidden) continue;
    const block = Math.max(2, Math.round(height * item.strength / 2000)) * sh / height;
    const boxW = item.w * sw, boxH = item.h * sh;
    const cols = Math.max(1, Math.round(boxW / block)), rows = Math.max(1, Math.round(boxH / block));
    if (canvas.width !== cols || canvas.height !== rows) { canvas.width = cols; canvas.height = rows; }
    const context = canvas.getContext("2d");
    context.fillStyle = "#000";
    context.fillRect(0, 0, cols, rows);
    context.drawImage(video, (item.x * sw - left) / scale, (item.y * sh - top) / scale,
                      boxW / scale, boxH / scale, 0, 0, cols, rows);
  }
}

function showItem(item) {
  if (item && selection?.kind === "overlay" && !(item.start <= playhead && playhead < item.end)) {
    seek(item.start);
  }
}

layer.addEventListener("pointerdown", event => {
  if (drawing) { drawMosaic(event); return; }
  const element = event.target.closest(".overlay");
  if (!element) { select(null); return; }
  const item = find("overlay", element.dataset.id);
  if (!item) return;
  if (selection?.id !== item.id) select({kind: "overlay", id: item.id});
  const target = layer.querySelector(`[data-id="${item.id}"]`);
  const resizing = event.target.classList.contains("handle");
  const origin = {...item}, startX = event.clientX, startY = event.clientY;
  const sw = stage.clientWidth, sh = stage.clientHeight;
  beginChange();
  layer.setPointerCapture(event.pointerId);
  const move = moveEvent => {
    const dx = (moveEvent.clientX - startX) / sw, dy = (moveEvent.clientY - startY) / sh;
    if (resizing) {
      let w = clamp(origin.w + dx, 0.02, 1 - origin.x), h = clamp(origin.h + dy, 0.02, 1 - origin.y);
      if (item.type !== "mosaic") {  // Pictures and captions keep their shape.
        const ratio = origin.h / origin.w;
        h = w * ratio;
        if (origin.y + h > 1) { h = 1 - origin.y; w = h / ratio; }
      }
      item.w = w;
      item.h = h;
    } else {
      item.x = clamp(origin.x + dx, 0, 1 - item.w);
      item.y = clamp(origin.y + dy, 0, 1 - item.h);
    }
    place(target, item);
    drawMosaics();
  };
  const up = () => {
    layer.removeEventListener("pointermove", move);
    layer.removeEventListener("pointerup", up);
    layer.removeEventListener("pointercancel", up);
    endChange();
    refresh();
  };
  layer.addEventListener("pointermove", move);
  layer.addEventListener("pointerup", up);
  layer.addEventListener("pointercancel", up);
  event.preventDefault();
});

// ---------- timeline ----------

const x = t => PAD + t / US * pps;
const timeAt = clientX => (clientX - content.getBoundingClientRect().left - PAD) / pps * US;

function rows(items, startOf, endOf) {
  const ends = [], placed = new Map();
  for (const item of [...items].sort((a, b) => startOf(a) - startOf(b))) {
    let row = ends.findIndex(end => end <= startOf(item));
    if (row < 0) { row = ends.length; ends.push(0); }
    ends[row] = endOf(item);
    placed.set(item.id, row);
  }
  return {placed, count: Math.max(1, ends.length)};
}

function block(kind, type, id, start, length, label, title) {
  const element = document.createElement("div");
  element.className = `item ${kind} ${type}` + (selection?.id === id ? " selected" : "");
  element.dataset.kind = kind;
  element.dataset.id = id;
  element.style.left = x(start) + "px";
  element.style.width = Math.max(4, length / US * pps) + "px";
  element.textContent = label;
  element.title = title;
  return element;
}

function edges(element, names) {
  for (const name of names) {
    const edge = document.createElement("span");
    edge.className = "edge";
    edge.dataset.edge = name;
    element.append(edge);
  }
}

function renderTimeline() {
  const length = total();
  const fit = (scroller.clientWidth - PAD * 2) / Math.max(1, length / US);
  pps = zoom ?? Math.max(0.05, fit);
  content.style.width = Math.max(scroller.clientWidth, x(length) + PAD) + "px";

  const ruler = $("ruler");
  ruler.replaceChildren();
  const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
  const step = steps.find(s => s * pps >= 80) ?? 3600;
  for (let i = 0; i <= Math.floor(length / US / step + 1e-9); i++) {
    const t = Math.round(i * step * US);
    const tick = document.createElement("span");
    tick.className = "tick";
    tick.style.left = x(t) + "px";
    tick.textContent = step < 1 ? clock(t) : clock(t).slice(0, -3);
    ruler.append(tick);
  }

  const tones = new Map();
  const videoLane = $("lane-video");
  videoLane.replaceChildren();
  let start = 0;
  for (const clip of clips) {
    if (!tones.has(clip.src)) tones.set(clip.src, tones.size % 3);
    const source = sources[clip.src];
    const element = block("clip", "clip", clip.id, start, lengthOf(clip), source.name,
                          `${source.name}\n원본 ${clock(clip.in)} – ${clock(clip.out)}`);
    element.dataset.tone = tones.get(clip.src);
    videoLane.append(element);
    start += lengthOf(clip);
  }

  const effectLane = $("lane-effects");
  effectLane.replaceChildren();
  const effectRows = rows(overlays, item => item.start, item => item.end);
  for (const item of overlays) {
    const label = item.type === "mosaic" ? (item.style === "pixel" ? "모자이크" : "흐림")
      : item.type === "text" ? `“${item.text}”` : sources[item.src].name;
    const element = block("overlay", item.type, item.id, item.start, item.end - item.start, label,
                          `${label}\n${clock(item.start)} – ${clock(item.end)}`);
    element.style.top = 3 + effectRows.placed.get(item.id) * ROW + "px";
    edges(element, ["start", "end"]);
    effectLane.append(element);
  }

  const soundLane = $("lane-sounds");
  soundLane.replaceChildren();
  const soundRows = rows(sounds, item => item.start, item => item.start + item.length);
  for (const item of sounds) {
    const name = sources[item.src].name;
    const element = block("sound", "sound", item.id, item.start, item.length, name,
                          `${name}\n${clock(item.start)}부터 ${clock(item.length)}`);
    element.style.top = 3 + soundRows.placed.get(item.id) * ROW + "px";
    edges(element, ["end"]);
    soundLane.append(element);
  }

  for (const [lane, label, count] of [[effectLane, "label-effects", effectRows.count],
                                      [soundLane, "label-sounds", soundRows.count]]) {
    lane.style.height = $(label).style.height = count * ROW + 6 + "px";
  }
  $("label-video").style.height = videoLane.style.height = "50px";

  const marked = $("marked"), single = marks.in ?? marks.out;
  const markAt = markedRange() ?? (single !== null ? [single, single] : null);
  marked.hidden = !markAt;
  if (markAt) {
    marked.style.left = x(markAt[0]) + "px";
    marked.style.width = Math.max(2, (markAt[1] - markAt[0]) / US * pps) + "px";
  }
  renderFrameState();
}

function renderFrameState() {
  $("playhead").style.left = x(playhead) + "px";
  const now = showFrames && clips.length
    ? frameClock(playhead, sources[clips[locate(playhead).index].src].frame) : clock(playhead);
  $("time-now").textContent = now;
  $("time-total").textContent = " / " + (showFrames && clips.length
    ? frameClock(total(), sources[clips[0].src].frame) : clock(total()));
  $("playhead-time").textContent = clock(playhead);
  $("timecode").textContent = $("show-timecode").getAttribute("aria-pressed") === "true" && clips.length ? now : "";
  for (const element of layer.children) {
    if (!element.dataset.id) continue;  // The box being drawn.
    const item = find("overlay", element.dataset.id);
    element.hidden = !item || !(item.start <= playhead && playhead < item.end);
  }
  drawMosaics();
  if (playing) {
    const position = x(playhead);
    if (position < scroller.scrollLeft || position > scroller.scrollLeft + scroller.clientWidth - 30) {
      scroller.scrollLeft = position - 40;
    }
  }
}

// Snap a dragged time to the playhead, clip edges, or the ends within 8 pixels.
function snap(t) {
  const points = [0, total(), playhead];
  let edge = 0;
  for (const clip of clips) points.push(edge += lengthOf(clip));
  let best = t, distance = 8 / pps * US;
  for (const point of points) {
    if (Math.abs(point - t) < distance) { best = point; distance = Math.abs(point - t); }
  }
  return best;
}

function follow(event, move, done) {
  content.setPointerCapture(event.pointerId);
  const end = () => {
    content.removeEventListener("pointermove", move);
    content.removeEventListener("pointerup", end);
    content.removeEventListener("pointercancel", end);
    done?.();
  };
  content.addEventListener("pointermove", move);
  content.addEventListener("pointerup", end);
  content.addEventListener("pointercancel", end);
}

content.addEventListener("pointerdown", event => {
  if (!clips.length || event.button !== 0) return;
  const element = event.target.closest(".item");
  const kind = element?.dataset.kind;
  if (!element || kind === "clip") {
    if (kind === "clip") select({kind, id: element.dataset.id});
    else if (event.target.closest(".lane")) select(null);
    seek(timeAt(event.clientX));
    follow(event, moveEvent => seek(timeAt(moveEvent.clientX)));
    return;
  }
  const item = find(kind, element.dataset.id);
  select({kind, id: item.id});
  const edge = event.target.dataset.edge || "move";
  const origin = {...item}, startX = event.clientX, length = total();
  let moved = false;
  beginChange();
  follow(event, moveEvent => {
    if (Math.abs(moveEvent.clientX - startX) > 3) moved = true;
    if (!moved) return;
    const delta = (moveEvent.clientX - startX) / pps * US;
    if (kind === "overlay") {
      const span = origin.end - origin.start;
      if (edge === "start") item.start = Math.round(clamp(snap(origin.start + delta), 0, origin.end - MIN_ITEM));
      else if (edge === "end") item.end = Math.round(clamp(snap(origin.end + delta), origin.start + MIN_ITEM, length));
      else {
        item.start = Math.round(clamp(snap(origin.start + delta), 0, Math.max(0, length - span)));
        item.end = item.start + span;
      }
    } else if (edge === "end") {
      const end = snap(origin.start + origin.length + delta);
      item.length = Math.round(clamp(end - origin.start, MIN_ITEM, sources[item.src].duration));
    } else {
      item.start = Math.round(clamp(snap(origin.start + delta), 0, Math.max(0, length - MIN_ITEM)));
    }
    renderTimeline();
    renderFrameState();
  }, () => {
    endChange();
    if (!moved) showItem(item);
    refresh(true);
  });
});

function setZoom(factor) {
  const focus = playhead;
  zoom = factor === null ? null : clamp(pps * factor, 0.05, 400);
  renderTimeline();
  scroller.scrollLeft = x(focus) - scroller.clientWidth / 2;
}

scroller.addEventListener("wheel", event => {
  if (!event.ctrlKey) return;
  event.preventDefault();
  setZoom(event.deltaY < 0 ? 1.25 : 0.8);
}, {passive: false});

// ---------- inspector ----------

function element(tag, properties = {}, ...children) {
  const node = Object.assign(document.createElement(tag), properties);
  node.append(...children);
  return node;
}

function button(text, action, className = "") {
  return element("button", {type: "button", textContent: text, className, onclick: action});
}

function field(label, ...controls) {
  return element("div", {className: "field"}, element("label", {textContent: label}), ...controls);
}

// Apply an inspector edit to the selected item, live; one undo step per gesture.
function live(apply, finished) {
  const item = selected();
  if (!item) return;
  beginChange();
  apply(item);
  if (finished) { endChange(); refresh(true); } else { renderTimeline(); renderLayer(); }
}

function setTime(item, key, value) {
  const length = total();
  if (key === "start" && selection.kind === "overlay") item.start = clamp(value, 0, item.end - MIN_ITEM);
  else if (key === "end") item.end = clamp(value, item.start + MIN_ITEM, length);
  else if (key === "start") item.start = clamp(value, 0, Math.max(0, length - MIN_ITEM));
  else item.length = clamp(value, MIN_ITEM, sources[item.src].duration);
  item[key] = Math.round(item[key]);
}

function timeField(label, item, key) {
  const input = element("input", {type: "number", step: "0.01", min: "0", value: (item[key] / US).toFixed(2)});
  input.addEventListener("change", () => {
    if (Number.isFinite(input.valueAsNumber)) live(target => setTime(target, key, input.valueAsNumber * US), true);
  });
  const now = button("현재", () => live(target => setTime(target, key, key === "length"
    ? playhead - target.start : playhead), true));
  return field(label, input, now);
}

function rangeField(label, min, max, value, apply) {
  const input = element("input", {type: "range", min, max, value});
  input.addEventListener("input", () => live(item => apply(item, input.valueAsNumber), false));
  input.addEventListener("change", () => live(item => apply(item, input.valueAsNumber), true));
  return field(label, input);
}

function keyGuide() {
  const keys = [["Space", "재생 / 정지"], ["S", "재생 위치에서 분할"], ["Delete", "선택 항목 삭제"],
    ["I / O", "구간 시작 / 끝 표시"], ["Shift+Delete", "표시 구간 삭제"], ["Ctrl+C / V", "클립 복사 / 붙여넣기"],
    ["Ctrl+X", "클립 잘라내기"], ["Ctrl+Z / Y", "되돌리기 / 다시 실행"], ["← / →", "1프레임 이동 (Shift: 1초)"],
    ["Ctrl+S", "프로젝트 저장 (Shift: 다른 이름)"], ["Ctrl+O", "프로젝트 열기"], ["Ctrl+휠", "타임라인 확대 / 축소"]];
  return element("div", {className: "keys"}, ...keys.flatMap(([key, text]) => [
    element("kbd", {textContent: key}), element("span", {textContent: text})]));
}

function renderInspector(force = false) {
  const panel = $("inspector");
  const key = selection ? selection.kind + selection.id : "";
  if (!force && key === panel.dataset.key && panel.contains(document.activeElement)) return;
  panel.dataset.key = key;
  panel.replaceChildren();
  const item = selected();
  const title = $("inspector-title");
  if (!item) {
    title.textContent = "속성";
    panel.append(element("p", {className: "hint", textContent: clips.length
      ? "타임라인이나 미리보기에서 항목을 고르면 여기서 바꿀 수 있습니다." : "영상을 열면 편집을 시작합니다."}), keyGuide());
    return;
  }
  const remove = button("삭제", deleteSelection, "danger");
  if (selection.kind === "clip") {
    title.textContent = "영상 클립";
    panel.append(
      element("p", {className: "meta", textContent: sources[item.src].name}),
      field("원본", element("span", {textContent: `${clock(item.in)} – ${clock(item.out)}`})),
      field("길이", element("span", {textContent: clock(lengthOf(item))})),
      element("div", {className: "buttons"}, button("분할", splitAtPlayhead), button("복사", copySelection),
              button("잘라내기", cutSelection), remove),
      element("p", {className: "hint", textContent: "다른 곳에 넣으려면 복사(또는 잘라내기)한 뒤 재생 위치를 옮기고 붙여넣기를 누르세요."}));
    return;
  }
  if (selection.kind === "sound") {
    title.textContent = "효과음";
    panel.append(
      element("p", {className: "meta", textContent: sources[item.src].name}),
      timeField("시작", item, "start"), timeField("길이", item, "length"),
      rangeField("크기", 0, 200, Math.round(item.volume * 100), (target, value) => { target.volume = value / 100; }),
      element("div", {className: "buttons"}, remove),
      element("p", {className: "hint", textContent: "타임라인에서 끌어 옮기고, 오른쪽 끝을 끌어 길이를 줄입니다. 미리듣기는 100%까지만 커집니다."}));
    return;
  }
  title.textContent = {mosaic: "모자이크", image: "이미지", text: "텍스트"}[item.type];
  if (item.type === "image") panel.append(element("p", {className: "meta", textContent: sources[item.src].name}));
  if (item.type === "text") {
    const text = element("input", {type: "text", value: item.text});
    text.addEventListener("input", () => live(target => {
      const center = target.x + target.w / 2;
      target.text = text.value;
      target.w = textWidth(text.value, target.h);
      target.x = clamp(center - target.w / 2, 0, 1 - target.w);
    }, false));
    text.addEventListener("change", () => live(() => {}, true));
    const color = element("input", {type: "color", value: item.color});
    color.addEventListener("input", () => live(target => { target.color = color.value; }, false));
    color.addEventListener("change", () => live(() => {}, true));
    panel.append(field("내용", text), field("색", color));
  }
  panel.append(timeField("시작", item, "start"), timeField("끝", item, "end"));
  if (item.type === "mosaic") {
    const style = element("select", {name: "style"}, element("option", {value: "pixel", textContent: "모자이크 (픽셀)"}),
                          element("option", {value: "blur", textContent: "흐리게"}));
    style.value = item.style;
    style.addEventListener("change", () => live(target => { target.style = style.value; }, true));
    const shape = element("select", {name: "shape"}, element("option", {value: "rect", textContent: "사각형"}),
                          element("option", {value: "ellipse", textContent: "원형 (얼굴)"}));
    shape.value = item.shape || "rect";
    shape.addEventListener("change", () => live(target => { target.shape = shape.value; }, true));
    panel.append(field("방식", style), field("모양", shape),
                 rangeField("강도", 1, 100, item.strength, (target, value) => { target.strength = value; }));
  }
  const hint = item.type === "mosaic"
    ? "상자 안만 가려집니다. 미리보기에서 상자를 끌어 옮기고 오른쪽 아래 모서리로 크기를 바꿉니다. 다른 곳도 가리려면 ‘모자이크’를 다시 눌러 그리세요."
    : "미리보기에서 상자를 끌어 옮기고, 오른쪽 아래 모서리를 끌어 크기를 바꿉니다.";
  panel.append(element("div", {className: "buttons"}, remove),
               element("p", {className: "hint", textContent: hint + " 나타나는 시간은 타임라인에서 막대를 끌어 바꿉니다."}));
}

// ---------- page ----------

function select(next) {
  selection = next;
  renderTimeline();
  renderLayer();
  renderInspector(true);
  renderControls();
}

function renderControls() {
  const has = clips.length > 0, idle = engineReady && !busy;
  const enable = (id, on) => { $(id).disabled = !on; };
  enable("open-video", idle);
  enable("open-path", idle);
  for (const id of ["open-project", "open-project-empty", "restore"]) enable(id, idle);
  enable("save-project", idle && has);
  enable("save-as", idle && has);
  enable("add-video", idle && has);
  enable("export", idle && has);
  for (const id of ["split", "mark-in", "mark-out", "add-mosaic", "add-text", "play"]) enable(id, has && !busy);
  enable("add-image", idle && has);
  enable("add-sound", idle && has);
  enable("delete", Boolean(selected()) && !busy);
  enable("copy", selection?.kind === "clip" && !busy);
  enable("paste", Boolean(clipboard) && has && !busy);
  enable("delete-range", Boolean(markedRange()) && !busy);
  enable("undo", undoStack.length > 0 && !busy);
  enable("redo", redoStack.length > 0 && !busy);
  $("play").textContent = playing ? "❚❚" : "▶";
  $("play").setAttribute("aria-label", playing ? "정지" : "재생");
}

function refresh(forceInspector = false) {
  const signature = JSON.stringify(clips);
  $("empty").hidden = clips.length > 0;
  stage.hidden = clips.length === 0;
  renderTitle();
  if (snapshot() !== autosaved) scheduleAutosave();
  if (signature !== shownClips) {
    shownClips = signature;
    playhead = Math.min(playhead, total());
    layoutStage();
    if (clips.length) showFrame(playhead);
  }
  renderTimeline();
  renderLayer();
  renderInspector(forceInspector);
  renderControls();
}

async function exportVideo() {
  if (!clips.length || busy || !engineReady) return;
  pause();
  busy = true;
  renderControls();
  setStatus("MP4를 내보내는 중입니다… 영상 길이에 따라 몇 분 걸릴 수 있습니다.");
  try {
    const {width, height} = outputSize();
    const items = [];
    for (const item of overlays) {
      const box = {start: item.start, end: item.end, x: item.x, y: item.y, w: item.w, h: item.h};
      if (item.type === "mosaic") {
        items.push({type: "mosaic", style: item.style, strength: item.strength, shape: item.shape || "rect", ...box});
      } else if (item.type === "image") {
        items.push({type: "image", source: item.src, ...box});
      } else {
        const canvas = drawText(item, Math.max(2, Math.round(item.w * width)), Math.max(2, Math.round(item.h * height)));
        const png = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
        const picture = await post("/api/picture", png, "image/png");
        items.push({type: "image", source: picture.id, ...box});
      }
    }
    const project = {
      clips: clips.map(clip => ({source: clip.src, in: clip.in, out: clip.out})),
      overlays: items,
      sounds: sounds.map(sound => ({source: sound.src, start: sound.start, length: sound.length, volume: sound.volume})),
    };
    const result = await post("/api/export", {project});
    setStatus("저장했습니다 · " + result.path);
  } catch (error) {
    setStatus("내보내기 실패 · " + error.message);
  } finally {
    busy = false;
    renderControls();
  }
}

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
  time: () => { showFrames = !showFrames; renderFrameState(); },
  "show-timecode": () => {
    const on = $("show-timecode").getAttribute("aria-pressed") !== "true";
    $("show-timecode").setAttribute("aria-pressed", String(on));
    $("show-timecode").classList.toggle("active", on);
    renderFrameState();
  },
};

// Hovering the ruler shows the time under the pointer.
$("ruler").addEventListener("pointermove", event => {
  if (!clips.length) return;
  const t = clamp(timeAt(event.clientX), 0, total());
  $("hover-time").hidden = false;
  $("hover-time").style.left = x(t) + "px";
  $("hover-time").textContent = clock(t);
});
$("ruler").addEventListener("pointerleave", () => { $("hover-time").hidden = true; });
for (const [id, action] of Object.entries(actions)) $(id).addEventListener("click", action);

$("path-form").addEventListener("submit", event => {
  event.preventDefault();
  addVideo(async () => $("path").value);
});
$("jump-form").addEventListener("submit", event => {
  event.preventDefault();
  const t = parseClock($("jump").value);
  if (Number.isFinite(t)) { seek(t); $("jump").value = ""; $("jump").blur(); }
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
  const frame = clips.length ? sources[clips[locate(playhead).index].src].frame : 33_334;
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
  else if (key === "arrowleft") seek(playhead - (event.shiftKey ? US : frame));
  else if (key === "arrowright") seek(playhead + (event.shiftKey ? US : frame));
  else if (key === "escape") drawing ? stopDrawing("") : select(null);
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
  if (clips.length && dirty()) event.preventDefault();
});
const resized = new ResizeObserver(() => { layoutStage(); renderTimeline(); renderLayer(); });
resized.observe(viewer);
resized.observe(scroller);

fetch("/api/status").then(async response => {
  engineReady = response.ok;
  const body = await response.json();
  $("engine").textContent = engineReady ? body.message : "FFmpeg 설정 필요";
  if (!engineReady) setStatus(body.message);
}).catch(() => {
  $("engine").textContent = "편집 서버 연결 실패";
}).finally(() => {
  refresh(true);
  offerRestore();
});

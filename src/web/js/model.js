// The edit and its operations. Field names and defaults follow
// src/timeline.py (check_edit); the server completes anything left out.

import {US, app, clamp} from "./util.js";

export const MIN_ITEM = 100_000;  // Shortest overlay or sound the timeline lets you drag to.
export const STILL_FRAME = 33_334;  // Step for pictures and colour clips (30 fps).

export const GRADE = {exposure: 0, contrast: 0, saturation: 0, temperature: 0, tint: 0,
                      highlights: 0, shadows: 0, vignette: 0, sharpen: 0, preset: "none"};
export const TRANSFORM = {crop: {l: 0, t: 0, r: 0, b: 0}, flipH: false, flipV: false, rotate: 0,
                          zoom: 1, panX: 0, panY: 0};
export const TEXT_STYLE = {font: "", bold: true, italic: false, align: "center", stroke: "#000000",
                           strokeWidth: 14, shadow: 0, box: "#000000", boxOpacity: 0, lineHeight: 1.2};
export const SUBTITLE_STYLE = {font: "", size: 6, color: "#ffffff", outline: "#000000", outlineWidth: 3,
                               bold: true, box: "#000000", boxOpacity: 0, position: "bottom", margin: 6};
export const TRACKS = {videoMuted: false, effectsHidden: false, captionsHidden: false, soundsMuted: false,
                       effectsLocked: false, soundsLocked: false};

const copy = value => JSON.parse(JSON.stringify(value));

export const state = {
  sources: {},  // id -> {id, name, path, kind, duration, width, height, frame, audio, ...}
  canvas: null,  // null follows the first clip; else {width, height, fps, background}
  clips: [], overlays: [], sounds: [], markers: [],
  thumbnail: null,
  subtitles: {style: copy(SUBTITLE_STYLE), items: []},
  tracks: copy(TRACKS),
  bin: [],  // Source ids of every imported file, in import order.
  selection: null,  // The item the properties panel shows: {kind: "clip"|"overlay"|"sound"|"marker"|"caption", id}
  picked: [],  // Further selected items for group edits: [{kind, id}].
  playhead: 0,
  marks: {in: null, out: null},
  clipboard: null,
  projectPath: null,
};

let nextId = 1;
export const newId = () => "n" + nextId++;

// ---------- new items, with every field ----------

export function newClip(kind, fields) {
  const clip = {id: newId(), kind, in: 0, out: 0, fadeIn: 0, fadeOut: 0, fit: "fit",
                grade: {...copy(GRADE), lut: null}, transform: copy(TRANSFORM), transition: null};
  if (kind === "video") {
    Object.assign(clip, {source: null, speed: 1, volume: 1, muted: false, audioFadeIn: 0,
                         audioFadeOut: 0, denoise: 0});
  } else if (kind === "image") {
    Object.assign(clip, {source: null, kenBurns: null});
  } else {
    clip.color = "#000000";
  }
  return Object.assign(clip, fields);
}

export function newOverlay(type, fields) {
  if (type === "fade") return {id: newId(), type, ...fields};
  const item = {id: newId(), type, start: 0, end: 0, x: 0, y: 0, w: 0.2, h: 0.2, opacity: 1,
                fadeIn: 0, fadeOut: 0, blend: "normal", keys: [], ease: false};
  if (type === "mosaic") Object.assign(item, {style: "pixel", strength: 50, shape: "rect"});
  else if (type === "text") Object.assign(item, {text: "", color: "#ffffff", ...copy(TEXT_STYLE), typewriter: false});
  else if (type === "shape") Object.assign(item, {shape: "rect", color: "#ffdd00", fill: false, thickness: 6});
  else if (type === "video") Object.assign(item, {source: null, in: 0, volume: 1, muted: false, chroma: null});
  else item.source = null;
  return Object.assign(item, fields);
}

export function newSound(fields) {
  return {id: newId(), source: null, in: 0, start: 0, length: 0, volume: 1, fadeIn: 0, fadeOut: 0,
          duck: false, denoise: 0, ...fields};
}

export function audioEdit() {
  const {clips, overlays, sounds, tracks} = toEdit();
  return {
    clips, overlays: overlays.filter(item => item.type === "video"), sounds,
    tracks: {videoMuted: tracks.videoMuted, effectsHidden: tracks.effectsHidden, soundsMuted: tracks.soundsMuted},
  };
}

// ---------- time ----------

export const isVideo = clip => clip.kind === "video";

// A clip's length on the timeline; rounds like timeline.span on the server.
export function span(clip) {
  return isVideo(clip) ? Math.floor((clip.out - clip.in) / clip.speed + 0.5) : clip.out - clip.in;
}

export function frameOf(clip) {
  return isVideo(clip) ? state.sources[clip.source].frame : STILL_FRAME;
}

export function total() { return state.clips.reduce((sum, clip) => sum + span(clip), 0); }

export function clipStart(index) {
  let start = 0;
  for (let i = 0; i < index; i++) start += span(state.clips[i]);
  return start;
}

// The clip showing at timeline time t: {index, start}; the last clip holds the end.
export function locate(t) {
  let start = 0;
  const clips = state.clips;
  for (let index = 0; index < clips.length; index++) {
    const end = start + span(clips[index]);
    if (t < end || index === clips.length - 1) return {index, start};
    start = end;
  }
  return null;
}

// Source time of a clip at an offset into it on the timeline.
export const sourceAt = (clip, offset) => clip.in + offset * (isVideo(clip) ? clip.speed : 1);

export function outputSize() {
  if (state.canvas) return {width: state.canvas.width, height: state.canvas.height};
  const first = state.clips[0];
  if (!first || first.kind === "color") return {width: 1920, height: 1080};
  const source = state.sources[first.source];
  return {width: Math.max(2, Math.floor(source.width / 2) * 2), height: Math.max(2, Math.floor(source.height / 2) * 2)};
}

export function background() { return state.canvas ? state.canvas.background : "#000000"; }

// ---------- lookups ----------

export function listOf(kind) {
  return {clip: state.clips, overlay: state.overlays, sound: state.sounds, marker: state.markers,
          caption: state.subtitles.items}[kind];
}

export function find(kind, id) { return listOf(kind).find(item => item.id === id) || null; }

export const selected = () => (state.selection ? find(state.selection.kind, state.selection.id) : null);

// Where an overlay sits at timeline time t: its box, moved by its keyframes
// (render.keyed builds the same path). A mosaic keeps its first key's size.
export function boxAt(item, t) {
  const keys = item.keys;
  if (!keys.length) return {x: item.x, y: item.y, w: item.w, h: item.h};
  const local = t - item.start;
  let box;
  if (local <= keys[0].t) box = {...keys[0]};
  else if (local >= keys[keys.length - 1].t) box = {...keys[keys.length - 1]};
  else {
    const after = keys.findIndex(key => key.t > local);
    const a = keys[after - 1], b = keys[after];
    let f = (local - a.t) / (b.t - a.t);
    if (item.ease) f = 3 * f * f - 2 * f * f * f;
    const mix = name => a[name] + (b[name] - a[name]) * f;
    box = {x: mix("x"), y: mix("y"), w: mix("w"), h: mix("h")};
  }
  if (item.type === "mosaic") { box.w = keys[0].w; box.h = keys[0].h; }
  return box;
}

// The transition length on each cut, fitted into both clips (render.transition_lengths).
export function transitionLengths() {
  const clips = state.clips, lengths = [];
  let after = 0;
  for (let index = 0; index < clips.length - 1; index++) {
    const transition = clips[index].transition;
    if (!transition) { lengths.push(0); after = 0; continue; }
    const d = Math.max(0, Math.min(transition.duration, 2 * (span(clips[index]) - after), 2 * span(clips[index + 1])));
    lengths.push(d);
    after = d - Math.floor(d / 2);
  }
  lengths.push(0);
  return lengths;
}

// The transition showing at t: {index (the clip before the cut), start, d, cut, progress, type}.
export function transitionAt(t, lengths = transitionLengths()) {
  let cut = 0;
  for (let index = 0; index < state.clips.length - 1; index++) {
    cut += span(state.clips[index]);
    const d = lengths[index];
    if (!d) continue;
    const start = cut - Math.floor(d / 2);
    if (t >= start && t < start + d) {
      return {index, start, d, cut, progress: (t - start) / d, type: state.clips[index].transition.type};
    }
  }
  return null;
}

// An overlay's opacity at time t, with its fades.
export function alphaAt(item, t) {
  let alpha = item.opacity;
  if (item.fadeIn) alpha *= clamp((t - item.start) / item.fadeIn, 0, 1);
  if (item.fadeOut) alpha *= clamp((item.end - t) / item.fadeOut, 0, 1);
  return alpha;
}

export const visibleAt = (item, t) => item.start <= t && t < item.end;

export const fadeName = direction => direction === "in" ? "페이드 인" : "페이드 아웃";

export function pictureBrightness(t) {
  if (state.tracks.effectsHidden) return 1;
  let brightness = 1;
  for (const item of state.overlays) {
    if (item.type === "fade" && visibleAt(item, t)) {
      const progress = (t - item.start) / (item.end - item.start);
      brightness *= item.direction === "in" ? progress : 1 - progress;
    }
  }
  return brightness;
}

// ---------- edits ----------

// Split the clip under t and return the index of the clip that starts at t.
// Points within a frame of a clip edge snap to it instead of leaving a sliver.
export function splitAt(t) {
  const clips = state.clips;
  let start = 0;
  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i], end = start + span(clip);
    if (t <= start) return i;
    if (t < end) {
      const frame = frameOf(clip);
      if (t - start < frame) return i;
      if (end - t < frame) return i + 1;
      const offset = Math.round(t - start);
      if (isVideo(clip)) {
        const cut = clip.in + Math.round(offset * clip.speed);
        clips.splice(i, 1, {...copy(clip), out: cut, fadeOut: 0, audioFadeOut: 0, transition: null},
                     {...copy(clip), id: newId(), in: cut, fadeIn: 0, audioFadeIn: 0});
      } else {  // Pictures and colours always start at 0.
        clips.splice(i, 1, {...copy(clip), out: offset, fadeOut: 0, transition: null},
                     {...copy(clip), id: newId(), out: clip.out - offset, fadeIn: 0});
      }
      return i + 1;
    }
    start = end;
  }
  return clips.length;
}

// Move timed items at or after `at` by `length` (ripple). Overlays spanning
// `at` stretch so they keep covering the same picture.
function shiftAfter(at, length) {
  for (const item of state.overlays) {
    if (item.start >= at) item.start += length;
    if (item.end > at) item.end += length;
  }
  for (const item of state.subtitles.items) {
    if (item.start >= at) item.start += length;
    if (item.end > at) item.end += length;
  }
  for (const item of state.sounds) if (item.start >= at) item.start += length;
  for (const item of state.markers) if (item.t >= at) item.t += length;
  if (state.thumbnail !== null && state.thumbnail >= at) state.thumbnail += length;
}

// Change the clip at `index` (its range or speed) and move what follows by
// the change in its length, as a ripple edit would.
export function retimeClip(index, apply) {
  const clip = state.clips[index];
  const end = clipStart(index) + span(clip), before = span(clip);
  apply(clip);
  const delta = span(clip) - before;
  if (delta > 0) shiftAfter(end, delta);
  else if (delta < 0) collapse(end + delta, end);
}

// Remove the time [from, to) from overlays, captions, sounds, and markers.
function collapse(from, to) {
  const removed = to - from;
  const move = t => (t <= from ? t : t < to ? from : t - removed);
  for (const item of [...state.overlays, ...state.subtitles.items]) {
    item.start = move(item.start);
    item.end = move(item.end);
  }
  state.overlays = state.overlays.filter(item => item.end - item.start >= MIN_ITEM / 10);
  state.subtitles.items = state.subtitles.items.filter(item => item.end - item.start >= MIN_ITEM / 10);
  state.sounds = state.sounds.flatMap(item => {
    const end = item.start + item.length;
    if (end <= from) return [item];
    if (item.start >= to) return [{...item, start: item.start - removed}];
    const before = item.start < from
      ? {...item, length: from - item.start, fadeOut: 0}
      : null;
    const after = end > to
      ? {...item, id: before ? newId() : item.id, start: from, length: end - to,
        in: item.in + to - item.start, fadeIn: 0}
      : null;
    return [before, after].filter(Boolean);
  });
  for (const item of state.markers) item.t = move(item.t);
  if (state.thumbnail !== null) {
    state.thumbnail = state.thumbnail >= from && state.thumbnail < to ? null : move(state.thumbnail);
  }
}

export function insertClips(t, pieces) {
  const index = splitAt(t);
  const at = clipStart(index);
  const added = pieces.map(piece => ({...copy(piece), id: newId()}));
  state.clips.splice(index, 0, ...added);
  shiftAfter(at, added.reduce((sum, clip) => sum + span(clip), 0));
  return added;
}

// Remove [a, b) from the edit; everything after it moves left with the video.
export function removeRange(a, b) {
  const first = splitAt(a), last = splitAt(b);
  const from = clipStart(first);
  const removed = state.clips.slice(first, last).reduce((sum, clip) => sum + span(clip), 0);
  state.clips.splice(first, last - first);
  if (removed) collapse(from, from + removed);
}

export function markedRange() {
  const {marks} = state;
  if (marks.in === null || marks.out === null) return null;
  const [a, b] = [Math.min(marks.in, marks.out), Math.max(marks.in, marks.out)];
  return b > a ? [a, b] : null;
}

// ---------- history ----------

const history = {undo: [], redo: [], pending: null};

export const snapshot = () => JSON.stringify({
  canvas: state.canvas, clips: state.clips, overlays: state.overlays, sounds: state.sounds,
  markers: state.markers, thumbnail: state.thumbnail, subtitles: state.subtitles, tracks: state.tracks, bin: state.bin,
});

function restore(text) {
  Object.assign(state, JSON.parse(text));
}

// Put the edit back as a snapshot had it (during a drag), without touching history.
export const restoreSnapshot = restore;

export function beginChange() { if (history.pending === null) history.pending = snapshot(); }

export function endChange() {
  if (history.pending !== null && history.pending !== snapshot()) {
    history.undo.push(history.pending);
    if (history.undo.length > 200) history.undo.shift();
    history.redo = [];
  }
  history.pending = null;
}

export function change(apply) {
  beginChange();
  apply();
  endChange();
  app.refresh();
}

function travel(from, to) {
  if (!from.length) return;
  to.push(snapshot());
  restore(from.pop());
  if (state.selection && !selected()) state.selection = null;
  state.playhead = Math.min(state.playhead, total());
  app.refresh(true);
}

export const undo = () => travel(history.undo, history.redo);
export const redo = () => travel(history.redo, history.undo);
export const canUndo = () => history.undo.length > 0;
export const canRedo = () => history.redo.length > 0;

export function resetHistory() {
  history.undo = [];
  history.redo = [];
  history.pending = null;
}

// ---------- the edit as the server stores it ----------

const withoutId = ({id, ...item}) => item;

export function toEdit() {
  return {
    canvas: state.canvas,
    clips: state.clips.map(withoutId),
    overlays: state.overlays.map(withoutId),
    sounds: state.sounds.map(withoutId),
    markers: state.markers.map(withoutId),
    thumbnail: state.thumbnail,
    subtitles: {style: state.subtitles.style, items: state.subtitles.items.map(withoutId)},
    tracks: state.tracks,
    bin: state.bin,
  };
}

// Load a checked edit whose sources are named by `ids` (file key -> source id).
export function loadEdit(edit, ids) {
  const withSource = item => ({
    ...item, id: newId(), ...(item.source ? {source: ids[item.source]} : {}),
    ...(item.grade?.lut ? {grade: {...item.grade, lut: ids[item.grade.lut]}} : {}),
  });
  state.canvas = edit.canvas;
  state.clips = edit.clips.map(withSource);
  state.thumbnail = Number.isInteger(edit.thumbnail) && edit.thumbnail < total() ? edit.thumbnail : null;
  state.overlays = edit.overlays.map(withSource);
  state.sounds = edit.sounds.map(withSource);
  state.markers = edit.markers.map(withSource);
  state.subtitles = {style: edit.subtitles.style, items: edit.subtitles.items.map(withSource)};
  state.tracks = edit.tracks;
  state.bin = edit.bin.map(key => ids[key]);
  for (const item of [...state.clips, ...state.overlays, ...state.sounds]) {
    if (item.source && !state.bin.includes(item.source)) state.bin.push(item.source);
  }
}

// Every selected item: the one in the properties panel and any picked with it.
export function allSelected() {
  const items = [];
  for (const pick of [state.selection, ...state.picked]) {
    if (!pick) continue;
    const item = find(pick.kind, pick.id);
    if (item && !items.some(other => other.item === item)) items.push({kind: pick.kind, item});
  }
  return items;
}

export const isPicked = id => state.selection?.id === id || state.picked.some(pick => pick.id === id);

export const EMPTY_SNAPSHOT = snapshot();

// Preview playback. Two <video> elements take turns: while one plays the
// current clip, the other already waits at the start of the next one, so a cut
// switches pictures without seeking. Across a transition both play at once:
// the clip before runs on past its end and the clip after starts early, as
// the export's handles do. Pictures, captions, and effects are drawn by the
// compositor (gl.js); sound goes through Web Audio so volumes above 100% and
// fades are heard as exported.

import {US, $, app, clamp, pixelBox, setStatus} from "./util.js";
import {alphaAt, background, boxAt, clipStart, frameOf, isVideo, locate, markedRange, outputSize,
        pictureBrightness, span, state, total, transitionAt, transitionLengths, visibleAt} from "./model.js";
import {activeCaption, captionOverlay, overlayDrawing} from "./text.js";

export let compositor = null;
// rate: preview speed (0.25-2). reverse: J shuttle speed backwards (0 when off).
// loop: play the marked range over and over.
export const engine = {playing: false, current: -1, active: 0, rate: 1, reverse: 0, loop: false};

const slots = [];
let loop = 0, lastTick = 0, trailing = null;  // trailing: the slot finishing a transition.
const lastDraws = new Map();  // clip id -> its last good draw, shown while a seek finishes.
const images = new Map();   // source id -> <img>
const luts = new Map();     // source id -> {key, size, data} or "loading"
const pips = new Map();     // overlay id -> <video>
const players = new Map();  // sound id -> <audio>
const drawn = [];           // Debug log of drawn frames: [slot, media time]; tests read it.

// ---------- audio ----------

let context = null, master = null, detector = null, levels = null;
let attenuation = 1, lastLevel = 0;
const gains = new WeakMap();

function audioContext() {
  if (!context) {
    try {
      context = new AudioContext();
      master = context.createGain();
      master.connect(context.destination);
      detector = context.createAnalyser();
      detector.fftSize = 1024;
      levels = new Float32Array(detector.fftSize);
    } catch {
      context = false;  // Fall back to the elements' own volume (at most 100%).
    }
  }
  if (context && context.state === "suspended") context.resume().catch(() => {});
  return context;
}

function setGain(media, value, backing = false) {
  if (context && !gains.has(media)) {
    try {
      const source = context.createMediaElementSource(media);
      const gain = context.createGain();
      source.connect(gain).connect(master);
      gains.set(media, {node: gain, listening: false});
    } catch {
      gains.set(media, null);
    }
  }
  const entry = gains.get(media);
  if (entry) {
    const listening = !backing;
    if (listening !== entry.listening) {
      if (listening) entry.node.connect(detector);
      else entry.node.disconnect(detector);
      entry.listening = listening;
    }
    media.volume = 1;
    entry.node.gain.value = value;
  } else {
    media.volume = clamp(value, 0, 1);
  }
}

function ducking() {
  if (!engine.playing || !detector) { attenuation = 1; lastLevel = 0; return 1; }
  detector.getFloatTimeDomainData(levels);
  const rms = Math.sqrt(levels.reduce((sum, sample) => sum + sample * sample, 0) / levels.length);
  const target = rms > 0.025 ? Math.pow(0.025 / rms, 0.875) : 1;
  const now = performance.now(), smoothing = target < attenuation ? 25 : 280;
  attenuation += (target - attenuation) * (1 - Math.exp(-(lastLevel ? now - lastLevel : 16) / smoothing));
  lastLevel = now;
  return attenuation;
}

// ---------- the two clip players ----------

function makeSlot(id, number) {
  const el = $(id);
  const slot = {el, number, source: null, index: -1, pendingTime: null, frameTime: null, version: 0};
  el.addEventListener("loadedmetadata", () => {
    if (slot.pendingTime !== null) el.currentTime = slot.pendingTime;
    slot.pendingTime = null;
  });
  el.addEventListener("seeked", () => {
    if (engine.playing && el.paused && shouldPlay(slot)) el.play().catch(() => {});
    app.renderFrame();
  });
  el.addEventListener("error", () => {
    const source = state.sources[slot.source];
    setStatus(`브라우저에서 재생할 수 없는 파일입니다${source ? ` (${source.name})` : ""}. H.264 MP4로 변환한 뒤 열어 주세요.`);
  });
  const presented = (now, metadata) => {
    slot.frameTime = metadata.mediaTime;
    slot.version += 1;
    if (!engine.playing) app.renderFrame();
    el.requestVideoFrameCallback(presented);
  };
  el.requestVideoFrameCallback(presented);
  return slot;
}

const ready = slot => slot.pendingTime === null && !slot.el.seeking && slot.el.readyState >= 2;

// The source time (µs) a clip shows at timeline time t, inside its file.
function sourceTime(index, t) {
  const clip = state.clips[index];
  const time = clip.in + (t - clipStart(index)) * clip.speed;
  return clamp(Math.round(time), 0, Math.max(0, state.sources[clip.source].duration - frameOf(clip)));
}

// Load a clip into a slot, paused at timeline time t (which may lie in a handle).
function prepare(slot, index, t) {
  const clip = state.clips[index];
  slot.index = index;
  if (!clip || !isVideo(clip)) return;
  slot.el.playbackRate = clip.speed * engine.rate;
  const time = sourceTime(index, t) / US;
  if (slot.source !== clip.source) {
    slot.source = clip.source;
    slot.frameTime = null;
    slot.pendingTime = time;
    slot.el.src = "/api/media/" + clip.source;
  } else if (slot.pendingTime !== null) {
    slot.pendingTime = time;  // Still loading this file; seek once it is ready.
  } else if (Math.abs(slot.el.currentTime - time) > 1e-6 || slot.el.seeking) {
    slot.el.currentTime = time;
  }
}

function contiguous(clip, next) {
  return isVideo(clip) && isVideo(next) && next.source === clip.source && next.in === clip.out
    && next.speed === clip.speed && !clip.transition;
}

const slotFor = index => slots.find(slot => slot.index === index && slot.source === state.clips[index]?.source);

// A playing slot keeps playing while its clip shows: its own span, or a transition next to it.
function shouldPlay(slot) {
  const t = state.playhead, index = slot.index, clip = state.clips[index];
  if (!clip || !isVideo(clip) || slot.source !== clip.source) return false;
  const window = transitionAt(t);
  if (window && (window.index === index || window.index + 1 === index)) return true;
  return index === engine.current;
}

// Wait in the other slot for the clip after the current one, at the time it first shows.
function prepareNext() {
  const lengths = transitionLengths();
  const clip = state.clips[engine.current], next = state.clips[engine.current + 1];
  if (!clip || !next || !isVideo(next) || contiguous(clip, next)) return;
  const other = slots[1 - engine.active];
  if (other === trailing) return;
  const first = clipStart(engine.current + 1) - Math.floor(lengths[engine.current] / 2);
  if (other.index !== engine.current + 1 || other.source !== next.source) prepare(other, engine.current + 1, first);
}

// Show the picture at timeline time t; the last frame stands in for the end.
export function showFrame(t) {
  const spot = locate(t);
  trailing = null;
  if (!spot) {
    engine.current = -1;
    app.renderFrame();
    return;
  }
  engine.current = spot.index;
  const clip = state.clips[spot.index];
  const at = Math.min(t, spot.start + Math.max(0, span(clip) - frameOf(clip)));
  if (isVideo(clip)) prepare(slots[engine.active], spot.index, at);
  const window = transitionAt(t);
  if (window) {  // Both clips of the transition show; the other one waits in the other slot.
    const neighbour = window.index === spot.index ? spot.index + 1 : window.index;
    if (isVideo(state.clips[neighbour])) prepare(slots[1 - engine.active], neighbour, t);
  } else {
    prepareNext();
  }
  app.renderFrame();
}

export function seek(t) {
  state.playhead = Math.round(clamp(t, 0, total()));
  showFrame(state.playhead);
  syncMedia();
}

export function play() {
  stopReverse();
  if (engine.playing || !state.clips.length) return;
  audioContext();
  const range = engine.loop ? markedRange() : null;
  if (range && (state.playhead < range[0] || state.playhead >= range[1] - 10_000)) state.playhead = range[0];
  else if (state.playhead >= total() - 10_000) state.playhead = 0;
  engine.playing = true;
  showFrame(state.playhead);
  for (const slot of slots) if (shouldPlay(slot) && ready(slot)) slot.el.play().catch(() => {});
  lastTick = performance.now();
  const token = ++loop;  // A pause and play within one frame must not leave two loops.
  requestAnimationFrame(now => tick(now, token));
  app.renderControls();
}

export function pause() {
  stopReverse();
  engine.playing = false;
  for (const slot of slots) slot.el.pause();
  syncMedia();
  app.renderControls();
  app.renderFrame();
}

export const togglePlay = () => (engine.playing ? pause() : play());

function tick(now, token) {
  if (!engine.playing || token !== loop) return;
  const clip = state.clips[engine.current];
  if (!clip) { pause(); return; }
  const start = clipStart(engine.current), length = span(clip);
  if (isVideo(clip)) {
    const slot = slots[engine.active];
    if (slot.source === clip.source && slot.index === engine.current && ready(slot)) {
      const time = Math.round(slot.el.currentTime * US);
      state.playhead = start + clamp(Math.round((time - clip.in) / clip.speed), 0, length);
      const shown = slot.frameTime === null ? 0 : Math.round(slot.frameTime * US);
      if (time >= clip.out || shown >= clip.out || slot.el.ended) advance();
      else if (slot.el.paused) slot.el.play().catch(() => {});
    }
  } else {
    state.playhead = Math.min(start + length, state.playhead + Math.round((now - lastTick) * 1000 * engine.rate));
    if (state.playhead >= start + length) advance();
  }
  // Start the next clip when its transition begins; stop the last one when it ends.
  const window = transitionAt(state.playhead);
  if (window && window.index === engine.current) {
    const other = slotFor(engine.current + 1);
    if (other && ready(other) && other.el.paused) {
      other.el.playbackRate = state.clips[engine.current + 1].speed * engine.rate;
      other.el.play().catch(() => {});
    }
  }
  if (trailing && !(window && window.index + 1 === engine.current)) {
    trailing.el.pause();
    trailing = null;
    prepareNext();
  }
  const range = engine.loop ? markedRange() : null;
  if (range && state.playhead >= range[1]) {  // Back to the start of the marked range.
    for (const slot of slots) slot.el.pause();
    state.playhead = range[0];
    showFrame(range[0]);
  }
  lastTick = now;
  syncMedia();
  app.renderFrame();
  if (engine.playing) requestAnimationFrame(next => tick(next, token));
}

function advance() {
  const clip = state.clips[engine.current], next = state.clips[engine.current + 1];
  if (!next) {
    state.playhead = total();
    pause();
    return;
  }
  engine.current += 1;
  state.playhead = clipStart(engine.current);
  if (contiguous(clip, next)) return;  // The same video plays on.
  const old = slots[engine.active];
  if (isVideo(next)) {
    const other = slots[1 - engine.active];
    if (other.index !== engine.current || other.source !== next.source) prepare(other, engine.current, state.playhead);
    engine.active = other.number;
    other.el.playbackRate = next.speed * engine.rate;
    if (ready(other) && other.el.paused) other.el.play().catch(() => {});
  }
  if (isVideo(clip)) {
    if (transitionAt(state.playhead)) trailing = old;  // It plays on into its handle.
    else old.el.pause();
  }
  prepareNext();
}

// Preview speed: the clips, sounds, and inserted videos all follow it.
export function setRate(rate) {
  engine.rate = rate;
  for (const slot of slots) {
    const clip = state.clips[slot.index];
    if (clip && isVideo(clip)) slot.el.playbackRate = clip.speed * rate;
  }
  for (const audio of players.values()) audio.playbackRate = rate;
  for (const media of pips.values()) media.playbackRate = rate;
}

// J shuttle: step backwards through the edit, drawing frames as seeks finish.
let reverseLoop = 0;

export function shuttleBack() {
  if (engine.playing) pause();
  engine.reverse = engine.reverse ? Math.min(engine.reverse * 2, 8) : 1;
  const token = ++reverseLoop;
  let last = performance.now();
  const step = now => {
    if (token !== reverseLoop || !engine.reverse) return;
    const slot = slots[engine.active];
    const clip = state.clips[engine.current];
    if (!clip || !isVideo(clip) || ready(slot)) {
      const t = Math.max(0, state.playhead - Math.round((now - last) * 1000 * engine.reverse));
      last = now;
      app.seek(t);
      if (t === 0) { stopReverse(); app.renderControls(); return; }
    }
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
  app.renderControls();
}

export function stopReverse() {
  engine.reverse = 0;
  reverseLoop += 1;
}

// ---------- sounds and picture-in-picture videos ----------

function syncPlayer(media, offset, length, gain, drift, backing = false) {
  setGain(media, gain, backing);
  if (engine.playing && offset >= 0 && offset < length) {
    if (media.paused) {
      media.currentTime = offset / US;
      media.play().catch(() => {});
    } else if (Math.abs(media.currentTime * US - offset) > drift) {
      media.currentTime = offset / US;
    }
  } else if (!media.paused) {
    media.pause();
  }
}

function fadeGain(volume, offset, length, fadeIn, fadeOut) {
  let gain = volume;
  if (fadeIn) gain *= clamp(offset / fadeIn, 0, 1);
  if (fadeOut) gain *= clamp((length - offset) / fadeOut, 0, 1);
  return gain;
}

function clipGain(index, t) {
  const clip = state.clips[index];
  if (!clip || !isVideo(clip) || clip.muted || state.tracks.videoMuted) return 0;
  const offset = t - clipStart(index);
  return fadeGain(clip.volume, offset, span(clip), clip.audioFadeIn, clip.audioFadeOut);
}

export function syncMedia() {
  const t = state.playhead;
  const window = transitionAt(t);
  for (const slot of slots) {
    let gain = 0;
    if (window && (slot.index === window.index || slot.index === window.index + 1)) {
      const share = slot.index === window.index ? 1 - window.progress : window.progress;
      const start = clipStart(slot.index);
      gain = clipGain(slot.index, clamp(t, start, start + span(state.clips[slot.index]))) * share;
    } else if (slot === slots[engine.active] && slot.index === engine.current) {
      gain = clipGain(engine.current, t);
    }
    setGain(slot.el, gain);
  }
  for (const [id, audio] of players) {
    if (!state.sounds.some(sound => sound.id === id)) { audio.pause(); players.delete(id); }
  }
  const duck = state.sounds.some(sound => sound.duck) ? ducking() : 1;
  for (const sound of state.sounds) {
    let audio = players.get(sound.id);
    if (!audio) {
      audio = new Audio("/api/media/" + sound.source);
      audio.preload = "auto";
      players.set(sound.id, audio);
    }
    const offset = t - sound.start;
    audio.playbackRate = engine.rate;
    const gain = state.tracks.soundsMuted ? 0 : fadeGain(sound.volume, offset, sound.length, sound.fadeIn, sound.fadeOut);
    syncPlayer(audio, offset < 0 ? -1 : offset + sound.in, sound.in + sound.length,
               gain * (sound.duck ? duck : 1), 250_000, sound.duck);
  }
  for (const [id, media] of pips) {
    if (!state.overlays.some(item => item.id === id && item.type === "video")) {
      media.pause();
      media.remove();
      pips.delete(id);
      compositor?.forget("pip:" + id);
    }
  }
  for (const item of state.overlays) {
    if (item.type !== "video") continue;
    const media = pipFor(item);
    const offset = t - item.start;
    const visible = visibleAt(item, t) && !state.tracks.effectsHidden;
    const gain = item.muted || !visible ? 0 : item.volume;
    media.playbackRate = engine.rate;
    if (engine.playing && visible) {
      syncPlayer(media, item.in + offset, item.in + (item.end - item.start), gain, 150_000);
    } else {
      setGain(media, gain);
      if (!media.paused) media.pause();
      if (visible && Math.abs(media.currentTime * US - (item.in + offset)) > 20_000) {
        media.currentTime = (item.in + offset) / US;
      }
    }
  }
}

function pipFor(item) {
  let media = pips.get(item.id);
  if (!media || media.dataset.source !== item.source) {
    media?.remove();
    media = document.createElement("video");
    media.dataset.source = item.source;
    media.src = "/api/media/" + item.source;
    media.preload = "auto";
    media.playsInline = true;
    media.addEventListener("seeked", () => app.renderFrame());
    media.addEventListener("loadeddata", () => app.renderFrame());
    $("decoders").append(media);
    pips.set(item.id, media);
  }
  return media;
}

function imageFor(sourceId) {
  let image = images.get(sourceId);
  if (!image) {
    image = new Image();
    image.decoding = "async";
    image.onload = () => app.renderFrame();
    image.src = "/api/media/" + sourceId;
    images.set(sourceId, image);
  }
  return image.complete && image.naturalWidth ? image : null;
}

// A LUT file the user opened, as table bytes for the compositor.
function lutFor(sourceId) {
  const found = luts.get(sourceId);
  if (found === "loading") return null;
  if (found) return found;
  luts.set(sourceId, "loading");
  fetch(`/api/lut/${sourceId}`).then(response => (response.ok ? response.arrayBuffer() : null)).then(data => {
    if (!data) { luts.delete(sourceId); return; }
    luts.set(sourceId, {key: sourceId, size: state.sources[sourceId].size, data: new Uint8Array(data)});
    app.renderFrame();
  }).catch(() => luts.delete(sourceId));
  return null;
}

// ---------- the frame to draw ----------

// How clip `index` looks at timeline time t (which may lie in a transition handle).
function clipDraw(index, t) {
  const clip = state.clips[index];
  if (!clip) return null;
  const offset = t - clipStart(index), length = span(clip);
  let fade = 1;
  if (clip.fadeIn) fade *= clamp(offset / clip.fadeIn, 0, 1);
  if (clip.fadeOut) fade *= clamp((length - offset) / clip.fadeOut, 0, 1);
  let zoom = [clip.transform.zoom, clip.transform.panX, clip.transform.panY];
  if (clip.kenBurns) {
    const f = clamp(offset / Math.max(1, length), 0, 1), a = clip.kenBurns.from, b = clip.kenBurns.to;
    zoom = [a.zoom + (b.zoom - a.zoom) * f, a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f];
  }
  const base = {kind: clip.kind, fit: clip.fit, fade, grade: clip.grade, transform: clip.transform, zoom,
                lut: clip.grade.lut ? lutFor(clip.grade.lut) : null};
  if (clip.kind === "color") return {...base, color: clip.color};
  const source = state.sources[clip.source];
  if (clip.kind === "image") {
    const image = imageFor(clip.source);
    return image ? {...base, source: image, key: "img:" + clip.source, version: 1,
                    width: source.width, height: source.height} : null;
  }
  const slot = slotFor(index);
  const expected = sourceTime(index, t);
  const shown = slot?.frameTime == null ? null : Math.round(slot.frameTime * US);
  const tolerance = engine.playing ? 300_000 : source.frame + 1000;
  const valid = slot && ready(slot) && shown !== null && Math.abs(shown - expected) <= tolerance;
  if (!valid) {
    const last = lastDraws.get(clip.id);
    return last ? {...last, fade, zoom} : null;
  }
  if (engine.playing && index === engine.current) {
    drawn.push([slot.number, slot.frameTime]);
    if (drawn.length > 20_000) drawn.splice(0, 10_000);
  }
  const draw = {...base, source: slot.el, key: "slot" + slot.number, version: slot.version,
                width: source.width, height: source.height};
  lastDraws.set(clip.id, draw);
  return draw;
}

function layersAt(t, width, height) {
  const layers = [];
  const overlays = state.tracks.effectsHidden ? [] : state.overlays;
  const cue = state.tracks.captionsHidden ? null : activeCaption(state.subtitles.items, t);
  const captions = cue ? [captionOverlay(cue, state.subtitles.style, {width, height})] : [];
  for (const item of [...overlays, ...captions]) {
    if (item.type === "fade" || !visibleAt(item, t)) continue;
    const box = pixelBox(boxAt(item, t), width, height);
    const fraction = [box.x / width, box.y / height, box.w / width, box.h / height];
    if (item.type === "mosaic") {
      const unit = height * item.strength / 2000;
      const block = Math.max(2, Math.floor(unit + 0.5));
      layers.push({type: "mosaic", style: item.style, ellipse: item.shape === "ellipse", box: fraction,
                   cols: Math.max(1, Math.floor(box.w / block)), rows: Math.max(1, Math.floor(box.h / block)),
                   sigma: Math.max(1, unit / 2)});
      continue;
    }
    let source = null, key, version;
    if (item.type === "image") {
      source = imageFor(item.source);
      key = "img:" + item.source;
      version = 1;
    } else if (item.type === "video") {
      const media = pipFor(item);
      if (media.readyState >= 2) source = media;
      key = "pip:" + item.id;
    } else {
      const drawing = overlayDrawing(item);
      source = drawing.canvas;
      key = "draw:" + item.id;
      version = drawing.version;
    }
    if (source) {
      layers.push({type: "picture", source, key, version, box: fraction, alpha: alphaAt(item, t),
                   blend: item.blend, chroma: item.type === "video" ? item.chroma : null});
    }
  }
  return layers;
}

let scheduled = false, lastFrame = null;

// Draw the preview now (during playback) or on the next animation frame.
export function renderFrame() {
  if (!compositor || scheduled) return;
  if (engine.playing) { drawNow(); return; }
  scheduled = true;
  requestAnimationFrame(() => { scheduled = false; drawNow(); });
}

function drawNow() {
  if (!state.clips.length) return;
  const {width, height} = outputSize();
  const t = state.playhead;
  const window = transitionAt(t);
  let clip, next = null, transition = null;
  if (window) {
    clip = clipDraw(window.index, t);
    next = clipDraw(window.index + 1, t);
    transition = {type: window.type, progress: window.progress};
  } else {
    clip = clipDraw(engine.current >= 0 ? engine.current : locate(t).index, t);
  }
  lastFrame = {width, height, background: background(), clip, next, transition,
               brightness: pictureBrightness(t), layers: layersAt(t, width, height)};
  compositor.render(lastFrame);
}

// True once the images and video used at the playhead are ready to draw.
function settled() {
  const t = state.playhead;
  const window = transitionAt(t);
  const indexes = window ? [window.index, window.index + 1] : [locate(t)?.index];
  for (const index of indexes) {
    const clip = state.clips[index];
    if (!clip || clip.kind === "color") continue;
    if (clip.grade.lut && !lutFor(clip.grade.lut)) return false;
    if (clip.kind === "image") { if (!imageFor(clip.source)) return false; continue; }
    const slot = slotFor(index);
    if (!slot || !ready(slot) || slot.frameTime === null) return false;
    const at = window ? t : Math.min(t, clipStart(index) + Math.max(0, span(clip) - frameOf(clip)));
    if (Math.abs(slot.frameTime * US - sourceTime(index, at)) > state.sources[clip.source].frame) return false;
  }
  if (state.tracks.effectsHidden) return true;
  for (const item of state.overlays) {
    if (!visibleAt(item, t)) continue;
    if (item.type === "image" && !imageFor(item.source)) return false;
    if (item.type === "video") {
      const media = pipFor(item);
      const at = Math.min(media.duration, (item.in + t - item.start) / US);
      if (media.readyState < 2 || media.seeking || Math.abs(media.currentTime - at) > 0.02) return false;
    }
  }
  return true;
}

export async function captureFrame() {
  const time = state.playhead, first = state.clips[0]?.id;
  const deadline = performance.now() + 5000;
  while (!settled()) {
    if (performance.now() >= deadline) throw new Error("지정한 프레임을 불러오지 못했습니다.");
    await new Promise(resolve => requestAnimationFrame(resolve));
    if (state.playhead !== time || state.clips[0]?.id !== first) throw new Error("편집 위치가 바뀌었습니다.");
  }
  drawNow();
  const {width, height} = lastFrame;
  const long = Math.max(width, height), short = Math.min(width, height);
  const scale = Math.min(3840 / long, Math.max(1, 1280 / long, 720 / short));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const previous = compositor.size;
  try {
    compositor.resize(canvas.width, canvas.height);
    compositor.render(lastFrame);
    canvas.getContext("2d").drawImage($("view"), 0, 0);
  } finally {
    compositor.resize(previous.width, previous.height);
    compositor.render(lastFrame);
  }
  const png = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
  if (!png) throw new Error("썸네일 PNG를 만들지 못했습니다.");
  return png;
}

export function setupPlayback(createCompositor) {
  slots.push(makeSlot("video", 0), makeSlot("video-b", 1));
  window.__editor = {
    state, engine, drawn,
    pixels: (x, y, w, h) => { drawNow(); return compositor.pixels(x, y, w, h); },
    slotTimes: () => slots.map(slot => slot.frameTime),
    settled,
    lastFrame: () => lastFrame,
  };
  compositor = createCompositor($("view"));
}

export function forgetClipFrame() { lastDraws.clear(); }

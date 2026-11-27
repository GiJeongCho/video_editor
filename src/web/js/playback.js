// Preview playback. Two <video> elements take turns: while one plays the
// current clip, the other already waits at the start of the next one, so a cut
// switches pictures without seeking. Pictures, captions, and effects are
// drawn by the compositor (gl.js); sound goes through Web Audio so volumes
// above 100% and fades are heard as exported.

import {US, $, app, clamp, setStatus} from "./util.js";
import {alphaAt, background, boxAt, clipStart, frameOf, isVideo, locate, markedRange, outputSize,
        span, state, total, visibleAt} from "./model.js";
import {overlayDrawing} from "./text.js";

export let compositor = null;
// rate: preview speed (0.25-2). reverse: J shuttle speed backwards (0 when off).
// loop: play the marked range over and over.
export const engine = {playing: false, current: -1, active: 0, rate: 1, reverse: 0, loop: false};

const slots = [];
let loop = 0, lastTick = 0, lastClipDraw = null;
const images = new Map();   // source id -> <img>
const pips = new Map();     // overlay id -> <video>
const players = new Map();  // sound id -> <audio>
const drawn = [];           // Debug log of drawn frames: [slot, media time]; tests read it.

// ---------- audio ----------

let context = null, master = null;
const gains = new WeakMap();

function audioContext() {
  if (!context) {
    try {
      context = new AudioContext();
      master = context.createGain();
      master.connect(context.destination);
    } catch {
      context = false;  // Fall back to the elements' own volume (at most 100%).
    }
  }
  if (context && context.state === "suspended") context.resume().catch(() => {});
  return context;
}

function setGain(media, value) {
  if (context && !gains.has(media)) {
    try {
      const source = context.createMediaElementSource(media);
      const gain = context.createGain();
      source.connect(gain).connect(master);
      gains.set(media, gain);
    } catch {
      gains.set(media, null);
    }
  }
  const gain = gains.get(media);
  if (gain) {
    media.volume = 1;
    gain.gain.value = value;
  } else {
    media.volume = clamp(value, 0, 1);
  }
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
    if (engine.playing && slots[engine.active] === slot && el.paused && isActiveVideo(slot)) {
      el.play().catch(() => {});
    }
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

function isActiveVideo(slot) {
  const clip = state.clips[engine.current];
  return clip && isVideo(clip) && slot.source === clip.source;
}

// Load a clip into a slot, paused at `offset` into the clip.
function prepare(slot, index, offset = 0) {
  const clip = state.clips[index];
  slot.index = index;
  if (!clip || !isVideo(clip)) return;
  slot.el.playbackRate = clip.speed * engine.rate;
  const time = (clip.in + offset * clip.speed) / US;
  if (slot.source !== clip.source) {
    slot.source = clip.source;
    slot.frameTime = null;
    slot.pendingTime = time;
    slot.el.src = "/api/media/" + clip.source;
  } else if (slot.pendingTime !== null) {
    slot.pendingTime = time;  // Still loading this file; seek once it is ready.
  } else if (slot.el.currentTime !== time || slot.el.seeking) {
    slot.el.currentTime = time;
  }
}

const ready = slot => slot.pendingTime === null && !slot.el.seeking && slot.el.readyState >= 2;

function contiguous(clip, next) {
  return isVideo(clip) && isVideo(next) && next.source === clip.source && next.in === clip.out
    && next.speed === clip.speed;
}

// Wait in the other slot at the start of the clip after the current one.
function prepareNext() {
  const clip = state.clips[engine.current], next = state.clips[engine.current + 1];
  if (!clip || !next || !isVideo(next) || contiguous(clip, next)) return;
  const other = slots[1 - engine.active];
  if (other.index !== engine.current + 1 || other.source !== next.source) prepare(other, engine.current + 1);
}

// Show the picture at timeline time t; the last frame stands in for the end.
export function showFrame(t) {
  const spot = locate(t);
  if (!spot) {
    engine.current = -1;
    app.renderFrame();
    return;
  }
  engine.current = spot.index;
  const clip = state.clips[spot.index];
  const offset = clamp(t - spot.start, 0, Math.max(0, span(clip) - frameOf(clip)));
  if (isVideo(clip)) prepare(slots[engine.active], spot.index, offset);
  prepareNext();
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
  const slot = slots[engine.active];
  if (isActiveVideo(slot) && ready(slot)) slot.el.play().catch(() => {});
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
    if (slot.source === clip.source && ready(slot)) {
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
    if (other.index !== engine.current || other.source !== next.source) prepare(other, engine.current);
    engine.active = other.number;
    other.el.playbackRate = next.speed * engine.rate;
    if (ready(other)) other.el.play().catch(() => {});
  }
  if (isVideo(clip)) old.el.pause();
  prepareNext();
}

// Preview speed: the clips, sounds, and inserted videos all follow it.
export function setRate(rate) {
  engine.rate = rate;
  const clip = state.clips[engine.current];
  if (clip && isVideo(clip)) slots[engine.active].el.playbackRate = clip.speed * rate;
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

function syncPlayer(media, offset, length, gain, drift) {
  setGain(media, gain);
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

export function syncMedia() {
  const t = state.playhead;
  const clip = state.clips[engine.current];
  for (const slot of slots) {
    const on = clip && isVideo(clip) && slot === slots[engine.active] && !clip.muted && !state.tracks.videoMuted;
    const offset = clip ? t - clipStart(engine.current) : 0;
    setGain(slot.el, on ? fadeGain(clip.volume, offset, span(clip), clip.audioFadeIn, clip.audioFadeOut) : 0);
  }
  for (const [id, audio] of players) {
    if (!state.sounds.some(sound => sound.id === id)) { audio.pause(); players.delete(id); }
  }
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
    syncPlayer(audio, offset + sound.in, sound.in + sound.length, gain, 250_000);
    if (offset < 0) audio.pause();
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

// ---------- the frame to draw ----------

const roundHalfEven = value => {
  const floor = Math.floor(value), rest = value - floor;
  return rest > 0.5 || (rest === 0.5 && floor % 2) ? floor + 1 : floor;
};

// The even pixel box the export uses (render.pixel_box), as fractions.
export function pixelBox(box, width, height) {
  const x = Math.min(roundHalfEven(box.x * width / 2) * 2, width - 2);
  const y = Math.min(roundHalfEven(box.y * height / 2) * 2, height - 2);
  const w = Math.min(Math.max(2, roundHalfEven(box.w * width / 2) * 2), width - x);
  const h = Math.min(Math.max(2, roundHalfEven(box.h * height / 2) * 2), height - y);
  return {x, y, w, h};
}

function clipDraw(t) {
  const clip = state.clips[engine.current];
  if (!clip) return null;
  const offset = t - clipStart(engine.current), length = span(clip);
  let fade = 1;
  if (clip.fadeIn) fade *= clamp(offset / clip.fadeIn, 0, 1);
  if (clip.fadeOut) fade *= clamp((length - offset) / clip.fadeOut, 0, 1);
  const base = {kind: clip.kind, fit: clip.fit, fade, grade: clip.grade, transform: clip.transform};
  if (clip.kind === "color") return {...base, color: clip.color};
  const source = state.sources[clip.source];
  if (clip.kind === "image") {
    const image = imageFor(clip.source);
    return image ? {...base, source: image, key: "img:" + clip.source, version: 1,
                    width: source.width, height: source.height} : null;
  }
  const slot = slots[engine.active];
  const shown = slot.frameTime === null ? null : Math.round(slot.frameTime * US);
  const valid = slot.source === clip.source && ready(slot) && shown !== null
    && shown >= clip.in - source.frame && shown < clip.out;
  if (!valid) return lastClipDraw ? {...lastClipDraw, fade} : null;
  if (engine.playing) {
    drawn.push([slot.number, slot.frameTime]);
    if (drawn.length > 20_000) drawn.splice(0, 10_000);
  }
  return {...base, source: slot.el, key: "slot" + slot.number, version: slot.version,
          width: source.width, height: source.height};
}

function layersAt(t, width, height) {
  const layers = [];
  if (state.tracks.effectsHidden) return layers;
  for (const item of state.overlays) {
    if (!visibleAt(item, t)) continue;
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

let scheduled = false;

// Draw the preview now (during playback) or on the next animation frame.
export function renderFrame() {
  if (!compositor || scheduled) return;
  if (engine.playing) { drawNow(); return; }
  scheduled = true;
  requestAnimationFrame(() => { scheduled = false; drawNow(); });
}

let lastFrame = null;

function drawNow() {
  if (!state.clips.length) return;
  const {width, height} = outputSize();
  const clip = clipDraw(state.playhead);
  if (clip && clip.kind === "video") lastClipDraw = clip;
  lastFrame = {width, height, background: background(), clip, layers: layersAt(state.playhead, width, height)};
  compositor.render(lastFrame);
}

// True once the preview shows the picture for the playhead (tests wait for it).
function settled() {
  const spot = locate(state.playhead);
  if (!spot) return true;
  const clip = state.clips[spot.index];
  if (clip.kind === "color") return true;
  if (clip.kind === "image") return Boolean(imageFor(clip.source));
  const slot = slots[engine.active];
  if (!ready(slot) || slot.frameTime === null || slot.source !== clip.source) return false;
  const offset = clamp(state.playhead - spot.start, 0, Math.max(0, span(clip) - frameOf(clip)));
  const expected = clip.in + offset * clip.speed;
  const frame = state.sources[clip.source].frame;
  return Math.abs(slot.frameTime * US - expected) <= frame
    && state.overlays.every(item => item.type !== "image" || imageFor(item.source));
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

export function forgetClipFrame() { lastClipDraw = null; }

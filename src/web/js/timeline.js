// The timeline: ruler with markers, video clips (thumbnails and waveform),
// effects, sounds, the playhead, and the marked range. Clips trim by their
// edges (ripple; Alt rolls the cut between two clips) and reorder by dragging;
// effects and sounds move and stretch; an empty lane drag picks items in a box.

import {US, $, app, clamp, clock, element} from "./util.js";
import {MIN_ITEM, allSelected, beginChange, clipStart, endChange, fadeName, find, frameOf, isPicked, isVideo,
        markedRange, retimeClip, snapshot, restoreSnapshot, span, state, total} from "./model.js";

const PAD = 12;  // Timeline padding before 0:00, in pixels.
const ROW = 28;  // Height of one effects row, in pixels.
const SOUND_ROW = 34;
const CLIP_HEIGHT = 58;
const scroller = $("tracks-scroll"), content = $("tracks-content");

// Pixels per second; zoom null fits the whole edit. `hold` keeps the scale
// still while a drag changes the edit's length.
export const view = {zoom: null, pps: 50, snap: true, hold: null};

export const x = t => PAD + t / US * view.pps;
export const timeAt = clientX => (clientX - content.getBoundingClientRect().left - PAD) / view.pps * US;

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
  const node = document.createElement("div");
  node.className = `item ${kind} ${type}` + (isPicked(id) ? " selected" : "");
  node.dataset.kind = kind;
  node.dataset.id = id;
  node.dataset.start = start;
  node.style.left = x(start) + "px";
  node.style.width = Math.max(4, length / US * view.pps) + "px";
  node.append(element("span", {className: "label", textContent: label}));
  node.title = title;
  return node;
}

function edges(node, names) {
  for (const name of names) {
    const edge = element("span", {className: "edge"});
    edge.dataset.edge = name;
    node.append(edge);
  }
}

export function clipLabel(clip) {
  if (clip.kind === "color") return "단색";
  return state.sources[clip.source].name;
}

export function overlayLabel(item) {
  if (item.type === "fade") return fadeName(item.direction);
  if (item.type === "mosaic") return item.style === "pixel" ? "모자이크" : "흐림";
  if (item.type === "text") return `“${item.text}”`;
  if (item.type === "shape") return {rect: "사각형", ellipse: "원", arrow: "화살표", line: "선"}[item.shape];
  return state.sources[item.source].name;
}

function trackButton(label, key, title) {
  const on = state.tracks[key];
  return element("button", {type: "button", className: "track-toggle" + (on ? " on" : ""), textContent: label,
                            title: title + (on ? " (켜짐)" : ""), onclick: () => app.toggleTrack(key)});
}

function renderLabels() {
  const set = (id, name, ...buttons) => $(id).replaceChildren(element("span", {textContent: name}), ...buttons);
  set("label-video", "영상", trackButton("🔇", "videoMuted", "원본 소리 끄기"));
  set("label-effects", "효과", trackButton("◌", "effectsHidden", "효과 숨기기"),
      trackButton("🔒", "effectsLocked", "효과 잠그기"));
  set("label-captions", "자막", trackButton("◌", "captionsHidden", "자막 숨기기"));
  set("label-sounds", "소리", trackButton("🔇", "soundsMuted", "효과음 끄기"),
      trackButton("🔒", "soundsLocked", "효과음 잠그기"));
}

export function renderTimeline() {
  const length = total();
  const fit = (scroller.clientWidth - PAD * 2) / Math.max(1, length / US);
  view.pps = view.hold ?? view.zoom ?? Math.max(0.05, fit);
  content.style.width = Math.max(scroller.clientWidth, x(length) + PAD) + "px";
  renderLabels();

  const ruler = $("ruler");
  ruler.replaceChildren();
  const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
  const step = steps.find(s => s * view.pps >= 80) ?? 3600;
  for (let i = 0; i <= Math.floor(length / US / step + 1e-9); i++) {
    const t = Math.round(i * step * US);
    ruler.append(element("span", {className: "tick", style: `left:${x(t)}px`,
                                  textContent: step < 1 ? clock(t) : clock(t).slice(0, -3)}));
  }
  for (const marker of state.markers) {
    const node = element("span", {className: "marker" + (isPicked(marker.id) ? " selected" : ""),
                                  title: `${marker.name || "마커"} · ${clock(marker.t)}`,
                                  style: `left:${x(marker.t)}px;--marker:${marker.color}`});
    node.dataset.id = marker.id;
    if (marker.name) node.append(element("span", {className: "marker-name", textContent: marker.name}));
    ruler.append(node);
  }
  if (state.thumbnail !== null) {
    const title = `썸네일 ${clock(state.thumbnail)}`;
    ruler.append(element("button", {type: "button", className: "thumbnail-marker", textContent: "◆",
                                   title, ariaLabel: title, style: `left:${x(state.thumbnail)}px`,
                                   onclick: () => { app.pause(); app.seek(state.thumbnail); }}));
  }

  const tones = new Map();
  const videoLane = $("lane-video");
  videoLane.replaceChildren();
  let start = 0;
  for (const clip of state.clips) {
    const key = clip.source ?? "color";
    if (!tones.has(key)) tones.set(key, tones.size % 3);
    const name = clipLabel(clip);
    const detail = clip.kind === "video" ? `원본 ${clock(clip.in)} – ${clock(clip.out)}`
      + (clip.speed !== 1 ? ` · ${clip.speed}배속` : "") : `길이 ${clock(span(clip))}`;
    const label = name + (clip.speed !== 1 && isVideo(clip) ? ` · ${clip.speed}x` : "")
      + (clip.transition ? " ◆" : "");
    const node = block("clip", "clip", clip.id, start, span(clip), label, `${name}\n${detail}`);
    node.dataset.tone = clip.kind === "video" ? tones.get(key) : clip.kind;
    if (clip.kind === "color") node.style.setProperty("--swatch", clip.color);
    if (clip.kind === "image") node.style.backgroundImage = `url(/api/media/${clip.source})`;
    edges(node, ["start", "end"]);
    videoLane.append(node);
    start += span(clip);
  }

  const effectLane = $("lane-effects");
  effectLane.replaceChildren();
  const effectRows = rows(state.overlays, item => item.start, item => item.end);
  for (const item of state.overlays) {
    const label = overlayLabel(item);
    const node = block("overlay", item.type, item.id, item.start, item.end - item.start, label,
                       `${label}\n${clock(item.start)} – ${clock(item.end)}`);
    node.style.top = 3 + effectRows.placed.get(item.id) * ROW + "px";
    if (item.type === "fade") node.dataset.direction = item.direction;
    if (item.keys?.length) {
      for (const key of item.keys) {
        node.append(element("span", {className: "keyframe", style: `left:${key.t / US * view.pps}px`}));
      }
    }
    edges(node, ["start", "end"]);
    effectLane.append(node);
  }

  const captionLane = $("lane-captions");
  captionLane.replaceChildren();
  const captionRows = rows(state.subtitles.items, item => item.start, item => item.end);
  for (const item of state.subtitles.items) {
    const node = block("caption", "", item.id, item.start, item.end - item.start, item.text,
                       `${item.text}\n${clock(item.start)} – ${clock(item.end)}`);
    node.style.top = 3 + captionRows.placed.get(item.id) * ROW + "px";
    edges(node, ["start", "end"]);
    captionLane.append(node);
  }

  const soundLane = $("lane-sounds");
  soundLane.replaceChildren();
  const soundRows = rows(state.sounds, item => item.start, item => item.start + item.length);
  for (const item of state.sounds) {
    const name = state.sources[item.source].name;
    const node = block("sound", "sound", item.id, item.start, item.length, name,
                       `${name}\n${clock(item.start)}부터 ${clock(item.length)}`);
    node.style.top = 3 + soundRows.placed.get(item.id) * SOUND_ROW + "px";
    edges(node, ["start", "end"]);
    soundLane.append(node);
  }

  for (const [lane, label, height] of [[effectLane, "label-effects", effectRows.count * ROW + 6],
                                       [captionLane, "label-captions", captionRows.count * ROW + 6],
                                       [soundLane, "label-sounds", soundRows.count * SOUND_ROW + 6],
                                       [videoLane, "label-video", CLIP_HEIGHT + 8]]) {
    lane.style.height = $(label).style.height = height + "px";
  }
  effectLane.classList.toggle("muted-lane", state.tracks.effectsHidden);
  captionLane.classList.toggle("muted-lane", state.tracks.captionsHidden);
  soundLane.classList.toggle("muted-lane", state.tracks.soundsMuted);

  const marked = $("marked"), single = state.marks.in ?? state.marks.out;
  const markAt = markedRange() ?? (single !== null ? [single, single] : null);
  marked.hidden = !markAt;
  if (markAt) {
    marked.style.left = x(markAt[0]) + "px";
    marked.style.width = Math.max(2, (markAt[1] - markAt[0]) / US * view.pps) + "px";
  }
  updatePlayhead(false);
  decorate();
}

export function updatePlayhead(follow) {
  $("playhead").style.left = x(state.playhead) + "px";
  $("playhead-time").textContent = clock(state.playhead);
  if (follow) {
    const position = x(state.playhead);
    if (position < scroller.scrollLeft || position > scroller.scrollLeft + scroller.clientWidth - 30) {
      scroller.scrollLeft = position - 40;
    }
  }
}

// ---------- thumbnails and waveforms (only the visible part is drawn) ----------

const peaks = new Map();  // source id -> Uint8Array (100 per second) or "loading"

function peaksOf(sourceId) {
  const found = peaks.get(sourceId);
  if (found) return found === "loading" || found === "none" ? null : found;
  peaks.set(sourceId, "loading");
  fetch(`/api/peaks/${sourceId}`).then(response => (response.ok ? response.arrayBuffer() : null)).then(data => {
    peaks.set(sourceId, data ? new Uint8Array(data) : "none");
    if (data) decorate();
  }).catch(() => peaks.set(sourceId, "none"));
  return null;
}

const NICE = [0.04, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800];

function drawWave(node, sourceId, sourceStart, speed, viewLeft, viewRight, className) {
  const data = peaksOf(sourceId);
  if (!data) return;
  const left = parseFloat(node.style.left), width = parseFloat(node.style.width);
  const from = Math.max(0, viewLeft - left), to = Math.min(width, viewRight - left);
  if (to <= from) return;
  const canvas = element("canvas", {className});
  canvas.style.left = from + "px";
  canvas.style.width = (to - from) + "px";
  const height = className === "wave clip-wave" ? 16 : 26;
  canvas.width = Math.ceil(to - from);
  canvas.height = height;
  const context = canvas.getContext("2d");
  context.fillStyle = "rgba(255, 255, 255, 0.55)";
  for (let px = 0; px < canvas.width; px++) {
    const a = sourceStart + (from + px) / view.pps * speed, b = sourceStart + (from + px + 1) / view.pps * speed;
    const first = Math.floor(a * 100), last = Math.max(first + 1, Math.ceil(b * 100));
    let loudest = 0;
    for (let i = first; i < last && i < data.length; i++) if (data[i] > loudest) loudest = data[i];
    const h = Math.max(1, Math.sqrt(loudest / 255) * height);  // Square root shows quiet speech too.
    context.fillRect(px, (height - h) / 2, 1, h);
  }
  node.append(canvas);
}

function decorate() {
  const viewLeft = scroller.scrollLeft - 200, viewRight = scroller.scrollLeft + scroller.clientWidth + 200;
  for (const node of $("lane-video").children) {
    node.querySelectorAll(".thumbs, .wave").forEach(child => child.remove());
    const clip = find("clip", node.dataset.id);
    if (!clip || !isVideo(clip)) continue;
    const source = state.sources[clip.source];
    const left = parseFloat(node.style.left), width = parseFloat(node.style.width);
    const thumbWidth = Math.max(24, CLIP_HEIGHT * source.width / source.height);
    const strip = element("div", {className: "thumbs"});
    const seconds = thumbWidth / view.pps * clip.speed;
    const grid = NICE.find(step => step >= seconds) ?? 1800;
    for (let k = Math.max(0, Math.floor((viewLeft - left) / thumbWidth)); k * thumbWidth < Math.min(width, viewRight - left); k++) {
      const at = clip.in / US + k * seconds;
      const quantized = Math.min(Math.round(at / grid) * grid, (clip.out - frameOf(clip)) / US);
      strip.append(element("img", {className: "thumb", alt: "", draggable: false, loading: "lazy",
                                   src: `/api/thumb/${clip.source}?t=${Math.round(quantized * US)}`,
                                   style: `left:${k * thumbWidth}px;width:${thumbWidth}px`}));
    }
    node.prepend(strip);
    if (source.audio) drawWave(node, clip.source, clip.in / US, clip.speed, viewLeft, viewRight, "wave clip-wave");
  }
  for (const node of $("lane-sounds").children) {
    node.querySelectorAll(".wave").forEach(child => child.remove());
    const sound = find("sound", node.dataset.id);
    if (sound) drawWave(node, sound.source, sound.in / US, 1, viewLeft, viewRight, "wave");
  }
}

let decorating = 0;
scroller.addEventListener("scroll", () => {
  if (decorating) return;
  decorating = requestAnimationFrame(() => { decorating = 0; decorate(); });
});

// ---------- snapping and pointer helpers ----------

function snapPoints(skip) {
  const points = [0, total(), state.playhead];
  let edge = 0;
  for (const clip of state.clips) points.push(edge += span(clip));
  for (const marker of state.markers) points.push(marker.t);
  for (const item of state.overlays) if (!skip?.has(item.id)) points.push(item.start, item.end);
  for (const item of state.subtitles.items) if (!skip?.has(item.id)) points.push(item.start, item.end);
  for (const item of state.sounds) if (!skip?.has(item.id)) points.push(item.start, item.start + item.length);
  return points;
}

// Snap a dragged time to the playhead, clip edges, markers, or other items within 8 pixels.
function snap(t, skip) {
  if (!view.snap) return t;
  let best = t, distance = 8 / view.pps * US;
  for (const point of snapPoints(skip)) {
    if (Math.abs(point - t) < distance) { best = point; distance = Math.abs(point - t); }
  }
  return best;
}

function follow(event, move, done) {
  content.setPointerCapture(event.pointerId);
  const end = upEvent => {
    content.removeEventListener("pointermove", move);
    content.removeEventListener("pointerup", end);
    content.removeEventListener("pointercancel", end);
    done?.(upEvent);
  };
  content.addEventListener("pointermove", move);
  content.addEventListener("pointerup", end);
  content.addEventListener("pointercancel", end);
}

export function showItem(item) {
  if (item && state.selection?.kind === "overlay" && !(item.start <= state.playhead && state.playhead < item.end)) {
    app.seek(item.start);
  }
}

// Clip boundary nearest to a time: [index to insert at, its time].
function boundaryNear(t) {
  let best = [0, 0], start = 0;
  state.clips.forEach((clip, index) => {
    start += span(clip);
    if (Math.abs(start - t) < Math.abs(best[1] - t)) best = [index + 1, start];
  });
  return best;
}

function showInsertLine(t) {
  const line = $("insert-line");
  line.hidden = t === null;
  if (t !== null) line.style.left = x(t) + "px";
}

// ---------- clips: trim, roll, reorder ----------

function dragClip(event, node) {
  const clip = find("clip", node.dataset.id);
  const index = state.clips.indexOf(clip);
  const edge = event.target.dataset.edge;
  const startX = event.clientX;
  const additive = event.ctrlKey || event.shiftKey || event.metaKey;
  if (additive) { app.pick({kind: "clip", id: clip.id}); return; }
  app.select({kind: "clip", id: clip.id});
  const before = snapshot();
  let moved = false;
  beginChange();
  view.hold = view.pps;
  if (edge) {
    const next = state.clips[index + 1], previous = state.clips[index - 1];
    const roll = event.altKey && (edge === "end" ? next : previous);
    follow(event, moveEvent => {
      const delta = (moveEvent.clientX - startX) / view.pps * US;
      if (Math.abs(moveEvent.clientX - startX) > 2) moved = true;
      if (!moved) return;
      restoreSnapshot(before);
      const target = state.clips[index];
      if (roll) rollCut(edge === "end" ? index : index - 1, edge === "end" ? delta : delta);
      else trimClip(index, edge, delta);
      app.seek(edge === "start" ? clipStart(index) : clipStart(index) + span(target) - frameOf(target));
      renderTimeline();
    }, () => {
      view.hold = null;
      endChange();
      app.refresh(true);
    });
    return;
  }
  // The body: a click selects and moves the playhead; a drag moves the clip.
  let target = null;
  follow(event, moveEvent => {
    if (Math.abs(moveEvent.clientX - startX) > 5) moved = true;
    if (!moved) return;
    target = boundaryNear(timeAt(moveEvent.clientX));
    showInsertLine(target[1]);
  }, upEvent => {
    showInsertLine(null);
    view.hold = null;
    if (!moved) {
      endChange();
      app.seek(timeAt(upEvent.clientX));
      return;
    }
    const [to] = target;
    if (to !== index && to !== index + 1) {
      const [taken] = state.clips.splice(index, 1);
      state.clips.splice(to > index ? to - 1 : to, 0, taken);
    }
    endChange();
    app.refresh(true);
  });
}

// Change a clip's start or end by `delta` on the timeline; later items follow.
export function trimClip(index, edge, delta) {
  const clip = state.clips[index];
  retimeClip(index, target => {
    if (isVideo(target)) {
      const source = state.sources[target.source], frame = source.frame;
      if (edge === "start") target.in = Math.round(clamp(clip.in + delta * clip.speed, 0, clip.out - frame));
      else target.out = Math.round(clamp(clip.out + delta * clip.speed, clip.in + frame, source.duration));
    } else {
      const length = Math.round(clamp(clip.out + (edge === "start" ? -delta : delta), MIN_ITEM, 24 * 3600 * US));
      target.out = length;
    }
  });
}

// Move the cut between clips `index` and `index + 1`; the edit keeps its length.
function rollCut(index, delta) {
  const a = state.clips[index], b = state.clips[index + 1];
  if (!a || !b || !isVideo(a) || !isVideo(b)) return;
  const sourceA = state.sources[a.source];
  const low = Math.max(-(span(a) - frameOf(a)), -b.in / b.speed);
  const high = Math.min((sourceA.duration - a.out) / a.speed, span(b) - frameOf(b));
  const d = clamp(delta, low, high);
  a.out = Math.round(a.out + d * a.speed);
  b.in = Math.round(b.in + d * b.speed);
}

// ---------- effects and sounds: move and stretch, together when picked ----------

function dragItem(event, node, kind) {
  const item = find(kind, node.dataset.id);
  if ((kind === "overlay" && state.tracks.effectsLocked) || (kind === "sound" && state.tracks.soundsLocked)) {
    app.setStatus("잠긴 트랙입니다. 왼쪽 🔒 버튼을 눌러 풀어 주세요.");
    return;
  }
  if (event.ctrlKey || event.shiftKey || event.metaKey) { app.pick({kind, id: item.id}); return; }
  if (!isPicked(item.id)) app.select({kind, id: item.id});
  else if (state.selection?.id !== item.id) {
    state.picked = [state.selection, ...state.picked].filter(pick => pick && pick.id !== item.id);
    state.selection = {kind, id: item.id};
  }
  const edge = event.target.dataset.edge || "move";
  const group = edge === "move" ? allSelected().filter(each => ["overlay", "caption", "sound"].includes(each.kind))
    : [{kind, item}];
  const origins = group.map(({item: each}) => ({...each}));
  const skip = new Set(group.map(({item: each}) => each.id));
  const startX = event.clientX, length = total();
  let moved = false;
  beginChange();
  follow(event, moveEvent => {
    if (Math.abs(moveEvent.clientX - startX) > 3) moved = true;
    if (!moved) return;
    let delta = (moveEvent.clientX - startX) / view.pps * US;
    const origin = origins[group.findIndex(each => each.item === item)];
    if (edge === "move") {
      const first = origin.start;
      delta = snap(first + delta, skip) - first;
      const earliest = Math.min(...origins.map(each => each.start));
      delta = Math.max(delta, -earliest);
      for (const was of origins) if (was.type === "fade") delta = Math.min(delta, length - was.end);
      group.forEach(({kind: each, item: target}, i) => {
        const was = origins[i];
        target.start = Math.round(clamp(was.start + delta, 0, Math.max(0, length - MIN_ITEM)));
        if (each !== "sound") target.end = target.start + (was.end - was.start);
      });
    } else if (kind !== "sound") {
      const minimum = Math.min(MIN_ITEM, origin.end - origin.start);
      if (edge === "start") item.start = Math.round(clamp(snap(origin.start + delta, skip), 0, origin.end - minimum));
      else item.end = Math.round(clamp(snap(origin.end + delta, skip), origin.start + minimum, length));
    } else if (edge === "end") {
      const end = snap(origin.start + origin.length + delta, skip);
      item.length = Math.round(clamp(end - origin.start, MIN_ITEM, state.sources[item.source].duration - item.in));
    } else {  // A sound's start edge trims its beginning.
      const shift = clamp(snap(origin.start + delta, skip) - origin.start, -origin.in, origin.length - MIN_ITEM);
      item.start = Math.round(origin.start + shift);
      item.in = Math.round(origin.in + shift);
      item.length = Math.round(origin.length - shift);
    }
    renderTimeline();
    app.renderFrame();
  }, () => {
    endChange();
    if (!moved) showItem(item);
    app.refresh(true);
  });
}

function dragMarker(event, node) {
  const marker = find("marker", node.dataset.id);
  app.select({kind: "marker", id: marker.id});
  const startX = event.clientX, origin = marker.t;
  let moved = false;
  beginChange();
  follow(event, moveEvent => {
    if (Math.abs(moveEvent.clientX - startX) > 3) moved = true;
    if (!moved) return;
    marker.t = Math.round(clamp(snap(origin + (moveEvent.clientX - startX) / view.pps * US, new Set([marker.id])), 0, total()));
    renderTimeline();
  }, () => {
    endChange();
    if (!moved) app.seek(marker.t);
    app.refresh(true);
  });
}

// An empty lane: a click moves the playhead; a drag picks the items it covers.
function boxSelect(event) {
  const startX = event.clientX, startY = event.clientY;
  const area = content.getBoundingClientRect();
  const box = $("box-select");
  let moved = false;
  follow(event, moveEvent => {
    if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) > 4) moved = true;
    if (!moved) return;
    const left = Math.min(startX, moveEvent.clientX) - area.left, top = Math.min(startY, moveEvent.clientY) - area.top;
    Object.assign(box.style, {left: left + "px", top: top + "px", width: Math.abs(moveEvent.clientX - startX) + "px",
                              height: Math.abs(moveEvent.clientY - startY) + "px"});
    box.hidden = false;
  }, upEvent => {
    box.hidden = true;
    if (!moved) {
      app.select(null);
      app.seek(timeAt(upEvent.clientX));
      return;
    }
    const left = Math.min(startX, upEvent.clientX), right = Math.max(startX, upEvent.clientX);
    const top = Math.min(startY, upEvent.clientY), bottom = Math.max(startY, upEvent.clientY);
    const picks = [];
    for (const node of content.querySelectorAll(".lane .item")) {
      const rect = node.getBoundingClientRect();
      if (rect.right >= left && rect.left <= right && rect.bottom >= top && rect.top <= bottom) {
        picks.push({kind: node.dataset.kind, id: node.dataset.id});
      }
    }
    state.selection = picks[0] ?? null;
    state.picked = picks.slice(1);
    app.select(state.selection, true);
    if (picks.length > 1) app.setStatus(`${picks.length}개를 골랐습니다. Delete로 지우거나 Ctrl+C로 복사합니다.`);
  });
}

content.addEventListener("pointerdown", event => {
  if (!state.clips.length || event.button !== 0) return;
  if (event.target.closest(".thumbnail-marker")) return;
  const markerNode = event.target.closest(".marker");
  if (markerNode) { dragMarker(event, markerNode); return; }
  if (event.target.closest(".ruler")) {
    app.seek(timeAt(event.clientX));
    follow(event, moveEvent => app.seek(timeAt(moveEvent.clientX)));
    return;
  }
  const node = event.target.closest(".item");
  if (!node) {
    if (event.target.closest(".lane")) boxSelect(event);
    return;
  }
  if (node.dataset.kind === "clip") dragClip(event, node);
  else dragItem(event, node, node.dataset.kind);
});

// ---------- dropping files from the media list ----------

function laneAt(clientY) {
  for (const id of ["lane-video", "lane-effects", "lane-sounds"]) {
    const rect = $(id).getBoundingClientRect();
    if (clientY >= rect.top && clientY <= rect.bottom) return id;
  }
  return null;
}

content.addEventListener("dragover", event => {
  if (!state.clips.length || ![...event.dataTransfer.types].some(type => type === "application/x-editor-source" || type === "Files")) return;
  event.preventDefault();
  const lane = laneAt(event.clientY);
  const t = clamp(timeAt(event.clientX), 0, total());
  showInsertLine(lane === "lane-video" ? boundaryOrTime(t) : t);
});
content.addEventListener("dragleave", () => showInsertLine(null));
content.addEventListener("drop", event => {
  showInsertLine(null);
  if (!state.clips.length) return;
  event.preventDefault();
  event.stopPropagation();
  const lane = laneAt(event.clientY);
  const t = clamp(timeAt(event.clientX), 0, total());
  const at = lane === "lane-video" ? boundaryOrTime(t) : snap(t);
  const sourceId = event.dataTransfer.getData("application/x-editor-source");
  if (sourceId) app.placeSource(sourceId, lane, at);
  else if (event.dataTransfer.files.length) app.importFiles([...event.dataTransfer.files], lane, at);
});

// A drop near a cut goes there; elsewhere the clip under it is split.
function boundaryOrTime(t) {
  const [, edge] = boundaryNear(t);
  return Math.abs(edge - t) < 12 / view.pps * US ? edge : t;
}

// ---------- zoom ----------

export function setZoom(factor) {
  const focus = state.playhead;
  view.zoom = factor === null ? null : clamp(view.pps * factor, 0.05, 400);
  renderTimeline();
  scroller.scrollLeft = x(focus) - scroller.clientWidth / 2;
}

scroller.addEventListener("wheel", event => {
  if (!event.ctrlKey) return;
  event.preventDefault();
  setZoom(event.deltaY < 0 ? 1.25 : 0.8);
}, {passive: false});

// Hovering the ruler shows the time under the pointer.
$("ruler").addEventListener("pointermove", event => {
  if (!state.clips.length) return;
  const t = clamp(timeAt(event.clientX), 0, total());
  $("hover-time").hidden = false;
  $("hover-time").style.left = x(t) + "px";
  $("hover-time").textContent = clock(t);
});
$("ruler").addEventListener("pointerleave", () => { $("hover-time").hidden = true; });

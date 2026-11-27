// The timeline: ruler, video clips, effects, sounds, playhead, and marks.

import {US, $, app, clamp, clock} from "./util.js";
import {MIN_ITEM, beginChange, endChange, find, markedRange, span, state, total} from "./model.js";

const PAD = 12;  // Timeline padding before 0:00, in pixels.
const ROW = 28;  // Height of one effects or sounds row, in pixels.
const scroller = $("tracks-scroll"), content = $("tracks-content");

export const view = {zoom: null, pps: 50};  // Pixels per second; zoom null fits the whole edit.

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
  node.className = `item ${kind} ${type}` + (state.selection?.id === id ? " selected" : "");
  node.dataset.kind = kind;
  node.dataset.id = id;
  node.style.left = x(start) + "px";
  node.style.width = Math.max(4, length / US * view.pps) + "px";
  node.textContent = label;
  node.title = title;
  return node;
}

function edges(node, names) {
  for (const name of names) {
    const edge = document.createElement("span");
    edge.className = "edge";
    edge.dataset.edge = name;
    node.append(edge);
  }
}

export function clipLabel(clip) {
  if (clip.kind === "color") return "단색";
  return state.sources[clip.source].name;
}

export function overlayLabel(item) {
  if (item.type === "mosaic") return item.style === "pixel" ? "모자이크" : "흐림";
  if (item.type === "text") return `“${item.text}”`;
  if (item.type === "shape") return {rect: "사각형", ellipse: "원", arrow: "화살표", line: "선"}[item.shape];
  return state.sources[item.source].name;
}

export function renderTimeline() {
  const length = total();
  const fit = (scroller.clientWidth - PAD * 2) / Math.max(1, length / US);
  view.pps = view.zoom ?? Math.max(0.05, fit);
  content.style.width = Math.max(scroller.clientWidth, x(length) + PAD) + "px";

  const ruler = $("ruler");
  ruler.replaceChildren();
  const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
  const step = steps.find(s => s * view.pps >= 80) ?? 3600;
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
  for (const clip of state.clips) {
    const key = clip.source ?? "color";
    if (!tones.has(key)) tones.set(key, tones.size % 3);
    const name = clipLabel(clip);
    const detail = clip.kind === "video" ? `원본 ${clock(clip.in)} – ${clock(clip.out)}`
      + (clip.speed !== 1 ? ` · ${clip.speed}배속` : "") : `길이 ${clock(span(clip))}`;
    const node = block("clip", "clip", clip.id, start, span(clip), name, `${name}\n${detail}`);
    node.dataset.tone = clip.kind === "video" ? tones.get(key) : clip.kind;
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
    edges(node, ["start", "end"]);
    effectLane.append(node);
  }

  const soundLane = $("lane-sounds");
  soundLane.replaceChildren();
  const soundRows = rows(state.sounds, item => item.start, item => item.start + item.length);
  for (const item of state.sounds) {
    const name = state.sources[item.source].name;
    const node = block("sound", "sound", item.id, item.start, item.length, name,
                       `${name}\n${clock(item.start)}부터 ${clock(item.length)}`);
    node.style.top = 3 + soundRows.placed.get(item.id) * ROW + "px";
    edges(node, ["end"]);
    soundLane.append(node);
  }

  for (const [lane, label, count] of [[effectLane, "label-effects", effectRows.count],
                                      [soundLane, "label-sounds", soundRows.count]]) {
    lane.style.height = $(label).style.height = count * ROW + 6 + "px";
  }
  $("label-video").style.height = videoLane.style.height = "50px";

  const marked = $("marked"), single = state.marks.in ?? state.marks.out;
  const markAt = markedRange() ?? (single !== null ? [single, single] : null);
  marked.hidden = !markAt;
  if (markAt) {
    marked.style.left = x(markAt[0]) + "px";
    marked.style.width = Math.max(2, (markAt[1] - markAt[0]) / US * view.pps) + "px";
  }
  updatePlayhead(false);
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

// Snap a dragged time to the playhead, clip edges, or the ends within 8 pixels.
function snap(t) {
  const points = [0, total(), state.playhead];
  let edge = 0;
  for (const clip of state.clips) points.push(edge += span(clip));
  let best = t, distance = 8 / view.pps * US;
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

export function showItem(item) {
  if (item && state.selection?.kind === "overlay" && !(item.start <= state.playhead && state.playhead < item.end)) {
    app.seek(item.start);
  }
}

content.addEventListener("pointerdown", event => {
  if (!state.clips.length || event.button !== 0) return;
  const node = event.target.closest(".item");
  const kind = node?.dataset.kind;
  if (!node || kind === "clip") {
    if (kind === "clip") app.select({kind, id: node.dataset.id});
    else if (event.target.closest(".lane")) app.select(null);
    app.seek(timeAt(event.clientX));
    follow(event, moveEvent => app.seek(timeAt(moveEvent.clientX)));
    return;
  }
  const item = find(kind, node.dataset.id);
  app.select({kind, id: item.id});
  const edge = event.target.dataset.edge || "move";
  const origin = {...item}, startX = event.clientX, length = total();
  let moved = false;
  beginChange();
  follow(event, moveEvent => {
    if (Math.abs(moveEvent.clientX - startX) > 3) moved = true;
    if (!moved) return;
    const delta = (moveEvent.clientX - startX) / view.pps * US;
    if (kind === "overlay") {
      const range = origin.end - origin.start;
      if (edge === "start") item.start = Math.round(clamp(snap(origin.start + delta), 0, origin.end - MIN_ITEM));
      else if (edge === "end") item.end = Math.round(clamp(snap(origin.end + delta), origin.start + MIN_ITEM, length));
      else {
        item.start = Math.round(clamp(snap(origin.start + delta), 0, Math.max(0, length - range)));
        item.end = item.start + range;
      }
    } else if (edge === "end") {
      const end = snap(origin.start + origin.length + delta);
      item.length = Math.round(clamp(end - origin.start, MIN_ITEM, state.sources[item.source].duration - item.in));
    } else {
      item.start = Math.round(clamp(snap(origin.start + delta), 0, Math.max(0, length - MIN_ITEM)));
    }
    renderTimeline();
    app.renderFrame();
  }, () => {
    endChange();
    if (!moved) showItem(item);
    app.refresh(true);
  });
});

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

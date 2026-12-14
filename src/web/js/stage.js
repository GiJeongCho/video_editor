// The preview picture: its size on the page, and the boxes over it for
// choosing, moving, and resizing overlays, or drawing a new mosaic.

import {$, app, clamp, element} from "./util.js";
import {beginChange, boxAt, endChange, find, outputSize, state, visibleAt} from "./model.js";
import {compositor} from "./playback.js";

const stage = $("stage"), layer = $("layer"), viewer = $("viewer");

export function layoutStage() {
  const {width, height} = outputSize();
  const box = viewer.getBoundingClientRect();
  const scale = Math.min(box.width / width, box.height / height);
  const w = Math.max(2, Math.floor(width * scale)), h = Math.max(2, Math.floor(height * scale));
  stage.style.width = w + "px";
  stage.style.height = h + "px";
  if (compositor) {
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    compositor.resize(Math.min(w * ratio, width), Math.min(h * ratio, height));
  }
}

export function place(node, box) {
  node.style.left = box.x * 100 + "%";
  node.style.top = box.y * 100 + "%";
  node.style.width = box.w * 100 + "%";
  node.style.height = box.h * 100 + "%";
}

// The boxes for overlays showing at the playhead.
export function renderLayer() {
  layer.replaceChildren();
  for (const item of state.overlays) {
    if (item.type === "fade") continue;
    const node = document.createElement("div");
    node.className = `overlay ${item.type}` + (state.selection?.id === item.id ? " selected" : "")
      + (item.type === "mosaic" && item.shape === "ellipse" ? " ellipse" : "");
    node.dataset.id = item.id;
    if (state.selection?.id === item.id) node.append(element("span", {className: "handle"}));
    layer.append(node);
  }
  updateLayer();
}

// Move and show the boxes for the current time (cheap; runs every frame).
export function updateLayer() {
  for (const node of layer.children) {
    if (!node.dataset.id) continue;  // The box being drawn.
    const item = find("overlay", node.dataset.id);
    node.hidden = !item || !visibleAt(item, state.playhead);
    if (item && !node.hidden) place(node, boxAt(item, state.playhead));
  }
}

// ---------- drawing a mosaic ----------

let drawing = false, drawn = null;

export const isDrawing = () => drawing;

// The mosaic button arms the preview: the next drag there marks the part to
// hide, and a plain click drops a default-sized square at that point.
export function startDrawing(onDone) {
  app.pause();
  drawing = true;
  drawn = onDone;
  stage.classList.add("drawing");
  $("add-mosaic").classList.add("active");
  app.setStatus("미리보기에서 가릴 부분을 끌어서 지정하세요. 클릭만 하면 그 자리에 기본 크기로 넣습니다. (Esc: 취소)");
}

export function stopDrawing(message) {
  drawing = false;
  stage.classList.remove("drawing");
  $("add-mosaic").classList.remove("active");
  app.setStatus(message);
}

function drawBox(event) {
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
    drawn(box);
  };
  layer.addEventListener("pointermove", move);
  layer.addEventListener("pointerup", up);
  layer.addEventListener("pointercancel", up);
  event.preventDefault();
}

// ---------- moving and resizing ----------

// The box an edit changes: the keyframe at the playhead when the overlay
// moves over time, else the overlay itself.
export function editableBox(item) {
  if (!item.keys.length) return item;
  const local = clamp(state.playhead - item.start, 0, item.end - item.start);
  let key = item.keys.find(each => Math.abs(each.t - local) < 1000);
  if (!key) {
    key = {t: local, ...boxAt(item, state.playhead)};
    item.keys.push(key);
    item.keys.sort((a, b) => a.t - b.t);
  }
  return key;
}

// Start (or extend) a moving overlay with a keyframe at the playhead.
export function addKey(item) {
  if (!item.keys.length) {
    const local = clamp(state.playhead - item.start, 0, item.end - item.start);
    item.keys.push({t: local, x: item.x, y: item.y, w: item.w, h: item.h});
    return item.keys[0];
  }
  return editableBox(item);
}

layer.addEventListener("pointerdown", event => {
  if (drawing) { drawBox(event); return; }
  const node = event.target.closest(".overlay");
  if (!node) { app.select(null); return; }
  const item = find("overlay", node.dataset.id);
  if (!item) return;
  if (state.selection?.id !== item.id) app.select({kind: "overlay", id: item.id});
  const target = layer.querySelector(`[data-id="${item.id}"]`);
  const resizing = event.target.classList.contains("handle");
  const startX = event.clientX, startY = event.clientY;
  const sw = stage.clientWidth, sh = stage.clientHeight;
  beginChange();
  const box = editableBox(item), origin = {...box};
  layer.setPointerCapture(event.pointerId);
  const move = moveEvent => {
    const dx = (moveEvent.clientX - startX) / sw, dy = (moveEvent.clientY - startY) / sh;
    if (resizing) {
      let w = clamp(origin.w + dx, 0.02, 1 - origin.x), h = clamp(origin.h + dy, 0.02, 1 - origin.y);
      if (item.type !== "mosaic" && item.type !== "shape") {  // Pictures and captions keep their shape.
        const ratio = origin.h / origin.w;
        h = w * ratio;
        if (origin.y + h > 1) { h = 1 - origin.y; w = h / ratio; }
      }
      box.w = w;
      box.h = h;
      if (item.type === "mosaic") for (const key of item.keys) { key.w = w; key.h = h; }
    } else {
      box.x = clamp(origin.x + dx, 0, 1 - box.w);
      box.y = clamp(origin.y + dy, 0, 1 - box.h);
    }
    if (target) place(target, boxAt(item, state.playhead));
    app.renderFrame();
  };
  const up = () => {
    layer.removeEventListener("pointermove", move);
    layer.removeEventListener("pointerup", up);
    layer.removeEventListener("pointercancel", up);
    endChange();
    app.refresh();
  };
  layer.addEventListener("pointermove", move);
  layer.addEventListener("pointerup", up);
  layer.addEventListener("pointercancel", up);
  event.preventDefault();
});

// Captions and shapes are drawn by the page at their exported pixel size; the
// preview shows these drawings and the export overlays them as PNG pictures.

import {outputSize} from "./model.js";

export const TEXT_TEMPLATES = {
  plain: {name: "기본 텍스트", y: 0.8, h: 0.09, style: {}},
  title: {name: "중앙 제목", y: 0.4, h: 0.15, style: {color: "#ffe08a", shadow: 65}},
  lower: {name: "하단 이름표", y: 0.79, h: 0.1, style: {align: "left", boxOpacity: 0.8, box: "#242050"}},
  note: {name: "상단 메모", y: 0.07, h: 0.09, style: {italic: true, boxOpacity: 0.65}},
};

// The latest cue takes precedence while cues overlap.
export function activeCaption(cues, time) {
  let active = null;
  for (const cue of cues) {
    if (cue.start <= time && time < cue.end && cue.text.trim() && (!active || active.start <= cue.start)) active = cue;
  }
  return active;
}

export function captionSegments(cues, duration) {
  const items = cues.filter(cue => cue.start < duration && cue.text.trim()).sort((a, b) => a.start - b.start);
  const times = [...new Set(items.flatMap(cue => [cue.start, Math.min(duration, cue.end)]))].sort((a, b) => a - b);
  const active = [], segments = [];
  let next = 0;
  for (let i = 0; i < times.length - 1; i++) {
    const start = times[i], end = times[i + 1];
    while (next < items.length && items[next].start <= start) active.push(items[next++]);
    while (active.length && active.at(-1).end <= start) active.pop();
    const cue = active.at(-1), previous = segments.at(-1);
    if (cue && previous?.cue === cue && previous.end === start) previous.end = end;
    else if (cue) segments.push({cue, start, end});
  }
  return segments;
}

// Build the same drawable text for the compositor and the export.
export function captionOverlay(cue, style, size) {
  const {id, start, end, text} = cue;
  const {font, color, bold, box, boxOpacity, outline, outlineWidth} = style;
  const h = Math.min(0.9, (text.split("\n").length * 1.2 + 0.2) * style.size / 100);
  const item = {id: "caption:" + id, start, end, text, type: "text", font, color, bold, box, boxOpacity,
                stroke: outline, strokeWidth: outlineWidth, h, align: "center", lineHeight: 1.2};
  const w = Math.min(0.94, textWidth(item, h, size)), margin = style.margin / 100;
  const y = style.position === "middle" ? (1 - h) / 2 : style.position === "top" ? margin : 1 - h - margin;
  return {...item, w, x: (1 - w) / 2, y: Math.max(0, Math.min(1 - h, y)),
          keys: [], blend: "normal", opacity: 1, fadeIn: 0, fadeOut: 0};
}

export const FONT = '"Malgun Gothic", "Apple SD Gothic Neo", "Noto Sans KR", sans-serif';
const measure = document.createElement("canvas").getContext("2d");

const family = item => (item.font ? `"${item.font}", ${FONT}` : FONT);
const lines = item => (item.text || " ").split("\n");

function fontSize(item, h) {
  return h / (lines(item).length * item.lineHeight + 0.2);
}

function fontOf(item, pixels) {
  return `${item.italic ? "italic " : ""}${item.bold ? "bold " : ""}${Math.max(1, Math.round(pixels))}px ${family(item)}`;
}

// Width (fraction of the frame) a caption needs at height h (fraction).
export function textWidth(item, h, {width, height} = outputSize()) {
  const size = fontSize(item, h * height);
  measure.font = fontOf(item, size);
  const widest = Math.max(...lines(item).map(line => measure.measureText(line || " ").width));
  return Math.min(0.98, (widest + size * 0.7 + size * item.strokeWidth / 100 * 2) / width);
}

function roundedRect(context, x, y, w, h, radius) {
  context.beginPath();
  context.roundRect(x, y, w, h, radius);
}

export function drawText(item, w, h) {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const context = canvas.getContext("2d");
  const rows = lines(item), size = fontSize(item, h);
  const step = size * item.lineHeight;
  if (item.boxOpacity > 0) {
    context.globalAlpha = item.boxOpacity;
    context.fillStyle = item.box;
    roundedRect(context, 0, 0, w, h, Math.min(w, h) * 0.12);
    context.fill();
    context.globalAlpha = 1;
  }
  context.font = fontOf(item, size);
  context.textAlign = item.align;
  context.textBaseline = "middle";
  context.lineJoin = "round";
  const stroke = size * item.strokeWidth / 100;
  const margin = size * 0.35 + stroke;
  const x = item.align === "left" ? margin : item.align === "right" ? w - margin : w / 2;
  const top = (h - rows.length * step) / 2 + step / 2;
  const maxWidth = Math.max(1, w - margin * 2);
  rows.forEach((line, i) => {
    const y = top + i * step;
    if (item.shadow > 0) {
      context.save();
      context.shadowColor = "rgba(0, 0, 0, 0.85)";
      context.shadowBlur = size * item.shadow / 100 * 0.6;
      context.shadowOffsetX = context.shadowOffsetY = size * 0.06;
      context.fillStyle = item.color;
      context.fillText(line, x, y, maxWidth);
      context.restore();
    }
    if (stroke > 0) {
      context.lineWidth = stroke * 2;
      context.strokeStyle = item.stroke;
      context.strokeText(line, x, y, maxWidth);
    }
    context.fillStyle = item.color;
    context.fillText(line, x, y, maxWidth);
  });
  return canvas;
}

export function drawShape(item, w, h) {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const context = canvas.getContext("2d");
  const line = Math.max(1, item.thickness * outputSize().height / 1080);
  context.strokeStyle = context.fillStyle = item.color;
  context.lineWidth = line;
  context.lineJoin = context.lineCap = "round";
  const inset = line / 2;
  if (item.shape === "rect") {
    context.beginPath();
    context.rect(inset, inset, w - line, h - line);
  } else if (item.shape === "ellipse") {
    context.beginPath();
    context.ellipse(w / 2, h / 2, Math.max(1, w / 2 - inset), Math.max(1, h / 2 - inset), 0, 0, Math.PI * 2);
  } else {
    const head = Math.min(h * 0.9, line * 4 + h * 0.2);
    context.beginPath();
    context.moveTo(inset, h / 2);
    context.lineTo(w - (item.shape === "arrow" ? head * 0.8 : inset), h / 2);
    context.stroke();
    if (item.shape === "arrow") {
      context.beginPath();
      context.moveTo(w - inset, h / 2);
      context.lineTo(w - head, h / 2 - head / 2);
      context.lineTo(w - head, h / 2 + head / 2);
      context.closePath();
      context.fill();
    }
    return canvas;
  }
  if (item.fill) context.fill();
  else context.stroke();
  return canvas;
}

// The drawing for a text or shape overlay at its exported pixel size.
export function drawOverlay(item, {width, height} = outputSize()) {
  const w = Math.max(2, Math.round(item.w * width)), h = Math.max(2, Math.round(item.h * height));
  return item.type === "text" ? drawText(item, w, h) : drawShape(item, w, h);
}

const drawings = new Map();

// Cached drawing for the preview, keyed by everything that changes it.
export function overlayDrawing(item) {
  const {width, height} = outputSize();
  const {id, start, end, x, y, keys, opacity, fadeIn, fadeOut, blend, ...look} = item;
  const key = JSON.stringify([look, Math.round(item.w * width), Math.round(item.h * height)]);
  let entry = drawings.get(item.id);
  if (!entry || entry.key !== key) {
    entry = {key, canvas: drawOverlay(item), version: (entry?.version ?? 0) + 1};
    drawings.set(item.id, entry);
  }
  return entry;
}

// Shared helpers. Times are integer microseconds; boxes are fractions (0-1)
// of the output picture.

export const US = 1_000_000;
export const $ = id => document.getElementById(id);
export const clamp = (value, low, high) => Math.min(Math.max(value, low), high);

const roundHalfEven = value => {
  const floor = Math.floor(value), rest = value - floor;
  return rest > 0.5 || (rest === 0.5 && floor % 2) ? floor + 1 : floor;
};

// Match the even pixel grid of the FFmpeg compositor (render.pixel_box).
export function pixelBox(box, width, height) {
  const x = Math.min(roundHalfEven(box.x * width / 2) * 2, width - 2);
  const y = Math.min(roundHalfEven(box.y * height / 2) * 2, height - 2);
  const w = Math.min(Math.max(2, roundHalfEven(box.w * width / 2) * 2), width - x);
  const h = Math.min(Math.max(2, roundHalfEven(box.h * height / 2) * 2), height - y);
  return {x, y, w, h};
}

// Late-bound calls between modules (set up by main.js), so modules need not
// import each other in a circle.
export const app = {
  refresh: () => {}, select: () => {}, setStatus: () => {}, renderFrame: () => {},
  renderTimeline: () => {}, renderControls: () => {}, seek: () => {}, pause: () => {},
};

export function setStatus(text) { $("status").textContent = text; }

export function clock(t) {
  const centis = Math.max(0, Math.floor(t / 10_000));
  const hours = Math.floor(centis / 360_000);
  const minutes = String(Math.floor(centis / 6000) % 60).padStart(2, "0");
  const secs = String(Math.floor(centis / 100) % 60).padStart(2, "0");
  return (hours ? hours + ":" : "") + minutes + ":" + secs + "." + String(centis % 100).padStart(2, "0");
}

// Timecode with frames, as editors show it: 00:01:23:15 is frame 15 of second 83.
export function frameClock(t, frame) {
  const whole = Math.max(0, Math.floor(t / US));
  const frames = Math.floor(Math.max(0, t - whole * US) / frame + 1e-6);
  const two = value => String(value).padStart(2, "0");
  return [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60, frames].map(two).join(":");
}

export function parseClock(text) {
  const parts = text.trim().split(":");
  if (parts.length > 3 || !parts.every((part, i) => (i === parts.length - 1 ? /^\d+(\.\d+)?$/ : /^\d+$/).test(part))) {
    return NaN;
  }
  return Math.round(parts.reduce((sum, part) => sum * 60 + Number(part), 0) * US);
}

export async function post(path, body, type = "application/json") {
  const response = await fetch(path, {
    method: "POST",
    headers: {"Content-Type": type},
    body: type === "application/json" ? JSON.stringify(body) : body,
  });
  const data = await response.json().catch(() => ({message: response.statusText}));
  if (!response.ok) throw new Error(data.message);
  return data;
}

export async function getJson(path) {
  const response = await fetch(path);
  const data = await response.json().catch(() => ({message: response.statusText}));
  if (!response.ok) throw new Error(data.message);
  return data;
}

export function element(tag, properties = {}, ...children) {
  const node = Object.assign(document.createElement(tag), properties);
  node.append(...children);
  return node;
}

export function button(text, action, className = "") {
  return element("button", {type: "button", textContent: text, className, onclick: action});
}

export function field(label, ...controls) {
  return element("div", {className: "field"}, element("label", {textContent: label}), ...controls);
}

export function hexToRgb(hex) {
  const value = parseInt(hex.slice(1), 16);
  return [(value >> 16 & 255) / 255, (value >> 8 & 255) / 255, (value & 255) / 255];
}

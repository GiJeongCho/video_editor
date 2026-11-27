// WebGL2 compositor for the preview. It draws a frame the way render.py
// builds the export: the clip at canvas size (fit, fill, or over a blurred
// fill), its fade, then each overlay in order over the result.
//
// Coordinates: boxes are fractions of the output frame with the origin at the
// top left. Every pass draws into a framebuffer of the preview size; passes
// that read the frame so far sample the previous framebuffer at the same pixel.

import {hexToRgb} from "./util.js";

const VERTEX = `#version 300 es
uniform vec4 uRect;
out vec2 vLocal;
void main() {
  vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  vLocal = corner;
  vec2 p = uRect.xy + corner * uRect.zw;
  gl_Position = vec4(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
}`;

const HEADER = `#version 300 es
precision highp float;
in vec2 vLocal;
out vec4 outColor;
uniform vec2 uSize;
// Top-left fraction of the frame for this fragment, and the frame so far here.
vec2 framePoint() { return vec2(gl_FragCoord.x / uSize.x, 1.0 - gl_FragCoord.y / uSize.y); }
vec2 bufferPoint(vec2 p) { return vec2(p.x, 1.0 - p.y); }
`;

// One clip picture into its rectangle; a solid colour when uMode is 1.
const CLIP = HEADER + `
uniform sampler2D uTex;
uniform vec4 uSrc;
uniform int uMode;
uniform vec4 uColor;
void main() {
  if (uMode == 1) { outColor = uColor; return; }
  outColor = vec4(texture(uTex, uSrc.xy + vLocal * uSrc.zw).rgb, 1.0);
}`;

// Copy a framebuffer, scaled when it is smaller (the blurred fill).
const COPY = HEADER + `
uniform sampler2D uBase;
void main() { outColor = vec4(texture(uBase, vLocal * vec2(1.0, -1.0) + vec2(0.0, 1.0)).rgb, 1.0); }`;

const BLEND_FUNCTIONS = `
vec3 blendWith(vec3 base, vec3 top, int mode) {
  if (mode == 1) return 1.0 - (1.0 - base) * (1.0 - top);
  if (mode == 2) return base * top;
  if (mode == 3) return mix(2.0 * base * top, 1.0 - 2.0 * (1.0 - base) * (1.0 - top), step(0.5, base));
  if (mode == 4) return max(base, top);
  if (mode == 5) return min(base, top);
  return top;
}`;

// A picture, caption, or video box over the frame so far.
const LAYER = HEADER + BLEND_FUNCTIONS + `
uniform sampler2D uBase;
uniform sampler2D uTex;
uniform vec4 uBox;
uniform float uAlpha;
uniform int uBlend;
uniform vec4 uKey;   // rgb, and 1 when the key colour is on
uniform vec2 uKeyAmount;  // similarity, blend (0-1), as FFmpeg colorkey
void main() {
  vec2 p = framePoint();
  vec3 base = texture(uBase, bufferPoint(p)).rgb;
  vec2 local = (p - uBox.xy) / uBox.zw;
  if (any(lessThan(local, vec2(0.0))) || any(greaterThanEqual(local, vec2(1.0)))) {
    outColor = vec4(base, 1.0);
    return;
  }
  vec4 top = texture(uTex, local);
  float alpha = top.a;
  if (uKey.a > 0.5) {
    float distance = length(top.rgb - uKey.rgb) / sqrt(3.0);
    float keep = uKeyAmount.y > 0.0 ? clamp((distance - uKeyAmount.x) / uKeyAmount.y, 0.0, 1.0)
                                     : step(uKeyAmount.x, distance);
    alpha *= keep;
  }
  outColor = vec4(mix(base, blendWith(base, top.rgb, uBlend), alpha * uAlpha), 1.0);
}`;

// Average the frame over each mosaic cell (one texel per cell).
const CELLS = HEADER + `
uniform sampler2D uBase;
uniform vec4 uBox;
uniform vec2 uCells;
void main() {
  vec2 cell = vec2(floor(gl_FragCoord.x), uCells.y - 1.0 - floor(gl_FragCoord.y));
  vec3 sum = vec3(0.0);
  for (int i = 0; i < 6; i++) {
    for (int j = 0; j < 6; j++) {
      vec2 local = (cell + (vec2(float(i), float(j)) + 0.5) / 6.0) / uCells;
      sum += texture(uBase, bufferPoint(uBox.xy + local * uBox.zw)).rgb;
    }
  }
  outColor = vec4(sum / 36.0, 1.0);
}`;

const MOSAIC = HEADER + `
uniform sampler2D uBase;
uniform sampler2D uCellTex;
uniform vec4 uBox;
uniform vec2 uCells;
uniform int uEllipse;
void main() {
  vec2 p = framePoint();
  vec3 base = texture(uBase, bufferPoint(p)).rgb;
  vec2 local = (p - uBox.xy) / uBox.zw;
  bool inside = all(greaterThanEqual(local, vec2(0.0))) && all(lessThan(local, vec2(1.0)));
  if (inside && uEllipse == 1) inside = dot(local * 2.0 - 1.0, local * 2.0 - 1.0) <= 1.0;
  if (!inside) { outColor = vec4(base, 1.0); return; }
  vec2 cell = min(floor(local * uCells), uCells - 1.0);
  outColor = vec4(texelFetch(uCellTex, ivec2(int(cell.x), int(uCells.y - 1.0 - cell.y)), 0).rgb, 1.0);
}`;

// One direction of a Gaussian blur, kept inside the box like FFmpeg's crop+gblur.
const BLUR = HEADER + `
uniform sampler2D uSrc;
uniform sampler2D uBase;
uniform vec4 uBox;
uniform vec2 uDir;
uniform float uSigma;
uniform int uFinal;
uniform int uEllipse;
void main() {
  vec2 p = framePoint();
  vec2 local = (p - uBox.xy) / uBox.zw;
  bool inside = all(greaterThanEqual(local, vec2(0.0))) && all(lessThan(local, vec2(1.0)));
  if (inside && uFinal == 1 && uEllipse == 1) inside = dot(local * 2.0 - 1.0, local * 2.0 - 1.0) <= 1.0;
  if (!inside) {
    outColor = vec4((uFinal == 1 ? texture(uBase, bufferPoint(p)) : texture(uSrc, bufferPoint(p))).rgb, 1.0);
    return;
  }
  vec2 low = vec2(uBox.x, 1.0 - uBox.y - uBox.w) * uSize + 0.5;
  vec2 high = vec2(uBox.x + uBox.z, 1.0 - uBox.y) * uSize - 0.5;
  int radius = int(min(ceil(uSigma * 3.0), 120.0));
  vec3 sum = vec3(0.0);
  float weights = 0.0;
  for (int k = -radius; k <= radius; k++) {
    float weight = exp(-float(k * k) / (2.0 * uSigma * uSigma));
    vec2 at = clamp(gl_FragCoord.xy + uDir * float(k), low, high);
    sum += texture(uSrc, at / uSize).rgb * weight;
    weights += weight;
  }
  outColor = vec4(sum / weights, 1.0);
}`;

const BLENDS = {normal: 0, screen: 1, multiply: 2, overlay: 3, lighten: 4, darken: 5};
const SMALL = 8;  // The blurred fill is blurred at 1/8 size, then scaled up.

export function createCompositor(canvas) {
  const gl = canvas.getContext("webgl2", {preserveDrawingBuffer: true, antialias: false, alpha: false});
  if (!gl) throw new Error("이 브라우저는 WebGL2를 지원하지 않아 미리보기를 그릴 수 없습니다. Chrome이나 Edge 최신 버전을 쓰세요.");
  gl.bindVertexArray(gl.createVertexArray());

  function compile(source) {
    const program = gl.createProgram();
    for (const [type, text] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, source]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, text);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
    const uniforms = {};
    const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < count; i++) {
      const name = gl.getActiveUniform(program, i).name;
      uniforms[name] = gl.getUniformLocation(program, name);
    }
    return {program, uniforms};
  }

  const programs = {clip: compile(CLIP), copy: compile(COPY), layer: compile(LAYER),
                    cells: compile(CELLS), mosaic: compile(MOSAIC), blur: compile(BLUR)};

  function newTexture(filter = gl.LINEAR) {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }

  function newTarget(width, height, filter) {
    const texture = newTexture(filter);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    return {texture, framebuffer, width, height};
  }

  function freeTarget(target) {
    if (!target) return;
    gl.deleteTexture(target.texture);
    gl.deleteFramebuffer(target.framebuffer);
  }

  let size = {width: 0, height: 0}, targets = {};
  const textures = new Map();  // key -> {texture, version, width, height}

  function resize(width, height) {
    width = Math.max(2, Math.round(width));
    height = Math.max(2, Math.round(height));
    if (width === size.width && height === size.height) return;
    size = {width, height};
    canvas.width = width;
    canvas.height = height;
    for (const target of Object.values(targets)) freeTarget(target);
    const small = [Math.max(2, Math.ceil(width / SMALL)), Math.max(2, Math.ceil(height / SMALL))];
    targets = {a: newTarget(width, height), b: newTarget(width, height), temp: newTarget(width, height),
               smallA: newTarget(...small), smallB: newTarget(...small)};
  }

  // Upload a picture, canvas, or video frame when its version changes.
  function texture(key, source, version) {
    let entry = textures.get(key);
    if (!entry) {
      entry = {texture: newTexture(), version: undefined};
      textures.set(key, entry);
    }
    if (version === undefined || entry.version !== version) {
      gl.bindTexture(gl.TEXTURE_2D, entry.texture);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      try {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
        entry.version = version;
      } catch {
        // A video between frames keeps its last picture.
      }
    }
    return entry.texture;
  }

  function forget(key) {
    const entry = textures.get(key);
    if (entry) {
      gl.deleteTexture(entry.texture);
      textures.delete(key);
    }
  }

  function use(name, target, rect = [0, 0, 1, 1]) {
    const program = programs[name];
    gl.useProgram(program.program);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.framebuffer : null);
    const width = target ? target.width : size.width, height = target ? target.height : size.height;
    gl.viewport(0, 0, width, height);
    gl.uniform4f(program.uniforms.uRect, ...rect);
    if (program.uniforms.uSize) gl.uniform2f(program.uniforms.uSize, width, height);
    return program.uniforms;
  }

  function bind(unit, location, textureObject) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, textureObject);
    gl.uniform1i(location, unit);
  }

  const draw = () => gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

  // Where a source of size sw x sh lands on a W x H frame: fit inside or fill.
  function placement(sw, sh, width, height, mode) {
    const scale = mode === "fill" ? Math.max(width / sw, height / sh) : Math.min(width / sw, height / sh);
    const w = sw * scale / width, h = sh * scale / height;
    if (mode === "fill") {  // Crop the source instead of drawing outside the frame.
      return {rect: [0, 0, 1, 1], src: [(1 - 1 / w) / 2, (1 - 1 / h) / 2, 1 / w, 1 / h]};
    }
    return {rect: [(1 - w) / 2, (1 - h) / 2, w, h], src: [0, 0, 1, 1]};
  }

  function blurPass(source, destination, box, dir, sigma, final, base, ellipse = false) {
    const u = use("blur", destination);
    bind(0, u.uSrc, source.texture);
    bind(1, u.uBase, (base || source).texture);
    gl.uniform4f(u.uBox, ...box);
    gl.uniform2f(u.uDir, ...dir);
    gl.uniform1f(u.uSigma, Math.max(0.5, sigma));
    gl.uniform1i(u.uFinal, final ? 1 : 0);
    gl.uniform1i(u.uEllipse, ellipse ? 1 : 0);
    draw();
  }

  // Draw one clip (with its bars, blurred fill, and fade) into `target`.
  function drawClip(clip, frame, target) {
    const [r, g, b] = hexToRgb(frame.background);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    gl.viewport(0, 0, target.width, target.height);
    gl.clearColor(r, g, b, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (clip.kind === "color") {
      const u = use("clip", target);
      gl.uniform1i(u.uMode, 1);
      gl.uniform4f(u.uColor, ...hexToRgb(clip.color), 1);
      draw();
    } else if (clip.source) {
      const tex = texture(clip.key, clip.source, clip.version);
      const same = Math.abs(clip.width / clip.height - frame.width / frame.height) < 1e-6
        && clip.width === frame.width;
      if (clip.fit === "blur" && !same) {
        const {rect, src} = placement(clip.width, clip.height, frame.width, frame.height, "fill");
        let u = use("clip", targets.smallA, rect);
        gl.uniform1i(u.uMode, 0);
        gl.uniform4f(u.uSrc, ...src);
        bind(0, u.uTex, tex);
        draw();
        const sigma = frame.height * 0.04 * targets.smallA.height / frame.height;
        blurPass(targets.smallA, targets.smallB, [0, 0, 1, 1], [1, 0], sigma, false);
        blurPass(targets.smallB, targets.smallA, [0, 0, 1, 1], [0, 1], sigma, false);
        u = use("copy", target);
        bind(0, u.uBase, targets.smallA.texture);
        draw();
      }
      const {rect, src} = same ? {rect: [0, 0, 1, 1], src: [0, 0, 1, 1]}
        : placement(clip.width, clip.height, frame.width, frame.height, clip.fit === "fill" ? "fill" : "fit");
      const u = use("clip", target, rect);
      gl.uniform1i(u.uMode, 0);
      gl.uniform4f(u.uSrc, ...src);
      bind(0, u.uTex, tex);
      draw();
    }
    if (clip.fade < 1) {  // Fade towards black: the whole frame, bars included.
      const u = use("clip", target);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.uniform1i(u.uMode, 1);
      gl.uniform4f(u.uColor, 0, 0, 0, 1 - clip.fade);
      draw();
      gl.disable(gl.BLEND);
    }
  }

  function drawLayer(layer, frame, from, to) {
    if (layer.type === "mosaic") {
      const box = layer.box;
      if (layer.style === "pixel") {
        const cols = Math.max(1, Math.min(1024, layer.cols)), rows = Math.max(1, Math.min(1024, layer.rows));
        const cells = cellTarget(cols, rows);
        let u = use("cells", cells);
        bind(0, u.uBase, from.texture);
        gl.uniform4f(u.uBox, ...box);
        gl.uniform2f(u.uCells, cols, rows);
        draw();
        u = use("mosaic", to);
        bind(0, u.uBase, from.texture);
        bind(1, u.uCellTex, cells.texture);
        gl.uniform4f(u.uBox, ...box);
        gl.uniform2f(u.uCells, cols, rows);
        gl.uniform1i(u.uEllipse, layer.ellipse ? 1 : 0);
        draw();
      } else {
        const sigma = layer.sigma * size.height / frame.height;
        blurPass(from, targets.temp, box, [1, 0], sigma, false);
        blurPass(targets.temp, to, box, [0, 1], sigma, true, from, layer.ellipse);
      }
      return;
    }
    const u = use("layer", to);
    bind(0, u.uBase, from.texture);
    bind(1, u.uTex, texture(layer.key, layer.source, layer.version));
    gl.uniform4f(u.uBox, ...layer.box);
    gl.uniform1f(u.uAlpha, layer.alpha);
    gl.uniform1i(u.uBlend, BLENDS[layer.blend] ?? 0);
    const key = layer.chroma;
    gl.uniform4f(u.uKey, ...(key ? [...hexToRgb(key.color), 1] : [0, 0, 0, 0]));
    gl.uniform2f(u.uKeyAmount, key ? key.similarity / 100 : 0, key ? key.blend / 100 : 0);
    draw();
  }

  let cells = null;
  function cellTarget(cols, rows) {
    if (!cells || cells.width !== cols || cells.height !== rows) {
      freeTarget(cells);
      cells = newTarget(cols, rows, gl.NEAREST);
    }
    return cells;
  }

  // frame: {width, height (output pixels), background, clip, layers}
  function render(frame) {
    if (!size.width) return;
    let from = targets.a, to = targets.b;
    if (frame.clip) {
      drawClip(frame.clip, frame, from);
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, from.framebuffer);
      gl.viewport(0, 0, from.width, from.height);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    for (const layer of frame.layers) {
      drawLayer(layer, frame, from, to);
      [from, to] = [to, from];
    }
    const u = use("copy", null);
    bind(0, u.uBase, from.texture);
    draw();
  }

  // RGB bytes of a part of the preview (fractions, top-left origin), top row first.
  function pixels(x, y, w, h) {
    const px = Math.round(x * size.width), pw = Math.max(1, Math.round(w * size.width));
    const ph = Math.max(1, Math.round(h * size.height));
    const py = size.height - Math.round(y * size.height) - ph;
    const data = new Uint8Array(pw * ph * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.readPixels(px, py, pw, ph, gl.RGBA, gl.UNSIGNED_BYTE, data);
    const rgb = [];
    for (let row = ph - 1; row >= 0; row--) {
      for (let col = 0; col < pw; col++) {
        const i = (row * pw + col) * 4;
        rgb.push(data[i], data[i + 1], data[i + 2]);
      }
    }
    return {width: pw, height: ph, rgb};
  }

  return {resize, render, pixels, forget, get size() { return size; }};
}

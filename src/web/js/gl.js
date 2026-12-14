// WebGL2 compositor for the preview. It draws a frame the way render.py
// builds the export: the clip at canvas size (fit, fill, or over a blurred
// fill), its fade, then each overlay in order over the result.
//
// Coordinates: boxes are fractions of the output frame with the origin at the
// top left. Every pass draws into a framebuffer of the preview size; passes
// that read the frame so far sample the previous framebuffer at the same pixel.

import {hexToRgb} from "./util.js";
import {LUT_SIZE, gradeTable, isNeutral} from "./grade.js";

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

// A solid colour (bars, colour clips, fades with blending).
const SOLID = HEADER + `
uniform vec4 uColor;
void main() { outColor = uColor; }`;

// One clip, the whole frame per pixel, in render.py's order: zoom (or Ken
// Burns) picks the point of the fitted frame; inside the picture the source
// is cropped, flipped, and turned back to its own pixel, then graded and
// sharpened; outside it the bars or the blurred fill; then vignette and fade.
const CLIP = HEADER + `
precision highp sampler3D;
uniform sampler2D uTex;
uniform sampler2D uFill;
uniform sampler3D uGrade;
uniform sampler3D uLut;
uniform int uKind;        // 0 picture, 1 colour
uniform vec3 uColor;      // colour clip, or the bars
uniform int uBlurFill;
uniform vec4 uPicture;    // where the fitted picture sits in the frame (uRect is the quad's)
uniform vec4 uSrc;        // the kept part of the source (crop), in source UV
uniform ivec3 uTurn;      // flipH, flipV, quarter turns clockwise
uniform vec3 uZoom;       // zoom, pan x, pan y (-1..1)
uniform int uUseGrade;
uniform int uUseLut;
uniform float uLutSize;
uniform float uSharpen;
uniform vec2 uTexel;
uniform float uVignette;
uniform float uFade;
const float GRADE_SIZE = ${LUT_SIZE}.0;
vec3 table(sampler3D lut, vec3 c, float size) {
  return texture(lut, c * ((size - 1.0) / size) + 0.5 / size).rgb;
}
vec2 sourcePoint(vec2 local) {
  if (uTurn.z == 1) local = vec2(local.y, 1.0 - local.x);
  else if (uTurn.z == 2) local = vec2(1.0 - local.x, 1.0 - local.y);
  else if (uTurn.z == 3) local = vec2(1.0 - local.y, local.x);
  if (uTurn.x == 1) local.x = 1.0 - local.x;
  if (uTurn.y == 1) local.y = 1.0 - local.y;
  return uSrc.xy + local * uSrc.zw;
}
vec3 picture(vec2 uv) {
  vec3 c = texture(uTex, uv).rgb;
  if (uUseGrade == 1) c = table(uGrade, c, GRADE_SIZE);
  if (uUseLut == 1) c = table(uLut, c, uLutSize);
  return c;
}
void main() {
  vec2 p = framePoint();
  vec2 q = p / uZoom.x + (1.0 - 1.0 / uZoom.x) * (uZoom.yz + 1.0) * 0.5;
  vec3 c;
  if (uKind == 1) {
    c = uColor;
  } else {
    vec2 local = (q - uPicture.xy) / uPicture.zw;
    if (any(lessThan(local, vec2(0.0))) || any(greaterThan(local, vec2(1.0)))) {
      c = uBlurFill == 1 ? texture(uFill, vec2(q.x, 1.0 - q.y)).rgb : uColor;
    } else {
      vec2 uv = sourcePoint(local);
      c = picture(uv);
      if (uSharpen > 0.0) {
        vec3 around = vec3(0.0);
        for (int i = -2; i <= 2; i++) for (int j = -2; j <= 2; j++) around += picture(uv + vec2(float(i), float(j)) * uTexel);
        c = clamp(c + uSharpen * (c - around / 25.0), 0.0, 1.0);
      }
    }
  }
  if (uVignette > 0.0) {
    float radius = length((p - 0.5) * 2.0) / sqrt(2.0);
    c *= 1.0 - uVignette / 100.0 * 0.9 * pow(clamp((radius - 0.3) / 0.7, 0.0, 1.0), 1.6);
  }
  outColor = vec4(c * uFade, 1.0);
}`;

// Two clips across a cut, as FFmpeg's xfade draws them; progress P runs 1 -> 0.
const TRANSITION = HEADER + `
uniform sampler2D uA;
uniform sampler2D uB;
uniform int uType;
uniform float uP;
uniform vec2 uFrame;  // output size in pixels
float smooth01(float edge0, float edge1, float x) {
  float t = clamp((x - edge0) / (edge1 - edge0), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}
vec3 mixf(vec3 a, vec3 b, float m) { return a * m + b * (1.0 - m); }
vec3 at(sampler2D tex, vec2 px) { return texture(tex, vec2(px.x / uFrame.x, 1.0 - px.y / uFrame.y)).rgb; }
void main() {
  vec2 px = framePoint() * uFrame;
  vec3 a = at(uA, px), b = at(uB, px);
  float P = uP, W = uFrame.x, H = uFrame.y;
  vec3 c = a;
  if (uType == 0) c = mixf(a, b, P);
  else if (uType == 1 || uType == 2) {
    vec3 bg = uType == 1 ? vec3(0.0) : vec3(1.0);
    c = mixf(mixf(a, bg, smooth01(0.8, 1.0, P)), mixf(bg, b, smooth01(0.2, 1.0, P)), P);
  }
  else if (uType == 3) c = px.x > W * P ? b : a;
  else if (uType == 4) c = px.x > W * (1.0 - P) ? a : b;
  else if (uType == 5) c = px.y > H * P ? b : a;
  else if (uType == 6) c = px.y > H * (1.0 - P) ? a : b;
  else if (uType == 7 || uType == 8) {
    float zx = (uType == 7 ? -P * W : P * W) + px.x;
    float zz = mod(zx, W);
    vec2 from = vec2(zz, px.y);
    c = (zx >= 0.0 && zx < W) ? at(uB, from) : at(uA, from);
  }
  else if (uType == 9 || uType == 10) {
    float z = length(vec2(W, H) * 0.5);
    float shift = ((uType == 9 ? P : 1.0 - P) - 0.5) * 3.0;
    float m = smooth01(0.0, 1.0, length(px - vec2(W, H) * 0.5) / z + shift);
    c = uType == 9 ? mixf(a, b, m) : mixf(b, a, m);
  }
  outColor = vec4(c, 1.0);
}`;
export const TRANSITION_TYPES = ["fade", "fadeblack", "fadewhite", "wipeleft", "wiperight", "wipeup",
                                 "wipedown", "slideleft", "slideright", "circleopen", "circleclose"];

// Copy a framebuffer, scaled when it is smaller (the blurred fill).
const COPY = HEADER + `
uniform sampler2D uBase;
uniform float uBrightness;
void main() { outColor = vec4(texture(uBase, bufferPoint(vLocal)).rgb * uBrightness, 1.0); }`;

const BLEND_FUNCTIONS = `
vec3 blendWith(vec3 base, vec3 top, int mode) {
  if (mode == 1) return 1.0 - (1.0 - base) * (1.0 - top);
  if (mode == 2) return base * top;
  if (mode == 3) return mix(2.0 * base * top, 1.0 - 2.0 * (1.0 - base) * (1.0 - top), step(0.5, base));
  if (mode == 4) return max(base, top);
  if (mode == 5) return min(base, top);
  return top;
}`;

// A picture, caption, or video box over the frame so far; a key colour drops
// out like FFmpeg's colorkey, and despill takes the spill out of what is left.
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
    vec3 spill = top.rgb;
    if (uKey.b > uKey.g) spill.b -= max(spill.b - (spill.r * 0.5 + spill.g * 0.5), 0.0);
    else spill.g -= max(spill.g - (spill.r * 0.5 + spill.b * 0.5), 0.0);
    top.rgb = spill;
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

  const programs = {clip: compile(CLIP), solid: compile(SOLID), copy: compile(COPY), layer: compile(LAYER),
                    cells: compile(CELLS), mosaic: compile(MOSAIC), blur: compile(BLUR),
                    transition: compile(TRANSITION)};

  // 3D colour tables: the clip's grade, and LUT files the user opened.
  function newTable() {
    gl.activeTexture(gl.TEXTURE7);
    const table = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, table);
    for (const [key, value] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
                                [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
                                [gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_3D, key, value);
    return table;
  }
  const tables = new Map();  // key -> {table, size}
  function tableFor(key, size, data) {
    let entry = tables.get(key);
    if (!entry) {
      gl.activeTexture(gl.TEXTURE7);
      entry = {table: newTable(), size};
      gl.bindTexture(gl.TEXTURE_3D, entry.table);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, size, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, data());
      tables.set(key, entry);
      if (tables.size > 64) {
        const [oldest] = tables.keys();
        gl.deleteTexture(tables.get(oldest).table);
        tables.delete(oldest);
      }
    }
    return entry;
  }
  const empty3d = newTable();
  gl.bindTexture(gl.TEXTURE_3D, empty3d);
  gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, 1, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));

  function newTexture(filter = gl.LINEAR) {
    gl.activeTexture(gl.TEXTURE7);  // Never disturb what a pass has bound on its units.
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
               clipA: newTarget(width, height), clipB: newTarget(width, height),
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
      // Upload on a unit no pass samples from, so the textures a pass has bound stay put.
      gl.activeTexture(gl.TEXTURE7);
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

  function bind(unit, location, textureObject, kind = gl.TEXTURE_2D) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(kind, textureObject);
    gl.uniform1i(location, unit);
  }

  const draw = () => gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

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

  // Where a picture of sw x sh lands when brought to the frame (fractions).
  function placement(sw, sh, width, height, mode) {
    const scale = mode === "fill" ? Math.max(width / sw, height / sh) : Math.min(width / sw, height / sh);
    const w = sw * scale / width, h = sh * scale / height;
    return [(1 - w) / 2, (1 - h) / 2, w, h];
  }

  // Draw one clip (bars or blurred fill, grade, transform, zoom, vignette, fade) into `target`.
  function drawClip(clip, frame, target) {
    const background = hexToRgb(frame.background);
    let tex = null, size = [frame.width, frame.height], src = [0, 0, 1, 1], turn = [0, 0, 0];
    if (clip.kind !== "color") {
      if (!clip.source) return;
      tex = texture(clip.key, clip.source, clip.version);
      const transform = clip.transform, crop = transform.crop;
      src = [crop.l, crop.t, 1 - crop.l - crop.r, 1 - crop.t - crop.b];
      size = [clip.width * src[2], clip.height * src[3]];
      turn = [transform.flipH ? 1 : 0, transform.flipV ? 1 : 0, transform.rotate / 90];
      if (turn[2] % 2) size = [size[1], size[0]];
    }
    const same = Math.round(size[0]) === frame.width && Math.round(size[1]) === frame.height;
    const fit = clip.fit === "fill" ? "fill" : "fit";
    const rect = same ? [0, 0, 1, 1] : placement(size[0], size[1], frame.width, frame.height, fit);
    const blurFill = clip.kind !== "color" && clip.fit === "blur" && !same;
    if (blurFill) {  // The blurred fill, at 1/8 size, sampled by the clip pass.
      const fill = placement(size[0], size[1], frame.width, frame.height, "fill");
      gl.bindFramebuffer(gl.FRAMEBUFFER, targets.smallA.framebuffer);
      gl.clearColor(...background, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      clipPass(targets.smallA, {...clip, vignette: 0, fade: 1}, tex, fill, src, turn, background, false,
               [1, 0, 0]);
      const sigma = frame.height * 0.04 * targets.smallA.height / frame.height;
      blurPass(targets.smallA, targets.smallB, [0, 0, 1, 1], [1, 0], sigma, false);
      blurPass(targets.smallB, targets.smallA, [0, 0, 1, 1], [0, 1], sigma, false);
    }
    clipPass(target, clip, tex, rect, src, turn, background, blurFill, clip.zoom ?? [1, 0, 0]);
  }

  function clipPass(target, clip, tex, rect, src, turn, background, blurFill, zoom) {
    const u = use("clip", target);
    const grade = clip.grade;
    gl.uniform1i(u.uKind, clip.kind === "color" ? 1 : 0);
    gl.uniform3f(u.uColor, ...(clip.kind === "color" ? hexToRgb(clip.color) : background));
    gl.uniform1i(u.uBlurFill, blurFill ? 1 : 0);
    gl.uniform4f(u.uPicture, ...rect);
    gl.uniform4f(u.uSrc, ...src);
    gl.uniform3i(u.uTurn, ...turn);
    gl.uniform3f(u.uZoom, ...zoom);
    // A texture never samples the framebuffer being drawn (WebGL forbids the loop).
    const spare = target === targets.smallA ? targets.smallB.texture : targets.smallA.texture;
    bind(0, u.uTex, tex ?? spare);
    bind(1, u.uFill, spare);
    const graded = grade && !isNeutral(grade);
    bind(2, u.uGrade, graded ? tableFor("grade:" + JSON.stringify(grade), LUT_SIZE, () => gradeTable(grade)).table : empty3d,
         gl.TEXTURE_3D);
    const lut = clip.lut;
    bind(3, u.uLut, lut ? tableFor("lut:" + lut.key, lut.size, () => lut.data).table : empty3d, gl.TEXTURE_3D);
    gl.uniform1i(u.uUseGrade, graded ? 1 : 0);
    gl.uniform1i(u.uUseLut, lut ? 1 : 0);
    gl.uniform1f(u.uLutSize, lut ? lut.size : 1);
    gl.uniform1f(u.uSharpen, grade ? grade.sharpen / 100 * 1.5 : 0);
    gl.uniform2f(u.uTexel, clip.width ? 1 / clip.width : 0, clip.height ? 1 / clip.height : 0);
    gl.uniform1f(u.uVignette, clip.vignette ?? (grade ? grade.vignette : 0));
    gl.uniform1f(u.uFade, clip.fade ?? 1);
    draw();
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

  // frame: {width, height (output pixels), background, clip, next, transition, layers}
  function render(frame) {
    if (!size.width) return;
    let from = targets.a, to = targets.b;
    if (frame.clip && frame.next && frame.transition) {
      drawClip(frame.clip, frame, targets.clipA);
      drawClip(frame.next, frame, targets.clipB);
      const u = use("transition", from);
      bind(0, u.uA, targets.clipA.texture);
      bind(1, u.uB, targets.clipB.texture);
      gl.uniform1i(u.uType, Math.max(0, TRANSITION_TYPES.indexOf(frame.transition.type)));
      gl.uniform1f(u.uP, 1 - frame.transition.progress);
      gl.uniform2f(u.uFrame, frame.width, frame.height);
      draw();
    } else if (frame.clip) {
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
    gl.uniform1f(u.uBrightness, frame.brightness ?? 1);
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

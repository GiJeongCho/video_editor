// Colour correction for the preview: the same function as src/color.py
// (grade_color), sampled into a 3D table the compositor uses as a texture.

const LUMA = [0.2126, 0.7152, 0.0722];
export const LUT_SIZE = 33;
export const PRESETS = {
  none: {},
  mono: {saturation: -100},
  sepia: {saturation: -100, tone: [1.07, 0.88, 0.66]},
  vintage: {contrast: -15, saturation: -25, temperature: 20, lift: 0.06},
  warm: {temperature: 35},
  cool: {temperature: -35},
  vivid: {saturation: 40, contrast: 15},
  cinematic: {contrast: 12, saturation: -10, split: 0.08},
  faded: {lift: 0.08, saturation: -30, contrast: -10},
};
export const PRESET_NAMES = {none: "없음", mono: "흑백", sepia: "세피아", vintage: "빈티지", warm: "따뜻하게",
                             cool: "차갑게", vivid: "선명하게", cinematic: "시네마틱", faded: "바랜 느낌"};
const NEUTRAL = {exposure: 0, contrast: 0, saturation: 0, temperature: 0, tint: 0, highlights: 0, shadows: 0, preset: "none"};

export const isNeutral = grade => Object.entries(NEUTRAL).every(([key, value]) => (grade[key] ?? value) === value);

const clamp = (value, low = 0, high = 1) => Math.min(Math.max(value, low), high);
const luma = (r, g, b) => LUMA[0] * r + LUMA[1] * g + LUMA[2] * b;

export function gradeColor(r, g, b, grade) {
  const preset = PRESETS[grade.preset ?? "none"];
  const contrast = clamp(grade.contrast + (preset.contrast ?? 0), -100, 100);
  const saturation = clamp(grade.saturation + (preset.saturation ?? 0), -100, 100);
  const temperature = clamp(grade.temperature + (preset.temperature ?? 0), -100, 100);

  const gain = 2 ** (grade.exposure / 100 * 1.5);
  r *= gain; g *= gain; b *= gain;
  const warm = temperature / 100, tint = grade.tint / 100;
  r *= 1 + 0.18 * warm; g *= 1 - 0.12 * tint; b *= 1 - 0.18 * warm;

  let light = clamp(luma(r, g, b));
  const lift = grade.shadows / 100 * 0.3 * (1 - light) ** 2 + grade.highlights / 100 * 0.3 * light ** 2;
  r += lift; g += lift; b += lift;

  const factor = 1 + contrast / 100;
  r = (r - 0.5) * factor + 0.5; g = (g - 0.5) * factor + 0.5; b = (b - 0.5) * factor + 0.5;

  light = luma(r, g, b);
  const keep = Math.max(0, 1 + saturation / 100);
  r = light + (r - light) * keep; g = light + (g - light) * keep; b = light + (b - light) * keep;

  if (preset.tone) { r *= preset.tone[0]; g *= preset.tone[1]; b *= preset.tone[2]; }
  if (preset.lift) {
    const amount = preset.lift;
    r = r * (1 - amount) + amount; g = g * (1 - amount) + amount; b = b * (1 - amount) + amount;
  }
  if (preset.split) {
    const shift = (clamp(luma(r, g, b)) - 0.5) * 2 * preset.split;
    r += shift; b -= shift;
  }
  return [clamp(r), clamp(g), clamp(b)];
}

// RGBA bytes of the table, red changing fastest (the WebGL 3D texture layout).
export function gradeTable(grade, size = LUT_SIZE) {
  const data = new Uint8Array(size * size * size * 4);
  const step = 1 / (size - 1);
  let i = 0;
  for (let blue = 0; blue < size; blue++) {
    for (let green = 0; green < size; green++) {
      for (let red = 0; red < size; red++) {
        const [r, g, b] = gradeColor(red * step, green * step, blue * step, grade);
        data[i++] = Math.round(r * 255);
        data[i++] = Math.round(g * 255);
        data[i++] = Math.round(b * 255);
        data[i++] = 255;
      }
    }
  }
  return data;
}

export function vignetteAlpha(x, y, strength) {
  const radius = Math.hypot((x - 0.5) * 2, (y - 0.5) * 2) / Math.SQRT2;
  return strength / 100 * 0.9 * clamp((radius - 0.3) / 0.7) ** 1.6;
}

// Make window.__grade available for tests that compare with color.py.
window.__grade = {gradeColor, vignetteAlpha};

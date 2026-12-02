"""Colour correction shared by the export and (as a copy in web/js/grade.js)
the preview: one function maps an sRGB colour (0-1) through a clip's grade.

The export applies it as a 3D lookup table (.cube) with FFmpeg's lut3d; the
preview builds the same table as a WebGL 3D texture. Vignettes are a dark
overlay with the alpha from vignette_alpha.
"""

import math
import struct
import zlib


LUMA = (0.2126, 0.7152, 0.0722)
LUT_SIZE = 33
PRESETS = {
    "none": {},
    "mono": {"saturation": -100},
    "sepia": {"saturation": -100, "tone": (1.07, 0.88, 0.66)},
    "vintage": {"contrast": -15, "saturation": -25, "temperature": 20, "lift": 0.06},
    "warm": {"temperature": 35},
    "cool": {"temperature": -35},
    "vivid": {"saturation": 40, "contrast": 15},
    "cinematic": {"contrast": 12, "saturation": -10, "split": 0.08},
    "faded": {"lift": 0.08, "saturation": -30, "contrast": -10},
}
NEUTRAL = {"exposure": 0, "contrast": 0, "saturation": 0, "temperature": 0, "tint": 0,
           "highlights": 0, "shadows": 0, "preset": "none"}


def is_neutral(grade):
    return all(grade.get(key, value) == value for key, value in NEUTRAL.items())


def clamp(value, low=0.0, high=1.0):
    return min(max(value, low), high)


def luma(r, g, b):
    return LUMA[0] * r + LUMA[1] * g + LUMA[2] * b


def grade_color(r, g, b, grade):
    """The graded colour of (r, g, b); keep in step with gradeColor in grade.js."""
    preset = PRESETS[grade.get("preset", "none")]
    contrast = clamp(grade["contrast"] + preset.get("contrast", 0), -100, 100)
    saturation = clamp(grade["saturation"] + preset.get("saturation", 0), -100, 100)
    temperature = clamp(grade["temperature"] + preset.get("temperature", 0), -100, 100)

    gain = 2 ** (grade["exposure"] / 100 * 1.5)  # Up to 1.5 stops either way.
    r, g, b = r * gain, g * gain, b * gain
    warm, tint = temperature / 100, grade["tint"] / 100
    r, g, b = r * (1 + 0.18 * warm), g * (1 - 0.12 * tint), b * (1 - 0.18 * warm)

    light = clamp(luma(r, g, b))
    lift = grade["shadows"] / 100 * 0.3 * (1 - light) ** 2 + grade["highlights"] / 100 * 0.3 * light ** 2
    r, g, b = r + lift, g + lift, b + lift

    factor = 1 + contrast / 100
    r, g, b = (r - 0.5) * factor + 0.5, (g - 0.5) * factor + 0.5, (b - 0.5) * factor + 0.5

    light = luma(r, g, b)
    keep = max(0.0, 1 + saturation / 100)
    r, g, b = light + (r - light) * keep, light + (g - light) * keep, light + (b - light) * keep

    if "tone" in preset:
        tr, tg, tb = preset["tone"]
        r, g, b = r * tr, g * tg, b * tb
    if "lift" in preset:
        amount = preset["lift"]
        r, g, b = r * (1 - amount) + amount, g * (1 - amount) + amount, b * (1 - amount) + amount
    if "split" in preset:  # Warm highlights, cool shadows.
        shift = (clamp(luma(r, g, b)) - 0.5) * 2 * preset["split"]
        r, b = r + shift, b - shift
    return clamp(r), clamp(g), clamp(b)


def cube_text(grade, size=LUT_SIZE):
    """The grade as an Adobe .cube 3D table (red changes fastest)."""
    lines = [f"LUT_3D_SIZE {size}"]
    step = 1 / (size - 1)
    for blue in range(size):
        for green in range(size):
            for red in range(size):
                r, g, b = grade_color(red * step, green * step, blue * step, grade)
                lines.append(f"{r:.6f} {g:.6f} {b:.6f}")
    return "\n".join(lines) + "\n"


def parse_cube(text):
    """Read a .cube file: (size, [(r, g, b), ...] with red changing fastest)."""
    size, values = None, []
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        head = line.split()[0].upper()
        if head == "LUT_3D_SIZE":
            size = int(line.split()[1])
        elif head in ("TITLE", "DOMAIN_MIN", "DOMAIN_MAX", "LUT_1D_SIZE"):
            if head == "LUT_1D_SIZE":
                raise ValueError("1D LUT은 지원하지 않습니다. 3D .cube 파일을 쓰세요.")
        else:
            parts = line.split()
            if len(parts) != 3:
                raise ValueError("LUT 파일을 읽을 수 없습니다.")
            values.append(tuple(float(part) for part in parts))
    if not size or not 2 <= size <= 128 or len(values) != size ** 3:
        raise ValueError("LUT 파일을 읽을 수 없습니다.")
    return size, values


def vignette_alpha(x, y, strength):
    """Darkening (0-1) at a point of the frame (0-1 each way); keep in step with grade.js."""
    radius = math.hypot((x - 0.5) * 2, (y - 0.5) * 2) / math.sqrt(2)
    return strength / 100 * 0.9 * clamp((radius - 0.3) / 0.7) ** 1.6


def vignette_png(strength, width=384, height=216):
    """A black PNG whose alpha is the vignette, to scale over the frame."""
    rows = []
    for row in range(height):
        y = (row + 0.5) / height
        line = bytearray(b"\x00")  # Filter type: none.
        for column in range(width):
            alpha = vignette_alpha((column + 0.5) / width, y, strength)
            line += bytes((0, 0, 0, round(alpha * 255)))
        rows.append(bytes(line))

    return rgba_png(width, height, rows)


def rgba_png(width, height, rows):
    def chunk(kind, data):
        return (struct.pack(">I", len(data)) + kind + data
                + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF))

    header = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    compressor = zlib.compressobj(6)
    data = b"".join(compressor.compress(row) for row in rows) + compressor.flush()
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header)
            + chunk(b"IDAT", data) + chunk(b"IEND", b""))

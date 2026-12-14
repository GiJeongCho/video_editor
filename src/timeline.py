"""Timeline edits: the edit format the editor page keeps, and its validation.

Times are integer microsecond ticks on the output timeline; boxes are
fractions (0-1) of the output frame. An edit holds:

    canvas     None (follow the first clip) or {width, height, fps, background}
    clips      pieces played in order: video pieces, pictures, or plain colour
    overlays   mosaic, picture, text, shape, and picture-in-picture video boxes
    sounds     sound effects and music
    markers    named points on the timeline
    subtitles  a caption track with one shared style
    tracks     hidden or muted tracks, which the export leaves out too
    bin        every file the project keeps at hand, used or not

check_edit validates and completes an edit (every field gets its default) for
saving and opening. check_project then resolves the source ids against opened
media and trims everything to what can be rendered (see render.py).
"""

import copy
import math
import re

from media import seconds


REQUIRED = object()
COLOR = re.compile(r"#[0-9a-fA-F]{6}")
BAD_EDIT = "잘못된 편집 데이터입니다."
BAD_TIME = "시간 값이 잘못됐습니다."
OUTSIDE = "위치나 크기 값이 화면을 벗어납니다."
UNKNOWN_FILE = "편집에 쓰인 파일을 찾을 수 없습니다. 파일을 다시 열어 주세요."
WRONG_FILE = "여기에 쓸 수 없는 파일입니다."

STYLES = ("pixel", "blur")
SHAPES = ("rect", "ellipse")
FITS = ("fit", "fill", "blur")
BLENDS = ("normal", "screen", "multiply", "overlay", "lighten", "darken")
TRANSITIONS = ("fade", "fadeblack", "fadewhite", "wipeleft", "wiperight", "wipeup", "wipedown",
               "slideleft", "slideright", "circleopen", "circleclose")
PRESETS = ("none", "mono", "sepia", "vintage", "warm", "cool", "vivid", "cinematic", "faded")
DRAWINGS = ("rect", "ellipse", "arrow", "line")
TEXT_LIMIT = 2000
MAX_ITEMS = 5000
MAX_KEYS = 100


# ---------- cuts (command-line projects) ----------

def kept_ranges(cuts, duration, limit, frame):
    """Return the source ranges that remain after removing the cuts.

    Cuts may reach `limit` (the container length), but the output always ends
    with the video at `duration`. A range shorter than `frame` may contain no
    picture, so it is removed together with the cuts around it.
    """
    position = 0
    ranges = []
    for start, end in sorted(cuts):
        if not 0 <= start < end <= limit:
            raise ValueError(f"Cut lies outside the video (duration {seconds(limit)} s).")
        start, end = min(start, duration), min(end, duration)
        if start - position >= frame:
            ranges.append((position, start))
        position = max(position, end)
    if duration - position >= frame:
        ranges.append((position, duration))
    if not ranges:
        raise ValueError("The cuts remove the entire video.")
    return ranges


def parse_cuts(value):
    """Check cuts read from JSON: a list of [start, end] pairs of integer ticks."""
    if not isinstance(value, list) or not all(
            isinstance(cut, list) and len(cut) == 2 and all(type(t) is int for t in cut)
            for cut in value):
        raise ValueError("Invalid cut ranges.")
    return value


# ---------- field checks ----------
# Each check turns a JSON value into its stored form or raises ValueError with
# a message for the user; `default` is used when the field is missing.

def _check(test, default, message):
    def check(value):
        result = test(value)
        if result is _INVALID:
            raise ValueError(message)
        return result
    check.default = default
    check.message = message
    return check


_INVALID = object()


def number(low, high, default=REQUIRED, message="설정 값이 잘못됐습니다."):
    def test(value):
        if (type(value) not in (int, float) or not math.isfinite(value)
                or not low <= value <= high):
            return _INVALID
        return float(value)
    return _check(test, float(default) if type(default) is int else default, message)


def integer(low, high, default=REQUIRED, message="설정 값이 잘못됐습니다."):
    return _check(lambda value: value if type(value) is int and low <= value <= high else _INVALID,
                  default, message)


def ticks(default=REQUIRED, message=BAD_TIME):
    return _check(lambda value: value if type(value) is int and value >= 0 else _INVALID,
                  default, message)


def fraction(default=REQUIRED):
    return number(0, 1, default, OUTSIDE)


def flag(default=False):
    return _check(lambda value: value if type(value) is bool else _INVALID, default,
                  "설정 값이 잘못됐습니다.")


def choice(options, default=REQUIRED, message="설정 값이 잘못됐습니다."):
    return _check(lambda value: value if value in options else _INVALID, default, message)


def color(default=REQUIRED, message="색 값이 잘못됐습니다."):
    return _check(lambda value: value.lower() if isinstance(value, str) and COLOR.fullmatch(value)
                  else _INVALID, default, message)


def text(limit, default="", message=None):
    message = message or f"글자는 {limit}자까지 쓸 수 있습니다."
    return _check(lambda value: value if isinstance(value, str) and len(value) <= limit
                  else _INVALID, default, message)


def record(spec, default=REQUIRED):
    """A nested object; with default None it may be left out or null."""
    def check(value):
        return fields(value, spec)
    check.default = default
    check.message = BAD_EDIT
    return check


def listing(item_check, limit=MAX_ITEMS, default=()):
    def check(value):
        if not isinstance(value, list) or len(value) > limit:
            raise ValueError(BAD_EDIT)
        return [item_check(item) for item in value]
    check.default = list(default)
    check.message = BAD_EDIT
    return check


def fields(item, spec):
    """Check every field of `spec` in `item`; unknown fields are dropped."""
    if not isinstance(item, dict):
        raise ValueError(BAD_EDIT)
    result = {}
    for key, check in spec.items():
        value = item.get(key)
        if value is None:
            if check.default is REQUIRED:
                raise ValueError(check.message)
            result[key] = copy.deepcopy(check.default)
        else:
            result[key] = check(value)
    return result


def source_ref(kinds, allowed, default=REQUIRED):
    """A source id that must name an opened file of one of the `allowed` kinds."""
    def check(value):
        if not isinstance(value, str) or value not in kinds:
            raise ValueError(UNKNOWN_FILE)
        if kinds[value] not in allowed:
            raise ValueError(WRONG_FILE)
        return value
    check.default = default
    check.message = UNKNOWN_FILE
    return check


# ---------- the edit ----------

GRADE = {
    "exposure": number(-100, 100, 0), "contrast": number(-100, 100, 0),
    "saturation": number(-100, 100, 0), "temperature": number(-100, 100, 0),
    "tint": number(-100, 100, 0), "highlights": number(-100, 100, 0),
    "shadows": number(-100, 100, 0), "vignette": number(0, 100, 0),
    "sharpen": number(0, 100, 0), "preset": choice(PRESETS, "none"),
}
CROP = {key: number(0, 0.9, 0.0) for key in ("l", "t", "r", "b")}
TRANSFORM = {
    "crop": record(CROP, {key: 0.0 for key in CROP}),
    "flipH": flag(), "flipV": flag(), "rotate": choice((0, 90, 180, 270), 0),
    "zoom": number(1, 5, 1.0), "panX": number(-1, 1, 0.0), "panY": number(-1, 1, 0.0),
}
VIEW = {"zoom": number(1, 5, 1.0), "x": number(-1, 1, 0.0), "y": number(-1, 1, 0.0)}
KEY = {"t": ticks(), "x": number(-1, 2), "y": number(-1, 2), "w": number(0.005, 3),
       "h": number(0.005, 3)}
TEXT_STYLE = {
    "font": text(80, ""), "bold": flag(True), "italic": flag(False),
    "align": choice(("left", "center", "right"), "center"),
    "stroke": color("#000000"), "strokeWidth": number(0, 40, 14),
    "shadow": number(0, 100, 0), "box": color("#000000"), "boxOpacity": number(0, 1, 0.0),
    "lineHeight": number(0.8, 3, 1.2),
}
SUBTITLE_STYLE = {
    "font": text(80, ""), "size": number(2, 20, 6.0), "color": color("#ffffff"),
    "outline": color("#000000"), "outlineWidth": number(0, 10, 3.0), "bold": flag(True),
    "box": color("#000000"), "boxOpacity": number(0, 1, 0.0),
    "position": choice(("bottom", "middle", "top"), "bottom"), "margin": number(0, 40, 6.0),
}


def clip_spec(kinds, kind):
    spec = {
        "kind": choice(("video", "image", "color"), "video"),
        "in": ticks(), "out": ticks(),
        "fadeIn": ticks(0), "fadeOut": ticks(0),
        "fit": choice(FITS, "fit"),
        "grade": record({**GRADE, "lut": source_ref(kinds, ("lut",), None)}, {**fields({}, GRADE), "lut": None}),
        "transform": record(TRANSFORM, fields({}, TRANSFORM)),
        "transition": record({"type": choice(TRANSITIONS, "fade"),
                              "duration": ticks(500_000)}, None),
    }
    if kind == "video":
        spec.update(source=source_ref(kinds, ("video",)), speed=number(0.1, 8, 1.0),
                    volume=number(0, 2, 1.0), muted=flag(), audioFadeIn=ticks(0),
                    audioFadeOut=ticks(0), denoise=number(0, 100, 0))
    elif kind == "image":
        spec.update(source=source_ref(kinds, ("image",)),
                    kenBurns=record({"from": record(VIEW), "to": record(VIEW)}, None))
    else:
        spec.update(color=color("#000000"))
    return spec


def check_clip(item, kinds):
    if not isinstance(item, dict):
        raise ValueError(BAD_EDIT)
    kind = item.get("kind", "video")
    if kind not in ("video", "image", "color"):
        raise ValueError("알 수 없는 클립입니다.")
    clip = fields(item, clip_spec(kinds, kind))
    if clip["in"] >= clip["out"]:
        raise ValueError("클립 범위가 잘못됐습니다.")
    if kind != "video" and clip["in"] != 0:
        raise ValueError("클립 범위가 잘못됐습니다.")
    crop = clip["transform"]["crop"]
    if crop["l"] + crop["r"] > 0.9 or crop["t"] + crop["b"] > 0.9:
        raise ValueError("자르는 영역이 너무 큽니다.")
    return clip


def overlay_spec(kinds, kind):
    if kind == "fade":
        return {"type": choice(("fade",)), "start": ticks(), "end": ticks(),
                "direction": choice(("in", "out"))}
    spec = {
        "type": choice((kind,)), "start": ticks(), "end": ticks(),
        **{key: fraction() for key in ("x", "y", "w", "h")},
        "opacity": number(0, 1, 1.0), "fadeIn": ticks(0), "fadeOut": ticks(0),
        "blend": choice(BLENDS, "normal"), "keys": listing(record(KEY), MAX_KEYS), "ease": flag(),
    }
    if kind == "mosaic":
        spec.update(style=choice(STYLES, message="모자이크 방식이 잘못됐습니다."),
                    strength=integer(1, 100, message="모자이크 강도는 1~100이어야 합니다."),
                    shape=choice(SHAPES, "rect", "모자이크 모양이 잘못됐습니다."))
    elif kind == "image":
        spec.update(source=source_ref(kinds, ("image",)))
    elif kind == "text":
        spec.update(text=text(TEXT_LIMIT, REQUIRED, f"텍스트는 {TEXT_LIMIT}자까지 쓸 수 있습니다."),
                    color=color(REQUIRED, "텍스트 색이 잘못됐습니다."), **TEXT_STYLE,
                    typewriter=flag())
    elif kind == "shape":
        spec.update(shape=choice(DRAWINGS, "rect"), color=color("#ffdd00"),
                    fill=flag(), thickness=number(1, 50, 6))
    else:
        spec.update(source=source_ref(kinds, ("video",)), **{"in": ticks(0)},
                    volume=number(0, 2, 1.0), muted=flag(),
                    chroma=record({"color": color("#00ff00"), "similarity": number(1, 100, 30),
                                   "blend": number(0, 100, 10)}, None))
    return spec


OVERLAY_TYPES = ("mosaic", "image", "text", "shape", "video", "fade")


def check_overlay(item, kinds):
    if not isinstance(item, dict):
        raise ValueError(BAD_EDIT)
    kind = item.get("type")
    if kind not in OVERLAY_TYPES:
        raise ValueError("알 수 없는 효과입니다.")
    overlay = fields(item, overlay_spec(kinds, kind))
    if overlay["start"] >= overlay["end"]:
        raise ValueError("효과의 끝이 시작보다 앞에 있습니다.")
    if "keys" in overlay:
        overlay["keys"].sort(key=lambda key: key["t"])
    return overlay


def sound_spec(kinds):
    return {"source": source_ref(kinds, ("audio", "video")), "in": ticks(0), "start": ticks(),
            "length": ticks(), "volume": number(0, 2, REQUIRED, "효과음 크기는 0~200%여야 합니다."),
            "fadeIn": ticks(0), "fadeOut": ticks(0), "duck": flag(), "denoise": number(0, 100, 0)}


def check_sound(item, kinds):
    sound = fields(item, sound_spec(kinds))
    if sound["length"] == 0:
        raise ValueError("효과음 길이가 0입니다.")
    return sound


MARKER = {"t": ticks(), "name": text(100), "color": color("#ffcc00")}
CANVAS = {"width": integer(16, 8192, message="화면 크기가 잘못됐습니다."),
          "height": integer(16, 8192, message="화면 크기가 잘못됐습니다."),
          "fps": number(1, 240, REQUIRED, "프레임 레이트가 잘못됐습니다."),
          "background": color("#000000")}
SUBTITLE = {"start": ticks(), "end": ticks(), "text": text(500)}
TRACKS = {"videoMuted": flag(), "effectsHidden": flag(), "captionsHidden": flag(),
          "soundsMuted": flag(), "effectsLocked": flag(), "soundsLocked": flag()}


def check_edit(data, kinds):
    """Validate an edit as the page keeps it, for saving or after opening a file.

    `kinds` maps every source id the edit may use to its kind. Nothing is
    clipped or dropped, and text stays text. Returns a complete copy: every
    field is present, with its default when the edit left it out.
    """
    if not isinstance(data, dict):
        raise ValueError(BAD_EDIT)

    def items(key, check, limit=MAX_ITEMS):
        value = data.get(key, [])
        if not isinstance(value, list) or len(value) > limit:
            raise ValueError(BAD_EDIT)
        return [check(item) for item in value]

    canvas = data.get("canvas")
    subtitles = data.get("subtitles") or {}
    if not isinstance(subtitles, dict):
        raise ValueError(BAD_EDIT)
    edit = {
        "canvas": None if canvas is None else fields(canvas, CANVAS),
        "clips": items("clips", lambda item: check_clip(item, kinds)),
        "overlays": items("overlays", lambda item: check_overlay(item, kinds)),
        "sounds": items("sounds", lambda item: check_sound(item, kinds)),
        "markers": items("markers", lambda item: fields(item, MARKER), 1000),
        **fields(data, {"thumbnail": ticks(None)}),
        "subtitles": {
            "style": fields(subtitles.get("style") or {}, SUBTITLE_STYLE),
            "items": [fields(item, SUBTITLE) for item in _list(subtitles.get("items", []))],
        },
        "tracks": fields(data.get("tracks") or {}, TRACKS),
        "bin": items("bin", source_ref(kinds, ("video", "audio", "image"))),
    }
    for item in edit["subtitles"]["items"]:
        if item["start"] >= item["end"]:
            raise ValueError("자막의 끝이 시작보다 앞에 있습니다.")
    return edit


def _list(value):
    if not isinstance(value, list) or len(value) > MAX_ITEMS:
        raise ValueError(BAD_EDIT)
    return value


# ---------- what an export renders ----------

def span(clip):
    """A clip's length on the timeline: its source range played at its speed.

    Rounded half up like the page's Math.round, from the same double division.
    """
    return math.floor((clip["out"] - clip["in"]) / clip.get("speed", 1.0) + 0.5)


def check_project(data, sources, caption_images=None):
    """Validate an edit for export and resolve its source ids.

    `sources` maps ids to inspected media (see media.inspect_media) plus "path".
    Video clips may end at the container length but stop with the video;
    pieces shorter than one frame are dropped. Overlays, captions, and sounds
    are cut to the length of the edit. Text must arrive drawn as a picture.
    """
    kinds = {key: info["kind"] for key, info in sources.items()}
    edit = check_edit(data, kinds)
    tracks = edit["tracks"]
    if tracks["videoMuted"]:
        for clip in edit["clips"]:
            clip["muted"] = True
    if tracks["effectsHidden"]:
        edit["overlays"] = []
    if tracks["soundsMuted"]:
        edit["sounds"] = []
    if tracks["captionsHidden"]:
        edit["subtitles"]["items"] = []
    if any(item["text"].strip() for item in edit["subtitles"]["items"]):
        raise ValueError("자막이 들어 있는 프로젝트는 웹 편집기에서 내보내세요.")
    clips = []
    for clip in edit["clips"]:
        if clip["kind"] == "video":
            source = sources[clip["source"]]
            if clip["out"] > source["limit"]:
                raise ValueError("클립 범위가 원본 영상을 벗어납니다.")
            clip["out"] = min(clip["out"], source["duration"])
            if clip["out"] - clip["in"] < source["frame"]:
                continue
        if "source" in clip:
            clip["source"] = sources[clip["source"]]
        if clip["grade"]["lut"]:
            clip["grade"]["lut"] = sources[clip["grade"]["lut"]]
        clips.append(clip)
    if not clips:
        raise ValueError("내보낼 영상이 없습니다.")
    total = sum(span(clip) for clip in clips)

    overlays = []
    for item in edit["overlays"]:
        if item["type"] in ("text", "shape"):
            raise ValueError("글자와 도형은 그림으로 바꿔 보내야 합니다.")
        if item["type"] != "fade" and (item["w"] == 0 or item["h"] == 0):
            raise ValueError("효과의 크기가 0입니다.")
        if item["type"] != "fade":
            item["end"] = min(item["end"], total)
        if "source" in item:
            item["source"] = sources[item["source"]]
            if item["type"] == "video":
                item["end"] = min(item["end"],
                                  item["start"] + item["source"]["duration"] - item["in"])
        if item["start"] < min(item["end"], total):
            overlays.append(item)

    sounds = []
    for sound in edit["sounds"]:
        source = sources[sound["source"]]
        if source["kind"] == "video" and not source["audio"]:
            raise ValueError("소리가 없는 영상입니다.")
        if sound["start"] < total:
            sound["length"] = min(sound["length"], source["duration"] - sound["in"],
                                  total - sound["start"])
        else:
            sound["length"] = 0
        if sound["length"] > 0:
            sounds.append({**sound, "source": source})

    captions = []
    if caption_images is not None and not tracks["captionsHidden"]:
        spec = {"source": source_ref(kinds, ("image",)), "start": ticks(), "end": ticks()}
        if not isinstance(caption_images, list) or len(caption_images) > 2 * MAX_ITEMS:
            raise ValueError("자막 그림 형식이 잘못됐습니다.")
        last_end = 0
        for item in caption_images:
            cue = fields(item, spec)
            if not last_end <= cue["start"] < cue["end"]:
                raise ValueError("자막 그림의 시간 순서가 잘못됐습니다.")
            last_end = cue["end"]
            if cue["start"] < total:
                captions.append({**cue, "source": sources[cue["source"]], "end": min(cue["end"], total)})
    markers = sorted((marker for marker in edit["markers"] if marker["t"] < total),
                     key=lambda marker: marker["t"])
    return {"canvas": edit["canvas"], "clips": clips, "overlays": overlays, "sounds": sounds,
            "markers": markers, "subtitles": {"style": edit["subtitles"]["style"], "items": []},
            "caption_images": captions,
            "total": total}

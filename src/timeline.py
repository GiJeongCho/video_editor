"""Timeline edits: validation of what the editor page sends, and MP4 rendering.

An edit is three lists, with times in integer microseconds on the output
timeline and boxes as fractions (0-1) of the output frame:

    clips     [{"source", "in", "out"}]                 video pieces played in order
    overlays  [{"type": "mosaic", "start", "end", "x", "y", "w", "h",
                "style": "pixel" | "blur", "strength": 1-100, "shape": "rect" | "ellipse"},
               {"type": "image", "source", "start", "end", "x", "y", "w", "h"}]
    sounds    [{"source", "start", "length", "volume": 0-2}]

The output keeps the first clip's picture size; other clips are scaled to fit
inside it, like the preview does.
"""

import math
import os
import re
import subprocess
from uuid import uuid4

from media import ffmpeg_tool, seconds


STYLES = ("pixel", "blur")
SHAPES = ("rect", "ellipse")
COLOR = re.compile(r"#[0-9a-fA-F]{6}")
TEXT_LIMIT = 500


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


def _list(data, key):
    value = data.get(key, [])
    if not isinstance(value, list) or not all(isinstance(item, dict) for item in value):
        raise ValueError("잘못된 편집 데이터입니다.")
    return value


def _ticks(item, key):
    value = item.get(key)
    if type(value) is not int or value < 0:
        raise ValueError("시간 값이 잘못됐습니다.")
    return value


def _fraction(item, key):
    value = item.get(key)
    if type(value) not in (int, float) or not math.isfinite(value) or not 0 <= value <= 1:
        raise ValueError("위치나 크기 값이 화면을 벗어납니다.")
    return float(value)


def _source(item, sources, kind):
    source = sources.get(item.get("source")) if isinstance(item.get("source"), str) else None
    if source is None:
        raise ValueError("파일을 다시 열어 주세요.")
    if source["kind"] != kind:
        raise ValueError(f"{source['path'].name}은(는) 여기에 쓸 수 없는 파일입니다.")
    return source


def _span(item):
    start, end = _ticks(item, "start"), _ticks(item, "end")
    if start >= end:
        raise ValueError("효과의 끝이 시작보다 앞에 있습니다.")
    return start, end


def check_edit(data, kinds):
    """Validate an edit as the page keeps it, for saving or after opening a file.

    `kinds` maps every source id the edit may use to its kind. Unlike
    check_project, nothing is clipped or dropped, and text captions are kept as
    text. Returns a copy holding only the known fields.
    """
    if not isinstance(data, dict):
        raise ValueError("잘못된 편집 데이터입니다.")

    def source(item, kind):
        if kinds.get(item.get("source")) != kind:
            raise ValueError("편집에 쓰인 파일을 찾을 수 없습니다. 파일을 다시 열어 주세요.")
        return item["source"]

    clips = []
    for item in _list(data, "clips"):
        start, end = _ticks(item, "in"), _ticks(item, "out")
        if start >= end:
            raise ValueError("클립 범위가 잘못됐습니다.")
        clips.append({"source": source(item, "video"), "in": start, "out": end})
    overlays = []
    for item in _list(data, "overlays"):
        start, end = _span(item)
        overlay = {"type": item.get("type"), "start": start, "end": end,
                   **{key: _fraction(item, key) for key in ("x", "y", "w", "h")}}
        if overlay["type"] == "mosaic":
            strength, shape = item.get("strength"), item.get("shape", "rect")
            if (item.get("style") not in STYLES or shape not in SHAPES
                    or type(strength) is not int or not 1 <= strength <= 100):
                raise ValueError("모자이크 설정이 잘못됐습니다.")
            overlay.update(style=item["style"], strength=strength, shape=shape)
        elif overlay["type"] == "image":
            overlay["source"] = source(item, "image")
        elif overlay["type"] == "text":
            text, color = item.get("text"), item.get("color")
            if not isinstance(text, str) or len(text) > TEXT_LIMIT:
                raise ValueError(f"텍스트는 {TEXT_LIMIT}자까지 쓸 수 있습니다.")
            if not isinstance(color, str) or not COLOR.fullmatch(color):
                raise ValueError("텍스트 색이 잘못됐습니다.")
            overlay.update(text=text, color=color.lower())
        else:
            raise ValueError("알 수 없는 효과입니다.")
        overlays.append(overlay)
    sounds = []
    for item in _list(data, "sounds"):
        start, length, volume = _ticks(item, "start"), _ticks(item, "length"), item.get("volume")
        if length == 0 or type(volume) not in (int, float) or not 0 <= volume <= 2:
            raise ValueError("효과음 설정이 잘못됐습니다.")
        sounds.append({"source": source(item, "audio"), "start": start, "length": length,
                       "volume": float(volume)})
    return {"clips": clips, "overlays": overlays, "sounds": sounds}


def check_project(data, sources):
    """Validate an edit from the editor page and resolve its source ids.

    `sources` maps ids to inspected media (see media.inspect_media) plus "path".
    Clips may end at the container length but stop with the video; pieces
    shorter than one frame are dropped, and overlays and sounds are cut to the
    length of the edit.
    """
    if not isinstance(data, dict):
        raise ValueError("잘못된 편집 데이터입니다.")
    clips = []
    for item in _list(data, "clips"):
        source = _source(item, sources, "video")
        start, end = _ticks(item, "in"), _ticks(item, "out")
        if not start < end <= source["limit"]:
            raise ValueError("클립 범위가 원본 영상을 벗어납니다.")
        end = min(end, source["duration"])
        if end - start >= source["frame"]:
            clips.append({"source": source, "in": start, "out": end})
    if not clips:
        raise ValueError("내보낼 영상이 없습니다.")
    total = sum(clip["out"] - clip["in"] for clip in clips)

    overlays = []
    for item in _list(data, "overlays"):
        start, end = _span(item)
        end = min(end, total)
        box = {key: _fraction(item, key) for key in ("x", "y", "w", "h")}
        if box["w"] == 0 or box["h"] == 0:
            raise ValueError("효과의 크기가 0입니다.")
        overlay = {"type": item.get("type"), "start": start, "end": end, **box}
        if overlay["type"] == "mosaic":
            if item.get("style") not in STYLES:
                raise ValueError("모자이크 방식이 잘못됐습니다.")
            if item.get("shape", "rect") not in SHAPES:
                raise ValueError("모자이크 모양이 잘못됐습니다.")
            strength = item.get("strength")
            if type(strength) is not int or not 1 <= strength <= 100:
                raise ValueError("모자이크 강도는 1~100이어야 합니다.")
            overlay.update(style=item["style"], strength=strength, shape=item.get("shape", "rect"))
        elif overlay["type"] == "image":
            overlay["source"] = _source(item, sources, "image")
        else:
            raise ValueError("알 수 없는 효과입니다.")
        if start < end:
            overlays.append(overlay)

    sounds = []
    for item in _list(data, "sounds"):
        source = _source(item, sources, "audio")
        start, length = _ticks(item, "start"), _ticks(item, "length")
        volume = item.get("volume")
        if type(volume) not in (int, float) or not 0 <= volume <= 2:
            raise ValueError("효과음 크기는 0~200%여야 합니다.")
        length = min(length, source["duration"], total - start) if start < total else 0
        if length > 0:
            sounds.append({"source": source, "start": start, "length": length,
                           "volume": float(volume)})
    return {"clips": clips, "overlays": overlays, "sounds": sounds}


def output_size(project):
    """The first clip's shown size, made even because H.264 needs even sides."""
    first = project["clips"][0]["source"]
    return max(2, first["width"] // 2 * 2), max(2, first["height"] // 2 * 2)


def pixel_box(item, width, height):
    """Convert a fractional box to even pixel coordinates inside the frame."""
    x = min(round(item["x"] * width / 2) * 2, width - 2)
    y = min(round(item["y"] * height / 2) * 2, height - 2)
    w = min(max(2, round(item["w"] * width / 2) * 2), width - x)
    h = min(max(2, round(item["h"] * height / 2) * 2), height - y)
    return x, y, w, h


def mosaic_unit(height, strength):
    """Pixel block size (and twice the blur sigma) for a mosaic strength."""
    return height * strength / 2000


def build_graph(project):
    """Return FFmpeg input arguments, the filter graph, and its output labels.

    Each clip is its own input with an accurate seek (-ss/-t), so clips can be
    reordered or repeated without FFmpeg buffering the frames in between.
    """
    clips, overlays, sounds = project["clips"], project["overlays"], project["sounds"]
    width, height = output_size(project)
    has_audio = bool(sounds) or any(clip["source"]["audio"] for clip in clips)
    inputs, filters, segments = [], [], []

    for k, clip in enumerate(clips):
        source, length = clip["source"], seconds(clip["out"] - clip["in"])
        inputs.append(["-ss", seconds(clip["in"]), "-t", length, "-i", str(source["path"])])
        chain = f"[{k}:{source['video_index']}]setpts=PTS-STARTPTS"
        if (source["width"], source["height"]) != (width, height):
            chain += (f",scale={width}:{height}:force_original_aspect_ratio=decrease,"
                      f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1")
        filters.append(f"{chain}[v{k}]")
        segments.append(f"[v{k}]")
        if has_audio:
            if source["audio"]:
                filters.append(f"[{k}:{source['audio_index']}]aresample=async=1:first_pts=0,"
                               f"apad=whole_dur={length},atrim=duration={length}[a{k}]")
            else:
                filters.append(f"anullsrc=channel_layout=stereo:sample_rate=48000,"
                               f"atrim=duration={length}[a{k}]")
            segments.append(f"[a{k}]")
    filters.append(f"{''.join(segments)}concat=n={len(clips)}:v=1:a={int(has_audio)}[base]"
                   + ("[abase]" if has_audio else ""))

    video_label, next_input = "base", len(clips)
    for i, item in enumerate(overlays):
        x, y, w, h = pixel_box(item, width, height)
        when = f"enable='between(t,{seconds(item['start'])},{seconds(item['end'])})'"
        if item["type"] == "mosaic":
            unit = mosaic_unit(height, item["strength"])
            if item["style"] == "pixel":
                # Pixelate in RGB: YUV 4:2:0 would size colour blocks twice the
                # brightness blocks and leave light and dark seams.
                block = max(2, math.floor(unit + 0.5))  # Half up, like the preview's Math.round.
                effect = (f"format=rgb24,scale={max(1, w // block)}:{max(1, h // block)}:flags=area,"
                          f"scale={w}:{h}:flags=neighbor")
            else:
                effect = f"gblur=sigma={max(1.0, unit / 2):.2f}"
            if item.get("shape") == "ellipse":
                # Clear the corners outside the inscribed ellipse; geq runs only
                # while the mosaic is on screen.
                effect += (",format=gbrap,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)'"
                           f":a='255*lte(pow(2*X/W-1,2)+pow(2*Y/H-1,2),1)':{when}")
            filters.append(f"[{video_label}]split=2[m{i}base][m{i}src]")
            filters.append(f"[m{i}src]crop={w}:{h}:{x}:{y},{effect}[m{i}fx]")
            filters.append(f"[m{i}base][m{i}fx]overlay={x}:{y}:{when}[o{i}]")
        else:
            source = item["source"]
            inputs.append(["-i", str(source["path"])])
            filters.append(f"[{next_input}:{source['video_index']}]scale={w}:{h},format=rgba[img{i}]")
            filters.append(f"[{video_label}][img{i}]overlay={x}:{y}:{when}[o{i}]")
            next_input += 1
        video_label = f"o{i}"

    audio_label = "abase" if has_audio else None
    if sounds:
        mix = ["[abase]"]
        for j, sound in enumerate(sounds):
            source = sound["source"]
            inputs.append(["-i", str(source["path"])])
            delay = round(sound["start"] / 1000)
            filters.append(f"[{next_input}:{source['audio_index']}]"
                           f"atrim=duration={seconds(sound['length'])},asetpts=PTS-STARTPTS,"
                           f"volume={sound['volume']:.3f},adelay=delays={delay}:all=1[s{j}]")
            mix.append(f"[s{j}]")
            next_input += 1
        filters.append(f"{''.join(mix)}amix=inputs={len(mix)}:duration=first:"
                       f"dropout_transition=0:normalize=0[aout]")
        audio_label = "aout"
    return inputs, ";\n".join(filters), video_label, audio_label


def render_project(project, output):
    """Render a checked project to `output`, which must be a new MP4 file."""
    if output.suffix.lower() != ".mp4":
        raise ValueError("Output must end in .mp4.")
    if output.exists():
        raise FileExistsError(f"Output already exists: {output}")
    inputs, graph, video_label, audio_label = build_graph(project)
    folder = output.parent / f".video-editor-{uuid4().hex}"
    folder.mkdir()
    graph_file = folder / "filters.txt"
    temp_output = folder / "render.mp4"
    try:
        graph_file.write_text(graph, encoding="utf-8")
        command = [ffmpeg_tool("ffmpeg"), "-hide_banner", "-loglevel", "warning", "-stats",
                   "-nostdin"]
        for arguments in inputs:
            command.extend(arguments)
        command += ["-/filter_complex", str(graph_file), "-map", f"[{video_label}]",
                    "-c:v", "libx264", "-preset", "fast", "-crf", "18", "-fps_mode", "vfr",
                    "-map_metadata", "-1", "-map_chapters", "-1"]
        if audio_label:
            command += ["-map", f"[{audio_label}]", "-c:a", "aac", "-b:a", "192k"]
        subprocess.run([*command, "-movflags", "+faststart", str(temp_output)], check=True)
        if os.name == "nt":
            temp_output.rename(output)  # Windows refuses to overwrite an existing target.
        else:
            os.link(temp_output, output)
    finally:
        temp_output.unlink(missing_ok=True)
        graph_file.unlink(missing_ok=True)
        folder.rmdir()

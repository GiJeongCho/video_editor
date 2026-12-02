"""FFmpeg discovery and media inspection shared by the CLI and the web editor.

All times are integer ticks of one microsecond, so cut points never drift
through floating-point rounding.
"""

import json
import math
import os
from pathlib import Path
import shutil
import subprocess


TIMEBASE = 1_000_000
IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp", ".bmp"}
LUT_SUFFIXES = {".cube"}


def seconds(ticks):
    whole, fraction = divmod(ticks, TIMEBASE)
    return f"{whole}.{fraction:06d}"


def ffmpeg_tool(name):
    directory = os.environ.get("VIDEO_EDITOR_FFMPEG_DIR")
    if directory:
        path = Path(directory) / (name + (".exe" if os.name == "nt" else ""))
        if path.is_file():
            return str(path.resolve())
        raise ValueError(f"Cannot find {path}. Check VIDEO_EDITOR_FFMPEG_DIR.")
    path = shutil.which(name)
    if not path:
        raise ValueError(f"{name} not found. Add FFmpeg to PATH or set VIDEO_EDITOR_FFMPEG_DIR.")
    return path


def duration_ticks(value):
    """Convert an ffprobe duration to ticks, or None when it is missing or invalid."""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return round(number * TIMEBASE) if math.isfinite(number) and number > 0 else None


def frame_ticks(video):
    """Return one frame's length in ticks, rounded up; 1 when the rate is unknown."""
    for key in ("avg_frame_rate", "r_frame_rate"):
        numerator, _, denominator = video.get(key, "").partition("/")
        if (numerator.isdecimal() and denominator.isdecimal()
                and int(numerator) and int(denominator)):
            return -(-int(denominator) * TIMEBASE // int(numerator))
    return 1


def display_size(video):
    """Return the picture size as shown, after the rotation that FFmpeg applies."""
    rotation = next((item["rotation"] for item in video.get("side_data_list", [])
                     if "rotation" in item), video.get("tags", {}).get("rotate", 0))
    try:
        quarter_turn = int(float(rotation)) % 180 == 90
    except (TypeError, ValueError):
        quarter_turn = False
    width, height = video["width"], video["height"]
    return (height, width) if quarter_turn else (width, height)


def ffprobe(path):
    result = subprocess.run(
        [ffmpeg_tool("ffprobe"), "-v", "error", "-show_streams", "-show_format",
         "-of", "json", str(path)],
        capture_output=True, text=True, encoding="utf-8", errors="replace", check=True,
    )
    return json.loads(result.stdout)


def inspect_media(path):
    """Describe a file the editor can use: a video clip, a sound, or a picture.

    Video: duration (video stream), limit (container length, longer when the
    audio outlasts the picture), width and height as shown, frame length,
    stream indexes, and whether it has sound. Audio: duration and stream index.
    Image: width, height, and stream index.
    """
    if Path(path).suffix.lower() in LUT_SUFFIXES:
        from color import parse_cube
        try:
            size, _ = parse_cube(Path(path).read_text(encoding="utf-8", errors="replace"))
        except (OSError, ValueError):
            raise ValueError(f"LUT 파일을 읽을 수 없습니다: {Path(path).name}") from None
        return {"kind": "lut", "size": size}
    data = ffprobe(path)
    streams = data.get("streams", [])
    pictures = [stream for stream in streams if stream.get("codec_type") == "video"]
    if Path(path).suffix.lower() in IMAGE_SUFFIXES:
        if not pictures:
            raise ValueError(f"그림 파일을 읽을 수 없습니다: {Path(path).name}")
        width, height = display_size(pictures[0])
        return {"kind": "image", "width": width, "height": height,
                "video_index": pictures[0]["index"]}
    video = next((stream for stream in pictures
                  if not stream.get("disposition", {}).get("attached_pic")), None)
    audio = next((stream for stream in streams if stream.get("codec_type") == "audio"), None)
    container = duration_ticks(data.get("format", {}).get("duration"))
    if video is not None:
        duration = duration_ticks(video.get("duration")) or container
        if not duration:
            raise ValueError("Cannot determine the video duration.")
        width, height = display_size(video)
        return {
            "kind": "video", "duration": duration, "limit": max(duration, container or 0),
            "width": width, "height": height, "frame": frame_ticks(video),
            "rate": video.get("avg_frame_rate", "?"), "video_index": video["index"],
            "audio": audio is not None, "audio_index": audio["index"] if audio else None,
            "channels": audio.get("channels", 2) if audio else 0,
        }
    if audio is not None:
        duration = duration_ticks(audio.get("duration")) or container
        if not duration:
            raise ValueError("Cannot determine the audio duration.")
        return {"kind": "audio", "duration": duration, "audio_index": audio["index"],
                "channels": audio.get("channels", 2)}
    raise ValueError(f"영상, 소리, 그림 파일이 아닙니다: {Path(path).name}")

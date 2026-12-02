"""Files made from a source: reversed and stabilised copies.

They are kept in the editor's cache folder under a name that changes with the
source, so a project only records "this source, reversed" and the copy can be
made again on another PC. Both run as background jobs with progress.
"""

import math
import shutil
import subprocess
from uuid import uuid4

from analysis import cache_key
from jobs import run_ffmpeg
from media import TIMEBASE, ffmpeg_tool, seconds


OPERATIONS = {"reverse": "역재생", "stabilize": "흔들림 보정"}
CHUNK = 5 * TIMEBASE  # Reverse in pieces; FFmpeg's reverse keeps every frame in memory.
QUALITY = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "14", "-pix_fmt", "yuv420p"]


def derived_path(folder, source_path, operation):
    key = cache_key(source_path, operation)[:12]
    return folder / f"{source_path.stem}-{operation}-{key}.mp4"


class Part:
    """Reports a share of a job's progress for one step of several."""

    def __init__(self, job, start, share):
        self.job, self.start, self.share = job, start, share
        self.cancelled = job.cancelled if job else None
        self.process = None

    def report(self, fraction):
        if self.job:
            self.job.report(self.start + self.share * fraction)

    def check(self):
        if self.job:
            self.job.check()

    def __setattr__(self, name, value):
        object.__setattr__(self, name, value)
        if name == "process" and getattr(self, "job", None) is not None:
            self.job.process = value


def part(job, start, share):
    return Part(job, start, share) if job is not None else None


def reverse(source, output, job=None):
    """Write `source` played backwards (picture and sound) to `output`."""
    folder = output.parent / f".reverse-{uuid4().hex}"
    folder.mkdir()
    try:
        duration = source["duration"]
        count = max(1, math.ceil(duration / CHUNK))
        pieces = []
        for number in range(count):
            start = max(0, duration - (number + 1) * CHUNK)  # From the end backwards.
            length = duration - number * CHUNK - start
            piece = folder / f"{number:05d}.mp4"
            command = [ffmpeg_tool("ffmpeg"), "-hide_banner", "-loglevel", "error", "-nostdin",
                       "-ss", seconds(start), "-t", seconds(length), "-i", str(source["path"]),
                       "-map", f"0:{source['video_index']}", "-vf", "reverse", *QUALITY]
            if source.get("audio"):
                command += ["-map", f"0:{source['audio_index']}", "-af", "areverse", "-c:a", "aac",
                            "-b:a", "192k"]
            run_ffmpeg([*command, str(piece)], length, part(job, number / count, 1 / count))
            pieces.append(piece)
        listing = folder / "pieces.txt"
        listing.write_text("".join(f"file '{piece.name}'\n" for piece in pieces), encoding="utf-8")
        temp = folder / "joined.mp4"
        subprocess.run([ffmpeg_tool("ffmpeg"), "-hide_banner", "-loglevel", "error", "-nostdin",
                        "-f", "concat", "-safe", "0", "-i", listing.name, "-c", "copy",
                        "-movflags", "+faststart", temp.name], check=True, cwd=folder,
                       capture_output=True)
        temp.replace(output)
    finally:
        shutil.rmtree(folder, ignore_errors=True)


def stabilize(source, output, job=None):
    """Write a steadied copy of `source` (FFmpeg vid.stab, two passes) to `output`."""
    folder = output.parent / f".stabilize-{uuid4().hex}"
    folder.mkdir()
    try:
        path, duration = str(source["path"]), source["duration"]
        tool = ffmpeg_tool("ffmpeg")
        run_ffmpeg([tool, "-hide_banner", "-loglevel", "error", "-nostdin", "-i", path,
                    "-map", f"0:{source['video_index']}",
                    "-vf", "vidstabdetect=shakiness=6:accuracy=15:result=motion.trf",
                    "-f", "null", "-"], duration, part(job, 0, 0.45), cwd=folder)
        temp = folder / "steady.mp4"
        command = [tool, "-hide_banner", "-loglevel", "error", "-nostdin", "-i", path,
                   "-map", f"0:{source['video_index']}",
                   "-vf", "vidstabtransform=input=motion.trf:smoothing=20:zoom=4,unsharp=5:5:0.6:3:3:0.3",
                   *QUALITY]
        if source.get("audio"):
            command += ["-map", f"0:{source['audio_index']}", "-c:a", "copy"]
        run_ffmpeg([*command, "-movflags", "+faststart", temp.name], duration,
                   part(job, 0.45, 0.55), cwd=folder)
        temp.replace(output)
    finally:
        shutil.rmtree(folder, ignore_errors=True)


def make(operation, source, output, job=None):
    {"reverse": reverse, "stabilize": stabilize}[operation](source, output, job)

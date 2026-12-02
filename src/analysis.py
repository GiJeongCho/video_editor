"""Pictures and numbers drawn from media for the timeline: thumbnails,
waveform peaks, and single frames (freeze frames, snapshots).
"""

from array import array
from collections import OrderedDict
import hashlib
import re
import subprocess
import tempfile
import threading
from pathlib import Path

from jobs import run_ffmpeg
from media import TIMEBASE, ffmpeg_tool, seconds


PEAK_RATE = 100          # Waveform buckets per second.
SAMPLE_RATE = 8000       # Decoding rate for peaks; 80 samples per bucket.
THUMB_HEIGHT = 54
thumb_slots = threading.Semaphore(3)  # FFmpeg processes making thumbnails at once.


def thumbnail(path, at_ticks, video_index=0, height=THUMB_HEIGHT):
    """A small JPEG of the frame at a time, scaled to `height` pixels."""
    with thumb_slots:
        result = subprocess.run(
            [ffmpeg_tool("ffmpeg"), "-v", "error", "-ss", seconds(at_ticks), "-i", str(path),
             "-map", f"0:{video_index}", "-frames:v", "1", "-vf", f"scale=-2:{height}",
             "-q:v", "5", "-f", "image2pipe", "-c:v", "mjpeg", "-"],
            capture_output=True, check=True)
    return result.stdout


def frame_png(path, at_ticks, output, video_index=0):
    """Save the frame at a time as a full-size PNG (for freeze frames)."""
    subprocess.run(
        [ffmpeg_tool("ffmpeg"), "-v", "error", "-ss", seconds(at_ticks), "-i", str(path),
         "-map", f"0:{video_index}", "-frames:v", "1", "-y", str(output)],
        check=True, capture_output=True)


def peaks(path, audio_index):
    """Loudest sample per 1/100 s as bytes (0-255), from the mono mix."""
    process = subprocess.Popen(
        [ffmpeg_tool("ffmpeg"), "-v", "error", "-i", str(path), "-map", f"0:{audio_index}",
         "-ac", "1", "-ar", str(SAMPLE_RATE), "-f", "s16le", "-"],
        stdout=subprocess.PIPE, stdin=subprocess.DEVNULL)
    step = SAMPLE_RATE // PEAK_RATE
    result = bytearray()
    leftover = b""
    while True:
        chunk = process.stdout.read(step * 2 * 4096)
        if not chunk:
            break
        chunk = leftover + chunk
        usable = len(chunk) // (step * 2) * (step * 2)
        samples = array("h")
        samples.frombytes(chunk[:usable])
        leftover = chunk[usable:]
        for start in range(0, len(samples), step):
            part = samples[start:start + step]
            loudest = max(max(part), -min(part))
            result.append(min(255, loudest * 255 // 32767))
    if leftover:
        samples = array("h")
        samples.frombytes(leftover[:len(leftover) // 2 * 2])
        if samples:
            result.append(min(255, max(max(samples), -min(samples)) * 255 // 32767))
    process.wait()
    if process.returncode != 0:
        raise subprocess.CalledProcessError(process.returncode, "ffmpeg")
    return bytes(result)


def silences(project, threshold, minimum, workspace, job):
    """Detect quiet ranges in the audio mix, expressed in edit time."""
    from derive import part
    from render import render_audio

    ranges, start = [], None
    total = project["total"]

    def collect(line):
        nonlocal start
        match = re.search(r"silence_(start|end):\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)", line)
        if match:
            kind, value = match.groups()
            time = max(0, min(total, round(float(value) * TIMEBASE)))
            if kind == "start":
                start = time
            elif start is not None:
                if time > start:
                    ranges.append({"start": start, "end": time})
                start = None

    with tempfile.TemporaryDirectory(prefix="silence-", dir=workspace) as directory:
        audio = Path(directory) / "timeline.wav"
        render_audio(project, audio, part(job, 0, 0.8))
        run_ffmpeg([ffmpeg_tool("ffmpeg"), "-hide_banner", "-nostdin", "-i", str(audio),
                    "-af", f"silencedetect=noise={threshold}dB:d={minimum}", "-f", "null", "-"],
                   total, part(job, 0.8, 0.2), on_log=collect)
    if start is not None and start < total:
        ranges.append({"start": start, "end": total})
    if len(ranges) > 5000:
        raise ValueError("무음 구간이 너무 많습니다. 최소 무음 길이를 늘리세요.")
    return {"ranges": ranges}


def cache_key(path, *extra):
    """A key that changes when the file changes."""
    stat = path.stat()
    text = "|".join(map(str, (path, stat.st_size, stat.st_mtime_ns, *extra)))
    return hashlib.sha1(text.encode()).hexdigest()


class Cache:
    """A small thread-safe memory cache that forgets the oldest entries."""

    def __init__(self, limit):
        self.items, self.limit, self.lock = OrderedDict(), limit, threading.Lock()

    def get(self, key):
        with self.lock:
            if key in self.items:
                self.items.move_to_end(key)
                return self.items[key]
        return None

    def put(self, key, value):
        with self.lock:
            self.items[key] = value
            self.items.move_to_end(key)
            while len(self.items) > self.limit:
                self.items.popitem(last=False)
        return value

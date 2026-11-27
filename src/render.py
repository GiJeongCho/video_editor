"""Render a checked timeline (timeline.check_project) to a file with FFmpeg.

Each clip is its own input with an accurate seek (-ss/-t), so clips can be
reordered or repeated without FFmpeg buffering the frames in between. Every
clip is brought to the canvas size and frame rate, then the clips are joined
and the overlays, captions, and sounds are laid over the result in order.
"""

from fractions import Fraction
import math
import os
from uuid import uuid4

from jobs import run_ffmpeg
from media import TIMEBASE, ffmpeg_tool, seconds
from timeline import span


COMMON_RATES = [Fraction(24000, 1001), Fraction(24), Fraction(25), Fraction(30000, 1001),
                Fraction(30), Fraction(48), Fraction(50), Fraction(60000, 1001), Fraction(60),
                Fraction(100), Fraction(120)]
BLUR_BACKGROUND = 0.04  # Sigma of the blurred fill behind a fitted clip, per canvas height.


def even(value):
    return max(2, int(value) // 2 * 2)


def source_rate(source):
    """The frame rate of a video source as a fraction, snapped to a common rate."""
    numerator, _, denominator = str(source.get("rate", "")).partition("/")
    if numerator.isdecimal() and denominator.isdecimal() and int(numerator) and int(denominator):
        rate = Fraction(int(numerator), int(denominator))
    else:
        rate = Fraction(TIMEBASE, source.get("frame") or 33_334)
    for common in COMMON_RATES:
        if abs(rate - common) / common < Fraction(1, 2000):
            return common
    return rate.limit_denominator(1001)


def canvas_of(project):
    """Output (width, height, rate, background): the canvas, or the first clip's picture."""
    canvas = project.get("canvas")
    if canvas:
        rate = Fraction(canvas["fps"]).limit_denominator(1001)
        for common in COMMON_RATES:
            if abs(rate - common) / common < Fraction(1, 2000):
                rate = common
        return even(canvas["width"]), even(canvas["height"]), rate, canvas["background"]
    first = project["clips"][0]
    if first["kind"] == "color":
        return 1920, 1080, Fraction(30), "#000000"
    source = first["source"]
    rate = source_rate(source) if first["kind"] == "video" else Fraction(30)
    return even(source["width"]), even(source["height"]), rate, "#000000"


def output_size(project):
    width, height, _, _ = canvas_of(project)
    return width, height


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


def hex_color(value):
    return "0x" + value[1:]


def tempo(speed):
    """atempo filters for a speed change; one atempo stays within 0.5-2."""
    steps = []
    while speed > 2:
        steps.append(2.0)
        speed /= 2
    while speed < 0.5:
        steps.append(0.5)
        speed /= 0.5
    steps.append(speed)
    return ",".join(f"atempo={step:.6f}" for step in steps if abs(step - 1) > 1e-9)


class Graph:
    """FFmpeg inputs and filter lines built up while walking the timeline."""

    def __init__(self, project):
        self.project = project
        self.width, self.height, self.rate, self.background = canvas_of(project)
        self.inputs, self.filters, self.files = [], [], {}

    def add_input(self, *arguments):
        self.inputs.append([*map(str, arguments)])
        return len(self.inputs) - 1

    def add(self, line):
        self.filters.append(line)

    @property
    def fps(self):
        return f"{self.rate.numerator}/{self.rate.denominator}"

    def fit(self, label, source_size, mode, name):
        """Bring a picture to the canvas: fit inside (with bars), fill, or fit over a blur."""
        width, height = self.width, self.height
        if source_size == (width, height):
            return label
        if mode == "fill":
            self.add(f"[{label}]scale={width}:{height}:force_original_aspect_ratio=increase,"
                     f"crop={width}:{height}[{name}]")
        elif mode == "blur":
            sigma = max(1.0, height * BLUR_BACKGROUND)
            self.add(f"[{label}]split=2[{name}b][{name}f]")
            self.add(f"[{name}b]scale={width}:{height}:force_original_aspect_ratio=increase,"
                     f"crop={width}:{height},gblur=sigma={sigma:.2f}[{name}bg]")
            self.add(f"[{name}f]scale={width}:{height}:force_original_aspect_ratio=decrease:"
                     f"force_divisible_by=2[{name}fg]")
            self.add(f"[{name}bg][{name}fg]overlay=(W-w)/2:(H-h)/2[{name}]")
        else:
            self.add(f"[{label}]scale={width}:{height}:force_original_aspect_ratio=decrease:"
                     f"force_divisible_by=2,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:"
                     f"color={hex_color(self.background)}[{name}]")
        return name

    def clip_video(self, k, clip):
        """Filter lines for clip k's picture; returns its label at canvas size and rate."""
        length = span(clip)
        if clip["kind"] == "color":
            self.add(f"color=c={hex_color(clip['color'])}:s={self.width}x{self.height}:"
                     f"r={self.fps}:d={seconds(length)}[c{k}]")
            label = f"c{k}"
        else:
            source = clip["source"]
            if clip["kind"] == "video":
                index = self.add_input("-ss", seconds(clip["in"]), "-t",
                                       seconds(clip["out"] - clip["in"]), "-i", source["path"])
                self.clip_input = index
                speed = clip.get("speed", 1.0)
                timing = ("setpts=PTS-STARTPTS" if speed == 1
                          else f"setpts=(PTS-STARTPTS)/{speed:.6f}")
            else:
                index = self.add_input("-loop", 1, "-framerate", self.fps, "-t", seconds(length),
                                       "-i", source["path"])
                timing = "setpts=PTS-STARTPTS"
            self.add(f"[{index}:{source['video_index']}]{timing}[s{k}]")
            label = self.fit(f"s{k}", (source["width"], source["height"]), clip["fit"], f"f{k}")
        chain = f"fps={self.fps},format=yuv420p,setsar=1"
        if clip["fadeIn"]:
            chain += f",fade=t=in:st=0:d={seconds(min(clip['fadeIn'], length))}"
        if clip["fadeOut"]:
            fade = min(clip["fadeOut"], length)
            chain += f",fade=t=out:st={seconds(length - fade)}:d={seconds(fade)}"
        self.add(f"[{label}]{chain}[v{k}]")
        return f"v{k}"

    def clip_audio(self, k, clip, index):
        """Filter lines for clip k's sound (silence when it has none); returns its label."""
        length = seconds(span(clip))
        source = clip.get("source")
        if (clip["kind"] != "video" or not source["audio"] or clip["muted"]
                or clip["volume"] == 0):
            self.add(f"anullsrc=channel_layout=stereo:sample_rate=48000,"
                     f"atrim=duration={length}[a{k}]")
            return f"a{k}"
        source_length = seconds(clip["out"] - clip["in"])
        chain = (f"[{index}:{source['audio_index']}]aresample=async=1:first_pts=0,"
                 f"apad=whole_dur={source_length},atrim=duration={source_length}")
        if source.get("channels") == 1:
            chain += ",pan=stereo|c0=c0|c1=c0"
        if clip["speed"] != 1:
            chain += f",{tempo(clip['speed'])},apad=whole_dur={length},atrim=duration={length}"
        if clip["volume"] != 1:
            chain += f",volume={clip['volume']:.3f}"
        if clip["audioFadeIn"]:
            chain += f",afade=t=in:st=0:d={seconds(min(clip['audioFadeIn'], span(clip)))}"
        if clip["audioFadeOut"]:
            fade = min(clip["audioFadeOut"], span(clip))
            chain += f",afade=t=out:st={seconds(span(clip) - fade)}:d={seconds(fade)}"
        self.add(f"{chain},aformat=sample_rates=48000:channel_layouts=stereo[a{k}]")
        return f"a{k}"

    def has_audio(self):
        project = self.project
        return (bool(project["sounds"])
                or any(clip["kind"] == "video" and clip["source"]["audio"] and not clip["muted"]
                       for clip in project["clips"]))

    def overlay(self, i, item, label):
        """Lay overlay i over `label`; returns the new label."""
        width, height = self.width, self.height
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
            self.add(f"[{label}]split=2[m{i}base][m{i}src]")
            self.add(f"[m{i}src]crop={w}:{h}:{x}:{y},{effect}[m{i}fx]")
            self.add(f"[m{i}base][m{i}fx]overlay={x}:{y}:{when}[o{i}]")
            return f"o{i}"
        source = item["source"]
        fading = item["fadeIn"] or item["fadeOut"]
        if fading:  # A fade needs a frame for every moment the picture shows.
            index = self.add_input("-loop", 1, "-framerate", self.fps, "-t",
                                   seconds(item["end"] - item["start"]), "-i", source["path"])
            chain = f"[{index}:{source['video_index']}]setpts=PTS-STARTPTS+{seconds(item['start'])}/TB,"
        else:
            index = self.add_input("-i", source["path"])
            chain = f"[{index}:{source['video_index']}]"
        chain += f"scale={w}:{h},format=rgba"
        if item["opacity"] < 1:
            chain += f",colorchannelmixer=aa={item['opacity']:.4f}"
        if item["fadeIn"]:
            chain += f",fade=t=in:st={seconds(item['start'])}:d={seconds(item['fadeIn'])}:alpha=1"
        if item["fadeOut"]:
            fade = min(item["fadeOut"], item["end"] - item["start"])
            chain += f",fade=t=out:st={seconds(item['end'] - fade)}:d={seconds(fade)}:alpha=1"
        self.add(f"{chain}[img{i}]")
        self.add(f"[{label}][img{i}]overlay={x}:{y}:{when}[o{i}]")
        return f"o{i}"

    def sound(self, j, sound):
        source = sound["source"]
        index = self.add_input("-i", source["path"])
        chain = (f"[{index}:{source['audio_index']}]atrim=start={seconds(sound['in'])}:"
                 f"duration={seconds(sound['length'])},asetpts=PTS-STARTPTS,"
                 f"volume={sound['volume']:.3f}")
        if source.get("channels") == 1:
            chain += ",pan=stereo|c0=c0|c1=c0"
        if sound["fadeIn"]:
            chain += f",afade=t=in:st=0:d={seconds(min(sound['fadeIn'], sound['length']))}"
        if sound["fadeOut"]:
            fade = min(sound["fadeOut"], sound["length"])
            chain += f",afade=t=out:st={seconds(sound['length'] - fade)}:d={seconds(fade)}"
        delay = round(sound["start"] / 1000)
        self.add(f"{chain},adelay=delays={delay}:all=1[s{j}]")
        return f"[s{j}]"


def build_graph(project):
    """Return (inputs, filter graph, video label, audio label or None)."""
    graph = Graph(project)
    has_audio = graph.has_audio()
    segments = []
    for k, clip in enumerate(project["clips"]):
        segments.append(f"[{graph.clip_video(k, clip)}]")
        if has_audio:
            index = graph.clip_input if clip["kind"] == "video" else None
            segments.append(f"[{graph.clip_audio(k, clip, index)}]")
    graph.add(f"{''.join(segments)}concat=n={len(project['clips'])}:v=1:a={int(has_audio)}[base]"
              + ("[abase]" if has_audio else ""))

    video_label = "base"
    for i, item in enumerate(project["overlays"]):
        video_label = graph.overlay(i, item, video_label)

    audio_label = "abase" if has_audio else None
    if project["sounds"]:
        mix = ["[abase]"] + [graph.sound(j, sound) for j, sound in enumerate(project["sounds"])]
        graph.add(f"{''.join(mix)}amix=inputs={len(mix)}:duration=first:"
                  f"dropout_transition=0:normalize=0[aout]")
        audio_label = "aout"
    return graph.inputs, ";\n".join(graph.filters), video_label, audio_label


def render_project(project, output, job=None):
    """Render a checked project to `output`, which must be a new MP4 file.

    With a job (see jobs.py), progress is reported to it and it can cancel.
    """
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
        command = [ffmpeg_tool("ffmpeg"), "-hide_banner", "-loglevel", "warning", "-nostdin"]
        for arguments in inputs:
            command.extend(arguments)
        command += ["-/filter_complex", str(graph_file), "-map", f"[{video_label}]",
                    "-c:v", "libx264", "-preset", "fast", "-crf", "18", "-fps_mode", "vfr",
                    "-map_metadata", "-1", "-map_chapters", "-1"]
        if audio_label:
            command += ["-map", f"[{audio_label}]", "-c:a", "aac", "-b:a", "192k"]
        total = project.get("total") or sum(span(clip) for clip in project["clips"])
        run_ffmpeg([*command, "-movflags", "+faststart", str(temp_output)], total, job)
        if os.name == "nt":
            temp_output.rename(output)  # Windows refuses to overwrite an existing target.
        else:
            os.link(temp_output, output)
    finally:
        temp_output.unlink(missing_ok=True)
        graph_file.unlink(missing_ok=True)
        for leftover in folder.iterdir():
            leftover.unlink(missing_ok=True)
        folder.rmdir()

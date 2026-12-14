"""Render a checked timeline (timeline.check_project) to a file with FFmpeg.

Each clip is its own input with an accurate seek (-ss/-t), so clips can be
reordered or repeated without FFmpeg buffering the frames in between. Every
clip is graded, transformed, and brought to the canvas size and frame rate;
then the clips are joined (with xfade where a transition sits on the cut)
and the overlays, captions, and sounds are laid over the result in order.

A transition of length d on the cut at time c shows both clips during
[c - d//2, c - d//2 + d]: the clip before plays on past its end and the clip
after starts early ("handles"). Where the source has no more frames, its
first or last frame holds. The edit keeps its length either way.
"""

from fractions import Fraction
from itertools import repeat
import math
import os
import shutil
from uuid import uuid4

import color
import export_profiles
from jobs import FFmpegError, run_ffmpeg
from media import TIMEBASE, ffmpeg_tool, seconds
from timeline import span


COMMON_RATES = [Fraction(24000, 1001), Fraction(24), Fraction(25), Fraction(30000, 1001),
                Fraction(30), Fraction(48), Fraction(50), Fraction(60000, 1001), Fraction(60),
                Fraction(100), Fraction(120)]
BLUR_BACKGROUND = 0.04  # Sigma of the blurred fill behind a fitted clip, per canvas height.
# Each blend mode, and the colour a transparent pixel takes so the mode leaves
# the picture below unchanged (the picture is laid over it first).
BLEND_MODES = {"screen": ("screen", "black"), "multiply": ("multiply", "white"),
               "overlay": ("overlay", "gray"), "lighten": ("lighten", "black"),
               "darken": ("darken", "white")}


def even(value):
    return max(2, int(value) // 2 * 2)


def number(value):
    return f"{value:.6f}".rstrip("0").rstrip(".") or "0"


def snap_rate(rate):
    for common in COMMON_RATES:
        if abs(rate - common) / common < Fraction(1, 2000):
            return common
    return rate.limit_denominator(1001)


def source_rate(source):
    """The frame rate of a video source as a fraction, snapped to a common rate."""
    numerator, _, denominator = str(source.get("rate", "")).partition("/")
    if numerator.isdecimal() and denominator.isdecimal() and int(numerator) and int(denominator):
        return snap_rate(Fraction(int(numerator), int(denominator)))
    return snap_rate(Fraction(TIMEBASE, source.get("frame") or 33_334))


def canvas_of(project):
    """Output (width, height, rate, background): the canvas, or the first clip's picture."""
    canvas = project.get("canvas")
    if canvas:
        rate = snap_rate(Fraction(canvas["fps"]).limit_denominator(1001))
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


def denoise(amount):
    return f",afftdn=nr={number(3 + amount * 0.27)}:tn=1:gs=5" if amount else ""


def transition_lengths(clips):
    """The length d of the transition on each cut (0 for none), fitted into both clips.

    Keep in step with transitionLengths in web/js/model.js.
    """
    lengths, after = [], 0  # `after`: the part of the previous transition inside this clip.
    for index, clip in enumerate(clips[:-1]):
        transition = clip.get("transition")
        if not transition:
            lengths.append(0)
            after = 0
            continue
        d = max(0, min(transition["duration"], 2 * (span(clip) - after), 2 * span(clips[index + 1])))
        lengths.append(d)
        after = d - d // 2
    lengths.append(0)
    return lengths


def video_slice(clip, pre, post):
    speed = clip["speed"]
    start = max(0, round(clip["in"] - pre * speed))
    end = min(clip["source"]["duration"], round(clip["out"] + post * speed))
    hold_start = max(0, pre - round((clip["in"] - start) / speed))
    hold_end = max(0, post - round((end - clip["out"]) / speed))
    return start, end, hold_start, hold_end


def keyed(item, axis, scale, time="t"):
    """An FFmpeg expression for one coordinate of a moving overlay, in pixels.

    `time` is the expression for the time in seconds (t, or one built from a
    frame count where a filter has no t). Keep in step with boxAt in model.js.
    """
    keys = item["keys"]
    times = [(item["start"] + key["t"]) / TIMEBASE for key in keys]
    values = [key[axis] * scale for key in keys]
    expression = number(values[-1])
    for i in reversed(range(len(keys) - 1)):
        t0, t1 = times[i], times[i + 1]
        if t1 <= t0:
            continue
        fraction = f"({time}-{number(t0)})/{number(t1 - t0)}"
        if item.get("ease"):
            fraction = f"(3*pow({fraction},2)-2*pow({fraction},3))"
        segment = f"{number(values[i])}+{number(values[i + 1] - values[i])}*{fraction}"
        expression = f"if(lt({time},{number(t1)}),{segment},{expression})"
    return f"if(lt({time},{number(times[0])}),{number(values[0])},{expression})"


class Graph:
    """FFmpeg inputs, filter lines, and helper files built up while walking the timeline."""

    def __init__(self, project):
        self.project = project
        self.width, self.height, self.rate, self.background = canvas_of(project)
        self.inputs, self.filters, self.files, self.copies = [], [], {}, {}

    def add_input(self, *arguments):
        self.inputs.append([*map(str, arguments)])
        return len(self.inputs) - 1

    def add(self, line):
        self.filters.append(line)

    @property
    def fps(self):
        return f"{self.rate.numerator}/{self.rate.denominator}"

    # ---------- clips ----------

    def fit(self, label, source_size, mode, name):
        """Bring a picture to the canvas: fit inside (with bars), fill, or fit over a blur."""
        width, height = self.width, self.height
        if source_size == (width, height):
            return label
        if mode == "fill":
            self.add(f"[{label}]scale={width}:{height}:force_original_aspect_ratio=increase,"
                     f"crop={width}:{height},setsar=1[{name}]")
        elif mode == "blur":
            sigma = max(1.0, height * BLUR_BACKGROUND)
            self.add(f"[{label}]split=2[{name}b][{name}f]")
            self.add(f"[{name}b]scale={width}:{height}:force_original_aspect_ratio=increase,"
                     f"crop={width}:{height},gblur=sigma={sigma:.2f}[{name}bg]")
            self.add(f"[{name}f]scale={width}:{height}:force_original_aspect_ratio=decrease:"
                     f"force_divisible_by=2[{name}fg]")
            self.add(f"[{name}bg][{name}fg]overlay=(W-w)/2:(H-h)/2,setsar=1[{name}]")
        else:
            self.add(f"[{label}]scale={width}:{height}:force_original_aspect_ratio=decrease:"
                     f"force_divisible_by=2,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:"
                     f"color={hex_color(self.background)},setsar=1[{name}]")
        return name

    def grade_filters(self, k, clip):
        """Colour (lookup tables) and sharpening for a clip's source picture."""
        grade, chain = clip["grade"], []
        if not color.is_neutral(grade):
            name = f"grade{k}.cube"
            self.files[name] = color.cube_text(grade)
            chain.append(f"lut3d=file={name}")
        lut = grade.get("lut")
        if lut:
            name = f"lut{k}.cube"
            self.copies[name] = lut["path"]
            chain.append(f"lut3d=file={name}")
        if grade["sharpen"]:
            chain.append(f"unsharp=5:5:{grade['sharpen'] / 100 * 1.5:.3f}:5:5:0")
        return chain

    @staticmethod
    def transform_filters(clip, size):
        """Crop, flip, and turn the source; returns (filters, size afterwards)."""
        transform, chain = clip["transform"], []
        width, height = size
        crop = transform["crop"]
        if any(crop.values()):
            keep_w, keep_h = 1 - crop["l"] - crop["r"], 1 - crop["t"] - crop["b"]
            chain.append(f"crop=trunc(iw*{keep_w:.6f}/2)*2:trunc(ih*{keep_h:.6f}/2)*2:"
                         f"trunc(iw*{crop['l']:.6f}):trunc(ih*{crop['t']:.6f})")
            width, height = even(width * keep_w), even(height * keep_h)
        if transform["flipH"]:
            chain.append("hflip")
        if transform["flipV"]:
            chain.append("vflip")
        turn = transform["rotate"]
        if turn == 90:
            chain.append("transpose=clock")
        elif turn == 180:
            chain.append("hflip,vflip")
        elif turn == 270:
            chain.append("transpose=cclock")
        if turn in (90, 270):
            width, height = height, width
        return chain, (width, height)

    def zoom_filters(self, clip, pre, length):
        """Zoom and pan inside the canvas, or a Ken Burns move for pictures."""
        width, height = self.width, self.height
        burns = clip.get("kenBurns")
        if burns:
            a, b = burns["from"], burns["to"]
            progress = f"min(max((t-{seconds(pre)})/{seconds(max(1, length))},0),1)"

            def lerp(key):
                return f"({number(a[key])}+{number(b[key] - a[key])}*{progress})"
            # crop keeps the first frame's in_w, so the scaled size is worked out again here.
            scaled_w = f"trunc({width}*{lerp('zoom')}/2)*2"
            scaled_h = f"trunc({height}*{lerp('zoom')}/2)*2"
            return [f"scale=w='{scaled_w}':h='{scaled_h}':eval=frame",
                    f"crop={width}:{height}:'({scaled_w}-{width})*({lerp('x')}+1)/2':"
                    f"'({scaled_h}-{height})*({lerp('y')}+1)/2',setsar=1"]
        transform = clip["transform"]
        zoom = transform["zoom"]
        if zoom == 1:
            return []
        scaled_w, scaled_h = even(width * zoom), even(height * zoom)
        x = round((scaled_w - width) * (transform["panX"] + 1) / 2)
        y = round((scaled_h - height) * (transform["panY"] + 1) / 2)
        return [f"scale={scaled_w}:{scaled_h}", f"crop={width}:{height}:{x}:{y},setsar=1"]

    def clip_video(self, k, clip, pre, post):
        """Filter lines for clip k's picture, `pre` early and `post` late (timeline
        ticks of handle for transitions); returns its label at canvas size and rate."""
        length = span(clip)
        whole = length + pre + post
        hold_start = hold_end = 0
        self.clip_input = None
        if clip["kind"] == "color":
            self.add(f"color=c={hex_color(clip['color'])}:s={self.width}x{self.height}:"
                     f"r={self.fps}:d={seconds(whole)}[c{k}]")
            label = f"c{k}"
        else:
            source = clip["source"]
            if clip["kind"] == "video":
                speed = clip["speed"]
                start, end, hold_start, hold_end = video_slice(clip, pre, post)
                index = self.add_input("-ss", seconds(start), "-t", seconds(end - start),
                                       "-i", source["path"])
                self.clip_input = (index, start, end, hold_start)
                timing = ("setpts=PTS-STARTPTS" if speed == 1
                          else f"setpts=(PTS-STARTPTS)/{speed:.6f}")
            else:
                index = self.add_input("-loop", 1, "-framerate", self.fps, "-t", seconds(whole),
                                       "-i", source["path"])
                timing = "setpts=PTS-STARTPTS"
            chain = [timing, *self.grade_filters(k, clip)]
            transform, size = self.transform_filters(clip, (source["width"], source["height"]))
            chain += transform
            self.add(f"[{index}:{source['video_index']}]{','.join(chain)}[s{k}]")
            label = self.fit(f"s{k}", size, clip["fit"], f"f{k}")
            zoom = self.zoom_filters(clip, pre, length)
            if zoom:
                self.add(f"[{label}]{','.join(zoom)}[z{k}]")
                label = f"z{k}"
        if clip["grade"]["vignette"]:
            name = f"vignette{k}.png"
            self.files[name] = color.vignette_png(clip["grade"]["vignette"])
            index = self.add_input("-i", name)
            self.add(f"[{index}:0]scale={self.width}:{self.height},format=rgba[vg{k}]")
            self.add(f"[{label}][vg{k}]overlay=0:0[vo{k}]")
            label = f"vo{k}"
        chain = f"fps={self.fps},format=yuv420p,setsar=1,settb=AVTB"
        if hold_start or hold_end:
            chain += (f",tpad=start_mode=clone:start_duration={seconds(hold_start)}"
                      f":stop_mode=clone:stop_duration={seconds(hold_end)}")
        if clip["fadeIn"]:
            chain += f",fade=t=in:st={seconds(pre)}:d={seconds(min(clip['fadeIn'], length))}"
        if clip["fadeOut"]:
            fade = min(clip["fadeOut"], length)
            chain += f",fade=t=out:st={seconds(pre + length - fade)}:d={seconds(fade)}"
        self.add(f"[{label}]{chain}[v{k}]")
        return f"v{k}", whole

    def clip_audio(self, k, clip, pre, post):
        """Filter lines for clip k's sound with its handles (silence when it has none)."""
        length = span(clip)
        whole = seconds(length + pre + post)
        source = clip.get("source")
        if (clip["kind"] != "video" or not source["audio"] or clip["muted"]
                or clip["volume"] == 0):
            self.add(f"anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration={whole}[a{k}]")
            return f"a{k}"
        if self.clip_input is None:
            start, end, hold_start, _ = video_slice(clip, pre, post)
            index = self.add_input("-ss", seconds(start), "-t", seconds(end - start), "-i", source["path"])
        else:
            index, start, end, hold_start = self.clip_input
        source_length = seconds(end - start)
        chain = (f"[{index}:{source['audio_index']}]aresample=async=1:first_pts=0,"
                 f"apad=whole_dur={source_length},atrim=duration={source_length}")
        if source.get("channels") == 1:
            chain += ",pan=stereo|c0=c0|c1=c0"
        chain += denoise(clip["denoise"])
        if clip["speed"] != 1:
            chain += f",{tempo(clip['speed'])}"
        if hold_start:
            chain += f",adelay=delays={round(hold_start / 1000)}:all=1"
        chain += f",apad=whole_dur={whole},atrim=duration={whole}"
        if clip["volume"] != 1:
            chain += f",volume={clip['volume']:.3f}"
        if clip["audioFadeIn"]:
            chain += f",afade=t=in:st={seconds(pre)}:d={seconds(min(clip['audioFadeIn'], length))}"
        if clip["audioFadeOut"]:
            fade = min(clip["audioFadeOut"], length)
            chain += f",afade=t=out:st={seconds(pre + length - fade)}:d={seconds(fade)}"
        self.add(f"{chain},aformat=sample_rates=48000:channel_layouts=stereo[a{k}]")
        return f"a{k}"

    def has_audio(self):
        project = self.project
        return (bool(project["sounds"])
                or any(item["type"] == "video" and item["source"]["audio"] and not item["muted"]
                       for item in project["overlays"])
                or any(clip["kind"] == "video" and clip["source"]["audio"] and not clip["muted"]
                       for clip in project["clips"]))

    def join(self, has_audio, has_video=True):
        """Join the clips: concat runs without transitions, xfade across the others."""
        clips = self.project["clips"]
        lengths = transition_lengths(clips)
        groups, current = [], []
        for k, clip in enumerate(clips):
            pre = lengths[k - 1] // 2 if k else 0
            post = lengths[k] - lengths[k] // 2
            if has_video:
                video, whole = self.clip_video(k, clip, pre, post)
            else:
                video, whole = None, span(clip) + pre + post
                self.clip_input = None
            audio = self.clip_audio(k, clip, pre, post) if has_audio else None
            current.append((video, audio, whole))
            if lengths[k] or k == len(clips) - 1:
                groups.append((current, lengths[k], clip.get("transition")))
                current = []
        joined = []
        for g, (members, _, _) in enumerate(groups):
            if len(members) == 1:
                video, audio, whole = members[0]
            else:
                inputs = "".join((f"[{v}]" if has_video else "") + (f"[{a}]" if has_audio else "")
                                 for v, a, _ in members)
                video, audio = f"g{g}v" if has_video else None, f"g{g}a" if has_audio else None
                self.add(f"{inputs}concat=n={len(members)}:v={int(has_video)}:a={int(has_audio)}"
                         + (f"[{video}]" if has_video else "") + (f"[{audio}]" if has_audio else ""))
                if has_video:
                    self.add(f"[{video}]settb=AVTB[{video}t]")
                    video = f"{video}t"
                whole = sum(member[2] for member in members)
            joined.append((video, audio, whole))
        video, audio, total = joined[0]
        for g in range(1, len(joined)):
            d, transition = groups[g - 1][1], groups[g - 1][2]
            next_video, next_audio, next_whole = joined[g]
            offset = total - d
            if has_video:
                self.add(f"[{video}][{next_video}]xfade=transition={transition['type']}:"
                         f"duration={seconds(d)}:offset={seconds(offset)}[x{g}v]")
                video = f"x{g}v"
            if has_audio:
                self.add(f"[{audio}][{next_audio}]acrossfade=d={seconds(d)}:c1=tri:c2=tri[x{g}a]")
                audio = f"x{g}a"
            total = total + next_whole - d
        if has_video:
            self.add(f"[{video}]null[base]")
        if has_audio:
            self.add(f"[{audio}]anull[abase]")

    # ---------- overlays ----------

    def overlay_position(self, item, box):
        """Overlay x and y: pixels, or expressions of t when the item moves."""
        x, y, _, _ = box
        if not item["keys"]:
            return str(x), str(y)
        return (f"'{keyed(item, 'x', self.width)}'", f"'{keyed(item, 'y', self.height)}'")

    def picture_size(self, item, box):
        """The picture's size in pixels, and whether its keyframes change it.

        A changing size is drawn at its largest and placed by perspective (see
        resized), since overlay keeps the size of the first frame it gets.
        """
        _, _, w, h = box
        keys = item["keys"]
        if keys and len({(key["w"], key["h"]) for key in keys}) > 1:
            return (even(max(key["w"] for key in keys) * self.width),
                    even(max(key["h"] for key in keys) * self.height)), True
        if keys:
            w, h = even(keys[0]["w"] * self.width), even(keys[0]["h"] * self.height)
        return (w, h), False

    def resized(self, item, size):
        """Filters that lay a picture of `size` on a clear full frame, where its
        keyframes put it in each frame: (2, 2)-(2+w, 2+h) of the padded frame is
        sent to the box at that time."""
        width, height = self.width, self.height
        w, h = size
        time = f"({seconds(item['start'])}+in/{float(self.rate):.6f})"
        x, y = keyed(item, "x", width, time), keyed(item, "y", height, time)
        sx, sy = f"(({keyed(item, 'w', width, time)})/{w})", f"(({keyed(item, 'h', height, time)})/{h})"
        left, right = f"({x})-2*{sx}", f"({x})+{width - 2}*{sx}"
        top, bottom = f"({y})-2*{sy}", f"({y})+{height - 2}*{sy}"
        corners = {"x0": left, "y0": top, "x1": right, "y1": top,
                   "x2": left, "y2": bottom, "x3": right, "y3": bottom}
        return ["format=yuva444p", f"pad={width}:{height}:2:2:color=black@0",
                "perspective=sense=destination:eval=frame:"
                + ":".join(f"{key}='{value}'" for key, value in corners.items())]

    def overlay(self, i, item, label):
        """Lay overlay i over `label`; returns the new label."""
        width, height = self.width, self.height
        box = pixel_box(item, width, height)
        when = f"enable='between(t,{seconds(item['start'])},{seconds(item['end'])})'"
        if item["type"] == "mosaic":
            return self.mosaic(i, item, label, box, when)
        source = item["source"]
        x, y = self.overlay_position(item, box)
        size, moving = self.picture_size(item, box)
        if moving:
            x = y = "0"
        length = item["end"] - item["start"]
        if item["type"] == "video":
            index = self.add_input("-ss", seconds(item["in"]), "-t", seconds(length), "-i", source["path"])
            chain = [f"setpts=PTS-STARTPTS+{seconds(item['start'])}/TB"]
            if moving:  # Frames at the canvas rate, so the frame count gives the time.
                chain.append(f"fps={self.fps}")
        elif item["fadeIn"] or item["fadeOut"] or moving or item["blend"] != "normal":
            # Fades, size changes, and blends need a frame for every moment it shows.
            index = self.add_input("-loop", 1, "-framerate", self.fps, "-t", seconds(length),
                                   "-i", source["path"])
            chain = [f"setpts=PTS-STARTPTS+{seconds(item['start'])}/TB"]
        else:
            index = self.add_input("-i", source["path"])
            chain = []
        chain += [f"scale={size[0]}:{size[1]}", "format=rgba"]
        chroma = item.get("chroma")
        if chroma:
            chain.append(f"colorkey=color={hex_color(chroma['color'])}:"
                         f"similarity={max(0.01, chroma['similarity'] / 100):.3f}:"
                         f"blend={chroma['blend'] / 100:.3f}")
            g, b = int(chroma["color"][3:5], 16), int(chroma["color"][5:7], 16)
            chain.append(f"despill=type={'blue' if b > g else 'green'}")
        if item["opacity"] < 1:
            chain.append(f"colorchannelmixer=aa={item['opacity']:.4f}")
        if item["fadeIn"]:
            chain.append(f"fade=t=in:st={seconds(item['start'])}:d={seconds(item['fadeIn'])}:alpha=1")
        if item["fadeOut"]:
            fade = min(item["fadeOut"], length)
            chain.append(f"fade=t=out:st={seconds(item['end'] - fade)}:d={seconds(fade)}:alpha=1")
        if moving:
            chain += self.resized(item, size)
        self.add(f"[{index}:{source['video_index']}]{','.join(chain)}[img{i}]")
        mode = BLEND_MODES.get(item["blend"])
        if mode is None:
            ending = ":eof_action=pass" if item["type"] == "video" else ""
            self.add(f"[{label}][img{i}]overlay={x}:{y}:{when}{ending}[o{i}]")
            return f"o{i}"
        # Blend modes: lay the picture over a neutral full frame (so transparent
        # parts change nothing), then blend that frame with the picture below.
        blend, neutral = mode
        self.add(f"color=c={neutral}:s={width}x{height}:r={self.fps}:d={seconds(item['end'])}[n{i}]")
        self.add(f"[n{i}][img{i}]overlay={x}:{y}:eof_action=pass,format=gbrp[top{i}]")
        self.add(f"[{label}]format=gbrp[low{i}]")
        self.add(f"[low{i}][top{i}]blend=all_mode={blend}:{when}[o{i}]")
        return f"o{i}"

    def mosaic(self, i, item, label, box, when):
        width, height = self.width, self.height
        _, _, w, h = box
        if item["keys"]:
            w, h = even(item["keys"][0]["w"] * width), even(item["keys"][0]["h"] * height)
            w, h = min(w, width), min(h, height)
            x = f"'min(max({keyed(item, 'x', width)},0),{width - w})'"
            y = f"'min(max({keyed(item, 'y', height)},0),{height - h})'"
        else:
            x, y = str(box[0]), str(box[1])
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

    # ---------- sound ----------

    def sound(self, j, sound):
        source = sound["source"]
        index = self.add_input("-i", source["path"])
        chain = (f"[{index}:{source['audio_index']}]atrim=start={seconds(sound['in'])}:"
                 f"duration={seconds(sound['length'])},asetpts=PTS-STARTPTS{denoise(sound['denoise'])},"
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

    def video_sounds(self):
        """Sound of picture-in-picture videos, placed where they show."""
        labels = []
        for i, item in enumerate(self.project["overlays"]):
            source = item.get("source")
            if item["type"] != "video" or not source["audio"] or item["muted"]:
                continue
            index = self.add_input("-ss", seconds(item["in"]), "-t",
                                   seconds(item["end"] - item["start"]), "-i", source["path"])
            chain = (f"[{index}:{source['audio_index']}]asetpts=PTS-STARTPTS,"
                     f"volume={item['volume']:.3f}")
            if source.get("channels") == 1:
                chain += ",pan=stereo|c0=c0|c1=c0"
            self.add(f"{chain},adelay=delays={round(item['start'] / 1000)}:all=1[ps{i}]")
            labels.append(f"[ps{i}]")
        return labels

    def audio_mix(self, has_audio):
        if not has_audio:
            return None
        voice, music = ["[abase]", *self.video_sounds()], []
        for j, sound in enumerate(self.project["sounds"]):
            (music if sound["duck"] else voice).append(self.sound(j, sound))
        main = self.mix_tracks(voice, "dialogue" if music else "aout")
        if not music:
            return main[1:-1]
        backing = self.mix_tracks(music, "music", duration="longest")
        self.add(f"{main}asplit[dialogue_mix][key]")
        self.add(f"{backing}[key]sidechaincompress=threshold=0.025:ratio=8:attack=25:release=280"
                 ":detection=rms[ducked]")
        return self.mix_tracks(["[dialogue_mix]", "[ducked]"], "aout")[1:-1]

    def mix_tracks(self, labels, output, duration="first"):
        if len(labels) == 1:
            return labels[0]
        self.add(f"{''.join(labels)}amix=inputs={len(labels)}:duration={duration}:"
                 f"dropout_transition=0:normalize=0[{output}]")
        return f"[{output}]"

    def caption_track(self, items, video_label):
        """Use a single sparse PNG input for subtitles, even for long edits."""
        blank = "caption-blank.png"
        self.files[blank] = color.rgba_png(self.width, self.height, repeat(bytes(4 * self.width + 1), self.height))
        names = {}
        sequence = ["ffconcat version 1.0"]

        def entry(name, duration=None):
            sequence.extend([f"file {name}", "option framerate 1000000"])
            if duration is not None:
                sequence.append(f"duration {seconds(duration)}")

        end = 0
        for cue in items:
            start = cue["start"]
            if start > end:
                entry(blank, start - end)
            source = cue["source"]
            if (source["width"], source["height"]) != (self.width, self.height):
                raise ValueError("자막 그림의 크기가 프로젝트 화면과 다릅니다.")
            path = source["path"]
            if path not in names:
                names[path] = name = f"caption-{len(names)}.png"
                self.copies[name] = path
            end = cue["end"]
            entry(names[path], end - start)
        entry(blank)
        manifest = "captions.ffconcat"
        self.files[manifest] = "\n".join(sequence) + "\n"
        index = self.add_input("-f", "concat", "-safe", "0", "-i", manifest)
        self.add(f"[{index}:v]format=rgba[caption_track]")
        self.add(f"[{video_label}][caption_track]overlay=0:0:format=auto[captioned]")
        return "captioned"

    def timeline_fades(self, items, video_label):
        """Draw a black mask whose opacity follows the exact timeline times."""
        brightness = []
        for item in items:
            start, end = seconds(item["start"]), seconds(item["end"])
            length = seconds(item["end"] - item["start"])
            progress = f"(T-{start})/{length}"
            value = progress if item["direction"] == "in" else f"1-{progress}"
            brightness.append(f"if(gte(T,{start})*lt(T,{end}),{value},1)")
        alpha = "255*(1-" + "*".join(brightness) + ")"
        # Evaluate the uniform colour on a 2x2 picture, then stretch it to the canvas.
        self.add(f"color=black:s=2x2:r={self.fps}:d={seconds(self.project['total'])},format=yuva420p,"
                 f"geq=lum=16:cb=128:cr=128:a='{alpha}',scale={self.width}:{self.height}[fade_mask]")
        self.add(f"[{video_label}][fade_mask]overlay=0:0:format=auto[faded]")
        return "faded"


def build_graph(project, profile=None):
    """Return (inputs, filter graph, video label, audio label or None, helper files).

    Helper files map names to text or bytes (or a path to copy) that must sit
    in FFmpeg's working folder; the graph refers to them by name.
    """
    graph = Graph(project)
    has_audio = graph.has_audio()
    graph.join(has_audio)

    video_label = "base"
    fades = []
    for i, item in enumerate(project["overlays"]):
        if item["type"] == "fade":
            fades.append(item)
        else:
            video_label = graph.overlay(i, item, video_label)
    if project.get("caption_images"):
        video_label = graph.caption_track(project["caption_images"], video_label)
    if fades:
        video_label = graph.timeline_fades(fades, video_label)
    if profile:
        filters = []
        width, height, fps = profile["width"], profile["height"], profile["fps"]
        if width and (width, height) != (graph.width, graph.height):
            crop = profile["fit"] == "crop"
            mode = "increase" if crop else "decrease"
            filters.append(f"scale={width}:{height}:force_original_aspect_ratio={mode}:force_divisible_by=2")
            filters.append(f"crop={width}:{height}" if crop else f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:black")
            filters.append("setsar=1")
        if fps and fps != graph.rate:
            filters.append(f"fps={fps}")
        if filters:
            graph.add(f"[{video_label}]{','.join(filters)}[export_video]")
            video_label = "export_video"

    audio_label = graph.audio_mix(has_audio)
    return graph.inputs, ";\n".join(graph.filters), video_label, audio_label, {**graph.files, **graph.copies}


def render_audio(project, output, job=None, preview_range=None):
    """Render the edited audio for speech analysis or a stereo preview."""
    graph = Graph(project)
    if not graph.has_audio():
        raise ValueError("편집에 들리는 소리가 없습니다.")
    graph.join(has_audio=True, has_video=False)
    label = graph.audio_mix(has_audio=True)
    channels, rate, length = 1, 16000, project["total"]
    if preview_range is not None:
        start, end = preview_range
        graph.add(f"[{label}]atrim=start={seconds(start)}:end={seconds(end)},asetpts=PTS-STARTPTS[preview]")
        label = "preview"
        channels, rate, length = 2, 48000, end - start
    filters = output.with_suffix(".filters.txt")
    filters.write_text(";\n".join(graph.filters), encoding="utf-8")
    command = [ffmpeg_tool("ffmpeg"), "-hide_banner", "-loglevel", "warning", "-nostdin"]
    for arguments in graph.inputs:
        command.extend(arguments)
    run_ffmpeg([*command, "-/filter_complex", str(filters), "-map", f"[{label}]",
                "-ac", str(channels), "-ar", str(rate), "-c:a", "pcm_s16le", str(output)], length, job)


def render_project(project, output, job=None, profile=None):
    """Render a checked project to a new file in the selected format.

    With a job (see jobs.py), progress is reported to it and it can cancel.
    """
    profile = export_profiles.options() if profile is None else profile
    extension, cpu, audio_codec, muxer = export_profiles.format_info(profile)
    if output.suffix.lower() != extension:
        if extension != ".mp4":
            raise ValueError(f"출력 파일의 확장자는 {extension}이어야 합니다.")
        raise ValueError("Output must end in .mp4.")
    if output.exists():
        raise FileExistsError(f"Output already exists: {output}")
    inputs, graph, video_label, audio_label, files = build_graph(project, profile)
    folder = output.parent / f".video-editor-{uuid4().hex}"
    folder.mkdir()
    graph_file = folder / "filters.txt"
    temp_output = folder / ("render" + extension)
    try:
        graph_file.write_text(graph, encoding="utf-8")
        for name, content in files.items():
            if isinstance(content, str):
                (folder / name).write_text(content, encoding="utf-8")
            elif isinstance(content, bytes):
                (folder / name).write_bytes(content)
            else:
                shutil.copyfile(content, folder / name)
        command = [ffmpeg_tool("ffmpeg"), "-hide_banner", "-loglevel", "warning", "-nostdin"]
        for arguments in inputs:
            command.extend(arguments)
        command += ["-/filter_complex", graph_file.name, "-map", f"[{video_label}]",
                    "-pix_fmt", "yuv420p", "-fps_mode", "vfr",
                    "-map_metadata", "-1", "-map_chapters", "-1"]
        if audio_label:
            command += ["-map", f"[{audio_label}]", "-c:a", audio_codec, "-b:a", "192k"]
        total = project.get("total") or sum(span(clip) for clip in project["clips"])
        gpu_tool = export_profiles.nvenc_tool(command[0]) if profile["encoder"] == "auto" and cpu == "libx264" else None
        try:
            run_ffmpeg([gpu_tool or command[0], *command[1:], *export_profiles.video_settings(profile, bool(gpu_tool)),
                        *muxer, temp_output.name],
                       total, job, cwd=folder)
        except FFmpegError:
            if not gpu_tool:
                raise
            gpu_tool = None
            temp_output.unlink(missing_ok=True)
            run_ffmpeg([*command, *export_profiles.video_settings(profile), *muxer, temp_output.name],
                       total, job, cwd=folder)

        def publish():
            if os.name == "nt":
                temp_output.rename(output)  # Windows refuses to overwrite an existing target.
            else:
                os.link(temp_output, output)

        job.commit(publish) if job is not None else publish()
        return "h264_nvenc" if gpu_tool else cpu
    finally:
        temp_output.unlink(missing_ok=True)
        for leftover in folder.iterdir():
            leftover.unlink(missing_ok=True)
        folder.rmdir()

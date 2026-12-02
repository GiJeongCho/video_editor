"""Timeline edits: export checks, the FFmpeg graph, and rendered results.

Covers joining clips from several files, reordering, canvas size and frame
rate, speed, picture and colour clips, fit modes, fades, mosaic, picture
overlays, and sound effects.
"""

from pathlib import Path

import pytest

from media import TIMEBASE as S, inspect_media
from render import build_graph, pixel_box, render_project
from timeline import check_project, span

VIDEO = {"kind": "video", "duration": 6 * S, "limit": 6_500_000, "frame": 33_334, "rate": "30/1",
         "width": 320, "height": 180, "audio": True, "video_index": 0, "audio_index": 1,
         "path": Path("clip.mp4")}
MUTE = {**VIDEO, "audio": False, "audio_index": None, "width": 640, "height": 360,
        "path": Path("mute.mp4")}
IMAGE = {"kind": "image", "width": 64, "height": 64, "video_index": 0, "path": Path("logo.png")}
SOUND = {"kind": "audio", "duration": 500_000, "audio_index": 0, "path": Path("pop.wav")}
SOURCES = {"v": VIDEO, "m": MUTE, "i": IMAGE, "s": SOUND}
BOX = {"x": 0.25, "y": 0.25, "w": 0.5, "h": 0.5}


def project(clips=None, overlays=(), sounds=(), **extra):
    return {"clips": clips or [{"source": "v", "in": 0, "out": 6 * S}],
            "overlays": list(overlays), "sounds": list(sounds), **extra}


def rejects(data, message):
    with pytest.raises(ValueError, match=message):
        check_project(data, SOURCES)


def test_clips_need_known_video_sources_and_valid_ranges():
    rejects(project(clips=[]) | {"clips": []}, "내보낼 영상이 없습니다")
    rejects(project([{"source": "x", "in": 0, "out": S}]), "다시 열어")
    rejects(project([{"source": "i", "in": 0, "out": S}]), "쓸 수 없는 파일")
    rejects(project([{"source": "v", "in": 0, "out": 7 * S}]), "벗어납니다")
    rejects(project([{"source": "v", "in": 0.5, "out": S}]), "시간 값")
    rejects(project([{"source": "v", "in": False, "out": S}]), "시간 값")
    rejects(project([{"kind": "image", "source": "i", "in": S, "out": 2 * S}]), "클립 범위")


def test_clips_stop_with_the_video_and_drop_sub_frame_pieces():
    checked = check_project(project([{"source": "v", "in": 5 * S, "out": 6_500_000},
                                     {"source": "v", "in": 0, "out": 10_000}]), SOURCES)
    assert [(clip["in"], clip["out"]) for clip in checked["clips"]] == [(5 * S, 6 * S)]


def test_speed_sets_the_length_on_the_timeline():
    checked = check_project(project([{"source": "v", "in": 0, "out": 3 * S, "speed": 2},
                                     {"source": "v", "in": 0, "out": S, "speed": 0.5}]), SOURCES)
    assert [span(clip) for clip in checked["clips"]] == [1_500_000, 2 * S]
    assert checked["total"] == 3_500_000


def test_overlays_are_checked_and_cut_to_the_edit_length():
    mosaic = {"type": "mosaic", "start": 5 * S, "end": 9 * S, "style": "pixel",
              "strength": 50, **BOX}
    late = {**mosaic, "start": 7 * S}
    checked = check_project(project(overlays=[mosaic, late]), SOURCES)
    assert [(item["start"], item["end"]) for item in checked["overlays"]] == [(5 * S, 6 * S)]
    rejects(project(overlays=[{**mosaic, "end": 5 * S}]), "끝이 시작보다")
    rejects(project(overlays=[{**mosaic, "x": 1.5}]), "화면을 벗어납니다")
    rejects(project(overlays=[{**mosaic, "w": 0}]), "크기가 0")
    rejects(project(overlays=[{**mosaic, "style": "swirl"}]), "모자이크 방식")
    rejects(project(overlays=[{**mosaic, "strength": 0}]), "강도")
    rejects(project(overlays=[{**mosaic, "type": "image", "source": "s"}]), "쓸 수 없는 파일")
    rejects(project(overlays=[{**mosaic, "type": "sparkle"}]), "알 수 없는 효과")
    rejects(project(overlays=[{**mosaic, "type": "text", "text": "a", "color": "#ffffff"}]), "그림으로")


def test_sounds_are_cut_to_their_file_and_the_edit():
    sounds = [{"source": "s", "start": 5_800_000, "length": 900_000, "volume": 0.5},
              {"source": "s", "start": 0, "length": 900_000, "volume": 2},
              {"source": "s", "start": 6 * S, "length": 100_000, "volume": 1},
              {"source": "s", "in": 300_000, "start": 0, "length": 900_000, "volume": 1}]
    checked = check_project(project(sounds=sounds), SOURCES)
    assert [(item["start"], item["length"]) for item in checked["sounds"]] == [
        (5_800_000, 200_000), (0, 500_000), (0, 200_000)]
    rejects(project(sounds=[{**sounds[0], "volume": 3}]), "효과음 크기")
    rejects(project(sounds=[{**sounds[0], "source": "i"}]), "쓸 수 없는 파일")
    rejects(project(sounds=[{**sounds[0], "source": "m"}]), "소리가 없는 영상")


def test_graph_scales_other_sizes_and_fills_missing_sound_with_silence():
    checked = check_project(project([{"source": "v", "in": 0, "out": S},
                                     {"source": "m", "in": 0, "out": S}]), SOURCES)
    inputs, graph, video, audio, _ = build_graph(checked)
    assert inputs[1] == ["-ss", "0.000000", "-t", "1.000000", "-i", "mute.mp4"]
    lines = graph.split(";\n")
    assert "scale" not in "".join(line for line in lines if line.startswith("[0:0]"))
    assert any(line.startswith("[s1]scale=320:180") for line in lines)
    assert any(line.startswith("anullsrc") for line in lines)
    assert "concat=n=2:v=1:a=1" in graph and "fps=30/1" in graph
    assert (video, audio) == ("base", "abase")


def test_graph_without_any_sound_has_no_audio():
    checked = check_project(project([{"source": "m", "in": 0, "out": S}]), SOURCES)
    _, graph, _, audio, _ = build_graph(checked)
    assert audio is None and "concat" not in graph and "[v0]null[base]" in graph


def test_graph_follows_the_canvas_and_fit_modes():
    canvas = {"width": 1080, "height": 1920, "fps": 60, "background": "#112233"}
    checked = check_project(project([{"source": "v", "in": 0, "out": S},
                                     {"source": "v", "in": 0, "out": S, "fit": "fill"},
                                     {"source": "v", "in": 0, "out": S, "fit": "blur"},
                                     {"kind": "color", "color": "#ff0000", "in": 0, "out": S},
                                     {"kind": "image", "source": "i", "in": 0, "out": S}],
                                    canvas=canvas), SOURCES)
    inputs, graph, _, _, _ = build_graph(checked)
    assert "pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=0x112233" in graph
    assert "force_original_aspect_ratio=increase,crop=1080:1920,setsar=1[f1]" in graph
    assert "gblur=sigma=76.80" in graph and "fps=60/1" in graph
    assert "color=c=0xff0000:s=1080x1920:r=60/1:d=1.000000" in graph
    assert inputs[-1] == ["-loop", "1", "-framerate", "60/1", "-t", "1.000000", "-i", "logo.png"]


def test_graph_times_overlays_and_mixes_sounds_without_normalizing():
    data = project(overlays=[{"type": "image", "source": "i", "start": S, "end": 2 * S, **BOX}],
                   sounds=[{"source": "s", "start": 1_500_000, "length": 500_000, "volume": 1}])
    inputs, graph, video, audio, _ = build_graph(check_project(data, SOURCES))
    assert [arguments[-1] for arguments in inputs] == ["clip.mp4", "logo.png", "pop.wav"]
    assert "overlay=80:44:enable='between(t,1.000000,2.000000)'" in graph
    assert "adelay=delays=1500:all=1" in graph and "normalize=0" in graph
    assert (video, audio) == ("o0", "aout")


def test_round_mosaic_cuts_an_ellipse_only_while_it_shows():
    mosaic = {"type": "mosaic", "start": S, "end": 2 * S, "style": "pixel", "strength": 50,
              "shape": "ellipse", **BOX}
    _, graph, _, _, _ = build_graph(check_project(project(overlays=[mosaic]), SOURCES))
    assert "format=gbrap,geq=r='r(X,Y)'" in graph
    assert graph.count("enable='between(t,1.000000,2.000000)'") == 2  # The ellipse and the overlay.
    rejects(project(overlays=[{**mosaic, "shape": "star"}]), "모자이크 모양")
    plain = check_project(project(overlays=[{**mosaic, "shape": "rect"}]), SOURCES)
    assert "geq" not in build_graph(plain)[1]


def test_pixel_box_is_even_and_inside_the_frame():
    assert pixel_box({"x": 0.9, "y": 0.9, "w": 0.5, "h": 0.5}, 320, 180) == (288, 162, 32, 18)
    assert pixel_box({"x": 0, "y": 0, "w": 0.001, "h": 0.001}, 320, 180) == (0, 0, 2, 2)


# ---------- rendered results ----------

def opened(*paths):
    """Sources for check_project: ids p0, p1, ... for the given files."""
    return {f"p{index}": {**inspect_media(path), "path": path} for index, path in enumerate(paths)}


def render(output, sources, clips, overlays=(), sounds=(), **extra):
    render_project(check_project(project(clips, overlays, sounds, **extra), sources), output)
    return output


def mean_rgb(frame, box=None, width=320):
    x, y, w, h = box or (0, 0, width, len(frame) // 3 // width)
    totals = [0, 0, 0]
    for row in range(y, y + h):
        start = (row * width + x) * 3
        for i, value in enumerate(frame[start:start + w * 3]):
            totals[i % 3] += value
    return [total / (w * h) for total in totals]


def difference(first, second, box=None, width=320):
    """Mean absolute RGB difference, over the whole frame or a pixel box."""
    if box is None:
        pairs = zip(first, second)
    else:
        x, y, w, h = box
        rows = [range((row * width + x) * 3, (row * width + x + w) * 3) for row in range(y, y + h)]
        pairs = ((first[i], second[i]) for row in rows for i in row)
    total = count = 0
    for a, b in pairs:
        total += abs(a - b)
        count += 1
    return total / count


def test_render_joins_clips_from_different_files(make_video, streams, tmp_path):
    sources = opened(make_video("plain.mp4", 6, 6), make_video("big_mute.mp4", 3, size="640x360"))
    output = render(tmp_path / "out.mp4", sources, [{"source": "p0", "in": 0, "out": 2 * S},
                                                    {"source": "p1", "in": 0, "out": 2 * S},
                                                    {"source": "p0", "in": 4 * S, "out": 6 * S}])
    info = inspect_media(output)
    assert (info["width"], info["height"]) == (320, 180)
    result = streams(output)
    assert result["video"][1] == 180
    assert result["audio"][0] == pytest.approx(6.0, abs=1 / 30)


def test_render_reordered_clips_keep_the_right_frames(make_video, grab, tmp_path):
    path = make_video("plain.mp4", 6, 6)
    output = render(tmp_path / "out.mp4", opened(path), [{"source": "p0", "in": 4 * S, "out": 5 * S},
                                                        {"source": "p0", "in": 0, "out": S}])
    first = grab(output, 0.0)
    assert difference(first, grab(path, 4.0)) * 3 < difference(first, grab(path, 0.0))
    second = grab(output, 1.0)
    assert difference(second, grab(path, 0.0)) * 3 < difference(second, grab(path, 4.0))


def test_render_speed_changes_picture_and_sound_together(make_video, grab, streams, tmp_path):
    path = make_video("plain.mp4", 6, 6)
    output = render(tmp_path / "out.mp4", opened(path),
                    [{"source": "p0", "in": 0, "out": 4 * S, "speed": 2},
                     {"source": "p0", "in": 0, "out": S, "speed": 0.5}])
    result = streams(output)
    assert result["video"] == (pytest.approx(4.0, abs=1 / 30), 120)
    assert result["audio"][0] == pytest.approx(4.0, abs=0.05)
    at = grab(output, 1.5)  # 1.5 s at double speed shows the source at 3 s.
    assert difference(at, grab(path, 3.0)) * 3 < difference(at, grab(path, 1.5))


def test_render_canvas_with_picture_and_colour_clips(make_video, make_picture, grab, streams,
                                                     tmp_path):
    sources = opened(make_video("plain.mp4", 6, 6), make_picture("red.png"))
    canvas = {"width": 180, "height": 320, "fps": 25, "background": "#0000ff"}
    output = render(tmp_path / "out.mp4", sources,
                    [{"source": "p0", "in": 0, "out": S},
                     {"kind": "image", "source": "p1", "in": 0, "out": S},
                     {"kind": "color", "color": "#00ff00", "in": 0, "out": S}], canvas=canvas)
    info = inspect_media(output)
    assert (info["width"], info["height"], info["rate"]) == (180, 320, "25/1")
    assert streams(output)["video"][1] == 75
    top = mean_rgb(grab(output, 0.5), (0, 0, 180, 40), 180)  # Bars above the fitted video.
    assert top[2] > 200 and top[0] < 60
    red = mean_rgb(grab(output, 1.5), (40, 120, 100, 80), 180)
    assert red[0] > 200 and red[1] < 60
    green = mean_rgb(grab(output, 2.5), None, 180)
    assert green[1] > 200 and green[0] < 60


def test_render_fill_and_blur_cover_the_whole_canvas(make_video, grab, tmp_path):
    sources = opened(make_video("plain.mp4", 6, 6))
    canvas = {"width": 180, "height": 320, "fps": 30, "background": "#000000"}
    output = render(tmp_path / "out.mp4", sources,
                    [{"source": "p0", "in": 0, "out": S, "fit": "fill"},
                     {"source": "p0", "in": 0, "out": S, "fit": "blur"}], canvas=canvas)
    for at in (0.5, 1.5):
        top = mean_rgb(grab(output, at), (0, 0, 180, 40), 180)
        assert sum(top) > 60, at  # Not the black bars that "fit" leaves.


def test_render_clip_fades_from_and_to_black(make_video, grab, tmp_path):
    path = make_video("plain.mp4", 6, 6)
    output = render(tmp_path / "out.mp4", opened(path),
                    [{"source": "p0", "in": 0, "out": 2 * S, "fadeIn": 500_000, "fadeOut": 500_000}])
    assert sum(mean_rgb(grab(output, 0.0))) < 15
    assert sum(mean_rgb(grab(output, 1.0))) == pytest.approx(sum(mean_rgb(grab(path, 1.0))), abs=6)
    assert sum(mean_rgb(grab(output, 1.95))) < 25


def test_render_clip_volume_and_mute(make_video, loudness, tmp_path):
    path = make_video("plain.mp4", 6, 6)
    output = render(tmp_path / "out.mp4", opened(path),
                    [{"source": "p0", "in": 0, "out": 2 * S, "volume": 0.5},
                     {"source": "p0", "in": 2 * S, "out": 4 * S, "muted": True},
                     {"source": "p0", "in": 4 * S, "out": 6 * S}])
    full = loudness(output, 4.2, 5.8)
    assert loudness(output, 0.2, 1.8) == pytest.approx(full / 2, rel=0.1)
    assert loudness(output, 2.2, 3.8) < 20


@pytest.mark.parametrize("style", ["pixel", "blur"])
def test_mosaic_changes_only_its_box_during_its_time(style, make_video, grab, tmp_path):
    path = make_video("plain.mp4", 6, 6)
    mosaic = {"type": "mosaic", "start": S, "end": 2 * S, "style": style, "strength": 100, **BOX}
    output = render(tmp_path / "out.mp4", opened(path), [{"source": "p0", "in": 0, "out": 6 * S}],
                    [mosaic])
    box, corner = (80, 46, 160, 88), (0, 0, 60, 40)
    during, original = grab(output, 1.5), grab(path, 1.5)
    assert difference(during, original, box) > 4 * difference(during, original, corner)
    after, original = grab(output, 3.0), grab(path, 3.0)
    assert difference(after, original, box) < 3


def test_round_mosaic_leaves_the_corners_of_its_box(make_video, grab, tmp_path):
    path = make_video("plain.mp4", 6, 6)
    mosaic = {"type": "mosaic", "start": S, "end": 2 * S, "style": "pixel", "strength": 100,
              "shape": "ellipse", **BOX}  # Box 80,44 160x90.
    output = render(tmp_path / "out.mp4", opened(path), [{"source": "p0", "in": 0, "out": 6 * S}],
                    [mosaic])
    during, original = grab(output, 1.5), grab(path, 1.5)
    centre, corner = (130, 74, 60, 30), (80, 44, 20, 10)
    assert difference(during, original, centre) > 4 * difference(during, original, corner)
    assert difference(during, original, corner) < 3


def test_picture_appears_in_its_box_during_its_time(make_video, make_picture, grab, tmp_path):
    path = make_video("plain.mp4", 6, 6)
    picture = {"type": "image", "source": "p1", "start": S, "end": 2 * S,
               "x": 0, "y": 0, "w": 0.25, "h": 0.25}
    output = render(tmp_path / "out.mp4", opened(path, make_picture("red.png")),
                    [{"source": "p0", "in": 0, "out": 6 * S}], [picture])
    pixel = (22 * 320 + 40) * 3
    red, green, blue = grab(output, 1.5)[pixel:pixel + 3]
    assert red > 200 and green < 60 and blue < 60
    assert difference(grab(output, 3.0), grab(path, 3.0), (0, 0, 80, 44)) < 3


def test_picture_opacity_and_fade(make_video, make_picture, grab, tmp_path):
    sources = opened(make_picture("black_bg.png", "black", "320x180"), make_picture("white.png", "white"))
    picture = {"type": "image", "source": "p1", "start": 0, "end": 2 * S, "x": 0, "y": 0,
               "w": 0.25, "h": 0.25, "opacity": 0.5, "fadeIn": S}
    output = render(tmp_path / "out.mp4", sources,
                    [{"kind": "image", "source": "p0", "in": 0, "out": 3 * S}], [picture])
    box = (10, 10, 40, 20)
    assert mean_rgb(grab(output, 0.0), box)[0] < 20
    assert mean_rgb(grab(output, 0.5), box)[0] == pytest.approx(64, abs=20)  # Half way, half opacity.
    assert mean_rgb(grab(output, 1.5), box)[0] == pytest.approx(128, abs=20)
    assert mean_rgb(grab(output, 2.5), box)[0] < 20


def test_sound_plays_from_its_start(make_video, make_sound, loudness, streams, tmp_path):
    path = make_video("silent.mp4", 6)
    sound = {"source": "p1", "start": 2 * S, "length": 500_000, "volume": 1.0}
    output = render(tmp_path / "out.mp4", opened(path, make_sound("beep.wav")),
                    [{"source": "p0", "in": 0, "out": 6 * S}], sounds=[sound])
    assert streams(output)["audio"][0] == pytest.approx(6.0, abs=0.05)
    assert loudness(output, 2.05, 2.45) > 2000  # A mono sound plays at full level on both sides.
    assert loudness(output, 0, 1.95) < 50
    assert loudness(output, 2.6, 5.9) < 50


def test_sound_trim_and_fade(make_video, make_sound, loudness, tmp_path):
    path = make_video("silent.mp4", 6)
    sound = {"source": "p1", "in": S, "start": 0, "length": 2 * S, "volume": 1.0,
             "fadeOut": S}
    output = render(tmp_path / "out.mp4", opened(path, make_sound("long.wav", 3)),
                    [{"source": "p0", "in": 0, "out": 6 * S}], sounds=[sound])
    steady, fading = loudness(output, 0.1, 0.9), loudness(output, 1.6, 1.9)
    assert steady > 1000 and fading < steady / 2
    assert loudness(output, 2.1, 3) < 50  # Only 2 s of the 3 s sound remain after the trim.


def test_sound_mix_keeps_the_original_volume(make_video, make_sound, loudness, tmp_path):
    path = make_video("plain.mp4", 6, 6)
    sound = {"source": "p1", "start": 3 * S, "length": 500_000, "volume": 0.5}
    output = render(tmp_path / "out.mp4", opened(path, make_sound("beep.wav")),
                    [{"source": "p0", "in": 0, "out": 6 * S}], sounds=[sound])
    assert loudness(output, 0.5, 2.5) == pytest.approx(loudness(path, 0.5, 2.5), rel=0.1)

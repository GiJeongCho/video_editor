"""Timeline edits: validation, the FFmpeg graph, and rendered results.

Covers joining clips from several files, reordering, mosaic, picture
overlays, and sound effects.
"""

from pathlib import Path

import pytest

from media import TIMEBASE as S, inspect_media
from timeline import build_graph, check_project, pixel_box, render_project

VIDEO = {"kind": "video", "duration": 6 * S, "limit": 6_500_000, "frame": 33_334,
         "width": 320, "height": 180, "audio": True, "video_index": 0, "audio_index": 1,
         "path": Path("clip.mp4")}
MUTE = {**VIDEO, "audio": False, "audio_index": None, "width": 640, "height": 360,
        "path": Path("mute.mp4")}
IMAGE = {"kind": "image", "width": 64, "height": 64, "video_index": 0, "path": Path("logo.png")}
SOUND = {"kind": "audio", "duration": 500_000, "audio_index": 0, "path": Path("pop.wav")}
SOURCES = {"v": VIDEO, "m": MUTE, "i": IMAGE, "s": SOUND}
BOX = {"x": 0.25, "y": 0.25, "w": 0.5, "h": 0.5}


def project(clips=None, overlays=(), sounds=()):
    return {"clips": clips or [{"source": "v", "in": 0, "out": 6 * S}],
            "overlays": list(overlays), "sounds": list(sounds)}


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


def test_clips_stop_with_the_video_and_drop_sub_frame_pieces():
    checked = check_project(project([{"source": "v", "in": 5 * S, "out": 6_500_000},
                                     {"source": "v", "in": 0, "out": 10_000}]), SOURCES)
    assert [(clip["in"], clip["out"]) for clip in checked["clips"]] == [(5 * S, 6 * S)]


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


def test_sounds_are_cut_to_their_file_and_the_edit():
    sounds = [{"source": "s", "start": 5_800_000, "length": 900_000, "volume": 0.5},
              {"source": "s", "start": 0, "length": 900_000, "volume": 2},
              {"source": "s", "start": 6 * S, "length": 100_000, "volume": 1}]
    checked = check_project(project(sounds=sounds), SOURCES)
    assert [(item["start"], item["length"]) for item in checked["sounds"]] == [
        (5_800_000, 200_000), (0, 500_000)]
    rejects(project(sounds=[{**sounds[0], "volume": 3}]), "효과음 크기")
    rejects(project(sounds=[{**sounds[0], "source": "v"}]), "쓸 수 없는 파일")


def test_graph_scales_other_sizes_and_fills_missing_sound_with_silence():
    checked = check_project(project([{"source": "v", "in": 0, "out": S},
                                     {"source": "m", "in": 0, "out": S}]), SOURCES)
    inputs, graph, video, audio = build_graph(checked)
    assert inputs[1] == ["-ss", "0.000000", "-t", "1.000000", "-i", "mute.mp4"]
    lines = graph.split(";\n")
    assert "scale" not in lines[0] and "scale=320:180" in lines[2]
    assert lines[3].startswith("anullsrc") and "concat=n=2:v=1:a=1" in lines[-1]
    assert (video, audio) == ("base", "abase")


def test_graph_without_any_sound_has_no_audio():
    checked = check_project(project([{"source": "m", "in": 0, "out": S}]), SOURCES)
    _, graph, _, audio = build_graph(checked)
    assert audio is None and "concat=n=1:v=1:a=0" in graph


def test_graph_times_overlays_and_mixes_sounds_without_normalizing():
    data = project(overlays=[{"type": "image", "source": "i", "start": S, "end": 2 * S, **BOX}],
                   sounds=[{"source": "s", "start": 1_500_000, "length": 500_000, "volume": 1}])
    inputs, graph, video, audio = build_graph(check_project(data, SOURCES))
    assert [arguments[-1] for arguments in inputs] == ["clip.mp4", "logo.png", "pop.wav"]
    assert "overlay=80:44:enable='between(t,1.000000,2.000000)'" in graph
    assert "adelay=delays=1500:all=1" in graph and "normalize=0" in graph
    assert (video, audio) == ("o0", "aout")


def test_round_mosaic_cuts_an_ellipse_only_while_it_shows():
    mosaic = {"type": "mosaic", "start": S, "end": 2 * S, "style": "pixel", "strength": 50,
              "shape": "ellipse", **BOX}
    _, graph, _, _ = build_graph(check_project(project(overlays=[mosaic]), SOURCES))
    assert "format=gbrap,geq=r='r(X,Y)'" in graph
    assert graph.count("enable='between(t,1.000000,2.000000)'") == 2  # The ellipse and the overlay.
    rejects(project(overlays=[{**mosaic, "shape": "star"}]), "모자이크 모양")
    plain = check_project(project(overlays=[{**mosaic, "shape": "rect"}]), SOURCES)
    assert "geq" not in build_graph(plain)[1]


def test_pixel_box_is_even_and_inside_the_frame():
    assert pixel_box({"x": 0.9, "y": 0.9, "w": 0.5, "h": 0.5}, 320, 180) == (288, 162, 32, 18)
    assert pixel_box({"x": 0, "y": 0, "w": 0.001, "h": 0.001}, 320, 180) == (0, 0, 2, 2)


def source(path):
    return {**inspect_media(path), "path": path}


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
    plain = source(make_video("plain.mp4", 6, 6))
    big = source(make_video("big_mute.mp4", 3, size="640x360"))
    output = tmp_path / "out.mp4"
    render_project({"clips": [{"source": plain, "in": 0, "out": 2 * S},
                              {"source": big, "in": 0, "out": 2 * S},
                              {"source": plain, "in": 4 * S, "out": 6 * S}],
                    "overlays": [], "sounds": []}, output)
    info = inspect_media(output)
    assert (info["width"], info["height"]) == (320, 180)
    result = streams(output)
    assert result["video"][1] == 180
    assert result["audio"][0] == pytest.approx(6.0, abs=1 / 30)


def test_render_reordered_clips_keep_the_right_frames(make_video, grab, tmp_path):
    path = make_video("plain.mp4", 6, 6)
    output = tmp_path / "out.mp4"
    render_project({"clips": [{"source": source(path), "in": 4 * S, "out": 5 * S},
                              {"source": source(path), "in": 0, "out": S}],
                    "overlays": [], "sounds": []}, output)
    first = grab(output, 0.0)
    assert difference(first, grab(path, 4.0)) * 3 < difference(first, grab(path, 0.0))
    second = grab(output, 1.0)
    assert difference(second, grab(path, 0.0)) * 3 < difference(second, grab(path, 4.0))


@pytest.mark.parametrize("style", ["pixel", "blur"])
def test_mosaic_changes_only_its_box_during_its_time(style, make_video, grab, tmp_path):
    path = make_video("plain.mp4", 6, 6)
    output = tmp_path / "out.mp4"
    mosaic = {"type": "mosaic", "start": S, "end": 2 * S, "style": style, "strength": 100, **BOX}
    render_project({"clips": [{"source": source(path), "in": 0, "out": 6 * S}],
                    "overlays": [mosaic], "sounds": []}, output)
    box, corner = (80, 46, 160, 88), (0, 0, 60, 40)
    during, original = grab(output, 1.5), grab(path, 1.5)
    assert difference(during, original, box) > 4 * difference(during, original, corner)
    after, original = grab(output, 3.0), grab(path, 3.0)
    assert difference(after, original, box) < 3


def test_round_mosaic_leaves_the_corners_of_its_box(make_video, grab, tmp_path):
    path = make_video("plain.mp4", 6, 6)
    output = tmp_path / "out.mp4"
    mosaic = {"type": "mosaic", "start": S, "end": 2 * S, "style": "pixel", "strength": 100,
              "shape": "ellipse", **BOX}  # Box 80,44 160x90.
    render_project({"clips": [{"source": source(path), "in": 0, "out": 6 * S}],
                    "overlays": [mosaic], "sounds": []}, output)
    during, original = grab(output, 1.5), grab(path, 1.5)
    centre, corner = (130, 74, 60, 30), (80, 44, 20, 10)
    assert difference(during, original, centre) > 4 * difference(during, original, corner)
    assert difference(during, original, corner) < 3


def test_picture_appears_in_its_box_during_its_time(make_video, make_picture, grab, tmp_path):
    path = make_video("plain.mp4", 6, 6)
    output = tmp_path / "out.mp4"
    picture = {"type": "image", "source": source(make_picture("red.png")), "start": S,
               "end": 2 * S, "x": 0, "y": 0, "w": 0.25, "h": 0.25}
    render_project({"clips": [{"source": source(path), "in": 0, "out": 6 * S}],
                    "overlays": [picture], "sounds": []}, output)
    pixel = (22 * 320 + 40) * 3
    red, green, blue = grab(output, 1.5)[pixel:pixel + 3]
    assert red > 200 and green < 60 and blue < 60
    assert difference(grab(output, 3.0), grab(path, 3.0), (0, 0, 80, 44)) < 3


def test_sound_plays_from_its_start(make_video, make_sound, loudness, streams, tmp_path):
    path = make_video("silent.mp4", 6)
    output = tmp_path / "out.mp4"
    sound = {"source": source(make_sound("beep.wav")), "start": 2 * S, "length": 500_000,
             "volume": 1.0}
    render_project({"clips": [{"source": source(path), "in": 0, "out": 6 * S}],
                    "overlays": [], "sounds": [sound]}, output)
    assert streams(output)["audio"][0] == pytest.approx(6.0, abs=0.05)
    assert loudness(output, 2.05, 2.45) > 1000  # A mono tone sits at -3 dB per stereo side.
    assert loudness(output, 0, 1.95) < 50
    assert loudness(output, 2.6, 5.9) < 50


def test_sound_mix_keeps_the_original_volume(make_video, make_sound, loudness, tmp_path):
    path = make_video("plain.mp4", 6, 6)
    output = tmp_path / "out.mp4"
    sound = {"source": source(make_sound("beep.wav")), "start": 3 * S, "length": 500_000,
             "volume": 0.5}
    render_project({"clips": [{"source": source(path), "in": 0, "out": 6 * S}],
                    "overlays": [], "sounds": [sound]}, output)
    assert loudness(output, 0.5, 2.5) == pytest.approx(loudness(path, 0.5, 2.5), rel=0.1)

"""Rendered effects: transitions (with handles), colour correction and LUTs,
vignette, flip/crop/zoom, Ken Burns, green screen video, moving pictures,
and blend modes.
"""

import subprocess

import pytest

import color
from media import TIMEBASE as S
from render import transition_lengths
from test_timeline import difference, mean_rgb, opened, render


CANVAS = {"width": 320, "height": 180, "fps": 30, "background": "#000000"}


def colour_clip(hex_color, seconds):
    return {"kind": "color", "color": hex_color, "in": 0, "out": seconds * S}


def test_transition_lengths_fit_both_clips():
    clips = [{"in": 0, "out": 2 * S, "transition": {"type": "fade", "duration": 3 * S}},
             {"in": 0, "out": S, "transition": {"type": "fade", "duration": S}},
             {"in": 0, "out": 4 * S, "transition": None},
             {"in": 0, "out": S}]
    # The 1 s clip gives its whole length to the first transition, none is left for the second.
    assert transition_lengths(clips) == [2 * S, 0, 0, 0]
    clips[0]["transition"]["duration"] = S
    assert transition_lengths(clips) == [S, S, 0, 0]  # Half a second of it for each.


def test_crossfade_keeps_the_length_and_mixes_the_cut(grab, streams, tmp_path):
    first = {**colour_clip("#ff0000", 2), "transition": {"type": "fade", "duration": S}}
    output = render(tmp_path / "out.mp4", {}, [first, colour_clip("#0000ff", 2)], canvas=CANVAS)
    assert streams(output)["video"] == (pytest.approx(4.0, abs=1 / 30), 120)
    red, _, blue = mean_rgb(grab(output, 2.0))  # Half way through [1.5, 2.5].
    assert red == pytest.approx(128, abs=25) and blue == pytest.approx(128, abs=25)
    assert mean_rgb(grab(output, 1.3))[0] > 230 and mean_rgb(grab(output, 2.7))[2] > 230


def test_transition_uses_frames_past_the_cut_or_holds(make_video, grab, streams, tmp_path):
    path = make_video("plain.mp4", 6, 6)
    fade = {"type": "fade", "duration": S}
    output = render(tmp_path / "out.mp4", opened(path),
                    [{"source": "p0", "in": 0, "out": 2 * S, "transition": fade},
                     {"source": "p0", "in": 4 * S, "out": 6 * S, "transition": fade},
                     {"source": "p0", "in": 0, "out": 2 * S}])
    result = streams(output)
    assert result["video"] == (pytest.approx(6.0, abs=1 / 30), 180)
    assert result["audio"][0] == pytest.approx(6.0, abs=0.05)
    # Just after the first window opens, the first clip plays on past its end.
    shown = grab(output, 1.55)
    assert difference(shown, grab(path, 1.55)) < difference(shown, grab(path, 4.55))


@pytest.mark.parametrize("kind", ["wipeleft", "fadeblack"])
def test_wipe_and_dip_to_black(kind, grab, tmp_path):
    first = {**colour_clip("#ff0000", 2), "transition": {"type": kind, "duration": S}}
    output = render(tmp_path / f"{kind}.mp4", {}, [first, colour_clip("#0000ff", 2)], canvas=CANVAS)
    frame = grab(output, 2.0)
    if kind == "wipeleft":  # Blue comes in from the right while red stays on the left.
        assert mean_rgb(frame, (0, 0, 100, 180))[0] > 200 and mean_rgb(frame, (220, 0, 100, 180))[2] > 200
    else:  # Dark in the middle of the dip.
        assert sum(mean_rgb(frame)) < 200


def test_grade_applies_the_same_colour_as_the_preview(make_picture, grab, tmp_path):
    sources = opened(make_picture("gray.png", "0x808080", "320x180"))
    grade = {"exposure": 40, "contrast": 20, "temperature": 50}
    output = render(tmp_path / "out.mp4", sources,
                    [{"kind": "image", "source": "p0", "in": 0, "out": S, "grade": grade}])
    full = {"saturation": 0, "tint": 0, "highlights": 0, "shadows": 0, "preset": "none", **grade}
    expected = [round(value * 255) for value in color.grade_color(128 / 255, 128 / 255, 128 / 255, full)]
    assert mean_rgb(grab(output, 0.5)) == pytest.approx(expected, abs=6)


def test_vignette_darkens_the_corners(make_picture, grab, tmp_path):
    sources = opened(make_picture("white_bg.png", "white", "320x180"))
    output = render(tmp_path / "out.mp4", sources,
                    [{"kind": "image", "source": "p0", "in": 0, "out": S, "grade": {"vignette": 100}}])
    frame = grab(output, 0.5)
    assert mean_rgb(frame, (150, 80, 20, 20))[0] > 240
    corner = mean_rgb(frame, (0, 0, 8, 8))[0]
    assert corner == pytest.approx(255 * (1 - color.vignette_alpha(0.01, 0.02, 100)), abs=15)


@pytest.fixture
def halves(tools, media_folder):
    """A picture: red on the left half, blue on the right."""
    path = media_folder / "halves.png"
    if not path.exists():
        subprocess.run([tools.ffmpeg, "-v", "error", "-f", "lavfi", "-i", "color=red:s=160x180",
                        "-f", "lavfi", "-i", "color=blue:s=160x180", "-filter_complex", "hstack",
                        "-frames:v", "1", str(path)], check=True)
    return path


def test_flip_crop_and_zoom(halves, grab, tmp_path):
    sources = opened(halves)
    flipped = {"kind": "image", "source": "p0", "in": 0, "out": S, "transform": {"flipH": True}}
    cropped = {"kind": "image", "source": "p0", "in": 0, "out": S, "fit": "fill",
               "transform": {"crop": {"l": 0.5, "t": 0, "r": 0, "b": 0}}}
    zoomed = {"kind": "image", "source": "p0", "in": 0, "out": S,
              "transform": {"zoom": 2, "panX": -1, "panY": 0}}
    output = render(tmp_path / "out.mp4", sources, [flipped, cropped, zoomed])
    assert mean_rgb(grab(output, 0.5), (10, 60, 40, 40))[2] > 200  # Blue on the left after the flip.
    assert mean_rgb(grab(output, 1.5), (10, 60, 40, 40))[2] > 200  # Only the right half remains.
    assert mean_rgb(grab(output, 2.5), (260, 60, 40, 40))[0] > 200  # Zoomed into the left: red fills.


def test_ken_burns_moves_over_the_picture(halves, grab, tmp_path):
    burns = {"from": {"zoom": 1, "x": 0, "y": 0}, "to": {"zoom": 2, "x": 1, "y": 0}}
    output = render(tmp_path / "out.mp4", opened(halves),
                    [{"kind": "image", "source": "p0", "in": 0, "out": 2 * S, "kenBurns": burns}])
    assert mean_rgb(grab(output, 0.0), (10, 60, 40, 40))[0] > 200  # Starts showing both halves.
    assert mean_rgb(grab(output, 1.95), (10, 60, 40, 40))[2] > 200  # Ends inside the blue half.


def test_green_screen_video_and_moving_picture(make_video, make_picture, tools, media_folder, grab,
                                               tmp_path):
    green = media_folder / "green.mp4"
    if not green.exists():
        subprocess.run([tools.ffmpeg, "-v", "error", "-f", "lavfi", "-i", "color=0x00ff00:s=160x90:d=3",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", str(green)], check=True)
    base = make_video("plain.mp4", 6, 6)
    sources = opened(base, green, make_picture("red.png"), make_picture("gray_bg.png", "gray", "320x180"))
    keyed = {"type": "video", "source": "p1", "start": 0, "end": 2 * S, "x": 0, "y": 0, "w": 0.5,
             "h": 0.5, "chroma": {"color": "#00ff00", "similarity": 30, "blend": 5}}
    plain = {**keyed, "start": 2 * S, "end": 3 * S, "chroma": None}
    moving = {"type": "image", "source": "p2", "start": 3 * S, "end": 5 * S, "x": 0, "y": 0.5,
              "w": 0.2, "h": 0.2, "keys": [{"t": 0, "x": 0, "y": 0.5, "w": 0.2, "h": 0.2},
                                           {"t": 2 * S, "x": 0.8, "y": 0.5, "w": 0.2, "h": 0.2}]}
    output = render(tmp_path / "out.mp4", sources,
                    [{"source": "p0", "in": 0, "out": 3 * S},
                     {"kind": "image", "source": "p3", "in": 0, "out": 3 * S}], [keyed, plain, moving])
    assert difference(grab(output, 1.0), grab(base, 1.0), (10, 10, 60, 60)) < 12  # Keyed out.
    assert mean_rgb(grab(output, 2.5), (10, 10, 60, 60))[1] > 200  # Not keyed: green.
    mid = grab(output, 4.0)  # Half way over the gray picture: x = 0.4 of 320 px.
    assert mean_rgb(mid, (136, 100, 24, 24))[0] > 200 and mean_rgb(mid, (10, 100, 24, 24))[0] < 200


def test_blend_modes_leave_neutral_colours_alone(make_video, make_picture, grab, tmp_path):
    base = make_video("plain.mp4", 6, 6)
    sources = opened(base, make_picture("white.png", "white"), make_picture("black.png", "black"))
    box = {"x": 0, "y": 0, "w": 0.5, "h": 0.5, "start": 0, "end": 2 * S}
    output = render(tmp_path / "out.mp4", sources, [{"source": "p0", "in": 0, "out": 6 * S}],
                    [{"type": "image", "source": "p1", "blend": "multiply", **box},
                     {"type": "image", "source": "p2", "blend": "screen", **box}])
    assert difference(grab(output, 1.0), grab(base, 1.0), (10, 10, 140, 70)) < 6


def test_user_lut_file(make_picture, grab, tmp_path):
    lut = tmp_path / "invert.cube"
    rows = [f"{1 - r} {1 - g} {1 - b}" for b in range(2) for g in range(2) for r in range(2)]
    lut.write_text("LUT_3D_SIZE 2\n" + "\n".join(rows) + "\n", encoding="utf-8")
    sources = opened(make_picture("red.png"), lut)
    assert sources["p1"]["kind"] == "lut" and sources["p1"]["size"] == 2
    output = render(tmp_path / "out.mp4", sources,
                    [{"kind": "image", "source": "p0", "in": 0, "out": S, "grade": {"lut": "p1"}}])
    red, green, blue = mean_rgb(grab(output, 0.5), (10, 10, 40, 40), 64)
    assert red < 60 and green > 200 and blue > 200  # Cyan, the inverse of red.

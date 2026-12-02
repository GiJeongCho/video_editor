"""The preview draws effects as the export renders them: every transition,
colour correction, transforms, Ken Burns, moving pictures, colour key, and
blend modes. Each test builds an edit in the page, then compares preview
pixels with the exported frame at the same times.
"""

import json
import shutil

import pytest

from pages import jump, preview, region_difference, settle, wait_status

pytest.importorskip("playwright.sync_api")
S = 1_000_000
CANVAS = {"width": 320, "height": 180, "fps": 30, "background": "#000000"}
TRANSITIONS = ["fade", "fadeblack", "fadewhite", "wipeleft", "wiperight", "wipeup", "wipedown",
               "slideleft", "slideright", "circleopen", "circleclose"]


def build(page, script, argument=None):
    """Run `script(model, state, argument)` in the page as one edit, then redraw."""
    page.evaluate(f"""argument => {{
        const model = window.__editorModel, state = window.__editor.state;
        model.change(() => {{ ({script})(model, state, argument); }});
    }}""", argument)


def export(page, tmp_path, name):
    page.click("#export")
    wait_status(page, "저장했습니다")
    return tmp_path / name


def compare(page, output, grab, times, limit=8, box=(0, 0, 320, 180)):
    shots = {}
    for at in times:
        jump(page, at)
        shots[at] = preview(page)
    differences = {}
    for at, (width, height, shown) in shots.items():
        assert (width, height) == (320, 180)
        differences[at] = region_difference(shown, grab(output, at), width, box)
    assert max(differences.values()) < limit, differences


@pytest.fixture
def clip_path(make_video, tmp_path):
    path = tmp_path / "clip.mp4"
    shutil.copy(make_video("plain.mp4", 6, 6), path)
    return path


def test_every_transition_matches_the_export(editor, clip_path, grab, tmp_path):
    page = editor(clip_path)
    build(page, """(model, state, args) => {
        state.canvas = args.canvas;
        state.clips = [];
        args.types.forEach((type, i) => {
            state.clips.push(model.newClip("color", {color: i % 2 ? "#2050e0" : "#e04020", out: 2000000,
                                                    transition: {type, duration: 1000000}}));
        });
        state.clips.push(model.newClip("video", {source: Object.keys(state.sources)[0], out: 2000000}));
    }""", {"canvas": CANVAS, "types": TRANSITIONS})
    output = export(page, tmp_path, "clip-편집.mp4")
    # Each cut sits at 2 s steps; check a quarter and three quarters into each window.
    times = [2 * (k + 1) + offset for k in range(len(TRANSITIONS)) for offset in (-0.25, 0.25)]
    compare(page, output, grab, times, limit=10)


def test_transition_between_video_clips_uses_both_players(editor, clip_path, grab, tmp_path):
    page = editor(clip_path)
    build(page, """(model, state) => {
        const source = state.clips[0].source;
        state.clips = [model.newClip("video", {source, in: 0, out: 2000000, transition: {type: "fade", duration: 1000000}}),
                       model.newClip("video", {source, in: 4000000, out: 6000000})];
    }""")
    output = export(page, tmp_path, "clip-편집.mp4")
    compare(page, output, grab, [1.6, 2.0, 2.4], limit=8)


def test_grade_transform_and_vignette_match(editor, clip_path, grab, tmp_path):
    page = editor(clip_path)
    build(page, """(model, state) => {
        const clip = state.clips[0];
        Object.assign(clip.grade, {exposure: 30, contrast: 25, saturation: -40, temperature: 40, vignette: 60});
        Object.assign(clip.transform, {flipH: true, zoom: 1.5, panX: 0.5, panY: -0.5});
        clip.transform.crop.t = 0.1;
        clip.fit = "fill";
    }""")
    output = export(page, tmp_path, "clip-편집.mp4")
    compare(page, output, grab, [1.0, 3.0], limit=12)


def test_preset_rotation_and_blurred_fill_match(editor, clip_path, grab, tmp_path):
    page = editor(clip_path)
    build(page, """(model, state, canvas) => {
        state.canvas = canvas;
        const clip = state.clips[0];
        clip.grade.preset = "cinematic";
        clip.transform.rotate = 90;
        clip.fit = "blur";
    }""", {**CANVAS, "background": "#102030"})
    output = export(page, tmp_path, "clip-편집.mp4")
    compare(page, output, grab, [1.0], limit=14, box=(110, 20, 100, 140))  # The picture itself.
    compare(page, output, grab, [1.0], limit=20, box=(0, 0, 60, 180))  # The blurred fill.


def test_ken_burns_picture_clip(editor, clip_path, make_picture, grab, tmp_path):
    page = editor(clip_path)
    page.route("**/api/browse", lambda route: route.fulfill(json={"path": str(make_picture("photo.png", "orange", "640x360"))}))
    page.click("#add-image")
    page.wait_for_function("window.__editor.state.overlays.length === 1")
    build(page, """(model, state) => {
        const picture = state.overlays.pop().source;
        state.clips.push(model.newClip("image", {source: picture, out: 2000000,
            kenBurns: {from: {zoom: 1, x: 0, y: 0}, to: {zoom: 1.6, x: 1, y: -1}}}));
        state.clips[0].out = 1000000;
    }""")
    output = export(page, tmp_path, "clip-편집.mp4")
    compare(page, output, grab, [1.2, 2.0, 2.8], limit=10)


def test_moving_mosaic_and_picture_follow_their_keyframes(editor, clip_path, make_picture, grab, tmp_path):
    page = editor(clip_path)
    page.route("**/api/browse", lambda route: route.fulfill(json={"path": str(make_picture("red.png"))}))
    page.click("#add-image")
    page.wait_for_function("window.__editor.state.overlays.length === 1")
    build(page, """(model, state) => {
        const picture = state.overlays[0];
        Object.assign(picture, {start: 0, end: 4000000, ease: true,
            keys: [{t: 0, x: 0, y: 0, w: 0.2, h: 0.3}, {t: 4000000, x: 0.7, y: 0.6, w: 0.3, h: 0.4}]});
        state.overlays.push(model.newOverlay("mosaic", {start: 1000000, end: 5000000, style: "pixel", strength: 60,
            keys: [{t: 0, x: 0.5, y: 0.1, w: 0.3, h: 0.3}, {t: 4000000, x: 0.1, y: 0.6, w: 0.3, h: 0.3}]}));
    }""")
    output = export(page, tmp_path, "clip-편집.mp4")
    compare(page, output, grab, [0.5, 2.0, 3.5, 4.5], limit=10)


def test_chroma_key_video_and_blend_modes(editor, clip_path, tools, media_folder, make_picture, grab, tmp_path):
    import subprocess
    green = media_folder / "green_box.mp4"
    if not green.exists():
        subprocess.run([tools.ffmpeg, "-v", "error", "-f", "lavfi", "-i", "color=0x00ff00:s=160x90:d=4",
                        "-f", "lavfi", "-i", "color=0xd02020:s=60x40:d=4",
                        "-filter_complex", "[0][1]overlay=50:25", "-c:v", "libx264", "-pix_fmt", "yuv420p",
                        str(green)], check=True)
    page = editor(clip_path)
    page.route("**/api/browse", lambda route: route.fulfill(json={"path": str(green)}))
    page.click("#add-pip")
    page.wait_for_function("window.__editor.state.overlays.length === 1")
    page.unroute("**/api/browse")
    page.route("**/api/browse", lambda route: route.fulfill(json={"path": str(make_picture("half_gray.png", "0x808080", "64x64"))}))
    page.click("#add-image")
    page.wait_for_function("window.__editor.state.overlays.length === 2")
    build(page, """(model, state) => {
        const [video, picture] = state.overlays;
        Object.assign(video, {start: 0, end: 3000000, x: 0, y: 0, w: 0.5, h: 0.5,
                              chroma: {color: "#00ff00", similarity: 30, blend: 10}});
        Object.assign(picture, {start: 0, end: 3000000, x: 0.5, y: 0.5, w: 0.5, h: 0.5, blend: "multiply"});
    }""")
    output = export(page, tmp_path, "clip-편집.mp4")
    compare(page, output, grab, [1.0, 2.0], limit=10)

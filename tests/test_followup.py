"""Regressions across subtitle, audio, and export workflows."""

import json
import shutil
import struct
import subprocess

from pages import jump, preview, region_difference, wait_status
from test_web_editor import export, open_path, wait_for

S = 1_000_000


def test_caption_track_roundtrip_and_export(editor, make_video, grab, tmp_path):
    source = tmp_path / "caption.mp4"
    shutil.copy(make_video("plain.mp4", 6, 6), source)
    page = editor(source)
    page.get_by_role("button", name="자막", exact=True).click()
    page.locator('#resources input[type="file"]').set_input_files({
        "name": "자막.srt", "mimeType": "text/plain",
        "buffer": ("1\n00:00:01,000 --> 00:00:04,000\n첫 자막\n\n"
                   "2\n00:00:02,000 --> 00:00:03,000\n둘째 자막\n").encode(),
    })
    wait_status(page, "자막 2개")
    assert page.locator("#lane-captions .item").count() == 2
    page.locator("#label-effects .track-toggle").first.click()
    page.locator("#lane-captions .item").first.click()
    page.locator("#inspector textarea").fill("첫 줄\n두 번째 줄")
    page.locator("#inspector textarea").blur()
    page.get_by_text("자막 트랙 스타일", exact=True).click()
    page.locator('#inspector select[name="position"]').select_option("middle")
    with page.expect_download() as download:
        page.get_by_role("button", name="VTT 저장").click()
    download.value.save_as(tmp_path / "captions.vtt")
    assert "첫 줄\n두 번째 줄" in (tmp_path / "captions.vtt").read_text(encoding="utf-8")

    page.click("#export")
    wait_status(page, "저장했습니다")
    output = source.with_name("caption-편집.mp4")
    for second in (0.5, 1.5, 2.5, 3.5, 4.5):
        jump(page, second)
        width, height, shown = preview(page)
        assert region_difference(shown, grab(output, second), width, (0, 0, width, height)) < 10, second
        is_caption = page.evaluate("window.__editor.lastFrame().layers.length")
        assert is_caption == (1 <= second < 4)
        if is_caption:
            original = grab(source, second)
            rendered = grab(output, second)
            box = (width // 4, height // 4, width // 2, height // 2)
            assert region_difference(original, rendered, width, box) > 0.8, second
    page.locator("#label-captions .track-toggle").click()
    jump(page, 1.5)
    preview(page)
    assert page.evaluate("window.__editor.lastFrame().layers.length") == 0


def test_auto_captions_are_editable_even_if_job_finished_before_polling(editor, make_video):
    page = editor(make_video("plain.mp4", 6, 6))
    page.route("**/api/captions", lambda route: route.fulfill(json={
        "id": "quick-captions", "kind": "captions", "title": "자동 자막", "state": "done",
        "progress": 1, "elapsed": 0, "eta": None, "error": None,
        "result": {"items": [{"start": S, "end": 2 * S, "text": "자동 인식"}]},
    }))
    page.get_by_role("button", name="자막", exact=True).click()
    page.get_by_role("button", name="자동 자막", exact=True).click()
    wait_status(page, "자동 자막 1개")
    assert page.locator("#lane-captions .item").inner_text() == "자동 인식"
    page.click("#undo")
    assert page.locator("#lane-captions .item").count() == 0


def test_silence_candidates_are_reviewed_and_undoable(editor, make_video, tmp_path):
    source = tmp_path / "pauses.mp4"
    shutil.copy(make_video("silence_test.mp4", 6, 2), source)
    page = editor(source)
    page.get_by_role("button", name="오디오", exact=True).click()
    page.get_by_role("button", name="무음 구간 찾기").click()
    wait_status(page, "무음 구간 1개")
    selected = page.locator(".silence-list input")
    selected.uncheck()
    apply = page.get_by_role("button", name="선택 구간 삭제")
    assert not apply.is_enabled()
    selected.check()
    apply.click()
    wait_status(page, "무음 구간을 적용했습니다")
    assert 1.9 * S < page.evaluate("window.__editor.state.clips[0].out") < 2.1 * S
    page.click("#undo")
    assert page.evaluate("window.__editor.state.clips[0].out") == 6 * S
    page.get_by_role("button", name="처리된 소리 미리 듣기").click()
    wait_status(page, "처리된 소리를 재생할 수 있습니다")
    page.wait_for_function("document.querySelector('#resources audio')?.duration > 3")


def test_recorded_voice_is_added_at_the_playhead(editor, make_video):
    page = editor(make_video("plain.mp4", 6, 6))
    page.evaluate("""() => {
      navigator.mediaDevices.getUserMedia = async () => {
        const context = new AudioContext();
        const output = context.createMediaStreamDestination();
        const tone = context.createOscillator();
        tone.connect(output);
        tone.start();
        await context.resume();
        return output.stream;
      };
    }""")
    jump(page, 1.5)
    page.get_by_role("button", name="오디오", exact=True).click()
    page.get_by_role("button", name="내레이션 녹음").click()
    wait_status(page, "내레이션 녹음 중")
    page.wait_for_timeout(350)  # Capture audio frames before stopping the browser recorder.
    page.get_by_role("button", name="녹음 중지").click()
    wait_status(page, "내레이션을 소리 트랙에 넣었습니다")
    assert page.evaluate("window.__editor.state.sounds[0].start") == 1.5 * S
    assert page.evaluate("window.__editor.state.sounds[0].length") > 0


def test_ducking_uses_the_dialogue_and_recovers_during_silence(call, make_video, make_sound, tmp_path, tools):
    source = tmp_path / "voice.mp4"
    shutil.copy(make_video("duck_voice.mp4", 6, 2), source)
    voice = open_path(call, source, "video")
    music = open_path(call, make_sound("duck_bed.wav", 6), "audio")
    project = {"clips": [{"source": voice["id"], "in": 0, "out": 6 * S, "denoise": 15}],
               "sounds": [{"source": music["id"], "start": 0, "length": 6 * S, "volume": 1, "duck": True}]}
    job = wait_for(call, export(call, project))
    assert job["state"] == "done", job
    result = subprocess.run([tools.ffmpeg, "-v", "error", "-i", job["result"]["path"], "-af",
                             "bandpass=f=1000:width_type=h:w=40", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"],
                            capture_output=True, check=True)
    audio = memoryview(result.stdout).cast("h")

    def rms(a, b):
        segment = audio[a * 8000:b * 8000]
        return (sum(value * value for value in segment) / len(segment)) ** 0.5

    assert rms(1, 2) < rms(4, 5) * 0.7


def test_export_dialog_renders_webm_at_custom_size_and_fps(editor, make_video, tools, tmp_path):
    source = tmp_path / "formats.mp4"
    shutil.copy(make_video("plain.mp4", 6, 6), source)
    page = editor(source)
    page.click("#export-options")
    page.select_option("#export-preset", "shorts")
    assert page.input_value("#export-height") == "1920"
    page.select_option("#export-format", "webm")
    page.fill("#export-width", "180")
    page.fill("#export-height", "320")
    page.select_option("#export-fps", "24")
    assert page.locator("#export-encoder").is_disabled()
    page.locator("#export-form button[type=submit]").click()
    wait_status(page, "저장했습니다")
    output = source.with_name("formats-편집.webm")
    assert output.is_file()
    probe = subprocess.run([tools.ffprobe, "-v", "error", "-show_streams", "-of", "json", str(output)],
                           capture_output=True, check=True)
    video, audio = json.loads(probe.stdout)["streams"]
    assert (video["codec_name"], video["width"], video["height"], video["r_frame_rate"]) == ("vp9", 180, 320, "24/1")
    assert audio["codec_name"] == "opus"


def test_repeated_mid_clip_fades_match_preview_and_export(editor, make_video, grab, tmp_path):
    source = tmp_path / "fades.mp4"
    shutil.copy(make_video("plain.mp4", 6, 6), source)
    page = editor(source)
    jump(page, 1)
    page.click("#fade-out")
    jump(page, 2)
    page.click("#mark-in")
    jump(page, 3)
    page.click("#mark-out")
    page.click("#fade-in")
    jump(page, 4.01)
    page.click("#mark-in")
    jump(page, 4.12)
    page.click("#mark-out")
    page.click("#fade-out")
    assert page.locator("#lane-video .clip").count() == 1
    assert page.locator("#lane-effects .fade").count() == 3
    page.click("#export")
    wait_status(page, "저장했습니다")
    output = source.with_name("fades-편집.mp4")
    samples = [(0.5, 1), (1.5, 0.5), (2.0, 0), (2.5, 0.5), (3.5, 1),
               (4.033333, 1 - 23_333 / 110_000), (4.5, 1)]
    for second, brightness in samples:
        jump(page, second)
        width, height, shown = preview(page)
        assert page.evaluate("window.__editor.lastFrame().brightness") == brightness
        box = (0, 0, width, height)
        assert region_difference(shown, grab(output, second), width, box) < 9, second


def test_saved_thumbnail_uses_the_selected_edited_frame(editor, make_video, tools, tmp_path):
    source = tmp_path / "thumb.mp4"
    shutil.copy(make_video("plain.mp4", 6, 6), source)
    page = editor(source)
    jump(page, 1)
    page.click("#fade-out")
    jump(page, 1.5)
    width, height, expected = preview(page)
    page.click("#thumbnail")
    page.click("#thumbnail-set")
    page.locator("#thumbnail-dialog form button").click()
    assert "00:01.50" in page.locator(".thumbnail-marker").get_attribute("title")

    project = tmp_path / "thumb.vedit"
    page.route("**/api/project/save", lambda route: route.continue_(
        post_data=json.dumps({**route.request.post_data_json, "path": str(project)})))
    page.click("#save-project")
    wait_status(page, "프로젝트를 저장했습니다")
    saved = json.loads(project.read_text(encoding="utf-8"))
    assert saved["thumbnail"] == 1_500_000 and saved["overlays"][0]["type"] == "fade"
    page.route("**/api/project/open", lambda route: route.continue_(post_data=json.dumps({"path": str(project)})))
    page.click("#open-project")
    wait_status(page, "thumb.vedit을(를) 열었습니다")
    jump(page, 4)
    page.click("#thumbnail")
    with page.expect_download(timeout=10_000) as download:
        page.click("#thumbnail-download")
    png = tmp_path / download.value.suggested_filename
    download.value.save_as(png)
    assert struct.unpack(">II", png.read_bytes()[16:24]) == (1280, 720)
    actual = subprocess.run([tools.ffmpeg, "-v", "error", "-i", str(png), "-vf", f"scale={width}:{height}",
                             "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                            capture_output=True, check=True).stdout
    assert region_difference(expected, actual, width, (0, 0, width, height)) < 8
    page.locator("#thumbnail-dialog form button").click()
    jump(page, 0)
    page.click("#mark-in")
    jump(page, 0.5)
    page.click("#mark-out")
    page.click("#delete-range")
    assert "00:01.00" in page.locator(".thumbnail-marker").get_attribute("title")
    page.click("#undo")
    assert "00:01.50" in page.locator(".thumbnail-marker").get_attribute("title")

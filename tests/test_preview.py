"""The editor page in a real browser: playback, timeline edits, overlays, export.

Bug 4: deleted ranges were skipped only on `timeupdate` (about every 250 ms),
so the start of each deleted range played. The preview now waits at the next
clip in a second player, so no deleted frame is drawn. Needs Playwright and an
installed Chrome or Edge; skipped otherwise.
"""

import json
import shutil

import pytest

from media import inspect_media

sync_api = pytest.importorskip("playwright.sync_api")

# Frame-aligned (30 fps) cut starts that fall between the 250 ms timeupdate
# ticks; starts on those ticks would hide the old bug.
CUTS = [(1.1, 1.6), (2.6, 3.1), (4.1, 4.6)]
KEPT_FRAMES = 135  # 6 s at 30 fps minus three 0.5 s cuts.



@pytest.fixture(scope="module")
def browser():
    with sync_api.sync_playwright() as playwright:
        for channel in ("chrome", "msedge"):  # Branded builds play H.264.
            try:
                launched = playwright.chromium.launch(
                    channel=channel, args=["--autoplay-policy=no-user-gesture-required"])
                break
            except sync_api.Error:
                continue
        else:
            pytest.skip("Chrome or Edge is not installed")
        yield launched
        launched.close()


@pytest.fixture
def editor(server, browser):
    """Return open(path) -> page with that video loaded; fails on page errors."""
    pages, errors = [], []

    def open_video(path):
        page = browser.new_page(viewport={"width": 1400, "height": 900})
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(f"http://127.0.0.1:{server.server_port}/")
        page.fill("#path", str(path))
        page.click("#open-path")  # Waits until the page has checked FFmpeg.
        page.wait_for_function("document.getElementById('video').readyState >= 2")
        pages.append(page)
        return page

    yield open_video
    for page in pages:
        page.close()
    assert not errors, f"errors on the page: {errors}"


def jump(page, seconds):
    page.fill("#jump", str(seconds))
    page.press("#jump", "Enter")


def settle(page):
    """Wait until the preview shows the picture for the playhead."""
    page.wait_for_function("window.__editor.settled()", timeout=10_000)


def preview(page):
    """The preview picture as RGB bytes at its drawn size: (width, height, bytes)."""
    settle(page)
    shot = page.evaluate("() => window.__editor.pixels(0, 0, 1, 1)")
    return shot["width"], shot["height"], bytes(shot["rgb"])


def region_difference(first, second, width, box):
    """Mean absolute RGB difference of two frames over a pixel box (x, y, w, h)."""
    x, y, w, h = box
    total = count = 0
    for row in range(y, y + h):
        start = (row * width + x) * 3
        for a, b in zip(first[start:start + w * 3], second[start:start + w * 3]):
            total += abs(a - b)
            count += 1
    return total / count


def clip_count(page):
    return page.locator("#lane-video .item").count()


def test_playback_skips_deleted_ranges_within_a_frame(editor, make_video):  # Bug 4
    page = editor(make_video("plain.mp4", 6, 6))
    for start, end in reversed(CUTS):  # Later ranges first, so earlier times stay put.
        jump(page, start)
        page.keyboard.press("i")
        jump(page, end)
        page.keyboard.press("o")
        page.click("#delete-range")
    assert clip_count(page) == 4
    assert page.inner_text("#time").endswith("00:04.50")

    jump(page, 0)
    settle(page)
    page.evaluate("window.__editor.drawn.length = 0")
    page.click("#play")
    page.wait_for_function("document.getElementById('play').textContent === '▶'", timeout=30_000)
    shown = sorted({round(time, 4) for _, time in page.evaluate("window.__editor.drawn")})
    leaked = [time for time in shown if any(start - 0.001 < time < end - 0.001 for start, end in CUTS)]
    assert not leaked, f"frames drawn inside deleted ranges: {leaked}"
    # Waiting at the next clip must not hide kept frames; allow a few dropped by the browser.
    assert len(shown) >= KEPT_FRAMES - 5


def test_split_delete_undo_and_redo(editor, make_video):
    page = editor(make_video("plain.mp4", 6, 6))
    jump(page, 2)
    page.keyboard.press("s")
    assert clip_count(page) == 2
    page.locator("#lane-video .item").nth(1).click()
    page.keyboard.press("Delete")
    assert (clip_count(page), page.inner_text("#time")) == (1, "00:02.00 / 00:02.00")
    page.keyboard.press("Control+z")
    assert clip_count(page) == 2 and page.inner_text("#time").endswith("00:06.00")
    page.keyboard.press("Control+y")
    assert clip_count(page) == 1 and page.inner_text("#time").endswith("00:02.00")


def test_copy_and_paste_a_clip_elsewhere(editor, make_video):
    page = editor(make_video("plain.mp4", 6, 6))
    jump(page, 2)
    page.keyboard.press("s")
    page.locator("#lane-video .item").first.click(position={"x": 5, "y": 10})
    page.keyboard.press("Control+c")
    jump(page, 6)
    page.keyboard.press("Control+v")
    assert clip_count(page) == 3
    assert page.inner_text("#time") == "00:08.00 / 00:08.00"


def stage_point(page, x, y):
    """Page coordinates of a point given as fractions of the preview picture."""
    box = page.locator("#stage").bounding_box()
    return box["x"] + x * box["width"], box["y"] + y * box["height"]


def draw(page, x0, y0, x1, y1):
    page.mouse.move(*stage_point(page, x0, y0))
    page.mouse.down()
    page.mouse.move(*stage_point(page, x1, y1), steps=5)
    page.mouse.up()


def test_mosaic_covers_the_part_drawn_on_the_preview(editor, make_video):
    page = editor(make_video("plain.mp4", 6, 6))
    jump(page, 1)
    page.click("#add-mosaic")
    assert page.locator("#layer .overlay").count() == 0  # Waits for the part to cover.
    draw(page, 0.4, 0.35, 0.6, 0.65)
    box = page.locator("#layer .overlay")
    assert box.is_visible() and page.locator("#lane-effects .item").count() == 1
    stage, placed = page.locator("#stage").bounding_box(), box.bounding_box()
    assert placed["x"] == pytest.approx(stage["x"] + 0.4 * stage["width"], abs=2)
    assert placed["width"] == pytest.approx(0.2 * stage["width"], abs=2)
    assert placed["height"] == pytest.approx(0.3 * stage["height"], abs=2)
    # The preview draws the covered picture in coarse blocks: 64x54 px in 5 px blocks.
    settle(page)
    page.wait_for_function("() => window.__editor.lastFrame().layers.length === 1")
    layer = page.evaluate("() => window.__editor.lastFrame().layers[0]")
    assert (layer["type"], layer["cols"], layer["rows"]) == ("mosaic", 12, 10)
    width, height, picture = preview(page)
    x0, y0 = round(0.4 * width) + 2, round(0.35 * height) + 2
    row = picture[(y0 * width + x0) * 3:(y0 * width + x0 + 40) * 3]
    pixels = [tuple(row[i:i + 3]) for i in range(0, len(row), 3)]
    assert sum(a == b for a, b in zip(pixels, pixels[1:])) >= 30  # Mostly equal neighbours.
    before = box.bounding_box()
    page.mouse.move(before["x"] + 10, before["y"] + 10)
    page.mouse.down()
    page.mouse.move(before["x"] + 60, before["y"] + 30, steps=5)
    page.mouse.up()
    after = box.bounding_box()
    assert after["x"] == pytest.approx(before["x"] + 50, abs=2)
    jump(page, 5)
    assert not box.is_visible()
    jump(page, 2)
    assert box.is_visible()
    page.keyboard.press("Control+z")  # Undo the drag only.
    assert box.bounding_box()["x"] == pytest.approx(before["x"], abs=2)


def test_mosaic_click_places_a_square_round_option_and_escape(editor, make_video, tmp_path):
    shutil.copy(make_video("plain.mp4", 6, 6), tmp_path / "clip.mp4")
    page = editor(tmp_path / "clip.mp4")
    page.click("#add-mosaic")
    page.keyboard.press("Escape")
    page.mouse.click(*stage_point(page, 0.3, 0.5))
    assert page.locator("#layer .overlay").count() == 0  # Escape ended drawing.

    page.click("#add-mosaic")
    page.mouse.click(*stage_point(page, 0.3, 0.5))
    box = page.locator("#layer .overlay").bounding_box()
    assert box["width"] == pytest.approx(box["height"], abs=2)  # Square on screen.
    assert box["x"] + box["width"] / 2 == pytest.approx(stage_point(page, 0.3, 0.5)[0], abs=2)
    page.select_option("#inspector select[name=shape]", "ellipse")
    radius = page.locator("#layer .overlay").evaluate("element => getComputedStyle(element).borderTopLeftRadius")
    assert radius == "50%"
    page.wait_for_function("() => window.__editor.lastFrame().layers[0]?.ellipse === true")

    page.click("#add-mosaic")  # A second part to cover.
    draw(page, 0.7, 0.1, 0.9, 0.3)
    assert page.locator("#layer .overlay").count() == 2

    sent = []

    def record(route):
        sent.append(json.loads(route.request.post_data))
        route.continue_()

    page.route("**/api/export", record)
    page.click("#export")
    wait_status(page, "저장했습니다")
    assert [item["shape"] for item in sent[0]["project"]["overlays"]] == ["ellipse", "rect"]


def blank_page(browser, server, errors):
    page = browser.new_page(viewport={"width": 1400, "height": 900})
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(f"http://127.0.0.1:{server.server_port}/")
    page.wait_for_selector("#open-project-empty:enabled")
    return page


def wait_status(page, start):
    page.wait_for_function(f"document.getElementById('status').textContent.startsWith({json.dumps(start)})",
                           timeout=30_000)


def test_save_reopen_and_relink_a_moved_video(server, editor, browser, make_video, tmp_path):
    folder = tmp_path / "work"
    folder.mkdir()
    shutil.copy(make_video("plain.mp4", 6, 6), folder / "clip.mp4")
    page = editor(folder / "clip.mp4")
    jump(page, 2)
    page.keyboard.press("s")
    page.click("#add-text")
    page.fill("#inspector input[type=text]", "제목")
    page.press("#inspector input[type=text]", "Enter")
    assert "저장 안 됨" in page.inner_text("#filename")

    project_file = folder / "편집.vedit"

    def save_here(route):  # Answer the save dialog: the page sends no path for a new project.
        body = json.loads(route.request.post_data)
        assert body["path"] is None
        route.continue_(post_data=json.dumps({**body, "path": str(project_file)}))

    page.route("**/api/project/save", save_here)
    page.keyboard.press("Control+s")
    wait_status(page, "프로젝트를 저장했습니다")
    assert project_file.is_file() and page.inner_text("#filename") == "편집.vedit"

    moved = tmp_path / "moved.mp4"
    shutil.move(folder / "clip.mp4", moved)
    errors = []
    second = blank_page(browser, server, errors)
    second.route("**/api/project/open",
                 lambda route: route.continue_(post_data=json.dumps({"path": str(project_file)})))
    second.route("**/api/browse", lambda route: route.fulfill(json={"path": str(moved)}))
    second.click("#open-project-empty")
    wait_status(second, "편집.vedit을(를) 열었습니다")
    assert clip_count(second) == 2 and second.inner_text("#lane-effects .item") == "“제목”"
    assert second.inner_text("#time").endswith("00:06.00")
    second.close()
    assert not errors


def test_autosave_offers_the_last_edit_in_a_new_page(server, editor, browser, make_video, tmp_path):
    server.autosave = tmp_path / "autosave.vedit"
    page = editor(make_video("plain.mp4", 6, 6))
    jump(page, 2)
    page.keyboard.press("s")
    for _ in range(50):  # Autosave runs about 1.5 s after the edit.
        if server.autosave.is_file() and len(json.loads(server.autosave.read_text("utf-8"))["clips"]) == 2:
            break
        page.wait_for_timeout(100)
    errors = []
    second = blank_page(browser, server, errors)
    restore = second.locator("#restore")
    restore.wait_for(state="visible")
    assert restore.inner_text().startswith("마지막 편집 복구 (")
    restore.click()
    wait_status(second, "마지막 편집을 복구했습니다")
    assert clip_count(second) == 2 and "저장 안 됨" in second.inner_text("#filename")
    second.close()
    assert not errors


def test_text_caption_exports_from_the_page(editor, make_video, grab, tmp_path):
    source = tmp_path / "clip.mp4"
    shutil.copy(make_video("plain.mp4", 6, 6), source)
    page = editor(source)
    jump(page, 0)
    page.click("#add-text")
    page.fill("#inspector input[type=text]", "안녕하세요")
    page.press("#inspector input[type=text]", "Enter")
    assert page.inner_text("#lane-effects .item") == "“안녕하세요”"
    page.click("#export")
    page.wait_for_function(
        "document.getElementById('status').textContent.startsWith('저장했습니다')", timeout=60_000)
    output = tmp_path / "clip-편집.mp4"
    assert inspect_media(output)["duration"] == pytest.approx(6_000_000, abs=40_000)

    def changed(at, rows):  # Mean RGB difference from the source over x 110-210.
        edited, original = grab(output, at), grab(source, at)
        values = [abs(edited[i] - original[i]) for row in rows
                  for i in range((row * 320 + 110) * 3, (row * 320 + 210) * 3)]
        return sum(values) / len(values)

    caption_rows = range(146, 158)  # The caption box sits at y 144-160 of 180.
    assert changed(1.0, caption_rows) > 20
    assert changed(1.0, range(20, 60)) < 3


def test_preview_matches_the_export(editor, make_video, make_picture, grab, tmp_path):
    """The compositor draws what the export renders: clip, fade, mosaic, picture, caption."""
    source = tmp_path / "clip.mp4"
    shutil.copy(make_video("plain.mp4", 6, 6), source)
    page = editor(source)
    page.route("**/api/browse", lambda route: route.fulfill(json={"path": str(make_picture("red.png"))}))
    page.select_option("#inspector select[name=fit]", "fill")
    page.fill("#inspector .field:has-text('페이드 아웃') input", "1")
    page.press("#inspector .field:has-text('페이드 아웃') input", "Enter")
    jump(page, 1)
    page.click("#add-mosaic")
    draw(page, 0.05, 0.1, 0.35, 0.5)
    page.click("#add-image")
    page.wait_for_function("document.querySelectorAll('#lane-effects .item').length === 2")
    page.click("#add-text")
    page.wait_for_function("document.querySelectorAll('#lane-effects .item').length === 3")

    shots = {}
    for at in (1.5, 5.5):
        jump(page, at)
        shots[at] = preview(page)
    page.click("#export")
    wait_status(page, "저장했습니다")
    output = tmp_path / "clip-편집.mp4"
    width, height, _ = shots[1.5]
    assert (width, height) == (320, 180)
    regions = {"video": (200, 60, 100, 40), "mosaic": (20, 20, 90, 70),
               "picture": (230, 10, 70, 60), "caption": (110, 146, 100, 12)}
    for at, (_, _, shown) in shots.items():
        exported = grab(output, at)
        for name, box in regions.items():
            assert region_difference(shown, exported, width, box) < 8, (at, name)  # Measured: below 6.

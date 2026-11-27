"""Editing tools in the browser: trimming and moving clips, markers, picking
several items, copy and paste, freeze frames, colour clips, detached sound,
the media list, track switches, and playback controls.
"""

import json

import pytest

from pages import jump, settle, wait_status

pytest.importorskip("playwright.sync_api")
S = 1_000_000


def state(page, expression):
    return page.evaluate(f"() => {{ const s = window.__editor.state; return {expression}; }}")


def clips(page):
    return state(page, "s.clips.map(c => [c.kind, c.in, c.out])")


def total(page):
    return state(page, "s.clips.reduce((sum, c) => sum + (c.kind === 'video' ? Math.floor((c.out - c.in) / c.speed + 0.5) : c.out - c.in), 0)")


def drag(page, selector, dx, nth=0, x=None, modifiers=()):
    page.locator(selector).nth(nth).scroll_into_view_if_needed()
    box = page.locator(selector).nth(nth).bounding_box()
    start_x = box["x"] + (x if x is not None else box["width"] / 2)
    y = box["y"] + box["height"] / 2
    for key in modifiers:
        page.keyboard.down(key)
    page.mouse.move(start_x, y)
    page.mouse.down()
    page.mouse.move(start_x + dx / 2, y, steps=4)
    page.mouse.move(start_x + dx, y, steps=4)
    page.mouse.up()
    for key in modifiers:
        page.keyboard.up(key)


def pixels_per_second(page):
    width = page.locator("#lane-video .item").first.bounding_box()["width"]
    return width / (total(page) / S)


def test_trim_a_clip_by_dragging_its_end_and_undo(editor, make_video):
    page = editor(make_video("plain.mp4", 6, 6))
    pps = pixels_per_second(page)
    edge = page.locator("#lane-video .item .edge[data-edge=end]").first
    box = edge.bounding_box()
    page.mouse.move(box["x"] + 3, box["y"] + 10)
    page.mouse.down()
    page.mouse.move(box["x"] + 3 - 2 * pps, box["y"] + 10, steps=6)
    page.mouse.up()
    assert total(page) == pytest.approx(4 * S, abs=0.1 * S)
    page.keyboard.press("Control+z")
    assert total(page) == 6 * S


def test_ripple_trim_moves_the_effects_after_the_clip(editor, make_video):
    page = editor(make_video("plain.mp4", 6, 6))
    jump(page, 3)
    page.keyboard.press("s")
    jump(page, 4)
    page.click("#add-text")  # Starts at 4 s, in the second clip.
    start = state(page, "s.overlays[0].start")
    jump(page, 1)
    page.keyboard.press("w")  # Cut the first clip from 1 s to its end at 3 s.
    assert total(page) == 4 * S
    assert state(page, "s.overlays[0].start") == start - 2 * S


def test_move_a_clip_before_another(editor, make_video):
    page = editor(make_video("plain.mp4", 6, 6))
    jump(page, 2)
    page.keyboard.press("s")
    assert clips(page) == [["video", 0, 2 * S], ["video", 2 * S, 6 * S]]
    second = page.locator("#lane-video .item").nth(1).bounding_box()
    first = page.locator("#lane-video .item").nth(0).bounding_box()
    drag(page, "#lane-video .item", first["x"] + 2 - (second["x"] + second["width"] / 2), nth=1)
    assert clips(page) == [["video", 2 * S, 6 * S], ["video", 0, 2 * S]]


def test_markers_and_youtube_chapters(editor, make_video):
    page = editor(make_video("long.mp4", 30, 30))
    for at in (0, 10, 20):
        jump(page, at)
        page.keyboard.press("m")
    assert page.locator("#ruler .marker").count() == 3
    page.fill("#inspector input[type=text]", "끝부분")
    page.press("#inspector input[type=text]", "Enter")
    assert page.inner_text("#inspector .chapters") == "0:00 마커 1\n0:10 마커 2\n0:20 끝부분"
    assert "모두 갖췄습니다" in page.inner_text("#inspector")
    page.locator("#ruler .marker").nth(2).click()
    page.click("#inspector .buttons >> text=삭제")
    assert "3개 이상" in page.inner_text("#inspector") or page.locator("#ruler .marker").count() == 2
    jump(page, 30)
    page.keyboard.press("Alt+ArrowLeft")
    settle(page)
    assert page.inner_text("#time-now") == "00:10.00"


def test_pick_several_effects_and_delete_them_together(editor, make_video):
    page = editor(make_video("plain.mp4", 6, 6))
    page.click("#add-text")
    jump(page, 2)
    page.click("#add-text")
    jump(page, 4)
    page.click("#add-text")
    items = page.locator("#lane-effects .item")
    items.nth(0).click()
    items.nth(2).click(modifiers=["Control"])
    assert page.inner_text("#inspector-title") == "2개 선택"
    page.keyboard.press("Delete")
    assert state(page, "s.overlays.map(o => o.start)") == [2 * S]
    page.keyboard.press("Control+z")
    assert state(page, "s.overlays.length") == 3


def test_copy_and_paste_an_effect(editor, make_video):
    page = editor(make_video("plain.mp4", 6, 6))
    page.click("#add-text")
    page.keyboard.press("Control+c")
    jump(page, 3)
    page.keyboard.press("Control+v")
    assert state(page, "s.overlays.map(o => o.start)") == [0, 3 * S]
    page.keyboard.press("Control+d")  # A copy right after the pasted one.
    assert len(state(page, "s.overlays")) == 3


def test_freeze_frame_and_colour_clip_lengthen_the_edit(editor, make_video):
    page = editor(make_video("plain.mp4", 6, 6))
    jump(page, 2)
    page.click("#freeze")
    page.wait_for_function("window.__editor.state.clips.length === 3")
    assert [kind for kind, _, _ in clips(page)] == ["video", "image", "video"]
    assert total(page) == 8 * S
    page.click("#add-color")
    assert total(page) == 11 * S
    assert state(page, "s.bin.length") == 2  # The video and the frozen picture.


def test_detach_sound_mutes_the_clip(editor, make_video):
    page = editor(make_video("plain.mp4", 6, 6))
    page.locator("#lane-video .item").first.click()
    page.click("#detach-audio")
    sound = state(page, "s.sounds[0]")
    assert (sound["start"], sound["in"], sound["length"]) == (0, 0, 6 * S)
    assert state(page, "s.clips[0].muted") is True
    assert page.locator("#lane-sounds .item").count() == 1


def test_media_list_imports_several_files(editor, make_video, make_picture, make_sound):
    page = editor(make_video("plain.mp4", 6, 6))
    files = [str(make_picture("red.png")), str(make_sound("beep.wav"))]
    page.route("**/api/browse", lambda route: route.fulfill(json={"paths": files}))
    page.click("#resources button.primary")
    page.wait_for_function("document.querySelectorAll('.media-item').length === 3")
    page.locator(".media-item").nth(2).dblclick()  # The sound goes to the sounds track.
    assert page.locator("#lane-sounds .item").count() == 1
    page.locator(".media-item").nth(1).get_by_text("클립으로").click()
    assert [kind for kind, _, _ in clips(page)] == ["image", "video"]


def test_files_dropped_from_explorer_are_copied_in(server, editor, make_picture, make_video):
    page = editor(make_video("plain.mp4", 6, 6))
    data = list(make_picture("red.png").read_bytes())
    page.evaluate("""data => {
        const file = new File([new Uint8Array(data)], "드롭 그림.png", {type: "image/png"});
        const transfer = new DataTransfer();
        transfer.items.add(file);
        document.getElementById("viewer").dispatchEvent(new DragEvent("drop", {dataTransfer: transfer, bubbles: true}));
    }""", data)
    page.wait_for_function("document.querySelectorAll('.media-item').length === 2")
    stored = next(path for path in server.folder("media").iterdir())
    assert stored.name == "드롭 그림.png" and stored.read_bytes() == bytes(data)


def test_hidden_effects_track_leaves_effects_out(editor, make_video):
    page = editor(make_video("plain.mp4", 6, 6))
    page.click("#add-text")
    settle(page)
    page.wait_for_function("window.__editor.lastFrame().layers.length === 1")
    page.locator("#label-effects .track-toggle").first.click()
    page.wait_for_function("window.__editor.lastFrame().layers.length === 0")
    sent = []
    page.route("**/api/export", lambda route: (sent.append(json.loads(route.request.post_data)), route.abort()))
    page.click("#export")
    page.wait_for_function("document.getElementById('status').textContent.startsWith('내보내기 실패')")
    assert sent[0]["project"]["tracks"]["effectsHidden"] is True


def test_shuttle_keys_play_faster_and_stop(editor, make_video):
    page = editor(make_video("long.mp4", 30, 30))
    page.keyboard.press("l")
    page.keyboard.press("l")
    assert page.evaluate("window.__editor.engine.rate") == 2
    page.wait_for_timeout(400)
    page.keyboard.press("k")
    assert page.evaluate("window.__editor.engine.playing") is False
    assert page.evaluate("window.__editor.engine.rate") == 1
    played = state(page, "s.playhead")
    assert played > 0.4 * S  # Two seconds of edit per second of watching.
    page.keyboard.press("End")
    page.keyboard.press("ArrowUp")
    assert state(page, "s.playhead") == 0  # One clip: the previous edit point is the start.

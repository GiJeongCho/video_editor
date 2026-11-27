"""Helpers for driving the editor page in a browser (see conftest.editor)."""

import json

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



def stage_point(page, x, y):
    """Page coordinates of a point given as fractions of the preview picture."""
    box = page.locator("#stage").bounding_box()
    return box["x"] + x * box["width"], box["y"] + y * box["height"]


def draw(page, x0, y0, x1, y1):
    page.mouse.move(*stage_point(page, x0, y0))
    page.mouse.down()
    page.mouse.move(*stage_point(page, x1, y1), steps=5)
    page.mouse.up()


def blank_page(browser, server, errors):
    page = browser.new_page(viewport={"width": 1400, "height": 900})
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(f"http://127.0.0.1:{server.server_port}/")
    page.wait_for_selector("#open-project-empty:enabled")
    return page


def wait_status(page, start):
    page.wait_for_function(f"document.getElementById('status').textContent.startsWith({json.dumps(start)})",
                           timeout=30_000)

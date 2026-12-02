"""Shared fixtures: import path, FFmpeg-generated test clips, and a live editor server."""

import json
from pathlib import Path
import subprocess
import sys
import threading
from types import SimpleNamespace
import urllib.error
import urllib.request

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from media import ffmpeg_tool  # noqa: E402
from web_editor import EditorHandler, EditorServer  # noqa: E402

OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))  # Never proxy 127.0.0.1.


def find_tools():
    try:
        return SimpleNamespace(ffmpeg=ffmpeg_tool("ffmpeg"), ffprobe=ffmpeg_tool("ffprobe"))
    except ValueError:
        return None


def pytest_report_header():
    tools = find_tools()
    return "ffmpeg: " + (tools.ffmpeg if tools else
                         "not found; set VIDEO_EDITOR_FFMPEG_DIR to run the export tests")


@pytest.fixture(scope="session")
def tools():
    found = find_tools()
    if found is None:
        pytest.skip("FFmpeg not found; set VIDEO_EDITOR_FFMPEG_DIR")
    return found


@pytest.fixture(scope="session")
def media_folder(tmp_path_factory):
    return tmp_path_factory.mktemp("media")


def _ffmpeg(tools, *arguments):
    subprocess.run([tools.ffmpeg, "-hide_banner", "-loglevel", "error", *map(str, arguments)],
                   check=True)


@pytest.fixture(scope="session")
def make_video(tools, media_folder):
    """Return a factory for synthetic 30 fps clips, cached by name.

    The picture is `video_seconds` long; a 440 Hz tone of `audio_seconds` is
    added when given, so audio can run past the last frame.
    """
    made = {}

    def make(name, video_seconds, audio_seconds=None, size="320x180"):
        spec = (video_seconds, audio_seconds, size)
        assert made.setdefault(name, spec) == spec, f"{name} was made with other settings"
        path = media_folder / name
        if not path.exists():
            inputs = ["-f", "lavfi", "-i",
                      f"testsrc2=size={size}:rate=30:duration={video_seconds}"]
            codecs = ["-c:v", "libx264", "-pix_fmt", "yuv420p"]
            if audio_seconds:
                inputs += ["-f", "lavfi", "-i", f"sine=frequency=440:duration={audio_seconds}"]
                codecs += ["-c:a", "aac"]
            _ffmpeg(tools, *inputs, *codecs, path)
        return path

    return make


@pytest.fixture(scope="session")
def make_picture(tools, media_folder):
    """Return a factory for single-colour PNG pictures, cached by name."""
    def make(name, color="red", size="64x64"):
        path = media_folder / name
        if not path.exists():
            _ffmpeg(tools, "-f", "lavfi", "-i", f"color=c={color}:s={size}", "-frames:v", "1", path)
        return path

    return make


@pytest.fixture(scope="session")
def make_sound(tools, media_folder):
    """Return a factory for WAV tones, cached by name."""
    def make(name, seconds_long=0.5, frequency=1000):
        path = media_folder / name
        if not path.exists():
            _ffmpeg(tools, "-f", "lavfi", "-i",
                    f"sine=frequency={frequency}:duration={seconds_long}", "-c:a", "pcm_s16le", path)
        return path

    return make


@pytest.fixture(scope="session")
def grab(tools):
    """Return a reader of one decoded frame as RGB bytes: grab(path, seconds)."""
    def read(path, at):
        return subprocess.run(
            [tools.ffmpeg, "-v", "error", "-ss", f"{at:.3f}", "-i", str(path), "-frames:v", "1",
             "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], capture_output=True, check=True).stdout
    return read


@pytest.fixture(scope="session")
def loudness(tools):
    """Return loudness(path, start, end): RMS of the mono 8 kHz mix in that window."""
    def measure(path, start, end):
        raw = subprocess.run(
            [tools.ffmpeg, "-v", "error", "-i", str(path), "-ac", "1", "-ar", "8000",
             "-f", "s16le", "-"], capture_output=True, check=True).stdout
        samples = memoryview(raw).cast("h")[int(start * 8000):int(end * 8000)]
        return (sum(value * value for value in samples) / max(1, len(samples))) ** 0.5
    return measure


@pytest.fixture(scope="session")
def streams(tools):
    """Return a reader of {codec_type: (duration in seconds, decoded frame count)}."""
    def read(path):
        result = subprocess.run(
            [tools.ffprobe, "-v", "error", "-count_frames", "-show_entries",
             "stream=codec_type,duration,nb_read_frames", "-of", "json", str(path)],
            capture_output=True, text=True, encoding="utf-8", check=True)
        return {stream["codec_type"]: (float(stream["duration"]), int(stream["nb_read_frames"]))
                for stream in json.loads(result.stdout)["streams"]}
    return read


@pytest.fixture
def server():
    """Run the editor server on a free port for one test."""
    with EditorServer(("127.0.0.1", 0), EditorHandler) as httpd:
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            yield httpd
        finally:
            httpd.shutdown()
            thread.join()


@pytest.fixture
def call(server):
    """Send a request to the test server the way the editor page does.

    Returns (status, headers, body); headers may override Origin or Host.
    """
    origin = f"http://127.0.0.1:{server.server_port}"

    def request(method, path, data=None, headers=()):
        body = None if data is None else json.dumps(data).encode()
        prepared = urllib.request.Request(
            origin + path, data=body, method=method,
            headers={"Origin": origin, "Content-Type": "application/json", **dict(headers)})
        try:
            with OPENER.open(prepared, timeout=120) as response:
                return response.status, response.headers, response.read()
        except urllib.error.HTTPError as error:
            with error:
                return error.code, error.headers, error.read()

    return request


@pytest.fixture(scope="session")
def browser():
    """Chrome or Edge through Playwright; tests using it are skipped without them."""
    sync_api = pytest.importorskip("playwright.sync_api")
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

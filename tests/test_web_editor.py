"""Local web server, including review bugs 3 and 5.

Bug 3: on Windows a second server could bind the same port as the first.
Bug 5: exports uploaded the whole source and returned the result to browser
memory; the server now opens files by path and writes the result beside them.
"""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import shutil
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

import pytest

from web_editor import EditorHandler, EditorServer, output_path

S = 1_000_000


def test_second_editor_cannot_bind_the_same_port():  # Bug 3
    with EditorServer(("127.0.0.1", 0), EditorHandler) as first:
        with pytest.raises(OSError):
            EditorServer(("127.0.0.1", first.server_port), EditorHandler)


def test_server_with_reuse_address_cannot_take_the_port():  # Bug 3
    with EditorServer(("127.0.0.1", 0), EditorHandler) as first:
        with pytest.raises(OSError):
            ThreadingHTTPServer(("127.0.0.1", first.server_port), BaseHTTPRequestHandler)


def test_port_is_free_again_after_close():
    with EditorServer(("127.0.0.1", 0), EditorHandler) as first:
        port = first.server_port
    EditorServer(("127.0.0.1", port), EditorHandler).server_close()


def test_output_path_skips_existing_files(tmp_path):
    source = tmp_path / "clip.mov"
    assert output_path(source) == tmp_path / "clip-편집.mp4"
    (tmp_path / "clip-편집.mp4").touch()
    assert output_path(source) == tmp_path / "clip-편집 (2).mp4"


def test_page_files_are_served_only_from_the_web_folder(call):
    status, headers, body = call("GET", "/")
    assert status == 200 and headers["Content-Type"].startswith("text/html") and b"<html" in body
    assert call("GET", "/style.css")[0] == 200
    for path in ("/../web_editor.py", "/web_editor.py", "/%2e%2e/media.py", "/missing.js"):
        assert call("GET", path)[0] == 404, path


def test_media_serves_byte_ranges_for_seeking(server, call, tmp_path):
    media = tmp_path / "clip.mp4"
    media.write_bytes(bytes(range(256)) * 4)
    data = media.read_bytes()
    server.sources["token"] = {"kind": "video", "path": media}

    status, headers, body = call("GET", "/api/media/token")
    assert (status, headers["Accept-Ranges"], body) == (200, "bytes", data)
    status, headers, body = call("GET", "/api/media/token", headers={"Range": "bytes=10-19"})
    assert (status, headers["Content-Range"], body) == (206, "bytes 10-19/1024", data[10:20])
    assert call("GET", "/api/media/token", headers={"Range": "bytes=1000-"})[2] == data[1000:]
    assert call("GET", "/api/media/token", headers={"Range": "bytes=-4"})[2] == data[-4:]
    status, headers, _ = call("GET", "/api/media/token", headers={"Range": "bytes=2000-"})
    assert (status, headers["Content-Range"]) == (416, "bytes */1024")


def test_media_needs_an_opened_token_and_the_local_host(server, call, tmp_path):
    media = tmp_path / "clip.mp4"
    media.write_bytes(b"video")
    server.sources["token"] = {"kind": "video", "path": media}
    assert call("GET", "/api/media/other")[0] == 404
    assert call("GET", "/api/media/token", headers={"Host": "attacker.example"})[0] == 403


def test_post_needs_the_editor_origin(call):
    status = call("POST", "/api/open", {"path": "C:\\clip.mp4"},
                  headers={"Origin": "http://attacker.example"})[0]
    assert status == 403


def test_open_rejects_bad_paths(call, tmp_path):
    for path, message in (("", "경로를 입력"), ("clip.mp4", "전체 경로"),
                          (str(tmp_path / "missing.mp4"), "찾을 수 없습니다")):
        status, _, body = call("POST", "/api/open", {"path": path})
        assert status == 422 and message in json.loads(body)["message"]


def test_open_rejects_files_that_are_not_media(call, tools, tmp_path):
    text = tmp_path / "notes.mp4"
    text.write_text("not a video")
    status, _, body = call("POST", "/api/open", {"path": str(text)})
    assert status == 422 and "읽을 수 없습니다" in json.loads(body)["message"]


def test_open_describes_each_kind_and_checks_the_expected_one(
        call, make_video, make_picture, make_sound):
    def open_file(path, kind):
        status, _, body = call("POST", "/api/open", {"path": str(path), "kind": kind})
        return status, json.loads(body)

    status, opened = open_file(make_video("plain.mp4", 6, 6), "video")
    assert status == 200
    assert {key: opened[key] for key in ("kind", "duration", "width", "height", "frame", "audio")} == {
        "kind": "video", "duration": 6 * S, "width": 320, "height": 180, "frame": 33_334, "audio": True}
    status, opened = open_file(make_picture("red.png"), "image")
    assert (status, opened["kind"], opened["width"]) == (200, "image", 64)
    status, opened = open_file(make_sound("beep.wav"), "audio")
    assert (status, opened["kind"], opened["duration"]) == (200, "audio", 500_000)
    status, opened = open_file(make_sound("beep.wav"), "video")
    assert status == 422 and "영상 파일이 아닙니다" in opened["message"]


def raw_post(server, path, body):
    """POST raw bytes the way the page uploads a drawn caption."""
    origin = f"http://127.0.0.1:{server.server_port}"
    request = urllib.request.Request(origin + path, data=body, method="POST",
                                     headers={"Origin": origin, "Content-Type": "image/png"})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(request, timeout=30) as response:
            return response.status, response.headers, response.read()
    except urllib.error.HTTPError as error:
        with error:
            return error.code, error.headers, error.read()


def test_picture_upload_accepts_only_png(server, tools, make_picture):
    status, _, body = raw_post(server, "/api/picture", make_picture("red.png").read_bytes())
    picture = json.loads(body)
    assert (status, picture["kind"], picture["width"]) == (200, "image", 64)
    assert server.sources[picture["id"]]["path"].parent == server.pictures
    status, _, body = raw_post(server, "/api/picture", b"GIF89a")
    assert status == 422 and "PNG" in json.loads(body)["message"]


def test_pictures_folder_is_removed_with_the_server(tools, make_picture):
    with EditorServer(("127.0.0.1", 0), EditorHandler) as httpd:
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        raw_post(httpd, "/api/picture", make_picture("red.png").read_bytes())
        folder = httpd.pictures
        assert folder.is_dir()
        httpd.shutdown()
        thread.join()
    assert not folder.exists()


def open_path(call, path, kind):
    status, _, body = call("POST", "/api/open", {"path": str(path), "kind": kind})
    assert status == 200, body
    return json.loads(body)


def small_edit(video, sound=None):
    return {"clips": [{"source": video["id"], "in": 0, "out": 2 * S}],
            "overlays": [{"type": "text", "start": 0, "end": S, "text": "제목", "color": "#ffffff",
                          "x": 0.1, "y": 0.8, "w": 0.3, "h": 0.1}],
            "sounds": [{"source": sound["id"], "start": 0, "length": 500_000, "volume": 1}] if sound else []}


def test_project_save_and_open_round_trip(call, make_video, make_sound, tmp_path):
    folder = tmp_path / "work"
    folder.mkdir()
    shutil.copy(make_video("plain.mp4", 6, 6), folder / "clip.mp4")
    video = open_path(call, folder / "clip.mp4", "video")
    sound = open_path(call, make_sound("beep.wav"), "audio")
    status, _, body = call("POST", "/api/project/save",
                           {"edit": small_edit(video, sound), "path": str(folder / "편집")})
    saved = json.loads(body)
    assert (status, saved["path"]) == (200, str(folder / "편집.vedit"))

    status, _, body = call("POST", "/api/project/open", {"path": saved["path"]})
    opened = json.loads(body)
    assert (status, opened["name"], opened["missing"]) == (200, "편집.vedit", [])
    assert opened["edit"]["overlays"][0]["text"] == "제목"
    reopened = opened["files"][opened["edit"]["clips"][0]["source"]]
    assert reopened["kind"] == "video" and reopened["id"] != video["id"]
    assert call("GET", f"/api/media/{reopened['id']}", headers={"Range": "bytes=0-9"})[0] == 206


def test_open_project_lists_files_that_moved(call, make_video, tmp_path):
    shutil.copy(make_video("plain.mp4", 6, 6), tmp_path / "clip.mp4")
    video = open_path(call, tmp_path / "clip.mp4", "video")
    call("POST", "/api/project/save", {"edit": small_edit(video), "path": str(tmp_path / "a.vedit")})
    (tmp_path / "clip.mp4").rename(tmp_path / "renamed.mp4")
    opened = json.loads(call("POST", "/api/project/open", {"path": str(tmp_path / "a.vedit")})[2])
    assert opened["files"] == {}
    assert opened["missing"] == [{"key": "f1", "kind": "video", "path": str(tmp_path / "clip.mp4"),
                                  "name": "clip.mp4", "duration": 6 * S}]


def test_project_save_rejects_unknown_files_and_empty_edits(call):
    for edit, message in (({"clips": [{"source": "gone", "in": 0, "out": S}]}, "찾을 수 없습니다"),
                          ({"clips": []}, "저장할 영상이 없습니다")):
        status, _, body = call("POST", "/api/project/save", {"edit": edit, "path": "C:\\x.vedit"})
        assert status == 422 and message in json.loads(body)["message"]


def test_autosave_is_off_without_a_file(call):
    assert json.loads(call("POST", "/api/autosave", {"edit": {}})[2]) == {"saved": False}
    assert json.loads(call("GET", "/api/autosave")[2]) == {"available": False}


def test_autosave_keeps_the_edit_and_restores_it(server, call, make_video, tmp_path):
    server.autosave = tmp_path / "state" / "autosave.vedit"
    video = open_path(call, make_video("plain.mp4", 6, 6), "video")
    status, _, body = call("POST", "/api/autosave",
                           {"edit": small_edit(video), "project": "C:\\work\\편집.vedit"})
    assert (status, json.loads(body)) == (200, {"saved": True})
    summary = json.loads(call("GET", "/api/autosave")[2])
    assert summary["available"] and summary["project"] == "C:\\work\\편집.vedit" and summary["saved_at"]
    stored = json.loads(server.autosave.read_text(encoding="utf-8"))
    assert Path(stored["files"]["f1"]["path"]).is_absolute()
    restored = json.loads(call("POST", "/api/autosave/restore", {})[2])
    assert restored["path"] == "C:\\work\\편집.vedit" and restored["missing"] == []
    clip = restored["edit"]["clips"][0]
    assert (clip["source"], clip["in"], clip["out"]) == ("f1", 0, 2 * S)


def wait_for(call, job):
    """Poll a job until it ends; return its final state."""
    deadline = time.monotonic() + 120
    while job["state"] in ("queued", "running"):
        assert time.monotonic() < deadline, job
        time.sleep(0.05)
        status, _, body = call("GET", f"/api/jobs/{job['id']}")
        assert status == 200
        job = json.loads(body)
    return job


def export(call, project):
    status, _, body = call("POST", "/api/export", {"project": project})
    assert status == 200, body
    return json.loads(body)


def test_export_rejects_unknown_sources_and_bad_edits(server, call, tmp_path):
    server.sources["token"] = {"kind": "video", "path": tmp_path / "clip.mp4", "duration": 6 * S,
                               "limit": 6 * S, "frame": 33_334}
    for project, message in (
            ({"clips": [{"source": "missing", "in": 0, "out": S}]}, "다시 열어"),
            ({"clips": [{"source": "token", "in": 0, "out": "1"}]}, "시간 값"),
            ({"clips": []}, "내보낼 영상이 없습니다"),
            ("nonsense", "잘못된 편집")):
        status, _, body = call("POST", "/api/export", {"project": project})
        assert status == 422 and message in json.loads(body)["message"]


def test_export_writes_next_to_the_first_source_without_upload(  # Bug 5
        call, make_video, make_picture, make_sound, streams, tmp_path):
    folder = tmp_path / "녹화 폴더"
    folder.mkdir()
    source = folder / "원본 영상.mp4"
    shutil.copy(make_video("plain.mp4", 6, 6), source)

    status, _, body = call("POST", "/api/open", {"path": f'"{source}"', "kind": "video"})
    assert status == 200  # Explorer's quoted "Copy as path" works.
    video = json.loads(body)
    assert Path(video["path"]) == source.resolve()
    status, _, media = call("GET", f"/api/media/{video['id']}", headers={"Range": "bytes=0-99"})
    assert (status, media) == (206, source.read_bytes()[:100])
    picture = json.loads(call("POST", "/api/open", {"path": str(make_picture("red.png"))})[2])
    sound = json.loads(call("POST", "/api/open", {"path": str(make_sound("beep.wav"))})[2])

    project = {
        "clips": [{"source": video["id"], "in": 4 * S, "out": 5 * S},
                  {"source": video["id"], "in": 0, "out": 2 * S}],
        "overlays": [{"type": "mosaic", "style": "pixel", "strength": 40, "start": 0, "end": S,
                      "x": 0.1, "y": 0.1, "w": 0.3, "h": 0.3},
                     {"type": "image", "source": picture["id"], "start": S, "end": 3 * S,
                      "x": 0.7, "y": 0.05, "w": 0.2, "h": 0.2}],
        "sounds": [{"source": sound["id"], "start": S, "length": 500_000, "volume": 0.8}],
    }
    jobs = [export(call, project), export(call, project)]  # The second waits for the first.
    for job, expected in zip(jobs, ("원본 영상-편집.mp4", "원본 영상-편집 (2).mp4")):
        job = wait_for(call, job)
        assert (job["state"], job["progress"], job["error"]) == ("done", 1, None)
        output = Path(job["result"]["path"])
        assert output == source.resolve().with_name(expected)
        result = streams(output)
        assert result["video"][1] == 90
        assert result["audio"][0] == pytest.approx(3.0, abs=1 / 30)
    assert sorted(path.name for path in folder.iterdir()) == [
        "원본 영상-편집 (2).mp4", "원본 영상-편집.mp4", "원본 영상.mp4"]


def test_export_can_be_cancelled_and_leaves_nothing_behind(call, make_video, tmp_path):
    source = tmp_path / "long.mp4"
    shutil.copy(make_video("long.mp4", 30, 30), source)
    video = open_path(call, source, "video")
    project = {"canvas": {"width": 1920, "height": 1080, "fps": 60, "background": "#000000"},
               "clips": [{"source": video["id"], "in": 0, "out": 30 * S, "fit": "blur"}]}
    job = export(call, project)
    status, _, body = call("POST", f"/api/jobs/{job['id']}/cancel", {})
    assert status == 200
    assert wait_for(call, json.loads(body))["state"] == "cancelled"
    assert sorted(path.name for path in tmp_path.iterdir()) == ["long.mp4"]
    assert call("POST", "/api/jobs/unknown/cancel", {})[0] == 422


def test_failed_export_reports_the_ffmpeg_error(server, call, make_video, tmp_path):
    source = tmp_path / "clip.mp4"
    shutil.copy(make_video("plain.mp4", 6, 6), source)
    video = open_path(call, source, "video")
    source.write_bytes(b"gone")  # The file changed after it was opened.
    job = wait_for(call, export(call, {"clips": [{"source": video["id"], "in": 0, "out": 2 * S}]}))
    assert job["state"] == "failed" and job["error"].startswith("FFmpeg 오류")
    assert not [path for path in tmp_path.iterdir() if path.name.startswith(".video-editor-")]


def raw(server, method, path, body=b"", headers=()):
    origin = f"http://127.0.0.1:{server.server_port}"
    request = urllib.request.Request(origin + path, data=body if method == "POST" else None,
                                     method=method, headers={"Origin": origin, **dict(headers)})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(request, timeout=60) as response:
            return response.status, response.headers, response.read()
    except urllib.error.HTTPError as error:
        with error:
            return error.code, error.headers, error.read()


def test_upload_copies_a_dropped_file_and_opens_it(server, make_video):
    data = make_video("plain.mp4", 6, 6).read_bytes()
    name = urllib.parse.quote("../드롭:영상.mp4")
    status, _, body = raw(server, "POST", f"/api/upload?name={name}", data)
    opened = json.loads(body)
    assert status == 200 and opened["kind"] == "video" and opened["duration"] == 6 * S
    stored = Path(opened["path"])
    assert stored.parent == server.folder("media") and stored.name == "드롭_영상.mp4"
    assert stored.read_bytes() == data
    status, _, body = raw(server, "POST", f"/api/upload?name={name}", data)
    assert Path(json.loads(body)["path"]).name == "드롭_영상 (2).mp4"
    status, _, body = raw(server, "POST", "/api/upload?name=notes.txt", b"not media")
    assert status == 422 and not (server.folder("media") / "notes.txt").exists()


def test_thumbnails_and_peaks_for_the_timeline(server, call, make_video):
    video = open_path(call, make_video("plain.mp4", 6, 6), "video")
    status, headers, body = call("GET", f"/api/thumb/{video['id']}?t={2 * S}")
    assert status == 200 and headers["Content-Type"] == "image/jpeg" and body[:2] == b"\xff\xd8"
    status, _, peaks = call("GET", f"/api/peaks/{video['id']}")
    assert status == 200 and abs(len(peaks) - 600) <= 2  # 100 per second.
    assert min(peaks[10:590]) == max(peaks[10:590]) == 31  # A steady tone at 1/8 of full scale.
    assert list(server.folder("cache").glob("*.peaks"))  # Kept for the next time.
    assert call("GET", "/api/thumb/unknown?t=0")[0] == 404
    assert call("GET", f"/api/thumb/{video['id']}?t=0", headers={"Host": "attacker.example"})[0] == 403


def test_freeze_frame_saves_a_picture(server, call, make_video):
    video = open_path(call, make_video("plain.mp4", 6, 6), "video")
    status, _, body = call("POST", "/api/frame", {"source": video["id"], "t": 2 * S})
    picture = json.loads(body)
    assert status == 200 and (picture["kind"], picture["width"], picture["height"]) == ("image", 320, 180)
    assert Path(picture["path"]).parent == server.folder("frames")
    assert call("POST", "/api/frame", {"source": "gone", "t": 0})[0] == 422


def test_hidden_and_muted_tracks_leave_the_export(server, call, make_video, make_sound, streams,
                                                  tmp_path):
    source = tmp_path / "clip.mp4"
    shutil.copy(make_video("plain.mp4", 6, 6), source)
    video = open_path(call, source, "video")
    sound = open_path(call, make_sound("beep.wav"), "audio")
    project = {"clips": [{"source": video["id"], "in": 0, "out": 2 * S}],
               "sounds": [{"source": sound["id"], "start": 0, "length": 500_000, "volume": 1}],
               "tracks": {"videoMuted": True, "soundsMuted": True}}
    job = wait_for(call, export(call, project))
    assert job["state"] == "done"
    assert set(streams(job["result"]["path"])) == {"video"}  # Nothing left to hear.

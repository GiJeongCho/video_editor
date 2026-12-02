"""Reversed and stabilised copies: made as jobs, cached, and kept in projects
as "this file, reversed" so another PC can make them again.
"""

import json
from pathlib import Path
import shutil

import pytest

from media import TIMEBASE as S, inspect_media
from test_timeline import difference
from test_web_editor import open_path, wait_for


def derive(call, source, op):
    status, _, body = call("POST", "/api/derive", {"source": source["id"], "op": op})
    assert status == 200, body
    job = wait_for(call, json.loads(body))
    assert job["state"] == "done", job
    return job["result"]


def test_reverse_plays_the_frames_backwards(server, call, make_video, grab, streams, tmp_path):
    source = tmp_path / "clip.mp4"
    shutil.copy(make_video("twelve.mp4", 12, 12), source)  # Longer than one 5 s piece.
    video = open_path(call, source, "video")
    reversed_ = derive(call, video, "reverse")
    assert reversed_["derived"] == "reverse" and reversed_["name"] == "clip.mp4 (역재생)"
    made = server.sources[reversed_["id"]]["path"]
    assert made.parent == server.folder("cache")
    assert streams(made)["video"] == (pytest.approx(12.0, abs=0.05), 360)
    for at in (1.0, 6.5, 11.0):
        shown = grab(made, at)
        assert difference(shown, grab(source, 12 - at - 1 / 30)) < difference(shown, grab(source, at)) / 3
    again = derive(call, video, "reverse")  # Cached: the same file, at once.
    assert server.sources[again["id"]]["path"] == made


def test_stabilize_keeps_the_length(server, call, make_video, streams, tmp_path):
    source = tmp_path / "shaky.mp4"
    shutil.copy(make_video("plain.mp4", 6, 6), source)
    steady = derive(call, open_path(call, source, "video"), "stabilize")
    made = server.sources[steady["id"]]["path"]
    result = streams(made)
    assert result["video"][0] == pytest.approx(6.0, abs=0.05) and "audio" in result


def test_projects_keep_derived_files_as_their_original(server, call, make_video, tmp_path):
    source = tmp_path / "clip.mp4"
    shutil.copy(make_video("plain.mp4", 6, 6), source)
    video = open_path(call, source, "video")
    reversed_ = derive(call, video, "reverse")
    edit = {"clips": [{"source": reversed_["id"], "in": 0, "out": 2 * S}]}
    call("POST", "/api/project/save", {"edit": edit, "path": str(tmp_path / "p.vedit")})
    stored = json.loads((tmp_path / "p.vedit").read_text(encoding="utf-8"))
    assert stored["files"]["f1"] == {"path": "clip.mp4", "kind": "video", "duration": 6 * S,
                                     "derive": "reverse"}

    opened = json.loads(call("POST", "/api/project/open", {"path": str(tmp_path / "p.vedit")})[2])
    assert opened["files"]["f1"]["derived"] == "reverse" and opened["rederive"] == []

    made = server.sources[reversed_["id"]]["path"]
    made.unlink()  # Another PC: no cached copy yet.
    opened = json.loads(call("POST", "/api/project/open", {"path": str(tmp_path / "p.vedit")})[2])
    assert opened["rederive"] == [{"key": "f1", "op": "reverse", "id": opened["files"]["f1"]["id"]}]
    assert "derived" not in opened["files"]["f1"]  # The original stands in until it is made again.

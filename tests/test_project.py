"""Project files (.vedit): edit checks, saving, opening, autosave, and CLI export."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

import pytest

from media import TIMEBASE as S, inspect_media
from project import autosave_summary, read_project, save_project
from timeline import check_edit

EDITOR = Path(__file__).resolve().parents[1] / "src" / "video_editor.py"
KINDS = {"v": "video", "i": "image", "s": "audio"}
BOX = {"x": 0.1, "y": 0.1, "w": 0.3, "h": 0.2}
EDIT = {
    "clips": [{"source": "v", "in": 0, "out": 2 * S}, {"source": "v", "in": 4 * S, "out": 6 * S}],
    "overlays": [
        {"type": "mosaic", "start": 0, "end": S, "style": "blur", "strength": 30, **BOX},
        {"type": "image", "source": "i", "start": S, "end": 3 * S, **BOX},
        {"type": "text", "start": 0, "end": 2 * S, "text": "안녕 \"자막\"", "color": "#FFCC00", **BOX},
    ],
    "sounds": [{"source": "s", "start": 1_500_000, "length": 500_000, "volume": 1.5}],
}


def test_check_edit_keeps_known_fields_and_text():
    checked = check_edit({**EDIT, "extra": 1, "clips": [{**EDIT["clips"][0], "id": "n1"}]}, KINDS)
    clip = checked["clips"][0]
    assert (clip["source"], clip["in"], clip["out"]) == ("v", 0, 2 * S) and "id" not in clip
    assert "extra" not in checked
    assert (clip["kind"], clip["speed"], clip["volume"], clip["fit"], clip["transition"]) == (
        "video", 1.0, 1.0, "fit", None)  # Fields the edit left out get their defaults.
    assert checked["overlays"][2]["text"] == "안녕 \"자막\"" and checked["overlays"][2]["color"] == "#ffcc00"
    assert checked["sounds"][0]["volume"] == 1.5


@pytest.mark.parametrize("change, message", [
    (lambda e: e["clips"][0].update(source="i"), "쓸 수 없는 파일"),
    (lambda e: e["clips"][0].update(out=0), "클립 범위"),
    (lambda e: e["clips"][0].update(speed=9), "설정 값"),
    (lambda e: e["clips"][0].update(transition={"type": "spin"}), "설정 값"),
    (lambda e: e["overlays"][0].update(strength=0), "모자이크 강도"),
    (lambda e: e["overlays"][1].update(source="gone"), "찾을 수 없습니다"),
    (lambda e: e["overlays"][2].update(color="red"), "텍스트 색"),
    (lambda e: e["overlays"][2].update(text="가" * 2001), "2000자"),
    (lambda e: e["overlays"][2].update(end=0), "끝이 시작보다"),
    (lambda e: e["sounds"][0].update(length=0), "효과음 길이"),
    (lambda e: e.update(canvas={"width": 1920, "height": 0, "fps": 30}), "화면 크기"),
])
def test_check_edit_rejects_bad_items(change, message):
    edit = json.loads(json.dumps(EDIT))
    change(edit)
    with pytest.raises(ValueError, match=message):
        check_edit(edit, KINDS)


def make_sources(folder):
    media = folder / "media"
    media.mkdir(parents=True)
    paths = {"v": media / "clip.mp4", "i": media / "logo.png", "s": media / "pop.wav"}
    for path in paths.values():
        path.write_bytes(b"data")
    return {"v": {"kind": "video", "duration": 6 * S, "path": paths["v"]},
            "i": {"kind": "image", "path": paths["i"]},
            "s": {"kind": "audio", "duration": 500_000, "path": paths["s"]}}


def test_saved_project_lists_each_file_once_relative_to_itself(tmp_path):
    sources = make_sources(tmp_path / "work")
    path = tmp_path / "work" / "편집.vedit"
    save_project(path, check_edit(EDIT, KINDS), sources)
    data = json.loads(path.read_text(encoding="utf-8"))
    assert data["files"] == {
        "f1": {"path": str(Path("media/clip.mp4")), "kind": "video", "duration": 6 * S},
        "f2": {"path": str(Path("media/logo.png")), "kind": "image"},
        "f3": {"path": str(Path("media/pop.wav")), "kind": "audio", "duration": 500_000}}
    assert [clip["source"] for clip in data["clips"]] == ["f1", "f1"]
    assert not [name for name in path.parent.iterdir() if name.suffix == ".tmp"]


def test_project_folder_can_move_as_a_whole(tmp_path):
    sources = make_sources(tmp_path / "work")
    save_project(tmp_path / "work" / "편집.vedit", check_edit(EDIT, KINDS), sources)
    shutil.move(tmp_path / "work", tmp_path / "moved")
    files, edit = read_project(tmp_path / "moved" / "편집.vedit")
    assert files["f1"]["path"] == (tmp_path / "moved" / "media" / "clip.mp4").resolve()
    assert all(entry["path"].is_file() for entry in files.values())
    assert edit["overlays"][2]["text"] == "안녕 \"자막\""
    assert [(sound["source"], sound["start"], sound["length"], sound["volume"])
            for sound in edit["sounds"]] == [("f3", 1_500_000, 500_000, 1.5)]


def test_missing_files_still_open_for_relinking(tmp_path):
    sources = make_sources(tmp_path / "work")
    save_project(tmp_path / "work" / "편집.vedit", check_edit(EDIT, KINDS), sources)
    (tmp_path / "work" / "media" / "clip.mp4").unlink()
    files, _ = read_project(tmp_path / "work" / "편집.vedit")
    assert not files["f1"]["path"].exists() and files["f1"]["duration"] == 6 * S


def test_unreadable_projects_are_rejected(tmp_path):
    path = tmp_path / "bad.vedit"
    for content, message in (("not json", "프로젝트 파일이 아닙니다"), ('{"version": 9}', "지원하지 않는"),
                             ('{"version": 2, "files": []}', "손상"),
                             ('{"version": 2, "files": {"f1": {"path": "a.mp4", "kind": "font"}}}', "손상")):
        path.write_text(content, encoding="utf-8")
        with pytest.raises(ValueError, match=message):
            read_project(path)


def test_version_2_projects_open_with_defaults(tmp_path):
    path = tmp_path / "v2.vedit"
    path.write_text(json.dumps({
        "version": 2, "files": {"f1": {"path": "clip.mp4", "kind": "video", "duration": 6 * S}},
        "clips": [{"source": "f1", "in": 0, "out": 2 * S}],
        "overlays": [{"type": "mosaic", "start": 0, "end": S, "style": "pixel", "strength": 50, **BOX}],
        "sounds": []}), encoding="utf-8")
    _, edit = read_project(path)
    assert edit["canvas"] is None and edit["markers"] == [] and edit["subtitles"]["items"] == []
    assert edit["clips"][0]["speed"] == 1.0 and edit["overlays"][0]["shape"] == "rect"


def test_version_1_projects_open_as_kept_clips(make_video, tmp_path):
    shutil.copy(make_video("plain.mp4", 6, 6), tmp_path / "clip.mp4")
    path = tmp_path / "old.vedit"
    path.write_text(json.dumps({"version": 1, "source": "clip.mp4", "cuts_us": [[2 * S, 3 * S]]}),
                    encoding="utf-8")
    files, edit = read_project(path)
    assert files["f1"]["kind"] == "video"
    assert [(clip["in"], clip["out"]) for clip in edit["clips"]] == [(0, 2 * S), (3 * S, 6 * S)]


def test_autosave_summary(tmp_path):
    assert autosave_summary(None) == {"available": False}
    assert autosave_summary(tmp_path / "none.vedit") == {"available": False}
    sources = make_sources(tmp_path / "work")
    path = tmp_path / "autosave.vedit"
    save_project(path, check_edit(EDIT, KINDS), sources, relative=False,
                 saved_at="2026-11-26T14:05:00", project="C:\\work\\편집.vedit")
    assert autosave_summary(path) == {"available": True, "saved_at": "2026-11-26T14:05:00",
                                      "project": "C:\\work\\편집.vedit"}
    save_project(path, check_edit({}, {}), sources, relative=False)
    assert autosave_summary(path) == {"available": False}


def run_cli(*arguments):
    return subprocess.run([sys.executable, EDITOR, *map(str, arguments)], capture_output=True,
                          text=True, encoding="utf-8", env={**os.environ, "PYTHONIOENCODING": "utf-8"})


def test_cli_exports_a_web_project(make_video, make_picture, streams, tmp_path):
    clip = tmp_path / "clip.mp4"
    shutil.copy(make_video("plain.mp4", 6, 6), clip)
    sources = {"v": {**inspect_media(clip), "path": clip},
               "i": {**inspect_media(make_picture("red.png")), "path": make_picture("red.png")}}
    edit = check_edit({"clips": EDIT["clips"], "overlays": EDIT["overlays"][:2], "sounds": []},
                      {"v": "video", "i": "image"})
    save_project(tmp_path / "web.vedit", edit, sources)
    result = run_cli("export", tmp_path / "web.vedit", tmp_path / "out.mp4")
    assert result.returncode == 0, result.stderr
    assert streams(tmp_path / "out.mp4")["video"][1] == 120


def test_cli_asks_for_the_web_editor_when_a_project_has_text(make_video, tmp_path):
    clip = tmp_path / "clip.mp4"
    shutil.copy(make_video("plain.mp4", 6, 6), clip)
    edit = check_edit({"clips": EDIT["clips"], "overlays": [EDIT["overlays"][2]], "sounds": []},
                      {"v": "video"})
    save_project(tmp_path / "web.vedit", edit, {"v": {**inspect_media(clip), "path": clip}})
    result = run_cli("export", tmp_path / "web.vedit", tmp_path / "out.mp4")
    assert result.returncode == 1 and not (tmp_path / "out.mp4").exists()
    assert "웹 편집기에서 내보내세요" in result.stderr

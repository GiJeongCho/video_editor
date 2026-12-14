"""Project files (.vedit): saving and opening edits, and the editor's autosave.

Version 3 holds a web-editor edit. Each file it uses is listed once, with a
path relative to the project file when possible, so a folder holding the
project and its sources can move as a whole:

    {"version": 3,
     "files": {"f1": {"path": "clip.mp4", "kind": "video", "duration": 6000000}},
     "canvas": null,
     "clips": [{"source": "f1", "in": 0, "out": 6000000, ...}],
     "overlays": [...], "sounds": [...], "markers": [...], "subtitles": {...}}

The edit follows timeline.check_edit, with "source" naming a key of "files".
Version 2 is the same without canvas, markers, and subtitles; fields it lacks
take their defaults. Version 1 files from the command-line editor
({"version": 1, "source", "cuts_us"}) open as one clip per kept range.
"""

import json
import os
from pathlib import Path
from uuid import uuid4

from media import inspect_media
from timeline import check_edit, kept_ranges, parse_cuts


KINDS = ("video", "audio", "image", "lut")
DAMAGED = "프로젝트 파일이 손상됐습니다."


def reference(path, folder):
    """Return `path` relative to `folder`, or absolute when that is impossible."""
    try:
        return os.path.relpath(path, folder)
    except ValueError:  # Another Windows drive.
        return str(path)


def write_atomic(path, data):
    """Replace `path` with JSON data so a crash never leaves half a file."""
    temp = path.with_name(f".{path.name}.{uuid4().hex}.tmp")
    try:
        temp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


def save_project(path, edit, sources, relative=True, **extra):
    """Write a checked edit whose sources are ids of `sources` (media with "path").

    `extra` fields (such as an autosave's time) are stored beside the edit.
    """
    files, keys = {}, {}

    def key_of(source_id):
        if source_id not in keys:
            info = sources[source_id]
            keys[source_id] = key = f"f{len(keys) + 1}"
            # A derived copy (reversed, stabilised) is stored as its original and the
            # operation, so it can be made again where the cache does not have it.
            original = info.get("derived", {}).get("path", info["path"])
            files[key] = {"path": reference(original, path.parent) if relative else str(original),
                          "kind": info["kind"]}
            if info.get("derived"):
                files[key]["derive"] = info["derived"]["op"]
            if "duration" in info:
                files[key]["duration"] = info["duration"]
        return keys[source_id]

    def swap(item):
        item = {**item, "source": key_of(item["source"])} if item.get("source") else item
        if (item.get("grade") or {}).get("lut"):
            item["grade"] = {**item["grade"], "lut": key_of(item["grade"]["lut"])}
        return item

    lists = {name: [swap(item) for item in edit[name]] for name in ("clips", "overlays", "sounds")}
    bin_keys = [key_of(source_id) for source_id in edit["bin"]]
    write_atomic(path, {"version": 3, **extra, "files": files, "canvas": edit["canvas"], **lists,
                        "markers": edit["markers"], "thumbnail": edit["thumbnail"], "subtitles": edit["subtitles"],
                        "tracks": edit["tracks"], "bin": bin_keys})


def read_project(path):
    """Read a project file and return (files, edit).

    `files` maps keys to {"path": Path, "kind", "duration" (None if unknown)};
    the files need not exist, so the editor can ask where they moved.
    """
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except ValueError:  # Not UTF-8 or not JSON.
        raise ValueError(f"프로젝트 파일이 아닙니다: {path.name}") from None
    if not isinstance(data, dict) or data.get("version") not in (1, 2, 3):
        raise ValueError(f"지원하지 않는 프로젝트 파일입니다: {path.name}")
    if data["version"] == 1:
        return _read_version_1(data, path)
    entries = data.get("files")
    if not isinstance(entries, dict):
        raise ValueError(DAMAGED)
    files = {}
    for key, entry in entries.items():
        if (not isinstance(entry, dict) or not isinstance(entry.get("path"), str)
                or not entry["path"] or entry.get("kind") not in KINDS):
            raise ValueError(DAMAGED)
        duration = entry.get("duration")
        derive = entry.get("derive")
        files[key] = {"path": (path.parent / entry["path"]).resolve(), "kind": entry["kind"],
                      "duration": duration if type(duration) is int else None,
                      "derive": derive if derive in ("reverse", "stabilize") else None}
    return files, check_edit(data, {key: entry["kind"] for key, entry in files.items()})


def _read_version_1(data, path):
    if not isinstance(data.get("source"), str) or not data["source"]:
        raise ValueError(DAMAGED)
    source = (path.parent / data["source"]).resolve()
    if not source.is_file():
        raise FileNotFoundError(f"원본 파일을 찾을 수 없습니다: {source}")
    info = inspect_media(source)
    if info["kind"] != "video":
        raise ValueError("The source has no video stream.")
    ranges = kept_ranges(parse_cuts(data.get("cuts_us")), info["duration"], info["limit"], info["frame"])
    files = {"f1": {"path": source, "kind": "video", "duration": info["duration"], "derive": None}}
    clips = [{"source": "f1", "in": start, "out": end} for start, end in ranges]
    return files, check_edit({"clips": clips}, {"f1": "video"})


def autosave_summary(path):
    """Describe the last autosave if it holds any video, else {"available": False}."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if data.get("version") in (2, 3) and isinstance(data.get("clips"), list) and data["clips"]:
            project = data.get("project")
            return {"available": True, "saved_at": str(data.get("saved_at", "")),
                    "project": project if isinstance(project, str) else None}
    except (AttributeError, OSError, ValueError):  # None, unreadable, or not a project.
        pass
    return {"available": False}

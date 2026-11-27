"""Command-line cut editor for a single video source."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys

from media import TIMEBASE, inspect_media, seconds
from jobs import FFmpegError
from project import read_project
from render import render_project
from timeline import check_project, kept_ranges, parse_cuts


def timestamp(value):
    """Read seconds, MM:SS, or HH:MM:SS with microsecond precision."""
    parts = value.strip().split(":")
    whole, dot, fraction = parts[-1].partition(".")
    integer_parts = [*parts[:-1], whole]
    if (len(parts) > 3 or not all(part.isascii() and part.isdecimal() for part in integer_parts)
            or (dot and (not fraction.isascii() or not fraction.isdecimal()
                         or len(fraction) > 6))
            or any(int(part) >= 60 for part in integer_parts[1:])):
        raise argparse.ArgumentTypeError(f"Invalid timestamp: {value}")
    total = 0
    for part in integer_parts:
        total = total * 60 + int(part)
    return total * TIMEBASE + int(fraction.ljust(6, "0"))


def cut_range(value):
    start, sep, end = value.partition("-")
    if not sep:
        raise argparse.ArgumentTypeError("Use START-END, for example 00:02-00:05.")
    start, end = timestamp(start), timestamp(end)
    if start >= end:
        raise argparse.ArgumentTypeError("Cut end must be after its start.")
    return [start, end]


def video_info(source):
    info = inspect_media(source)
    if info["kind"] != "video":
        raise ValueError("The source has no video stream.")
    return {**info, "path": source}


def save_project(args):
    source = args.source.resolve(strict=True)
    project = args.project.resolve()
    cuts = args.cut or []
    info = video_info(source)
    kept_ranges(cuts, info["duration"], info["limit"], info["frame"])
    try:
        source_reference = os.path.relpath(source, project.parent)
    except ValueError:  # Source and project may be on different Windows drives.
        source_reference = str(source)
    data = {"version": 1, "source": source_reference, "cuts_us": cuts}
    with project.open("x", encoding="utf-8") as file:
        json.dump(data, file, ensure_ascii=False, indent=2)
        file.write("\n")
    print(f"Saved {project}")


def render(source, cuts, output):
    """Render `source` without the cut ranges to `output`, which must be a new MP4 file."""
    info = video_info(source)
    ranges = kept_ranges(cuts, info["duration"], info["limit"], info["frame"])
    clips = [{"source": "s", "in": start, "out": end} for start, end in ranges]
    render_project(check_project({"clips": clips}, {"s": {**info, "path": source}}), output)


def export_project(args):
    """Export a project made here (version 1) or saved by the web editor (versions 2-3)."""
    files, edit = read_project(args.project.resolve(strict=True))
    if any(overlay["type"] in ("text", "shape") for overlay in edit["overlays"]):
        raise ValueError("텍스트나 도형이 들어 있는 프로젝트는 웹 편집기에서 내보내세요.")
    sources = {}
    for key, entry in files.items():
        if not entry["path"].is_file():
            raise FileNotFoundError(f"원본 파일을 찾을 수 없습니다: {entry['path']}")
        sources[key] = {**inspect_media(entry["path"]), "path": entry["path"]}
    output = args.output.resolve()
    render_project(check_project(edit, sources), output)
    print(f"Exported {output}")


def inspect_source(args):
    info = video_info(args.source.resolve(strict=True))
    print(f"Video: {info['width']}x{info['height']} (as shown), "
          f"{info['rate']} fps (average), {seconds(info['duration'])} s")
    print(f"Audio stream: {info['audio_index'] if info['audio'] else 'none'}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    inspect = commands.add_parser("info", help="Show video dimensions, frame rate, and duration.")
    inspect.add_argument("source", type=Path)
    inspect.set_defaults(run=inspect_source)
    create = commands.add_parser("new", help="Save a project with optional ripple cuts.")
    create.add_argument("source", type=Path)
    create.add_argument("project", type=Path)
    create.add_argument("--cut", type=cut_range, action="append", metavar="START-END")
    create.set_defaults(run=save_project)
    export = commands.add_parser("export", help="Read a saved project and render MP4.")
    export.add_argument("project", type=Path)
    export.add_argument("output", type=Path)
    export.set_defaults(run=export_project)
    args = parser.parse_args()
    try:
        args.run(args)
    except subprocess.CalledProcessError as error:
        print(error.stderr.strip() if error.stderr else f"FFmpeg exited with code {error.returncode}.",
              file=sys.stderr)
        return 1
    except (FFmpegError, OSError, ValueError) as error:
        print(f"Error: {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("Cancelled.", file=sys.stderr)
        return 130
    return 0


if __name__ == "__main__":
    sys.exit(main())

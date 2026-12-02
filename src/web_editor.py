"""Serve the local browser editor and render its timeline with FFmpeg.

The server opens videos, sounds, and pictures by path, streams them to the
page with HTTP range requests, and writes exports next to the first clip's
source, so large recordings are never uploaded or held in browser memory.
"""

import argparse
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import itertools
import json
import mimetypes
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4
import webbrowser

import analysis
import color
import derive
import export_profiles
import transcription
from jobs import Jobs
from media import TIMEBASE, ffmpeg_tool, inspect_media
from project import autosave_summary, read_project, save_project
from render import render_audio, render_project
from timeline import check_edit, check_project


WEB = Path(__file__).resolve().parent / "web"
ASSET_TYPES = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
               ".js": "text/javascript; charset=utf-8"}
ASSET_PATH = re.compile(r"/(?:[a-z0-9-]+/)*[a-z0-9-]+\.(?:html|css|js)")
CHUNK = 1024 * 1024
MAX_REQUEST = 4 * 1024 * 1024
MAX_PICTURE = 20 * 1024 * 1024
MAX_UPLOAD = 50 * 1024 ** 3
SAFE_NAME = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
RANGE = re.compile(r"bytes=(\d*)-(\d*)")
KINDS = {
    "video": ("영상", "*.mp4 *.m4v *.mov *.mkv *.webm *.avi *.ts"),
    "audio": ("소리", "*.mp3 *.wav *.m4a *.aac *.ogg *.flac *.opus *.webm"),
    "image": ("그림", "*.png *.jpg *.jpeg *.webp *.bmp"),
    "project": ("프로젝트", "*.vedit"),
    "lut": ("LUT", "*.cube"),
}
PUBLIC = ("kind", "duration", "width", "height", "frame", "audio", "size")
NO_DIALOG = "파일 선택 창을 열 수 없습니다. 파일 경로를 붙여 넣으세요."
dialog_lock = threading.Lock()


def data_folder():
    """Per-user folder for the autosave: %LOCALAPPDATA%\\video-editor on Windows."""
    base = os.environ.get("LOCALAPPDATA")
    return Path(base) / "video-editor" if base else Path.home() / ".video-editor"


def show_dialog(ask, **options):
    """Run a native tkinter file dialog on this PC; return the path, or None if cancelled."""
    try:
        import tkinter
        from tkinter import filedialog
    except ImportError:
        raise ValueError(NO_DIALOG) from None
    with dialog_lock:  # Tk is used from request threads; show one dialog at a time.
        try:
            root = tkinter.Tk()
        except tkinter.TclError:
            raise ValueError(NO_DIALOG) from None
        try:
            root.withdraw()
            root.attributes("-topmost", True)
            path = getattr(filedialog, ask)(parent=root, **options)
        finally:
            root.destroy()
    return path or None


def choose_file(kind, multiple=False):
    """Ask for a file (or several); "media" offers every kind the editor opens."""
    if kind == "media":
        patterns = " ".join(KINDS[name][1] for name in ("video", "audio", "image"))
        types = [("영상·소리·그림", patterns)] + [KINDS[name] for name in ("video", "audio", "image")]
        title = "가져올 파일 선택"
    else:
        label, patterns = KINDS[kind]
        types, title = [(label, patterns)], f"{label} 파일 선택"
    ask = "askopenfilenames" if multiple else "askopenfilename"
    result = show_dialog(ask, title=title, filetypes=[*types, ("모든 파일", "*.*")])
    if multiple:
        return list(result or [])
    return result


def unique_path(folder, name):
    """A path for `name` in `folder` that does not exist yet ("name (2).ext" ...)."""
    name = SAFE_NAME.sub("_", name.replace("\\", "/").rsplit("/", 1)[-1]).strip(" .") or "file"
    stem, suffix = Path(name).stem, Path(name).suffix
    for number in itertools.count(1):
        candidate = folder / (f"{stem} ({number}){suffix}" if number > 1 else name)
        if not candidate.exists() and not candidate.with_name(candidate.name + ".part").exists():
            return candidate


def choose_project_path(near):
    """Ask where to save a project, starting beside the first video."""
    options = {"initialdir": str(near.parent), "initialfile": f"{near.stem}.vedit"} if near else {}
    return show_dialog("asksaveasfilename", title="프로젝트 저장", defaultextension=".vedit",
                       filetypes=[KINDS["project"]], **options)


def output_path(source, taken=(), extension=".mp4"):
    """Return an unused edited-file path in the source's folder.

    `taken` holds paths that running exports will create.
    """
    for number in itertools.count(1):
        suffix = f" ({number})" if number > 1 else ""
        candidate = source.with_name(f"{source.stem}-편집{suffix}{extension}")
        if not candidate.exists() and candidate not in taken:
            return candidate


def asset(path):
    """The editor page file for a URL path, or None; only files under web/ are served."""
    if path == "/":
        path = "/index.html"
    if not ASSET_PATH.fullmatch(path):
        return None
    file = (WEB / path.lstrip("/")).resolve()
    return file if file.is_relative_to(WEB) and file.is_file() else None


class EditorHandler(BaseHTTPRequestHandler):
    def respond(self, status, content_type, size):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(size))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

    def send_json(self, status, data):
        body = json.dumps(data, ensure_ascii=False).encode()
        self.respond(status, "application/json; charset=utf-8", len(body))
        self.wfile.write(body)

    def message(self, status, message):
        self.send_json(status, {"message": message})

    def local_host(self):
        # Rejects DNS-rebinding requests that reach 127.0.0.1 under another name.
        return self.headers.get("Host") == f"127.0.0.1:{self.server.server_port}"

    def do_GET(self):
        url = urlsplit(self.path)
        if url.path.startswith(("/api/thumb/", "/api/peaks/", "/api/lut/")):
            if not self.local_host():
                self.send_error(403)
                return
            try:
                self.send_analysis(url)
            except ConnectionError:
                pass
            return
        if self.path == "/api/status":
            try:
                ffmpeg_tool("ffmpeg")
                ffmpeg_tool("ffprobe")
            except ValueError as error:
                self.message(503, str(error))
            else:
                self.message(200, "FFmpeg 준비됨")
            return
        if self.path == "/api/autosave":
            if not self.local_host():
                self.send_error(403)
                return
            self.send_json(200, autosave_summary(self.server.autosave))
            return
        if self.path == "/api/jobs" or self.path.startswith("/api/jobs/"):
            if not self.local_host():
                self.send_error(403)
                return
            if self.path == "/api/jobs":
                self.send_json(200, {"jobs": self.server.jobs.listing()})
                return
            job = self.server.jobs.get(self.path.removeprefix("/api/jobs/"))
            if job is None:
                self.send_error(404)
                return
            self.send_json(200, job.public())
            return
        if self.path.startswith("/api/media/"):
            if not self.local_host():
                self.send_error(403)
                return
            source = self.server.sources.get(self.path.removeprefix("/api/media/"))
            if source is None:
                self.send_error(404)
                return
            try:
                self.send_media(source["path"])
            except ConnectionError:  # The browser drops media requests when it seeks.
                pass
            return
        if self.path == "/favicon.ico":
            self.send_response(204)
            self.end_headers()
            return
        file = asset(self.path)
        if file is None:
            self.send_error(404)
            return
        body = file.read_bytes()
        self.respond(200, ASSET_TYPES[file.suffix], len(body))
        self.wfile.write(body)

    def send_analysis(self, url):
        """Thumbnails and waveform peaks for the timeline, cached."""
        kind, _, token = url.path.removeprefix("/api/").partition("/")
        source = self.server.sources.get(token)
        if source is None:
            self.send_error(404)
            return
        try:
            if kind == "lut":
                if source["kind"] != "lut":
                    self.send_error(404)
                    return
                size, values = color.parse_cube(source["path"].read_text(encoding="utf-8", errors="replace"))
                body = bytes(round(min(max(value, 0.0), 1.0) * 255) for rgb in values for value in (*rgb, 1.0))
                content_type = "application/octet-stream"
            elif kind == "thumb":
                if source["kind"] != "video":
                    self.send_error(404)
                    return
                at = int(parse_qs(url.query).get("t", ["0"])[0])
                at = max(0, min(at, source["duration"] - source["frame"]))
                key = analysis.cache_key(source["path"], "thumb", at)
                body = self.server.thumbs.get(key) or self.server.thumbs.put(
                    key, analysis.thumbnail(source["path"], at, source["video_index"]))
                content_type = "image/jpeg"
            else:
                if source.get("audio_index") is None:
                    self.send_error(404)
                    return
                body = self.server.peaks_of(source)
                content_type = "application/octet-stream"
        except (subprocess.CalledProcessError, ValueError, OSError):
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "private, max-age=86400")
        self.end_headers()
        self.wfile.write(body)

    def send_media(self, path):
        """Send the file, or the byte range the preview asked for so it can seek."""
        size = path.stat().st_size
        start, end, status = 0, size - 1, 200
        match = RANGE.fullmatch(self.headers.get("Range", "").strip())
        if match and any(match.groups()):
            first, last = match.groups()
            if first:
                start = int(first)
                end = min(int(last), size - 1) if last else size - 1
            else:  # "bytes=-N" asks for the last N bytes.
                start = max(size - int(last), 0)
            if start > end:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            status = 206
        self.send_response(status)
        self.send_header("Content-Type",
                         mimetypes.guess_type(path.name)[0] or "application/octet-stream")
        self.send_header("Content-Length", str(end - start + 1))
        self.send_header("Accept-Ranges", "bytes")
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        with path.open("rb") as file:
            file.seek(start)
            remaining = end - start + 1
            while remaining:
                chunk = file.read(min(remaining, CHUNK))
                if not chunk:
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)

    def do_POST(self):
        routes = {"/api/browse": self.browse, "/api/open": self.open_source,
                  "/api/picture": self.save_picture, "/api/export": self.export,
                  "/api/captions": self.captions,
                  "/api/silence": self.silence,
                  "/api/audio-preview": self.audio_preview,
                  "/api/project/open": self.open_project, "/api/project/save": self.save_project,
                  "/api/autosave": self.autosave, "/api/autosave/restore": self.restore_autosave,
                  "/api/reveal": self.reveal, "/api/frame": self.save_frame,
                  "/api/derive": self.derive}
        url = urlsplit(self.path)
        route = routes.get(self.path)
        if url.path == "/api/upload":
            route = lambda: self.upload(parse_qs(url.query))  # noqa: E731
        cancel = re.fullmatch(r"/api/jobs/([\w-]+)/cancel", self.path)
        if cancel:
            route = lambda: self.cancel_job(cancel.group(1))  # noqa: E731
        if route is None:
            self.send_error(404)
            return
        if (not self.local_host()
                or self.headers.get("Origin") != f"http://127.0.0.1:{self.server.server_port}"):
            self.send_error(403)
            return
        try:
            route()
        except ConnectionError:
            return
        except subprocess.CalledProcessError:
            self.message(422, "FFmpeg가 파일을 처리하지 못했습니다. 실행 창의 오류를 확인하세요.")
        except (OSError, ValueError) as error:
            self.message(422, str(error))

    def read_body(self, limit):
        size = int(self.headers.get("Content-Length") or 0)
        if not 0 <= size <= limit:
            raise ValueError("요청이 너무 큽니다.")
        return self.rfile.read(size)

    def read_json(self):
        data = json.loads(self.read_body(MAX_REQUEST) or b"{}")
        if not isinstance(data, dict):
            raise ValueError("잘못된 요청입니다.")
        return data

    def register(self, path, derived=None):
        return self.server.register(path, derived)

    def derive(self):
        """Start making a reversed or stabilised copy; the job's result is the new file."""
        data = self.read_json()
        source = self.server.sources.get(data.get("source"))
        operation = data.get("op")
        if source is None or source["kind"] != "video" or operation not in derive.OPERATIONS:
            raise ValueError("만들 수 없는 작업입니다.")
        original = source.get("derived", {}).get("path", source["path"])
        if source.get("derived"):  # Work from the original file, not a copy of it.
            source = {**inspect_media(original), "path": original}
        output = derive.derived_path(self.server.folder("cache"), original, operation)
        server = self.server

        def work(job):
            if not output.is_file():
                derive.make(operation, source, output, job)
            return server.register(output, {"op": operation, "path": original})

        job = self.server.jobs.submit(operation, f"{original.name} {derive.OPERATIONS[operation]}", work)
        self.send_json(200, job.public())

    def browse(self):
        data = self.read_json()
        kind = data.get("kind", "video")
        if kind not in KINDS and kind != "media":
            raise ValueError("알 수 없는 파일 종류입니다.")
        if data.get("multiple"):
            self.send_json(200, {"paths": choose_file(kind, multiple=True)})
        else:
            self.send_json(200, {"path": choose_file(kind)})

    def upload(self, query):
        """Copy a file dropped on the page into the editor's media folder, then open it."""
        name = query.get("name", [""])[0]
        size = int(self.headers.get("Content-Length") or -1)
        recorded = query.get("recorded") == ["1"]
        if not name or not 0 < size <= MAX_UPLOAD:
            raise ValueError("가져올 파일이 없습니다.")
        folder = self.server.folder("media")
        with self.server.lock:  # Two uploads of one name must not pick the same path.
            path = unique_path(folder, name)
            if recorded and path.suffix.lower() not in (".webm", ".ogg", ".m4a"):
                raise ValueError("브라우저 녹음 형식이 지원되지 않습니다.")
            partial = path.with_name(path.name + ".part")
            partial.touch()
        remuxed = folder / f".{uuid4().hex}{path.suffix}"
        try:
            with partial.open("wb") as file:
                remaining = size
                while remaining:
                    chunk = self.rfile.read(min(remaining, CHUNK))
                    if not chunk:
                        raise ConnectionError("Upload ended early.")
                    file.write(chunk)
                    remaining -= len(chunk)
            if recorded:
                # MediaRecorder may omit duration and seek information in WebM.
                # Finalize the container while copying the existing audio packets.
                subprocess.run([ffmpeg_tool("ffmpeg"), "-v", "error", "-nostdin", "-i", str(partial),
                                "-map", "0:a:0", "-c:a", "copy", str(remuxed)],
                               capture_output=True, check=True)
                remuxed.rename(path)
            else:
                partial.rename(path)
        except subprocess.CalledProcessError:
            raise ValueError("브라우저 녹음의 소리 트랙을 읽을 수 없습니다.") from None
        finally:
            partial.unlink(missing_ok=True)
            if recorded:
                remuxed.unlink(missing_ok=True)
        try:
            self.send_json(200, self.register(path))
        except ValueError:
            path.unlink(missing_ok=True)
            raise

    def save_frame(self):
        """Save the frame of a video at a time as a picture (a freeze frame)."""
        data = self.read_json()
        source = self.server.sources.get(data.get("source"))
        at = data.get("t")
        if source is None or source["kind"] != "video" or type(at) is not int or at < 0:
            raise ValueError("정지 화면을 만들 영상을 찾을 수 없습니다.")
        at = min(at, max(0, source["duration"] - source["frame"]))
        path = unique_path(self.server.folder("frames"),
                           f"{source['path'].stem}-{at // 1000:07d}ms.png")
        analysis.frame_png(source["path"], at, path, source["video_index"])
        self.send_json(200, self.register(path))

    def open_source(self):
        data = self.read_json()
        value, kind = data.get("path"), data.get("kind")
        if not isinstance(value, str) or not value.strip().strip('"'):
            raise ValueError("파일 경로를 입력하세요.")
        # Explorer's "Copy as path" wraps the path in quotes.
        path = Path(value.strip().strip('"'))
        if not path.is_absolute():
            raise ValueError("C:\\로 시작하는 전체 경로를 입력하세요.")
        if not path.is_file():
            raise ValueError(f"파일을 찾을 수 없습니다: {path}")
        opened = self.register(path.resolve())
        if kind in KINDS and opened["kind"] != kind:
            raise ValueError(f"{path.name}은(는) {KINDS[kind][0]} 파일이 아닙니다.")
        self.send_json(200, opened)

    def save_picture(self):
        """Keep a PNG the page drew (a text caption) so the export can overlay it."""
        body = self.read_body(MAX_PICTURE)
        if not body.startswith(PNG_SIGNATURE):
            raise ValueError("PNG 그림만 받을 수 있습니다.")
        path = self.server.scratch_folder() / f"{uuid4().hex}.png"
        path.write_bytes(body)
        self.send_json(200, self.register(path))

    def export(self):
        """Start rendering the page's edit; the page follows the job until it ends."""
        data = self.read_json()
        project = check_project(data.get("project"), self.server.sources, data.get("captionImages"))
        profile = export_profiles.options(data.get("options"))
        extension = export_profiles.format_info(profile)[0]
        first = next((clip["source"]["path"] for clip in project["clips"] if "source" in clip),
                     None)
        if first is None:
            raise ValueError("단색 클립만으로는 저장할 폴더를 정할 수 없습니다. 영상이나 사진을 넣어 주세요.")
        def work(job):
            output = output_path(first, extension=extension)
            job.title = f"{output.name} 내보내기"
            encoder = render_project(project, output, job, profile)
            return {"path": str(output), "name": output.name, "encoder": encoder}

        job = self.server.jobs.submit("export", f"{first.stem} {extension[1:].upper()} 내보내기", work)
        self.send_json(200, job.public())

    def captions(self):
        data = self.read_json()
        language = data.get("language", "auto")
        if language not in transcription.LANGUAGES:
            raise ValueError("지원하지 않는 자막 언어입니다.")
        project = check_project(data.get("project"), self.server.sources)
        program = transcription.executable()
        workspace = self.server.folder("jobs")
        job = self.server.jobs.submit("captions", "자동 자막", lambda job: transcription.generate(
            project, program, language, workspace, job))
        self.send_json(200, job.public())

    def silence(self):
        data = self.read_json()
        threshold, minimum = data.get("threshold", -35), data.get("minimum", 0.5)
        if type(threshold) not in (int, float) or not -80 <= threshold <= -10:
            raise ValueError("무음 기준은 -80~-10dB여야 합니다.")
        if type(minimum) not in (int, float) or not 0.1 <= minimum <= 10:
            raise ValueError("최소 무음 길이는 0.1~10초여야 합니다.")
        project = check_project(data.get("project"), self.server.sources)
        workspace = self.server.folder("jobs")
        job = self.server.jobs.submit("silence", "무음 구간 찾기", lambda job: analysis.silences(
            project, threshold, minimum, workspace, job))
        self.send_json(200, job.public())

    def audio_preview(self):
        data = self.read_json()
        project = check_project(data.get("project"), self.server.sources)
        start = data.get("start", 0)
        if type(start) is not int or not 0 <= start < project["total"]:
            raise ValueError("소리를 확인할 위치를 타임라인 안에서 고르세요.")
        end = min(start + 8 * TIMEBASE, project["total"])
        folder = self.server.scratch_folder()

        def work(job):
            path = folder / f"{uuid4().hex}.wav"
            try:
                render_audio(project, path, job, preview_range=(start, end))
                opened = self.server.register(path)
                return {"media": opened["id"], "start": start, "end": end}
            except Exception:
                path.unlink(missing_ok=True)
                raise
            finally:
                path.with_suffix(".filters.txt").unlink(missing_ok=True)

        job = self.server.jobs.submit("audio-preview", "처리된 소리 미리 듣기", work)
        self.send_json(200, job.public())

    def cancel_job(self, job_id):
        self.read_json()
        job = self.server.jobs.cancel(job_id)
        if job is None:
            raise ValueError("작업을 찾을 수 없습니다.")
        self.send_json(200, job.public())

    def reveal(self):
        """Show a finished export in Explorer (only paths this server wrote)."""
        job = self.server.jobs.get(str(self.read_json().get("job")))
        if job is None or job.state != "done" or not (job.result or {}).get("path"):
            raise ValueError("열 수 있는 결과 파일이 없습니다.")
        path = Path(job.result["path"])
        if not path.exists():
            raise ValueError(f"파일을 찾을 수 없습니다: {path}")
        if os.name == "nt":
            subprocess.Popen(["explorer", "/select,", str(path)])
        else:
            webbrowser.open(path.parent.as_uri())
        self.send_json(200, {"shown": True})

    def checked_edit(self, data):
        return check_edit(data, {key: info["kind"] for key, info in self.server.sources.items()})

    def given_path(self, value, what):
        if not isinstance(value, str) or not value.strip().strip('"'):
            raise ValueError(f"{what} 경로를 입력하세요.")
        path = Path(value.strip().strip('"'))
        if not path.is_absolute():
            raise ValueError("C:\\로 시작하는 전체 경로를 입력하세요.")
        return path

    def save_project(self):
        """Save the page's edit; with no path, ask where (Save As)."""
        data = self.read_json()
        edit = self.checked_edit(data.get("edit"))
        if not edit["clips"]:
            raise ValueError("저장할 영상이 없습니다.")
        value = data.get("path")
        if value is None:
            value = choose_project_path(self.server.sources[edit["clips"][0]["source"]]["path"])
            if value is None:
                self.send_json(200, {"path": None})
                return
        path = self.given_path(value, "프로젝트")
        if path.suffix.lower() != ".vedit":
            path = path.with_name(path.name + ".vedit")
        save_project(path, edit, self.server.sources)
        self.send_json(200, {"path": str(path), "name": path.name})

    def open_project(self):
        """Open a project file; with no path, ask which one."""
        value = self.read_json().get("path")
        if value is None:
            value = choose_file("project")
            if value is None:
                self.send_json(200, {"path": None})
                return
        path = self.given_path(value, "프로젝트")
        if not path.is_file():
            raise ValueError(f"프로젝트 파일을 찾을 수 없습니다: {path}")
        path = path.resolve()
        self.send_json(200, self.load(path, str(path)))

    def load(self, project_file, reported_path):
        """Open every file a project uses; list the ones that moved or changed kind."""
        files, edit = read_project(project_file)
        opened, missing, rederive = {}, [], []
        for key, entry in files.items():
            if entry["path"].is_file() and entry.get("derive"):
                made = derive.derived_path(self.server.folder("cache"), entry["path"], entry["derive"])
                if made.is_file():
                    opened[key] = self.register(made, {"op": entry["derive"], "path": entry["path"]})
                else:  # Open the original for now; the page asks for the copy again.
                    opened[key] = self.register(entry["path"])
                    rederive.append({"key": key, "op": entry["derive"], "id": opened[key]["id"]})
                continue
            if entry["path"].is_file():
                try:
                    info = self.register(entry["path"])
                except ValueError:
                    info = None
                if info is not None and info["kind"] == entry["kind"]:
                    opened[key] = info
                    continue
            missing.append({"key": key, "kind": entry["kind"], "path": str(entry["path"]),
                            "name": entry["path"].name, "duration": entry["duration"]})
        name = Path(reported_path).name if reported_path else None
        return {"path": reported_path, "name": name, "edit": edit, "files": opened, "missing": missing,
                "rederive": rederive}

    def autosave(self):
        """Keep the latest edit so it can be restored after a crash or a closed tab."""
        data = self.read_json()
        if self.server.autosave is None:
            self.send_json(200, {"saved": False})
            return
        edit = self.checked_edit(data.get("edit"))
        project = data.get("project") if isinstance(data.get("project"), str) else None
        self.server.autosave.parent.mkdir(parents=True, exist_ok=True)
        save_project(self.server.autosave, edit, self.server.sources, relative=False,
                     saved_at=datetime.now().isoformat(timespec="seconds"), project=project)
        self.send_json(200, {"saved": True})

    def restore_autosave(self):
        self.read_json()
        summary = autosave_summary(self.server.autosave)
        if not summary["available"]:
            raise ValueError("복구할 편집이 없습니다.")
        self.send_json(200, self.load(self.server.autosave, summary["project"]))


class EditorServer(ThreadingHTTPServer):
    # HTTPServer sets SO_REUSEADDR, which on Windows lets a second editor bind the
    # same port and receive requests meant for the first, so claim it exclusively.
    allow_reuse_address = os.name != "nt"

    def __init__(self, address, handler, autosave=None, data=None):
        self.sources = {}  # Id -> inspected media with its path.
        self.pictures = None  # Folder for captions drawn by the page, made on first use.
        self.autosave = autosave  # Autosave file; None turns autosave off.
        # Folder for imported files, freeze frames, and caches; a temporary one
        # (removed on close) when None.
        self.data, self.temporary_data = data, None
        self.thumbs = analysis.Cache(3000)
        self.peaks = analysis.Cache(64)
        self.jobs = Jobs()
        self.lock = threading.Lock()
        super().__init__(address, handler)

    def server_bind(self):
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()

    def register(self, path, derived=None):
        """Inspect a file and give the page an id for it.

        `derived` ({"op", "path"}) marks a reversed or stabilised copy of a file.
        """
        try:
            info = inspect_media(path)
        except subprocess.CalledProcessError:
            raise ValueError(f"파일을 읽을 수 없습니다: {path.name}") from None
        token = secrets.token_urlsafe(16)
        self.sources[token] = {**info, "path": path, **({"derived": derived} if derived else {})}
        name = path.name
        if derived:
            name = f"{derived['path'].name} ({derive.OPERATIONS[derived['op']]})"
        return {"id": token, "name": name, "path": str(derived["path"] if derived else path),
                **({"derived": derived["op"]} if derived else {}),
                **{key: info[key] for key in PUBLIC if key in info}}

    def folder(self, name):
        if self.data is None and self.temporary_data is None:
            self.temporary_data = Path(tempfile.mkdtemp(prefix="video-editor-data-"))
        folder = (self.data or self.temporary_data) / name
        folder.mkdir(parents=True, exist_ok=True)
        return folder

    def scratch_folder(self):
        with self.lock:
            if self.pictures is None:
                self.pictures = Path(tempfile.mkdtemp(prefix="video-editor-pictures-"))
            return self.pictures

    def peaks_of(self, source):
        """Waveform peaks of a file, kept in memory and in the cache folder."""
        key = analysis.cache_key(source["path"], "peaks", source["audio_index"])
        found = self.peaks.get(key)
        if found is not None:
            return found
        file = self.folder("cache") / f"{key}.peaks"
        if file.is_file():
            return self.peaks.put(key, file.read_bytes())
        data = analysis.peaks(source["path"], source["audio_index"])
        file.write_bytes(data)
        return self.peaks.put(key, data)

    def server_close(self):
        super().server_close()
        self.jobs.close()
        if self.temporary_data is not None:
            shutil.rmtree(self.temporary_data, ignore_errors=True)
        if self.pictures is not None:
            shutil.rmtree(self.pictures, ignore_errors=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()
    try:
        server = EditorServer(("127.0.0.1", args.port), EditorHandler,
                              autosave=data_folder() / "autosave.vedit", data=data_folder())
    except OSError as error:
        print(f"{args.port}번 포트를 열 수 없습니다: {error}\n"
              "이미 실행 중인 편집기 창을 닫거나 --port로 다른 포트를 지정하세요.",
              file=sys.stderr)
        return 1
    with server:
        url = f"http://127.0.0.1:{server.server_port}/"
        print(f"Video Editor: {url}", flush=True)
        if not args.no_browser:
            webbrowser.open(url)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())

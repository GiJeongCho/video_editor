"""Generate editable subtitle cues with the locally installed WhisperX CLI."""

from collections import deque
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

from derive import part
from media import TIMEBASE, ffmpeg_tool
from render import render_audio
from timeline import MAX_ITEMS


LANGUAGES = ("auto", "ko", "en", "ja")
PROGRESS = re.compile(r"Progress:\s+(\d+(?:\.\d+)?)%")


def executable():
    configured = os.environ.get("VIDEO_EDITOR_WHISPERX")
    if configured:
        path = Path(configured).expanduser()
        if path.is_file():
            return path.resolve()
        raise ValueError("VIDEO_EDITOR_WHISPERX에 지정한 실행 파일을 찾을 수 없습니다.")
    local = Path.home() / "anaconda3" / "envs" / "whisperX" / "Scripts" / "whisperx.exe"
    if local.is_file():
        return local
    found = shutil.which("whisperx")
    if found:
        return Path(found).resolve()
    raise ValueError("WhisperX를 찾을 수 없습니다. VIDEO_EDITOR_WHISPERX에 실행 파일을 지정하세요.")


def read_cues(result, total):
    items = []
    for segment in result["segments"]:
        start = max(0, round(segment["start"] * TIMEBASE))
        end = min(total, round(segment["end"] * TIMEBASE))
        text = segment["text"].strip()[:500]
        if text and start < end:
            items.append({"start": start, "end": end, "text": text})
    if len(items) > MAX_ITEMS:
        raise ValueError("자동 자막이 5,000개를 넘습니다. 영상을 나눠서 실행하세요.")
    return sorted(items, key=lambda item: item["start"])


def generate(project, program, language, workspace, job):
    environment = os.environ.copy()
    ffmpeg = Path(ffmpeg_tool("ffmpeg")).parent
    conda = program.parent.parent
    environment["PATH"] = os.pathsep.join(map(str, (
        ffmpeg, conda / "Library" / "bin", conda, program.parent, environment.get("PATH", ""),
    )))
    environment.update(PYTHONUTF8="1", PYTHONUNBUFFERED="1", HF_HUB_OFFLINE="1")
    models = Path(__file__).resolve().parents[1] / ".video-editor-models"
    local_model = models / "whisper-base"
    if (models / "torch").is_dir():
        environment.setdefault("TORCH_HOME", str(models / "torch"))
    model = environment.get("VIDEO_EDITOR_WHISPER_MODEL") or (
        str(local_model) if (local_model / "model.bin").is_file() else "base")
    with tempfile.TemporaryDirectory(prefix="whisper-", dir=workspace) as directory:
        folder = Path(directory)
        audio = folder / "timeline.wav"
        render_audio(project, audio, part(job, 0, 0.15))
        command = [str(program), audio.name, "--model", model, "--model_cache_only", "True",
                   "--output_format", "json", "--no_align", "--batch_size", "4", "--print_progress", "True",
                   "--vad_method", "silero", "--verbose", "False"]
        if language != "auto":
            command += ["--language", language]
        device = environment.get("VIDEO_EDITOR_WHISPER_DEVICE", "cuda")
        if device not in ("cuda", "cpu"):
            raise ValueError("VIDEO_EDITOR_WHISPER_DEVICE는 cuda 또는 cpu여야 합니다.")
        errors = run(command, device, folder, environment, job)
        if errors and device == "cuda":
            errors = run(command, "cpu", folder, environment, job)
        if errors:
            raise ValueError(f"WhisperX 실행 실패. 설치와 캐시된 모델({model})을 확인하세요. {errors}")
        result = json.loads((folder / "timeline.json").read_text(encoding="utf-8"))
        return {"items": read_cues(result, project["total"])}


def run(command, device, folder, environment, job):
    job.check()
    compute = "float16" if device == "cuda" else "int8"
    tail = deque(maxlen=6)
    with subprocess.Popen([*command, "--device", device, "--compute_type", compute],
                          cwd=folder, env=environment, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace") as process:
        job.process = process
        try:
            if job.cancelled.is_set():
                process.terminate()
            for line in process.stdout:
                match = PROGRESS.search(line)
                if match:
                    job.report(0.15 + min(100, float(match[1])) * 0.008)
                elif line.strip():
                    tail.append(line.strip())
            status = process.wait()
            job.check()
        finally:
            job.process = None
    if status:
        return " ".join(tail)[-700:] or f"종료 코드 {status}"
    return None

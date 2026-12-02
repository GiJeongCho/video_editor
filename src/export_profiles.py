"""Options and encoders for the web editor's exports."""

from fractions import Fraction
from pathlib import Path
import subprocess

FORMATS = {
    "mp4": (".mp4", "libx264", "aac", ["-movflags", "+faststart"]),
    "mov": (".mov", "libx264", "aac", ["-movflags", "+faststart"]),
    "webm": (".webm", "libvpx-vp9", "libopus", []),
}
QUALITY = {"high": (15, 24), "standard": (18, 30), "compact": (23, 36)}
ENCODERS = ("cpu", "auto")


def options(value=None):
    if value is None:
        value = {}
    if not isinstance(value, dict):
        raise ValueError("내보내기 설정이 잘못됐습니다.")
    format_name = value.get("format", "mp4")
    quality = value.get("quality", "standard")
    encoder = value.get("encoder", "cpu")
    fit = value.get("fit", "pad")
    if not isinstance(format_name, str) or format_name not in FORMATS:
        raise ValueError("지원하지 않는 파일 형식입니다.")
    if not isinstance(quality, str) or quality not in QUALITY or encoder not in ENCODERS or fit not in ("pad", "crop"):
        raise ValueError("내보내기 설정이 잘못됐습니다.")
    width, height = value.get("width"), value.get("height")
    if (width, height) != (None, None):
        if any(type(edge) is not int or not 16 <= edge <= 8192 or edge % 2 for edge in (width, height)):
            raise ValueError("가로와 세로는 16~8192 사이의 짝수여야 합니다.")
    fps = value.get("fps")
    if fps is not None:
        if type(fps) not in (int, float) or not 1 <= fps <= 240:
            raise ValueError("출력 프레임 레이트는 1~240fps여야 합니다.")
        fps = Fraction(fps).limit_denominator(1001)
    return {"format": format_name, "quality": quality, "encoder": encoder, "fit": fit,
            "width": width, "height": height, "fps": fps}


def format_info(profile):
    return FORMATS[profile["format"]]


def video_settings(profile, gpu=False):
    _, codec, _, _ = format_info(profile)
    h264, vp9 = QUALITY[profile["quality"]]
    if gpu:
        return ["-c:v", "h264_nvenc", "-preset", "p4", "-rc", "vbr", "-cq", str(h264 + 1), "-b:v", "0"]
    if codec == "libvpx-vp9":
        return ["-c:v", codec, "-crf", str(vp9), "-b:v", "0", "-row-mt", "1"]
    return ["-c:v", codec, "-preset", "fast", "-crf", str(h264)]


def nvenc_tool(preferred):
    """Find an FFmpeg whose NVENC build works with the currently installed driver."""
    local = Path(__file__).resolve().parents[1] / ".video-editor-tools" / "ffmpeg" / "bin" / "ffmpeg.exe"
    for program in dict.fromkeys((preferred, str(local))):
        if _probe_nvenc(program):
            return program
    return None


def _probe_nvenc(program):
    try:
        result = subprocess.run(
            [program, "-v", "error", "-nostdin", "-f", "lavfi", "-i", "color=s=512x512:r=30",
             "-frames:v", "1", "-c:v", "h264_nvenc", "-f", "null", "-"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return result.returncode == 0

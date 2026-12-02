"""Background jobs: exports and other long FFmpeg work with progress and cancel.

Heavy jobs (renders, transcodes) run one at a time in submission order; light
jobs (thumbnails, waveforms) start at once on their own thread. The page polls
a job's public state and may cancel it.
"""

from collections import deque
import queue
import secrets
import subprocess
import sys
import threading
import time


class Cancelled(Exception):
    """The job was cancelled before it finished."""


class FFmpegError(RuntimeError):
    """FFmpeg exited with an error; the message is its last output lines."""


class Job:
    def __init__(self, kind, title):
        self.id = secrets.token_urlsafe(9)
        self.kind, self.title = kind, title
        self.state = "queued"  # queued, running, done, failed, cancelled
        self.progress = 0.0
        self.result = self.error = None
        self.created = time.monotonic()
        self.started = self.finished = None
        self.cancelled = threading.Event()
        self.commit_lock = threading.Lock()
        self.committed = False
        self.process = None

    def check(self):
        """Raise Cancelled when the job was cancelled; call it between steps."""
        if self.cancelled.is_set():
            raise Cancelled()

    def report(self, fraction):
        self.progress = min(1.0, max(self.progress, fraction))

    def commit(self, publish):
        """Publish the finished result once, atomically with respect to cancellation."""
        with self.commit_lock:
            self.check()
            publish()
            self.committed = True

    def cancel(self):
        with self.commit_lock:
            if self.committed:
                return
            self.cancelled.set()
            process = self.process
            if process is not None and process.poll() is None:
                try:
                    process.terminate()
                except ProcessLookupError:
                    pass

    def public(self):
        now = time.monotonic()
        elapsed = (self.finished or now) - self.started if self.started else 0.0
        eta = None
        if self.state == "running" and self.progress > 0.02:
            eta = round(elapsed / self.progress * (1 - self.progress), 1)
        return {"id": self.id, "kind": self.kind, "title": self.title, "state": self.state,
                "progress": round(self.progress, 4), "elapsed": round(elapsed, 1), "eta": eta,
                "result": self.result, "error": self.error}


class Jobs:
    def __init__(self):
        self.items = {}
        self.lock = threading.Lock()
        self.heavy = queue.Queue()
        self.worker = None

    def submit(self, kind, title, work, heavy=True):
        """Start `work(job)`; its return value becomes the job's result."""
        job = Job(kind, title)
        with self.lock:
            self.items[job.id] = job
            if heavy:
                if self.worker is None:
                    self.worker = threading.Thread(target=self._drain, daemon=True)
                    self.worker.start()
                self.heavy.put((job, work))
        if not heavy:
            threading.Thread(target=self._run, args=(job, work), daemon=True).start()
        return job

    def get(self, job_id):
        return self.items.get(job_id)

    def listing(self):
        with self.lock:
            return [job.public() for job in sorted(self.items.values(), key=lambda job: job.created)]

    def cancel(self, job_id):
        job = self.items.get(job_id)
        if job is None:
            return None
        job.cancel()
        return job

    def close(self):
        for job_id in list(self.items):
            self.cancel(job_id)

    def _drain(self):
        while True:
            job, work = self.heavy.get()
            self._run(job, work)

    @staticmethod
    def _run(job, work):
        if job.cancelled.is_set():
            job.state = "cancelled"
            return
        job.state, job.started = "running", time.monotonic()
        try:
            result = work(job)
            job.check()
            job.result, job.progress, job.state = result, 1.0, "done"
        except Cancelled:
            job.state = "cancelled"
        except subprocess.CalledProcessError:
            job.state, job.error = "failed", "FFmpeg가 작업을 마치지 못했습니다."
        except (FFmpegError, OSError, ValueError) as error:
            job.state, job.error = ("cancelled", None) if job.cancelled.is_set() else ("failed", str(error))
        except Exception as error:  # Report anything else instead of leaving the job running.
            job.state, job.error = "failed", f"예상하지 못한 오류: {error}"
            raise
        finally:
            job.finished = time.monotonic()
            job.process = None


def run_ffmpeg(command, total_ticks, job=None, cwd=None, on_log=None):
    """Run FFmpeg, reporting progress over `total_ticks` of output to `job`.

    Raises Cancelled when the job is cancelled, FFmpegError when FFmpeg fails.
    """
    command = [command[0], "-progress", "pipe:1", "-nostats", *command[1:]]
    process = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                               stderr=subprocess.PIPE, cwd=cwd, text=True, encoding="utf-8",
                               errors="replace")
    if job is not None:
        job.process = process
        if job.cancelled.is_set():
            process.terminate()
    tail = deque(maxlen=30)

    def read_errors():
        for line in process.stderr:
            tail.append(line.rstrip())
            if on_log:
                on_log(line)
            else:
                print(line, end="", file=sys.stderr, flush=True)

    reader = threading.Thread(target=read_errors, daemon=True)
    reader.start()
    for line in process.stdout:
        key, _, value = line.strip().partition("=")
        if key == "out_time_us" and value.lstrip("-").isdecimal() and job is not None and total_ticks:
            job.report(int(value) / total_ticks)
    process.wait()
    reader.join()
    if job is not None:
        job.process = None
        job.check()
    if process.returncode != 0:
        lines = [line for line in tail if line.strip()]
        raise FFmpegError("FFmpeg 오류: " + (lines[-1] if lines else f"종료 코드 {process.returncode}"))

"""Process faults use synthetic pipes only; no camera or installed Helper."""

from __future__ import annotations

import subprocess
import sys
import threading
import time

import numpy as np
import pytest

from procuremate_agent.cameras.capture_process import CaptureProcess, CaptureTimeout

PRELUDE = """
import sys, json, struct, time
def send(header, pixels=b''):
    meta = json.dumps(header).encode()
    sys.stdout.buffer.write(struct.pack('!I',len(meta)) + meta + pixels)
    sys.stdout.buffer.flush()
sys.stdin.buffer.readline()
"""


@pytest.mark.parametrize("fault", ["open", "read", "partial"])
def test_native_stall_is_terminated_and_reaped(fault: str, monkeypatch) -> None:
    children: list[subprocess.Popen] = []
    original = subprocess.Popen

    def spawn(*args, **kwargs):
        child = original(*args, **kwargs)
        children.append(child)
        return child

    monkeypatch.setattr(subprocess, "Popen", spawn)
    script = PRELUDE
    if fault != "open":
        script += "send({'opened':True})\nsys.stdin.buffer.readline()\n"
    if fault == "partial":
        script += "sys.stdout.buffer.write(struct.pack('!I',40)+b'{');sys.stdout.buffer.flush()\n"
    script += "time.sleep(60)"
    started = time.monotonic()
    with pytest.raises(CaptureTimeout, match="timed out"):
        capture = CaptureProcess(
            "rtsp://user:secret@fixture/stream1",
            command=[sys.executable, "-c", script],
            open_timeout=0.4,
            read_timeout=0.4,
        )
        capture.read()
    assert time.monotonic() - started < 4
    assert len(children) == 1 and children[0].poll() is not None
    assert "secret" not in " ".join(children[0].args)


def test_decodes_local_pixels_and_reaps_without_native_release() -> None:
    script = (
        PRELUDE
        + """
send({'opened':True})
sys.stdin.buffer.readline()
send({'shape':[2,2,3], 'size':12}, bytes(range(12)))
time.sleep(60)  # simulate a backend that would hang in release()
"""
    )
    capture = CaptureProcess("fixture", command=[sys.executable, "-c", script])
    ok, frame = capture.read()
    assert ok and np.array_equal(frame, np.arange(12, dtype=np.uint8).reshape(2, 2, 3))
    capture.release()
    capture.release()
    assert capture._process.poll() is not None
    assert not capture._reader.is_alive()
    assert not capture.isOpened()


def test_release_interrupts_a_blocked_parent_read() -> None:
    capture = CaptureProcess(
        "fixture", command=[sys.executable, "-c", PRELUDE + "send({'opened':True})\ntime.sleep(60)"]
    )
    finished = threading.Event()

    def read() -> None:
        try:
            capture.read()
        except CaptureTimeout:
            pass
        finally:
            finished.set()

    reader = threading.Thread(target=read)
    reader.start()
    capture.release()
    assert finished.wait(2)
    reader.join(1)
    assert capture._process.poll() is not None


@pytest.mark.parametrize("windowed", [False, True])
def test_cold_native_import_opens_and_reads_over_private_pipes(windowed: bool) -> None:
    script = """
import sys, time
from procuremate_agent.cameras import thumbnail
def cold_capture(_reference):
    import cv2
    import numpy as np
    class Fixture:  # OpenCV capture contract; paced like a camera stream
        def isOpened(self): return True
        def grab(self):
            time.sleep(0.01)
            return True
        def retrieve(self): return True, np.arange(12, dtype=np.uint8).reshape(2,2,3)
        def read(self): return self.retrieve() if self.grab() else (False, None)
        def release(self): pass
    return Fixture()
thumbnail._native_capture_factory = cold_capture
"""
    if windowed:
        script += "sys.stdin = sys.stdout = None\n"
    script += """
from procuremate_agent.cameras.capture_worker import main
sys.exit(main())
"""
    capture = CaptureProcess("synthetic", command=[sys.executable, "-c", script])
    try:
        ok, frame = capture.read()
        assert ok and np.array_equal(frame, np.arange(12, dtype=np.uint8).reshape(2, 2, 3))
    finally:
        capture.release()
    assert capture._process.poll() is not None


def test_cold_default_worker_reports_missing_local_video_without_timeout(tmp_path) -> None:
    capture = CaptureProcess(str(tmp_path / "missing.avi"))
    try:
        assert not capture.isOpened()
    finally:
        capture.release()
    assert capture._process.poll() is not None


def test_parent_pipe_closure_stops_a_worker_blocked_in_native_open() -> None:
    script = r"""
import sys, time
from procuremate_agent.cameras import thumbnail
def stalled_open(_reference):
    sys.stdout.buffer.write(b'opening\n')
    sys.stdout.buffer.flush()
    time.sleep(60)
thumbnail._native_capture_factory = stalled_open
from procuremate_agent.cameras.capture_worker import main
sys.exit(main())
"""
    child = subprocess.Popen(
        [sys.executable, "-c", script],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    assert child.stdin is not None and child.stdout is not None
    entered_open = threading.Event()

    def wait_for_open() -> None:
        assert child.stdout is not None
        if child.stdout.readline() == b"opening\n":
            entered_open.set()

    reader = threading.Thread(target=wait_for_open, daemon=True)
    reader.start()
    try:
        child.stdin.write(b'{"url":"synthetic"}\n')
        child.stdin.flush()
        assert entered_open.wait(5), "worker did not enter native open"
        child.stdin.close()
        assert child.wait(timeout=2) == 0
    finally:
        if child.poll() is None:
            child.kill()
        child.wait(timeout=2)
        child.stdin.close()
        reader.join(timeout=2)
        child.stdout.close()


def test_failed_os_reap_blocks_replacement_even_if_stream_url_changes(monkeypatch) -> None:
    capture = CaptureProcess(
        "first", command=[sys.executable, "-c", PRELUDE + "send({'opened':True})\ntime.sleep(60)"]
    )
    child = capture._process
    kill, wait = child.kill, child.wait
    job_close = capture._job.close if capture._job is not None else lambda: None
    if capture._job is not None:
        monkeypatch.setattr(capture._job, "close", lambda: None)
    monkeypatch.setattr(child, "kill", lambda: None)

    def stuck_wait(timeout=None):
        raise subprocess.TimeoutExpired("fixture", timeout)

    monkeypatch.setattr(child, "wait", stuck_wait)
    try:
        with pytest.raises(CaptureTimeout, match="cleanup pending"):
            capture.release()
        with pytest.raises(CaptureTimeout, match="cleanup pending"):
            CaptureProcess("second-different-stream")
    finally:
        kill()
        wait(timeout=2)
        job_close()
        capture._reader.join(1)
        capture._writer.join(1)


def test_release_does_not_wait_on_a_descendant_inheriting_stdio() -> None:
    script = (
        PRELUDE
        + """
import subprocess
subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(4)'])
send({'opened':True})
time.sleep(60)
"""
    )
    capture = CaptureProcess("fixture", command=[sys.executable, "-c", script])
    started = time.monotonic()
    capture.release()
    assert time.monotonic() - started < 3
    assert capture._process.poll() is not None

"""Tests for the credential-safe OpenCV capture factory."""


def test_default_capture_factory_bounds_decoder_latency_and_native_timeouts(monkeypatch):
    import procuremate_agent.cameras.thumbnail as thumb

    calls = {
        "set": [],
        "opened": None,
        "backend": None,
        "constructed_empty": False,
        "log_level": None,
    }

    class _FakeCv2Cap:
        def __init__(self, *args):
            calls["constructed_empty"] = len(args) == 0

        def set(self, prop, val):
            calls["set"].append((prop, val))
            return True

        def open(self, ref, backend, params):
            calls["opened"] = ref
            calls["backend"] = backend
            calls["params"] = params
            return True

    class _FakeCv2:
        CAP_PROP_OPEN_TIMEOUT_MSEC = 53
        CAP_PROP_READ_TIMEOUT_MSEC = 54
        CAP_PROP_N_THREADS = 70
        CAP_FFMPEG = 1900

        def setLogLevel(self, level):  # noqa: N802
            calls["log_level"] = level

        def VideoCapture(self, *args):  # noqa: N802
            return _FakeCv2Cap(*args)

    monkeypatch.setitem(__import__("sys").modules, "cv2", _FakeCv2())
    monkeypatch.setenv("OPENCV_FFMPEG_LOGLEVEL", "48")
    monkeypatch.setenv("OPENCV_LOG_LEVEL", "DEBUG")
    thumb._native_capture_factory("rtsp://u:p@host/sub")
    # These are open-only properties: set() on an unopened capture ignores them.
    assert calls["params"] == [53, 10_000, 54, 5_000, 70, 1]
    assert not calls["set"]
    assert calls["opened"] == "rtsp://u:p@host/sub"
    assert calls["backend"] == 1900
    assert calls["constructed_empty"] is True
    assert calls["log_level"] == 0
    assert __import__("os").environ["OPENCV_FFMPEG_LOGLEVEL"] == "-8"
    assert __import__("os").environ["OPENCV_LOG_LEVEL"] == "SILENT"


def test_default_capture_factory_supports_opencv_without_set_log_level(monkeypatch):
    import procuremate_agent.cameras.thumbnail as thumb

    class _FakeCv2Cap:
        def set(self, _prop, _value):
            return True

        def open(self, _ref, _backend, _params):
            return True

    class _FakeCv2:
        CAP_PROP_OPEN_TIMEOUT_MSEC = 53
        CAP_PROP_READ_TIMEOUT_MSEC = 54
        CAP_PROP_N_THREADS = 70
        CAP_FFMPEG = 1900

        def VideoCapture(self):  # noqa: N802
            return _FakeCv2Cap()

    monkeypatch.setitem(__import__("sys").modules, "cv2", _FakeCv2())

    thumb._native_capture_factory("rtsp://u:p@host/sub")


def test_native_capture_returns_when_rtsp_server_accepts_but_never_answers():
    """Exercise the real FFmpeg backend; mocks cannot prove open-only timeouts."""
    import subprocess
    import sys

    import pytest

    pytest.importorskip("cv2")
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            """
import socket
import threading
import time
from procuremate_agent.cameras.thumbnail import _default_capture_factory
from procuremate_agent.cameras.capture_process import CaptureTimeout
listener = socket.socket()
listener.bind(('127.0.0.1', 0))
listener.listen()
stop = threading.Event()
def silent_server():
    conn, _ = listener.accept()
    with conn:
        stop.wait(20)
threading.Thread(target=silent_server, daemon=True).start()
started = time.monotonic()
cap = None
try:
    try:
        cap = _default_capture_factory(f'rtsp://127.0.0.1:{listener.getsockname()[1]}/stream2')
        assert not cap.isOpened()
    except CaptureTimeout:
        pass
    assert time.monotonic() - started < 15
finally:
    if cap is not None:
        cap.release()
    stop.set()
    listener.close()
""",
        ],
        capture_output=True,
        text=True,
        timeout=18,
        check=False,
    )
    assert result.returncode == 0, result.stderr

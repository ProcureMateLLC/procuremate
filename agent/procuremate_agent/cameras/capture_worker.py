"""Private, local-only video decoder. Credentials arrive over stdin, never argv."""

from __future__ import annotations

import json
import os
import queue
import struct
import sys
import threading
import time
from typing import Any, BinaryIO, cast

from procuremate_agent.cameras.thumbnail import NATIVE_READ_TIMEOUT_MSEC

MAX_FRAME_BYTES = 64 * 1024 * 1024
# Stays inside the parent's 6 s read deadline so a silent stream is reported as
# ended rather than as a decoder timeout. FFmpeg's own read timeout is 5 s.
_FRESH_FRAME_WAIT_SECONDS = NATIVE_READ_TIMEOUT_MSEC / 1000


class FreshFrameSource:
    """Drain a native capture at the camera's own cadence; serve only new frames.

    OpenCV's FFmpeg backend returns frames in arrival order and ignores
    CAP_PROP_BUFFERSIZE. Decoding one frame per request, slower than the camera
    sends, reads ever-older video while the socket fills: on 2026-09-25 the
    monitor reported a camera live for ~31 s after Wi-Fi was off, decoding
    ~107 buffered frames. One thread owns the capture and grabs every frame as
    it arrives; a read converts and sends only the next frame the drain
    completes, never one queued behind it.
    """

    def __init__(self, capture: Any) -> None:
        self._capture = capture
        self._condition = threading.Condition()
        self._wanted = False
        self._result: tuple[bool, Any] | None = None
        self._ended = False
        threading.Thread(target=self._drain, daemon=True, name="capture-drain").start()

    def _drain(self) -> None:
        try:
            while True:
                # Blocks until the next frame arrives, outside the lock, so a
                # read request can register while the network is quiet.
                started = time.monotonic()
                grabbed = bool(self._capture.grab())
                elapsed = time.monotonic() - started
                with self._condition:
                    # FFmpeg can return True with its previous frame when its
                    # interrupt fires. That is a lost stream, not new evidence.
                    if not grabbed or elapsed >= _FRESH_FRAME_WAIT_SECONDS:
                        break
                    if self._wanted:
                        ok, frame = self._capture.retrieve()
                        self._result = (bool(ok) and frame is not None, frame if ok else None)
                        self._wanted = False
                        self._condition.notify_all()
        except Exception:  # noqa: BLE001 — never surface native error text
            pass
        with self._condition:
            self._ended = True
            self._condition.notify_all()

    def read(self, timeout: float = _FRESH_FRAME_WAIT_SECONDS) -> tuple[bool, Any]:
        """Return the drain's next completed frame (at most about one frame
        older than this call), or ``(False, None)``."""
        deadline = time.monotonic() + timeout
        with self._condition:
            self._result = None
            self._wanted = not self._ended
            while self._result is None and not self._ended:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                self._condition.wait(remaining)
            self._wanted = False
            result, self._result = self._result, None
        return result if result is not None else (False, None)


def _pipe_stream(*, reading: bool) -> BinaryIO:
    stream = sys.stdin if reading else sys.stdout
    if stream is not None:
        return cast(BinaryIO, stream.buffer)
    # PyInstaller's windowed compatibility Helpers replace Python stdio with
    # None. The private inherited OS pipes still exist; use only those handles.
    if sys.platform == "win32":
        import ctypes
        import msvcrt

        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.GetStdHandle.argtypes = [ctypes.c_ulong]
        kernel.GetStdHandle.restype = ctypes.c_void_p
        handle = kernel.GetStdHandle(-10 if reading else -11)
        if not handle or handle == ctypes.c_void_p(-1).value:
            raise OSError("private capture pipe unavailable")
        fd = msvcrt.open_osfhandle(handle, (os.O_RDONLY if reading else os.O_WRONLY) | os.O_BINARY)
    else:
        fd = os.dup(0 if reading else 1)
    return os.fdopen(fd, "rb" if reading else "wb", buffering=0)


def main() -> int:
    input_stream = _pipe_stream(reading=True)
    output = _pipe_stream(reading=False)
    request_line = input_stream.readline()
    if not request_line:
        return 0
    # Windows can deadlock loading OpenCV/NumPy while another thread blocks on
    # stdin. The parent assigns its kill-on-close job before sending this line,
    # so native initialization is owned before the input watcher starts.
    from procuremate_agent.cameras.thumbnail import (
        _load_native_capture_backend,
        _native_capture_factory,
    )

    _load_native_capture_backend()
    # A parent crash closes stdin. The input watcher must be independent of
    # native open/read/release so even a wedged decoder cannot become an orphan.
    commands: queue.Queue[str] = queue.Queue(maxsize=2)

    def watch_parent() -> None:
        for line in input_stream:
            try:
                commands.put_nowait(line.decode("utf-8"))
            except (UnicodeError, queue.Full):
                os._exit(2)
        os._exit(0)

    threading.Thread(target=watch_parent, daemon=True).start()

    def send(header: dict[str, object], pixels: bytes = b"") -> None:
        metadata = json.dumps(header, separators=(",", ":")).encode()
        output.write(struct.pack("!I", len(metadata)))
        output.write(metadata)
        if pixels:
            output.write(pixels)
        output.flush()

    capture = None
    source: FreshFrameSource | None = None
    try:
        request = json.loads(request_line)
        reference = request["url"]
        if not isinstance(reference, str) or len(reference) > 16_384:
            return 2
        capture = _native_capture_factory(reference)
        opened = bool(capture.isOpened())
        send({"opened": opened})
        if opened:
            source = FreshFrameSource(capture)
        while True:
            command = commands.get().strip()
            if command == "release":
                return 0
            if command != "read":
                return 2
            ok, frame = source.read() if source is not None else (False, None)
            if not ok or frame is None:
                send({"size": 0})
                continue
            if (
                frame.dtype.name != "uint8"
                or frame.ndim != 3
                or frame.shape[2] != 3
                or not 0 < frame.nbytes <= MAX_FRAME_BYTES
            ):
                send({"size": 0})
                continue
            send({"size": frame.nbytes, "shape": list(frame.shape)}, frame.tobytes())
    except Exception:  # noqa: BLE001 — never emit URLs or native error text
        return 1
    finally:
        # The drain thread may be blocked inside grab(); releasing concurrently
        # is unsafe native code. Process exit closes that stream instead, as the
        # parent's normal stdin-close path already does.
        if capture is not None and source is None:
            capture.release()


if __name__ == "__main__":
    sys.exit(main())

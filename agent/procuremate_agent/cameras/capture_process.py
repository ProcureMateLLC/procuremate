"""Bounded OpenCV-compatible capture; all native operations run in one child."""

from __future__ import annotations

import json
import os
import queue
import struct
import subprocess
import sys
import threading
from pathlib import Path
from typing import IO, Any

from procuremate_agent.cameras.capture_worker import MAX_FRAME_BYTES
from procuremate_agent.util.child_job import ChildJob

# Fail closed if the OS cannot reap a decoder. Recovery can choose another URL
# for the same camera, so a URL-keyed barrier would not protect ownership.
_unreaped: set[subprocess.Popen[bytes]] = set()
_reap_lock = threading.Lock()


class CaptureTimeout(RuntimeError):
    """A local decoder exceeded its operation deadline (no stream URL attached)."""


class CaptureCleanupPending(CaptureTimeout):
    """No new decoder may start until the prior native process is confirmed dead."""


def capture_cleanup_complete() -> bool:
    """A dead caller thread is insufficient when the OS failed to reap its child."""
    with _reap_lock:
        for previous in tuple(_unreaped):
            if previous.poll() is not None:
                _unreaped.remove(previous)
        return not _unreaped


def _exact(stream: IO[bytes], length: int) -> bytes:
    chunks = bytearray()
    while len(chunks) < length:
        part = stream.read(length - len(chunks))
        if not part:
            raise EOFError
        chunks.extend(part)
    return bytes(chunks)


class CaptureProcess:
    def __init__(
        self,
        reference: str,
        *,
        open_timeout: float = 12.0,
        read_timeout: float = 6.0,
        command: list[str] | None = None,
    ) -> None:
        if not capture_cleanup_complete():
            raise CaptureCleanupPending("decoder cleanup pending")
        self._read_timeout = read_timeout
        self._lock = threading.Lock()
        self._closed = threading.Event()
        self._responses: queue.Queue[tuple[dict[str, Any], bytes] | None] = queue.Queue(maxsize=1)
        self._commands: queue.Queue[str | None] = queue.Queue(maxsize=2)
        self._opened = False
        self._job: ChildJob | None = None
        if command is None:
            command = (
                [sys.executable, "--capture-worker"]
                if getattr(sys, "frozen", False)
                else [sys.executable, "-m", "procuremate_agent.cameras.capture_worker"]
            )
        environment = dict(os.environ)
        if not getattr(sys, "frozen", False):
            environment["PYTHONPATH"] = str(Path(__file__).resolve().parents[2])
        self._process = subprocess.Popen(
            command,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=environment,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        self._reader = threading.Thread(target=self._receive, daemon=True, name="capture-pipe")
        self._writer = threading.Thread(target=self._write, daemon=True, name="capture-control")
        self._reader.start()
        self._writer.start()
        try:
            if sys.platform == "win32":
                self._job = ChildJob()
                self._job.assign(self._process.pid)
            self._send(json.dumps({"url": reference}))
            header, _ = self._response(open_timeout)
            self._opened = header.get("opened") is True
        except Exception:
            self.release()
            raise

    def _receive(self) -> None:
        output = self._process.stdout
        assert output is not None
        try:
            while not self._closed.is_set():
                size = struct.unpack("!I", _exact(output, 4))[0]
                if size > 1024:
                    raise ValueError
                header = json.loads(_exact(output, size))
                if not isinstance(header, dict):
                    raise ValueError
                count = header.get("size", 0)
                if not isinstance(count, int) or not 0 <= count <= MAX_FRAME_BYTES:
                    raise ValueError
                pixels = _exact(output, count)
                self._responses.put_nowait((header, pixels))
        except (OSError, EOFError, ValueError, queue.Full):
            pass
        finally:
            try:
                self._responses.put_nowait(None)
            except queue.Full:
                pass
            output.close()

    def _send(self, command: str) -> None:
        try:
            self._commands.put_nowait(command)
        except queue.Full:
            raise CaptureTimeout("decoder control unavailable") from None

    def _write(self) -> None:
        stdin = self._process.stdin
        assert stdin is not None
        try:
            while not self._closed.is_set():
                command = self._commands.get()
                if command is None:
                    return
                stdin.write((command + "\n").encode())
                stdin.flush()
        except (OSError, ValueError):
            try:
                self._responses.put_nowait(None)
            except queue.Full:
                pass
        finally:
            try:
                stdin.close()
            except OSError:
                pass

    def _response(self, timeout: float) -> tuple[dict[str, Any], bytes]:
        try:
            response = self._responses.get(timeout=timeout)
        except queue.Empty:
            raise CaptureTimeout("video decoder timed out") from None
        if response is None:
            raise CaptureTimeout("video decoder stopped")
        return response

    def isOpened(self) -> bool:  # noqa: N802 — OpenCV capture contract
        return self._opened and not self._closed.is_set()

    def read(self) -> tuple[bool, Any]:
        import numpy as np

        with self._lock:
            if not self.isOpened():
                return False, None
            try:
                self._send("read")
                header, pixels = self._response(self._read_timeout)
                if self._closed.is_set():
                    return False, None
                shape = header.get("shape")
                if not pixels:
                    return False, None
                if (
                    not isinstance(shape, list)
                    or len(shape) != 3
                    or not all(isinstance(v, int) and v > 0 for v in shape)
                    or shape[2] != 3
                    or shape[0] * shape[1] * shape[2] != len(pixels)
                ):
                    raise CaptureTimeout("invalid decoded frame")
                return True, np.frombuffer(pixels, dtype=np.uint8).reshape(shape)
            except (CaptureTimeout, OSError):
                self.release()
                raise

    def release(self) -> None:
        # Never take the read lock: another thread may be waiting for native IO.
        if self._closed.is_set():
            return
        self._closed.set()
        try:
            self._commands.put_nowait(None)
        except queue.Full:
            pass
        self._opened = False
        process = self._process
        with _reap_lock:
            _unreaped.add(process)
        try:
            if self._job is not None:
                self._job.close()
                self._job = None
            if process.poll() is None:
                process.kill()
            process.wait(timeout=2.0)
        except (subprocess.TimeoutExpired, OSError):
            raise CaptureCleanupPending("decoder cleanup pending") from None
        with _reap_lock:
            _unreaped.discard(process)
        self._reader.join(timeout=1.0)
        self._writer.join(timeout=1.0)
        # Each IO thread closes its own buffered stream. Closing here can wait
        # forever on a read/write lock if a descendant inherited a pipe handle.

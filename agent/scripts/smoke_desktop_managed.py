"""Smoke-test a frozen or source camera runtime under desktop ownership."""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import os
import queue
import secrets
import shlex
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path

from procuremate_agent.cameras.capture_process import CaptureProcess
from procuremate_agent.diagnostics import opencv_video_io_information

_DESKTOP_READINESS_CONTEXT = b"procuremate-desktop-ready-v1"
_DESKTOP_READINESS_PREFIX = "PROCUREMATE_DESKTOP_READY_V1:"


def _free_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _request(port: int, path: str, token: str, *, method: str = "GET") -> dict[str, object]:
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}{path}",
        method=method,
        headers={"X-Desktop-Token": token},
    )
    with urllib.request.urlopen(request, timeout=2) as response:
        body = json.loads(response.read())
    if not isinstance(body, dict):
        raise RuntimeError("desktop control returned a non-object response")
    return body


def _readiness_line(token: str) -> str:
    proof = hmac.new(
        token.encode("utf-8"),
        _DESKTOP_READINESS_CONTEXT,
        hashlib.sha256,
    ).digest()
    encoded = base64.urlsafe_b64encode(proof).rstrip(b"=").decode("ascii")
    return f"{_DESKTOP_READINESS_PREFIX}{encoded}"


def write_ffmpeg_probe(path: Path) -> None:
    # A committed synthetic video separates the packaged decoder from the smoke
    # interpreter's encoder. Generation command/provenance: fixtures/README.md.
    fixture = Path(__file__).with_name("fixtures") / "ffmpeg-probe.mp4"
    path.write_bytes(fixture.read_bytes())


def check_capture_worker(
    base_command: list[str],
    state_dir: Path,
    *,
    write_probe: Callable[[Path], None] = write_ffmpeg_probe,
) -> None:
    print("SMOKE PYTHON OPENCV VIDEO IO\n" + opencv_video_io_information())
    # Exercise a cold native import in the actual packaged child. A missing
    # local file must report not-open, never masquerade as a camera timeout.
    capture = CaptureProcess(
        str(state_dir / "missing-video.avi"),
        command=[*base_command, "--capture-worker"],
    )
    try:
        if capture.isOpened():
            raise RuntimeError("capture worker opened a nonexistent local video")
    finally:
        capture.release()
    print("CAPTURE WORKER SMOKE OK")

    probe = state_dir / "ffmpeg-probe.mp4"
    write_probe(probe)
    try:
        capture = CaptureProcess(str(probe), command=[*base_command, "--capture-worker"])
        try:
            # The worker drains a short local file to EOF immediately. Opening
            # proves FFmpeg is bundled; requiring read() would race that drain.
            if not capture.isOpened():
                raise RuntimeError()
        finally:
            capture.release()
    except Exception:
        raise RuntimeError(
            "packaged capture worker could not open a real video through FFmpeg"
        ) from None
    print("CAPTURE WORKER FFMPEG OPEN OK (committed mp4v fixture)")


def check_desktop_managed(base_command: list[str], state_dir: Path) -> None:
    port = _free_loopback_port()
    token = secrets.token_urlsafe(32)
    env = dict(os.environ)
    env.update(
        {
            "PROCUREMATE_DESKTOP_TOKEN": token,
            "PROCUREMATE_BRIDGE_PORT": str(port),
            "PROCUREMATE_AGENT_STATE_DIR": str(state_dir),
            "PROCUREMATE_CLOUD_URL": "http://127.0.0.1:9",
        }
    )
    process = subprocess.Popen(  # noqa: S603 — exact verified build artifact
        [*base_command, "--desktop-managed"],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
        encoding="utf-8",
    )
    try:
        if process.stdout is None:
            raise RuntimeError("desktop-managed runtime has no private readiness pipe")
        child_lines: queue.Queue[str] = queue.Queue()

        def read_child_stdout() -> None:
            assert process.stdout is not None
            for line in process.stdout:
                child_lines.put(line.rstrip("\r\n"))

        threading.Thread(target=read_child_stdout, daemon=True).start()
        expected_readiness = _readiness_line(token)
        readiness_deadline = time.monotonic() + 20
        ready = False
        while time.monotonic() < readiness_deadline:
            if process.poll() is not None:
                break
            try:
                line = child_lines.get(timeout=0.25)
            except queue.Empty:
                continue
            if hmac.compare_digest(line, expected_readiness):
                ready = True
                break
        if not ready:
            raise RuntimeError("desktop-managed runtime did not prove its bridge bind")

        # Match Electron's security boundary: the control token is never sent
        # to the fixed loopback port before the child-only bind proof arrives.
        state: dict[str, object] | None = None
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            try:
                state = _request(port, "/desktop/state", token)
                break
            except (OSError, ValueError, urllib.error.URLError):
                time.sleep(0.25)
        if state is None or not isinstance(state.get("version"), str):
            raise RuntimeError("desktop-managed runtime did not expose control state")

        response = _request(port, "/desktop/shutdown", token, method="POST")
        if response != {"ok": True}:
            raise RuntimeError("desktop-managed runtime rejected graceful shutdown")
        if process.wait(timeout=10) != 0:
            raise RuntimeError("desktop-managed runtime exited unsuccessfully")
        print(f"DESKTOP MANAGED SMOKE OK version={state['version']}")
    finally:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)


def _security(*args: str) -> str:
    try:
        return subprocess.run(  # noqa: S603 — fixed security tool and temporary keychain arguments
            ["security", *args],
            check=True,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=20,
        ).stdout
    except (subprocess.SubprocessError, OSError):
        raise RuntimeError("temporary keychain setup or restore failed") from None


@contextmanager
def _io_keychain() -> Iterator[None]:
    if sys.platform != "darwin":
        yield
        return
    # Capture before creating anything: security can itself change the search list.
    default = shlex.split(_security("default-keychain", "-d", "user"))
    search = shlex.split(_security("list-keychains", "-d", "user"))
    if len(default) != 1:
        raise RuntimeError("could not identify the original default keychain")
    with tempfile.TemporaryDirectory(prefix="procuremate-io-keychain-") as directory:
        path = str(Path(directory) / "self-test.keychain-db")
        password = secrets.token_urlsafe(32)
        created = False
        try:
            _security("create-keychain", "-p", password, path)
            created = True
            _security("unlock-keychain", "-p", password, path)
            _security("set-keychain-settings", path)
            _security("default-keychain", "-d", "user", "-s", path)
            _security("list-keychains", "-d", "user", "-s", path, *search)
            yield
        finally:
            if created:
                try:
                    _security("list-keychains", "-d", "user", "-s", *search)
                finally:
                    try:
                        _security("default-keychain", "-d", "user", "-s", default[0])
                    finally:
                        _security("delete-keychain", path)


def check_io(base_command: list[str]) -> None:
    with _io_keychain():
        try:
            result = subprocess.run(  # noqa: S603 — exact verified build artifact
                [*base_command, "--self-test-io"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=120,
                check=False,
            )
        except (subprocess.TimeoutExpired, OSError):
            raise RuntimeError("packaged Helper IO self-test did not finish") from None
        success = next(
            (line for line in result.stdout.splitlines() if line.startswith("SELF-TEST IO OK ")),
            None,
        )
        if result.returncode != 0 or success is None:
            failure = next(
                (
                    line
                    for line in result.stderr.splitlines()
                    if line.startswith("SELF-TEST IO FAILED ")
                ),
                "no success receipt",
            )
            raise RuntimeError(f"packaged Helper IO self-test failed: {failure}")
        print(success)


def run(
    executable: Path | None = None,
    *,
    module: bool = False,
    io: bool = False,
    io_only: bool = False,
) -> None:
    if module:
        if executable is not None:
            raise ValueError("choose either an executable or --module")
        if not os.environ.get("PYTHON_KEYRING_BACKEND"):
            os.environ["PYTHON_KEYRING_BACKEND"] = "keyring.backends.null.Keyring"
        print(f"SOURCE SMOKE using {os.environ['PYTHON_KEYRING_BACKEND']}")
        base_command = [sys.executable, "-m", "procuremate_agent.main"]
    else:
        if executable is None:
            raise ValueError("an executable or --module is required")
        if not executable.is_file():
            raise FileNotFoundError(executable)
        base_command = [str(executable.resolve())]
    with tempfile.TemporaryDirectory(prefix="procuremate-desktop-smoke-") as directory:
        state_dir = Path(directory)
        if not io_only:
            check_capture_worker(base_command, state_dir)
            check_desktop_managed(base_command, state_dir)
        if io or io_only:
            check_io(base_command)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("executable", type=Path, nargs="?")
    parser.add_argument("--module", action="store_true")
    parser.add_argument("--io", action="store_true")
    parser.add_argument("--io-only", action="store_true")
    args = parser.parse_args()
    if args.module == (args.executable is not None):
        parser.error("choose exactly one of an executable or --module")
    run(args.executable, module=args.module, io=args.io, io_only=args.io_only)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

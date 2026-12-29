"""Packaged runtime checks, plus an explicit temporary-keyring and HTTPS probe."""

from __future__ import annotations

import re
import secrets
import sqlite3
import ssl
import sys
import tempfile
import time
import urllib.error
from collections.abc import Callable
from pathlib import Path
from typing import Any, Protocol
from urllib.parse import urlsplit

from procuremate_agent.cameras.credentials import SERVICE_NAME, CredentialStore
from procuremate_agent.cloud.transport import Reader, _urllib_reader
from procuremate_agent.tls_trust import bundled_trust_problem, tls_trust_label
from procuremate_agent.version import __version__


def video_io_build_information(build_information: str) -> str:
    """Only Video I/O capabilities and numeric versions, never build-machine paths."""
    fields = {
        "FFMPEG",
        "avcodec",
        "avformat",
        "avutil",
        "swscale",
        "avresample",
        "avdevice",
        "GStreamer",
        "AVFoundation",
        "DC1394",
        "v4l/v4l2",
        "Media Foundation",
        "DirectShow",
        "Intel Media SDK",
        "Orbbec",
    }
    lines: list[str] = []
    in_section = False
    for line in build_information.splitlines():
        if line.strip() == "Video I/O:":
            in_section = True
            continue
        if not in_section:
            continue
        if not line.strip() or not line.startswith("    "):
            break
        matched = re.match(r"\s+([^:]+):\s+(YES|NO)\b(?:\s+\(([0-9.]+)\))?", line)
        if matched and matched[1].strip() in fields:
            version = f" ({matched[3]})" if matched[3] else ""
            lines.append(f"  {matched[1].strip()}: {matched[2]}{version}")
    return "Video I/O:\n" + "\n".join(lines) if lines else "Video I/O: unavailable"


def opencv_video_io_information() -> str:
    import cv2

    return video_io_build_information(cv2.getBuildInformation())


def opencv_ffmpeg_problem(cv2: Any) -> str | None:
    """Why this OpenCV cannot open a camera through CAP_FFMPEG, or None if it can."""
    registry = cv2.videoio_registry
    # The registry also lists plugins that cannot load; hasBackend loads it.
    if cv2.CAP_FFMPEG not in registry.getStreamBackends() or not registry.hasBackend(
        cv2.CAP_FFMPEG
    ):
        return "OpenCV has no FFmpeg video backend"
    report = video_io_build_information(cv2.getBuildInformation())
    if not any(line.startswith("  FFMPEG: YES") for line in report.splitlines()):
        return "OpenCV was built without FFmpeg"
    return None


def run_self_test(*, temp_root: Path | None = None) -> dict[str, str]:
    """Check frozen imports, the hand model, FFmpeg, SQLite/JPEG, and local TLS keys."""
    import cv2
    import numpy as np
    import onnxruntime

    from procuremate_agent.inference.hands import load_bundled_hand_model
    from procuremate_agent.phone_setup.tls import create_identity

    if "CPUExecutionProvider" not in onnxruntime.get_available_providers():
        raise RuntimeError("ONNX Runtime CPU provider is unavailable")
    # A build without the palm detector would leave every camera mounted at a
    # shelf on a trigger that cannot see a reach there. Fail the release instead.
    load_bundled_hand_model().detect(np.zeros((64, 64, 3), dtype=np.uint8))
    # Every camera opens through CAP_FFMPEG. macOS x86_64 wheels from 4.13.0.90
    # on have no FFmpeg (agent/README.md); such a build must never ship.
    ffmpeg_problem = opencv_ffmpeg_problem(cv2)
    if ffmpeg_problem is not None:
        raise RuntimeError(f"{ffmpeg_problem}; the Helper cannot open cameras")
    # The frozen Mac Helper must trust its own CA bundle, not the build
    # machine's OpenSSL paths, which a customer's Mac may lack (WS8-D4).
    tls_problem = bundled_trust_problem()
    if tls_problem is not None:
        raise RuntimeError(f"{tls_problem}; the Helper cannot verify ProcureMate over HTTPS")

    with tempfile.TemporaryDirectory(dir=temp_root) as temporary:
        db_path = Path(temporary) / "self-test.sqlite3"
        connection = sqlite3.connect(db_path)
        try:
            connection.execute("CREATE TABLE probe (value TEXT NOT NULL)")
            connection.execute("INSERT INTO probe VALUES ('ok')")
            value = connection.execute("SELECT value FROM probe").fetchone()
            if value != ("ok",):
                raise RuntimeError("SQLite self-test readback failed")
        finally:
            connection.close()

    encoded, _buffer = cv2.imencode(".jpg", np.zeros((8, 8, 3), dtype=np.uint8))
    if not encoded:
        raise RuntimeError("OpenCV JPEG self-test failed")
    # Load the native certificate dependency in every signed installer. This
    # creates no socket, camera connection, credential, or persistent setup state.
    create_identity("192.168.1.2", time.time() + 60, directory=temp_root)
    return {
        "version": __version__,
        "imports": "ok",
        "onnxruntime": "ok",
        "hand_model": "ok",
        "ffmpeg": "ok",
        "sqlite": "ok",
        "jpeg": "ok",
        "phone_setup_tls": "ok",
        "tls_trust": tls_trust_label(),
    }


class IOSelfTestError(RuntimeError):
    """A fixed, printable failure without backend exception or credential details."""

    def __init__(self, stage: str, reason: str) -> None:
        super().__init__(reason)
        self.stage = stage


class _ProbeStore(Protocol):
    def set_secret(self, name: str, value: str) -> None: ...
    def get_secret(self, name: str) -> str | None: ...
    def delete_secret(self, name: str) -> bool: ...


def run_io_self_test(
    *,
    https_url: str,
    keyring_service: str = "procuremate-agent-self-test",
    attempts: int = 3,
    sleep: Callable[[float], None] = time.sleep,
    reader: Reader | None = None,
    store_factory: Callable[[str], _ProbeStore] | None = None,
) -> dict[str, object]:
    """Exercise frozen native credentials and the transport's normal certificate trust."""
    try:
        parsed = urlsplit(https_url)
        if parsed.scheme != "https" or not parsed.hostname:
            raise ValueError()
        host = parsed.hostname
    except ValueError:
        raise IOSelfTestError("https", "an https URL with a host is required") from None
    if type(attempts) is not int or attempts < 1:
        raise IOSelfTestError("https", "attempts must be a positive integer")
    if not keyring_service or keyring_service.strip().casefold() == SERVICE_NAME.casefold():
        raise IOSelfTestError("keyring", "a separate self-test service is required")

    backend_name = "unknown"
    try:
        import keyring
        from keyring.backends.chainer import ChainerBackend

        backend = keyring.get_keyring()
        if isinstance(backend, ChainerBackend):
            backend = max(backend.backends, key=lambda member: member.priority)
        backend_name = f"{type(backend).__module__}.{type(backend).__name__}"
        required = {"win32": "keyring.backends.Windows", "darwin": "keyring.backends.macOS"}
        if sys.platform in required and type(backend).__module__ != required[sys.platform]:
            raise IOSelfTestError("keyring", f"secure store unavailable: {backend_name}")
    except IOSelfTestError:
        raise
    except Exception:
        raise IOSelfTestError("keyring", f"secure store unavailable: {backend_name}") from None

    factory = store_factory or (lambda service: CredentialStore(backend=backend, service=service))
    name, value = secrets.token_hex(16), secrets.token_urlsafe(32)
    try:
        store = factory(keyring_service)
        try:
            store.set_secret(name, value)
            if factory(keyring_service).get_secret(name) != value:
                raise IOSelfTestError("keyring", "secure-store read-back did not match")
        finally:
            # The random entry belongs only to this probe, even if writing or reading failed.
            if not factory(keyring_service).delete_secret(name):
                raise IOSelfTestError("keyring", "secure-store deletion was not confirmed")
            if factory(keyring_service).get_secret(name) is not None:
                raise IOSelfTestError("keyring", "secure-store deletion left the probe behind")
    except IOSelfTestError:
        raise
    except Exception:
        raise IOSelfTestError("keyring", "secure-store probe failed") from None

    read = reader or _urllib_reader
    for attempt in range(attempts):
        try:
            status, _ = read(
                https_url, {"User-Agent": f"ProcureMateCameraHelper/{__version__} self-test"}
            )
            break
        except ssl.SSLError:
            raise IOSelfTestError("https", "TLS certificate not trusted") from None
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            if isinstance(error, urllib.error.URLError) and isinstance(error.reason, ssl.SSLError):
                raise IOSelfTestError("https", "TLS certificate not trusted") from None
            if attempt == attempts - 1:
                raise IOSelfTestError("https", f"could not reach {host}") from None
            sleep(2)
    paths = ssl.get_default_verify_paths()
    return {
        "version": __version__,
        "keyring": backend_name,
        "http_status": status,
        "tls_cafile": paths.cafile,
        "tls_capath": paths.capath,
        "tls_cafile_exists": bool(paths.cafile and Path(paths.cafile).exists()),
        "tls_capath_exists": bool(paths.capath and Path(paths.capath).exists()),
    }

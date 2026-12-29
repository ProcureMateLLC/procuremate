"""Secure background updates for the installed Camera Helper.

The cloud advertises the native installer for this computer. This module
downloads it to the Helper's private state directory, verifies the exact byte
count and SHA-256 digest, and then requires Authenticode on Windows or a
Gatekeeper-approved, stapled disk image on macOS. The macOS path additionally
verifies the embedded app's signature and developer identity before replacing
the installed bundle and relaunching it. Development builds are accepted only
from loopback.
"""

from __future__ import annotations

import hashlib
import json
import os
import platform
import plistlib
import re
import secrets
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

from procuremate_agent.util.logging import get_logger

logger = get_logger("agent.updater")

_CHECK_INTERVAL_S = 6 * 60 * 60
_UNPAIRED_RETRY_S = 30
_MAX_INSTALLER_BYTES = 300 * 1024 * 1024
_SAFE_EXE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*\.exe$")
_SAFE_DMG = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*\.dmg$")
_SHA256 = re.compile(r"^[a-f0-9]{64}$")
_VERSION = re.compile(r"^\d+(?:\.\d+)*$")
_TEAM_IDENTIFIER = re.compile(r"^TeamIdentifier=([A-Z0-9]{10})$", re.MULTILINE)
_MACOS_APP_NAME = "ProcureMate Camera Helper.app"
_MACOS_EXECUTABLE = Path("Contents/MacOS/ProcureMateCameraHelper")
_AGENT_VERSION_HEADER = "X-ProcureMate-Agent-Version"


class UpdateError(RuntimeError):
    """A user-safe update failure."""


@dataclass(frozen=True)
class UpdateRelease:
    version: str
    url: str
    name: str
    size_bytes: int
    sha256: str
    channel: str
    signed: bool
    platform: str = "windows"
    architecture: str = "x64"
    notarized: bool = False


@dataclass(frozen=True)
class UpdateSnapshot:
    """What the window renders.

    ``status``: idle | checking | up_to_date | available | link_required |
    platform_pending | downloading | verifying | installing | error.

    ``platform_pending`` (with ``version``) means a newer release exists but no
    installer for this platform has been published yet — true for every
    Windows helper while the Windows build is blocked upstream. Distinct from
    ``up_to_date`` on purpose.

    ``requires_link`` accompanies ``available`` when the cloud told an unlinked
    helper that a newer version exists but would not hand it the installer —
    the download is authenticated. The helper can say "v0.1.27 is available,
    link to install" instead of pretending it is up to date.
    """

    status: str = "idle"
    version: str = ""
    message: str = ""
    progress_percent: int = 0
    channel: str = ""
    platform: str = ""
    requires_link: bool = False

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def compare_dotted_versions(left: str, right: str) -> int:
    """Compare strictly numeric dotted versions without floating-point tricks."""

    if not _VERSION.fullmatch(left) or not _VERSION.fullmatch(right):
        raise ValueError("invalid numeric dotted version")
    left_parts = [int(part) for part in left.split(".")]
    right_parts = [int(part) for part in right.split(".")]
    width = max(len(left_parts), len(right_parts))
    left_parts.extend([0] * (width - len(left_parts)))
    right_parts.extend([0] * (width - len(right_parts)))
    return (left_parts > right_parts) - (left_parts < right_parts)


def _runtime_target() -> tuple[str, str]:
    if sys.platform == "win32":
        return "windows", "x64"
    if sys.platform == "darwin":
        machine = platform.machine().lower()
        if machine in {"arm64", "aarch64"}:
            return "macos", "arm64"
        if machine in {"x86_64", "amd64"}:
            return "macos", "x64"
    return "unsupported", "unsupported"


def _same_origin(left: str, right: str) -> bool:
    left_url = urllib.parse.urlsplit(left)
    right_url = urllib.parse.urlsplit(right)
    return (
        left_url.scheme.lower(),
        left_url.hostname,
        left_url.port,
    ) == (
        right_url.scheme.lower(),
        right_url.hostname,
        right_url.port,
    )


def _is_loopback_url(url: str) -> bool:
    return (urllib.parse.urlsplit(url).hostname or "").lower() in {
        "localhost",
        "127.0.0.1",
        "::1",
    }


def _default_json_reader(url: str, headers: dict[str, str]) -> tuple[int, dict[str, Any]]:
    request = urllib.request.Request(url, headers=headers, method="GET")  # noqa: S310
    try:
        with urllib.request.urlopen(request, timeout=15) as response:  # noqa: S310
            status = int(getattr(response, "status", 200))
            payload = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        status = int(error.code)
        try:
            payload = json.loads(error.read().decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            payload = {}
    if not isinstance(payload, dict):
        payload = {}
    return status, payload


def _verify_authenticode(installer_path: Path) -> bool:
    """Ask Windows to validate the embedded Authenticode signature."""

    if os.name != "nt":
        return False
    script = (
        "$signature = Get-AuthenticodeSignature -LiteralPath $args[0]; "
        "if ($signature.Status -eq 'Valid') { exit 0 } else { exit 1 }"
    )
    completed = subprocess.run(  # noqa: S603 — fixed executable and script
        [
            "powershell.exe",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            script,
            str(installer_path),
        ],
        check=False,
        capture_output=True,
        timeout=30,
    )
    return completed.returncode == 0


def _verify_macos_installer(installer_path: Path) -> bool:
    if sys.platform != "darwin":
        return False
    stapled = subprocess.run(  # noqa: S603 — fixed Apple verification command
        ["xcrun", "stapler", "validate", str(installer_path)],
        check=False,
        capture_output=True,
        timeout=30,
    )
    if stapled.returncode != 0:
        return False
    assessed = subprocess.run(  # noqa: S603 — fixed Gatekeeper verification command
        [
            "spctl",
            "--assess",
            "--type",
            "open",
            "--context",
            "context:primary-signature",
            "--verbose=2",
            str(installer_path),
        ],
        check=False,
        capture_output=True,
        timeout=30,
    )
    return assessed.returncode == 0


def _verify_installer(installer_path: Path) -> bool:
    name = installer_path.name.lower()
    if name.endswith((".exe", ".exe.part")):
        return _verify_authenticode(installer_path)
    if name.endswith((".dmg", ".dmg.part")):
        return _verify_macos_installer(installer_path)
    return False


def _run_update_command(args: list[str], *, timeout: int) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(  # noqa: S603 — fixed system tools with validated paths
        args,
        check=False,
        capture_output=True,
        timeout=timeout,
    )


def _installed_macos_app() -> Path:
    if sys.platform != "darwin" or not getattr(sys, "frozen", False):
        raise UpdateError("Automatic updates require the installed Camera Helper app.")
    executable = Path(sys.executable)
    allowed = (
        Path("/Applications") / _MACOS_APP_NAME,
        Path.home() / "Applications" / _MACOS_APP_NAME,
    )
    for app in allowed:
        if executable == app / _MACOS_EXECUTABLE and app.is_dir() and not app.is_symlink():
            return app
    raise UpdateError("Move the Camera Helper to Applications once before using automatic updates.")


def _mount_macos_installer(installer_path: Path) -> Path:
    attached = _run_update_command(
        ["hdiutil", "attach", "-nobrowse", "-readonly", "-plist", str(installer_path)],
        timeout=60,
    )
    if attached.returncode != 0:
        raise UpdateError("The verified update couldn't be opened. Nothing was installed.")
    try:
        payload = plistlib.loads(attached.stdout)
    except (plistlib.InvalidFileException, ValueError):
        raise UpdateError(
            "The verified update couldn't be opened. Nothing was installed."
        ) from None
    if not isinstance(payload, dict):
        raise UpdateError("The verified update couldn't be opened. Nothing was installed.")
    entities = payload.get("system-entities")
    if not isinstance(entities, list):
        raise UpdateError("The verified update couldn't be opened. Nothing was installed.")
    mount_points: list[str] = []
    for entity in entities:
        if not isinstance(entity, dict):
            continue
        mount_point = entity.get("mount-point")
        if isinstance(mount_point, str):
            mount_points.append(mount_point)
    if len(mount_points) != 1:
        raise UpdateError("The verified update couldn't be opened. Nothing was installed.")
    return Path(mount_points[0])


def _team_identifier(app_path: Path) -> str:
    inspected = _run_update_command(
        ["codesign", "-dv", "--verbose=4", str(app_path)],
        timeout=30,
    )
    details = inspected.stderr.decode("utf-8", errors="replace")
    match = _TEAM_IDENTIFIER.search(details)
    if inspected.returncode != 0 or match is None:
        raise UpdateError("The update's developer identity couldn't be verified.")
    return match.group(1)


def _verify_macos_app(app_path: Path) -> None:
    if not app_path.is_dir() or app_path.is_symlink():
        raise UpdateError("The verified update did not contain the Camera Helper app.")
    signed = _run_update_command(
        ["codesign", "--verify", "--strict", "--verbose=2", str(app_path)],
        timeout=30,
    )
    if signed.returncode != 0:
        raise UpdateError("The update's app signature couldn't be verified.")
    assessed = _run_update_command(
        ["spctl", "--assess", "--type", "execute", "--verbose=2", str(app_path)],
        timeout=30,
    )
    if assessed.returncode != 0:
        raise UpdateError("Gatekeeper blocked the updated Camera Helper app.")


def _replace_macos_app(source_app: Path, target_app: Path) -> None:
    parent = target_app.parent
    container = Path(tempfile.mkdtemp(prefix=".procuremate-update-", dir=parent))
    staged_app = container / _MACOS_APP_NAME
    backup_app = container / "previous.app"
    try:
        copied = _run_update_command(
            ["ditto", str(source_app), str(staged_app)],
            timeout=120,
        )
        if copied.returncode != 0:
            raise UpdateError("The updated Camera Helper couldn't be copied into Applications.")
        _verify_macos_app(staged_app)
        if _team_identifier(staged_app) != _team_identifier(target_app):
            raise UpdateError("The update's developer identity didn't match the installed app.")
        target_app.rename(backup_app)
        try:
            staged_app.rename(target_app)
        except OSError:
            backup_app.rename(target_app)
            raise
        shutil.rmtree(backup_app, ignore_errors=True)
    finally:
        shutil.rmtree(container, ignore_errors=True)


def _replace_macos_app_with_privileges(source_app: Path, target_app: Path) -> None:
    parent = target_app.parent
    container = parent / f".procuremate-update-{os.getpid()}-{secrets.token_hex(6)}"
    staged_app = container / _MACOS_APP_NAME
    backup_app = container / "previous.app"
    quoted = {
        name: shlex.quote(str(path))
        for name, path in {
            "container": container,
            "source": source_app,
            "staged": staged_app,
            "target": target_app,
            "backup": backup_app,
        }.items()
    }
    command = (
        "set -eu; "
        f"/bin/mkdir -m 700 {quoted['container']}; "
        f"/usr/bin/ditto {quoted['source']} {quoted['staged']}; "
        f"/usr/bin/codesign --verify --strict --verbose=2 {quoted['staged']}; "
        f"/usr/sbin/spctl --assess --type execute --verbose=2 {quoted['staged']}; "
        f"/bin/mv {quoted['target']} {quoted['backup']}; "
        f"if /bin/mv {quoted['staged']} {quoted['target']}; then "
        f"/bin/rm -rf {quoted['backup']} {quoted['container']}; "
        f"else /bin/mv {quoted['backup']} {quoted['target']}; "
        f"/bin/rm -rf {quoted['container']}; exit 1; fi"
    )
    apple_script = (
        "on run argv\ndo shell script (item 1 of argv) with administrator privileges\nend run"
    )
    installed = _run_update_command(
        ["osascript", "-e", apple_script, command],
        timeout=180,
    )
    if installed.returncode != 0:
        raise UpdateError("The update wasn't authorized. Nothing was installed.")


def _schedule_macos_relaunch(target_app: Path) -> None:
    script = 'while /bin/kill -0 "$1" 2>/dev/null; do /bin/sleep 0.2; done; exec /usr/bin/open "$2"'
    subprocess.Popen(  # noqa: S603 — fixed shell program and positional path arguments
        [
            "/bin/sh",
            "-c",
            script,
            "procuremate-update",
            str(os.getpid()),
            str(target_app),
        ],
        close_fds=True,
        start_new_session=True,
    )


def _install_macos_update(installer_path: Path) -> None:
    target_app = _installed_macos_app()
    mount_point = _mount_macos_installer(installer_path)
    try:
        source_app = mount_point / _MACOS_APP_NAME
        _verify_macos_app(source_app)
        if _team_identifier(source_app) != _team_identifier(target_app):
            raise UpdateError("The update's developer identity didn't match the installed app.")
        if os.access(target_app.parent, os.W_OK):
            try:
                _replace_macos_app(source_app, target_app)
            except PermissionError:
                _replace_macos_app_with_privileges(source_app, target_app)
        else:
            _replace_macos_app_with_privileges(source_app, target_app)
    finally:
        detached = _run_update_command(["hdiutil", "detach", str(mount_point)], timeout=30)
        if detached.returncode != 0:
            logger.warning("camera helper update disk image could not be detached")
    _schedule_macos_relaunch(target_app)


def _launch_installer(installer_path: Path) -> None:
    if installer_path.suffix.lower() == ".dmg":
        _install_macos_update(installer_path)
        return
    subprocess.Popen(  # noqa: S603 — verified absolute installer path
        [
            str(installer_path),
            "/VERYSILENT",
            "/SUPPRESSMSGBOXES",
            "/NORESTART",
            "/SP-",
            "/CLOSEAPPLICATIONS",
            "/FORCECLOSEAPPLICATIONS",
            "/NORESTARTAPPLICATIONS",
        ],
        close_fds=True,
    )


class UpdateManager:
    """Thread-safe update checker/downloader consumed by the Tk status window."""

    def __init__(
        self,
        *,
        cloud_url: str,
        current_version: str,
        state_dir: Path,
        token_provider: Callable[[], str | None],
        stop_event: threading.Event,
        json_reader: Callable[[str, dict[str, str]], tuple[int, dict[str, Any]]] = (
            _default_json_reader
        ),
        signature_verifier: Callable[[Path], bool] = _verify_installer,
        installer_launcher: Callable[[Path], None] = _launch_installer,
        check_interval_s: float = _CHECK_INTERVAL_S,
        platform_name: str | None = None,
        architecture: str | None = None,
    ) -> None:
        self._cloud_url = cloud_url.rstrip("/")
        self._current_version = current_version
        self._state_dir = state_dir
        self._token_provider = token_provider
        self._stop_event = stop_event
        self._json_reader = json_reader
        self._signature_verifier = signature_verifier
        self._installer_launcher = installer_launcher
        self._check_interval_s = check_interval_s
        if platform_name is None or architecture is None:
            runtime_platform, runtime_architecture = _runtime_target()
            platform_name = platform_name or runtime_platform
            architecture = architecture or runtime_architecture
        self._platform_name = platform_name
        self._architecture = architecture
        self._lock = threading.Lock()
        self._snapshot = UpdateSnapshot()
        self._release: UpdateRelease | None = None
        self._dismissed_version = ""
        self._worker: threading.Thread | None = None
        # Monotonic deadline for the next unauthenticated (unlinked) check, so an
        # unlinked helper asks about versions on the normal cadence rather than on
        # every 30 s poll for a token.
        self._next_unlinked_check_at = 0.0

    def start(self) -> None:
        threading.Thread(target=self._run_checks, name="update-checker", daemon=True).start()

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            return self._snapshot.to_dict()

    def check_now(self) -> bool:
        return self._start_worker(lambda: self._check(manual=True), "manual-update-check")

    def install_available(self) -> bool:
        with self._lock:
            release = self._release
            if release is None or self._snapshot.status != "available":
                return False
        return self._start_worker(lambda: self._download_and_install(release), "helper-update")

    def dismiss_available(self) -> bool:
        with self._lock:
            if self._snapshot.status not in {
                "available",
                "link_required",
                "platform_pending",
                "error",
            }:
                return False
            if self._release is not None:
                self._dismissed_version = self._release.version
            elif self._snapshot.version:
                # An unlinked "v… is available" has no downloadable release behind
                # it yet; remember the version anyway so "Later" means later.
                self._dismissed_version = self._snapshot.version
            self._snapshot = UpdateSnapshot(status="idle")
        return True

    def _start_worker(self, target: Callable[[], None], name: str) -> bool:
        with self._lock:
            if self._worker is not None and self._worker.is_alive():
                return False
            self._worker = threading.Thread(target=target, name=name, daemon=True)
            self._worker.start()
        return True

    def _run_checks(self) -> None:
        while not self._stop_event.is_set():
            token = self._token_provider()
            if token:
                self._check(manual=False)
                delay = self._check_interval_s
            else:
                # Unlinked: still learn whether a newer version exists (the cloud
                # answers that without a token), on the normal cadence. Keep polling
                # for a token every 30 s so a fresh link gets an authenticated check
                # — the one that can actually download — without waiting hours.
                now = time.monotonic()
                if now >= self._next_unlinked_check_at:
                    self._check(manual=False)
                    self._next_unlinked_check_at = now + self._check_interval_s
                delay = min(self._check_interval_s, _UNPAIRED_RETRY_S)
            if self._stop_event.wait(delay):
                return

    def _set_snapshot(self, snapshot: UpdateSnapshot) -> None:
        with self._lock:
            self._snapshot = snapshot

    def _check(self, *, manual: bool) -> None:
        token = self._token_provider()
        self._set_snapshot(UpdateSnapshot(status="checking"))
        # Operational auth enforces the running Helper version on every linked
        # request. Present it here too: a freshly upgraded standalone binary can
        # reuse its existing token before the next heartbeat updates the stored
        # version, without reopening the endpoint to a crop-era binary that
        # never sent this header.
        headers = {
            "Accept": "application/json",
            _AGENT_VERSION_HEADER: self._current_version,
        }
        if token:
            headers["Authorization"] = f"Bearer {token}"
        try:
            status, payload = self._json_reader(
                f"{self._cloud_url}/api/agent/update?"
                + urllib.parse.urlencode(
                    {
                        "platform": self._platform_name,
                        "architecture": self._architecture,
                    }
                ),
                headers,
            )
            if not token and status in {401, 403}:
                # An older cloud that only answers linked helpers. Not an error the
                # person can retry their way out of — the next step is to link.
                with self._lock:
                    self._release = None
                self._set_snapshot(
                    UpdateSnapshot(
                        status="link_required" if manual else "idle",
                        message=(
                            "Link this helper to your account to check for updates."
                            if manual
                            else ""
                        ),
                    )
                )
                return
            if status != 200 or payload.get("ok") is not True:
                raise UpdateError("ProcureMate couldn't check for updates right now.")
            data = payload.get("data")
            if not isinstance(data, dict) or data.get("available") is not True:
                with self._lock:
                    self._release = None
                # "Nothing installable for this computer" is not "up to date": the
                # cloud names the newest version even when this platform's installer
                # has not been published. Say that, or the person at the desk reads
                # "Up to date" on a build many releases behind.
                latest = data.get("latestVersion") if isinstance(data, dict) else None
                if (
                    isinstance(latest, str)
                    and _VERSION.fullmatch(latest)
                    and compare_dotted_versions(latest, self._current_version) > 0
                ):
                    self._set_snapshot(
                        UpdateSnapshot(
                            status="platform_pending" if manual else "idle",
                            version=latest,
                            platform=self._platform_name,
                        )
                    )
                    return
                self._set_snapshot(UpdateSnapshot(status="up_to_date" if manual else "idle"))
                return
            if not token:
                # Unlinked: the cloud names the version but withholds the installer.
                version, channel = self._parse_available_version(data)
                with self._lock:
                    self._release = None
                    dismissed = self._dismissed_version == version
                if compare_dotted_versions(version, self._current_version) <= 0:
                    self._set_snapshot(UpdateSnapshot(status="up_to_date" if manual else "idle"))
                    return
                self._set_snapshot(
                    UpdateSnapshot(
                        status="idle" if dismissed else "available",
                        version=version,
                        channel=channel,
                        platform=self._platform_name,
                        requires_link=True,
                    )
                )
                return
            release = self._parse_release(data)
            if compare_dotted_versions(release.version, self._current_version) <= 0:
                with self._lock:
                    self._release = None
                self._set_snapshot(UpdateSnapshot(status="up_to_date" if manual else "idle"))
                return
            with self._lock:
                self._release = release
                dismissed = self._dismissed_version == release.version
            self._set_snapshot(
                UpdateSnapshot(
                    status="idle" if dismissed else "available",
                    version=release.version,
                    channel=release.channel,
                    platform=release.platform,
                )
            )
        except (OSError, ValueError, UpdateError, urllib.error.URLError) as error:
            logger.warning("camera helper update check failed (%s)", type(error).__name__)
            self._set_snapshot(
                UpdateSnapshot(
                    status="error" if manual else "idle",
                    message=(str(error) if manual else ""),
                )
            )

    @staticmethod
    def _parse_available_version(data: dict[str, Any]) -> tuple[str, str]:
        """The (version, channel) an unlinked check may trust — nothing installable."""
        version = data.get("version")
        channel = data.get("channel")
        if (
            not isinstance(version, str)
            or not _VERSION.fullmatch(version)
            or channel not in {"verified", "development"}
        ):
            raise UpdateError("ProcureMate returned an invalid update.")
        return version, channel

    def _parse_release(self, data: dict[str, Any]) -> UpdateRelease:
        file = data.get("file")
        version = data.get("version")
        channel = data.get("channel")
        if not isinstance(file, dict) or not isinstance(version, str):
            raise UpdateError("ProcureMate returned an invalid update.")
        name = file.get("name")
        url = file.get("url")
        sha256 = file.get("sha256")
        size_bytes = file.get("sizeBytes")
        signed = file.get("signed")
        notarized = file.get("notarized")
        platform_name = file.get("platform")
        architecture = file.get("architecture")
        safe_name = _SAFE_DMG if platform_name == "macos" else _SAFE_EXE
        if (
            not _VERSION.fullmatch(version)
            or channel not in {"verified", "development"}
            or not isinstance(name, str)
            or not safe_name.fullmatch(name)
            or ".." in name
            or not isinstance(url, str)
            or not url
            or not isinstance(sha256, str)
            or not _SHA256.fullmatch(sha256)
            or not isinstance(size_bytes, int)
            or isinstance(size_bytes, bool)
            or size_bytes <= 0
            or size_bytes > _MAX_INSTALLER_BYTES
            or not isinstance(signed, bool)
            or not isinstance(notarized, bool)
            or platform_name != self._platform_name
            or architecture != self._architecture
        ):
            raise UpdateError("ProcureMate returned an invalid update.")
        resolved_url = urllib.parse.urljoin(f"{self._cloud_url}/", url)
        if channel == "development":
            if signed or not _is_loopback_url(self._cloud_url):
                raise UpdateError("An unsigned update was blocked.")
            if not _same_origin(self._cloud_url, resolved_url):
                raise UpdateError("An unsigned update was blocked.")
        elif not signed or urllib.parse.urlsplit(resolved_url).scheme.lower() != "https":
            raise UpdateError("An unverified update was blocked.")
        elif platform_name == "macos" and not notarized:
            raise UpdateError("An unverified update was blocked.")
        return UpdateRelease(
            version=version,
            url=resolved_url,
            name=name,
            size_bytes=size_bytes,
            sha256=sha256,
            channel=channel,
            signed=signed,
            platform=platform_name,
            architecture=architecture,
            notarized=notarized,
        )

    def _download_and_install(self, release: UpdateRelease) -> None:
        try:
            updates_dir = self._state_dir / "updates"
            updates_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
            part_path = updates_dir / f"{release.name}.part"
            installer_path = updates_dir / release.name
            headers = {
                "Accept": (
                    "application/x-apple-diskimage"
                    if release.platform == "macos"
                    else "application/vnd.microsoft.portable-executable"
                )
            }
            token = self._token_provider()
            if token and _same_origin(self._cloud_url, release.url):
                headers["Authorization"] = f"Bearer {token}"
            request = urllib.request.Request(release.url, headers=headers, method="GET")  # noqa: S310
            self._set_snapshot(
                UpdateSnapshot(
                    status="downloading",
                    version=release.version,
                    channel=release.channel,
                    platform=release.platform,
                )
            )
            digest = hashlib.sha256()
            downloaded = 0
            with urllib.request.urlopen(request, timeout=60) as response:  # noqa: S310
                with part_path.open("wb") as destination:
                    while True:
                        chunk = response.read(1024 * 1024)
                        if not chunk:
                            break
                        downloaded += len(chunk)
                        if downloaded > release.size_bytes:
                            raise UpdateError("The update download was larger than expected.")
                        destination.write(chunk)
                        digest.update(chunk)
                        self._set_snapshot(
                            UpdateSnapshot(
                                status="downloading",
                                version=release.version,
                                channel=release.channel,
                                platform=release.platform,
                                progress_percent=min(99, downloaded * 100 // release.size_bytes),
                            )
                        )
            if downloaded != release.size_bytes or digest.hexdigest() != release.sha256:
                raise UpdateError("The update couldn't be verified. Nothing was installed.")
            self._set_snapshot(
                UpdateSnapshot(
                    status="verifying",
                    version=release.version,
                    channel=release.channel,
                    platform=release.platform,
                    progress_percent=100,
                )
            )
            os.replace(part_path, installer_path)
            if release.channel == "verified" and not self._signature_verifier(installer_path):
                installer_path.unlink(missing_ok=True)
                raise UpdateError(
                    "The update signature couldn't be verified. Nothing was installed."
                )
            self._set_snapshot(
                UpdateSnapshot(
                    status="installing",
                    version=release.version,
                    channel=release.channel,
                    platform=release.platform,
                    progress_percent=100,
                )
            )
            self._installer_launcher(installer_path)
            self._stop_event.set()
        except (OSError, UpdateError, urllib.error.URLError) as error:
            logger.warning("camera helper update failed (%s)", type(error).__name__)
            self._set_snapshot(
                UpdateSnapshot(
                    status="error",
                    version=release.version,
                    channel=release.channel,
                    platform=release.platform,
                    message=str(error) or "The update couldn't be installed. Try again.",
                )
            )

"""Safe per-user startup registration for the packaged macOS helper."""

from __future__ import annotations

import os
import plistlib
import subprocess
import sys
import tempfile
from collections.abc import Callable
from pathlib import Path

LABEL = "com.procuremate.camerahelper"
Runner = Callable[[list[str]], subprocess.CompletedProcess[str]]


class StartupRegistrationError(RuntimeError):
    """Startup could not be registered safely."""


def _run(args: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(args, capture_output=True, text=True, check=False)


def _is_installed_app_executable(executable: Path, home: Path) -> bool:
    text = str(executable)
    if text.startswith("/Volumes/"):
        return False
    suffix = Path("ProcureMate Camera Helper.app/Contents/MacOS/ProcureMateCameraHelper")
    allowed_roots = (Path("/Applications"), home / "Applications")
    return any(executable == root / suffix for root in allowed_roots)


def install_macos_launch_agent(
    executable: Path,
    *,
    home: Path,
    uid: int,
    runner: Runner = _run,
) -> Path:
    """Install and bootstrap a user LaunchAgent for an installed app."""
    executable = executable.expanduser()
    home = home.expanduser()
    if not _is_installed_app_executable(executable, home):
        raise StartupRegistrationError(
            "Move ProcureMate Camera Helper to Applications before enabling startup."
        )

    launch_agents = home / "Library" / "LaunchAgents"
    launch_agents.mkdir(parents=True, exist_ok=True)
    plist_path = launch_agents / f"{LABEL}.plist"
    payload = {
        "Label": LABEL,
        "ProgramArguments": [str(executable), "--background"],
        "RunAtLoad": True,
        # macOS uses this responsible-app association when deciding which Local
        # Network permission applies to a LaunchAgent. Without it the signed
        # Helper can be allowed in Settings while its background discovery
        # sockets are still denied (TN3179).
        "AssociatedBundleIdentifiers": [LABEL],
    }
    temporary_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            dir=launch_agents,
            prefix=f".{LABEL}.",
            suffix=".tmp",
            delete=False,
        ) as temporary:
            temporary_path = Path(temporary.name)
            plistlib.dump(payload, temporary)
            temporary.flush()
            os.fsync(temporary.fileno())
        os.replace(temporary_path, plist_path)
    finally:
        if temporary_path is not None:
            temporary_path.unlink(missing_ok=True)

    domain = f"gui/{uid}"
    loaded = runner(["launchctl", "print", f"{domain}/{LABEL}"])
    if loaded.returncode == 0:
        return plist_path
    bootstrapped = runner(["launchctl", "bootstrap", domain, str(plist_path)])
    if bootstrapped.returncode != 0:
        raise StartupRegistrationError(
            "Could not enable startup. Open System Settings → General → Login Items "
            "and allow ProcureMate Camera Helper."
        )
    return plist_path


def register_current_user_startup() -> bool:
    """Best-effort startup registration for a packaged, installed macOS app."""
    if sys.platform != "darwin" or not getattr(sys, "frozen", False):
        return False
    install_macos_launch_agent(
        Path(sys.executable),
        home=Path.home(),
        uid=os.getuid(),
    )
    return True

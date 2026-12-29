"""Per-user startup registration and installer contract tests."""

from __future__ import annotations

import plistlib
from pathlib import Path
from subprocess import CompletedProcess

import pytest

from procuremate_agent.startup import (
    StartupRegistrationError,
    install_macos_launch_agent,
)


class Runner:
    def __init__(self, results: list[int]) -> None:
        self.results = list(results)
        self.calls: list[list[str]] = []

    def __call__(self, args: list[str]) -> CompletedProcess[str]:
        self.calls.append(args)
        return CompletedProcess(args, self.results.pop(0), "", "failure detail")


def test_installs_per_user_launch_agent_for_installed_app(tmp_path: Path) -> None:
    home = tmp_path / "Users" / "alex"
    executable = home / (
        "Applications/ProcureMate Camera Helper.app/Contents/MacOS/ProcureMateCameraHelper"
    )
    runner = Runner([1, 0])

    plist_path = install_macos_launch_agent(
        executable,
        home=home,
        uid=501,
        runner=runner,
    )

    data = plistlib.loads(plist_path.read_bytes())
    assert data["ProgramArguments"] == [str(executable), "--background"]
    assert data["RunAtLoad"] is True
    assert data["AssociatedBundleIdentifiers"] == ["com.procuremate.camerahelper"]
    assert "KeepAlive" not in data
    assert "UserName" not in data
    assert runner.calls == [
        ["launchctl", "print", "gui/501/com.procuremate.camerahelper"],
        ["launchctl", "bootstrap", "gui/501", str(plist_path)],
    ]


def test_registration_is_idempotent_when_already_loaded(tmp_path: Path) -> None:
    home = tmp_path / "Users" / "alex"
    executable = home / (
        "Applications/ProcureMate Camera Helper.app/Contents/MacOS/ProcureMateCameraHelper"
    )
    runner = Runner([0])

    install_macos_launch_agent(executable, home=home, uid=501, runner=runner)
    install_macos_launch_agent(executable, home=home, uid=501, runner=Runner([0]))

    assert runner.calls == [["launchctl", "print", "gui/501/com.procuremate.camerahelper"]]


def test_mounted_dmg_path_is_never_registered(tmp_path: Path) -> None:
    executable = Path(
        "/Volumes/ProcureMate Camera Helper/ProcureMate Camera Helper.app/"
        "Contents/MacOS/ProcureMateCameraHelper"
    )

    with pytest.raises(StartupRegistrationError, match="Applications"):
        install_macos_launch_agent(
            executable,
            home=tmp_path,
            uid=501,
            runner=Runner([]),
        )


def test_bootstrap_failure_is_actionable(tmp_path: Path) -> None:
    home = tmp_path / "Users" / "alex"
    executable = home / (
        "Applications/ProcureMate Camera Helper.app/Contents/MacOS/ProcureMateCameraHelper"
    )

    with pytest.raises(StartupRegistrationError, match="System Settings"):
        install_macos_launch_agent(
            executable,
            home=home,
            uid=501,
            runner=Runner([1, 5]),
        )


def test_packaging_uses_user_startup_without_service_paths() -> None:
    """Autostart stays per-user and admin-free.

    A machine-wide Windows service would run in Session 0 with no interactive desktop,
    which would take the status window — and the pairing screen it displays — away from
    the user entirely. So: a per-user Scheduled Task, never a service.
    """
    agent_root = Path(__file__).parents[1]
    windows = (agent_root / "installer/windows/procuremate-agent.iss").read_text()
    build = (agent_root / "installer/windows/build.ps1").read_text()
    macos = plistlib.loads(
        (agent_root / "installer/macos/com.procuremate.camerahelper.plist").read_bytes()
    )

    assert 'Name: "startupicon"' in windows
    assert "register-startup-task.ps1" in windows
    # Uninstall must take the task with it, or a removed helper keeps relaunching.
    assert "Unregister-ScheduledTask" in windows
    assert "winsw" not in windows.casefold()
    assert "sc.exe" not in windows.casefold()
    assert "winsw" not in build.casefold()
    assert macos["RunAtLoad"] is True
    assert macos["AssociatedBundleIdentifiers"] == ["com.procuremate.camerahelper"]
    assert "KeepAlive" not in macos
    assert "UserName" not in macos
    assert ".app/Contents/MacOS/ProcureMateCameraHelper" in macos["ProgramArguments"][0]
    assert macos["ProgramArguments"][1] == "--background"


def test_windows_task_restarts_the_helper_without_elevation() -> None:
    """The whole reason for moving off a Startup shortcut."""
    script = (Path(__file__).parents[1] / "installer/windows/register-startup-task.ps1").read_text()

    # Restart-on-failure is the capability a Startup shortcut cannot provide.
    assert "-RestartCount 3" in script
    assert "-RestartInterval" in script
    assert "-AtLogOn" in script
    assert "-Argument '--background'" in script
    # Stays admin-free, or PrivilegesRequired=lowest breaks.
    assert "-RunLevel Limited" in script
    assert "Highest" not in script
    # A cart laptop on battery must keep monitoring.
    assert "-AllowStartIfOnBatteries" in script
    assert "-DontStopIfGoingOnBatteries" in script
    # A daemon must never be timed out by the scheduler.
    assert "ExecutionTimeLimit ([TimeSpan]::Zero)" in script
    assert "Unregister-ScheduledTask" in script

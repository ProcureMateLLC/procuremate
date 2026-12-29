from __future__ import annotations

import hashlib
import io
import plistlib
import shutil
import subprocess
import threading
from pathlib import Path
from typing import Any

import pytest

import procuremate_agent.updater as updater_module
from procuremate_agent.updater import (
    UpdateError,
    UpdateManager,
    UpdateRelease,
    _launch_installer,
    compare_dotted_versions,
)


def _payload(*, channel: str = "verified", signed: bool = True) -> dict[str, Any]:
    return {
        "ok": True,
        "data": {
            "available": True,
            "channel": channel,
            "version": "0.1.13",
            "file": {
                "name": "ProcureMateCameraHelper-Setup.exe",
                "platform": "windows",
                "architecture": "x64",
                "sizeBytes": 4,
                "sha256": hashlib.sha256(b"test").hexdigest(),
                "signed": signed,
                "notarized": False,
                "url": (
                    "/api/agent/update/windows"
                    if channel == "development"
                    else "https://downloads.example.test/helper.exe"
                ),
            },
        },
    }


def _manager(tmp_path: Path, *, cloud_url: str = "https://app.example.test", **kwargs: Any):
    kwargs.setdefault("platform_name", "windows")
    kwargs.setdefault("architecture", "x64")
    kwargs.setdefault("token_provider", lambda: "secret-token")
    return UpdateManager(
        cloud_url=cloud_url,
        current_version="0.1.12",
        state_dir=tmp_path,
        stop_event=threading.Event(),
        **kwargs,
    )


@pytest.mark.parametrize(
    ("left", "right", "expected"),
    [
        ("0.1.12", "0.1.11", 1),
        ("0.1.12", "0.1.12", 0),
        ("1.0", "1.0.0", 0),
        ("1.2.0", "1.10.0", -1),
    ],
)
def test_compare_dotted_versions(left: str, right: str, expected: int) -> None:
    assert compare_dotted_versions(left, right) == expected


@pytest.mark.parametrize(
    ("system_platform", "machine", "expected"),
    [
        ("win32", "AMD64", ("windows", "x64")),
        ("darwin", "arm64", ("macos", "arm64")),
        ("darwin", "x86_64", ("macos", "x64")),
        ("linux", "x86_64", ("unsupported", "unsupported")),
    ],
)
def test_runtime_target_selects_the_published_native_installer(
    system_platform: str,
    machine: str,
    expected: tuple[str, str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(updater_module.sys, "platform", system_platform)
    monkeypatch.setattr(updater_module.platform, "machine", lambda: machine)

    assert updater_module._runtime_target() == expected


def test_background_check_surfaces_a_new_verified_release(tmp_path: Path) -> None:
    seen_headers: list[dict[str, str]] = []

    def read_release(_url: str, headers: dict[str, str]) -> tuple[int, dict[str, Any]]:
        seen_headers.append(dict(headers))
        return 200, _payload()

    manager = _manager(tmp_path, json_reader=read_release)

    manager._check(manual=False)

    assert seen_headers == [
        {
            "Accept": "application/json",
            "X-ProcureMate-Agent-Version": "0.1.12",
            "Authorization": "Bearer secret-token",
        }
    ]
    assert manager.snapshot() == {
        "status": "available",
        "version": "0.1.13",
        "message": "",
        "progress_percent": 0,
        "channel": "verified",
        "platform": "windows",
        "requires_link": False,
    }


def _unlinked_payload() -> dict[str, Any]:
    # What the cloud tells a Helper that sent no token: version facts, no file.
    return {
        "ok": True,
        "data": {
            "available": True,
            "channel": "verified",
            "version": "0.1.13",
            "date": "2026-08-18T00:00:00.000Z",
            "minSupportedVersion": "0.1.12",
            "requiresLink": True,
        },
    }


def test_unlinked_check_sends_no_token_and_reports_the_version_without_an_installer(
    tmp_path: Path,
) -> None:
    seen: list[dict[str, str]] = []

    def reader(_url: str, headers: dict[str, str]) -> tuple[int, dict[str, Any]]:
        seen.append(dict(headers))
        return 200, _unlinked_payload()

    manager = _manager(tmp_path, token_provider=lambda: None, json_reader=reader)

    manager._check(manual=True)

    assert "Authorization" not in seen[0]
    assert seen[0]["X-ProcureMate-Agent-Version"] == "0.1.12"
    assert manager.snapshot() == {
        "status": "available",
        "version": "0.1.13",
        "message": "",
        "progress_percent": 0,
        "channel": "verified",
        "platform": "windows",
        "requires_link": True,
    }
    # Nothing installable was parsed, so "Update now" can never start a download.
    assert manager.install_available() is False


def test_unlinked_check_is_up_to_date_when_the_cloud_names_the_installed_version(
    tmp_path: Path,
) -> None:
    payload = _unlinked_payload()
    payload["data"]["version"] = "0.1.12"
    manager = _manager(
        tmp_path, token_provider=lambda: None, json_reader=lambda _u, _h: (200, payload)
    )

    manager._check(manual=True)

    assert manager.snapshot()["status"] == "up_to_date"


def test_unlinked_check_against_a_cloud_that_refuses_it_asks_to_link_not_retry(
    tmp_path: Path,
) -> None:
    manager = _manager(
        tmp_path,
        token_provider=lambda: None,
        json_reader=lambda _u, _h: (401, {"ok": False, "error": {"code": "unauthorized"}}),
    )

    manager._check(manual=True)
    assert manager.snapshot()["status"] == "link_required"
    assert "Link this helper" in manager.snapshot()["message"]

    manager._check(manual=False)
    assert manager.snapshot()["status"] == "idle"


def test_later_on_an_unlinked_offer_is_remembered_for_that_version(tmp_path: Path) -> None:
    manager = _manager(
        tmp_path, token_provider=lambda: None, json_reader=lambda _u, _h: (200, _unlinked_payload())
    )
    manager._check(manual=False)
    assert manager.snapshot()["status"] == "available"

    assert manager.dismiss_available() is True
    manager._check(manual=False)

    assert manager.snapshot()["status"] == "idle"


def test_unlinked_check_rejects_a_malformed_version(tmp_path: Path) -> None:
    payload = _unlinked_payload()
    payload["data"]["version"] = "latest"
    manager = _manager(
        tmp_path, token_provider=lambda: None, json_reader=lambda _u, _h: (200, payload)
    )

    manager._check(manual=True)

    assert manager.snapshot()["status"] == "error"


def test_macos_check_requests_and_accepts_the_native_architecture(tmp_path: Path) -> None:
    requested_urls: list[str] = []
    payload = {
        "ok": True,
        "data": {
            "available": True,
            "channel": "verified",
            "version": "0.1.13",
            "file": {
                "name": "ProcureMateCameraHelper-macos-arm64.dmg",
                "platform": "macos",
                "architecture": "arm64",
                "sizeBytes": 4,
                "sha256": hashlib.sha256(b"test").hexdigest(),
                "signed": True,
                "notarized": True,
                "url": "https://downloads.example.test/helper-arm64.dmg",
            },
        },
    }

    def read_release(url: str, _headers: dict[str, str]) -> tuple[int, dict[str, Any]]:
        requested_urls.append(url)
        return 200, payload

    manager = _manager(
        tmp_path,
        platform_name="macos",
        architecture="arm64",
        json_reader=read_release,
    )

    manager._check(manual=False)

    assert requested_urls == [
        "https://app.example.test/api/agent/update?platform=macos&architecture=arm64"
    ]
    assert manager.snapshot()["status"] == "available"
    assert manager.snapshot()["platform"] == "macos"
    assert manager._release is not None
    assert manager._release.platform == "macos"
    assert manager._release.architecture == "arm64"


def test_unsigned_release_is_allowed_only_from_loopback(tmp_path: Path) -> None:
    manager = _manager(
        tmp_path,
        json_reader=lambda _url, _headers: (
            200,
            _payload(channel="development", signed=False),
        ),
    )

    manager._check(manual=True)

    assert manager.snapshot()["status"] == "error"
    assert "unsigned update was blocked" in manager.snapshot()["message"].lower()


def test_loopback_development_release_is_available(tmp_path: Path) -> None:
    manager = _manager(
        tmp_path,
        cloud_url="http://127.0.0.1:3000",
        json_reader=lambda _url, _headers: (
            200,
            _payload(channel="development", signed=False),
        ),
    )

    manager._check(manual=False)

    assert manager.snapshot()["status"] == "available"
    assert manager.snapshot()["channel"] == "development"


class _Download(io.BytesIO):
    def __enter__(self) -> _Download:
        return self

    def __exit__(self, *_args: object) -> None:
        self.close()


def test_download_verifies_hash_and_signature_before_launch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    launched: list[Path] = []
    verified: list[Path] = []
    monkeypatch.setattr(
        "procuremate_agent.updater.urllib.request.urlopen",
        lambda _request, timeout: _Download(b"test"),
    )
    manager = _manager(
        tmp_path,
        signature_verifier=lambda path: verified.append(path) is None,
        installer_launcher=launched.append,
    )
    release = UpdateRelease(
        version="0.1.13",
        url="https://downloads.example.test/helper.exe",
        name="ProcureMateCameraHelper-Setup.exe",
        size_bytes=4,
        sha256=hashlib.sha256(b"test").hexdigest(),
        channel="verified",
        signed=True,
    )

    manager._download_and_install(release)

    assert verified == [tmp_path / "updates" / release.name]
    assert launched == [tmp_path / "updates" / release.name]
    assert launched[0].read_bytes() == b"test"
    assert manager.snapshot()["status"] == "installing"


def test_macos_download_uses_disk_image_media_type_before_verification_and_launch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    accepted: list[str] = []
    verified: list[Path] = []
    launched: list[Path] = []

    def download(request: Any, timeout: int) -> _Download:
        assert timeout == 60
        accepted.append(request.get_header("Accept"))
        return _Download(b"test")

    monkeypatch.setattr("procuremate_agent.updater.urllib.request.urlopen", download)
    manager = _manager(
        tmp_path,
        platform_name="macos",
        architecture="arm64",
        signature_verifier=lambda path: verified.append(path) is None,
        installer_launcher=launched.append,
    )
    release = UpdateRelease(
        version="0.1.13",
        url="https://downloads.example.test/helper-arm64.dmg",
        name="ProcureMateCameraHelper-macos-arm64.dmg",
        size_bytes=4,
        sha256=hashlib.sha256(b"test").hexdigest(),
        channel="verified",
        signed=True,
        platform="macos",
        architecture="arm64",
        notarized=True,
    )

    manager._download_and_install(release)

    assert accepted == ["application/x-apple-diskimage"]
    assert verified == [tmp_path / "updates" / release.name]
    assert launched == [tmp_path / "updates" / release.name]
    assert manager.snapshot()["status"] == "installing"


def test_installer_launch_forces_a_quiet_close_without_restart_manager_relaunch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    installer = tmp_path / "ProcureMateCameraHelper-Setup.exe"
    launched: list[tuple[list[str], bool]] = []

    def fake_popen(args: list[str], *, close_fds: bool) -> object:
        launched.append((args, close_fds))
        return object()

    monkeypatch.setattr("procuremate_agent.updater.subprocess.Popen", fake_popen)

    _launch_installer(installer)

    assert launched == [
        (
            [
                str(installer),
                "/VERYSILENT",
                "/SUPPRESSMSGBOXES",
                "/NORESTART",
                "/SP-",
                "/CLOSEAPPLICATIONS",
                "/FORCECLOSEAPPLICATIONS",
                "/NORESTARTAPPLICATIONS",
            ],
            True,
        )
    ]


def test_macos_update_replaces_the_installed_app_and_schedules_a_relaunch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    target_app = home / "Applications" / "ProcureMate Camera Helper.app"
    current_executable = target_app / "Contents" / "MacOS" / "ProcureMateCameraHelper"
    current_executable.parent.mkdir(parents=True)
    current_executable.write_text("old", encoding="utf-8")

    mount_point = tmp_path / "mounted"
    source_app = mount_point / "ProcureMate Camera Helper.app"
    source_executable = source_app / "Contents" / "MacOS" / "ProcureMateCameraHelper"
    source_executable.parent.mkdir(parents=True)
    source_executable.write_text("new", encoding="utf-8")

    installer = tmp_path / "ProcureMateCameraHelper-macos-arm64.dmg"
    installer.write_bytes(b"verified dmg")
    commands: list[list[str]] = []
    launched: list[tuple[list[str], dict[str, Any]]] = []

    def result(args: list[str], *, stdout: bytes = b"", stderr: bytes = b"") -> Any:
        return subprocess.CompletedProcess(args, 0, stdout=stdout, stderr=stderr)

    def fake_run(args: list[str], *, check: bool, capture_output: bool, timeout: int) -> Any:
        assert check is False
        assert capture_output is True
        commands.append(args)
        if args[:2] == ["hdiutil", "attach"]:
            payload = plistlib.dumps({"system-entities": [{"mount-point": str(mount_point)}]})
            return result(args, stdout=payload)
        if args[0] == "codesign" and "-dv" in args:
            return result(args, stderr=b"TeamIdentifier=PMATE12345\n")
        if args[0] == "ditto":
            assert timeout == 120
            shutil.copytree(args[1], args[2], symlinks=True)
            return result(args)
        return result(args)

    def fake_popen(args: list[str], **kwargs: Any) -> object:
        launched.append((args, kwargs))
        return object()

    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.setattr(updater_module.sys, "platform", "darwin")
    monkeypatch.setattr(updater_module.sys, "frozen", True, raising=False)
    monkeypatch.setattr(updater_module.sys, "executable", str(current_executable))
    monkeypatch.setattr(updater_module.os, "getpid", lambda: 4242)
    monkeypatch.setattr(updater_module.subprocess, "run", fake_run)
    monkeypatch.setattr(updater_module.subprocess, "Popen", fake_popen)

    _launch_installer(installer)

    assert current_executable.read_text(encoding="utf-8") == "new"
    assert [command[:2] for command in commands].count(["codesign", "--verify"]) == 2
    assert any(command[:2] == ["spctl", "--assess"] for command in commands)
    assert any(command[:2] == ["hdiutil", "detach"] for command in commands)
    assert len(launched) == 1
    relaunch_args, relaunch_options = launched[0]
    assert relaunch_args[0] == "/bin/sh"
    assert "4242" in relaunch_args
    assert str(target_app) in relaunch_args
    assert relaunch_options == {"close_fds": True, "start_new_session": True}


def test_macos_update_rejects_an_app_signed_by_a_different_team(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    target_app = home / "Applications" / "ProcureMate Camera Helper.app"
    current_executable = target_app / "Contents" / "MacOS" / "ProcureMateCameraHelper"
    current_executable.parent.mkdir(parents=True)
    current_executable.write_text("old", encoding="utf-8")

    mount_point = tmp_path / "mounted"
    source_app = mount_point / "ProcureMate Camera Helper.app"
    source_executable = source_app / "Contents" / "MacOS" / "ProcureMateCameraHelper"
    source_executable.parent.mkdir(parents=True)
    source_executable.write_text("new", encoding="utf-8")
    installer = tmp_path / "ProcureMateCameraHelper-macos-arm64.dmg"
    installer.write_bytes(b"verified dmg")

    def result(args: list[str], *, stdout: bytes = b"", stderr: bytes = b"") -> Any:
        return subprocess.CompletedProcess(args, 0, stdout=stdout, stderr=stderr)

    def fake_run(args: list[str], *, check: bool, capture_output: bool, timeout: int) -> Any:
        assert check is False
        assert capture_output is True
        if args[:2] == ["hdiutil", "attach"]:
            payload = plistlib.dumps({"system-entities": [{"mount-point": str(mount_point)}]})
            return result(args, stdout=payload)
        if args[0] == "codesign" and "-dv" in args:
            team = b"PMATE12345" if Path(args[-1]) == target_app else b"OTHER12345"
            return result(args, stderr=b"TeamIdentifier=" + team + b"\n")
        return result(args)

    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.setattr(updater_module.sys, "platform", "darwin")
    monkeypatch.setattr(updater_module.sys, "frozen", True, raising=False)
    monkeypatch.setattr(updater_module.sys, "executable", str(current_executable))
    monkeypatch.setattr(updater_module.subprocess, "run", fake_run)
    monkeypatch.setattr(
        updater_module.subprocess,
        "Popen",
        lambda *_args, **_kwargs: pytest.fail("an untrusted update must not relaunch"),
    )

    with pytest.raises(UpdateError, match="developer identity"):
        _launch_installer(installer)

    assert current_executable.read_text(encoding="utf-8") == "old"


def test_macos_installer_verification_requires_gatekeeper_and_a_stapled_ticket(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    installer = tmp_path / "ProcureMateCameraHelper-macos-arm64.dmg.part"
    commands: list[list[str]] = []

    class Result:
        returncode = 0

    def fake_run(args: list[str], *, check: bool, capture_output: bool, timeout: int) -> Result:
        assert check is False
        assert capture_output is True
        assert timeout == 30
        commands.append(args)
        return Result()

    monkeypatch.setattr(updater_module.sys, "platform", "darwin")
    monkeypatch.setattr(updater_module.subprocess, "run", fake_run)

    assert updater_module._verify_installer(installer) is True
    assert commands == [
        ["xcrun", "stapler", "validate", str(installer)],
        [
            "spctl",
            "--assess",
            "--type",
            "open",
            "--context",
            "context:primary-signature",
            "--verbose=2",
            str(installer),
        ],
    ]


def test_bad_checksum_never_launches_installer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    launched: list[Path] = []
    monkeypatch.setattr(
        "procuremate_agent.updater.urllib.request.urlopen",
        lambda _request, timeout: _Download(b"nope"),
    )
    manager = _manager(tmp_path, installer_launcher=launched.append)
    release = UpdateRelease(
        version="0.1.13",
        url="https://downloads.example.test/helper.exe",
        name="ProcureMateCameraHelper-Setup.exe",
        size_bytes=4,
        sha256=hashlib.sha256(b"test").hexdigest(),
        channel="verified",
        signed=True,
    )

    manager._download_and_install(release)

    assert launched == []
    assert manager.snapshot()["status"] == "error"
    assert "verified" in manager.snapshot()["message"].lower()


def test_invalid_version_is_rejected() -> None:
    with pytest.raises(ValueError):
        compare_dotted_versions("v1.2", "1.2")


def test_update_error_is_user_safe() -> None:
    assert str(UpdateError("Nothing was installed.")) == "Nothing was installed."


def _platform_pending_payload() -> dict[str, Any]:
    # A release exists, but not for this computer's platform.
    return {
        "ok": True,
        "data": {
            "available": False,
            "latestVersion": "0.1.13",
            "channel": "verified",
            "date": "2026-08-18T00:00:00.000Z",
        },
    }


def test_a_newer_release_without_an_installer_for_this_platform_is_not_up_to_date(
    tmp_path: Path,
) -> None:
    manager = _manager(tmp_path, json_reader=lambda _u, _h: (200, _platform_pending_payload()))

    manager._check(manual=True)

    assert manager.snapshot() == {
        "status": "platform_pending",
        "version": "0.1.13",
        "message": "",
        "progress_percent": 0,
        "channel": "",
        "platform": "windows",
        "requires_link": False,
    }
    assert manager.install_available() is False
    assert manager.dismiss_available() is True


def test_platform_pending_stays_quiet_in_the_background(tmp_path: Path) -> None:
    manager = _manager(tmp_path, json_reader=lambda _u, _h: (200, _platform_pending_payload()))

    manager._check(manual=False)

    assert manager.snapshot()["status"] == "idle"


def test_an_older_or_equal_latest_version_is_still_up_to_date(tmp_path: Path) -> None:
    payload = _platform_pending_payload()
    payload["data"]["latestVersion"] = "0.1.12"
    manager = _manager(tmp_path, json_reader=lambda _u, _h: (200, payload))

    manager._check(manual=True)

    assert manager.snapshot()["status"] == "up_to_date"


def test_a_malformed_latest_version_falls_back_to_up_to_date(tmp_path: Path) -> None:
    payload = _platform_pending_payload()
    payload["data"]["latestVersion"] = "soon"
    manager = _manager(tmp_path, json_reader=lambda _u, _h: (200, payload))

    manager._check(manual=True)

    assert manager.snapshot()["status"] == "up_to_date"

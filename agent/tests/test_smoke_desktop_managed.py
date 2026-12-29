from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from scripts import smoke_desktop_managed as smoke

_OPEN_ERROR = "packaged capture worker could not open a real video through FFmpeg"


@pytest.fixture(autouse=True)
def isolate_keyring(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PYTHON_KEYRING_BACKEND", "keyring.backends.null.Keyring")


def test_write_ffmpeg_probe_creates_nonempty_video(tmp_path: Path) -> None:
    probe = tmp_path / "probe.mp4"
    smoke.write_ffmpeg_probe(probe)
    assert probe.stat().st_size > 0


def test_probe_uses_committed_synthetic_fixture_without_an_opencv_writer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import cv2

    probe = tmp_path / "probe.mp4"
    monkeypatch.setattr(
        cv2, "VideoWriter", lambda *_: pytest.fail("probe must not need an encoder")
    )
    smoke.write_ffmpeg_probe(probe)
    fixture = Path(smoke.__file__).with_name("fixtures") / "ffmpeg-probe.mp4"
    assert probe.read_bytes() == fixture.read_bytes()
    assert 0 < probe.stat().st_size < 10_000
    capture = cv2.VideoCapture(str(probe), cv2.CAP_FFMPEG)
    try:
        assert capture.isOpened() and capture.getBackendName() == "FFMPEG"
        frames = []
        while True:
            ok, frame = capture.read()
            if not ok:
                break
            frames.append(frame)
        assert len(frames) == 10
        assert all(frame.shape == (36, 64, 3) for frame in frames)
    finally:
        capture.release()


def test_source_capture_worker_opens_real_ffmpeg_video_without_reading(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(smoke.CaptureProcess, "read", lambda *_: pytest.fail("must not read"))
    smoke.check_capture_worker(
        [sys.executable, "-m", "procuremate_agent.cameras.capture_worker"], tmp_path
    )
    output = capsys.readouterr().out
    assert "SMOKE PYTHON OPENCV VIDEO IO" in output
    assert output.splitlines()[-2:] == [
        "CAPTURE WORKER SMOKE OK",
        "CAPTURE WORKER FFMPEG OPEN OK (committed mp4v fixture)",
    ]


def test_zero_byte_probe_fails_with_plain_message(tmp_path: Path) -> None:
    def empty_probe(path: Path) -> None:
        path.write_bytes(b"")

    with pytest.raises(RuntimeError, match=f"^{_OPEN_ERROR}$"):
        smoke.check_capture_worker(
            [sys.executable, "-m", "procuremate_agent.cameras.capture_worker"],
            tmp_path,
            write_probe=empty_probe,
        )


@pytest.mark.parametrize("probe_opened", [True, False])
def test_capture_checks_keep_base_command_and_release_both_children(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, probe_opened: bool
) -> None:
    created: list[tuple[Path, list[str]]] = []
    released: list[Path] = []

    class Capture:
        def __init__(self, reference: str, *, command: list[str]) -> None:
            self.path = Path(reference)
            created.append((self.path, command))

        def isOpened(self) -> bool:
            return self.path.suffix == ".mp4" and probe_opened

        def release(self) -> None:
            released.append(self.path)

    monkeypatch.setattr(smoke, "CaptureProcess", Capture)
    base = ["synthetic-python", "-m", "synthetic-worker"]
    if probe_opened:
        smoke.check_capture_worker(base, tmp_path, write_probe=lambda path: path.write_bytes(b"x"))
    else:
        with pytest.raises(RuntimeError, match=f"^{_OPEN_ERROR}$"):
            smoke.check_capture_worker(
                base, tmp_path, write_probe=lambda path: path.write_bytes(b"x")
            )
    assert len(created) == 2
    assert created[0][0].name == "missing-video.avi"
    assert not created[0][0].exists()
    assert all(command == [*base, "--capture-worker"] for _, command in created)
    assert released == [path for path, _ in created]
    assert base == ["synthetic-python", "-m", "synthetic-worker"]


def test_run_preserves_capture_then_desktop_smoke_with_one_temporary_state(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    executable = tmp_path / "synthetic-helper"
    executable.write_bytes(b"not-executed")
    calls: list[tuple[str, list[str], Path]] = []

    def capture(base: list[str], state: Path) -> None:
        assert state.is_dir()
        calls.append(("capture", base, state))

    def desktop(base: list[str], state: Path) -> None:
        assert state.is_dir()
        calls.append(("desktop", base, state))

    monkeypatch.setattr(smoke, "check_capture_worker", capture)
    monkeypatch.setattr(smoke, "check_desktop_managed", desktop)
    smoke.run(executable)
    assert [name for name, _, _ in calls] == ["capture", "desktop"]
    assert all(base == [str(executable.resolve())] for _, base, _ in calls)
    assert calls[0][2] == calls[1][2]
    assert not calls[0][2].exists()


def test_module_smoke_isolates_keyring_before_either_child(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.delenv("PYTHON_KEYRING_BACKEND")
    calls: list[tuple[str, list[str], Path]] = []

    def check(name: str, base: list[str], state: Path) -> None:
        assert smoke.os.environ["PYTHON_KEYRING_BACKEND"] == "keyring.backends.null.Keyring"
        assert state.is_dir()
        calls.append((name, base, state))

    monkeypatch.setattr(smoke, "check_capture_worker", lambda *args: check("capture", *args))
    monkeypatch.setattr(smoke, "check_desktop_managed", lambda *args: check("desktop", *args))
    smoke.run(module=True)
    assert [name for name, _, _ in calls] == ["capture", "desktop"]
    assert all(base == [sys.executable, "-m", "procuremate_agent.main"] for _, base, _ in calls)
    assert calls[0][2] == calls[1][2]
    assert not calls[0][2].exists()
    assert "keyring.backends.null.Keyring" in capsys.readouterr().out


def test_module_smoke_preserves_an_explicit_keyring_backend(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("PYTHON_KEYRING_BACKEND", "synthetic.test.Keyring")
    monkeypatch.setattr(smoke, "check_capture_worker", lambda *args: None)
    monkeypatch.setattr(smoke, "check_desktop_managed", lambda *args: None)
    smoke.run(module=True)
    assert smoke.os.environ["PYTHON_KEYRING_BACKEND"] == "synthetic.test.Keyring"


@pytest.mark.parametrize("arguments", [[], ["synthetic-helper", "--module"]])
def test_cli_requires_exactly_one_runtime_target(
    monkeypatch: pytest.MonkeyPatch, arguments: list[str]
) -> None:
    monkeypatch.setattr(sys, "argv", ["smoke_desktop_managed.py", *arguments])
    with pytest.raises(SystemExit) as result:
        smoke.main()
    assert result.value.code == 2


def test_cli_selects_source_module_without_an_executable(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[object, dict[str, bool]]] = []
    monkeypatch.setattr(sys, "argv", ["smoke_desktop_managed.py", "--module"])
    monkeypatch.setattr(
        smoke, "run", lambda executable, **kwargs: calls.append((executable, kwargs))
    )
    assert smoke.main() == 0
    assert calls == [(None, {"module": True, "io": False, "io_only": False})]


@pytest.mark.parametrize("io_only", [False, True])
def test_io_modes_run_probe_and_only_requested_other_smokes(tmp_path, monkeypatch, io_only):
    executable = tmp_path / "synthetic-helper"
    executable.write_bytes(b"not-executed")
    calls = []
    monkeypatch.setattr(smoke, "check_io", lambda base: calls.append("io"))
    monkeypatch.setattr(smoke, "check_capture_worker", lambda *args: calls.append("capture"))
    monkeypatch.setattr(smoke, "check_desktop_managed", lambda *args: calls.append("desktop"))
    smoke.run(executable, io=True, io_only=io_only)
    assert calls == (["io"] if io_only else ["capture", "desktop", "io"])


@pytest.mark.parametrize("result", ["ok", "missing", "failed", "timeout"])
def test_io_smoke_requires_success_line_and_has_bounded_timeout(monkeypatch, capsys, result):
    import subprocess

    monkeypatch.setattr(smoke.sys, "platform", "win32")

    def run(command, **kwargs):
        assert command == ["helper", "--self-test-io"]
        assert kwargs["timeout"] == 120
        if result == "timeout":
            raise subprocess.TimeoutExpired(command, 120)
        return SimpleNamespace(
            returncode=1 if result == "failed" else 0,
            stdout="SELF-TEST IO OK version=test keyring=native http_status=200\n"
            if result == "ok"
            else "",
            stderr="",
        )

    monkeypatch.setattr(smoke.subprocess, "run", run)
    if result == "ok":
        smoke.check_io(["helper"])
        assert "SELF-TEST IO OK" in capsys.readouterr().out
    else:
        with pytest.raises(RuntimeError, match="IO self-test"):
            smoke.check_io(["helper"])


@pytest.mark.parametrize("failure", [None, "probe", "search"])
def test_mac_io_smoke_restores_default_and_search_list_even_on_failure(monkeypatch, failure):
    import subprocess

    monkeypatch.setattr(smoke.sys, "platform", "darwin")
    calls = []
    original = "/Users/runner/Library/Keychains/login keychain-db"

    def run(command, **kwargs):
        calls.append(command)
        if command == ["security", "default-keychain", "-d", "user"]:
            return SimpleNamespace(stdout='"' + original + '"\n', returncode=0)
        if command == ["security", "list-keychains", "-d", "user"]:
            return SimpleNamespace(
                stdout='"' + original + '"\n"/Library/Keychains/System.keychain"\n', returncode=0
            )
        if (
            failure == "search"
            and command[1:5] == ["list-keychains", "-d", "user", "-s"]
            and command[5] != original
        ):
            raise subprocess.CalledProcessError(1, command)
        if command[0] == "helper" and failure == "probe":
            raise subprocess.TimeoutExpired(command, 120)
        return SimpleNamespace(stdout="SELF-TEST IO OK version=test\n", stderr="", returncode=0)

    monkeypatch.setattr(smoke.subprocess, "run", run)
    if failure:
        with pytest.raises((RuntimeError, subprocess.CalledProcessError)):
            smoke.check_io(["helper"])
    else:
        smoke.check_io(["helper"])
    created = next(c for c in calls if c[1] == "create-keychain")[-1]
    assert ["security", "default-keychain", "-d", "user", "-s", created] in calls
    assert [
        "security",
        "list-keychains",
        "-d",
        "user",
        "-s",
        created,
        original,
        "/Library/Keychains/System.keychain",
    ] in calls
    assert calls[-3:] == [
        [
            "security",
            "list-keychains",
            "-d",
            "user",
            "-s",
            original,
            "/Library/Keychains/System.keychain",
        ],
        ["security", "default-keychain", "-d", "user", "-s", original],
        ["security", "delete-keychain", created],
    ]

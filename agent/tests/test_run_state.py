"""Previous-run accounting uses temporary files and synthetic Desktop envelopes only."""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any, get_args

import pytest

from procuremate_agent.run_state import STOP_REASONS, RunStateStore, StopReason

START = "2026-10-19T12:00:00+00:00"
STOP = "2026-10-19T12:01:00+00:00"
RUN_ID = "11111111-1111-4111-8111-111111111111"
NEXT_ID = "22222222-2222-4222-8222-222222222222"


def store(path: Path, *, previous: str | None = None, at: str = START) -> RunStateStore:
    return RunStateStore(
        path,
        clock=lambda: at,
        environ={} if previous is None else {"PROCUREMATE_PREVIOUS_EXIT": previous},
    )


def clean_marker(path: Path, reason: StopReason = "restart") -> None:
    previous = store(path)
    previous.begin(RUN_ID)
    previous.finish(reason)


def test_stop_reason_authority_matches_the_wire_allowlist() -> None:
    assert STOP_REASONS == (
        "app_quit",
        "update",
        "restart",
        "system_shutdown",
        "user_logoff",
        "signal",
        "unknown",
    )
    assert set(STOP_REASONS) == set(get_args(StopReason))


def test_first_run_reports_none_and_writes_an_unclean_marker(tmp_path: Path) -> None:
    path = tmp_path / "state" / "run-state.json"
    current = store(path)
    assert current.begin(RUN_ID) is None
    assert current.started_at == START
    assert json.loads(path.read_text()) == {
        "v": 1,
        "run_id": RUN_ID,
        "started_at": START,
        "clean": False,
    }


@pytest.mark.parametrize("reason", STOP_REASONS)
def test_clean_exit_preserves_run_start_and_reports_only_reason(
    tmp_path: Path, reason: StopReason
) -> None:
    path = tmp_path / "run-state.json"
    clock = iter([START, STOP])
    current = RunStateStore(path, clock=lambda: next(clock), environ={})
    assert current.begin(RUN_ID) is None
    current.finish(reason)
    assert json.loads(path.read_text()) == {
        "v": 1,
        "run_id": RUN_ID,
        "started_at": START,
        "clean": True,
        "stopped_at": STOP,
        "reason": reason,
    }
    assert store(path).begin(NEXT_ID) == {"kind": "clean", "reason": reason}
    assert json.loads(path.read_text())["clean"] is False


def test_a_run_without_finish_is_reported_as_unclean(tmp_path: Path) -> None:
    path = tmp_path / "run-state.json"
    store(path).begin(RUN_ID)
    assert store(path).begin(NEXT_ID) == {"kind": "unclean"}


@pytest.mark.parametrize(
    "content",
    [
        "{torn",
        "",
        "null",
        "[]",
        "42",
        "{}",
        '{"clean": "true", "reason": "restart"}',
        '{"clean": true}',
        '{"clean": true, "reason": "private arbitrary text"}',
        '{"clean": false, "reason": "restart"}',
    ],
)
def test_corrupt_marker_is_unclean_not_a_first_run(tmp_path: Path, content: str) -> None:
    path = tmp_path / "run-state.json"
    path.write_text(content)
    assert store(path).begin(RUN_ID) == {"kind": "unclean"}


def test_invalid_utf8_marker_is_unclean(tmp_path: Path) -> None:
    path = tmp_path / "run-state.json"
    path.write_bytes(b"\xff\xfe")
    assert store(path).begin(RUN_ID) == {"kind": "unclean"}


def test_excessively_nested_marker_is_unclean_and_does_not_block_start(tmp_path: Path) -> None:
    path = tmp_path / "run-state.json"
    path.write_text("[" * 10_000 + '"PRIVATE_MARKER"' + "]" * 10_000)
    assert store(path).begin(RUN_ID) == {"kind": "unclean"}
    assert json.loads(path.read_text())["run_id"] == RUN_ID


def test_finish_before_begin_does_not_create_or_replace_a_marker(tmp_path: Path) -> None:
    path = tmp_path / "nested" / "run-state.json"
    store(path).finish("app_quit")
    assert not path.parent.exists()
    path.parent.mkdir()
    path.write_text("previous run")
    store(path).finish("app_quit")
    assert path.read_text() == "previous run"


@pytest.mark.parametrize("kind", ["crash", "forced", "watchdog"])
@pytest.mark.parametrize("local", ["missing", "unclean", "clean"])
def test_valid_desktop_exit_always_overrides_local_kind(
    tmp_path: Path, kind: str, local: str
) -> None:
    path = tmp_path / "run-state.json"
    if local == "clean":
        clean_marker(path)
    elif local == "unclean":
        store(path).begin(RUN_ID)
    envelope = {"kind": kind, "exit_code": None, "signal": "SIGTERM", "consecutive_crashes": 2}
    expected = dict(envelope)
    if local == "clean":
        expected["reason"] = "restart"
    assert store(path, previous=json.dumps(envelope)).begin(NEXT_ID) == expected


def test_clean_watchdog_restart_keeps_desktop_give_up_history(tmp_path: Path) -> None:
    path = tmp_path / "run-state.json"
    clean_marker(path)
    envelope = {
        "kind": "watchdog",
        "exit_code": 0,
        "signal": None,
        "consecutive_crashes": 4,
        "gave_up": {"kind": "watchdog", "at": "2026-10-19T11:00:00.123Z"},
    }
    assert store(path, previous=json.dumps(envelope)).begin(NEXT_ID) == {
        **envelope,
        "reason": "restart",
    }


@pytest.mark.parametrize("code", [-2147483648, 0, 3221225477, 3221226505, 4294967295, None])
def test_signed_exit_and_unsigned_windows_dword_are_accepted(tmp_path: Path, code: int) -> None:
    envelope = {"kind": "crash", "exit_code": code}
    assert (
        store(tmp_path / "run-state.json", previous=json.dumps(envelope)).begin(RUN_ID) == envelope
    )


@pytest.mark.parametrize("count", [0, 100])
def test_consecutive_crash_boundaries_are_inclusive(tmp_path: Path, count: int) -> None:
    envelope = {"kind": "crash", "consecutive_crashes": count, "gave_up": None}
    assert (
        store(tmp_path / "run-state.json", previous=json.dumps(envelope)).begin(RUN_ID) == envelope
    )


@pytest.mark.parametrize(
    "envelope",
    [
        {},
        {"kind": "clean"},
        {"kind": "unclean"},
        {"kind": "unknown"},
        {"kind": "crash", "v": 1},
        {"kind": "crash", "attempts": 3},
        {"kind": "crash", "reason": "restart"},
        {"kind": "crash", "private": "DO_NOT_LOG_THIS_VALUE"},
        {"kind": "crash", "exit_code": -2147483649},
        {"kind": "crash", "exit_code": 4294967296},
        {"kind": "crash", "exit_code": True},
        {"kind": "crash", "exit_code": 1.5},
        {"kind": "crash", "exit_code": "3221225477"},
        {"kind": "crash", "signal": "sigterm"},
        {"kind": "crash", "signal": "SIGTERM\n"},
        {"kind": "crash", "signal": "A" * 17},
        {"kind": "crash", "signal": ""},
        {"kind": "crash", "signal": 9},
        {"kind": "crash", "consecutive_crashes": -1},
        {"kind": "crash", "consecutive_crashes": 101},
        {"kind": "crash", "consecutive_crashes": True},
        {"kind": "crash", "consecutive_crashes": 1.0},
        {"kind": "crash", "consecutive_crashes": None},
        {"kind": "crash", "gave_up": {}},
        {"kind": "crash", "gave_up": "watchdog"},
        {"kind": "crash", "gave_up": {"kind": "forced", "at": START}},
        {"kind": "crash", "gave_up": {"kind": "crash", "at": START, "attempts": 4}},
        {"kind": "crash", "gave_up": {"kind": "crash", "at": START, "v": 1}},
        {"kind": "crash", "gave_up": {"kind": "crash", "at": "not a timestamp"}},
        {"kind": "crash", "gave_up": {"kind": "crash", "at": "2026-10-19"}},
        {"kind": "crash", "gave_up": {"kind": "crash", "at": "2026-10-19T12:00:00"}},
        {"kind": "crash", "gave_up": {"kind": "crash", "at": "2026-19-19T12:00:00Z"}},
        {"kind": "crash", "gave_up": {"kind": "crash", "at": 123}},
    ],
)
def test_invalid_desktop_envelope_is_ignored_with_one_value_free_warning(
    tmp_path: Path, caplog: pytest.LogCaptureFixture, envelope: dict[str, Any]
) -> None:
    path = tmp_path / "run-state.json"
    clean_marker(path)
    caplog.set_level(logging.WARNING)
    raw = json.dumps(envelope)
    assert store(path, previous=raw).begin(NEXT_ID) == {"kind": "clean", "reason": "restart"}
    warnings = [record for record in caplog.records if record.levelno == logging.WARNING]
    assert len(warnings) == 1
    assert warnings[0].getMessage() == "invalid Desktop previous-exit report ignored"
    assert "DO_NOT_LOG_THIS_VALUE" not in caplog.text
    assert raw not in caplog.text


@pytest.mark.parametrize("raw", ["", "{not json DO_NOT_LOG_THIS_VALUE", "null", "[]", "42"])
def test_malformed_desktop_json_is_ignored_without_echoing_it(
    tmp_path: Path, caplog: pytest.LogCaptureFixture, raw: str
) -> None:
    caplog.set_level(logging.WARNING)
    assert store(tmp_path / "run-state.json", previous=raw).begin(RUN_ID) is None
    assert [record.getMessage() for record in caplog.records] == [
        "invalid Desktop previous-exit report ignored"
    ]


def test_excessively_nested_desktop_json_keeps_local_exit_and_warns_once(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    path = tmp_path / "run-state.json"
    clean_marker(path)
    raw = "[" * 10_000 + '"PRIVATE_DESKTOP_EXIT"' + "]" * 10_000
    caplog.set_level(logging.WARNING)
    assert store(path, previous=raw).begin(NEXT_ID) == {"kind": "clean", "reason": "restart"}
    assert [record.getMessage() for record in caplog.records] == [
        "invalid Desktop previous-exit report ignored"
    ]
    assert "PRIVATE_DESKTOP_EXIT" not in caplog.text
    assert json.loads(path.read_text())["run_id"] == NEXT_ID


def test_default_environment_reads_only_the_desktop_previous_exit_variable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PROCUREMATE_PREVIOUS_EXIT", '{"kind":"forced","signal":null}')
    assert RunStateStore(tmp_path / "run-state.json", clock=lambda: START).begin(RUN_ID) == {
        "kind": "forced",
        "signal": None,
    }


def test_marker_replacement_is_atomic_and_flushes_the_complete_file_first(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import procuremate_agent.run_state as module

    path = tmp_path / "run-state.json"
    clean_marker(path)
    original = path.read_bytes()
    real_replace = module.os.replace
    real_fsync = module.os.fsync
    events = []

    def fsync(fd: int) -> None:
        real_fsync(fd)
        events.append("fsync")

    def replace(source: Any, destination: Any) -> None:
        assert Path(destination) == path
        assert Path(source).parent == path.parent
        assert Path(source) != path
        assert path.read_bytes() == original
        assert json.loads(Path(source).read_text())["run_id"] == NEXT_ID
        assert events == ["fsync"]
        events.append("replace")
        real_replace(source, destination)

    monkeypatch.setattr(module.os, "fsync", fsync)
    monkeypatch.setattr(module.os, "replace", replace)
    assert store(path).begin(NEXT_ID) == {"kind": "clean", "reason": "restart"}
    assert events == ["fsync", "replace"]
    assert not list(tmp_path.glob(".run-state.json.*.tmp"))


def test_torn_temporary_file_does_not_become_the_previous_run(tmp_path: Path) -> None:
    path = tmp_path / "run-state.json"
    torn = tmp_path / ".run-state.json.interrupted.tmp"
    torn.write_text('{"clean":')
    assert store(path).begin(RUN_ID) is None
    assert torn.read_text() == '{"clean":'
    store(path).finish("restart")  # This new instance has not begun.
    assert store(path).begin(NEXT_ID) == {"kind": "unclean"}


def test_failed_begin_keeps_previous_marker_and_cannot_finish_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    import procuremate_agent.run_state as module

    path = tmp_path / "run-state.json"
    clean_marker(path)
    original = path.read_bytes()

    def fail_replace(_source: Any, _destination: Any) -> None:
        raise OSError("DO_NOT_LOG_THIS_VALUE")

    monkeypatch.setattr(module.os, "replace", fail_replace)
    current = store(path)
    with pytest.raises(OSError):
        current.begin(NEXT_ID)
    current.finish("app_quit")
    assert path.read_bytes() == original
    assert not list(tmp_path.glob(".run-state.json.*.tmp"))
    assert "DO_NOT_LOG_THIS_VALUE" not in caplog.text


def test_failed_finish_keeps_the_running_marker_unclean(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import procuremate_agent.run_state as module

    path = tmp_path / "run-state.json"
    current = store(path)
    current.begin(RUN_ID)
    original = path.read_bytes()

    def fail_replace(_source: Any, _destination: Any) -> None:
        raise OSError("synthetic atomic replace failure")

    monkeypatch.setattr(module.os, "replace", fail_replace)
    with pytest.raises(OSError):
        current.finish("app_quit")
    assert path.read_bytes() == original
    assert json.loads(original)["clean"] is False
    assert not list(tmp_path.glob(".run-state.json.*.tmp"))

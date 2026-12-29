"""Shutdown ordering and budgets with injected stores, reports and capture only."""

from __future__ import annotations

import signal
import threading
from types import SimpleNamespace
from typing import Any

import pytest

from procuremate_agent.main import (
    _install_signal_handlers,
    _ShutdownCoordinator,
    _StopReasonHolder,
)


def test_stop_reason_defaults_unknown_and_first_recorded_reason_wins() -> None:
    reasons = _StopReasonHolder()
    assert reasons.get() == "unknown"
    with reasons._lock:  # The signal hook can interrupt a holder operation.
        reasons.record("signal")
    reasons.record("app_quit")
    assert reasons.get() == "signal"


def test_signal_records_its_reason_before_publishing_shutdown() -> None:
    stop = threading.Event()
    reasons = _StopReasonHolder()
    handlers: dict[int, Any] = {}

    def on_signal() -> None:
        assert not stop.is_set()
        reasons.record("signal")

    _install_signal_handlers(
        stop,
        on_signal=on_signal,
        register=lambda number, handler: handlers.__setitem__(number, handler),
    )
    handlers[signal.SIGTERM](signal.SIGTERM, None)
    assert stop.is_set()
    assert reasons.get() == "signal"


@pytest.mark.parametrize("reason", ["system_shutdown", "user_logoff"])
def test_urgent_stop_schedules_one_daemon_report_before_capture_with_short_budget(
    reason: Any,
) -> None:
    stop = threading.Event()
    reasons = _StopReasonHolder()
    reported, finished = threading.Event(), threading.Event()
    calls: list[tuple[object, ...]] = []
    coordinator = _ShutdownCoordinator(
        stop, buffer=SimpleNamespace(close=lambda: calls.append(("buffer",))), stop_reasons=reasons
    )

    def report(recorded: str, timeout: float) -> bool:
        calls.append(("report", recorded, timeout, threading.current_thread().daemon))
        reported.set()
        finished.set()
        return True

    def capture(timeout: float) -> bool:
        assert stop.is_set()
        assert reasons.get() == reason
        assert reported.wait(1)
        calls.append(("capture", timeout))
        return True

    coordinator.attach_final_report(report)
    coordinator.attach_capture_shutdown(capture, stopped=lambda: True)
    coordinator.request_stop(reason)
    coordinator.request_stop("restart")
    coordinator.close()
    coordinator.close()
    assert finished.wait(1)
    assert calls == [("report", reason, 2.5, True), ("capture", 2.0), ("buffer",)]


@pytest.mark.parametrize("reason", ["app_quit", "update", "restart", "signal", "unknown"])
def test_normal_close_reports_after_capture_before_bridge_and_finishes_before_buffer(
    reason: Any,
) -> None:
    calls: list[tuple[object, ...]] = []
    reasons = _StopReasonHolder()
    reasons.record(reason)
    coordinator = _ShutdownCoordinator(
        threading.Event(),
        buffer=SimpleNamespace(close=lambda: calls.append(("buffer",))),
        join_timeout_s=3,
        stop_reasons=reasons,
    )
    coordinator.attach_capture_shutdown(
        lambda timeout: calls.append(("capture", timeout)) or True, stopped=lambda: True
    )
    coordinator.attach_final_report(
        lambda value, timeout: calls.append(("report", value, timeout)) or True
    )
    coordinator.attach_bridge(SimpleNamespace(stop=lambda: calls.append(("bridge",))))
    coordinator.attach_worker(
        SimpleNamespace(
            join=lambda timeout: calls.append(("join", timeout)), is_alive=lambda: False
        )
    )
    coordinator.attach_run_state(
        SimpleNamespace(finish=lambda value: calls.append(("finish", value)))
    )
    coordinator.close()
    coordinator.close()
    assert calls == [
        ("capture", 6.0),
        ("report", reason, 5.0),
        ("bridge",),
        ("join", 3),
        ("finish", reason),
        ("buffer",),
    ]


def test_capture_watcher_uses_reason_recorded_by_signal() -> None:
    stop = threading.Event()
    reasons = _StopReasonHolder()
    drained = threading.Event()
    budgets: list[float] = []
    coordinator = _ShutdownCoordinator(
        stop, buffer=SimpleNamespace(close=lambda: None), stop_reasons=reasons
    )
    coordinator.attach_capture_shutdown(
        lambda timeout: budgets.append(timeout) or drained.set() or True, stopped=lambda: True
    )
    handlers: dict[int, Any] = {}
    _install_signal_handlers(
        stop,
        on_signal=lambda: reasons.record("signal"),
        register=lambda number, handler: handlers.__setitem__(number, handler),
    )
    handlers[signal.SIGINT](signal.SIGINT, None)
    assert drained.wait(1)
    coordinator.close()
    assert budgets == [6.0]
    assert reasons.get() == "signal"


@pytest.mark.parametrize("reason", ["system_shutdown", "app_quit"])
def test_callbacks_attached_after_early_stop_still_run_once(reason: Any) -> None:
    calls: list[tuple[object, ...]] = []
    report_done = threading.Event()
    coordinator = _ShutdownCoordinator(
        threading.Event(), buffer=SimpleNamespace(close=lambda: calls.append(("buffer",)))
    )
    coordinator.request_stop(reason)

    def report(value: str, timeout: float) -> bool:
        calls.append(("report", value, timeout))
        report_done.set()
        return True

    coordinator.attach_final_report(report)
    if reason == "system_shutdown":
        assert report_done.wait(1)
    coordinator.attach_capture_shutdown(
        lambda timeout: calls.append(("capture", timeout)) or True, stopped=lambda: True
    )
    coordinator.attach_run_state(
        SimpleNamespace(finish=lambda value: calls.append(("finish", value)))
    )
    coordinator.close()
    assert report_done.wait(1)
    assert calls.count(("report", reason, 2.5 if reason == "system_shutdown" else 5.0)) == 1
    assert ("capture", 2.0 if reason == "system_shutdown" else 6.0) in calls
    assert calls[-2:] == [("finish", reason), ("buffer",)]


@pytest.mark.parametrize("failure", ["capture", "worker"])
def test_unfinished_drain_keeps_stores_open_and_does_not_mark_run_clean(failure: str) -> None:
    calls: list[str] = []
    coordinator = _ShutdownCoordinator(
        threading.Event(), buffer=SimpleNamespace(close=lambda: calls.append("buffer"))
    )
    coordinator.attach_capture_shutdown(
        lambda _timeout: failure != "capture", stopped=lambda: failure != "capture"
    )
    coordinator.attach_worker(
        SimpleNamespace(join=lambda timeout: None, is_alive=lambda: failure == "worker")
    )
    coordinator.attach_run_state(SimpleNamespace(finish=lambda _reason: calls.append("finish")))
    coordinator.close()
    assert calls == []


def test_report_exception_is_safe_and_does_not_prevent_cleanup(
    caplog: pytest.LogCaptureFixture,
) -> None:
    calls: list[str] = []
    coordinator = _ShutdownCoordinator(
        threading.Event(), buffer=SimpleNamespace(close=lambda: calls.append("buffer"))
    )

    def report(_reason: str, _timeout: float) -> bool:
        raise RuntimeError("private-report-message")

    coordinator.attach_final_report(report)
    coordinator.attach_run_state(SimpleNamespace(finish=lambda _reason: calls.append("finish")))
    coordinator.close()
    assert calls == ["finish", "buffer"]
    assert "RuntimeError" in caplog.text
    assert "private-report-message" not in caplog.text


def test_urgent_report_thread_start_failure_cannot_prevent_shutdown(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    stop = threading.Event()
    closed: list[bool] = []
    coordinator = _ShutdownCoordinator(
        stop, buffer=SimpleNamespace(close=lambda: closed.append(True))
    )
    coordinator.attach_final_report(lambda _reason, _timeout: True)

    def fail_start() -> None:
        raise RuntimeError("private-thread-error")

    monkeypatch.setattr(
        "procuremate_agent.main.threading.Thread",
        lambda **_kwargs: SimpleNamespace(start=fail_start),
    )
    coordinator.request_stop("system_shutdown")
    assert stop.is_set()
    coordinator.close()
    assert closed == [True]
    assert "RuntimeError" in caplog.text
    assert "private-thread-error" not in caplog.text


def test_close_waits_for_urgent_report_before_finishing_or_closing_the_buffer() -> None:
    entered, release, returned = threading.Event(), threading.Event(), threading.Event()
    calls: list[str] = []
    coordinator = _ShutdownCoordinator(
        threading.Event(), buffer=SimpleNamespace(close=lambda: calls.append("buffer"))
    )

    def report(_reason: str, _timeout: float) -> bool:
        entered.set()
        assert release.wait(2)
        calls.append("report_done")
        return True

    coordinator.attach_final_report(report)
    coordinator.attach_run_state(SimpleNamespace(finish=lambda _reason: calls.append("finish")))
    coordinator.request_stop("system_shutdown")
    assert entered.wait(1)
    closer = threading.Thread(target=lambda: (coordinator.close(), returned.set()))
    try:
        closer.start()
        assert not returned.wait(0.05)
        assert calls == []
        release.set()
        assert returned.wait(1)
        assert calls == ["report_done", "finish", "buffer"]
    finally:
        release.set()
        closer.join(2)


def test_urgent_report_join_uses_only_remaining_three_second_budget(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = [10.0]
    entered, release = threading.Event(), threading.Event()
    calls: list[str] = []
    waits: list[float | None] = []
    monkeypatch.setattr("procuremate_agent.main.time.monotonic", lambda: now[0])
    coordinator = _ShutdownCoordinator(
        threading.Event(), buffer=SimpleNamespace(close=lambda: calls.append("buffer"))
    )

    def report(_reason: str, timeout: float) -> bool:
        assert timeout == 2.5
        entered.set()
        assert release.wait(2)
        return True

    def capture(timeout: float) -> bool:
        assert timeout == 2.0
        assert entered.wait(1)
        now[0] += timeout
        return True

    coordinator.attach_final_report(report)
    coordinator.attach_capture_shutdown(capture, stopped=lambda: True)
    coordinator.attach_run_state(SimpleNamespace(finish=lambda _reason: calls.append("finish")))
    coordinator.request_stop("user_logoff")
    reporter = coordinator._final_report_thread
    assert reporter is not None
    original_join = reporter.join

    def join(timeout: float | None = None) -> None:
        waits.append(timeout)
        release.set()
        original_join(timeout)

    monkeypatch.setattr(reporter, "join", join)
    try:
        coordinator.close()
        assert waits == [1.0]  # Two seconds of capture used the same three-second deadline.
        assert calls == ["finish", "buffer"]
    finally:
        release.set()
        original_join(2)


def test_expired_urgent_report_deadline_keeps_buffer_open_and_run_unclean(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = [10.0]
    entered, release, finished = threading.Event(), threading.Event(), threading.Event()
    calls: list[str] = []
    monkeypatch.setattr("procuremate_agent.main.time.monotonic", lambda: now[0])
    coordinator = _ShutdownCoordinator(
        threading.Event(), buffer=SimpleNamespace(close=lambda: calls.append("buffer"))
    )

    def report(_reason: str, _timeout: float) -> bool:
        entered.set()
        assert release.wait(2)
        finished.set()
        return True

    coordinator.attach_final_report(report)
    coordinator.attach_run_state(SimpleNamespace(finish=lambda _reason: calls.append("finish")))
    coordinator.request_stop("system_shutdown")
    assert entered.wait(1)
    now[0] = 13.0
    try:
        coordinator.close()
        assert not finished.is_set()
        assert calls == []
    finally:
        release.set()
        assert finished.wait(1)


def test_blocked_ordinary_report_cannot_hold_cleanup_past_its_six_second_budget(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    entered, release, finished = threading.Event(), threading.Event(), threading.Event()
    calls: list[str] = []
    # Start at 10; by the join the entire 1 s lock + 5 s transport allowance
    # is spent. No wall-clock six-second wait is needed to exercise the deadline.
    times = iter((10.0, 16.0))
    monkeypatch.setattr("procuremate_agent.main.time.monotonic", lambda: next(times, 16.0))
    coordinator = _ShutdownCoordinator(
        threading.Event(), buffer=SimpleNamespace(close=lambda: calls.append("buffer"))
    )

    def report(reason: str, timeout: float) -> bool:
        assert reason == "app_quit"
        assert timeout == 5.0
        assert threading.current_thread().daemon
        entered.set()
        assert release.wait(2)
        finished.set()
        return True

    coordinator.attach_final_report(report)
    coordinator.attach_bridge(SimpleNamespace(stop=lambda: calls.append("bridge")))
    coordinator.attach_run_state(SimpleNamespace(finish=lambda _reason: calls.append("finish")))
    coordinator.request_stop("app_quit")
    try:
        coordinator.close()
        assert entered.wait(1)
        assert not finished.is_set()
        assert calls == ["bridge"]
    finally:
        release.set()
        assert finished.wait(1)

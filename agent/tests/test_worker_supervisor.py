"""The supervisor that keeps monitoring alive.

Before it existed, the worker thread could end quietly — by crashing, or by simply
returning when ``run_forever`` stopped for a reason that was neither shutdown nor an
auth rotation. The status window kept showing "Running", inventory silently stopped
updating, and nothing told anyone.
"""

from __future__ import annotations

import threading

from procuremate_agent.main import (
    _WORKER_RESTART_BASE_S,
    _WORKER_RESTART_MAX_S,
    ShutdownRequested,
    _supervise_agent_worker,
)


class Clock:
    """Monotonic stand-in: every read advances by a fixed step."""

    def __init__(self, step: float = 0.0) -> None:
        self.now = 0.0
        self.step = step

    def __call__(self) -> float:
        value = self.now
        self.now += self.step
        return value


class FastEvent(threading.Event):
    """An Event whose wait never actually sleeps.

    The supervisor backs off by waiting on the stop event, which is exactly the
    behaviour that makes quitting instant in production — and exactly what would make
    this suite sit through a minute of real backoff.
    """

    def wait(self, timeout: float | None = None) -> bool:  # type: ignore[override]
        return self.is_set()


class FaultRecorder:
    """Runtime stand-in that records what the window would be told."""

    def __init__(self) -> None:
        self.faults: list[str | None] = []

    def set_monitoring_fault(self, message: str | None) -> None:
        self.faults.append(message)

    @property
    def current(self) -> str | None:
        return self.faults[-1] if self.faults else None


def supervise(run, *, stop_event=None, max_restarts=3, monotonic=None, runtime=None):
    stop_event = stop_event if stop_event is not None else FastEvent()
    _supervise_agent_worker(
        object(),  # agent — the supervisor only forwards it
        runtime if runtime is not None else FaultRecorder(),
        cycle_interval_s=60.0,
        stop_event=stop_event,
        authentication_required_event=threading.Event(),
        run=run,
        monotonic=monotonic or Clock(),
        max_restarts=max_restarts,
    )
    return stop_event


def test_restarts_a_worker_that_returns_without_being_asked_to_stop() -> None:
    calls = 0

    def run(*_a, **_k) -> None:
        nonlocal calls
        calls += 1

    supervise(run, max_restarts=2)
    # The original run plus two restarts.
    assert calls == 3


def test_restarts_a_worker_that_crashes() -> None:
    calls = 0

    def run(*_a, **_k) -> None:
        nonlocal calls
        calls += 1
        raise RuntimeError("camera pipeline blew up")

    supervise(run, max_restarts=2)
    assert calls == 3


def test_stops_immediately_on_shutdown_request() -> None:
    calls = 0

    def run(*_a, **_k) -> None:
        nonlocal calls
        calls += 1
        raise ShutdownRequested

    supervise(run, max_restarts=5)
    assert calls == 1


def test_does_not_restart_after_a_clean_stop() -> None:
    stop_event = FastEvent()
    calls = 0

    def run(*_a, **_k) -> None:
        nonlocal calls
        calls += 1
        stop_event.set()  # the shutdown path: run_forever returns because we asked

    supervise(run, stop_event=stop_event, max_restarts=5)
    assert calls == 1


def test_waiting_on_the_stop_event_makes_quitting_instant() -> None:
    """The backoff must not hold a quitting helper open for a full minute."""
    stop_event = FastEvent()
    calls = 0

    def run(*_a, **_k) -> None:
        nonlocal calls
        calls += 1
        if calls == 2:
            # Simulate the user quitting while the supervisor is between restarts.
            stop_event.set()

    supervise(run, stop_event=stop_event, max_restarts=10)
    assert calls == 2


def test_backoff_grows_but_stays_capped() -> None:
    delays: list[float] = []

    class RecordingEvent(threading.Event):
        def wait(self, timeout: float | None = None) -> bool:  # type: ignore[override]
            if timeout is not None:
                delays.append(timeout)
            return False

    def run(*_a, **_k) -> None:
        return None

    _supervise_agent_worker(
        object(),
        FaultRecorder(),
        cycle_interval_s=60.0,
        stop_event=RecordingEvent(),
        authentication_required_event=threading.Event(),
        run=run,
        monotonic=Clock(),
        max_restarts=10,
    )

    assert delays[0] == _WORKER_RESTART_BASE_S
    assert delays[1] > delays[0]
    assert all(d <= _WORKER_RESTART_MAX_S for d in delays)
    assert delays[-1] == _WORKER_RESTART_MAX_S


def test_a_long_healthy_run_resets_the_backoff() -> None:
    """A fault after hours of health should cost seconds, not a full minute."""
    delays: list[float] = []

    class RecordingEvent(threading.Event):
        def wait(self, timeout: float | None = None) -> bool:  # type: ignore[override]
            if timeout is not None:
                delays.append(timeout)
            return False

    def run(*_a, **_k) -> None:
        return None

    # Every run appears to last an hour, so each one counts as healthy.
    _supervise_agent_worker(
        object(),
        FaultRecorder(),
        cycle_interval_s=60.0,
        stop_event=RecordingEvent(),
        authentication_required_event=threading.Event(),
        run=run,
        monotonic=Clock(step=3600.0),
        max_restarts=4,
    )

    assert delays == [_WORKER_RESTART_BASE_S] * len(delays)


def test_a_crash_loop_is_reported_to_the_window() -> None:
    """The heartbeat thread keeps saying "online" through a restart loop.

    So if the supervisor stays quiet, a helper that is monitoring nothing looks healthy
    on the window, on /camera, and to the 15-minute offline sweep. The user's only
    symptom is inventory quietly going stale.
    """
    runtime = FaultRecorder()

    def run(*_a, **_k) -> None:
        raise RuntimeError("camera transport exploded")

    supervise(run, max_restarts=2, runtime=runtime)

    # The first crash must raise the notice — not only the eventual give-up.
    assert runtime.faults[0] is not None
    assert "Monitoring stopped" in runtime.faults[0]


def test_giving_up_says_so_rather_than_going_quiet() -> None:
    """Exhausting the restart budget is the worst case, so it must be the loudest."""
    runtime = FaultRecorder()

    def run(*_a, **_k) -> None:
        raise RuntimeError("boom")

    supervise(run, max_restarts=1, runtime=runtime)

    assert runtime.current is not None
    assert "could not be restarted" in runtime.current


def test_a_stop_after_a_long_healthy_run_clears_the_notice() -> None:
    """A worker that ran for hours and hiccuped once is not a crash loop.

    Leaving the notice up for that would train people to ignore it.
    """
    runtime = FaultRecorder()

    def run(*_a, **_k) -> None:
        return None

    supervise(run, max_restarts=2, monotonic=Clock(step=3600.0), runtime=runtime)

    # Each run "lasted an hour", so every restart along the way clears rather than
    # accuses. (The run ends on the restart limit, which legitimately does accuse.)
    assert runtime.faults[0] is None


def test_a_crashed_worker_never_logs_the_exception_text() -> None:
    """Top of the monitoring stack: the message can carry a camera password, and the
    redaction filter only matches key=value shapes — so log the TYPE, not the text."""
    import logging

    records: list[logging.LogRecord] = []

    class Capture(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    handler = Capture()
    log = logging.getLogger("agent.main")
    log.addHandler(handler)
    try:

        def run(*_a, **_k) -> None:
            raise RuntimeError("login failed for user admin password hunter2")

        supervise(run, max_restarts=1)
    finally:
        log.removeHandler(handler)

    assert records, "expected the crash to be logged"
    for record in records:
        assert "hunter2" not in record.getMessage()
        assert record.exc_info is None

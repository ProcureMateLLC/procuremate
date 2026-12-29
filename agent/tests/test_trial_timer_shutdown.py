"""Trial expiry cancellation must not interrupt the bounded shutdown path."""

import inspect
import sys
import threading
from types import FrameType

import pytest

from procuremate_agent.main import Agent
from tests.test_main import FakeCycleTransport, FakeStore, make_agent


def test_concurrent_timer_cancellation_still_quiesces_capture(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    agent = make_agent(store=FakeStore(), transport=FakeCycleTransport())
    timer = threading.Timer(60, lambda: None)
    agent._trial_expiry_timer = timer
    cancellation_started = threading.Event()
    cancellation_finished = threading.Event()
    errors: list[Exception] = []
    quiesced: list[tuple[float, bool]] = []

    def quiesce(*, timeout_s: float, permanent: bool) -> bool:
        quiesced.append((timeout_s, permanent))
        return True

    monkeypatch.setattr(agent, "_quiesce_event_monitors", quiesce)

    def cancel_from_cycle() -> None:
        try:
            assert cancellation_started.wait(2)
            with agent._cycle_activity_lock:
                agent._cancel_trial_expiry_timer()
        except Exception as error:
            errors.append(error)
        finally:
            cancellation_finished.set()

    # Pause immediately before the cancellation call, after any shared-reference
    # check. This forces the otherwise rare interleaving without a timing sleep.
    cancel = Agent._cancel_trial_expiry_timer
    source, first_line = inspect.getsourcelines(cancel)
    cancel_line = first_line + next(
        offset for offset, line in enumerate(source) if line.strip().endswith(".cancel()")
    )

    def interleave(frame: FrameType, event: str, _arg: object):
        if frame.f_code is cancel.__code__ and event == "line" and frame.f_lineno == cancel_line:
            cancellation_started.set()
            assert cancellation_finished.wait(2)
        return interleave

    worker = threading.Thread(target=cancel_from_cycle)
    worker.start()
    previous_trace = sys.gettrace()
    try:
        sys.settrace(interleave)
        assert agent.begin_shutdown(timeout_s=0.05)
    finally:
        sys.settrace(previous_trace)
        cancellation_started.set()
        worker.join(2)
        timer.cancel()
        agent._event_monitor_manager.close(timeout_s=2)
        agent._recognition_manager.stop(timeout_s=2, permanent=True)

    assert not worker.is_alive()
    assert not errors
    assert cancellation_finished.is_set()
    assert timer.finished.is_set()
    assert agent._trial_expiry_timer is None
    assert quiesced == [(0.05, True)]

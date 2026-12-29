"""Tests for the status window's "Scan for cameras now" seam.

The desktop action must actually shorten the wait — the helper otherwise sits
idle for a full ``cycle_interval_s`` (60s by default) before it looks again,
which is the single most common reason a user thinks the helper is broken.

Kept in its own module (rather than inside ``test_main``) because it only covers
the one callback the UI threads through; the Agent scaffolding is reused from
``test_main`` so there is exactly one definition of the fakes.
"""

from __future__ import annotations

import threading
import time

from procuremate_agent.bridge.state import RuntimeState
from procuremate_agent.main import Identity
from tests.test_main import FIXED_TOKEN, FakeCycleTransport, FakeStore, make_agent


def _paired_runtime() -> RuntimeState:
    runtime = RuntimeState(version="0.1.0")
    runtime.mark_paired("ag-1")
    return runtime


def test_scan_request_wakes_the_cycle_loop_when_paired() -> None:
    agent = make_agent(store=FakeStore(), transport=FakeCycleTransport(), runtime=_paired_runtime())

    assert agent.request_scan_now() is True
    # Same event run_forever waits on between cycles.
    assert agent._event_ready.is_set()
    assert agent._runtime.snapshot()["scan_requested"] is True
    assert agent.consume_sweep_request() is True
    assert agent.consume_sweep_request() is False


def test_scan_request_is_refused_before_pairing() -> None:
    runtime = RuntimeState(version="0.1.0")
    agent = make_agent(store=FakeStore(), transport=FakeCycleTransport(), runtime=runtime)

    assert agent.request_scan_now() is False
    assert not agent._event_ready.is_set()


def test_scan_request_is_refused_once_shutdown_is_requested() -> None:
    agent = make_agent(store=FakeStore(), transport=FakeCycleTransport(), runtime=_paired_runtime())
    stop = threading.Event()
    stop.set()
    agent._stop_event = stop

    assert agent.request_scan_now() is False
    assert not agent._event_ready.is_set()


def test_repeated_clicks_are_idempotent() -> None:
    agent = make_agent(store=FakeStore(), transport=FakeCycleTransport(), runtime=_paired_runtime())

    assert agent.request_scan_now() is True
    assert agent.request_scan_now() is True
    assert agent._event_ready.is_set()


def test_a_pending_scan_request_cuts_the_inter_cycle_wait_short() -> None:
    """The behavioural claim: with the request pending, a 60s interval does not
    delay the next discovery cycle."""
    transport = FakeCycleTransport()
    agent = make_agent(store=FakeStore(), transport=transport, runtime=_paired_runtime())
    agent.request_scan_now()

    started = time.monotonic()
    agent.run_forever(
        Identity(agent_id="ag-1", token=FIXED_TOKEN),
        cycle_interval_s=60.0,
        max_cycles=2,
    )
    elapsed = time.monotonic() - started

    assert elapsed < 5.0, f"scan request did not shorten the wait (took {elapsed:.1f}s)"
    assert agent._runtime.snapshot()["scan_requested"] is False

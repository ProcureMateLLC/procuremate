"""Subnet scan timing without network IO."""

from __future__ import annotations

import pytest

from procuremate_agent.discovery.sweep_policy import SubnetSweepGate, should_sweep_subnet


@pytest.mark.parametrize(
    "changes,expected",
    [
        ({"last_sweep_at": None}, True),
        ({"sweep_requested": True}, True),
        ({"setup_active": True}, True),
        ({"capture_failing": True, "now": 119.9}, False),
        ({"capture_failing": True, "now": 120.0}, True),
        ({"now": 599.9}, False),
        ({"now": 600.0}, True),
        ({"now": -1.0}, False),
    ],
)
def test_sweep_policy_boundaries(changes, expected):
    values = dict(
        now=1.0,
        last_sweep_at=0.0,
        sweep_requested=False,
        setup_active=False,
        capture_failing=False,
        interval_s=600.0,
    )
    assert should_sweep_subnet(**{**values, **changes}) is expected


def test_skipped_cycles_do_not_scan_and_failure_keeps_consumed_request():
    now, requested, calls = [0.0], [False], []
    fail = [False]

    def consume():
        value, requested[0] = requested[0], False
        return value

    def scan():
        calls.append(now[0])
        if fail[0]:
            raise OSError("unavailable")
        return ["camera"]

    gate = SubnetSweepGate(
        scan=scan,
        interval_s=600,
        sweep_requested=consume,
        setup_active=lambda: False,
        capture_failing=lambda: False,
        monotonic=lambda: now[0],
    )
    assert gate() == ["camera"]
    now[0] = 1
    assert gate() is None and calls == [0.0]
    requested[0], fail[0] = True, True
    with pytest.raises(OSError):
        gate()
    assert requested[0] is False
    now[0], fail[0] = 2, False
    assert gate() == ["camera"]
    now[0] = 601.9
    assert gate() is None
    now[0] = 602
    assert gate() == ["camera"]
    assert calls == [0, 1, 2, 602]

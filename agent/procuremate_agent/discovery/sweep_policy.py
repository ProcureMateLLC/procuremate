"""Subnet scan scheduling; all IO and time sources are injected."""

from __future__ import annotations

import time
from collections.abc import Callable
from typing import Any

FAILURE_SWEEP_INTERVAL_S = 120.0


def should_sweep_subnet(
    *,
    now: float,
    last_sweep_at: float | None,
    sweep_requested: bool,
    setup_active: bool,
    capture_failing: bool,
    interval_s: float,
    failure_interval_s: float = FAILURE_SWEEP_INTERVAL_S,
) -> bool:
    return (
        last_sweep_at is None
        or sweep_requested
        or setup_active
        or (capture_failing and now - last_sweep_at >= failure_interval_s)
        or now - last_sweep_at >= interval_s
    )


class SubnetSweepGate:
    def __init__(
        self,
        *,
        scan: Callable[[], Any],
        interval_s: float,
        sweep_requested: Callable[[], bool],
        setup_active: Callable[[], bool],
        capture_failing: Callable[[], bool],
        monotonic: Callable[[], float] = time.monotonic,
    ) -> None:
        self._scan = scan
        self._interval_s = interval_s
        self._sweep_requested = sweep_requested
        self._setup_active = setup_active
        self._capture_failing = capture_failing
        self._monotonic = monotonic
        self._last_sweep_at: float | None = None
        self._forced = False

    def __call__(self) -> Any | None:
        self._forced = self._forced or self._sweep_requested()
        if not should_sweep_subnet(
            now=self._monotonic(),
            last_sweep_at=self._last_sweep_at,
            sweep_requested=self._forced,
            setup_active=self._setup_active(),
            capture_failing=self._capture_failing(),
            interval_s=self._interval_s,
        ):
            return None
        result = self._scan()
        self._last_sweep_at = self._monotonic()
        self._forced = False
        return result

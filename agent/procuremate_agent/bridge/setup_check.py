"""Bounded, local observations for setup's optional shelf-action check."""

from __future__ import annotations

import logging
import re
import threading
import time
from collections import OrderedDict
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Literal

_LOG = logging.getLogger(__name__)
_CODE = re.compile(r"[A-Za-z0-9_.-]{1,64}\Z")


@dataclass(frozen=True)
class ReadRefusal:
    t: float
    status: int | None
    code: str | None


class ReadRefusals:
    def __init__(self, monotonic: Callable[[], float] = time.monotonic) -> None:
        self._clock = monotonic
        self._lock = threading.Lock()
        self._values: OrderedDict[str, ReadRefusal] = OrderedDict()

    def record(self, camera_id: str, *, status: int | None, code: str | None) -> None:
        with self._lock:
            self._values[camera_id] = ReadRefusal(
                self._clock(), status, code if code is not None and _CODE.fullmatch(code) else None
            )
            self._values.move_to_end(camera_id)
            if len(self._values) > 200:
                self._values.popitem(last=False)

    def latest(self, camera_id: str) -> ReadRefusal | None:
        with self._lock:
            return self._values.get(camera_id)


CheckVerdict = Literal[
    "starting",
    "no_stream",
    "not_enabled",
    "not_ready",
    "waiting",
    "reading",
    "seen",
    "read_empty",
    "read_failed",
    "held_to_lens",
    "not_deep_enough",
    "hands_outside",
    "hands_unclear",
    "no_hands",
    "expired",
]


@dataclass(frozen=True)
class CheckStatus:
    verdict: CheckVerdict
    reason: str | None = None


def check_status(
    *,
    delta: Mapping[str, int],
    first_rise: Mapping[str, float],
    elapsed_s: float,
    started_t: float,
    watch_state: str | None,
    recognition_ready: bool,
    refusal: ReadRefusal | None,
) -> CheckStatus:
    if delta.get("reads_with_movement", 0):
        return CheckStatus("seen")
    if delta.get("question_read_failed", 0):
        for split in ("http_4xx", "http_5xx", "network", "contract", "cut", "other"):
            if delta.get("question_read_failed_" + split, 0):
                reason = split
                if split.startswith("http_") and refusal is not None and refusal.t >= started_t:
                    reason = refusal.code or split
                return CheckStatus("read_failed", reason)
        return CheckStatus("read_failed", "other")
    if delta.get("question_queue_full", 0):
        return CheckStatus("read_failed", "busy")
    if delta.get("reads", 0):
        return CheckStatus("read_empty")
    if delta.get("reaches_sent", 0):
        if delta.get("loss_discarded_on_reset", 0):
            return CheckStatus("read_failed", "reset")
        if elapsed_s - first_rise.get("reaches_sent", elapsed_s) > 180:
            return CheckStatus("read_failed", "timeout")
        return CheckStatus("reading")
    if elapsed_s >= 600:
        return CheckStatus("expired")
    if watch_state != "watching":
        if elapsed_s >= 90:
            if watch_state == "no_stream":
                return CheckStatus("no_stream")
            if watch_state in ("not_enabled", "no_area"):
                return CheckStatus("not_enabled")
        return CheckStatus("starting")
    if not recognition_ready:
        return CheckStatus("not_ready")
    advice_keys: tuple[tuple[str, CheckVerdict], ...] = (
        ("loss_held_to_lens", "held_to_lens"),
        ("windows_short_candidate", "not_deep_enough"),
        ("windows_shallow_candidate", "not_deep_enough"),
    )
    for key, advice in advice_keys:
        if delta.get(key, 0) and elapsed_s - first_rise.get(key, elapsed_s) >= 10:
            return CheckStatus(advice)
    if delta.get("trigger_windows", 0) >= 2:
        if not delta.get("windows_inside_palm", 0):
            if delta.get("windows_inside_low_palm", 0):
                return CheckStatus("hands_unclear")
            if delta.get("windows_observed_palm", 0):
                return CheckStatus("hands_outside")
        if delta.get("trigger_windows", 0) >= 3 and not delta.get("windows_observed_palm", 0):
            return CheckStatus("no_hands")
    return CheckStatus("waiting")


@dataclass
class _Check:
    started_t: float
    baseline: dict[str, int]
    first_rise: dict[str, float] = field(default_factory=dict)
    logged: bool = False


class SetupCheckStore:
    def __init__(self, monotonic: Callable[[], float] = time.monotonic) -> None:
        self._clock = monotonic
        self._lock = threading.Lock()
        self._checks: OrderedDict[str, _Check] = OrderedDict()

    def _prune(self, now: float) -> None:
        for camera_id in list(self._checks):
            if now - self._checks[camera_id].started_t >= 1800:
                del self._checks[camera_id]

    def _start(self, camera_id: str, totals: Mapping[str, int], now: float) -> _Check:
        check = _Check(
            now, {key: value for key, value in totals.items() if not key.endswith("_max")}
        )
        self._checks[camera_id] = check
        self._checks.move_to_end(camera_id)
        if len(self._checks) > 16:
            self._checks.popitem(last=False)
        return check

    def start(self, camera_id: str, totals: Mapping[str, int]) -> None:
        with self._lock:
            now = self._clock()
            self._prune(now)
            self._start(camera_id, totals, now)

    def elapsed_s(self, camera_id: str) -> int:
        with self._lock:
            check = self._checks.get(camera_id)
            return max(0, int(self._clock() - check.started_t)) if check else 0

    def status(
        self,
        camera_id: str,
        totals: Mapping[str, int],
        *,
        watch_state: str | None,
        recognition_ready: bool,
        refusal: ReadRefusal | None,
    ) -> CheckStatus | None:
        with self._lock:
            now = self._clock()
            self._prune(now)
            check = self._checks.get(camera_id)
            if check is None:
                return None
            if any(totals.get(key, 0) < value for key, value in check.baseline.items()):
                check = self._start(camera_id, totals, now)
            elapsed = max(0.0, now - check.started_t)
            delta = {
                key: max(0, value - check.baseline.get(key, 0))
                for key, value in totals.items()
                if not key.endswith("_max")
            }
            for key, value in delta.items():
                if value:
                    check.first_rise.setdefault(key, elapsed)
            result = check_status(
                delta=delta,
                first_rise=check.first_rise,
                elapsed_s=elapsed,
                started_t=check.started_t,
                watch_state=watch_state,
                recognition_ready=recognition_ready,
                refusal=refusal,
            )
            if not check.logged and result.verdict in (
                "seen",
                "read_empty",
                "read_failed",
                "expired",
            ):
                _LOG.info(
                    "camera setup check: camera_id=%s verdict=%s reason=%s elapsed_s=%d",
                    camera_id,
                    result.verdict,
                    result.reason,
                    int(elapsed),
                )
                check.logged = True
            return result

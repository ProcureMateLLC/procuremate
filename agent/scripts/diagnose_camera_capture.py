r"""Diagnose capture locally without saving images or sending anything to the cloud.

Human steps (run on the facility machine; keep receipts private):
1. Install Python 3.12 and create a short-path virtual environment:
   Windows: py -3.12 -m venv C:\pmv
   macOS: python3.12 -m venv ~/pmv
   From agent/, use that environment's Python to install the platform lock:
   <venv-python> -m pip install --require-hashes -r requirements-windows.lock
   (macOS: requirements-macos.lock; Intel Mac: requirements-macos-x64.lock), then:
   <venv-python> -m pip install --no-deps -e .
   On macOS, allow Python to read the procuremate-agent Keychain item when asked.
2. Run 1: quit ProcureMate Desktop, close the Tapo app, keep the scene still.
   <venv-python> -m scripts.diagnose_camera_capture probe --camera-id <uuid>
       --minutes 30 --output <new-directory>
   A running local Helper is recorded as a possible competing-stream confound.
3. Run 2: run Desktop alone (no probe), with Tapo closed and a still scene for
   30 minutes. Leave the computer exactly as it is normally left: do not keep it
   awake or sit at it. Note the local start time, then right after run:
   <venv-python> -m scripts.diagnose_camera_capture log --camera-id <uuid>
       --since <local-ISO8601-start-time> --host-power --output <new-summary.json>
   It prints activity or no_capture_activity with counts. A camera that wrote
   nothing is listed as silent: no running watcher writes no failure either.
   --host-power reads pmset on macOS and records null elsewhere. For a quick first
   look, zip ~/.procuremate-agent/logs privately; the owner or Claude can run
   log --log-dir <copy>. Trigger-window gaps are only a decoding-gap proxy, not a
   frame-rate measurement.
4. Open Tapo and move in the scene; note the time, wait five minutes, then run
   log again to a new output file and copy the Helper logs privately. Do this
   promptly: noisy logs can rotate out in roughly an hour. covers_since tells
   you whether retained logs reach the requested start. Never publish raw logs.

The probe uses the production native capture factory and sampling interval. It
drains every frame but converts only sampled frames; no inference or cloud call
runs. A slow grab is measured rather than terminating the diagnostic. Only a
receipt is saved: timings, counts, a camera UUID, versions, and exception classes;
never an IP or MAC address, a stream URI or a raw log or pmset line.
The first connection's duration is recorded separately from frame-arrival gaps.
An error before a capture is returned stops the probe and prints its class only.
"""

from __future__ import annotations

import argparse
import json
import math
import re
import subprocess
import sys
import time
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import datetime
from pathlib import Path
from typing import NoReturn, Protocol, TypedDict, cast
from urllib.parse import quote
from urllib.request import ProxyHandler, build_opener
from uuid import UUID

import numpy as np
from numpy.typing import NDArray

from procuremate_agent.inference.frame_health import is_usable_frame
from procuremate_agent.run_state import STOP_REASONS

HUMAN_STEPS = __doc__ or ""
_STAMP = re.compile(r"^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d,\d{3})\s")
_ID = r"([0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12})(?=\s|:|$)"
_EVENTS = (
    ("stream_ends", re.compile(r"stream ended for camera " + _ID + r" after (\d+) frames")),
    ("cannot_capture", re.compile(r"event monitor cannot capture from camera " + _ID + r": (.*)")),
    (
        "monitor_failures",
        re.compile(
            r"event monitor failed for camera " + _ID + r": ([A-Za-z_][A-Za-z_0-9]*)(?:\b|$)"
        ),
    ),
    ("login_rejections", re.compile(r"camera " + _ID + r" rejected its saved login")),
    ("trigger_windows", re.compile(r"camera trigger window: camera_id=" + _ID)),
    # PM-619: a wedged read the reaper released, a stop that has not finished, and a
    # forced release that failed. None of them overlaps the patterns above.
    (
        "stalled_reaps",
        re.compile(r"event monitor for camera " + _ID + r" made no progress for (\d+)s"),
    ),
    (
        "stop_deferred",
        re.compile(r"event monitor for camera " + _ID + r" did not stop yet; replacement deferred"),
    ),
    ("release_failures", re.compile(r"force-release of camera " + _ID + r" capture failed")),
)
#: Helper-wide lines (no camera), counted per hour. Only fixed values are kept: the
#: stop reason from the Helper's own vocabulary and the readiness flag, never the fault.
_RUNTIME = (
    ("stops", re.compile(r"camera runtime stopping: reason=(\S*)")),
    ("shutdown_requests", re.compile(r"desktop app requested camera runtime shutdown")),
    ("worker_crashes", re.compile(r"monitoring worker crashed; restarting")),
    ("worker_exits", re.compile(r"monitoring worker exited unexpectedly; restarting")),
    ("worker_restart_limit", re.compile(r"monitoring worker restart limit reached")),
    ("readiness", re.compile(r"camera recognition readiness changed: ready=(True|False)\b")),
    ("suspended", re.compile(r"camera runtime suspended by desktop")),
    ("resumed", re.compile(r"camera runtime resumed by desktop")),
)
_GAPS_KEPT = 5


class HourCounts(TypedDict):
    stream_ends: int
    ended_frames: int
    no_frames: int
    blank: int
    other: int
    monitor_failures: int
    failure_types: dict[str, int]
    login_rejections: int
    trigger_windows: int
    stalled_reaps: int
    stop_deferred: int
    release_failures: int


class RuntimeCounts(TypedDict):
    stops: dict[str, int]
    shutdown_requests: int
    worker_crashes: int
    worker_exits: int
    worker_restart_limit: int
    readiness: dict[str, int]
    suspended: int
    resumed: int


def _empty_runtime() -> RuntimeCounts:
    return RuntimeCounts(
        stops={},
        shutdown_requests=0,
        worker_crashes=0,
        worker_exits=0,
        worker_restart_limit=0,
        readiness={"ready": 0, "not_ready": 0},
        suspended=0,
        resumed=0,
    )


def _count_runtime(counts: RuntimeCounts, kind: str, value: str | None) -> None:
    if kind == "stops":
        reason = value if value in STOP_REASONS else "other"
        counts["stops"][reason] = counts["stops"].get(reason, 0) + 1
    elif kind == "readiness":
        counts["readiness"]["ready" if value == "True" else "not_ready"] += 1
    elif kind == "shutdown_requests":
        counts["shutdown_requests"] += 1
    elif kind == "worker_crashes":
        counts["worker_crashes"] += 1
    elif kind == "worker_exits":
        counts["worker_exits"] += 1
    elif kind == "worker_restart_limit":
        counts["worker_restart_limit"] += 1
    elif kind == "suspended":
        counts["suspended"] += 1
    else:
        counts["resumed"] += 1


def _longest_gaps(stamps: Sequence[datetime]) -> list[tuple[float, datetime]]:
    """Gaps between consecutive sorted stamps, longest first, then earliest start."""
    ordered = sorted(stamps)
    gaps = [
        ((after - before).total_seconds(), before)
        for before, after in zip(ordered, ordered[1:], strict=False)
    ]
    return sorted(gaps, key=lambda row: (-row[0], row[1]))


def _empty_hour() -> HourCounts:
    return HourCounts(
        stream_ends=0,
        ended_frames=0,
        no_frames=0,
        blank=0,
        other=0,
        monitor_failures=0,
        failure_types={},
        login_rejections=0,
        trigger_windows=0,
        stalled_reaps=0,
        stop_deferred=0,
        release_failures=0,
    )


def summarize_capture_log(
    lines: Iterable[str], *, camera_id: str | None = None, since: datetime | None = None
) -> dict[str, object]:
    """Count known events without returning any log message or network address.

    A camera with no running worker writes nothing at all (PM-619), so a requested
    camera without events is reported ``silent`` rather than left out, and the
    longest gaps between any two log lines show a stopped Helper or a sleeping host.
    """
    if camera_id is not None:
        camera_id = str(UUID(camera_id))
    if since is not None and since.tzinfo is not None:
        since = since.astimezone().replace(tzinfo=None)
    retained: list[datetime] = []
    in_window: list[datetime] = []
    events: list[tuple[datetime, str, str, str | None]] = []
    runtime_events: list[tuple[datetime, str, str | None]] = []
    for line in lines:
        stamp = _STAMP.match(line)
        if stamp is None:
            continue
        try:
            at = datetime.strptime(stamp[1], "%Y-%m-%d %H:%M:%S,%f")
        except ValueError:
            continue
        retained.append(at)
        if since is not None and at < since:
            continue
        in_window.append(at)
        for kind, pattern in _EVENTS:
            match = pattern.search(line)
            if match is None:
                continue
            identity = str(UUID(match[1]))
            if camera_id is None or identity == camera_id:
                detail = match[2] if match.lastindex == 2 else None
                events.append((at, identity, kind, detail))
            break
        else:
            for kind, pattern in _RUNTIME:
                match = pattern.search(line)
                if match is not None:
                    runtime_events.append((at, kind, match[1] if match.lastindex else None))
                    break
    hours: dict[str, dict[str, HourCounts]] = {}
    windows: dict[str, list[datetime]] = {}
    for at, identity, kind, detail in sorted(events):
        hour = at.replace(minute=0, second=0, microsecond=0).isoformat()
        counts = hours.setdefault(identity, {}).setdefault(hour, _empty_hour())
        if kind == "stream_ends":
            counts["stream_ends"] += 1
            counts["ended_frames"] += int(detail or "0")
        elif kind == "cannot_capture":
            if "without delivering a frame" in (detail or ""):
                counts["no_frames"] += 1
            elif "decoded blank" in (detail or ""):
                counts["blank"] += 1
            else:
                counts["other"] += 1
        elif kind == "monitor_failures":
            counts["monitor_failures"] += 1
            name = detail or "Exception"
            counts["failure_types"][name] = counts["failure_types"].get(name, 0) + 1
        elif kind == "login_rejections":
            counts["login_rejections"] += 1
        elif kind == "stalled_reaps":
            counts["stalled_reaps"] += 1
        elif kind == "stop_deferred":
            counts["stop_deferred"] += 1
        elif kind == "release_failures":
            counts["release_failures"] += 1
        else:
            counts["trigger_windows"] += 1
            windows.setdefault(identity, []).append(at)
    cameras: dict[str, object] = {}
    for identity, by_hour in hours.items():
        gaps = _longest_gaps(windows.get(identity, []))
        cameras[identity] = {
            "silent": False,
            "hours": by_hour,
            "longest_window_gap_s": gaps[0][0] if gaps else None,
            "longest_window_gaps": [
                {"start": start.isoformat(), "seconds": gap} for gap, start in gaps[:_GAPS_KEPT]
            ],
        }
    if camera_id is not None and camera_id not in cameras:
        cameras[camera_id] = {
            "silent": True,
            "hours": {},
            "longest_window_gap_s": None,
            "longest_window_gaps": [],
        }
    runtime_hours: dict[str, RuntimeCounts] = {}
    totals = _empty_runtime()
    for at, kind, value in sorted(runtime_events):
        hour = at.replace(minute=0, second=0, microsecond=0).isoformat()
        _count_runtime(runtime_hours.setdefault(hour, _empty_runtime()), kind, value)
        _count_runtime(totals, kind, value)
    return {
        "first_timestamp": min(retained).isoformat() if retained else None,
        "last_timestamp": max(retained).isoformat() if retained else None,
        "covers_since": bool(retained and (since is None or min(retained) <= since)),
        "window_gaps_are_decoding_proxy": True,
        "camera_silent": not events,
        "capture_events": len(events),
        "trigger_windows": sum(kind == "trigger_windows" for _, _, kind, _ in events),
        "runtime_events": len(runtime_events),
        "log_silence_gaps": [
            {"start": start.isoformat(), "seconds": gap}
            for gap, start in _longest_gaps(in_window)[:_GAPS_KEPT]
        ],
        "cameras": cameras,
        "runtime": {"hours": runtime_hours, "totals": totals},
    }


#: Sleep, Wake and DarkWake rows of `pmset -g log`. The event column is padded and
#: followed by a tab, so "Wake Requests" (a scheduled wake, not a wake) never matches.
_PMSET_EVENT = re.compile(
    r"^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d [+-]\d{4}) (Sleep|Wake|DarkWake)(?=\s*\t|\s{2,}|\s*$)"
)
_SLEEP_REASON = re.compile(r"due to '([^']*)'")
#: pmset appends the requesting process to a software sleep: 'Software Sleep pid=123'.
_SLEEP_PID = re.compile(r" pid=\d+$")
_SLEEP_REASONS = ("Idle Sleep", "Clamshell Sleep", "Software Sleep", "Maintenance Sleep")
_PMSET_SETTINGS = ("sleep", "displaysleep", "disksleep", "powernap", "standby", "tcpkeepalive")
_PMSET_SETTING = re.compile(r"^\s*(" + "|".join(_PMSET_SETTINGS) + r")\s+(-?\d+)\b")


class UnsupportedPlatform(Exception):
    """Host power is read from pmset, which only macOS has."""


def summarize_pmset_log(lines: Iterable[str], *, since: datetime | None) -> dict[str, object]:
    """Counts and asleep spans from `pmset -g log`, never a raw line.

    Each Sleep is paired with the next Wake or DarkWake (a dark wake ends the span: the
    Mac ran, if only briefly). A Sleep while already asleep keeps the first start. A
    naive ``since`` is local time.
    """
    cutoff = since.astimezone() if since is not None else None
    events = {"Sleep": 0, "Wake": 0, "DarkWake": 0}
    reasons: dict[str, int] = {}
    spans: list[tuple[float, datetime]] = []
    asleep_since: datetime | None = None
    for line in lines:
        match = _PMSET_EVENT.match(line)
        if match is None:
            continue
        try:
            at = datetime.strptime(match[1], "%Y-%m-%d %H:%M:%S %z")
        except ValueError:
            continue
        if cutoff is not None and at < cutoff:
            continue
        kind = match[2]
        events[kind] += 1
        if kind == "Sleep":
            quoted = _SLEEP_REASON.search(line)
            said = _SLEEP_PID.sub("", quoted[1]) if quoted is not None else ""
            reason = said if said in _SLEEP_REASONS else "other"
            reasons[reason] = reasons.get(reason, 0) + 1
            if asleep_since is None:
                asleep_since = at
        elif asleep_since is not None:
            spans.append(((at - asleep_since).total_seconds(), asleep_since))
            asleep_since = None
    ranked = sorted(spans, key=lambda row: (-row[0], row[1]))
    return {
        "events": events,
        "sleep_reasons": reasons,
        "asleep_seconds": sum(seconds for seconds, _ in spans),
        "longest_asleep": [
            {"start": start.isoformat(), "seconds": seconds}
            for seconds, start in ranked[:_GAPS_KEPT]
        ],
        "asleep_at_end": asleep_since is not None,
    }


def parse_pmset_settings(text: str) -> dict[str, int | None]:
    """The integer values of the sleep settings `pmset -g` prints; None when absent."""
    found: dict[str, int | None] = dict.fromkeys(_PMSET_SETTINGS)
    for line in text.splitlines():
        match = _PMSET_SETTING.match(line)
        if match is not None:
            found[match[1]] = int(match[2])
    return found


def _run_pmset(args: list[str]) -> str:
    result = subprocess.run(
        args,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=60,
        check=True,
    )
    return str(result.stdout)


def _host_power(since: datetime | None) -> dict[str, object]:
    platform: str = sys.platform
    if platform != "darwin":
        raise UnsupportedPlatform()
    summary = summarize_pmset_log(_run_pmset(["pmset", "-g", "log"]).splitlines(), since=since)
    return {**summary, "settings": parse_pmset_settings(_run_pmset(["pmset", "-g"]))}


@dataclass(frozen=True)
class ProbeSample:
    wall_s: float  # Monotonic seconds since probe start, including opening time.
    wait_decode_s: float
    pts_ms: float | None
    session: int
    convert_s: float | None = None
    usable: bool | None = None
    width: int | None = None
    height: int | None = None
    grabbed: bool = True


@dataclass(frozen=True)
class ProbeMeta:
    requested_seconds: float
    elapsed_seconds: float
    failed_grabs: int = 0
    reopen_seconds: tuple[float, ...] = ()
    error_type: str | None = None
    local_helper_running: bool = False
    versions: Mapping[str, str] | None = None
    failed_retrieves: int = 0
    first_open_s: float = 0.0  # Elapsed run time through first-open completion.


class Capture(Protocol):
    def isOpened(self) -> bool: ...
    def grab(self) -> bool: ...
    def retrieve(self) -> tuple[bool, NDArray[np.uint8] | None]: ...
    def get(self, property_id: int) -> float: ...
    def release(self) -> None: ...


def _finite(value: object) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _lag_segments(samples: Sequence[ProbeSample]) -> list[list[tuple[float, float]]]:
    segments: list[list[tuple[float, float]]] = []
    previous: ProbeSample | None = None
    start: ProbeSample | None = None
    for row in samples:
        if not row.grabbed or not _finite(row.pts_ms) or row.pts_ms is None or row.pts_ms <= 0:
            continue
        if (
            previous is None
            or row.session != previous.session
            or row.pts_ms < cast(float, previous.pts_ms)
        ):
            segments.append([])
            start = row
        assert start is not None and start.pts_ms is not None
        segments[-1].append(
            (row.wall_s, (row.wall_s - start.wall_s) - (row.pts_ms - start.pts_ms) / 1000)
        )
        previous = row
    return segments


def decoder_lag_series(samples: Sequence[ProbeSample]) -> list[float]:
    """Relative wall-minus-PTS lag, using valid PTS and restarting on reset/reconnect."""
    return [lag for segment in _lag_segments(samples) for _, lag in segment]


def _percentile(values: Sequence[float], fraction: float) -> float | None:
    ordered = sorted(value for value in values if _finite(value))
    if not ordered:
        return None
    index = (len(ordered) - 1) * fraction
    low = math.floor(index)
    high = math.ceil(index)
    return ordered[low] + (ordered[high] - ordered[low]) * (index - low)


def _number(summary: Mapping[str, object], key: str) -> float:
    value = summary.get(key)
    return float(cast(float, value)) if _finite(value) else 0.0


def classify_probe(summary: Mapping[str, object]) -> tuple[str, list[str]]:
    """All matching flags, with the plan's most actionable failure first."""
    flags: list[str] = []
    if (
        _number(summary, "frames") == 0
        or summary.get("error_type")
        or _number(summary, "failed_grabs")
        or _number(summary, "failed_retrieves")
        or _number(summary, "reopens")
        or _number(summary, "max_arrival_gap_s") >= 30
    ):
        flags.append("stream_stops")
    if (
        summary.get("pts_available") is True
        and _number(summary, "lag_growth_s") >= 5
        and _number(summary, "lag_windows") >= 1
        and _number(summary, "positive_lag_window_fraction") >= 0.8
    ):
        flags.append("decode_slow")
    if (
        max(_number(summary, "max_arrival_gap_s"), _number(summary, "max_pts_gap_s")) >= 5
        and _number(summary, "lag_growth_s") < 2
    ):
        flags.append("sparse_frames")
    if _number(summary, "longest_blank_run") >= 25:
        flags.append("blank_frames")
    return (flags[0] if flags else "healthy", flags)


def summarize_probe(samples: Sequence[ProbeSample], meta: ProbeMeta) -> dict[str, object]:
    rows = sorted((row for row in samples if row.grabbed), key=lambda row: row.wall_s)
    arrivals = [meta.first_open_s, *(row.wall_s for row in rows), meta.elapsed_seconds]
    gaps = [max(0.0, after - before) for before, after in zip(arrivals, arrivals[1:], strict=False)]
    pts_rows = [
        row for row in rows if _finite(row.pts_ms) and row.pts_ms is not None and row.pts_ms > 0
    ]
    pts_gaps = [
        (cast(float, after.pts_ms) - cast(float, before.pts_ms)) / 1000
        for before, after in zip(pts_rows, pts_rows[1:], strict=False)
        if before.session == after.session
        and cast(float, after.pts_ms) >= cast(float, before.pts_ms)
    ]
    segments = _lag_segments(rows)
    # Never join clocks across reconnects or backward PTS. Report the greatest
    # continuous growth, but include every complete minute in the trend test.
    segment = max(segments, key=lambda points: points[-1][1] - points[0][1], default=[])
    windows: list[float] = []
    for continuous in segments:
        start_s = continuous[0][0]
        for minute in range(int((continuous[-1][0] - start_s) // 60)):
            begin, end = start_s + minute * 60, start_s + (minute + 1) * 60
            points = [(wall, lag) for wall, lag in continuous if begin <= wall <= end]
            if len(points) > 1 and points[-1][0] > points[0][0]:
                windows.append((points[-1][1] - points[0][1]) / (points[-1][0] - points[0][0]))
            else:
                # Missing evidence cannot establish a positive minute trend.
                windows.append(0.0)
    longest_blank = blank_run = blank_total = 0
    blank_session: int | None = None
    for row in rows:
        if row.session != blank_session:
            blank_run = 0
            blank_session = row.session
        if row.usable is False:
            blank_run += 1
            blank_total += 1
            longest_blank = max(longest_blank, blank_run)
        elif row.usable is True:
            blank_run = 0
    minute_counts: dict[int, int] = {}
    for row in rows:
        # A sample finishing at the exact deadline belongs to the ending minute.
        minute = min(int(row.wall_s // 60), max(0, math.ceil(meta.elapsed_seconds / 60) - 1))
        minute_counts[minute] = minute_counts.get(minute, 0) + 1
    fps = [
        {
            "minute": minute,
            "frames": minute_counts.get(minute, 0),
            "fps": minute_counts.get(minute, 0) / min(60, meta.elapsed_seconds - minute * 60),
        }
        for minute in range(math.ceil(meta.elapsed_seconds / 60))
    ]
    wait = [row.wait_decode_s * 1000 for row in samples]
    convert = [row.convert_s * 1000 for row in rows if row.convert_s is not None]
    duration = segment[-1][0] - segment[0][0] if segment else 0
    growth = segment[-1][1] - segment[0][1] if segment else None
    summary: dict[str, object] = {
        "requested_seconds": meta.requested_seconds,
        "elapsed_seconds": meta.elapsed_seconds,
        "first_open_s": meta.first_open_s,
        "frames": len(rows),
        "fps_per_minute": fps,
        "max_arrival_gap_s": max(gaps, default=meta.elapsed_seconds),
        "arrival_gaps_ge_5s": sum(gap >= 5 for gap in gaps),
        "max_pts_gap_s": max(pts_gaps, default=None),
        "pts_gaps_ge_5s": sum(gap >= 5 for gap in pts_gaps),
        "pts_available": bool(segment),
        "lag_start_s": segment[0][1] if segment else None,
        "lag_end_s": segment[-1][1] if segment else None,
        "lag_growth_s": growth,
        "lag_slope_s_per_s": growth / duration if growth is not None and duration > 0 else None,
        "lag_windows": len(windows),
        "positive_lag_window_fraction": sum(slope > 0 for slope in windows) / len(windows)
        if windows
        else 0,
        "wait_decode_p50_ms": _percentile(wait, 0.5),
        "wait_decode_p95_ms": _percentile(wait, 0.95),
        "convert_p50_ms": _percentile(convert, 0.5),
        "convert_p95_ms": _percentile(convert, 0.95),
        "blank_total": blank_total,
        "longest_blank_run": longest_blank,
        "resolutions": [
            {"width": width, "height": height}
            for width, height in sorted(
                {
                    (row.width, row.height)
                    for row in rows
                    if row.width is not None and row.height is not None
                }
            )
        ],
        "failed_grabs": meta.failed_grabs,
        "failed_retrieves": meta.failed_retrieves,
        "reopens": len(meta.reopen_seconds),
        "reopen_seconds": list(meta.reopen_seconds),
        "error_type": meta.error_type,
        "local_helper_running": meta.local_helper_running,
        "possible_session_limit_confound": meta.local_helper_running,
        "versions": dict(meta.versions or {}),
    }
    verdict, flags = classify_probe(summary)
    return {**summary, "verdict": verdict, "flags": flags}


def run_probe(
    opener: Callable[[], Capture],
    duration: float,
    *,
    frame_interval_s: float,
    pts_property: int,
    monotonic: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], None] = time.sleep,
) -> tuple[list[ProbeSample], ProbeMeta]:
    """Bounded measurement loop; injected capture and clock keep tests offline."""
    start = monotonic()
    deadline = start + duration
    rows: list[ProbeSample] = []
    reopens: list[float] = []
    failed_grabs = failed_retrieves = session = opens = 0
    error_type: str | None = None
    first_open_s = 0.0
    cap: Capture | None = None
    next_sample = start

    def close_capture() -> None:
        nonlocal cap, error_type
        closing, cap = cap, None
        if closing is not None:
            try:
                closing.release()
            except Exception as error:
                error_type = type(error).__name__

    try:
        while monotonic() < deadline:
            if cap is None:
                opening = monotonic()
                try:
                    # Missing configuration or keyring errors cannot be fixed by
                    # retrying the connection. Let opener exceptions stop the run.
                    cap = opener()
                    try:
                        if not cap.isOpened():
                            raise ConnectionError()
                    except Exception as error:
                        error_type = type(error).__name__
                        close_capture()
                finally:
                    if opens:
                        reopens.append(monotonic() - opening)
                        session += 1
                    else:
                        first_open_s = monotonic() - start
                    opens += 1
                if cap is None:
                    sleep(min(0.2, max(0.0, deadline - monotonic())))
                    continue
                next_sample = monotonic()
            if monotonic() >= deadline:
                break
            before = monotonic()
            grabbed = cap.grab()
            arrived = monotonic()
            if not grabbed:
                failed_grabs += 1
                rows.append(
                    ProbeSample(arrived - start, arrived - before, None, session, grabbed=False)
                )
                close_capture()
                sleep(min(0.05, max(0.0, deadline - monotonic())))
                continue
            pts: float | None = cap.get(pts_property)
            if pts is None or not _finite(pts) or pts <= 0:
                pts = None
            conversion = None
            usable = None
            width = height = None
            retrieve_failed = False
            if arrived >= next_sample:
                converting = monotonic()
                retrieved, frame = cap.retrieve()
                conversion = monotonic() - converting
                retrieve_failed = not retrieved or frame is None
                if retrieve_failed:
                    failed_retrieves += 1
                else:
                    usable = is_usable_frame(frame)
                if not retrieve_failed and frame is not None and frame.ndim >= 2:
                    height, width = int(frame.shape[0]), int(frame.shape[1])
                # Match _FramePacer's request deadlines while the drain keeps
                # grabbing: preserve phase when fast, skip catching up on overrun.
                next_sample = max(next_sample + frame_interval_s, monotonic())
            rows.append(
                ProbeSample(
                    arrived - start,
                    arrived - before,
                    pts,
                    session,
                    conversion,
                    usable,
                    width,
                    height,
                )
            )
            if retrieve_failed:
                close_capture()
                sleep(min(0.05, max(0.0, deadline - monotonic())))
    except (Exception, KeyboardInterrupt) as error:
        error_type = type(error).__name__
    finally:
        close_capture()
    return rows, ProbeMeta(
        duration,
        monotonic() - start,
        failed_grabs,
        tuple(reopens),
        error_type,
        failed_retrieves=failed_retrieves,
        first_open_s=first_open_s,
    )


def _open_saved_capture(camera_id: str) -> Capture:
    from procuremate_agent.cameras.credentials import CredentialStore
    from procuremate_agent.cameras.thumbnail import _native_capture_factory
    from procuremate_agent.cloud.state import ConnectedCameraStore
    from procuremate_agent.config import AgentConfig

    camera = next(
        (
            camera
            for camera in ConnectedCameraStore(AgentConfig.from_env().connected_cameras_path).all()
            if camera.camera_id == camera_id
        ),
        None,
    )
    if camera is None or not camera.ip or not camera.rtsp_path:
        raise LookupError()
    credentials = CredentialStore().get_camera_credentials_for(camera.identity_key, [])
    if not credentials:
        raise LookupError()
    uri = ""
    try:
        host = f"[{camera.ip}]" if ":" in camera.ip else camera.ip
        uri = (
            f"{camera.rtsp_scheme or 'rtsp'}://{quote(credentials['username'], safe='')}:"
            f"{quote(credentials['password'], safe='')}@{host}:"
            f"{camera.rtsp_port or 554}{camera.rtsp_path}"
        )
        return cast(Capture, _native_capture_factory(uri))
    finally:
        del uri, credentials


def _local_helper_running() -> bool:
    try:
        # Fixed loopback URL; do not route a local diagnostic through a proxy.
        with build_opener(ProxyHandler({})).open(
            "http://127.0.0.1:47615/health", timeout=1
        ) as response:
            return bool(response.status == 200)
    except Exception:
        return False


def _probe_camera(camera_id: str, minutes: int) -> dict[str, object]:
    from procuremate_agent import __version__
    from procuremate_agent.cameras.thumbnail import _load_native_capture_backend
    from procuremate_agent.inference.event_monitor import FRAME_INTERVAL_S

    cv2 = _load_native_capture_backend()
    helper_running = _local_helper_running()
    samples, meta = run_probe(
        lambda: _open_saved_capture(camera_id),
        minutes * 60,
        frame_interval_s=FRAME_INTERVAL_S,
        pts_property=int(cv2.CAP_PROP_POS_MSEC),
    )
    return summarize_probe(
        samples,
        replace(
            meta,
            local_helper_running=helper_running,
            versions={
                "python": sys.version.split()[0],
                "opencv": str(cv2.__version__),
                "helper": __version__,
            },
        ),
    )


def _read_log_lines(directory: Path) -> Iterable[str]:
    files = [
        path
        for path in directory.glob("camera-helper.log*")
        if re.fullmatch(r"camera-helper\.log(?:\.\d+)?", path.name)
    ]
    files.sort(
        key=lambda path: (
            int(path.name.rsplit(".", 1)[1]) if path.name != "camera-helper.log" else 0
        ),
        reverse=True,
    )
    for path in files:
        with path.open(encoding="utf-8", errors="replace") as stream:
            yield from stream


class _SafeParser(argparse.ArgumentParser):
    def error(self, message: str) -> NoReturn:
        raise ValueError()


def main(argv: Sequence[str] | None = None) -> int:
    try:
        parser = _SafeParser(description=__doc__)
        commands = parser.add_subparsers(dest="command", required=True)
        log = commands.add_parser("log")
        log.add_argument("--log-dir", type=Path)
        log.add_argument("--camera-id")
        log.add_argument("--since")
        log.add_argument("--output", type=Path, required=True)
        log.add_argument("--host-power", action="store_true")
        probe = commands.add_parser("probe")
        probe.add_argument("--camera-id", required=True)
        probe.add_argument("--minutes", type=int, required=True)
        probe.add_argument("--output", type=Path, required=True)
        args = parser.parse_args(argv)
        camera_id = str(UUID(args.camera_id)) if args.camera_id is not None else None
        if args.command == "probe":
            if not 1 <= args.minutes <= 60 or camera_id is None:
                raise ValueError()
            args.output.mkdir(mode=0o700, parents=True, exist_ok=False)
            try:
                receipt = _probe_camera(camera_id, args.minutes)
            except (Exception, KeyboardInterrupt) as error:
                receipt = summarize_probe(
                    [], ProbeMeta(args.minutes * 60, 0, error_type=type(error).__name__)
                )
            receipt.update(camera_id=camera_id, human_steps=HUMAN_STEPS)
            with (args.output / "receipt.json").open("x", encoding="utf-8") as stream:
                json.dump(receipt, stream, indent=2, allow_nan=False)
            error_suffix = (
                f" error_type={receipt['error_type']}" if receipt.get("error_type") else ""
            )
            print(
                f"{receipt['verdict']} flags={','.join(cast(list[str], receipt['flags']))}"
                f"{error_suffix}"
            )
            return 1 if receipt.get("error_type") else 0
        since = datetime.fromisoformat(args.since) if args.since else None
        if args.log_dir is None:
            from procuremate_agent.util.logging import log_dir

            directory = log_dir()
        else:
            directory = args.log_dir
        summary = summarize_capture_log(
            _read_log_lines(directory), camera_id=camera_id, since=since
        )
        if args.host_power:
            try:
                summary["host_power"] = _host_power(since)
                summary["host_power_error_type"] = None
            except Exception as error:
                summary["host_power"] = None
                summary["host_power_error_type"] = type(error).__name__
        with args.output.open("x", encoding="utf-8") as stream:
            json.dump(summary, stream, indent=2, allow_nan=False)
        gaps = cast(list[dict[str, float]], summary["log_silence_gaps"])
        print(
            f"{'no_capture_activity' if summary['camera_silent'] else 'activity'}"
            f" events={summary['capture_events']}"
            f" trigger_windows={summary['trigger_windows']}"
            f" runtime_events={summary['runtime_events']}"
            f" longest_log_gap_s={gaps[0]['seconds'] if gaps else 0:.0f}"
        )
        return 0
    except (Exception, KeyboardInterrupt) as error:
        print(type(error).__name__)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

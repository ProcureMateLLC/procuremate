from __future__ import annotations

import json
import re
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest
from numpy.typing import NDArray

from scripts import diagnose_camera_capture as diagnosis

CAMERA = "11111111-1111-4111-8111-111111111111"
OTHER = "22222222-2222-4222-8222-222222222222"


def log_line(stamp: str, message: str) -> str:
    return f"2026-10-18 {stamp} WARNING agent.inference.event_monitor {message}\n"


def test_log_counts_causes_by_camera_and_hour_without_copying_log_text() -> None:
    lines = [
        log_line("09:00:00,000", f"camera trigger window: camera_id={CAMERA} frames=150"),
        log_line("09:00:30,000", f"camera trigger window: camera_id={CAMERA} frames=150"),
        log_line("09:03:00,000", f"camera trigger window: camera_id={CAMERA} frames=150"),
        log_line("09:03:01,000", f"stream ended for camera {CAMERA} after 15 frames; reconnecting"),
        log_line(
            "09:03:02,000",
            f"event monitor cannot capture from camera {CAMERA}: "
            "the stream opened and closed without delivering a frame",
        ),
        log_line(
            "09:03:03,000",
            f"event monitor cannot capture from camera {CAMERA}: "
            "the camera is connected but sending no usable video - "
            "every recent frame decoded blank",
        ),
        log_line(
            "09:03:04,000",
            f"event monitor cannot capture from camera {CAMERA}: 192.168.1.2 password=private",
        ),
        log_line("09:03:05,000", f"event monitor failed for camera {CAMERA}: CaptureTimeout"),
        log_line(
            "09:03:06,000", f"camera {CAMERA} rejected its saved login; next attempt in 10 minutes"
        ),
        log_line("10:00:00,000", f"stream ended for camera {CAMERA} after 2 frames; reconnecting"),
        log_line("10:00:01,000", f"camera trigger window: camera_id={OTHER} frames=3"),
        "Traceback private rtsp://secret:password@192.168.1.3/stream\n",
    ]

    result = diagnosis.summarize_capture_log(reversed(lines))
    camera = result["cameras"][CAMERA]
    hour = camera["hours"]["2026-10-18T09:00:00"]

    assert hour == {
        "stream_ends": 1,
        "ended_frames": 15,
        "no_frames": 1,
        "blank": 1,
        "other": 1,
        "monitor_failures": 1,
        "failure_types": {"CaptureTimeout": 1},
        "login_rejections": 1,
        "trigger_windows": 3,
        "stalled_reaps": 0,
        "stop_deferred": 0,
        "release_failures": 0,
    }
    assert camera["silent"] is False
    assert result["camera_silent"] is False
    assert camera["longest_window_gap_s"] == 150
    assert camera["longest_window_gaps"][0] == {
        "start": "2026-10-18T09:00:30",
        "seconds": 150,
    }
    assert result["first_timestamp"] == "2026-10-18T09:00:00"
    assert result["last_timestamp"] == "2026-10-18T10:00:01"
    rendered = json.dumps(result)
    assert all(secret not in rendered for secret in ["192.168.", "private", "rtsp://", "password"])


def test_log_since_coverage_uses_retained_history_before_filtering() -> None:
    lines = [
        log_line("08:00:00,000", "helper started"),
        log_line("09:00:00,000", f"camera trigger window: camera_id={CAMERA}"),
        log_line("09:10:00,000", f"camera trigger window: camera_id={CAMERA}"),
        log_line("09:20:00,000", f"camera trigger window: camera_id={OTHER}"),
    ]
    result = diagnosis.summarize_capture_log(
        lines, camera_id=CAMERA, since=datetime(2026, 10, 18, 9, 5)
    )
    assert result["covers_since"] is True
    assert list(result["cameras"]) == [CAMERA]
    assert result["cameras"][CAMERA]["hours"]["2026-10-18T09:00:00"]["trigger_windows"] == 1
    assert result["cameras"][CAMERA]["longest_window_gaps"] == []
    assert (
        diagnosis.summarize_capture_log(lines, since=datetime(2026, 10, 18, 7))["covers_since"]
        is False
    )
    assert (
        diagnosis.summarize_capture_log([], since=datetime(2026, 10, 18, 7))["covers_since"]
        is False
    )


def test_log_caps_longest_gaps_and_rejects_non_uuid_camera_text() -> None:
    lines = [
        log_line(f"09:{i:02}:00,000", f"camera trigger window: camera_id={CAMERA}")
        for i in range(10)
    ]
    lines += [log_line("09:11:00,000", "camera trigger window: camera_id=192.168.1.1")]
    result = diagnosis.summarize_capture_log(lines)
    assert len(result["cameras"][CAMERA]["longest_window_gaps"]) == 5
    assert list(result["cameras"]) == [CAMERA]


def sample(
    wall: float, pts: float, *, session: int = 0, usable: bool | None = True
) -> diagnosis.ProbeSample:
    return diagnosis.ProbeSample(
        wall_s=wall,
        wait_decode_s=0.04,
        pts_ms=pts,
        session=session,
        convert_s=0.001 if usable is not None else None,
        usable=usable,
        width=2 if usable is not None else None,
        height=2 if usable is not None else None,
    )


def test_decoder_lag_is_relative_and_resets_after_reopen_or_pts_reset() -> None:
    assert diagnosis.decoder_lag_series([sample(4, 100), sample(5, 1100)]) == [0, 0]
    assert diagnosis.decoder_lag_series([sample(4, 100), sample(6, 1100)]) == [0, 1]
    assert diagnosis.decoder_lag_series([sample(0, 0), sample(1, float("nan"))]) == []
    assert diagnosis.decoder_lag_series(
        [
            sample(4, 100),
            sample(6, 1100),
            sample(10, 100, session=1),
            sample(11, 1100, session=1),
        ]
    ) == [0, 1, 0, 0]
    assert diagnosis.decoder_lag_series([sample(4, 1000), sample(5, 2000), sample(6, 100)]) == [
        0,
        0,
        0,
    ]


@pytest.mark.parametrize(
    "gap,verdict", [(4.99, "healthy"), (5.0, "sparse_frames"), (30.0, "stream_stops")]
)
def test_gap_boundaries_include_initial_and_trailing_silence(gap: float, verdict: str) -> None:
    initial = diagnosis.summarize_probe([sample(gap, 100)], diagnosis.ProbeMeta(gap + 1, gap + 1))
    trailing = diagnosis.summarize_probe([sample(0, 100)], diagnosis.ProbeMeta(gap, gap))
    assert initial["verdict"] == verdict
    assert trailing["verdict"] == verdict


def test_first_open_defaults_to_zero_and_is_in_the_receipt() -> None:
    meta = diagnosis.ProbeMeta(1, 1)
    assert meta.first_open_s == 0.0
    assert diagnosis.summarize_probe([sample(0, 100)], meta)["first_open_s"] == 0.0


@pytest.mark.parametrize(
    "gap,verdict", [(4.99, "healthy"), (5.0, "sparse_frames"), (30.0, "stream_stops")]
)
def test_initial_gap_starts_after_first_open_completes(gap: float, verdict: str) -> None:
    opened_at = 6.0
    elapsed = opened_at + gap + 1
    result = diagnosis.summarize_probe(
        [sample(opened_at + gap, 100)],
        diagnosis.ProbeMeta(elapsed, elapsed, first_open_s=opened_at),
    )
    assert result["first_open_s"] == opened_at
    assert result["elapsed_seconds"] == elapsed
    assert result["max_arrival_gap_s"] == pytest.approx(gap)
    assert result["arrival_gaps_ge_5s"] == int(gap >= 5)
    assert result["verdict"] == verdict


@pytest.mark.parametrize("gap,verdict", [(5.0, "sparse_frames"), (30.0, "stream_stops")])
@pytest.mark.parametrize("position", ["interframe", "trailing"])
def test_first_open_offset_does_not_reduce_later_gaps(
    gap: float, verdict: str, position: str
) -> None:
    opened_at = 6.0
    rows = [sample(opened_at + 0.1, 100)]
    if position == "interframe":
        rows.append(sample(opened_at + 0.1 + gap, 100 + gap * 1000))
    elapsed = opened_at + 0.1 + gap
    result = diagnosis.summarize_probe(
        rows, diagnosis.ProbeMeta(elapsed, elapsed, first_open_s=opened_at)
    )
    assert result["max_arrival_gap_s"] == pytest.approx(gap)
    assert result["arrival_gaps_ge_5s"] == 1
    assert result["verdict"] == verdict


def test_probe_summaries_use_session_pts_and_report_partial_minute_rate() -> None:
    result = diagnosis.summarize_probe(
        [sample(0, 100), sample(1, 1100), sample(2, 100, session=1)],
        diagnosis.ProbeMeta(60, 3, reopen_seconds=(0.5,)),
    )
    assert result["frames"] == 3
    assert result["fps_per_minute"] == [{"minute": 0, "frames": 3, "fps": 1.0}]
    assert result["max_pts_gap_s"] == 1
    assert result["reopens"] == 1
    assert result["reopen_seconds"] == [0.5]
    assert result["verdict"] == "stream_stops"


def test_slow_decode_needs_pts_and_positive_minute_windows() -> None:
    samples = [sample(float(i), 100 + i * 900) for i in range(121)]
    result = diagnosis.summarize_probe(samples, diagnosis.ProbeMeta(120, 120))
    assert result["verdict"] == "decode_slow"
    assert result["lag_growth_s"] == pytest.approx(12)
    assert result["positive_lag_window_fraction"] == 1
    without_pts = diagnosis.summarize_probe(
        [sample(float(i), 0) for i in range(121)], diagnosis.ProbeMeta(120, 120)
    )
    assert without_pts["pts_available"] is False
    assert "decode_slow" not in without_pts["flags"]
    assert without_pts["lag_end_s"] is None


def test_positive_window_threshold_and_mixed_verdict_priority() -> None:
    base = {
        "frames": 10,
        "pts_available": True,
        "lag_growth_s": 5,
        "positive_lag_window_fraction": 0.8,
        "lag_windows": 5,
    }
    assert diagnosis.classify_probe(base) == ("decode_slow", ["decode_slow"])
    assert diagnosis.classify_probe({**base, "positive_lag_window_fraction": 0.79})[0] == "healthy"
    assert diagnosis.classify_probe({**base, "pts_available": False})[0] == "healthy"
    assert diagnosis.classify_probe(
        {"frames": 30, "max_arrival_gap_s": 5, "longest_blank_run": 25}
    ) == (
        "sparse_frames",
        ["sparse_frames", "blank_frames"],
    )
    assert diagnosis.classify_probe({"frames": 30, "longest_blank_run": 25}) == (
        "blank_frames",
        ["blank_frames"],
    )
    assert diagnosis.classify_probe({"frames": 30, "longest_blank_run": 24}) == ("healthy", [])


@pytest.mark.parametrize(
    "meta", [diagnosis.ProbeMeta(60, 0), diagnosis.ProbeMeta(60, 1, error_type="ValueError")]
)
def test_empty_or_failed_probe_never_says_healthy(meta: diagnosis.ProbeMeta) -> None:
    assert diagnosis.summarize_probe([], meta)["verdict"] == "stream_stops"


class FakeClock:
    def __init__(self) -> None:
        self.now = 0.0

    def monotonic(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.now += seconds


class FakeCapture:
    def __init__(
        self,
        clock: FakeClock,
        *,
        delays: list[float] | None = None,
        fail_at: int | None = None,
        blank: bool = False,
        fail_release: bool = False,
    ) -> None:
        self.clock = clock
        self.delays = delays or []
        self.fail_at = fail_at
        self.blank = blank
        self.fail_release = fail_release
        self.grabs = 0
        self.retrieves = 0
        self.released = False

    def isOpened(self) -> bool:
        return True

    def grab(self) -> bool:
        self.grabs += 1
        self.clock.sleep(self.delays.pop(0) if self.delays else 0.04)
        return self.grabs != self.fail_at

    def get(self, _property: int) -> float:
        return self.grabs * 40.0

    def retrieve(self) -> tuple[bool, NDArray[np.uint8]]:
        self.retrieves += 1
        self.clock.sleep(0.001)
        frame = np.zeros((2, 2, 3), dtype=np.uint8)
        if not self.blank:
            frame[0, 0] = 255
        return True, frame

    def release(self) -> None:
        self.released = True
        if self.fail_release:
            raise RuntimeError("rtsp://private:password@192.168.1.2/stream")


def run_fake(opener, clock: FakeClock, duration: float = 1):
    return diagnosis.run_probe(
        opener,
        duration,
        frame_interval_s=0.2,
        pts_property=0,
        monotonic=clock.monotonic,
        sleep=clock.sleep,
    )


def test_probe_grabs_every_frame_and_converts_only_at_sampling_cadence() -> None:
    clock = FakeClock()
    cap = FakeCapture(clock)
    samples, meta = run_fake(lambda: cap, clock)
    assert cap.grabs >= 24
    # The final blocking grab can cross the one-second deadline; its sample is
    # retained and elapsed_seconds includes that bounded overshoot.
    assert 5 <= cap.retrieves <= 6
    assert len(samples) == cap.grabs
    assert len([row for row in samples if row.convert_s is not None]) == cap.retrieves
    assert cap.released
    assert meta.elapsed_seconds >= 1


def test_probe_keeps_slow_grabs_and_reopens_failed_grabs() -> None:
    clock = FakeClock()
    first = FakeCapture(clock, delays=[5.0, 0.1], fail_at=2)
    second = FakeCapture(clock)
    opened = []

    def opener() -> FakeCapture:
        clock.sleep(0.2)
        result = first if not opened else second
        opened.append(result)
        return result

    samples, meta = run_fake(opener, clock, 6)
    result = diagnosis.summarize_probe(samples, meta)
    assert len(opened) == 2
    assert samples[0].wait_decode_s == pytest.approx(5)
    assert result["failed_grabs"] == 1
    assert result["reopen_seconds"] == pytest.approx([0.2])
    assert first.released and second.released
    assert result["verdict"] == "stream_stops"


def test_probe_counts_unusable_samples_and_keeps_only_exception_class() -> None:
    clock = FakeClock()
    cap = FakeCapture(clock, blank=True, fail_release=True)
    samples, meta = run_fake(lambda: cap, clock, 6)
    result = diagnosis.summarize_probe(samples, meta)
    assert result["longest_blank_run"] >= 25
    assert result["error_type"] == "RuntimeError"
    assert "blank_frames" in result["flags"]
    assert all(secret not in json.dumps(result) for secret in ["rtsp://", "password", "192.168."])


def test_open_exception_is_safe_and_never_healthy() -> None:
    clock = FakeClock()

    def opener():
        raise OSError("rtsp://private:password@192.168.1.2/stream")

    samples, meta = run_fake(opener, clock)
    assert meta.error_type == "OSError"
    assert diagnosis.summarize_probe(samples, meta)["verdict"] == "stream_stops"


def test_slow_first_open_with_steady_frames_is_healthy_and_keeps_run_clock() -> None:
    clock = FakeClock()
    cap = FakeCapture(clock)

    def opener() -> FakeCapture:
        clock.sleep(6)
        return cap

    samples, meta = run_fake(opener, clock, 8)
    receipt = diagnosis.summarize_probe(samples, meta)
    assert samples[0].wall_s == pytest.approx(6.04)
    assert meta.elapsed_seconds == clock.now
    assert meta.elapsed_seconds >= 8
    assert meta.first_open_s == 6
    assert receipt["first_open_s"] == 6
    assert receipt["requested_seconds"] == 8
    assert receipt["arrival_gaps_ge_5s"] == 0
    assert receipt["max_arrival_gap_s"] < 0.1
    assert receipt["verdict"] == "healthy"
    assert receipt["reopen_seconds"] == []
    assert cap.released


def test_first_open_completion_uses_the_same_run_origin_as_frame_arrivals() -> None:
    class DelayedStartClock(FakeClock):
        def __init__(self) -> None:
            super().__init__()
            self.now = 100.0
            self.reads = 0

        def monotonic(self) -> float:
            self.reads += 1
            if self.reads == 2:
                self.now += 6
            return self.now

    clock = DelayedStartClock()
    cap = FakeCapture(clock)

    def opener() -> FakeCapture:
        clock.sleep(0.25)
        return cap

    samples, meta = run_fake(opener, clock, 8)
    receipt = diagnosis.summarize_probe(samples, meta)
    assert meta.first_open_s == pytest.approx(6.25)
    assert receipt["first_open_s"] == pytest.approx(6.25)
    assert samples[0].wall_s == pytest.approx(6.29)
    assert meta.elapsed_seconds == pytest.approx(clock.now - 100)
    assert meta.elapsed_seconds >= 8
    assert receipt["requested_seconds"] == 8
    assert receipt["max_arrival_gap_s"] < 0.1
    assert receipt["arrival_gaps_ge_5s"] == 0
    assert receipt["verdict"] == "healthy"
    assert cap.released


@pytest.mark.parametrize("error_class", [LookupError, OSError])
def test_opener_exception_is_fatal_without_retries_or_sleep(error_class) -> None:
    clock = FakeClock()
    calls = 0
    sleeps: list[float] = []

    def opener():
        nonlocal calls
        calls += 1
        clock.now += 0.25
        raise error_class("rtsp://private:password@192.168.1.2/stream")

    def sleep(seconds: float) -> None:
        sleeps.append(seconds)
        clock.sleep(seconds)

    samples, meta = diagnosis.run_probe(
        opener,
        1800,
        frame_interval_s=0.2,
        pts_property=0,
        monotonic=clock.monotonic,
        sleep=sleep,
    )
    assert calls == 1
    assert sleeps == []
    assert samples == []
    assert meta.elapsed_seconds == 0.25
    assert meta.reopen_seconds == ()
    receipt = diagnosis.summarize_probe(samples, meta)
    assert receipt["error_type"] == error_class.__name__
    assert receipt["requested_seconds"] == 1800
    assert receipt["verdict"] == "stream_stops"
    assert all(secret not in json.dumps(receipt) for secret in ["rtsp://", "password", "192.168."])


def test_capture_returned_closed_is_still_retried() -> None:
    clock = FakeClock()

    class ClosedCapture(FakeCapture):
        def isOpened(self) -> bool:
            return False

    first = ClosedCapture(clock)
    second = FakeCapture(clock)
    opened: list[FakeCapture] = []

    def opener() -> FakeCapture:
        cap = first if not opened else second
        opened.append(cap)
        return cap

    samples, meta = run_fake(opener, clock)
    assert opened == [first, second]
    assert samples
    assert meta.elapsed_seconds >= 1
    assert len(meta.reopen_seconds) == 1
    assert first.released and second.released


@pytest.mark.parametrize("error_class", [LookupError, OSError])
def test_probe_cli_reports_only_the_fatal_error_class(tmp_path, monkeypatch, capsys, error_class):
    def fail(*_args):
        raise error_class("rtsp://private:password@192.168.1.2/stream")

    monkeypatch.setattr(diagnosis, "_probe_camera", fail)
    output = tmp_path / "failed"
    assert (
        diagnosis.main(["probe", "--camera-id", CAMERA, "--minutes", "30", "--output", str(output)])
        == 1
    )
    stdout, stderr = capsys.readouterr()
    assert stdout == f"stream_stops flags=stream_stops error_type={error_class.__name__}\n"
    assert stderr == ""
    receipt_text = (output / "receipt.json").read_text()
    assert json.loads(receipt_text)["error_type"] == error_class.__name__
    assert all(
        secret not in stdout + receipt_text
        for secret in ["rtsp://", "password", "192.168.", "Traceback"]
    )


def test_healthy_probe_cli_line_is_unchanged(tmp_path, monkeypatch, capsys) -> None:
    monkeypatch.setattr(
        diagnosis,
        "_probe_camera",
        lambda *_: diagnosis.summarize_probe([sample(0, 100)], diagnosis.ProbeMeta(60, 1)),
    )
    assert (
        diagnosis.main(
            ["probe", "--camera-id", CAMERA, "--minutes", "1", "--output", str(tmp_path / "ok")]
        )
        == 0
    )
    assert capsys.readouterr() == ("healthy flags=\n", "")


def test_probe_cli_writes_only_receipt_and_refuses_existing_output_before_camera_io(
    tmp_path, monkeypatch, capsys
) -> None:
    calls = []

    def probe(camera_id: str, minutes: int):
        calls.append((camera_id, minutes))
        return diagnosis.summarize_probe([sample(0, 100)], diagnosis.ProbeMeta(60, 1))

    monkeypatch.setattr(diagnosis, "_probe_camera", probe)
    output = tmp_path / "probe"
    args = ["probe", "--camera-id", CAMERA, "--minutes", "1", "--output", str(output)]
    assert diagnosis.main(args) == 0
    assert [file.name for file in output.iterdir()] == ["receipt.json"]
    receipt = json.loads((output / "receipt.json").read_text())
    assert receipt["camera_id"] == CAMERA
    assert "quit ProcureMate Desktop" in receipt["human_steps"]
    assert calls == [(CAMERA, 1)]
    assert diagnosis.main(args) == 1
    assert calls == [(CAMERA, 1)]
    assert "Traceback" not in capsys.readouterr().out


@pytest.mark.parametrize("minutes", ["0", "61", "not-a-number"])
def test_probe_cli_rejects_out_of_range_duration_before_io(tmp_path, monkeypatch, minutes) -> None:
    monkeypatch.setattr(diagnosis, "_probe_camera", lambda *_: pytest.fail("must not probe"))
    assert (
        diagnosis.main(
            [
                "probe",
                "--camera-id",
                CAMERA,
                "--minutes",
                minutes,
                "--output",
                str(tmp_path / "new"),
            ]
        )
        == 1
    )
    assert not (tmp_path / "new").exists()


def test_log_cli_reads_only_requested_synthetic_rotations(tmp_path: Path, monkeypatch) -> None:
    log_dir = tmp_path / "logs"
    log_dir.mkdir()
    for filename, stamp in [
        ("camera-helper.log", "09:02:00,000"),
        ("camera-helper.log.1", "09:01:00,000"),
        ("camera-helper.log.2", "09:00:00,000"),
    ]:
        (log_dir / filename).write_text(
            log_line(stamp, f"camera trigger window: camera_id={CAMERA}")
        )
    output = tmp_path / "summary.json"
    assert (
        diagnosis.main(
            [
                "log",
                "--log-dir",
                str(log_dir),
                "--camera-id",
                CAMERA,
                "--since",
                "2026-10-18T09:00:30",
                "--output",
                str(output),
            ]
        )
        == 0
    )
    result = json.loads(output.read_text())
    assert result["covers_since"] is True
    assert result["cameras"][CAMERA]["longest_window_gap_s"] == 60


def test_log_cli_output_error_reports_only_type(tmp_path, capsys) -> None:
    assert diagnosis.main(["log", "--log-dir", str(tmp_path), "--output", str(tmp_path)]) == 1
    printed = capsys.readouterr().out
    assert "Error" in printed
    assert str(tmp_path) not in printed
    assert "Traceback" not in printed


@pytest.mark.parametrize("elapsed,counts", [(60.0, [2]), (60.01, [1, 2]), (120.0, [1, 2])])
def test_minute_boundaries_count_frames_once_without_empty_duration(elapsed, counts) -> None:
    rows = [sample(wall, wall * 1000 + 100) for wall in [59.99, 60, 60.01] if wall <= elapsed]
    result = diagnosis.summarize_probe(rows, diagnosis.ProbeMeta(elapsed, elapsed))
    assert [bucket["frames"] for bucket in result["fps_per_minute"]] == counts
    assert sum(bucket["frames"] for bucket in result["fps_per_minute"]) == len(rows)
    json.dumps(result, allow_nan=False)


@pytest.mark.parametrize("positive_minutes,expected", [(4, "decode_slow"), (3, "healthy")])
def test_summary_measures_minute_trend_threshold(positive_minutes, expected) -> None:
    rows = [
        sample(
            float(wall),
            100 + (wall - min(wall / 60, positive_minutes) * 5 / positive_minutes) * 1000,
        )
        for wall in range(301)
    ]
    result = diagnosis.summarize_probe(rows, diagnosis.ProbeMeta(300, 300))
    assert result["lag_windows"] == 5
    assert result["positive_lag_window_fraction"] == positive_minutes / 5
    assert result["verdict"] == expected


def test_single_lag_jump_followed_by_flat_windows_is_not_decode_slow() -> None:
    rows = [
        sample(float(wall), 100 + (wall - min(5, max(0, wall - 20) * 0.5)) * 1000)
        for wall in range(301)
    ]
    result = diagnosis.summarize_probe(rows, diagnosis.ProbeMeta(300, 300))
    assert result["lag_growth_s"] == 5
    assert result["positive_lag_window_fraction"] == 0.2
    assert result["verdict"] == "healthy"


def test_nonfinite_and_missing_pts_never_enter_json_or_bridge_lag_segments() -> None:
    rows = [
        sample(float(index), pts)
        for index, pts in enumerate([0, -1, float("nan"), float("inf"), float("-inf"), 100, 1100])
    ]
    result = diagnosis.summarize_probe(rows, diagnosis.ProbeMeta(7, 7))
    assert diagnosis.decoder_lag_series(rows) == [0, 0]
    assert result["lag_growth_s"] == 0
    json.dumps(result, allow_nan=False)


def test_blank_streak_skips_unconverted_frames_but_resets_on_usable_or_reopen() -> None:
    rows = [sample(index * 0.2, index * 200 + 100, usable=False) for index in range(20)]
    rows += [sample(4, 4100, usable=None)]
    rows += [
        sample(4.2 + index * 0.2, index * 200 + 100, usable=False, session=1) for index in range(20)
    ]
    result = diagnosis.summarize_probe(rows, diagnosis.ProbeMeta(9, 9))
    assert result["longest_blank_run"] == 20
    assert "blank_frames" not in result["flags"]
    rows = [sample(index * 0.2, index * 200 + 100, usable=False) for index in range(20)]
    rows += [sample(4, 4100, usable=None), sample(4.2, 4300, usable=False)]
    assert diagnosis.summarize_probe(rows, diagnosis.ProbeMeta(5, 5))["longest_blank_run"] == 21
    rows += [sample(4.4, 4500, usable=True), sample(4.6, 4700, usable=False)]
    assert diagnosis.summarize_probe(rows, diagnosis.ProbeMeta(5, 5))["longest_blank_run"] == 21


@pytest.mark.parametrize("grab_s,slow_conversions", [(0.065, 0), (0.04, 2)])
def test_probe_request_cadence_matches_production_pacer(grab_s, slow_conversions) -> None:
    from procuremate_agent.inference.event_monitor import _FramePacer

    class TimedConversion(FakeCapture):
        def __init__(self, clock: FakeClock) -> None:
            super().__init__(clock, delays=[grab_s] * 100)
            self.conversion_starts: list[float] = []

        def retrieve(self) -> tuple[bool, NDArray[np.uint8]]:
            self.conversion_starts.append(self.clock.now)
            if self.retrieves < slow_conversions:
                self.clock.sleep(0.2)
            return super().retrieve()

    # The real pacer determines when monitoring requests another conversion.
    # The drain clock keeps grabbing while that separate consumer is waiting.
    drain_clock = FakeClock()
    consumer_clock = FakeClock()
    expected = TimedConversion(drain_clock)
    pacer = _FramePacer(0.2, monotonic=consumer_clock.monotonic, sleep=consumer_clock.sleep)
    request_at = 0.0
    while drain_clock.now < 2:
        expected.grab()
        if drain_clock.now >= request_at:
            expected.retrieve()
            consumer_clock.now = drain_clock.now
            pacer.wait()
            request_at = consumer_clock.now

    clock = FakeClock()
    actual = TimedConversion(clock)
    run_fake(lambda: actual, clock, 2)
    assert actual.conversion_starts == pytest.approx(expected.conversion_starts)
    assert len(actual.conversion_starts) >= 9


def test_probe_cli_open_error_is_written_without_sensitive_exception_text(
    tmp_path, monkeypatch, capsys
) -> None:
    def fail(*_args):
        raise OSError("rtsp://private:password@192.168.1.2/stream")

    monkeypatch.setattr(diagnosis, "_probe_camera", fail)
    output = tmp_path / "failed"
    assert (
        diagnosis.main(["probe", "--camera-id", CAMERA, "--minutes", "1", "--output", str(output)])
        == 1
    )
    receipt = json.loads((output / "receipt.json").read_text())
    assert receipt["error_type"] == "OSError"
    assert receipt["verdict"] == "stream_stops"
    stdout, stderr = capsys.readouterr()
    assert not stderr
    rendered = json.dumps(receipt) + stdout
    assert all(
        secret not in rendered for secret in ["rtsp://", "password", "192.168.", "Traceback"]
    )


@pytest.mark.parametrize("camera_id", ["not-a-uuid", "192.168.1.2", "rtsp://user:secret@host"])
def test_invalid_camera_id_rejected_before_probe_or_output(
    tmp_path, monkeypatch, camera_id
) -> None:
    monkeypatch.setattr(diagnosis, "_probe_camera", lambda *_: pytest.fail("must not probe"))
    output = tmp_path / "new"
    assert (
        diagnosis.main(
            ["probe", "--camera-id", camera_id, "--minutes", "1", "--output", str(output)]
        )
        == 1
    )
    assert not output.exists()


def test_existing_output_file_rejected_before_probe(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(diagnosis, "_probe_camera", lambda *_: pytest.fail("must not probe"))
    output = tmp_path / "existing"
    output.write_text("keep")
    assert (
        diagnosis.main(["probe", "--camera-id", CAMERA, "--minutes", "1", "--output", str(output)])
        == 1
    )
    assert output.read_text() == "keep"


def test_failure_log_retains_class_only() -> None:
    result = diagnosis.summarize_capture_log(
        [
            log_line(
                "09:00:00,000",
                f"event monitor failed for camera {CAMERA}: RuntimeError: rtsp://private:password@192.168.1.2",
            )
        ]
    )
    counts = result["cameras"][CAMERA]["hours"]["2026-10-18T09:00:00"]
    assert counts["failure_types"] == {"RuntimeError": 1}
    assert "password" not in json.dumps(result)


def test_probe_adapter_uses_saved_path_canonical_credentials_factory_cadence_and_loopback(
    monkeypatch, tmp_path
) -> None:
    from procuremate_agent.cameras import credentials, thumbnail
    from procuremate_agent.cloud import state
    from procuremate_agent.config import AgentConfig
    from procuremate_agent.inference import event_monitor

    saved_path = tmp_path / "synthetic-config.json"
    monkeypatch.setattr(
        AgentConfig, "from_env", lambda: SimpleNamespace(connected_cameras_path=saved_path)
    )
    camera = SimpleNamespace(
        camera_id=CAMERA,
        identity_key="synthetic-id",
        ip="192.0.2.1",
        rtsp_path="/synthetic",
        rtsp_scheme="rtsps",
        rtsp_port=8554,
    )
    reads = []

    class Store:
        def __init__(self, path):
            reads.append(path)

        def all(self):
            return [camera]

    monkeypatch.setattr(state, "ConnectedCameraStore", Store)
    lookups = []

    class Credentials:
        def get_camera_credentials_for(self, identity, aliases):
            lookups.append((identity, aliases))
            return {"username": "synthetic user", "password": "synthetic:password"}

    monkeypatch.setattr(credentials, "CredentialStore", Credentials)
    native_calls = []
    cap = FakeCapture(FakeClock())

    def native(uri):
        native_calls.append(uri)
        return cap

    monkeypatch.setattr(thumbnail, "_native_capture_factory", native)
    monkeypatch.setattr(
        thumbnail,
        "_load_native_capture_backend",
        lambda: SimpleNamespace(CAP_PROP_POS_MSEC=19, __version__="1.2.3"),
    )
    monkeypatch.setattr(event_monitor, "FRAME_INTERVAL_S", 0.25)

    def loop(opener, duration, *, frame_interval_s, pts_property):
        assert duration == 60 and frame_interval_s == 0.25 and pts_property == 19
        assert opener() is cap
        assert opener() is cap  # Reopens rebuild the in-memory URI through the same seam.
        return [sample(0, 100)], diagnosis.ProbeMeta(60, 1)

    monkeypatch.setattr(diagnosis, "run_probe", loop)
    health_calls = []

    class Response:
        status = 200

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return None

    class Http:
        def open(self, url, *, timeout):
            health_calls.append((url, timeout))
            return Response()

    monkeypatch.setattr(diagnosis, "build_opener", lambda *_: Http())
    result = diagnosis._probe_camera(CAMERA, 1)
    assert reads == [saved_path, saved_path]
    assert lookups == [("synthetic-id", []), ("synthetic-id", [])]
    assert (
        native_calls
        == ["rtsps://synthetic%20user:synthetic%3Apassword@192.0.2.1:8554/synthetic"] * 2
    )
    assert health_calls == [("http://127.0.0.1:47615/health", 1)]
    assert result["local_helper_running"] is True
    assert result["possible_session_limit_confound"] is True
    assert result["versions"]["opencv"] == "1.2.3"
    assert "synthetic" not in json.dumps(result)


def test_probe_without_helper_marks_session_limit_confound_false() -> None:
    result = diagnosis.summarize_probe([sample(0, 100)], diagnosis.ProbeMeta(1, 1))
    assert result["local_helper_running"] is False
    assert result["possible_session_limit_confound"] is False


def test_intermittent_missing_pts_does_not_hide_observed_lag() -> None:
    rows = [sample(float(wall), 100 + wall * 900 if wall % 2 == 0 else 0) for wall in range(121)]
    result = diagnosis.summarize_probe(rows, diagnosis.ProbeMeta(120, 120))
    assert result["lag_growth_s"] == pytest.approx(12)
    assert result["positive_lag_window_fraction"] == 1
    assert result["verdict"] == "decode_slow"


def test_missing_pts_does_not_hide_a_gap_between_valid_timestamps() -> None:
    rows = [sample(0, 100), sample(1, 0), sample(2, 6100), sample(3, 7100)]
    result = diagnosis.summarize_probe(rows, diagnosis.ProbeMeta(3, 3))
    assert result["max_pts_gap_s"] == 6
    assert result["pts_gaps_ge_5s"] == 1
    assert result["verdict"] == "sparse_frames"


def test_sparse_pts_keeps_unknown_full_minutes_in_trend_denominator() -> None:
    known_pts = {0: 100, 59: 53100, 300: 294100}
    rows = [sample(float(wall), known_pts.get(wall, 0)) for wall in range(301)]
    result = diagnosis.summarize_probe(rows, diagnosis.ProbeMeta(300, 300))
    assert result["lag_growth_s"] == pytest.approx(6)
    assert result["lag_windows"] == 5
    assert result["positive_lag_window_fraction"] == 0.2
    assert "decode_slow" not in result["flags"]


def test_decode_trend_includes_flat_windows_after_pts_reset() -> None:
    rows = [sample(float(wall), 100 + wall * 900) for wall in range(61)]
    rows += [sample(float(wall), 100 + (wall - 61) * 1000) for wall in range(61, 302)]
    result = diagnosis.summarize_probe(rows, diagnosis.ProbeMeta(302, 302))
    assert result["lag_growth_s"] == pytest.approx(6)
    assert result["lag_windows"] == 5
    assert result["positive_lag_window_fraction"] == 0.2
    assert result["verdict"] == "healthy"


@pytest.mark.parametrize("retrieved", [False, True])
def test_failed_or_missing_retrieved_frame_reopens_without_calling_it_blank(retrieved) -> None:
    clock = FakeClock()

    class MissingFrame(FakeCapture):
        def retrieve(self) -> tuple[bool, None]:
            self.retrieves += 1
            clock.sleep(0.001)
            return retrieved, None

    first = MissingFrame(clock)
    second = FakeCapture(clock)
    opened = []

    def opener() -> FakeCapture:
        result = second if opened else first
        opened.append(result)
        return result

    samples, meta = run_fake(opener, clock)
    result = diagnosis.summarize_probe(samples, meta)
    assert result["failed_retrieves"] == 1
    assert result["failed_grabs"] == 0
    assert result["reopens"] == 1
    assert result["blank_total"] == 0
    assert result["error_type"] is None
    assert result["verdict"] == "stream_stops"
    assert "blank_frames" not in result["flags"]
    assert samples[0].wait_decode_s == pytest.approx(0.04)
    assert samples[0].convert_s == pytest.approx(0.001)
    assert first.released and second.released


# PM-619: a camera with no running worker writes nothing, so the kit must say so.

EAST = timezone(timedelta(hours=-4))
_MAC = re.compile(r"(?:[0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}")


def runtime_line(stamp: str, message: str, level: str = "INFO") -> str:
    return f"2026-10-18 {stamp} {level} agent.main {message}\n"


def assert_private(result: object) -> None:
    rendered = json.dumps(result)
    assert "192.168." not in rendered
    assert "rtsp:" not in rendered
    assert _MAC.search(rendered) is None


def test_log_counts_stall_reaps_deferred_stops_and_failed_releases() -> None:
    lines = [
        log_line(
            "09:00:00,000",
            f"event monitor for camera {CAMERA} made no progress for 95s - "
            "wedged in a blocking read; releasing the stalled watcher",
        ),
        log_line(
            "09:00:01,000",
            f"event monitor for camera {CAMERA} did not stop yet; replacement deferred",
        ),
        log_line("09:00:02,000", f"force-release of camera {CAMERA} capture failed: OSError"),
        log_line(
            "10:00:00,000",
            f"event monitor for camera {CAMERA} made no progress for 120s - "
            "wedged in a blocking read; releasing the stalled watcher",
        ),
        log_line("10:00:01,000", f"force-release of camera {OTHER} capture failed: OSError"),
    ]
    result = diagnosis.summarize_capture_log(lines)
    hours = result["cameras"][CAMERA]["hours"]
    nine = hours["2026-10-18T09:00:00"]
    assert (nine["stalled_reaps"], nine["stop_deferred"], nine["release_failures"]) == (1, 1, 1)
    ten = hours["2026-10-18T10:00:00"]
    assert (ten["stalled_reaps"], ten["stop_deferred"], ten["release_failures"]) == (1, 0, 0)
    # None of them is mistaken for a monitor failure or a capture refusal.
    assert all(hour["monitor_failures"] == hour["other"] == 0 for hour in hours.values())
    other = result["cameras"][OTHER]["hours"]["2026-10-18T10:00:00"]
    assert other["release_failures"] == 1


def test_runtime_block_counts_helper_lines_by_hour_and_fixed_value() -> None:
    lines = [
        runtime_line("08:59:00,000", "camera runtime stopping: reason=update reported=True"),
        runtime_line("09:00:00,000", "desktop app requested camera runtime shutdown"),
        runtime_line("09:00:01,000", "camera runtime stopping: reason=app_quit reported=True"),
        runtime_line("09:00:02,000", "camera runtime stopping: reason=192.168.1.9 reported=False"),
        runtime_line(
            "09:10:00,000",
            "camera recognition readiness changed: ready=False "
            "fault=camera 00:11:22:33:44:55 at rtsp://192.168.1.5 is private",
        ),
        runtime_line("09:10:05,000", "camera recognition readiness changed: ready=True fault=none"),
        runtime_line(
            "10:00:00,000", "monitoring worker crashed; restarting (RuntimeError)", "ERROR"
        ),
        runtime_line("10:00:01,000", "monitoring worker exited unexpectedly; restarting", "ERROR"),
        runtime_line("10:00:02,000", "monitoring worker restart limit reached; giving up", "ERROR"),
        runtime_line("10:30:00,000", "camera runtime suspended by desktop"),
        runtime_line("11:15:00,000", "camera runtime resumed by desktop"),
    ]
    result = diagnosis.summarize_capture_log(lines, since=datetime(2026, 10, 18, 9))
    hours = result["runtime"]["hours"]
    assert sorted(hours) == [
        "2026-10-18T09:00:00",
        "2026-10-18T10:00:00",
        "2026-10-18T11:00:00",
    ]
    nine = hours["2026-10-18T09:00:00"]
    assert nine["shutdown_requests"] == 1
    # Only the fixed stop vocabulary is copied; anything else is "other".
    assert nine["stops"] == {"app_quit": 1, "other": 1}
    assert nine["readiness"] == {"ready": 1, "not_ready": 1}
    ten = hours["2026-10-18T10:00:00"]
    assert (ten["worker_crashes"], ten["worker_exits"], ten["worker_restart_limit"]) == (1, 1, 1)
    assert (ten["suspended"], ten["resumed"]) == (1, 0)
    assert hours["2026-10-18T11:00:00"]["resumed"] == 1
    assert result["runtime"]["totals"]["stops"] == {"app_quit": 1, "other": 1}
    assert result["runtime"]["totals"]["suspended"] == 1
    assert result["cameras"] == {}
    assert_private(result)
    assert "private" not in json.dumps(result)


def test_log_silence_gaps_rank_every_line_after_since_only() -> None:
    lines = [
        runtime_line("07:00:00,000", "helper started"),
        # The 2 h before the cutoff is never counted: the earlier line is outside it.
        runtime_line("09:00:00,000", "camera discovery cycle"),
        runtime_line("09:00:30,000", "camera discovery cycle"),
        runtime_line("12:47:00,000", "camera discovery cycle"),
        runtime_line("12:47:10,000", "camera discovery cycle"),
        runtime_line("12:48:10,000", "camera discovery cycle"),
        runtime_line("12:48:20,000", "camera discovery cycle"),
        runtime_line("12:48:25,000", "camera discovery cycle"),
        runtime_line("12:48:26,000", "camera discovery cycle"),
    ]
    result = diagnosis.summarize_capture_log(reversed(lines), since=datetime(2026, 10, 18, 9))
    gaps = result["log_silence_gaps"]
    assert gaps[0] == {"start": "2026-10-18T09:00:30", "seconds": 13590.0}
    assert gaps[1] == {"start": "2026-10-18T12:47:10", "seconds": 60.0}
    assert [gap["seconds"] for gap in gaps] == [13590.0, 60.0, 30.0, 10.0, 10.0]
    everything = diagnosis.summarize_capture_log(lines)["log_silence_gaps"]
    assert everything[0] == {"start": "2026-10-18T09:00:30", "seconds": 13590.0}
    assert everything[1] == {"start": "2026-10-18T07:00:00", "seconds": 7200.0}
    assert diagnosis.summarize_capture_log([])["log_silence_gaps"] == []


def test_a_requested_camera_with_no_events_is_reported_silent() -> None:
    lines = [
        log_line("09:00:00,000", f"camera trigger window: camera_id={OTHER}"),
        runtime_line("09:00:30,000", "camera discovery cycle"),
    ]
    silent = diagnosis.summarize_capture_log(lines, camera_id=CAMERA.upper())
    assert silent["camera_silent"] is True
    assert silent["cameras"] == {
        CAMERA: {
            "silent": True,
            "hours": {},
            "longest_window_gap_s": None,
            "longest_window_gaps": [],
        }
    }
    heard = diagnosis.summarize_capture_log(lines, camera_id=OTHER)
    assert heard["camera_silent"] is False
    assert heard["cameras"][OTHER]["silent"] is False
    # Without a camera, silence means no camera wrote anything at all.
    assert diagnosis.summarize_capture_log(lines)["camera_silent"] is False
    quiet = diagnosis.summarize_capture_log(lines[1:])
    assert (quiet["camera_silent"], quiet["cameras"]) == (True, {})


def _write_logs(tmp_path: Path, *lines: str) -> Path:
    log_dir = tmp_path / "logs"
    log_dir.mkdir()
    (log_dir / "camera-helper.log").write_text("".join(lines))
    return log_dir


@pytest.mark.parametrize(
    ("lines", "printed"),
    [
        (
            (runtime_line("09:00:00,000", "camera discovery cycle"),),
            "no_capture_activity events=0 trigger_windows=0 runtime_events=0 longest_log_gap_s=0",
        ),
        (
            (
                log_line("09:00:00,000", f"camera trigger window: camera_id={CAMERA}"),
                log_line("09:01:00,000", f"camera trigger window: camera_id={CAMERA}"),
                runtime_line("09:03:00,000", "camera runtime suspended by desktop"),
            ),
            "activity events=2 trigger_windows=2 runtime_events=1 longest_log_gap_s=120",
        ),
    ],
)
def test_log_cli_prints_one_line_saying_whether_the_camera_wrote_anything(
    tmp_path: Path, capsys, lines: tuple[str, ...], printed: str
) -> None:
    output = tmp_path / "summary.json"
    log_dir = _write_logs(tmp_path, *lines)
    argv = ["log", "--log-dir", str(log_dir), "--camera-id", CAMERA, "--output", str(output)]
    assert diagnosis.main(argv) == 0
    assert capsys.readouterr().out.splitlines() == [printed]
    result = json.loads(output.read_text())
    assert result["camera_silent"] is printed.startswith("no_capture")
    assert "host_power" not in result


def pmset(stamp: str, domain: str, message: str) -> str:
    """One `pmset -g log` row: the padded domain column is followed by a tab."""
    return f"2026-10-{stamp} -0400 {domain:<20}\t{message}"


def entering(reason: str, extra: str = "") -> str:
    return f"Entering Sleep state due to '{reason}':TCPKeepAlive=active{extra}\t60 secs"


PMSET_LOG = "\n".join(
    [
        "Time stamp                Domain              Message    Duration  Delay",
        pmset("20 22:00:00", "Sleep", entering("Idle Sleep", " Using AC (Charge:100%)")),
        pmset("21 08:00:00", "Sleep", entering("Idle Sleep", " Using AC (Charge:100%)")),
        pmset("21 08:10:00", "DarkWake", "DarkWake from Deep Idle [CDNP] : due to EC.ARPT"),
        pmset("21 08:10:40", "Wake Requests", "[*process=mDNSResponder request=Maintenance]"),
        pmset(
            "21 08:10:45",
            "Sleep",
            entering("Maintenance Sleep", " en0 00:11:22:33:44:55 192.168.1.20"),
        ),
        pmset("21 09:10:45", "Wake", "Wake from Deep Idle [CDNPB] : due to UserActivity\t"),
        pmset("21 12:00:00", "Sleep", entering("Clamshell Sleep")),
        pmset("21 12:00:30", "Sleep", entering("Thermal Emergency Sleep")),
        pmset("21 12:01:00", "Wake", "Wake from Normal Sleep [CDNVA] : due to EC.LidOpen\t"),
        pmset("21 13:00:00", "Sleep", entering("Software Sleep pid=123")),
        pmset("21 13:00:00", "Assertions", "Summary- [System: PrevIdle DeclUser kDisp]"),
    ]
)


def test_pmset_log_pairs_each_sleep_with_the_next_wake_or_dark_wake() -> None:
    result = diagnosis.summarize_pmset_log(
        PMSET_LOG.splitlines(), since=datetime(2026, 10, 21, 7, tzinfo=EAST)
    )
    # The sleep before the cutoff is outside it; "Wake Requests" is not a wake.
    assert result["events"] == {"Sleep": 5, "Wake": 2, "DarkWake": 1}
    assert result["sleep_reasons"] == {
        "Idle Sleep": 1,
        "Maintenance Sleep": 1,
        "Clamshell Sleep": 1,
        # pmset names the process behind a software sleep; only the reason is kept.
        "Software Sleep": 1,
        "other": 1,
    }
    assert "pid=" not in json.dumps(result)
    # 08:00 -> 08:10 DarkWake (600 s), 08:10:45 -> 09:10:45 (3600 s), 12:00 -> 12:01
    # (the second Sleep while asleep keeps the first start: 60 s). 13:00 never woke.
    assert result["asleep_seconds"] == 4260.0
    assert result["longest_asleep"] == [
        {"start": "2026-10-21T08:10:45-04:00", "seconds": 3600.0},
        {"start": "2026-10-21T08:00:00-04:00", "seconds": 600.0},
        {"start": "2026-10-21T12:00:00-04:00", "seconds": 60.0},
    ]
    assert result["asleep_at_end"] is True
    assert_private(result)
    every = diagnosis.summarize_pmset_log(PMSET_LOG.splitlines(), since=None)
    assert every["events"]["Sleep"] == 6
    # A Wake whose Sleep fell before the cutoff ends nothing it can measure.
    late = diagnosis.summarize_pmset_log(
        PMSET_LOG.splitlines(), since=datetime(2026, 10, 21, 8, 5, tzinfo=EAST)
    )
    assert late["longest_asleep"][0]["seconds"] == 3600.0
    assert late["asleep_seconds"] == 3660.0


def test_pmset_settings_keep_only_known_integer_keys() -> None:
    text = (
        "System-wide power settings:\n"
        "Currently in use:\n"
        " standbydelaylow      10800\n"
        " standby              1\n"
        " sleep                1 (sleep prevented by powerd, coreaudiod)\n"
        " hibernatefile        /var/vm/sleepimage\n"
        " displaysleep         10\n"
        " tcpkeepalive         1\n"
        " powernap             0\n"
    )
    assert diagnosis.parse_pmset_settings(text) == {
        "sleep": 1,
        "displaysleep": 10,
        "disksleep": None,
        "powernap": 0,
        "standby": 1,
        "tcpkeepalive": 1,
    }


def test_host_power_is_null_off_macos(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(diagnosis.sys, "platform", "win32")
    called: list[object] = []
    monkeypatch.setattr(diagnosis, "_run_pmset", lambda args: called.append(args) or "")
    log_dir = _write_logs(tmp_path, runtime_line("09:00:00,000", "camera discovery cycle"))
    output = tmp_path / "summary.json"
    assert (
        diagnosis.main(["log", "--log-dir", str(log_dir), "--host-power", "--output", str(output)])
        == 0
    )
    result = json.loads(output.read_text())
    assert result["host_power"] is None
    assert result["host_power_error_type"] == "UnsupportedPlatform"
    assert called == []


def test_host_power_on_macos_runs_pmset_without_a_shell_and_keeps_counts_only(
    tmp_path: Path, monkeypatch
) -> None:
    monkeypatch.setattr(diagnosis.sys, "platform", "darwin")
    calls: list[list[str]] = []

    def fake(args: list[str]) -> str:
        calls.append(args)
        return PMSET_LOG if args == ["pmset", "-g", "log"] else " sleep 1\n powernap 1\n"

    monkeypatch.setattr(diagnosis, "_run_pmset", fake)
    log_dir = _write_logs(tmp_path, runtime_line("09:00:00,000", "camera discovery cycle"))
    output = tmp_path / "summary.json"
    argv = ["log", "--log-dir", str(log_dir), "--host-power", "--output", str(output)]
    argv += ["--since", "2026-10-21T07:00:00-04:00"]
    assert diagnosis.main(argv) == 0
    result = json.loads(output.read_text())
    assert calls == [["pmset", "-g", "log"], ["pmset", "-g"]]
    assert result["host_power"]["events"]["DarkWake"] == 1
    assert result["host_power"]["settings"]["powernap"] == 1
    assert result["host_power_error_type"] is None
    assert_private(result)


def test_host_power_failure_keeps_the_class_name_only(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(diagnosis.sys, "platform", "darwin")

    def timeout(args: list[str]) -> str:
        raise subprocess.TimeoutExpired(args, 60, output="192.168.1.2 secret")

    monkeypatch.setattr(diagnosis, "_run_pmset", timeout)
    log_dir = _write_logs(tmp_path, runtime_line("09:00:00,000", "camera discovery cycle"))
    output = tmp_path / "summary.json"
    argv = ["log", "--log-dir", str(log_dir), "--host-power", "--output", str(output)]
    assert diagnosis.main(argv) == 0
    result = json.loads(output.read_text())
    assert result["host_power"] is None
    assert result["host_power_error_type"] == "TimeoutExpired"
    assert "secret" not in output.read_text()


def test_pmset_runner_uses_a_list_a_timeout_and_no_shell(monkeypatch) -> None:
    seen: dict[str, object] = {}

    def fake_run(args: list[str], **kwargs: object) -> SimpleNamespace:
        seen.update(args=args, **kwargs)
        return SimpleNamespace(stdout="ok")

    monkeypatch.setattr(diagnosis.subprocess, "run", fake_run)
    assert diagnosis._run_pmset(["pmset", "-g"]) == "ok"
    assert seen["args"] == ["pmset", "-g"]
    assert seen.get("shell", False) is False
    assert seen["check"] is True
    assert isinstance(seen["timeout"], (int, float)) and seen["timeout"] > 0

"""Tests for RTSP path-probe stream resolution — fake captures, no real camera."""

from __future__ import annotations

from procuremate_agent.cameras.rtsp_probe import (
    DEFAULT_RTSP_PATHS,
    MAX_STREAM_WIDTH,
    MIN_DETAIL_WIDTH,
    SUB_STREAM_OF,
    _build_url,
    resolve_rtsp_stream,
)


class FakeCap:
    def __init__(self, *, opens: bool, has_frame: bool):
        self._opens = opens
        self._has_frame = has_frame
        self.released = False

    def isOpened(self) -> bool:
        return self._opens

    def read(self):
        return (True, "FRAME") if self._has_frame else (False, None)

    def release(self) -> None:
        self.released = True


def test_build_url_encodes_credentials_and_path():
    url = _build_url("10.0.0.5", 554, "ad min", "p@ss/word", "live/sub")
    # space + special chars percent-encoded; leading slash added to the path
    assert url == "rtsp://ad%20min:p%40ss%2Fword@10.0.0.5:554/live/sub"


def test_build_url_omits_userinfo_when_no_username():
    url = _build_url("10.0.0.5", 554, "", "", "/live")
    assert url == "rtsp://10.0.0.5:554/live"


def test_tapo_streams_are_probed_first():
    assert DEFAULT_RTSP_PATHS[:2] == ("/stream1", "/stream2")


def test_tapo_falls_back_when_main_stream_cannot_decode():
    attempts: list[str] = []
    captures: list[FakeCap] = []

    def factory(url: str) -> FakeCap:
        attempts.append(url)
        capture = FakeCap(opens=True, has_frame=url.endswith("/stream2"))
        captures.append(capture)
        return capture

    result = resolve_rtsp_stream("10.0.0.5", "u", "p", capture_factory=factory)
    assert result is not None
    assert result.video_reference.endswith("/stream2")
    assert [url.rsplit("/", 1)[-1] for url in attempts] == ["stream1", "stream2"]
    assert all(capture.released for capture in captures)


def test_returns_first_path_that_yields_a_frame():
    # Only the 2nd path in the default list opens + yields a frame.
    good_url = _build_url("10.0.0.5", 554, "u", "p", DEFAULT_RTSP_PATHS[1])
    made: list[str] = []

    def factory(url: str) -> FakeCap:
        made.append(url)
        return FakeCap(opens=True, has_frame=(url == good_url))

    cfg = resolve_rtsp_stream("10.0.0.5", "u", "p", capture_factory=factory)
    assert cfg is not None
    assert cfg.video_reference == good_url
    assert cfg.profile_token == "rtsp"
    # stopped at the first success — didn't try every path
    assert made[-1] == good_url


def test_open_but_no_frame_is_not_accepted():
    # A path that opens but never returns a frame must be skipped (and ultimately
    # the whole resolve fails if none yield a frame).
    def factory(url: str) -> FakeCap:
        return FakeCap(opens=True, has_frame=False)

    cfg = resolve_rtsp_stream("10.0.0.5", "u", "p", capture_factory=factory)
    assert cfg is None


def test_returns_none_when_no_path_works():
    cfg = resolve_rtsp_stream(
        "10.0.0.5", "u", "p", capture_factory=lambda _u: FakeCap(opens=False, has_frame=False)
    )
    assert cfg is None


def test_releases_every_capture_it_opens():
    caps: list[FakeCap] = []

    def factory(url: str) -> FakeCap:
        c = FakeCap(opens=False, has_frame=False)
        caps.append(c)
        return c

    resolve_rtsp_stream("10.0.0.5", "u", "p", capture_factory=factory, paths=["/a", "/b"])
    assert len(caps) == 2
    assert all(c.released for c in caps)


def test_capture_construction_failure_is_a_miss():
    def factory(_url: str) -> FakeCap:
        raise RuntimeError("backend failed")

    assert (
        resolve_rtsp_stream(
            "10.0.0.5",
            "u",
            "p",
            capture_factory=factory,
            paths=["/only"],
        )
        is None
    )


def test_probe_budget_stops_before_starting_another_slow_path():
    now = [0.0]
    made: list[str] = []

    def factory(url: str) -> FakeCap:
        made.append(url)
        now[0] += 13.0
        return FakeCap(opens=False, has_frame=False)

    cfg = resolve_rtsp_stream(
        "10.0.0.5",
        "u",
        "p",
        capture_factory=factory,
        paths=["/a", "/b", "/c"],
        probe_budget_seconds=25.0,
        monotonic=lambda: now[0],
    )

    assert cfg is None
    assert len(made) == 2


# --- PM-573: one login verdict instead of a burst of blind opens -------------

import pytest  # noqa: E402

from procuremate_agent.cameras.rtsp_login import LoginCheck  # noqa: E402
from procuremate_agent.cameras.rtsp_probe import CameraLoginRejected  # noqa: E402


def _counting_factory(frame_paths: set[str]):
    opened: list[str] = []

    def factory(url: str) -> FakeCap:
        opened.append(url.rsplit(":554", 1)[-1])
        return FakeCap(opens=True, has_frame=opened[-1] in frame_paths)

    return factory, opened


def test_a_rejected_login_stops_after_one_check_and_one_confirming_open():
    checks: list[str] = []
    factory, opened = _counting_factory(frame_paths=set())

    def check(host, port, username, password, path):
        checks.append(path)
        return LoginCheck.REJECTED

    with pytest.raises(CameraLoginRejected):
        resolve_rtsp_stream("10.0.0.5", "u", "typo", capture_factory=factory, check_login=check)

    # Previously every default path (29) was opened with the same bad login.
    assert checks == ["/stream1"]
    assert opened == ["/stream1"]


def test_a_working_stream_overrules_a_rejected_verdict():
    factory, opened = _counting_factory(frame_paths={"/stream1"})

    cfg = resolve_rtsp_stream(
        "10.0.0.5",
        "u",
        "p",
        capture_factory=factory,
        check_login=lambda *_args: LoginCheck.REJECTED,
    )

    assert cfg is not None and cfg.video_reference.endswith("/stream1")
    assert opened == ["/stream1"]


@pytest.mark.parametrize("verdict", [LoginCheck.ACCEPTED, LoginCheck.UNKNOWN])
def test_other_verdicts_keep_the_existing_path_probe(verdict):
    factory, opened = _counting_factory(frame_paths={"/stream2"})

    cfg = resolve_rtsp_stream(
        "10.0.0.5", "u", "p", capture_factory=factory, check_login=lambda *_args: verdict
    )

    assert cfg is not None and cfg.video_reference.endswith("/stream2")
    assert opened == ["/stream1", "/stream2"]


def test_the_login_check_is_skipped_for_rtsps_and_by_default():
    factory, _opened = _counting_factory(frame_paths={"/stream1"})

    def check(*_args):
        raise AssertionError("no plain-RTSP DESCRIBE may be sent")

    assert resolve_rtsp_stream(
        "10.0.0.5", "u", "p", capture_factory=factory, scheme="rtsps", check_login=check
    )
    assert resolve_rtsp_stream("10.0.0.5", "u", "p", capture_factory=factory)


def test_the_login_check_counts_against_the_probe_budget():
    # Setup discards a result that lands after its deadline, so time spent in
    # the check must not buy the path probe a fresh budget.
    now = [0.0]
    factory, opened = _counting_factory(frame_paths=set())

    def slow_check(*_args):
        now[0] += 30.0
        return LoginCheck.UNKNOWN

    cfg = resolve_rtsp_stream(
        "10.0.0.5",
        "u",
        "p",
        capture_factory=factory,
        probe_budget_seconds=25.0,
        monotonic=lambda: now[0],
        check_login=slow_check,
    )

    assert cfg is None
    assert opened == ["/stream1"]


# --- WS-D: main streams first, and a 4K main gives way to a usable sub-stream --


class _Frame:
    def __init__(self, width: int, height: int = 0) -> None:
        self.shape = (height or width * 9 // 16, width, 3)


class SizedCap(FakeCap):
    def __init__(self, width: int | None):
        super().__init__(opens=width is not None, has_frame=width is not None)
        self._width = width

    def read(self):
        return (True, _Frame(self._width)) if self._width is not None else (False, None)


def _sized_factory(widths: dict[str, int]):
    opened: list[str] = []

    def factory(url: str) -> SizedCap:
        path = url.rsplit(":554", 1)[-1]
        opened.append(path)
        return SizedCap(widths.get(path))

    return factory, opened


def test_every_main_stream_is_probed_before_its_sub_stream():
    order = {path: index for index, path in enumerate(DEFAULT_RTSP_PATHS)}
    for main, sub in SUB_STREAM_OF.items():
        assert order[main] < order[sub], (main, sub)
    # The paired paths and the catch-alls are the whole list, each once.
    assert len(order) == len(DEFAULT_RTSP_PATHS)


def test_a_tapo_main_stream_within_the_cap_is_kept_without_opening_the_sub():
    factory, opened = _sized_factory({"/stream1": 2304, "/stream2": 640})

    cfg = resolve_rtsp_stream("10.0.0.5", "u", "p", capture_factory=factory)

    assert cfg is not None and cfg.video_reference.endswith("/stream1")
    assert opened == ["/stream1"]


def test_a_vendor_main_stream_now_wins_over_its_sub_stream():
    factory, opened = _sized_factory({"/live/main": 1920, "/live/sub": 640})

    cfg = resolve_rtsp_stream("10.0.0.5", "u", "p", capture_factory=factory)

    assert cfg is not None and cfg.video_reference.endswith("/live/main")
    assert "/live/sub" not in opened


def test_slow_failed_main_streams_leave_time_for_their_own_sub_stream():
    now = [0.0]
    factory, opened = _sized_factory({"/live/sub": 1280})

    def slow_factory(url: str) -> SizedCap:
        now[0] += 5.0
        return factory(url)

    cfg = resolve_rtsp_stream(
        "10.0.0.5",
        "u",
        "p",
        capture_factory=slow_factory,
        probe_budget_seconds=25.0,
        monotonic=lambda: now[0],
    )

    assert cfg is not None and cfg.video_reference.endswith("/live/sub")
    assert opened == ["/stream1", "/stream2", "/live/main", "/live/sub"]


def test_a_4k_main_stream_gives_way_to_a_detailed_sub_stream():
    widths = {"/Streaming/Channels/101": 3840, "/Streaming/Channels/102": 1920}
    factory, opened = _sized_factory(widths)

    cfg = resolve_rtsp_stream("10.0.0.5", "u", "p", capture_factory=factory)

    assert cfg is not None and cfg.video_reference.endswith("/Streaming/Channels/102")
    assert opened[-2:] == ["/Streaming/Channels/101", "/Streaming/Channels/102"]


@pytest.mark.parametrize("sub_width", [640, MIN_DETAIL_WIDTH - 1, None])
def test_a_4k_main_stream_is_kept_when_its_sub_stream_would_lose_the_labels(sub_width):
    widths = {"/Streaming/Channels/101": MAX_STREAM_WIDTH + 1}
    if sub_width is not None:
        widths["/Streaming/Channels/102"] = sub_width
    factory, opened = _sized_factory(widths)

    cfg = resolve_rtsp_stream("10.0.0.5", "u", "p", capture_factory=factory)

    assert cfg is not None and cfg.video_reference.endswith("/Streaming/Channels/101")
    assert opened.count("/Streaming/Channels/102") == 1


def test_recovery_of_a_saved_4k_path_never_switches_to_its_sub_stream():
    widths = {"/Streaming/Channels/101": 3840, "/Streaming/Channels/102": 1920}
    factory, opened = _sized_factory(widths)

    cfg = resolve_rtsp_stream(
        "10.0.0.5",
        "u",
        "p",
        capture_factory=factory,
        paths=("/Streaming/Channels/101",),
    )

    assert cfg is not None and cfg.video_reference.endswith("/Streaming/Channels/101")
    assert opened == ["/Streaming/Channels/101"]


def test_the_sub_stream_check_respects_the_probe_budget():
    now = [0.0]
    widths = {"/stream1": 3840, "/stream2": 1920}
    factory, opened = _sized_factory(widths)

    def slow_factory(url: str) -> SizedCap:
        now[0] += 30.0
        return factory(url)

    cfg = resolve_rtsp_stream(
        "10.0.0.5",
        "u",
        "p",
        capture_factory=slow_factory,
        probe_budget_seconds=25.0,
        monotonic=lambda: now[0],
    )

    assert cfg is not None and cfg.video_reference.endswith("/stream1")
    assert opened == ["/stream1"]

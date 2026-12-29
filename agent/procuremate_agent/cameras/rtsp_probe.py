"""Resolve an RTSP stream WITHOUT ONVIF, by probing known URL paths (spec §3.3).

During setup of cameras discovered via the subnet sweep (RTSP port open, no
ONVIF), we don't get a stream URI from ONVIF. We try common RTSP paths with the
user's login and keep the first that actually returns a frame. Every vendor's
main stream is tried before its sub-stream so recognition keeps the label detail
the camera has. A main stream wider than :data:`MAX_STREAM_WIDTH` (a 4K camera
decoded at the capture rate can starve a facility PC) gives way to its own
sub-stream only when that sub-stream is at least :data:`MIN_DETAIL_WIDTH` wide;
otherwise the main stream is kept, because a small sub-stream loses the labels.
Background recovery supplies only the saved path, preserving that chosen input.

The credentialed URL is held in ``StreamConfig.video_reference`` and never logged.
``capture_factory`` is injected so this is unit-tested without a real camera.
"""

from __future__ import annotations

import time
from collections.abc import Callable, Iterable
from typing import Any
from urllib.parse import quote

from procuremate_agent.cameras.onvif_client import StreamConfig
from procuremate_agent.cameras.rtsp_login import LoginCheck, LoginChecker
from procuremate_agent.util.logging import get_logger, mask_stream_location

logger = get_logger("agent.cameras.rtsp")

#: Ordered RTSP paths to try. Tapo first, then each vendor's main stream followed
#: by its own sub-stream, before unrelated paths can spend the connection budget.
#: Covers the common budget/P2P + major-brand conventions
#: (XMEye, Dahua/Amcrest, Hikvision, Reolink, Axis, Foscam, generic ONVIF).
#: Probing stops at the first that yields a frame, within the shared connection
#: budget.
DEFAULT_RTSP_PATHS: tuple[str, ...] = (
    # Tapo and several other consumer cameras. Keep these first: a bad login can
    # otherwise spend minutes opening unrelated paths before reaching the camera's
    # real stream.
    "/stream1",
    "/stream2",
    # Each main stream keeps label detail; its adjacent sub-stream is the fallback
    # when that main stream cannot decode within the shared connection budget.
    "/live/main",
    "/live/sub",
    "/live/ch0",
    "/live/ch1",
    "/11",
    "/12",
    "/h264_stream",
    "/h264_stream_2",
    "/cam/realmonitor?channel=1&subtype=0",  # Dahua/Amcrest main
    "/cam/realmonitor?channel=1&subtype=1",  # Dahua/Amcrest sub
    "/Streaming/Channels/101",  # Hikvision main
    "/Streaming/Channels/102",  # Hikvision sub
    "/h264Preview_01_main",  # Reolink main
    "/h264Preview_01_sub",  # Reolink sub
    "/onvif1",
    "/onvif2",
    "/profile1",
    "/profile2",
    "/ch01_0",
    "/ch01_1",
    "/videoMain",
    "/videoSub",
    # Catch-alls with no known sub-stream.
    "/live",
    "/axis-media/media.amp",  # Axis
    "/1/h264major",
    "/0/av0",
    "/",
)

#: Each main stream's own sub-stream, tried when the main is wider than
#: :data:`MAX_STREAM_WIDTH`.
SUB_STREAM_OF: dict[str, str] = {
    "/stream1": "/stream2",
    "/live/main": "/live/sub",
    "/live/ch0": "/live/ch1",
    "/11": "/12",
    "/h264_stream": "/h264_stream_2",
    "/cam/realmonitor?channel=1&subtype=0": "/cam/realmonitor?channel=1&subtype=1",
    "/Streaming/Channels/101": "/Streaming/Channels/102",
    "/h264Preview_01_main": "/h264Preview_01_sub",
    "/onvif1": "/onvif2",
    "/profile1": "/profile2",
    "/ch01_0": "/ch01_1",
    "/videoMain": "/videoSub",
}

#: Widest stream setup keeps when the camera offers a usable smaller one. Above
#: this a stream is 4K-class: every frame is decoded, piped and encoded at the
#: capture rate, while clips are cut from the watched area and sent at 768 px.
#: 2560 keeps a 2304-pixel Tapo main stream.
MAX_STREAM_WIDTH = 2560

#: Narrowest sub-stream that may replace a too-wide main stream. Below this the
#: watched area's crop is too small for labels, so the main stream is kept.
MIN_DETAIL_WIDTH = 1280

DEFAULT_PROBE_BUDGET_SECONDS = 25.0

CaptureFactory = Callable[[str], Any]


class CameraLoginRejected(RuntimeError):
    """The camera definitively refused this login (never carries credentials)."""


def _build_url(
    ip: str,
    port: int,
    username: str,
    password: str,
    path: str,
    *,
    scheme: str = "rtsp",
) -> str:
    """rtsp://user:pass@ip:port<path> with credentials percent-encoded."""
    cred = ""
    if username:
        cred = f"{quote(username, safe='')}:{quote(password, safe='')}@"
    if not path.startswith("/"):
        path = "/" + path
    return f"{scheme}://{cred}{ip}:{port}{path}"


def _read_frame_width(capture_factory: CaptureFactory, url: str) -> tuple[bool, int | None]:
    """Whether ``url`` yields a frame, and the frame's width when it has one."""
    cap: Any | None = None
    try:
        cap = capture_factory(url)
        if not cap.isOpened():
            return False, None
        ok, frame = cap.read()
        if not ok or frame is None:
            return False, None
        shape = getattr(frame, "shape", None)
        width = shape[1] if isinstance(shape, tuple) and len(shape) >= 2 else None
        return True, width if isinstance(width, int) and width > 0 else None
    except Exception:  # noqa: BLE001 — a bad path/url is just "not this one"
        return False, None
    finally:
        if cap is not None:
            try:
                cap.release()
            except Exception:  # noqa: BLE001
                pass


def _reads_a_frame(capture_factory: CaptureFactory, url: str) -> bool:
    return _read_frame_width(capture_factory, url)[0]


def resolve_rtsp_stream(
    ip: str,
    username: str,
    password: str,
    *,
    capture_factory: CaptureFactory,
    port: int = 554,
    paths: Iterable[str] = DEFAULT_RTSP_PATHS,
    scheme: str = "rtsp",
    probe_budget_seconds: float = DEFAULT_PROBE_BUDGET_SECONDS,
    monotonic: Callable[[], float] = time.monotonic,
    check_login: LoginChecker | None = None,
) -> StreamConfig | None:
    """Try each RTSP path with the given login; return a StreamConfig for the first
    that opens and yields a frame, or None if none work (bad login / not RTSP).

    With ``check_login`` a definitively rejected login raises
    :class:`CameraLoginRejected` after one confirming open, instead of opening
    every vendor path with the same bad credentials (PM-573: 29 attempts locked a
    Tapo C110 against its correct login until it was power-cycled).
    """
    path_list = list(paths)
    # The budget includes the login check: callers discard late results.
    started_at = monotonic()
    if check_login is not None and scheme == "rtsp" and path_list:
        first = path_list[0]
        if check_login(ip, port, username, password, first) is LoginCheck.REJECTED:
            # A working stream overrules the checker, so a checker mistake can
            # never lock anyone out of a camera whose login is correct.
            url = _build_url(ip, port, username, password, first, scheme=scheme)
            if _reads_a_frame(capture_factory, url):
                logger.warning("RTSP login check disagreed with the stream for %s", ip)
                logger.info("resolved RTSP stream for %s at %s", ip, mask_stream_location(url))
                return StreamConfig(video_reference=url, profile_token="rtsp")
            logger.info("camera at %s rejected the login; stopped RTSP path probing", ip)
            raise CameraLoginRejected("the camera rejected this login")
    attempted = 0
    tried: set[str] = set()

    def out_of_budget() -> bool:
        return bool(attempted) and monotonic() - started_at >= probe_budget_seconds

    for path in path_list:
        if path in tried:
            continue
        # OpenCV applies its own per-open/read deadline. This outer budget stops
        # setup from multiplying that deadline by every vendor path. A call that
        # is already inside native code may finish just after the budget, but no
        # additional path starts once the budget has elapsed.
        if out_of_budget():
            logger.info("stopped RTSP path probing for %s after %d attempt(s)", ip, attempted)
            break
        url = _build_url(ip, port, username, password, path, scheme=scheme)
        attempted += 1
        tried.add(path)
        ok, width = _read_frame_width(capture_factory, url)
        if not ok:
            continue
        chosen = url
        sub_path = SUB_STREAM_OF.get(path)
        # Only setup's full list may switch streams: recovery passes the saved
        # path alone, so a camera never changes input behind its drawn area.
        if (
            width is not None
            and width > MAX_STREAM_WIDTH
            and sub_path is not None
            and sub_path in path_list
            and sub_path not in tried
            and not out_of_budget()
        ):
            sub_url = _build_url(ip, port, username, password, sub_path, scheme=scheme)
            attempted += 1
            tried.add(sub_path)
            sub_ok, sub_width = _read_frame_width(capture_factory, sub_url)
            if sub_ok and sub_width is not None and MIN_DETAIL_WIDTH <= sub_width <= width:
                chosen = sub_url
            logger.info(
                "RTSP main stream for %s is %d px wide; kept the %s",
                ip,
                width,
                "sub-stream" if chosen == sub_url else "main stream",
            )
        logger.info("resolved RTSP stream for %s at %s", ip, mask_stream_location(chosen))
        return StreamConfig(video_reference=chosen, profile_token="rtsp")
    logger.info("no RTSP path yielded a frame for %s (%d tried)", ip, attempted)
    return None

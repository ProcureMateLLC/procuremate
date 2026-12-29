"""Resolve an RTSP stream URL from an ONVIF device (spec §3.3). URL never logged."""

from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import quote, urlsplit, urlunsplit

from procuremate_agent.util.logging import get_logger, mask_stream_location

logger = get_logger("agent.cameras.onvif")

# Model substrings that indicate a recorder rather than a single camera (§3.2.1).
_NVR_HINTS = re.compile(r"(\bNVR|\bDVR|\bXVR|\brecorder\b|\bNI-|\b\d{4}NI\b)", re.IGNORECASE)


@dataclass
class StreamConfig:
    """Internal stream config. Holds credentials in `video_reference`; must never be logged."""

    video_reference: str = field(repr=False)  # rtsp://user:pass@host/...  — secret
    profile_token: str
    manufacturer: str | None = None
    model: str | None = None
    is_nvr: bool = False

    def masked_location(self) -> str:
        return mask_stream_location(self.video_reference)


def is_nvr_model(model: str | None) -> bool:
    return bool(model and _NVR_HINTS.search(model))


def is_onvif_auth_rejection(error: BaseException) -> bool:
    """Read structured HTTP/SOAP auth faults through onvif-zeep's wrappers.

    ONVIFError uses the generic code 1 but keeps the original exception in its
    args/context. Never classify by message text: it can contain camera URLs.
    """
    pending = [error]
    seen: set[int] = set()
    while pending and len(seen) < 16:
        current = pending.pop()
        if id(current) in seen:
            continue
        seen.add(id(current))
        if getattr(current, "status_code", None) in (401, 403) or getattr(
            getattr(current, "response", None), "status_code", None
        ) in (401, 403):
            return True
        codes = [getattr(current, "code", None), *(getattr(current, "subcodes", None) or [])]
        if any(
            str(code).rsplit("}", 1)[-1].rsplit(":", 1)[-1] == "NotAuthorized" for code in codes
        ):
            return True
        pending.extend(
            nested
            for nested in (current.__cause__, current.__context__, *current.args)
            if isinstance(nested, BaseException)
        )
    return False


def select_profile(profiles: list[Any]) -> Any:
    """Preserve product-label detail with the largest known frame resolution."""
    if not profiles:
        raise RuntimeError("camera returned no media profiles; cannot select a stream")

    def pixels(p: Any) -> int:
        try:
            resolution = p.VideoEncoderConfiguration.Resolution
            width, height = int(resolution.Width), int(resolution.Height)
            return width * height if width > 0 and height > 0 else 0
        except (AttributeError, TypeError, ValueError, OverflowError):
            return 0  # Known dimensions win; otherwise preserve the camera's order.

    return max(profiles, key=pixels)


def _inject_credentials(uri: str, username: str, password: str) -> str:
    parts = urlsplit(uri)
    userinfo = f"{quote(username, safe='')}:{quote(password, safe='')}@"
    netloc = userinfo + parts.netloc.split("@", 1)[-1]
    return urlunsplit((parts.scheme, netloc, parts.path, parts.query, parts.fragment))


def _default_onvif_factory(host: str, port: int, user: str, pwd: str) -> Any:
    from onvif import ONVIFCamera
    from zeep.transports import Transport

    # Zeep defaults SOAP operations to no timeout. A discovered but unresponsive
    # camera must not hold setup forever before RTSP fallback can even start.
    return ONVIFCamera(
        host,
        port,
        user,
        pwd,
        transport=Transport(timeout=3, operation_timeout=3),  # type: ignore[no-untyped-call]
    )


def resolve_stream(
    xaddr: str,
    username: str,
    password: str,
    onvif_factory: Callable[..., Any] = _default_onvif_factory,
) -> StreamConfig:
    """GetProfiles -> select detailed stream -> GetStreamUri -> inject creds. Enrich + flag NVR."""
    parts = urlsplit(xaddr)
    host = parts.hostname or ""
    port = parts.port or 80
    cam = onvif_factory(host, port, username, password)

    media = cam.create_media_service()
    device = cam.create_devicemgmt_service()

    info = device.GetDeviceInformation()
    manufacturer = getattr(info, "Manufacturer", None)
    model = getattr(info, "Model", None)

    profiles = media.GetProfiles()
    profile = select_profile(profiles)

    req = media.create_type("GetStreamUri")
    req.ProfileToken = profile.token
    req.StreamSetup = {
        "Stream": "RTP-Unicast",
        "Transport": {"Protocol": "RTSP"},
    }
    uri = media.GetStreamUri(req).Uri
    video_reference = _inject_credentials(uri, username, password)

    cfg = StreamConfig(
        video_reference=video_reference,
        profile_token=profile.token,
        manufacturer=manufacturer,
        model=model,
        is_nvr=is_nvr_model(model),
    )
    logger.info("resolved stream for %s (nvr=%s) at %s", host, cfg.is_nvr, cfg.masked_location())
    return cfg

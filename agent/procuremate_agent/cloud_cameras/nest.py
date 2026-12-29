"""Google Nest cloud camera provider via the Smart Device Management (SDM) API.

This is the *official* Google integration (unlike reverse-engineered vendor
clients): the org registers a Device Access project, the customer grants OAuth
consent once, and we hold a refresh token. We can then list the account's Nest
cameras and mint a short-lived RTSP stream for any camera that supports it.

  - token:   POST oauth2.googleapis.com/token  (refresh_token grant, form-encoded)
  - devices: GET  smartdevicemanagement.googleapis.com/v1/enterprises/{p}/devices
  - stream:  POST .../devices/{id}:executeCommand  GenerateRtspStream

Important limitation: Google streams **modern** (battery/wired) Nest cameras over
WebRTC only — those report supportedProtocols=["WEB_RTC"] and CANNOT mint an RTSP
URL. We surface a clear CloudCameraError pointing at a local bridge for those.
Older Nest Cams / Nest Hub Max support RTSP and work directly.

The HTTP transport and clock are injected so this is fully unit-tested without
network or a real Google account. Credentials + stream URLs are never logged.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlencode

from procuremate_agent.cloud_cameras.base import CloudCam, CloudCameraError
from procuremate_agent.util.logging import get_logger

logger = get_logger("agent.cloud.nest")

_SDM_BASE = "https://smartdevicemanagement.googleapis.com/v1"
_TOKEN_URL = "https://oauth2.googleapis.com/token"

# SDM device types that are cameras (so we don't surface thermostats/etc.).
_CAMERA_TYPES = {
    "sdm.devices.types.CAMERA",
    "sdm.devices.types.DOORBELL",
    "sdm.devices.types.DISPLAY",  # Nest Hub Max has a camera
}
_LIVESTREAM_TRAIT = "sdm.devices.traits.CameraLiveStream"
_INFO_TRAIT = "sdm.devices.traits.Info"
_GENERATE_RTSP = "sdm.devices.commands.CameraLiveStream.GenerateRtspStream"

#: (status, json) tuple from one HTTP call.
HttpResponse = tuple[int, dict[str, Any]]
#: method, url, headers, body(str|None) -> (status, json)
HttpTransport = Callable[[str, str, dict[str, str], "str | None"], HttpResponse]


def _default_http(method: str, url: str, headers: dict[str, str], body: str | None) -> HttpResponse:
    import urllib.error
    import urllib.request

    data = body.encode("utf-8") if body else None
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:  # noqa: S310 — fixed https hosts
            return resp.status, json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}")
        except Exception:  # noqa: BLE001
            return e.code, {}
    except Exception as e:  # noqa: BLE001 — network/parse → provider error upstream
        raise CloudCameraError(f"nest http {method} failed: {type(e).__name__}") from e


@dataclass(frozen=True)
class NestConfig:
    project_id: str  # Device Access project UUID
    client_id: str  # Google OAuth client
    client_secret: str
    refresh_token: str  # obtained once via the OAuth consent flow


class NestProvider:
    """Google Nest (SDM) provider. Manages its own access token (cached to expiry)."""

    name = "nest"

    def __init__(
        self,
        config: NestConfig,
        *,
        http: HttpTransport = _default_http,
        now_ms: Callable[[], int] | None = None,
    ) -> None:
        self._cfg = config
        self._http = http
        import time

        self._now_ms = now_ms or (lambda: int(time.time() * 1000))
        self._token: str | None = None
        self._token_expiry_ms: int = 0

    # ----- token -----
    def _access_token(self) -> str:
        # Refresh ~60s before expiry to avoid a race at the boundary.
        if self._token and self._now_ms() < self._token_expiry_ms - 60_000:
            return self._token
        body = urlencode(
            {
                "client_id": self._cfg.client_id,
                "client_secret": self._cfg.client_secret,
                "refresh_token": self._cfg.refresh_token,
                "grant_type": "refresh_token",
            }
        )
        headers = {"Content-Type": "application/x-www-form-urlencoded"}
        status, payload = self._http("POST", _TOKEN_URL, headers, body)
        token = payload.get("access_token") if status == 200 else None
        if not token:
            err = payload.get("error_description") or payload.get("error") or f"http {status}"
            raise CloudCameraError(f"nest token refresh failed: {err}")
        self._token = str(token)
        expire_s = int(payload.get("expires_in", 3599))
        self._token_expiry_ms = self._now_ms() + expire_s * 1000
        return self._token

    # ----- transport -----
    def _call(
        self, method: str, path: str, *, body: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        body_str = json.dumps(body) if body is not None else None
        headers = {
            "Authorization": f"Bearer {self._access_token()}",
            "Content-Type": "application/json",
        }
        status, payload = self._http(method, _SDM_BASE + path, headers, body_str)
        if status != 200:
            err = payload.get("error", {})
            msg = err.get("message", f"http {status}") if isinstance(err, dict) else str(err)
            raise CloudCameraError(f"nest {path} failed (status={status}): {msg}")
        return payload or {}

    # ----- provider API -----
    def list_cameras(self) -> list[CloudCam]:
        result = self._call("GET", f"/enterprises/{self._cfg.project_id}/devices")
        devices = result.get("devices", []) or []
        cams: list[CloudCam] = []
        for d in devices:
            if str(d.get("type", "")) not in _CAMERA_TYPES:
                continue
            traits = d.get("traits", {}) or {}
            if _LIVESTREAM_TRAIT not in traits:
                continue  # device has a camera type but no live-stream capability
            cams.append(
                CloudCam(
                    device_id=_device_id(d.get("name", "")),
                    name=_display_name(d, traits),
                    online=True,  # SDM doesn't expose a reliable online flag
                    brand="Google Nest",
                    model=str(d.get("type", "")).split(".")[-1].title() or None,
                )
            )
        logger.info("nest: %d camera(s) of %d device(s)", len(cams), len(devices))
        return [c for c in cams if c.device_id]

    def stream_url(self, device_id: str) -> str:
        path = f"/enterprises/{self._cfg.project_id}/devices/{device_id}"
        device = self._call("GET", path)
        traits = device.get("traits", {}) or {}
        protocols = traits.get(_LIVESTREAM_TRAIT, {}).get("supportedProtocols", []) or []
        if "RTSP" not in protocols:
            raise CloudCameraError(
                f"nest device {device_id} streams over {protocols or 'an unknown protocol'} "
                "(not RTSP); modern Nest cams are WebRTC-only — use a local bridge for these"
            )
        result = self._call(
            "POST", f"{path}:executeCommand", body={"command": _GENERATE_RTSP, "params": {}}
        )
        url = result.get("results", {}).get("streamUrls", {}).get("rtspUrl")
        if not url:
            raise CloudCameraError(f"nest GenerateRtspStream returned no url for {device_id}")
        return str(url)


def _device_id(name: str) -> str:
    """Bare device id from an SDM resource name ``enterprises/{p}/devices/{id}``."""
    return name.rsplit("/", 1)[-1] if name else ""


def _display_name(device: dict[str, Any], traits: dict[str, Any]) -> str | None:
    # Prefer the user's room/device label; fall back to the custom Info name.
    for rel in device.get("parentRelations", []) or []:
        label = rel.get("displayName")
        if label:
            return str(label)
    custom = traits.get(_INFO_TRAIT, {}).get("customName")
    return str(custom) if custom else None

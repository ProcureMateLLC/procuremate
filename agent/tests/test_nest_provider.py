"""Nest SDM provider tests — fully mocked HTTP + clock, no network or real account."""

from __future__ import annotations

from typing import Any

import pytest

from procuremate_agent.cloud_cameras.base import CloudCameraError
from procuremate_agent.cloud_cameras.nest import NestConfig, NestProvider

CFG = NestConfig(project_id="proj-1", client_id="cid", client_secret="sek", refresh_token="rtok")
_TOKEN_URL = "https://oauth2.googleapis.com/token"
_BASE = "https://smartdevicemanagement.googleapis.com/v1"
_LS = "sdm.devices.traits.CameraLiveStream"


class FakeHttp:
    """Records requests and replays scripted (status, json) responses by URL suffix."""

    def __init__(self, responses: dict[str, Any]):
        self._responses = responses
        self.calls: list[dict[str, Any]] = []

    def __call__(self, method: str, url: str, headers: dict, body: str | None):
        self.calls.append({"method": method, "url": url, "headers": headers, "body": body})
        for suffix, resp in self._responses.items():
            if url.endswith(suffix):
                return resp() if callable(resp) else resp
        raise AssertionError(f"no scripted response for {url}")


def _token(token: str = "ACCESS", expire: int = 3599) -> tuple[int, dict]:
    return 200, {"access_token": token, "expires_in": expire, "token_type": "Bearer"}


def _make(responses: dict, now_ms=lambda: 1_000_000) -> tuple[NestProvider, FakeHttp]:
    http = FakeHttp(responses)
    return NestProvider(CFG, http=http, now_ms=now_ms), http


def _devices_path() -> str:
    return f"/enterprises/{CFG.project_id}/devices"


# ----- token -----


def test_token_refresh_uses_form_encoded_refresh_grant():
    p, http = _make({_TOKEN_URL: _token()})
    p._access_token()
    call = http.calls[0]
    assert call["url"] == _TOKEN_URL
    assert call["headers"]["Content-Type"] == "application/x-www-form-urlencoded"
    assert "grant_type=refresh_token" in call["body"]
    assert "refresh_token=rtok" in call["body"]
    assert "client_secret=sek" in call["body"]


def test_business_call_sends_bearer_token():
    p, http = _make(
        {
            _TOKEN_URL: _token("ABC"),
            _devices_path(): (200, {"devices": []}),
        }
    )
    p.list_cameras()
    biz = http.calls[1]
    assert biz["headers"]["Authorization"] == "Bearer ABC"


def test_token_is_cached_and_reused():
    calls = {"n": 0}

    def token():
        calls["n"] += 1
        return _token(f"tok{calls['n']}")

    p, _ = _make({_TOKEN_URL: token, _devices_path(): (200, {"devices": []})})
    p.list_cameras()
    p.list_cameras()
    assert calls["n"] == 1  # one refresh, reused across both device calls


def test_token_refetched_after_expiry():
    t = {"ms": 1_000_000}
    calls = {"n": 0}

    def token():
        calls["n"] += 1
        return _token(f"tok{calls['n']}", expire=100)

    p, _ = _make(
        {_TOKEN_URL: token, _devices_path(): (200, {"devices": []})},
        now_ms=lambda: t["ms"],
    )
    p.list_cameras()
    t["ms"] += 200_000  # past the 100s expiry
    p.list_cameras()
    assert calls["n"] == 2


def test_token_failure_surfaces_google_error():
    p, _ = _make({_TOKEN_URL: (400, {"error": "invalid_grant", "error_description": "bad token"})})
    with pytest.raises(CloudCameraError) as ei:
        p.list_cameras()
    assert "bad token" in str(ei.value)


# ----- list_cameras -----


def test_list_cameras_filters_to_camera_types_with_livestream():
    devices = [
        {
            "name": "enterprises/proj-1/devices/AAA",
            "type": "sdm.devices.types.CAMERA",
            "traits": {"sdm.devices.traits.CameraLiveStream": {"supportedProtocols": ["RTSP"]}},
            "parentRelations": [{"displayName": "Backyard"}],
        },
        {
            "name": "enterprises/proj-1/devices/BBB",
            "type": "sdm.devices.types.THERMOSTAT",  # not a camera → excluded
            "traits": {},
        },
        {
            "name": "enterprises/proj-1/devices/CCC",
            "type": "sdm.devices.types.DOORBELL",  # camera type but no livestream trait → excluded
            "traits": {},
        },
    ]
    p, _ = _make({_TOKEN_URL: _token(), _devices_path(): (200, {"devices": devices})})
    cams = p.list_cameras()
    assert [c.device_id for c in cams] == ["AAA"]
    assert cams[0].name == "Backyard"
    assert cams[0].brand == "Google Nest"


def test_list_cameras_falls_back_to_custom_name():
    devices = [
        {
            "name": "enterprises/proj-1/devices/AAA",
            "type": "sdm.devices.types.CAMERA",
            "traits": {
                "sdm.devices.traits.CameraLiveStream": {"supportedProtocols": ["RTSP"]},
                "sdm.devices.traits.Info": {"customName": "Front Door"},
            },
        }
    ]
    p, _ = _make({_TOKEN_URL: _token(), _devices_path(): (200, {"devices": devices})})
    assert p.list_cameras()[0].name == "Front Door"


# ----- stream_url -----


def test_stream_url_generates_rtsp_for_rtsp_capable_device():
    dev_path = f"/enterprises/{CFG.project_id}/devices/AAA"
    p, http = _make(
        {
            _TOKEN_URL: _token(),
            dev_path + ":executeCommand": (
                200,
                {"results": {"streamUrls": {"rtspUrl": "rtsps://nest/abc?auth=1"}}},
            ),
            dev_path: (
                200,
                {
                    "traits": {
                        "sdm.devices.traits.CameraLiveStream": {"supportedProtocols": ["RTSP"]}
                    }
                },
            ),
        }
    )
    url = p.stream_url("AAA")
    assert url == "rtsps://nest/abc?auth=1"
    cmd = http.calls[-1]
    assert cmd["method"] == "POST"
    assert "GenerateRtspStream" in cmd["body"]


def test_stream_url_rejects_webrtc_only_device_with_clear_error():
    dev_path = f"/enterprises/{CFG.project_id}/devices/WEB"
    p, _ = _make(
        {
            _TOKEN_URL: _token(),
            dev_path: (
                200,
                {"traits": {_LS: {"supportedProtocols": ["WEB_RTC"]}}},
            ),
        }
    )
    with pytest.raises(CloudCameraError) as ei:
        p.stream_url("WEB")
    msg = str(ei.value).lower()
    assert "webrtc" in msg and "bridge" in msg


def test_stream_url_missing_url_raises():
    dev_path = f"/enterprises/{CFG.project_id}/devices/AAA"
    p, _ = _make(
        {
            _TOKEN_URL: _token(),
            dev_path: (
                200,
                {
                    "traits": {
                        "sdm.devices.traits.CameraLiveStream": {"supportedProtocols": ["RTSP"]}
                    }
                },
            ),
            dev_path + ":executeCommand": (200, {"results": {"streamUrls": {}}}),
        }
    )
    with pytest.raises(CloudCameraError):
        p.stream_url("AAA")


# ----- error handling -----


def test_api_error_surfaces_message():
    p, _ = _make(
        {
            _TOKEN_URL: _token(),
            _devices_path(): (403, {"error": {"message": "permission denied", "status": "DENIED"}}),
        }
    )
    with pytest.raises(CloudCameraError) as ei:
        p.list_cameras()
    assert "permission denied" in str(ei.value)

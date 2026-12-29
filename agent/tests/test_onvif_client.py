from types import SimpleNamespace

import pytest

from procuremate_agent.cameras.onvif_client import (
    StreamConfig,
    is_nvr_model,
    resolve_stream,
    select_profile,
)


def _profile(token: str, width: int, height: int = 1080) -> SimpleNamespace:
    return SimpleNamespace(
        token=token,
        VideoEncoderConfiguration=SimpleNamespace(
            Resolution=SimpleNamespace(Width=width, Height=height)
        ),
    )


def test_select_profile_preserves_label_detail_from_main_stream():
    profiles = [_profile("main", 2560), _profile("sub", 640)]
    assert select_profile(profiles).token == "main"


def test_select_profile_compares_both_dimensions():
    profiles = [_profile("wide", 2560, 360), _profile("detailed", 1920, 1080)]
    assert select_profile(profiles).token == "detailed"


def test_select_profile_prefers_valid_resolution_over_unknown_or_invalid():
    profiles = [
        SimpleNamespace(token="unknown"),
        _profile("negative", -2560, -1440),
        _profile("zero", 4096, 0),
        _profile("known", 1280, 720),
    ]
    assert select_profile(profiles).token == "known"


def test_select_profile_unknown_resolutions_keep_camera_order():
    profiles = [SimpleNamespace(token="first"), SimpleNamespace(token="second")]
    assert select_profile(profiles).token == "first"


def test_select_profile_single_profile():
    profiles = [_profile("only", 1920)]
    assert select_profile(profiles).token == "only"


def test_is_nvr_model_detects_recorder_strings():
    assert is_nvr_model("DS-7608NI-K2") is True  # Hikvision NVR
    assert is_nvr_model("NVR4216-16P") is True  # Dahua NVR
    assert is_nvr_model("DS-2CD2042") is False  # a camera


class _FakeService:
    def __init__(self, **methods):
        self._m = methods

    def __getattr__(self, name):
        return self._m[name]


class _FakeONVIFCamera:
    """Stands in for onvif.ONVIFCamera with media + device services."""

    def __init__(self, *args, **kwargs):
        self._media = _FakeService(
            GetProfiles=lambda: [_profile("main", 1920), _profile("sub", 640)],
            create_type=lambda name: SimpleNamespace(),
            GetStreamUri=lambda req: SimpleNamespace(
                Uri="rtsp://192.168.1.42:554/Streaming/Channels/102"
            ),
        )
        self._device = _FakeService(
            GetDeviceInformation=lambda: SimpleNamespace(
                Manufacturer="Hikvision", Model="DS-2CD2042"
            ),
        )

    def create_media_service(self):
        return self._media

    def create_devicemgmt_service(self):
        return self._device


def test_resolve_stream_returns_config_with_url_and_metadata():
    cfg = resolve_stream(
        xaddr="http://192.168.1.42/onvif/device_service",
        username="admin",
        password="s3cret",
        onvif_factory=_FakeONVIFCamera,
    )
    assert isinstance(cfg, StreamConfig)
    assert cfg.video_reference.startswith("rtsp://")
    assert cfg.manufacturer == "Hikvision"
    assert cfg.model == "DS-2CD2042"
    assert cfg.is_nvr is False
    assert cfg.profile_token == "main"


def test_select_profile_empty_raises_clear_error():
    import pytest

    with pytest.raises(RuntimeError, match="no media profiles"):
        select_profile([])


def test_resolve_stream_injects_credentials_into_url():
    cfg = resolve_stream(
        xaddr="http://192.168.1.42/onvif/device_service",
        username="admin",
        password="s3cret",
        onvif_factory=_FakeONVIFCamera,
    )
    # Credentials must be present in the internal URL (so the stream actually opens)…
    assert "admin:s3cret@" in cfg.video_reference
    # …but StreamConfig.__repr__ must not leak them.
    assert "s3cret" not in repr(cfg)


def test_default_onvif_factory_bounds_soap_network_calls(monkeypatch):
    import onvif

    from procuremate_agent.cameras.onvif_client import _default_onvif_factory

    def camera(host, port, username, password, *, transport):
        assert transport.load_timeout == 3
        assert transport.operation_timeout == 3
        return "camera"

    monkeypatch.setattr(onvif, "ONVIFCamera", camera)
    assert _default_onvif_factory("127.0.0.1", 2020, "user", "password") == "camera"


@pytest.mark.parametrize("kind", ["fault-code", "fault-subcode", "http-401", "http-403"])
def test_auth_rejection_survives_real_onvif_exception_wrapping(kind):
    from lxml.etree import QName
    from onvif.client import safe_func
    from onvif.exceptions import ONVIFError
    from zeep.exceptions import Fault, TransportError

    from procuremate_agent.cameras.onvif_client import is_onvif_auth_rejection

    errors = {
        "fault-code": Fault("secret camera detail", code="ter:NotAuthorized"),
        "fault-subcode": Fault(
            "secret camera detail",
            code="env:Sender",
            subcodes=[QName("http://www.onvif.org/ver10/error", "NotAuthorized")],
        ),
        "http-401": TransportError("secret camera detail", status_code=401),
        "http-403": TransportError("secret camera detail", status_code=403),
    }

    @safe_func
    def rejected():
        raise errors[kind]

    with pytest.raises(ONVIFError) as raised:
        rejected()
    assert raised.value.code == 1
    assert is_onvif_auth_rejection(raised.value)
    # The library also keeps the original error in args when exception context
    # is absent (for example when the exception crosses a mocked service seam).
    assert is_onvif_auth_rejection(ONVIFError(errors[kind]))


@pytest.mark.parametrize("kind", ["offline", "text-only", "other-fault", "server-error"])
def test_non_auth_onvif_failures_do_not_block_rtsp_fallback(kind):
    from onvif.exceptions import ONVIFError
    from zeep.exceptions import Fault, TransportError

    from procuremate_agent.cameras.onvif_client import is_onvif_auth_rejection

    errors = {
        "offline": TimeoutError("camera offline"),
        "text-only": RuntimeError("URL contains NotAuthorized and 401"),
        "other-fault": Fault("NotAuthorized", code="ter:ActionNotSupported"),
        "server-error": TransportError("server error", status_code=500),
    }
    assert not is_onvif_auth_rejection(ONVIFError(errors[kind]))


def test_onvif_auth_classification_handles_exception_cycles():
    from procuremate_agent.cameras.onvif_client import is_onvif_auth_rejection

    error = RuntimeError("offline")
    error.__context__ = error
    assert not is_onvif_auth_rejection(error)

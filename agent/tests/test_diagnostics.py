"""Packaged diagnostic and single-source version tests."""

from __future__ import annotations

import ssl
import sys
import urllib.error
from pathlib import Path
from types import SimpleNamespace

import pytest

from procuremate_agent import __version__, diagnostics
from procuremate_agent.diagnostics import IOSelfTestError, run_io_self_test, run_self_test


@pytest.mark.parametrize("enabled", ["YES", "NO"])
def test_video_io_report_keeps_capabilities_and_versions_but_never_build_paths(
    enabled: str,
) -> None:
    build = f"""General configuration for OpenCV
  Install to: /Users/private-person/build
  Video I/O:
    FFMPEG:                      {enabled}
      avcodec:                   YES (61.19.101)
      avformat:                  NO
    GStreamer:                   YES (/Users/private-person/gstreamer)
    AVFoundation:                YES
    private /Users/private-person/source: secret

  Parallel framework: /Users/private-person/framework
"""
    report = diagnostics.video_io_build_information(build)
    assert f"FFMPEG: {enabled}" in report
    assert "avcodec: YES (61.19.101)" in report
    assert "avformat: NO" in report
    assert "GStreamer: YES" in report
    assert "AVFoundation: YES" in report
    assert "private-person" not in report
    assert "Install" not in report and "Parallel" not in report
    assert "/Users" not in report


def test_missing_video_io_section_is_reported_without_echoing_other_build_details() -> None:
    assert diagnostics.video_io_build_information("private build paths") == "Video I/O: unavailable"


# The macOS x86_64 opencv-python-headless 4.13.0.92 wheel has this shape: no
# FFmpeg in its build and none in its backend registry.
_BUILD = """General configuration for OpenCV
  Video I/O:
    DC1394:                      NO
    FFMPEG:                      {ffmpeg}
      avcodec:                   YES (61.19.101)
    AVFoundation:                YES
"""
_FFMPEG, _AVFOUNDATION = 1900, 1200


class _Registry:
    def __init__(self, stream: tuple[int, ...], loadable: tuple[int, ...]) -> None:
        self._stream, self._loadable = list(stream), set(loadable)

    def getStreamBackends(self) -> list[int]:
        return self._stream

    def hasBackend(self, api: int) -> bool:
        return api in self._loadable


def _opencv(
    *,
    build: str = _BUILD.format(ffmpeg="YES"),
    stream: tuple[int, ...] = (_FFMPEG, _AVFOUNDATION),
    loadable: tuple[int, ...] = (_FFMPEG, _AVFOUNDATION),
) -> SimpleNamespace:
    return SimpleNamespace(
        CAP_FFMPEG=_FFMPEG,
        videoio_registry=_Registry(stream, loadable),
        getBuildInformation=lambda: build,
    )


def test_ffmpeg_check_accepts_an_opencv_whose_ffmpeg_backend_loads() -> None:
    assert diagnostics.opencv_ffmpeg_problem(_opencv()) is None


@pytest.mark.parametrize(
    "opencv,problem",
    [
        (_opencv(stream=(_AVFOUNDATION,), loadable=(_AVFOUNDATION,)), "no FFmpeg video backend"),
        # Registries list plugins that cannot load (Windows lists GStreamer).
        (_opencv(loadable=(_AVFOUNDATION,)), "no FFmpeg video backend"),
        (_opencv(build=_BUILD.format(ffmpeg="NO")), "built without FFmpeg"),
        (_opencv(build="private build paths"), "built without FFmpeg"),
    ],
    ids=["not-registered", "not-loadable", "build-says-no", "no-video-io-section"],
)
def test_ffmpeg_check_names_why_an_opencv_cannot_open_cameras(
    opencv: SimpleNamespace, problem: str
) -> None:
    assert problem in (diagnostics.opencv_ffmpeg_problem(opencv) or "")


def test_self_test_checks_frozen_native_runtime_sqlite_and_jpeg(tmp_path: Path) -> None:
    before = list(tmp_path.iterdir())

    result = run_self_test(temp_root=tmp_path)

    assert result == {
        "version": __version__,
        "imports": "ok",
        "onnxruntime": "ok",
        "hand_model": "ok",
        "ffmpeg": "ok",
        "sqlite": "ok",
        "jpeg": "ok",
        "phone_setup_tls": "ok",
        "tls_trust": "platform",
    }
    assert list(tmp_path.iterdir()) == before


def _frozen_mac_trust(monkeypatch: pytest.MonkeyPatch, bundle: Path, cafile: Path) -> None:
    import ssl
    from functools import partial

    from procuremate_agent import tls_trust

    cafile.parent.mkdir(parents=True, exist_ok=True)
    cafile.write_text("-----BEGIN CERTIFICATE-----\n")
    paths = ssl.DefaultVerifyPaths(str(cafile), None, "SSL_CERT_FILE", "", "SSL_CERT_DIR", "")
    monkeypatch.setattr(
        diagnostics,
        "bundled_trust_problem",
        partial(
            tls_trust.bundled_trust_problem,
            frozen_mac=True,
            bundle=str(bundle),
            verify_paths=lambda: paths,
        ),
    )
    monkeypatch.setattr(
        diagnostics, "tls_trust_label", partial(tls_trust.tls_trust_label, frozen_mac=True)
    )


def test_frozen_mac_self_test_reports_bundled_trust(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    bundle = tmp_path / "_internal"
    _frozen_mac_trust(monkeypatch, bundle, bundle / "certifi" / "cacert.pem")
    assert run_self_test(temp_root=tmp_path)["tls_trust"] == "bundled"


def test_frozen_mac_self_test_fails_on_the_build_machines_ca_paths(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _frozen_mac_trust(
        monkeypatch,
        tmp_path / "_internal",
        tmp_path / "opt" / "homebrew" / "etc" / "openssl@3" / "cert.pem",
    )
    with pytest.raises(RuntimeError, match="outside the Helper bundle"):
        run_self_test(temp_root=tmp_path)


@pytest.mark.parametrize("missing", ["build", "registry"])
def test_self_test_fails_for_an_opencv_without_ffmpeg(
    missing: str, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    import cv2

    if missing == "build":
        monkeypatch.setattr(cv2, "getBuildInformation", lambda: _BUILD.format(ffmpeg="NO"))
    else:
        monkeypatch.setattr(cv2.videoio_registry, "hasBackend", lambda _api: False)

    with pytest.raises(RuntimeError, match="FFmpeg"):
        run_self_test(temp_root=tmp_path)


def test_installer_metadata_uses_package_version_source() -> None:
    root = Path(__file__).parents[1]
    pyproject = (root / "pyproject.toml").read_text()
    mac_spec = (root / "installer/macos/procuremate-agent.spec").read_text()
    windows_build = (root / "installer/windows/build.ps1").read_text()

    assert 'dynamic = ["version"]' in pyproject
    assert "procuremate_agent.version" in mac_spec
    assert 'icon="procuremate.icns"' in mac_spec
    assert (root / "installer/macos/procuremate.icns").is_file()
    assert "procuremate_agent.version" in windows_build
    assert "$env:LOCALAPPDATA\\Programs\\Inno Setup 6\\ISCC.exe" in windows_build


def test_windows_installer_uses_onedir_payload() -> None:
    root = Path(__file__).parents[1]
    windows_spec = (root / "installer/windows/procuremate-agent.spec").read_text()
    windows_installer = (root / "installer/windows/procuremate-agent.iss").read_text()

    assert "exclude_binaries=True" in windows_spec
    assert "coll = COLLECT(" in windows_spec
    assert "dist\\ProcureMateCameraHelper\\*" in windows_installer
    assert "recursesubdirs createallsubdirs" in windows_installer


def test_desktop_payload_keeps_stdout_for_private_readiness_proof() -> None:
    root = Path(__file__).parents[1]
    desktop_spec = (root / "installer/desktop/procuremate-agent.spec").read_text()

    assert "console=True" in desktop_spec
    assert "console=False" not in desktop_spec


def test_every_frozen_helper_bundles_onnxruntime_native_libraries() -> None:
    root = Path(__file__).parents[1]
    specs = [
        root / "installer/desktop/procuremate-agent.spec",
        root / "installer/windows/procuremate-agent.spec",
        root / "installer/macos/procuremate-agent.spec",
        root / "installer/linux/procuremate-agent.spec",
    ]

    for spec in specs:
        contents = spec.read_text()
        # onnxruntime is imported lazily by both model adapters. An explicit
        # hidden import activates PyInstaller's contrib hook, which collects
        # the native provider libraries; a source-only bundle cannot infer.
        assert '"onnxruntime"' in contents, spec


def test_every_frozen_helper_bundles_the_palm_detector() -> None:
    root = Path(__file__).parents[1]
    for spec in root.glob("installer/*/procuremate-agent.spec"):
        assert '"inference/assets/*"' in spec.read_text(), spec
    assert '"inference/assets/*"' in (root / "pyproject.toml").read_text()


def test_windows_installer_force_closes_and_relaunches_in_place_updates() -> None:
    root = Path(__file__).parents[1]
    windows_installer = (root / "installer/windows/procuremate-agent.iss").read_text()

    assert "CloseApplications=force" in windows_installer
    assert "RestartApplications=no" in windows_installer
    assert "ExistingInstallDetected" in windows_installer
    assert "Check: ShouldLaunchHelper" in windows_installer
    assert "skipifsilent" not in windows_installer


@pytest.fixture
def io_fakes(monkeypatch):
    import keyring

    values, instances = {}, []
    backend = type("NativeKeyring", (), {"__module__": "keyring.backends.Windows"})()
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(keyring, "get_keyring", lambda: backend)

    class Store:
        def __init__(self, service):
            self.service = service
            self.reads = 0
            instances.append(self)

        def set_secret(self, name, value):
            values[name] = value

        def get_secret(self, name):
            self.reads += 1
            return values.get(name)

        def delete_secret(self, name):
            return values.pop(name, None) is not None

    return SimpleNamespace(Store=Store, values=values, instances=instances, backend=backend)


def test_io_probe_uses_fresh_stores_removes_random_secret_and_accepts_http_refusal(io_fakes):
    calls = []

    def reader(url, headers):
        calls.append((url, headers))
        return 403, {}

    result = run_io_self_test(
        https_url="https://example.test/health", store_factory=io_fakes.Store, reader=reader
    )
    assert result["version"] == __version__
    assert result["keyring"] == "keyring.backends.Windows.NativeKeyring"
    assert result["http_status"] == 403
    assert isinstance(result["tls_cafile_exists"], bool)
    assert isinstance(result["tls_capath_exists"], bool)
    assert not io_fakes.values
    assert len(io_fakes.instances) >= 3
    assert all(store.service == "procuremate-agent-self-test" for store in io_fakes.instances)
    assert calls == [
        (
            "https://example.test/health",
            {"User-Agent": f"ProcureMateCameraHelper/{__version__} self-test"},
        )
    ]


@pytest.mark.parametrize("fault", ["read", "delete", "delete_false"])
def test_io_probe_fails_secure_store_verification_and_does_not_print_secret(io_fakes, fault):
    class Store(io_fakes.Store):
        def get_secret(self, name):
            return "wrong" if fault == "read" else super().get_secret(name)

        def delete_secret(self, name):
            if fault == "delete":
                return True
            if fault == "delete_false":
                super().delete_secret(name)
                return False
            return super().delete_secret(name)

    with pytest.raises(IOSelfTestError) as caught:
        run_io_self_test(
            https_url="https://example.test",
            store_factory=Store,
            reader=lambda *_: pytest.fail("keyring failure must stop HTTPS"),
        )
    assert caught.value.stage == "keyring"
    assert all(value not in str(caught.value) for value in io_fakes.values.values())


@pytest.mark.parametrize("wrapped", [True, False])
def test_io_probe_certificate_failure_never_retries(io_fakes, wrapped):
    calls, sleeps = [], []

    def reader(*_):
        calls.append(1)
        error = ssl.SSLError("private certificate details")
        raise urllib.error.URLError(error) if wrapped else error

    with pytest.raises(IOSelfTestError, match="TLS certificate not trusted"):
        run_io_self_test(
            https_url="https://example.test",
            store_factory=io_fakes.Store,
            reader=reader,
            sleep=sleeps.append,
        )
    assert calls == [1] and sleeps == []


@pytest.mark.parametrize("failure", [urllib.error.URLError("private"), TimeoutError(), OSError()])
def test_io_probe_retries_network_failures_and_reports_only_host(io_fakes, failure):
    calls, sleeps = [], []

    def reader(*_):
        calls.append(1)
        raise failure

    with pytest.raises(IOSelfTestError, match="could not reach example.test") as caught:
        run_io_self_test(
            https_url="https://example.test/private?token=secret",
            store_factory=io_fakes.Store,
            reader=reader,
            sleep=sleeps.append,
        )
    assert calls == [1, 1, 1] and sleeps == [2, 2]
    assert "secret" not in str(caught.value) and "private" not in str(caught.value)


@pytest.mark.parametrize("url", ["http://example.test", "https://", "not a URL"])
def test_io_probe_rejects_non_https_before_any_write(io_fakes, url):
    with pytest.raises(IOSelfTestError, match="https URL"):
        run_io_self_test(https_url=url, store_factory=io_fakes.Store)
    assert not io_fakes.instances


@pytest.mark.parametrize("platform", ["win32", "darwin"])
def test_io_probe_rejects_wrong_platform_backend(io_fakes, monkeypatch, platform):
    import keyring

    monkeypatch.setattr(sys, "platform", platform)
    backend = type("Plaintext", (), {"__module__": "unsafe.keyring"})()
    monkeypatch.setattr(keyring, "get_keyring", lambda: backend)
    with pytest.raises(IOSelfTestError, match="secure store unavailable: unsafe.keyring.Plaintext"):
        run_io_self_test(https_url="https://example.test", store_factory=io_fakes.Store)
    assert not io_fakes.values


def test_io_probe_uses_highest_priority_chainer_backend(io_fakes, monkeypatch):
    import keyring
    from keyring.backends.chainer import ChainerBackend

    lower = type("Other", (), {"__module__": "other", "priority": 1})()
    io_fakes.backend.priority = 10
    monkeypatch.setattr(ChainerBackend, "backends", [lower, io_fakes.backend])
    monkeypatch.setattr(keyring, "get_keyring", ChainerBackend)
    result = run_io_self_test(
        https_url="https://example.test", store_factory=io_fakes.Store, reader=lambda *_: (200, {})
    )
    assert result["keyring"] == "keyring.backends.Windows.NativeKeyring"


def test_io_probe_cannot_use_production_service(io_fakes):
    with pytest.raises(IOSelfTestError):
        run_io_self_test(
            https_url="https://example.test",
            keyring_service="procuremate-agent",
            store_factory=io_fakes.Store,
        )
    assert not io_fakes.instances

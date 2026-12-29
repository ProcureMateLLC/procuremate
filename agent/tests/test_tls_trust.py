"""The frozen Mac Helper trusts its own CA bundle, never the build machine's (WS8-D4)."""

from __future__ import annotations

import ssl
import sys
from pathlib import Path

import certifi
import pytest

from procuremate_agent import tls_trust
from procuremate_agent.tls_trust import (
    bundled_trust_problem,
    tls_trust_label,
    use_bundled_ca_certificates,
)

BUNDLED = "/Applications/ProcureMate.app/Contents/Resources/helper/_internal/certifi/cacert.pem"


def _paths(cafile: str | None) -> ssl.DefaultVerifyPaths:
    return ssl.DefaultVerifyPaths(cafile, None, "SSL_CERT_FILE", "", "SSL_CERT_DIR", "")


def _file(path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("-----BEGIN CERTIFICATE-----\n")
    return path


def test_frozen_mac_detection_sets_the_bundled_ca_file(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    environ: dict[str, str] = {}
    use_bundled_ca_certificates(environ, bundled_cafile=lambda: BUNDLED)
    assert environ == {"SSL_CERT_FILE": BUNDLED}
    assert tls_trust_label() == "bundled"


def test_frozen_mac_defaults_to_the_certifi_bundle() -> None:
    environ: dict[str, str] = {}
    use_bundled_ca_certificates(environ, frozen_mac=True)
    assert environ == {"SSL_CERT_FILE": certifi.where()}


@pytest.mark.parametrize(
    "platform,frozen",
    [("darwin", False), ("win32", True), ("win32", False), ("linux", True)],
)
def test_source_runs_and_other_platforms_leave_trust_alone(
    monkeypatch: pytest.MonkeyPatch, platform: str, frozen: bool
) -> None:
    monkeypatch.setattr(sys, "platform", platform)
    if frozen:
        monkeypatch.setattr(sys, "frozen", True, raising=False)
    else:
        monkeypatch.delattr(sys, "frozen", raising=False)
    environ: dict[str, str] = {}
    use_bundled_ca_certificates(environ, bundled_cafile=lambda: pytest.fail("bundle read"))
    assert environ == {}
    assert tls_trust_label() == "platform"
    assert bundled_trust_problem(verify_paths=lambda: pytest.fail("paths read")) is None


def test_an_existing_ca_file_setting_is_kept(tmp_path: Path) -> None:
    chosen = str(_file(tmp_path / "corporate.pem"))
    environ = {"SSL_CERT_FILE": chosen}
    use_bundled_ca_certificates(
        environ, frozen_mac=True, bundled_cafile=lambda: pytest.fail("bundle read")
    )
    assert environ == {"SSL_CERT_FILE": chosen}


@pytest.mark.parametrize("stale", ["", "/opt/homebrew/etc/openssl@3/cert.pem-missing"])
def test_a_missing_or_empty_setting_is_replaced(stale: str) -> None:
    environ = {"SSL_CERT_FILE": stale}
    use_bundled_ca_certificates(environ, frozen_mac=True, bundled_cafile=lambda: BUNDLED)
    assert environ == {"SSL_CERT_FILE": BUNDLED}


def test_openssl_default_paths_follow_the_setting(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SSL_CERT_FILE", "")
    use_bundled_ca_certificates(frozen_mac=True)
    assert ssl.get_default_verify_paths().cafile == certifi.where()
    certifi_root = str(Path(certifi.where()).parent.parent)
    assert bundled_trust_problem(frozen_mac=True, bundle=certifi_root) is None


def test_self_test_check_accepts_the_bundled_ca_file(tmp_path: Path) -> None:
    bundle = tmp_path / "_internal"
    cafile = _file(bundle / "certifi" / "cacert.pem")
    assert (
        bundled_trust_problem(
            frozen_mac=True, bundle=str(bundle), verify_paths=lambda: _paths(str(cafile))
        )
        is None
    )


def test_self_test_check_rejects_the_build_machines_openssl_paths(tmp_path: Path) -> None:
    # What run 39607657169's frozen Helper reported: real on the runner, absent on a clean Mac.
    homebrew = _file(tmp_path / "opt" / "homebrew" / "etc" / "openssl@3" / "cert.pem")
    problem = bundled_trust_problem(
        frozen_mac=True,
        bundle=str(tmp_path / "_internal"),
        verify_paths=lambda: _paths(str(homebrew)),
    )
    assert problem == "CA certificates come from outside the Helper bundle"


@pytest.mark.parametrize("cafile", [None, "missing"])
def test_self_test_check_rejects_a_missing_ca_file(tmp_path: Path, cafile: str | None) -> None:
    bundle = tmp_path / "_internal"
    bundle.mkdir()
    path = None if cafile is None else str(bundle / "certifi" / "cacert.pem")
    problem = bundled_trust_problem(
        frozen_mac=True, bundle=str(bundle), verify_paths=lambda: _paths(path)
    )
    assert problem == "no CA certificate file is available"


def test_self_test_check_requires_a_known_bundle(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delattr(sys, "_MEIPASS", raising=False)
    problem = bundled_trust_problem(frozen_mac=True, verify_paths=lambda: _paths(None))
    assert problem == "the Helper bundle directory is unknown"


def test_module_imports_certifi_only_when_needed() -> None:
    source = Path(tls_trust.__file__).read_text(encoding="utf-8")
    assert "\nimport certifi" not in source

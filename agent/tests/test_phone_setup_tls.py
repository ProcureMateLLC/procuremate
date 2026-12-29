"""Synthetic local TLS checks; no facility camera or credentials are used."""

from __future__ import annotations

import hashlib
import http.client
import json
import ssl
import time
from pathlib import Path
from typing import Any

import pytest
from cryptography import x509
from cryptography.x509.oid import ExtendedKeyUsageOID

from procuremate_agent.phone_setup.server import PhoneSetupServer, SetupReply
from procuremate_agent.phone_setup.tls import create_identity, private_ipv4


@pytest.mark.parametrize(
    "address",
    [
        "0.0.0.0",
        "127.0.0.1",
        "169.254.1.2",
        "8.8.8.8",
        "localhost",
        "::1",
        "192.168.01.1",
        "10.1.2.3:80",
        "192.168.1.255",
    ],
)
def test_non_private_or_broadcast_addresses_fail_closed(address: str) -> None:
    assert not private_ipv4(address)


@pytest.mark.parametrize("address", ["10.1.2.3", "172.16.1.20", "172.31.1.20", "192.168.1.20"])
def test_private_unicast_address(address: str) -> None:
    assert private_ipv4(address)


def test_ephemeral_identity_has_exact_ip_expiry_and_no_leftover_key(tmp_path: Path) -> None:
    expiry = int(time.time()) + 120
    identity = create_identity("192.168.1.20", expiry, directory=tmp_path)
    cert = x509.load_der_x509_certificate(identity.certificate_der)
    assert identity.certificate_sha256 == hashlib.sha256(identity.certificate_der).hexdigest()
    assert cert.not_valid_after_utc.timestamp() == expiry
    assert (
        cert.extensions.get_extension_for_class(x509.SubjectAlternativeName)
        .value.get_values_for_type(x509.IPAddress)[0]
        .compressed
        == "192.168.1.20"
    )
    assert list(cert.extensions.get_extension_for_class(x509.ExtendedKeyUsage).value) == [
        ExtendedKeyUsageOID.SERVER_AUTH
    ]
    assert not cert.extensions.get_extension_for_class(x509.BasicConstraints).value.ca
    assert list(tmp_path.iterdir()) == []
    assert identity.context.minimum_version >= ssl.TLSVersion.TLSv1_2
    assert (
        create_identity("192.168.1.20", expiry, directory=tmp_path).certificate_sha256
        != identity.certificate_sha256
    )


@pytest.mark.parametrize("offset", [-1, 0, 301, float("inf"), float("nan")])
def test_certificate_lifetime_is_bounded(offset: float) -> None:
    with pytest.raises(ValueError):
        create_identity("192.168.1.20", time.time() + offset)


def call(
    server: PhoneSetupServer,
    path: str,
    body: object,
    *,
    headers: dict[str, str] | None = None,
    method: str = "POST",
) -> tuple[int, bytes]:
    context = ssl.create_default_context(
        cadata=ssl.DER_cert_to_PEM_cert(server.identity.certificate_der)
    )
    # Synthetic listener binds loopback only in this harness. Production cannot
    # override its selected private interface; verify IP identity separately above.
    context.check_hostname = False
    connection = http.client.HTTPSConnection("127.0.0.1", server.port, context=context, timeout=2)
    try:
        connection.request(
            method,
            path,
            json.dumps(body),
            headers={
                "Host": server.host_header,
                "Content-Type": "application/json",
                **(headers or {}),
            },
        )
        response = connection.getresponse()
        return response.status, response.read()
    finally:
        connection.close()


def test_tls_listener_rejects_browser_rebinding_control_paths_and_big_bodies(
    tmp_path: Path,
) -> None:
    seen: list[tuple[str, dict[str, Any], str | None]] = []

    def dispatch(path: str, body: dict[str, Any], token: str | None) -> SetupReply:
        seen.append((path, body, token))
        return SetupReply.json(200, {"ok": True})

    identity = create_identity("192.168.1.20", time.time() + 60, directory=tmp_path)
    server = PhoneSetupServer("192.168.1.20", identity, dispatch, _test_bind="127.0.0.1")
    server.start()
    try:
        assert call(server, "/cameras", {}, headers={"X-ProcureMate-Setup": "local-only"})[0] == 200
        assert seen == [("/cameras", {}, "local-only")]
        for extra in (
            {"Origin": "https://www.procuremateai.com"},
            {"Origin": "null"},
            {"Host": "attacker.example"},
            {"Authorization": "Bearer never-forward"},
            {"Transfer-Encoding": "chunked"},
        ):
            assert call(server, "/cameras", {}, headers=extra)[0] == 403
        assert call(server, "/desktop/shutdown", {})[0] == 404
        assert call(server, "/cameras?url=http://elsewhere", {})[0] == 404
        assert call(server, "/cameras", {}, method="GET")[0] == 405
        assert call(server, "/credentials", {"password": "x" * 8192})[0] == 413
        assert call(server, "/credentials", ["not-an-object"])[0] == 422
        assert len(seen) == 1
    finally:
        server.close()


def test_closed_listener_cannot_dispatch(tmp_path: Path) -> None:
    server = PhoneSetupServer(
        "192.168.1.20",
        create_identity("192.168.1.20", time.time() + 60, directory=tmp_path),
        lambda *_: SetupReply.json(200, {}),
        _test_bind="127.0.0.1",
    )
    server.start()
    server.close()
    server.close()
    with pytest.raises(OSError):
        call(server, "/cameras", {})

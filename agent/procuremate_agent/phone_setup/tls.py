"""An ephemeral certificate pinned by the authenticated phone setup session."""

from __future__ import annotations

import ipaddress
import math
import os
import ssl
import tempfile
import time
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

_NETWORKS = tuple(
    ipaddress.IPv4Network(value) for value in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")
)


def private_ipv4(address: str) -> bool:
    try:
        parsed = ipaddress.IPv4Address(address)
    except ipaddress.AddressValueError:
        return False
    # Reject common subnet network/broadcast targets as well as special ranges.
    # The listener additionally selects only an address on a real local interface.
    return parsed.packed[-1] not in {0, 255} and any(parsed in net for net in _NETWORKS)


@dataclass(frozen=True)
class TLSIdentity:
    context: ssl.SSLContext
    certificate_der: bytes
    certificate_sha256: str
    expires_at: float


def create_identity(
    address: str, expires_at: float, *, directory: Path | None = None
) -> TLSIdentity:
    now = time.time()
    if (
        not private_ipv4(address)
        or not math.isfinite(expires_at)
        or not 0 < expires_at - now <= 300
    ):
        raise ValueError("setup requires a private interface and at most five minutes")
    key = ec.generate_private_key(ec.SECP256R1())
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "ProcureMate phone setup")])
    certificate = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(datetime.fromtimestamp(now, UTC) - timedelta(seconds=5))
        .not_valid_after(datetime.fromtimestamp(expires_at, UTC))
        .add_extension(
            x509.SubjectAlternativeName([x509.IPAddress(ipaddress.IPv4Address(address))]),
            critical=False,
        )
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
        .sign(key, hashes.SHA256())
    )
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.set_alpn_protocols(["http/1.1"])
    # SSLContext needs file paths. Only owner-readable temporary files exist,
    # and neither key nor certificate survives loading the context.
    with tempfile.TemporaryDirectory(prefix="pm-phone-tls-", dir=directory) as folder:
        cert_path, key_path = Path(folder) / "certificate.pem", Path(folder) / "key.pem"
        for path, data in (
            (cert_path, certificate.public_bytes(serialization.Encoding.PEM)),
            (
                key_path,
                key.private_bytes(
                    serialization.Encoding.PEM,
                    serialization.PrivateFormat.PKCS8,
                    serialization.NoEncryption(),
                ),
            ),
        ):
            with os.fdopen(
                os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb"
            ) as output:
                output.write(data)
        context.load_cert_chain(cert_path, key_path)
    return TLSIdentity(
        context,
        certificate.public_bytes(serialization.Encoding.DER),
        certificate.fingerprint(hashes.SHA256()).hex(),
        expires_at,
    )

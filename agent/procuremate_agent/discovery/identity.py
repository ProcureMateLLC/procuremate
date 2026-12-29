"""Pure helpers for stable, non-secret camera identity."""

from __future__ import annotations

import re

_PLAIN_MAC = re.compile(r"^[0-9a-fA-F]{12}$")
_SEPARATED_MAC = re.compile(
    r"^[0-9a-fA-F]{2}(?P<sep>[:-])(?:[0-9a-fA-F]{2}(?P=sep)){4}[0-9a-fA-F]{2}$"
)


def normalize_mac(value: str | None) -> str | None:
    """Return a real device MAC in canonical form, or ``None`` when invalid."""
    if value is None:
        return None

    candidate = value.strip()
    if _PLAIN_MAC.fullmatch(candidate):
        compact = candidate
    elif _SEPARATED_MAC.fullmatch(candidate):
        compact = candidate.replace(":", "").replace("-", "")
    else:
        return None

    octets = bytes.fromhex(compact)
    if octets == b"\x00" * 6 or octets == b"\xff" * 6 or octets[0] & 1:
        return None
    return ":".join(f"{octet:02X}" for octet in octets)


def normalize_epr(value: str | None) -> str | None:
    """Normalize an ONVIF endpoint reference for stable comparison."""
    if value is None:
        return None
    normalized = value.strip().casefold()
    return normalized or None


def _cloud_identity(cloud_provider: str | None, cloud_device_id: str | None) -> str | None:
    provider = cloud_provider.strip().casefold() if cloud_provider else ""
    device_id = cloud_device_id.strip() if cloud_device_id else ""
    if not provider or not device_id:
        return None
    return f"cloud:{provider}:{device_id}"


def camera_aliases(
    *,
    cloud_provider: str | None = None,
    cloud_device_id: str | None = None,
    mac: str | None = None,
    onvif_epr: str | None = None,
    ip: str | None = None,
) -> list[str]:
    """Return every valid identity in canonical precedence order."""
    aliases: list[str] = []
    cloud = _cloud_identity(cloud_provider, cloud_device_id)
    normalized_mac = normalize_mac(mac)
    normalized_epr = normalize_epr(onvif_epr)
    normalized_ip = ip.strip() if ip else ""

    if cloud:
        aliases.append(cloud)
    if normalized_mac:
        aliases.append(f"mac:{normalized_mac}")
    if normalized_epr:
        aliases.append(f"onvif:{normalized_epr}")
    if normalized_ip:
        aliases.append(f"ip:{normalized_ip}")
    return list(dict.fromkeys(aliases))


def camera_identity(
    *,
    cloud_provider: str | None = None,
    cloud_device_id: str | None = None,
    mac: str | None = None,
    onvif_epr: str | None = None,
    ip: str | None = None,
) -> str:
    """Return the best available canonical identity for one camera."""
    aliases = camera_aliases(
        cloud_provider=cloud_provider,
        cloud_device_id=cloud_device_id,
        mac=mac,
        onvif_epr=onvif_epr,
        ip=ip,
    )
    if not aliases:
        raise ValueError("camera identity requires a cloud ID, MAC, ONVIF EPR, or IP")
    return aliases[0]


def strong_identities_conflict(left: list[str], right: list[str]) -> bool:
    """A weaker matching alias cannot override disagreeing device identities."""
    for family in ("cloud:", "mac:", "onvif:"):
        left_values = {value for value in left if value.startswith(family)}
        right_values = {value for value in right if value.startswith(family)}
        if left_values and right_values and left_values != right_values:
            return True
    return False

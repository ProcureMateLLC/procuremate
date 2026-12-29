"""ONVIF WS-Discovery: multicast probe -> DiscoveredCamera[] (spec §3.2 primary)."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any, Protocol
from urllib.parse import unquote, urlparse

from procuremate_agent.discovery.identity import camera_aliases
from procuremate_agent.discovery.models import DiscoveredCamera, DiscoveryMethod
from procuremate_agent.discovery.neighbors import resolve_neighbor_mac
from procuremate_agent.util.logging import get_logger

logger = get_logger("agent.discovery.onvif")

# The ONVIF device type every camera (Network Video Transmitter) advertises in
# WS-Discovery. We probe for it AND filter responses by it — WS-Discovery is the
# same protocol WSD printers/scanners and other devices answer, so without this
# filter a Lexmark printer (or any WSD device) gets mis-surfaced as a "camera"
# and then fails credential validation because it isn't an ONVIF service.
_ONVIF_NVT_NS = "http://www.onvif.org/ver10/network/wsdl"
_ONVIF_NVT_LOCAL = "NetworkVideoTransmitter"
_ONVIF_SCOPE_PREFIX = "onvif://www.onvif.org/"


class _WSDLike(Protocol):
    def start(self) -> None: ...
    def stop(self) -> None: ...
    def searchServices(self, types: object = ...) -> list[Any]: ...  # noqa: N802


def _default_wsd() -> _WSDLike:
    from wsdiscovery.discovery import ThreadedWSDiscovery

    wsd: _WSDLike = ThreadedWSDiscovery()
    return wsd


def _is_onvif_camera(svc: Any) -> bool:
    """True only if the responder advertises the ONVIF NetworkVideoTransmitter
    type. Non-camera WS-Discovery devices (printers, scanners, PCs) advertise
    other types and must be excluded. Match on the localname so both the ver10
    and ver20 ONVIF namespaces qualify; tolerate a device that exposes no types
    by treating it as not-a-camera (a real ONVIF NVT always advertises it)."""
    try:
        types = svc.getTypes() or []
    except Exception:  # noqa: BLE001 — a malformed responder is simply not a camera
        return False
    for t in types:
        # QName has getLocalname(); fall back to string parsing for safety.
        local = getattr(t, "getLocalname", lambda t=t: str(t).rsplit(":", 1)[-1])()
        if local == _ONVIF_NVT_LOCAL:
            return True
    return False


def _get_epr(svc: Any) -> str | None:
    """Return a responder's endpoint reference without trusting its shape."""
    try:
        epr = svc.getEPR()
    except Exception:  # noqa: BLE001 — a malformed responder falls back to IP identity
        return None
    return str(epr) if epr is not None else None


def _advertised_hardware(svc: Any) -> tuple[str | None, str | None]:
    """(manufacturer, model) from a camera's ONVIF name/hardware discovery scopes.

    The only identifying detail available before anyone signs in. WSDiscovery 2.1.2
    returns Scope objects (getValue() is the raw URI); plain strings are read as text.
    A responder with no or malformed scopes simply advertises nothing. Location
    scopes are never read.
    """
    try:
        found: dict[str, str] = {}
        for scope in svc.getScopes() or []:
            getter = getattr(scope, "getValue", None)
            text = str(getter() if callable(getter) else scope).strip()
            if text[: len(_ONVIF_SCOPE_PREFIX)].casefold() != _ONVIF_SCOPE_PREFIX:
                continue
            category, _, value = text[len(_ONVIF_SCOPE_PREFIX) :].partition("/")
            decoded = unquote(value).strip()
            key = category.casefold()
            if key in ("name", "hardware") and decoded and key not in found:
                found[key] = decoded
    except Exception:  # noqa: BLE001 — scopes are optional detail, never a reason to drop a camera
        return None, None
    name, hardware = found.get("name"), found.get("hardware")
    return name, (hardware if hardware != name else None)


def _aliases(camera: DiscoveredCamera) -> list[str]:
    return camera_aliases(mac=camera.mac, onvif_epr=camera.onvif_epr, ip=camera.ip)


def _strong_identities_conflict(
    left: DiscoveredCamera,
    right: DiscoveredCamera,
) -> bool:
    mac_conflicts = left.mac is not None and right.mac is not None and left.mac != right.mac
    epr_conflicts = (
        left.onvif_epr is not None
        and right.onvif_epr is not None
        and left.onvif_epr != right.onvif_epr
    )
    return mac_conflicts or epr_conflicts


def _unique_observations(observations: list[DiscoveredCamera]) -> list[DiscoveredCamera]:
    unique: list[DiscoveredCamera] = []
    seen: set[int] = set()
    for observation in observations:
        if id(observation) not in seen:
            seen.add(id(observation))
            unique.append(observation)
    return unique


def _compatible_group(observations: list[DiscoveredCamera]) -> bool:
    return all(
        not _strong_identities_conflict(left, right)
        for index, left in enumerate(observations)
        for right in observations[index + 1 :]
    )


def _find_matches(
    camera: DiscoveredCamera,
    alias_index: dict[str, list[DiscoveredCamera]],
) -> list[DiscoveredCamera]:
    """Match strong aliases first; use IP only as an unambiguous fallback."""
    strong_matches: list[DiscoveredCamera] = []
    if camera.mac is not None:
        strong_matches.extend(alias_index.get(f"mac:{camera.mac}", []))
    if camera.onvif_epr is not None:
        strong_matches.extend(alias_index.get(f"onvif:{camera.onvif_epr}", []))

    strong_matches = _unique_observations(strong_matches)
    if strong_matches:
        compatible = [
            existing
            for existing in strong_matches
            if not _strong_identities_conflict(existing, camera)
        ]
        if compatible and _compatible_group([*compatible, camera]):
            return compatible
        return []

    ip_matches = _unique_observations(alias_index.get(f"ip:{camera.ip.strip()}", []))
    compatible = [
        existing for existing in ip_matches if not _strong_identities_conflict(existing, camera)
    ]
    if compatible and _compatible_group([*compatible, camera]):
        return compatible
    return []


def _index_observation(
    alias_index: dict[str, list[DiscoveredCamera]],
    camera: DiscoveredCamera,
) -> None:
    for alias in _aliases(camera):
        indexed = alias_index.setdefault(alias, [])
        if all(existing is not camera for existing in indexed):
            indexed.append(camera)


def _merge_observations(
    earlier: DiscoveredCamera,
    later: DiscoveredCamera,
) -> DiscoveredCamera:
    """Keep stable identifiers from either observation and the newest address."""
    return DiscoveredCamera(
        discovery_id=earlier.discovery_id,
        ip=later.ip,
        mac=later.mac or earlier.mac,
        onvif_epr=later.onvif_epr or earlier.onvif_epr,
        onvif_xaddr=later.onvif_xaddr or earlier.onvif_xaddr,
        manufacturer=later.manufacturer or earlier.manufacturer,
        model=later.model or earlier.model,
        open_ports=list(dict.fromkeys([*earlier.open_ports, *later.open_ports])),
        method=later.method,
        requires_credentials=later.requires_credentials,
        source=later.source,
        cloud_provider=later.cloud_provider or earlier.cloud_provider,
        cloud_device_id=later.cloud_device_id or earlier.cloud_device_id,
    )


def discover_onvif(
    wsd_factory: Callable[[], _WSDLike] = _default_wsd,
    neighbor_resolver: Callable[[str], str | None] = resolve_neighbor_mac,
) -> list[DiscoveredCamera]:
    """Probe the LAN for ONVIF cameras. Returns one DiscoveredCamera per unique
    stable identity. Only true ONVIF Network Video Transmitters are returned —
    other WS-Discovery responders (printers, scanners, etc.) are filtered out."""
    from wsdiscovery import QName

    wsd = wsd_factory()
    services: list[Any] = []
    try:
        wsd.start()
        # Scope the probe to ONVIF cameras so most non-cameras don't even answer…
        probe_types = [QName(_ONVIF_NVT_NS, _ONVIF_NVT_LOCAL)]
        for _ in range(2):
            services.extend(wsd.searchServices(types=probe_types))
    finally:
        wsd.stop()

    cameras: list[DiscoveredCamera] = []
    alias_index: dict[str, list[DiscoveredCamera]] = {}
    mac_by_host: dict[str, str | None] = {}
    skipped = 0
    for svc in services:
        # …and defensively drop any responder that doesn't actually advertise the
        # camera type (some devices answer every probe regardless of the filter).
        if not _is_onvif_camera(svc):
            skipped += 1
            continue
        xaddrs = svc.getXAddrs()
        if not xaddrs:
            continue
        xaddr = xaddrs[0]
        host = urlparse(xaddr).hostname
        if host is None:
            continue
        if host not in mac_by_host:
            try:
                mac_by_host[host] = neighbor_resolver(host)
            except Exception:  # noqa: BLE001 — identity falls back to EPR/IP
                mac_by_host[host] = None
        manufacturer, model = _advertised_hardware(svc)
        camera = DiscoveredCamera(
            ip=host,
            mac=mac_by_host[host],
            onvif_epr=_get_epr(svc),
            onvif_xaddr=xaddr,
            manufacturer=manufacturer,
            model=model,
            method=DiscoveryMethod.ONVIF,
            open_ports=[],
        )

        matched_observations = _find_matches(camera, alias_index)
        if not matched_observations:
            cameras.append(camera)
            _index_observation(alias_index, camera)
            continue

        matched_ids = {id(existing) for existing in matched_observations}
        matched = [
            (index, existing)
            for index, existing in enumerate(cameras)
            if id(existing) in matched_ids
        ]
        insert_at = matched[0][0]
        merged = matched[0][1]
        for _, existing in matched[1:]:
            merged = _merge_observations(merged, existing)
        merged = _merge_observations(merged, camera)

        cameras = [existing for existing in cameras if id(existing) not in matched_ids]
        cameras.insert(insert_at, merged)
        for alias, indexed in alias_index.items():
            retained = [existing for existing in indexed if id(existing) not in matched_ids]
            if len(retained) != len(indexed):
                retained.append(merged)
            alias_index[alias] = retained
        _index_observation(alias_index, merged)
    logger.info(
        "ONVIF discovery found %d camera(s); skipped %d non-camera responder(s)",
        len(cameras),
        skipped,
    )
    return cameras

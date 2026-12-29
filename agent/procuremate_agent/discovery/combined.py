"""Best-effort union of ONVIF, subnet RTSP, and cloud discovery.

Observations merge by stable identity aliases rather than only by address.
The result remains a ``list`` for existing callers while carrying the exact
subnet shard coverage RuntimeState needs to distinguish a miss from an
unobserved host.
"""

from __future__ import annotations

from collections.abc import Callable

from procuremate_agent.discovery.cloud_discovery import CloudDiscoveryResult
from procuremate_agent.discovery.identity import camera_aliases, strong_identities_conflict
from procuremate_agent.discovery.models import DiscoveredCamera, DiscoveryMethod
from procuremate_agent.discovery.onvif_discovery import discover_onvif
from procuremate_agent.discovery.subnet_discovery import ScanCoverage, SubnetScanner
from procuremate_agent.util.logging import get_logger

logger = get_logger("agent.discovery.combined")


class CombinedDiscoveryResult(list[DiscoveredCamera]):
    """List-compatible discovery observations plus source coverage metadata."""

    def __init__(
        self,
        cameras: list[DiscoveredCamera],
        *,
        completed_methods: frozenset[DiscoveryMethod],
        subnet_scanned_hosts: frozenset[str] | None,
    ) -> None:
        super().__init__(cameras)
        self.completed_methods = completed_methods
        # ``None`` means a legacy list-returning subnet source completed a full
        # observation. A frozenset means only those exact hosts were observed.
        self.subnet_scanned_hosts = subnet_scanned_hosts


_subnet_scanner = SubnetScanner()


def _scan_subnet() -> ScanCoverage:
    return _subnet_scanner.scan()


def prioritize_subnet_host(host: str) -> bool:
    """Prioritize a validated LAN address in the next shared subnet scan."""
    return _subnet_scanner.prioritize_host(host)


def _none() -> list[DiscoveredCamera]:
    return []


def _aliases(camera: DiscoveredCamera) -> set[str]:
    return set(
        camera_aliases(
            cloud_provider=camera.cloud_provider,
            cloud_device_id=camera.cloud_device_id,
            mac=camera.mac,
            onvif_epr=camera.onvif_epr,
            ip=camera.ip,
        )
    )


def _strong_identities_conflict(
    left: DiscoveredCamera,
    right: DiscoveredCamera,
) -> bool:
    return strong_identities_conflict(list(_aliases(left)), list(_aliases(right)))


def _merge_pair(
    left: DiscoveredCamera,
    right: DiscoveredCamera,
) -> DiscoveredCamera:
    """Merge compatible aliases while preferring the richer ONVIF address."""
    if right.method is DiscoveryMethod.ONVIF and left.method is not DiscoveryMethod.ONVIF:
        preferred, other = right, left
    else:
        preferred, other = left, right

    return DiscoveredCamera(
        discovery_id=preferred.discovery_id,
        ip=preferred.ip,
        mac=preferred.mac or other.mac,
        onvif_epr=preferred.onvif_epr or other.onvif_epr,
        onvif_xaddr=preferred.onvif_xaddr or other.onvif_xaddr,
        manufacturer=preferred.manufacturer or other.manufacturer,
        model=preferred.model or other.model,
        open_ports=list(dict.fromkeys([*preferred.open_ports, *other.open_ports])),
        method=preferred.method,
        requires_credentials=preferred.requires_credentials,
        source=preferred.source,
        cloud_provider=preferred.cloud_provider or other.cloud_provider,
        cloud_device_id=preferred.cloud_device_id or other.cloud_device_id,
    )


def _merge_by_alias(observations: list[DiscoveredCamera]) -> list[DiscoveredCamera]:
    merged: list[DiscoveredCamera] = []
    for observation in observations:
        matches = [
            index
            for index, existing in enumerate(merged)
            if _aliases(existing) & _aliases(observation)
            and not _strong_identities_conflict(existing, observation)
        ]
        if not matches:
            merged.append(observation)
            continue

        candidates = [merged[index] for index in matches]
        candidates.append(observation)
        compatible = all(
            not _strong_identities_conflict(left, right)
            for index, left in enumerate(candidates)
            for right in candidates[index + 1 :]
        )
        if not compatible:
            # A shared weak alias must not collapse conflicting honest devices.
            merged.append(observation)
            continue

        combined = candidates[0]
        for candidate in candidates[1:]:
            combined = _merge_pair(combined, candidate)
        first = matches[0]
        matched = set(matches)
        merged = [existing for index, existing in enumerate(merged) if index not in matched]
        merged.insert(first, combined)
    return merged


SubnetResult = list[DiscoveredCamera] | ScanCoverage
CloudResult = list[DiscoveredCamera] | CloudDiscoveryResult


def discover_cameras(
    onvif: Callable[[], list[DiscoveredCamera]] = discover_onvif,
    subnet: Callable[[], SubnetResult | None] = _scan_subnet,
    cloud: Callable[[], CloudResult] = _none,
) -> CombinedDiscoveryResult:
    """Return identity-deduplicated observations with exact source coverage.

    Each source is best-effort. A failed source is omitted from
    ``completed_methods`` so RuntimeState does not treat that failure as a
    complete missed observation.
    """
    completed: set[DiscoveryMethod] = set()

    onvif_cams: list[DiscoveredCamera] = []
    try:
        onvif_cams = onvif()
        completed.add(DiscoveryMethod.ONVIF)
    except Exception as error:  # noqa: BLE001 — one source must not abort the others
        logger.warning("ONVIF discovery failed: %s", type(error).__name__)

    subnet_cams: list[DiscoveredCamera] = []
    subnet_scanned_hosts: frozenset[str] | None = None
    subnet_skipped = False
    try:
        subnet_result = subnet()
        if subnet_result is None:
            subnet_skipped = True
        else:
            if isinstance(subnet_result, ScanCoverage):
                subnet_cams = list(subnet_result.cameras)
                subnet_scanned_hosts = subnet_result.scanned_hosts
            else:
                subnet_cams = subnet_result
            completed.add(DiscoveryMethod.SUBNET)
    except Exception as error:  # noqa: BLE001
        logger.warning("subnet discovery failed: %s", type(error).__name__)

    cloud_cams: list[DiscoveredCamera] = []
    try:
        cloud_result = cloud()
        cloud_cams = list(cloud_result)
        if not isinstance(cloud_result, CloudDiscoveryResult) or cloud_result.complete:
            completed.add(DiscoveryMethod.CLOUD)
    except Exception as error:  # noqa: BLE001
        logger.warning("cloud discovery failed: %s", type(error).__name__)

    merged = _merge_by_alias([*onvif_cams, *subnet_cams, *cloud_cams])
    logger.info(
        "discovery: %d ONVIF + %s + %d cloud → %d unique camera(s)",
        len(onvif_cams),
        "subnet skipped" if subnet_skipped else f"{len(subnet_cams)} subnet",
        len(cloud_cams),
        len(merged),
    )
    return CombinedDiscoveryResult(
        merged,
        completed_methods=frozenset(completed),
        subnet_scanned_hosts=subnet_scanned_hosts,
    )

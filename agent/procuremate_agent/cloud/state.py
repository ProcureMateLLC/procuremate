"""Connected-camera state store (spec §3.1).

The agent must remember which cameras it connected so each running cycle can
re-resolve the stream, run inference, and post results under the right cloud
``camera_id``. This is a small JSON-file store — no secrets live here (camera
credentials stay in the OS secure store); only the cloud id ↔ local identity
mapping is persisted.
"""

from __future__ import annotations

import json
import math
import os
import re
import tempfile
import threading
from collections.abc import Collection, Mapping
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from urllib.parse import urlsplit

from procuremate_agent.discovery.identity import camera_identity, normalize_epr, normalize_mac
from procuremate_agent.util.logging import get_logger

logger = get_logger("agent.cloud.state")


def normalized_monitoring_box(box: Mapping[str, object]) -> dict[str, float]:
    """Validate a monitoring box and return it with float coordinates.

    One rule for every consumer: ``ConnectedCamera`` applies it on construct
    and restore, and the bridge's ``/connect`` applies it up front so a junk
    box is answered as a 422 about the box — not misrouted into the
    stream-fallback ``ValueError`` handling further down that handler.
    Raises ``ValueError`` with a user-safe message on any violation.
    """
    required = {"x", "y", "width", "height"}
    if set(box) != required:
        raise ValueError("monitoring_box must contain x, y, width, and height")
    try:
        values = {key: float(box[key]) for key in required}  # type: ignore[arg-type]
    except (TypeError, ValueError):
        raise ValueError("monitoring_box coordinates must be numbers") from None
    if (
        not all(math.isfinite(value) for value in values.values())
        or values["x"] < 0
        or values["y"] < 0
        or values["width"] < 0.05
        or values["height"] < 0.05
        or values["x"] + values["width"] > 1
        or values["y"] + values["height"] > 1
    ):
        raise ValueError("monitoring_box must be at least 5% per edge and fit normalized bounds")
    return values


def rtsp_path_has_credentials(path: str) -> bool:
    """Match the shared Helper/web/SQL rule without decoding query names."""
    pathname, _, query = path.partition("?")
    if re.search(
        r"(user(name)?|usr|login|account|pass(word|wd)?|pwd|auth|token|secret)=",
        pathname,
        re.IGNORECASE,
    ):
        return True
    sensitive_names = (
        "auth",
        "token",
        "key",
        "pass",
        "pwd",
        "secret",
        "signature",
        "user",
        "usr",
        "login",
        "account",
        "cred",
    )
    for part in query.split("&"):
        name = part.partition("=")[0].lower()
        if "%" in name or any(fragment in name for fragment in sensitive_names):
            return True
    return False


@dataclass
class ConnectedCamera:
    """A camera the agent has connected: cloud id ↔ local identity.

    Carries enough to re-resolve the stream each inference cycle for any camera
    type: ONVIF (``onvif_xaddr`` + stored creds), subnet RTSP (``ip`` + creds, no
    ONVIF), or vendor-cloud (``cloud_provider`` + ``cloud_device_id``)."""

    camera_id: str
    mac: str | None
    identity_key: str = ""
    onvif_epr: str | None = None
    onvif_xaddr: str | None = None
    ip: str | None = None
    cloud_provider: str | None = None
    cloud_device_id: str | None = None
    rtsp_port: int | None = None
    rtsp_scheme: str | None = None
    rtsp_path: str | None = None
    monitoring_box: dict[str, float] | None = None
    monitoring_access_expires_at: str | None = None
    reassociation_request_id: str | None = None
    # A durable local restriction, never a cloud counting/ownership grant.
    counting_owner: str | None = None

    def __post_init__(self) -> None:
        if self.counting_owner is not None and (
            not isinstance(self.counting_owner, str)
            or not self.counting_owner.strip()
            or self.monitoring_box is not None
        ):
            raise ValueError("view_only cameras require an owner and no monitoring area")
        if self.rtsp_port is not None and (
            isinstance(self.rtsp_port, bool)
            or not isinstance(self.rtsp_port, int)
            or not 1 <= self.rtsp_port <= 65535
        ):
            raise ValueError("rtsp_port must be an integer between 1 and 65535")
        if self.rtsp_scheme is not None and self.rtsp_scheme not in {"rtsp", "rtsps"}:
            raise ValueError("rtsp_scheme must be rtsp or rtsps")
        if self.rtsp_path is not None and (
            not self.rtsp_path.startswith("/")
            or any(character in self.rtsp_path for character in ("#", "@"))
        ):
            raise ValueError("rtsp_path must be an absolute URL path and optional query")
        if self.rtsp_path is not None and rtsp_path_has_credentials(self.rtsp_path):
            raise ValueError("rtsp_path must not contain credentials")
        if self.monitoring_box is not None:
            # Shape/bounds only — deliberately NO whole-frame rejection here.
            # Whole-frame is a setup-boundary rule (PM-450, /connect); cameras
            # deployed before it must keep constructing and restoring.
            self.monitoring_box = normalized_monitoring_box(self.monitoring_box)
        self.mac = normalize_mac(self.mac)
        self.onvif_epr = normalize_epr(self.onvif_epr)
        persisted_identity = self.identity_key.strip()
        if persisted_identity:
            self.identity_key = persisted_identity
        else:
            address = self.ip or _xaddr_host(self.onvif_xaddr)
            self.identity_key = camera_identity(
                cloud_provider=self.cloud_provider,
                cloud_device_id=self.cloud_device_id,
                mac=self.mac,
                onvif_epr=self.onvif_epr,
                ip=address,
            )


def _xaddr_host(xaddr: str | None) -> str | None:
    if not xaddr:
        return None
    return urlsplit(xaddr).hostname


def _optional_string(value: object) -> str | None:
    return str(value) if value is not None and str(value) else None


def same_saved_camera(left: ConnectedCamera, right: ConnectedCamera) -> bool:
    """Match durable identities; an IP alone must not override a known identity."""
    if left.camera_id and left.camera_id == right.camera_id:
        return True
    if (left.mac and right.mac and left.mac != right.mac) or (
        left.onvif_epr and right.onvif_epr and left.onvif_epr != right.onvif_epr
    ):
        return False
    return bool(
        left.identity_key == right.identity_key
        or (left.mac and left.mac == right.mac)
        or (left.onvif_epr and left.onvif_epr == right.onvif_epr)
    )


class ConnectedCameraStore:
    """A JSON-file map of ``camera_id -> ConnectedCamera``.

    Tolerates a missing or corrupt file by starting empty. The parent directory
    is created on write. Keyed by ``camera_id`` so re-connecting a camera updates
    its row in place.
    """

    def __init__(self, path: Path) -> None:
        self._path = path
        self._lock = threading.RLock()
        self._cams: dict[str, ConnectedCamera] = {}
        self._load()

    def _load(self) -> None:
        try:
            raw = json.loads(self._path.read_text(encoding="utf-8"))
        except (FileNotFoundError, ValueError, OSError):
            # Missing or corrupt file → start empty (the store self-heals on write).
            self._cams = {}
            return
        cams: dict[str, ConnectedCamera] = {}
        sanitized: set[str] = set()
        if isinstance(raw, list):
            for item in raw:
                if not isinstance(item, dict):
                    continue
                view_id = item.get("view_only_camera_id")
                camera_id = view_id or item.get("camera_id")
                if not camera_id or (view_id and not item.get("counting_owner")):
                    continue
                saved_path = _optional_string(item.get("rtsp_path"))
                if saved_path is not None and rtsp_path_has_credentials(saved_path):
                    item = {**item, "rtsp_path": None, "rtsp_port": None, "rtsp_scheme": None}
                    sanitized.add(str(camera_id))
                deadline = item.get("monitoring_access_expires_at")
                # None is an unlimited grant; malformed saved values must not
                # turn into None (including the empty string).
                if deadline is not None and not isinstance(deadline, str):
                    deadline = ""
                try:
                    cam = ConnectedCamera(
                        camera_id=str(camera_id),
                        counting_owner=_optional_string(item.get("counting_owner")),
                        reassociation_request_id=_optional_string(
                            item.get("reassociation_request_id")
                        ),
                        identity_key=str(item.get("identity_key") or ""),
                        mac=_optional_string(item.get("mac")),
                        onvif_epr=_optional_string(item.get("onvif_epr")),
                        onvif_xaddr=_optional_string(item.get("onvif_xaddr")),
                        ip=_optional_string(item.get("ip")),
                        cloud_provider=_optional_string(item.get("cloud_provider")),
                        cloud_device_id=_optional_string(item.get("cloud_device_id")),
                        rtsp_port=item.get("rtsp_port"),
                        rtsp_scheme=_optional_string(item.get("rtsp_scheme")),
                        rtsp_path=_optional_string(item.get("rtsp_path")),
                        monitoring_access_expires_at=deadline,
                        monitoring_box=(
                            item.get("monitoring_box")
                            if isinstance(item.get("monitoring_box"), dict)
                            else None
                        ),
                    )
                except (TypeError, ValueError):
                    continue
                # A duplicated old row must not override a persisted restriction.
                previous = cams.get(cam.camera_id)
                if previous is None or previous.counting_owner is None:
                    cams[cam.camera_id] = cam
        self._cams = cams
        if sanitized:
            try:
                self._persist_candidate(cams)
            except OSError:
                # Keep the sanitized map; the next successful camera update
                # persists it along with that update instead of restoring logins.
                logger.warning(
                    "could not rewrite saved camera stream paths; sanitized them in memory, "
                    "the next camera update will retry"
                )
                return
            for camera_id in sorted(sanitized):
                logger.warning(
                    "camera %s: its saved stream path contained a camera login; removed it, "
                    "the stream will be found through ONVIF",
                    camera_id,
                )

    def _persist_candidate(self, cams: dict[str, ConnectedCamera]) -> None:
        """Atomically persist ``cams`` without exposing a partial JSON file."""
        self._path.parent.mkdir(parents=True, exist_ok=True)
        data = []
        for cam in cams.values():
            row = asdict(cam)
            if cam.counting_owner is not None:
                # Older Helpers ignore unknown flags, but skip rows without
                # camera_id. A downgrade must never start this camera counting.
                row["view_only_camera_id"] = row.pop("camera_id")
            else:
                row.pop("counting_owner")
            data.append(row)
        temporary_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=self._path.parent,
                prefix=f".{self._path.name}.",
                suffix=".tmp",
                delete=False,
            ) as temporary:
                temporary_path = Path(temporary.name)
                json.dump(data, temporary, indent=2)
                temporary.flush()
                os.fsync(temporary.fileno())
            os.replace(temporary_path, self._path)
        finally:
            if temporary_path is not None:
                try:
                    temporary_path.unlink(missing_ok=True)
                except OSError:
                    pass

    def upsert(self, cam: ConnectedCamera) -> None:
        """Insert or replace the row for ``cam.camera_id`` and persist."""
        self.upsert_many([cam])

    def upsert_many(self, cameras: list[ConnectedCamera]) -> None:
        """Commit related endpoint changes together, preserving view-only fences."""
        if not cameras:
            return
        with self._lock:
            candidate = dict(self._cams)
            for cam in cameras:
                if cam.counting_owner is None and any(
                    saved.counting_owner is not None and same_saved_camera(saved, cam)
                    for saved in candidate.values()
                ):
                    raise ValueError("view_only cameras cannot become counting cameras")
                if cam.counting_owner is not None:
                    # Fence legacy duplicate IDs for this same hardware in the same
                    # atomic write, including what an older Helper would restore.
                    for saved in candidate.values():
                        if same_saved_camera(saved, cam):
                            candidate[saved.camera_id] = replace(
                                saved, counting_owner=cam.counting_owner, monitoring_box=None
                            )
                candidate[cam.camera_id] = cam
            self._persist_candidate(candidate)
            self._cams = candidate
        for cam in cameras:
            logger.info("recorded connected camera %s", cam.camera_id)

    def all(self, *, include_view_only: bool = False) -> list[ConnectedCamera]:
        """Counting candidates by default; preview restrictions require explicit access."""
        with self._lock:
            cameras = list(self._cams.values())
            if include_view_only:
                return cameras
            views = [cam for cam in cameras if cam.counting_owner is not None]
            return [
                cam for cam in cameras if not any(same_saved_camera(cam, view) for view in views)
            ]

    def get(self, camera_id: str) -> ConnectedCamera | None:
        """The camera for ``camera_id``, or ``None``."""
        with self._lock:
            return self._cams.get(camera_id)

    def remove_view_only(self, camera_ids: Collection[str]) -> list[ConnectedCamera]:
        """Atomically release explicit preview restrictions, never a counting row."""
        with self._lock:
            ids = set(camera_ids)
            if any(key not in self._cams or self._cams[key].counting_owner is None for key in ids):
                raise ValueError("only view_only restrictions can be released")
            removed = [cam for key, cam in self._cams.items() if key in ids]
            candidate = {key: cam for key, cam in self._cams.items() if key not in ids}
            self._persist_candidate(candidate)
            self._cams = candidate
            return removed

    def remove(self, camera_id: str) -> None:
        """Drop ``camera_id`` if present and persist; no-op when absent."""
        with self._lock:
            if camera_id not in self._cams:
                return
            if self._cams[camera_id].counting_owner is not None:
                raise ValueError("view_only restrictions cannot be erased by disconnect")
            candidate = {key: cam for key, cam in self._cams.items() if key != camera_id}
            self._persist_candidate(candidate)
            self._cams = candidate

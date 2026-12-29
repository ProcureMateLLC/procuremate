"""Before/after evidence for camera events, kept ON THIS MACHINE (PM-475).

Nobody can approve or correct a count they cannot see. The pictures the
model compared are the evidence. Today they are stored here, on the facility
machine, retained briefly, and viewed through the helper's own local page
(``/evidence/<request_id>`` on the bridge server) — the cloud entry only
learns a COUNT on the results contract. Moving evidence into the cloud so the
review queue can show it is planned separately (2026-09-24 decision to allow
cloud recognition); until then this store is the only copy.

The store is deliberately dumb about content: callers hand it JPEG bytes that
are exactly what the model looked at. For a cloud reading, these are two of
the clip's cropped views: the watched area plus half its size of context on
each side. A large area can include the whole frame, including people.
Policy about what may be photographed lives with the producer; this module only
persists, serves reads, and forgets on schedule.

Retention is the ticket's "decide up front": :data:`EVIDENCE_RETENTION_DAYS`
of age and :data:`EVIDENCE_MAX_EVENTS` events, whichever bites first, pruned
on every write, on startup, and hourly while idle so imagery cannot quietly
accumulate on a customer's disk.
"""

from __future__ import annotations

import json
import math
import os
import re
import shutil
import tempfile
import threading
import time
from collections.abc import Callable, Sequence
from pathlib import Path

from procuremate_agent.util.logging import get_logger

logger = get_logger("agent.evidence.store")

#: How long an event's evidence is worth keeping. A review decision happens
#: within a shift or two; a week covers a long weekend with margin.
EVIDENCE_RETENTION_DAYS = 7

#: Hard ceiling on stored events, oldest pruned first — bounds disk use even
#: on a site busy enough to outrun the age window.
EVIDENCE_MAX_EVENTS = 400

#: An event can have up to four changed spots (PM-475); more than that is a
#: producer bug, not more evidence.
EVIDENCE_MAX_PAIRS_PER_EVENT = 4

#: Per-image ceiling. Evidence is a region crop, not a frame; anything larger
#: is refused rather than trusted.
EVIDENCE_MAX_IMAGE_BYTES = 2 * 1024 * 1024

#: Directory names come from ``agent_request_id`` (a UUID today). Refuse
#: anything that could not be one rather than sanitizing into collisions.
_SAFE_REQUEST_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")

_JPEG_MAGIC = b"\xff\xd8"

Side = str  # "before" | "after"


def _is_jpeg(data: bytes) -> bool:
    return data.startswith(_JPEG_MAGIC) and 0 < len(data) <= EVIDENCE_MAX_IMAGE_BYTES


def _write_text_atomically(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=path.parent,
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as stream:
            temporary = Path(stream.name)
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


class EvidenceStore:
    """Filesystem store under ``<state_dir>/evidence/<request_id>/``."""

    def __init__(
        self,
        state_dir: Path,
        *,
        clock: Callable[[], float] = time.time,
        scope_provider: Callable[[], str | None] | None = None,
    ) -> None:
        self._root = state_dir / "evidence"
        self._clock = clock
        self._scope_provider = scope_provider
        self._lock = threading.Lock()
        # A helper restart is the natural moment to forget what expired while
        # it was down.
        self.prune()

    def _event_dir(self, request_id: str) -> Path | None:
        if not _SAFE_REQUEST_ID.match(request_id):
            return None
        return self._root / request_id

    def _can_read(self, event_dir: Path) -> bool:
        try:
            if event_dir.stat().st_mtime < self._clock() - EVIDENCE_RETENTION_DAYS * 86400:
                return False
            if self._scope_provider is None:
                return True
            scope = self._scope_provider()
            return bool(scope) and (event_dir / "agent-id").read_text(encoding="utf-8") == scope
        except OSError:
            return False

    def _previous_scopes(self) -> dict[str, float]:
        try:
            raw = json.loads((self._root / "previous-scopes.json").read_text(encoding="utf-8"))
        except (FileNotFoundError, ValueError):
            return {}
        cutoff = self._clock() - EVIDENCE_RETENTION_DAYS * 86400
        scopes: dict[str, float] = {}
        for entry in raw if isinstance(raw, list) else []:
            if not isinstance(entry, dict):
                continue
            scope, remembered_at = entry.get("scope"), entry.get("remembered_at")
            if (
                isinstance(scope, str)
                and scope
                and isinstance(remembered_at, (int, float))
                and not isinstance(remembered_at, bool)
                and math.isfinite(remembered_at)
                and remembered_at >= cutoff
            ):
                scopes[scope] = remembered_at
        return scopes

    def remember_previous_scope(self, scope: str) -> None:
        """Remember a rejected identity; this alone grants access to no pictures."""
        if not scope:
            return
        try:
            with self._lock:
                scopes = self._previous_scopes()
                scopes.setdefault(scope, self._clock())
                _write_text_atomically(
                    self._root / "previous-scopes.json",
                    json.dumps(
                        [
                            {"scope": key, "remembered_at": remembered_at}
                            for key, remembered_at in scopes.items()
                        ]
                    ),
                )
        except OSError:
            logger.warning("could not remember previous evidence scope")

    def adopt_for_grant(self, request_id: str, *, expected_scope: str | None = None) -> bool:
        """Recover one event only after the cloud verified access in the current workspace."""
        event_dir = self._event_dir(request_id)
        if event_dir is None or self._scope_provider is None:
            return False
        try:
            with self._lock:
                current = self._scope_provider()
                if not current or (expected_scope is not None and current != expected_scope):
                    return False
                original = event_dir.stat()
                stamp = (event_dir / "agent-id").read_text(encoding="utf-8")
                if stamp == current:
                    return True
                if (
                    stamp not in self._previous_scopes()
                    or original.st_mtime < self._clock() - EVIDENCE_RETENTION_DAYS * 86400
                ):
                    return False
                try:
                    _write_text_atomically(event_dir / "agent-id", current)
                finally:
                    os.utime(event_dir, ns=(original.st_atime_ns, original.st_mtime_ns))
                logger.info("kept saved evidence for one event after relinking")
                return True
        except OSError:
            logger.warning("could not recover saved evidence after relinking")
            return False

    def record(self, request_id: str, pairs: Sequence[tuple[bytes, bytes]]) -> int:
        """Persist an event's before/after pairs; returns how many were kept.

        Replaces any prior evidence for the same event: the durable outbound
        buffer can replay a result, and its evidence must not stack. Invalid
        input (unsafe id, non-JPEG or oversized bytes) records nothing and
        returns 0 — the result still travels, just without a viewable answer.
        """
        event_dir = self._event_dir(request_id)
        scope = self._scope_provider() if self._scope_provider is not None else None
        if self._scope_provider is not None and not scope:
            return 0
        if event_dir is None:
            logger.warning("evidence refused: unusable request id")
            return 0
        kept = list(pairs[:EVIDENCE_MAX_PAIRS_PER_EVENT])
        if len(pairs) > EVIDENCE_MAX_PAIRS_PER_EVENT:
            logger.warning(
                "evidence for %s capped at %d pairs (%d offered)",
                request_id,
                EVIDENCE_MAX_PAIRS_PER_EVENT,
                len(pairs),
            )
        for before, after in kept:
            if not _is_jpeg(before) or not _is_jpeg(after):
                logger.warning("evidence refused for %s: not a JPEG within limits", request_id)
                return 0
        if not kept:
            return 0

        with self._lock:
            if event_dir.exists():
                shutil.rmtree(event_dir, ignore_errors=True)
            event_dir.mkdir(parents=True, exist_ok=True)
            if scope is not None:
                (event_dir / "agent-id").write_text(scope, encoding="utf-8")
            for index, (before, after) in enumerate(kept):
                (event_dir / f"{index}.before.jpg").write_bytes(before)
                (event_dir / f"{index}.after.jpg").write_bytes(after)
            # Age is judged by the injected clock, so stamp it onto the event
            # directory rather than trusting the filesystem's idea of now.
            moment = self._clock()
            os.utime(event_dir, times=(moment, moment))
        self.prune()
        return len(kept)

    def pair_count(self, request_id: str) -> int:
        event_dir = self._event_dir(request_id)
        if event_dir is None or not self._can_read(event_dir):
            return 0
        count = 0
        while (event_dir / f"{count}.before.jpg").is_file() and (
            event_dir / f"{count}.after.jpg"
        ).is_file():
            count += 1
        return count

    def read(self, request_id: str, index: int, side: Side) -> bytes | None:
        """One image's bytes, or None for anything that does not exist.

        The id gate above doubles as the traversal guard: an unsafe id never
        becomes a path, so a read can never escape the evidence directory.
        """
        if side not in ("before", "after") or index < 0 or index >= EVIDENCE_MAX_PAIRS_PER_EVENT:
            return None
        event_dir = self._event_dir(request_id)
        if event_dir is None or not self._can_read(event_dir):
            return None
        path = event_dir / f"{index}.{side}.jpg"
        try:
            return path.read_bytes()
        except OSError:
            return None

    def prune(self, now: float | None = None) -> None:
        """Drop expired events and enforce the event-count ceiling."""
        moment = self._clock() if now is None else now
        cutoff = moment - EVIDENCE_RETENTION_DAYS * 24 * 3600
        with self._lock:
            try:
                events = [p for p in self._root.iterdir() if p.is_dir()]
            except OSError:
                return
            survivors: list[tuple[float, Path]] = []
            for event_dir in events:
                try:
                    mtime = event_dir.stat().st_mtime
                except OSError:
                    continue
                if mtime < cutoff:
                    shutil.rmtree(event_dir, ignore_errors=True)
                else:
                    survivors.append((mtime, event_dir))
            survivors.sort()  # oldest first
            for _mtime, event_dir in survivors[: max(0, len(survivors) - EVIDENCE_MAX_EVENTS)]:
                shutil.rmtree(event_dir, ignore_errors=True)


def run_prune_loop(store: EvidenceStore, stop: threading.Event, interval_s: float = 3600.0) -> None:
    """Enforce retention on idle cameras and wake immediately for shutdown."""
    while not stop.wait(interval_s):
        try:
            store.prune()
        except OSError:
            logger.warning("could not prune local evidence; will retry")

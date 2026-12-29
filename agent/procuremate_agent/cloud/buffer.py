"""Capped SQLite ring buffer for offline persistence of undelivered cloud POSTs.

``CloudTransport`` journals results here before attempting delivery. The
buffer is bounded by ``capacity``; once full, the **oldest** row is evicted so the
newest result is always preserved (a ring buffer, never unbounded growth).

Usage::

    buf = OfflineBuffer("/var/lib/agent/offline.db", capacity=10_000)
    buf.enqueue("/api/agent/results", payload_dict)
    for item in buf.pending():
        try:
            ...send item...
            buf.remove(item.id)
        except Exception:
            break  # still offline — leave the rest
    buf.close()

A result the transport keeps for a later retry moves to the ``parked`` table
with the cloud's status and code, out of the FIFO queue. The cloud decides at
each delivery, so a refusal that has since been resolved delivers and one
that has not is rescheduled. Parked rows expire after a retention window.
Workspace-wide holds preserve the FIFO and persist their retry deadline in
the existing metadata table.
"""

from __future__ import annotations

import json
import math
import threading
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from procuremate_agent.util.logging import get_logger
from procuremate_agent.util.sqlite import connect_with_heal

_log = get_logger(__name__)

_CREATE_TABLE = """
CREATE TABLE IF NOT EXISTS buffered (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    path       TEXT    NOT NULL,
    payload    TEXT    NOT NULL,
    created_at TEXT    NOT NULL
)
"""

_CREATE_META_TABLE = """
CREATE TABLE IF NOT EXISTS buffer_meta (
    key   TEXT PRIMARY KEY,
    value INTEGER NOT NULL
)
"""

# A parked row keeps its buffered id (AUTOINCREMENT never reuses one), so parked
# rows keep their journal order. Times are wall-clock seconds: they must survive
# a restart.
_CREATE_PARKED_TABLE = """
CREATE TABLE IF NOT EXISTS parked (
    id            INTEGER PRIMARY KEY,
    path          TEXT    NOT NULL,
    payload       TEXT    NOT NULL,
    created_at    TEXT    NOT NULL,
    parked_at     REAL    NOT NULL,
    status        INTEGER NOT NULL,
    code          TEXT    NOT NULL,
    attempts      INTEGER NOT NULL,
    next_retry_at REAL    NOT NULL
)
"""

# Answered 5xx sends per queued row: the head and at most one probe per flush.
_CREATE_SERVER_FAILURES_TABLE = """
CREATE TABLE IF NOT EXISTS server_failures (
    id              INTEGER PRIMARY KEY,
    failures        INTEGER NOT NULL,
    first_failed_at REAL    NOT NULL
)
"""

_CREATE_PARKED_RETRY_INDEX = """
CREATE INDEX IF NOT EXISTS parked_next_retry_at ON parked(next_retry_at)
"""

#: Hourly retry interval; transport shortens the first ordinary 4xx wait.
PARKED_RETRY_S = 60 * 60.0

_DROPPED_TOTAL_KEY = "dropped_total"
_UNREPORTED_DROPPED_KEY = "unreported_dropped"
_FIFO_HOLD_COUNT_KEY = "fifo_hold_count"
_FIFO_HOLD_UNTIL_KEY = "fifo_hold_until"


@dataclass
class BufferedItem:
    """One row from the offline buffer."""

    id: int
    path: str
    payload: dict[str, Any]


@dataclass
class ParkedItem:
    """One result the cloud refused, with its latest answer."""

    id: int
    path: str
    payload: dict[str, Any]
    status: int
    code: str
    attempts: int


class OfflineBuffer:
    """Persistent ring buffer backed by a local SQLite file.

    Parameters
    ----------
    db_path:
        Path to the SQLite database file.  The file is created on first use.
    capacity:
        Maximum number of rows retained.  Inserting beyond this limit evicts the
        oldest rows (lowest ``id``) down to ``capacity`` and logs a warning.
    """

    def __init__(self, db_path: str | Path, capacity: int = 10_000) -> None:
        if capacity <= 0:
            raise ValueError("capacity must be positive")
        self._db_path = str(db_path)
        self._capacity = capacity
        self._lock = threading.Lock()
        self._closed = False
        # Self-heal a corrupt/truncated file rather than crash at startup — an
        # unreadable buffer must not brick the agent into a restart loop.
        self._conn = connect_with_heal(
            self._db_path,
            [
                _CREATE_TABLE,
                _CREATE_META_TABLE,
                _CREATE_PARKED_TABLE,
                _CREATE_SERVER_FAILURES_TABLE,
                _CREATE_PARKED_RETRY_INDEX,
            ],
        )

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    def enqueue(self, path: str, payload: dict[str, Any]) -> int:
        """Persist *payload* for *path* and return the new row id.

        If the buffer now exceeds ``capacity``, the oldest rows are evicted
        down to ``capacity`` and a warning is logged (counts only — no payload
        content logged).
        """
        with self._lock:
            now = datetime.now(tz=UTC).isoformat()
            with self._conn:
                cur = self._conn.execute(
                    "INSERT INTO buffered (path, payload, created_at) VALUES (?, ?, ?)",
                    (path, json.dumps(payload), now),
                )
                if cur.lastrowid is None:
                    raise RuntimeError("SQLite insert did not return a row id")
                new_id = cur.lastrowid

                cur2 = self._conn.execute("SELECT COUNT(*) FROM buffered")
                current: int = cur2.fetchone()[0]
                if current > self._capacity:
                    excess = current - self._capacity
                    self._conn.execute(
                        "DELETE FROM buffered WHERE id IN "
                        "(SELECT id FROM buffered ORDER BY id ASC LIMIT ?)",
                        (excess,),
                    )
                    self._increment_meta_locked(_DROPPED_TOTAL_KEY, excess)
                    self._increment_meta_locked(_UNREPORTED_DROPPED_KEY, excess)

            if current > self._capacity:
                _log.warning(
                    "OfflineBuffer capacity=%d exceeded; dropped %d oldest item(s)",
                    self._capacity,
                    excess,
                )

            return new_id

    def _increment_meta_locked(self, key: str, amount: int) -> None:
        self._conn.execute(
            """
            INSERT INTO buffer_meta (key, value) VALUES (?, ?)
            ON CONFLICT(key) DO UPDATE SET value = value + excluded.value
            """,
            (key, amount),
        )

    def pending(self, limit: int = 100) -> list[BufferedItem]:
        """Return up to *limit* oldest buffered items (oldest-first)."""
        with self._lock:
            cur = self._conn.execute(
                "SELECT id, path, payload FROM buffered ORDER BY id ASC LIMIT ?",
                (limit,),
            )
            return [
                BufferedItem(id=row[0], path=row[1], payload=json.loads(row[2]))
                for row in cur.fetchall()
            ]

    def remove(self, item_id: int) -> None:
        """Delete the row with *item_id* (no-op if already gone)."""
        with self._lock, self._conn:
            self._conn.execute("DELETE FROM buffered WHERE id = ?", (item_id,))
            self._conn.execute("DELETE FROM server_failures WHERE id = ?", (item_id,))

    def record_server_failure(self, item_id: int, now: float) -> tuple[int, float]:
        """Count one answered 5xx for a queued row: ``(failures, first_failed_at)``."""
        with self._lock, self._conn:
            self._conn.execute(
                """
                INSERT INTO server_failures (id, failures, first_failed_at) VALUES (?, 1, ?)
                ON CONFLICT(id) DO UPDATE SET failures = failures + 1
                """,
                (item_id, now),
            )
            row = self._conn.execute(
                "SELECT failures, first_failed_at FROM server_failures WHERE id = ?",
                (item_id,),
            ).fetchone()
            return int(row[0]), float(row[1])

    def park(
        self,
        item_id: int,
        *,
        status: int,
        code: str,
        now: float,
        retry_after_s: float = PARKED_RETRY_S,
    ) -> bool:
        """Move a queued row out of the FIFO into ``parked``.

        Returns ``False`` when the row is already gone (delivered, or evicted
        while it was being sent and so already counted as dropped).
        A new row joins any later retry deadline for the same camera and answer.
        """
        with self._lock, self._conn:
            moved = self._conn.execute(
                """
                INSERT INTO parked
                    (id, path, payload, created_at, parked_at, status, code, attempts,
                     next_retry_at)
                SELECT b.id, b.path, b.payload, b.created_at, ?, ?, ?, 1,
                    MAX(?, COALESCE((
                        SELECT MAX(p.next_retry_at) FROM parked AS p
                        WHERE p.status = ? AND p.code = ?
                          AND CASE WHEN json_type(p.payload, '$.camera_id') = 'text'
                              THEN json_extract(p.payload, '$.camera_id') END
                            IS CASE WHEN json_type(b.payload, '$.camera_id') = 'text'
                              THEN json_extract(b.payload, '$.camera_id') END
                    ), ?))
                FROM buffered AS b WHERE b.id = ?
                """,
                (
                    now,
                    status,
                    code,
                    now + retry_after_s,
                    status,
                    code,
                    now + retry_after_s,
                    item_id,
                ),
            ).rowcount
            self._conn.execute("DELETE FROM buffered WHERE id = ?", (item_id,))
            self._conn.execute("DELETE FROM server_failures WHERE id = ?", (item_id,))
            return moved > 0

    def due_parked(self, now: float, limit: int = 50) -> list[ParkedItem]:
        """Due rows in capture order, regardless of earlier retry attempts."""
        with self._lock:
            cur = self._conn.execute(
                """
                SELECT id, path, payload, status, code, attempts FROM parked
                WHERE next_retry_at <= ? ORDER BY id ASC LIMIT ?
                """,
                (now, limit),
            )
            return [
                ParkedItem(
                    id=row[0],
                    path=row[1],
                    payload=json.loads(row[2]),
                    status=row[3],
                    code=row[4],
                    attempts=row[5],
                )
                for row in cur.fetchall()
            ]

    def due_parked_probe(
        self, *, now: float, status: int, code: str, camera_id: str | None
    ) -> ParkedItem | None:
        """Rotate a second probe only after the oldest row in its cohort refuses."""
        with self._lock:
            row = self._conn.execute(
                """
                SELECT id, path, payload, status, code, attempts FROM parked
                WHERE next_retry_at <= ? AND status = ? AND code = ?
                  AND CASE WHEN json_type(payload, '$.camera_id') = 'text'
                      THEN json_extract(payload, '$.camera_id') END IS ?
                ORDER BY attempts ASC, id ASC LIMIT 1
                """,
                (now, status, code, camera_id),
            ).fetchone()
            if row is None:
                return None
            return ParkedItem(
                id=row[0],
                path=row[1],
                payload=json.loads(row[2]),
                status=row[3],
                code=row[4],
                attempts=row[5],
            )

    def reschedule_parked(
        self, item_id: int, *, status: int, code: str, now: float, retry_after_s: float
    ) -> None:
        """Record another refusal of a parked row and when to offer it next."""
        with self._lock, self._conn:
            self._conn.execute(
                """
                UPDATE parked
                SET status = ?, code = ?, attempts = attempts + 1, next_retry_at = ?
                WHERE id = ?
                """,
                (status, code, now + retry_after_s, item_id),
            )

    def reschedule_parked_matching(
        self, *, status: int, code: str, camera_id: str | None, now: float, retry_after_s: float
    ) -> int:
        """Defer this camera/answer cohort at least one retry; return the number changed.

        Include rows due later in this retry window, preserving any later deadline.
        Unattempted rows keep their attempt count, so the second probe rotates even
        when the oldest row is permanently refused. Deadlines survive a restart.
        """
        with self._lock, self._conn:
            return self._conn.execute(
                """
                UPDATE parked
                SET next_retry_at = ?
                WHERE status = ? AND code = ? AND next_retry_at < ?
                  AND CASE WHEN json_type(payload, '$.camera_id') = 'text'
                      THEN json_extract(payload, '$.camera_id') END IS ?
                """,
                (now + retry_after_s, status, code, now + retry_after_s, camera_id),
            ).rowcount

    def remove_parked(self, item_id: int) -> None:
        """Delete a parked row the cloud has now accepted (no-op if already gone)."""
        with self._lock, self._conn:
            self._conn.execute("DELETE FROM parked WHERE id = ?", (item_id,))

    def expire_parked(self, now: float, *, max_age_s: float, max_rows: int) -> int:
        """Drop rows parked longer than *max_age_s*, then the oldest beyond *max_rows*.

        Returns how many were dropped: results that never reached the cloud.
        Each one is counted in the durable drop counters, like a capacity
        eviction, in the same transaction as the delete.
        """
        with self._lock, self._conn:
            aged = self._conn.execute(
                "DELETE FROM parked WHERE parked_at < ?", (now - max_age_s,)
            ).rowcount
            over = self._conn.execute(
                """
                DELETE FROM parked WHERE id IN (
                    SELECT id FROM parked ORDER BY id DESC LIMIT -1 OFFSET ?
                )
                """,
                (max_rows,),
            ).rowcount
            dropped = aged + over
            if dropped:
                self._increment_meta_locked(_DROPPED_TOTAL_KEY, dropped)
                self._increment_meta_locked(_UNREPORTED_DROPPED_KEY, dropped)
            return dropped

    def parked_count(self) -> int:
        """Count rows retained for retry without changing them or the loss counters."""
        with self._lock:
            return int(self._conn.execute("SELECT COUNT(*) FROM parked").fetchone()[0])

    def parked_counts(self) -> dict[str, int]:
        """How many parked rows hold each cloud code."""
        with self._lock:
            cur = self._conn.execute("SELECT code, COUNT(*) FROM parked GROUP BY code")
            return {str(row[0]): int(row[1]) for row in cur.fetchall()}

    def fifo_hold_until(self) -> int | None:
        """The persisted wall-clock hold deadline, or ``None`` when cleared."""
        with self._lock:
            row = self._conn.execute(
                "SELECT value FROM buffer_meta WHERE key = ?", (_FIFO_HOLD_UNTIL_KEY,)
            ).fetchone()
            return int(row[0]) if row is not None and row[0] else None

    def hold_fifo(self, *, now: float, first_s: float, then_s: float) -> int:
        """Persist a first or repeated workspace hold; return its incremented count."""
        with self._lock, self._conn:
            self._increment_meta_locked(_FIFO_HOLD_COUNT_KEY, 1)
            count = int(
                self._conn.execute(
                    "SELECT value FROM buffer_meta WHERE key = ?", (_FIFO_HOLD_COUNT_KEY,)
                ).fetchone()[0]
            )
            # Integer metadata must not shorten a hold from a fractional clock.
            until = math.ceil(now + (first_s if count == 1 else then_s))
            self._conn.execute(
                """
                INSERT INTO buffer_meta (key, value) VALUES (?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value
                """,
                (_FIFO_HOLD_UNTIL_KEY, until),
            )
            return count

    def clear_fifo_hold(self) -> None:
        """Clear both the hold deadline and retry count after successful delivery."""
        with self._lock, self._conn:
            self._conn.execute(
                """
                INSERT INTO buffer_meta (key, value) VALUES (?, 0), (?, 0)
                ON CONFLICT(key) DO UPDATE SET value = 0
                """,
                (_FIFO_HOLD_COUNT_KEY, _FIFO_HOLD_UNTIL_KEY),
            )

    def count(self) -> int:
        """Return total number of rows currently buffered."""
        with self._lock:
            cur = self._conn.execute("SELECT COUNT(*) FROM buffered")
            result: tuple[int] = cur.fetchone()
            return result[0]

    def drop_counts(self) -> tuple[int, int]:
        """Return ``(dropped_total, unreported_dropped)`` from durable metadata."""
        with self._lock:
            cur = self._conn.execute(
                "SELECT key, value FROM buffer_meta WHERE key IN (?, ?)",
                (_DROPPED_TOTAL_KEY, _UNREPORTED_DROPPED_KEY),
            )
            values = {str(row[0]): int(row[1]) for row in cur.fetchall()}
            return (
                values.get(_DROPPED_TOTAL_KEY, 0),
                values.get(_UNREPORTED_DROPPED_KEY, 0),
            )

    def acknowledge_drops(self, count: int) -> None:
        """Acknowledge exactly *count* reported drops, preserving newer losses."""
        if count < 0:
            raise ValueError("acknowledged drop count must be non-negative")
        if count == 0:
            return
        with self._lock, self._conn:
            self._conn.execute(
                """
                UPDATE buffer_meta
                SET value = MAX(0, value - ?)
                WHERE key = ?
                """,
                (count, _UNREPORTED_DROPPED_KEY),
            )

    def close(self) -> None:
        """Close the SQLite connection once, serialized with every operation."""
        with self._lock:
            if self._closed:
                return
            self._conn.close()
            self._closed = True

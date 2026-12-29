"""Open a SQLite file, self-healing a corrupt / truncated database.

A power loss mid-write, a truncated file, or a half-created DB makes
``sqlite3.connect(...).execute(<DDL>)`` raise ``sqlite3.DatabaseError``. In the
agent that happens inside store constructors built at startup — *before* the
bridge/worker threads start and outside any handler — so an unreadable file
would propagate out of ``main()`` and brick the process into a service
restart-loop against the same bad file (a permanent, silent outage in a
packaged background build).

The persisted contents here are recoverable *runtime* state (the offline POST
buffer, pending inference evidence), never a source of truth. So discarding and
recreating a corrupt file is the safe trade: lose the buffer, keep a live agent
— matching the row-level self-heal the JSON stores already do.
"""

from __future__ import annotations

import sqlite3
from collections.abc import Sequence
from pathlib import Path

from procuremate_agent.util.logging import get_logger

_log = get_logger(__name__)


def connect_with_heal(db_path: str, ddl: Sequence[str]) -> sqlite3.Connection:
    """Connect to ``db_path`` and run each statement in ``ddl``.

    On ``sqlite3.DatabaseError`` (corrupt/unreadable file) the file is deleted
    and recreated once. A second failure is unrecoverable (e.g. an unwritable
    directory) and propagates.
    """

    def _open() -> sqlite3.Connection:
        conn = sqlite3.connect(db_path, check_same_thread=False)
        try:
            for statement in ddl:
                conn.execute(statement)
            conn.commit()
        except sqlite3.DatabaseError:
            # Release the file handle before propagating — otherwise on Windows
            # the open connection keeps a lock and the corrupt file can't be
            # unlinked ("being used by another process").
            conn.close()
            raise
        return conn

    try:
        return _open()
    except sqlite3.DatabaseError as exc:
        _log.error("sqlite db unreadable at %s (%s); recreating it", db_path, exc)
        if db_path != ":memory:":
            try:
                Path(db_path).unlink(missing_ok=True)
            except OSError as unlink_exc:
                _log.error("could not remove corrupt db %s: %s", db_path, unlink_exc)
        return _open()

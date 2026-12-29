"""Tests for connect_with_heal (util/sqlite.py) and the stores that use it —
a corrupt/truncated DB file must self-heal, not crash the agent at startup."""

from __future__ import annotations

from pathlib import Path

from procuremate_agent.cloud.buffer import OfflineBuffer
from procuremate_agent.util.sqlite import connect_with_heal

_DDL = ["CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)"]


def _corrupt(path: Path) -> None:
    """Leave a non-SQLite file where a database is expected (truncated write /
    power loss). ``sqlite3`` raises ``DatabaseError`` on first use of this."""
    path.write_bytes(b"this is definitely not a sqlite database\x00\xff" * 16)


class TestConnectWithHeal:
    def test_creates_schema_on_a_fresh_path(self, tmp_path: Path) -> None:
        conn = connect_with_heal(str(tmp_path / "fresh.db"), _DDL)
        conn.execute("INSERT INTO t (v) VALUES ('x')")
        conn.commit()
        assert conn.execute("SELECT COUNT(*) FROM t").fetchone()[0] == 1
        conn.close()

    def test_recreates_a_corrupt_file(self, tmp_path: Path) -> None:
        db = tmp_path / "corrupt.db"
        _corrupt(db)
        # Without the heal this raises sqlite3.DatabaseError.
        conn = connect_with_heal(str(db), _DDL)
        assert conn.execute("SELECT COUNT(*) FROM t").fetchone()[0] == 0
        conn.close()

    def test_supports_in_memory(self) -> None:
        conn = connect_with_heal(":memory:", _DDL)
        conn.close()


class TestStoresRecoverFromCorruption:
    def test_offline_buffer_survives_a_corrupt_file(self, tmp_path: Path) -> None:
        db = tmp_path / "buf.db"
        _corrupt(db)
        buf = OfflineBuffer(db)  # must not raise — a bricked agent is the bug
        row_id = buf.enqueue("/api/agent/results", {"camera_id": "cam-1"})
        assert [i.id for i in buf.pending()] == [row_id]
        buf.close()

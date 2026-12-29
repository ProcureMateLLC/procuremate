"""Tests for the capped SQLite offline buffer (cloud/buffer.py)."""

from __future__ import annotations

import logging
import re
import sqlite3
import threading
from pathlib import Path

import pytest

from procuremate_agent.cloud.buffer import BufferedItem, OfflineBuffer


class TestBasicOperations:
    def test_enqueue_then_pending_returns_item(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        row_id = buf.enqueue("/api/agent/results", {"camera_id": "cam-1"})
        items = buf.pending()
        assert len(items) == 1
        assert items[0].id == row_id
        assert items[0].path == "/api/agent/results"
        assert items[0].payload == {"camera_id": "cam-1"}
        buf.close()

    def test_remove_deletes_item(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        row_id = buf.enqueue("/api/agent/results", {"x": 1})
        buf.remove(row_id)
        assert buf.pending() == []
        buf.close()

    def test_count_tracks_correctly(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        assert buf.count() == 0
        buf.enqueue("/api/agent/results", {"a": 1})
        assert buf.count() == 1
        buf.enqueue("/api/agent/results", {"b": 2})
        assert buf.count() == 2
        items = buf.pending()
        buf.remove(items[0].id)
        assert buf.count() == 1
        buf.close()

    def test_buffered_item_is_dataclass(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        row_id = buf.enqueue("/path", {"k": "v"})
        item = buf.pending()[0]
        assert isinstance(item, BufferedItem)
        assert item.id == row_id
        assert item.path == "/path"
        assert item.payload == {"k": "v"}
        buf.close()


class TestOrdering:
    def test_pending_is_oldest_first(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        id1 = buf.enqueue("/path", {"order": 1})
        id2 = buf.enqueue("/path", {"order": 2})
        id3 = buf.enqueue("/path", {"order": 3})
        items = buf.pending()
        assert [i.id for i in items] == [id1, id2, id3]
        buf.close()

    def test_pending_limit_respected(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        for i in range(10):
            buf.enqueue("/path", {"i": i})
        items = buf.pending(limit=3)
        assert len(items) == 3
        # Should be the three oldest (lowest IDs)
        assert items[0].payload["i"] == 0
        assert items[2].payload["i"] == 2
        buf.close()


class TestRingBuffer:
    def test_ring_with_capacity_3_enqueue_5_keeps_3_newest(
        self, tmp_path: Path, caplog: pytest.LogCaptureFixture
    ) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db", capacity=3)
        with caplog.at_level(logging.WARNING):
            for i in range(5):
                buf.enqueue("/path", {"order": i})
        # Total must be capped at 3
        assert buf.count() == 3
        # The 3 newest remain (order 2, 3, 4)
        items = buf.pending(limit=10)
        payloads = [it.payload["order"] for it in items]
        assert payloads == [2, 3, 4]
        buf.close()

    def test_ring_drop_logs_warning(self, tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db", capacity=2)
        with caplog.at_level(logging.WARNING):
            for i in range(5):
                buf.enqueue("/path", {"i": i})
        # There must be at least one warning about dropped items
        warning_texts = [r.message for r in caplog.records if r.levelno >= logging.WARNING]
        assert any("drop" in t.lower() or "dropped" in t.lower() for t in warning_texts)
        buf.close()

    def test_ring_never_exceeds_capacity(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db", capacity=5)
        for i in range(20):
            buf.enqueue("/path", {"i": i})
        assert buf.count() == 5
        buf.close()

    def test_eviction_increments_durable_drop_counts(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db", capacity=2)
        for i in range(5):
            buf.enqueue("/path", {"i": i})

        assert buf.drop_counts() == (3, 3)
        buf.close()

    def test_acknowledge_only_consumes_reported_unreported_drops(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db", capacity=1)
        for i in range(4):
            buf.enqueue("/path", {"i": i})

        buf.acknowledge_drops(2)

        assert buf.drop_counts() == (3, 1)
        buf.close()

    @pytest.mark.parametrize("capacity", [0, -1])
    def test_capacity_must_be_positive(self, tmp_path: Path, capacity: int) -> None:
        with pytest.raises(ValueError, match="capacity must be positive"):
            OfflineBuffer(tmp_path / "buf.db", capacity=capacity)


class TestPersistence:
    def test_survives_close_and_reopen(self, tmp_path: Path) -> None:
        db_path = tmp_path / "persist.db"
        buf = OfflineBuffer(db_path)
        row_id = buf.enqueue("/api/agent/results", {"camera_id": "cam-persist"})
        buf.close()

        buf2 = OfflineBuffer(db_path)
        items = buf2.pending()
        assert len(items) == 1
        assert items[0].id == row_id
        assert items[0].payload == {"camera_id": "cam-persist"}
        buf2.close()

    def test_remove_persists_across_reopen(self, tmp_path: Path) -> None:
        db_path = tmp_path / "persist2.db"
        buf = OfflineBuffer(db_path)
        row_id = buf.enqueue("/path", {"x": 1})
        buf.remove(row_id)
        buf.close()

        buf2 = OfflineBuffer(db_path)
        assert buf2.pending() == []
        buf2.close()

    def test_drop_counts_survive_close_and_reopen(self, tmp_path: Path) -> None:
        db_path = tmp_path / "drop-counts.db"
        buf = OfflineBuffer(db_path, capacity=1)
        for i in range(4):
            buf.enqueue("/path", {"i": i})
        buf.close()

        reopened = OfflineBuffer(db_path, capacity=1)
        assert reopened.drop_counts() == (3, 3)
        reopened.close()

    def test_close_is_idempotent_and_serialized_with_buffer_operations(
        self, tmp_path: Path
    ) -> None:
        buf = OfflineBuffer(tmp_path / "close.db")
        operation_started = threading.Event()
        allow_operation_to_finish = threading.Event()

        with buf._lock:
            thread = threading.Thread(
                target=lambda: (
                    operation_started.set(),
                    buf.count(),
                    allow_operation_to_finish.set(),
                )
            )
            thread.start()
            assert operation_started.wait(timeout=1)

        assert allow_operation_to_finish.wait(timeout=1)
        thread.join(timeout=1)
        buf.close()
        buf.close()


class TestParkedResults:
    """A result the cloud refused is set aside with the cloud's answer, never deleted."""

    def test_a_parked_row_leaves_the_queue_and_keeps_its_payload(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        refused = buf.enqueue("/api/agent/results", {"camera_id": "cam-1"})
        kept = buf.enqueue("/api/agent/results", {"camera_id": "cam-2"})

        assert buf.park(refused, status=409, code="monitoring_config_changed", now=100.0)

        assert [item.id for item in buf.pending()] == [kept]
        assert buf.count() == 1
        [parked] = buf.due_parked(now=100.0 + 3600.0)
        assert parked.id == refused
        assert parked.payload == {"camera_id": "cam-1"}
        assert (parked.status, parked.code, parked.attempts) == (
            409,
            "monitoring_config_changed",
            1,
        )
        buf.close()

    def test_a_parked_row_is_not_due_before_its_retry_time(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        row = buf.enqueue("/api/agent/results", {"camera_id": "cam-1"})
        buf.park(row, status=403, code="plan_required", now=100.0, retry_after_s=60.0)

        assert buf.due_parked(now=159.0) == []
        assert [item.id for item in buf.due_parked(now=160.0)] == [row]
        buf.close()

    def test_due_parked_rows_come_oldest_first(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        rows = [buf.enqueue("/api/agent/results", {"i": i}) for i in range(3)]
        for row in reversed(rows):
            buf.park(row, status=404, code="camera_not_found", now=0.0, retry_after_s=0.0)

        assert [item.id for item in buf.due_parked(now=1.0)] == rows
        assert [item.id for item in buf.due_parked(now=1.0, limit=2)] == rows[:2]
        buf.close()

    def test_retry_attempts_do_not_reorder_recovered_rows(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "order.db")
        rows = [buf.enqueue("/api/agent/results", {"camera_id": "a"}) for _ in range(3)]
        for row in rows:
            buf.park(row, status=404, code="camera_not_found", now=0, retry_after_s=0)
        buf.reschedule_parked(rows[0], status=404, code="camera_not_found", now=0, retry_after_s=0)

        assert [item.id for item in buf.due_parked(now=1)] == rows
        buf.close()

    def test_second_probe_is_least_attempted_due_row_in_exact_camera_cohort(
        self, tmp_path: Path
    ) -> None:
        buf = OfflineBuffer(tmp_path / "probe.db")
        for camera_id, status, code in (
            ("b", 404, "camera_not_found"),
            ("a", 403, "camera_not_found"),
            ("a", 404, "camera_not_owned"),
        ):
            row = buf.enqueue("/api/agent/results", {"camera_id": camera_id})
            buf.park(row, status=status, code=code, now=0, retry_after_s=0)
        rows = [buf.enqueue("/api/agent/results", {"camera_id": "a"}) for _ in range(3)]
        for row in rows:
            buf.park(row, status=404, code="camera_not_found", now=0, retry_after_s=0)
        buf.reschedule_parked(rows[0], status=404, code="camera_not_found", now=0, retry_after_s=0)
        future = buf.enqueue("/api/agent/results", {"camera_id": "a"})
        buf.park(future, status=404, code="camera_not_found", now=0, retry_after_s=100)

        probe = buf.due_parked_probe(now=1, status=404, code="camera_not_found", camera_id="a")
        assert probe is not None
        assert probe.id == rows[1]
        assert (
            buf.due_parked_probe(now=1, status=404, code="camera_not_found", camera_id=None) is None
        )
        buf.close()

    def test_parking_a_row_that_is_gone_does_nothing(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        row = buf.enqueue("/api/agent/results", {"camera_id": "cam-1"})
        buf.remove(row)

        assert not buf.park(row, status=409, code="monitoring_config_changed", now=0.0)
        assert buf.parked_counts() == {}
        buf.close()

    def test_parked_counts_group_by_the_cloud_code(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        for code in ("plan_required", "monitoring_config_changed", "plan_required"):
            row = buf.enqueue("/api/agent/results", {"code": code})
            buf.park(row, status=403, code=code, now=0.0)

        assert buf.parked_counts() == {"plan_required": 2, "monitoring_config_changed": 1}
        buf.close()

    def test_a_refused_retry_is_rescheduled_with_the_new_answer(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        row = buf.enqueue("/api/agent/results", {"camera_id": "cam-1"})
        buf.park(row, status=403, code="plan_required", now=0.0, retry_after_s=0.0)

        buf.reschedule_parked(
            row, status=409, code="monitoring_config_changed", now=10.0, retry_after_s=50.0
        )

        assert buf.due_parked(now=59.0) == []
        [parked] = buf.due_parked(now=60.0)
        assert (parked.status, parked.code, parked.attempts) == (
            409,
            "monitoring_config_changed",
            2,
        )
        assert buf.parked_counts() == {"monitoring_config_changed": 1}
        buf.close()

    def test_a_delivered_parked_row_is_removed(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        row = buf.enqueue("/api/agent/results", {"camera_id": "cam-1"})
        buf.park(row, status=404, code="camera_not_found", now=0.0, retry_after_s=0.0)

        buf.remove_parked(row)

        assert buf.due_parked(now=1.0) == []
        assert buf.parked_counts() == {}
        buf.close()

    def test_expire_drops_rows_parked_too_long_and_beyond_the_cap(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        old = buf.enqueue("/api/agent/results", {"i": "old"})
        buf.park(old, status=409, code="monitoring_config_changed", now=0.0)
        rows = [buf.enqueue("/api/agent/results", {"i": i}) for i in range(3)]
        for row in rows:
            buf.park(row, status=403, code="plan_required", now=500.0, retry_after_s=0.0)

        assert buf.expire_parked(now=1000.0, max_age_s=600.0, max_rows=2) == 2

        assert [item.id for item in buf.due_parked(now=1000.0)] == rows[1:]
        buf.close()

    def test_expired_parked_rows_count_as_durable_drops(self, tmp_path: Path) -> None:
        db_path = tmp_path / "buf.db"
        buf = OfflineBuffer(db_path)
        for i in range(3):
            row = buf.enqueue("/api/agent/results", {"i": i})
            buf.park(row, status=403, code="plan_required", now=0.0)
        assert buf.drop_counts() == (0, 0)

        assert buf.expire_parked(now=100.0, max_age_s=600.0, max_rows=1) == 2

        # Like a capacity eviction: counted in the same transaction as the delete.
        assert buf.drop_counts() == (2, 2)
        buf.close()
        reopened = OfflineBuffer(db_path)
        assert reopened.drop_counts() == (2, 2)
        reopened.acknowledge_drops(2)
        assert reopened.drop_counts() == (2, 0)
        assert reopened.expire_parked(now=100.0, max_age_s=600.0, max_rows=1) == 0
        assert reopened.drop_counts() == (2, 0)
        reopened.close()

    def test_parked_count_preserves_rows_and_loss_counts(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        row = buf.enqueue("/api/agent/results", {"x": 1})
        buf.park(row, status=403, code="plan_required", now=0.0)

        assert buf.parked_count() == 1
        assert buf.parked_count() == 1
        assert buf.parked_counts() == {"plan_required": 1}
        assert [item.id for item in buf.due_parked(now=1e12)] == [row]
        assert buf.drop_counts() == (0, 0)
        buf.remove_parked(row)
        assert buf.parked_count() == 0
        assert buf.drop_counts() == (0, 0)
        buf.close()

    def test_parked_rows_survive_close_and_reopen(self, tmp_path: Path) -> None:
        db_path = tmp_path / "parked.db"
        buf = OfflineBuffer(db_path)
        row = buf.enqueue("/api/agent/results", {"camera_id": "cam-1"})
        buf.park(row, status=403, code="plan_required", now=0.0, retry_after_s=0.0)
        buf.close()

        reopened = OfflineBuffer(db_path)
        assert [item.id for item in reopened.due_parked(now=1.0)] == [row]
        assert reopened.pending() == []
        reopened.close()


class TestServerFailureStrikes:
    """Answered 5xx sends on the head row, so one bad row cannot block the queue forever."""

    def test_strikes_accumulate_from_the_first_failure(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        row = buf.enqueue("/api/agent/results", {"camera_id": "cam-1"})

        assert buf.record_server_failure(row, now=10.0) == (1, 10.0)
        assert buf.record_server_failure(row, now=20.0) == (2, 10.0)
        buf.close()

    def test_delivery_and_parking_clear_strikes(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        delivered = buf.enqueue("/api/agent/results", {"i": 1})
        parked = buf.enqueue("/api/agent/results", {"i": 2})
        buf.record_server_failure(delivered, now=1.0)
        buf.record_server_failure(parked, now=1.0)

        buf.remove(delivered)
        buf.park(parked, status=500, code="server_error", now=2.0)
        buf.remove_parked(parked)

        # Row ids are never reused, so a fresh row starts with no strikes either way.
        fresh = buf.enqueue("/api/agent/results", {"i": 3})
        assert buf.record_server_failure(fresh, now=3.0) == (1, 3.0)
        buf.close()
        conn = sqlite3.connect(tmp_path / "buf.db")
        try:
            [(rows,)] = conn.execute("SELECT COUNT(*) FROM server_failures").fetchall()
        finally:
            conn.close()
        assert rows == 1


class TestParkedRetryCohorts:
    def test_all_rows_with_the_original_status_and_code_share_the_retry_window(
        self, tmp_path: Path
    ) -> None:
        buf = OfflineBuffer(tmp_path / "cohorts.db")
        cohort = [buf.enqueue("/api/agent/results", {"i": i}) for i in range(100)]
        for row in cohort:
            buf.park(row, status=404, code="camera_not_found", now=0, retry_after_s=0)
        other_status = buf.enqueue("/api/agent/results", {"i": "other-status"})
        buf.park(other_status, status=403, code="camera_not_found", now=0, retry_after_s=0)
        other_code = buf.enqueue("/api/agent/results", {"i": "other-code"})
        buf.park(other_code, status=404, code="other_refusal", now=0, retry_after_s=0)
        new_answer = buf.enqueue("/api/agent/results", {"i": "new-answer"})
        buf.park(new_answer, status=503, code="catalog_config_unavailable", now=0, retry_after_s=0)
        future = buf.enqueue("/api/agent/results", {"i": "future"})
        buf.park(future, status=404, code="camera_not_found", now=0, retry_after_s=100)

        # Update the attempted row first, then defer its original stored cohort.
        buf.reschedule_parked(
            cohort[0], status=503, code="catalog_config_unavailable", now=10, retry_after_s=3600
        )
        assert (
            buf.reschedule_parked_matching(
                status=404, code="camera_not_found", camera_id=None, now=10, retry_after_s=3600
            )
            == 100
        )
        assert [row.id for row in buf.due_parked(now=10)] == [other_status, other_code, new_answer]
        assert all(row.attempts == 1 for row in buf.due_parked(now=10))
        assert (
            buf.reschedule_parked_matching(
                status=404, code="camera_not_found", camera_id=None, now=10, retry_after_s=3600
            )
            == 0
        )
        assert [row.id for row in buf.due_parked(now=100)] == [
            other_status,
            other_code,
            new_answer,
        ]

        due = {row.id: row for row in buf.due_parked(now=3610, limit=200)}
        assert (due[cohort[0]].status, due[cohort[0]].code) == (503, "catalog_config_unavailable")
        assert due[cohort[0]].attempts == 2
        assert all(due[row].attempts == 1 for row in cohort[1:])
        assert all(
            (due[row].status, due[row].code) == (404, "camera_not_found") for row in cohort[1:]
        )
        assert due[future].attempts == 1
        assert buf.drop_counts() == (0, 0)
        buf.close()

    @pytest.mark.parametrize(
        "existing_camera,new_camera,joins",
        [
            ("a", "a", True),
            ("a", "b", False),
            ("a", None, False),
            (None, 7, True),
            (7, False, True),
        ],
    )
    def test_new_rows_share_deadlines_only_with_the_same_normalized_camera(
        self, tmp_path: Path, existing_camera: object, new_camera: object, joins: bool
    ) -> None:
        buf = OfflineBuffer(tmp_path / "new-cohort-row.db")
        old = buf.enqueue("/api/agent/results", {"camera_id": existing_camera})
        buf.park(old, status=404, code="camera_not_found", now=0, retry_after_s=3600)
        new = buf.enqueue("/api/agent/results", {"camera_id": new_camera})
        buf.park(new, status=404, code="camera_not_found", now=60, retry_after_s=600)

        assert [row.id for row in buf.due_parked(now=660)] == ([] if joins else [new])
        assert [row.id for row in buf.due_parked(now=3600)] == [old, new]
        buf.close()

    def test_default_retry_batch_is_fifty_oldest_rows(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "batch.db")
        rows = [buf.enqueue("/api/agent/results", {"i": i}) for i in range(55)]
        for row in reversed(rows):
            buf.park(row, status=404, code="camera_not_found", now=0, retry_after_s=0)
        assert [item.id for item in buf.due_parked(now=1)] == rows[:50]
        assert [item.id for item in buf.due_parked(now=1, limit=55)] == rows
        buf.close()


class TestFifoHold:
    def test_integer_deadline_never_shortens_a_hold_from_a_fractional_clock(
        self, tmp_path: Path
    ) -> None:
        buf = OfflineBuffer(tmp_path / "fractional-hold.db")
        assert buf.hold_fifo(now=100.25, first_s=600, then_s=3600) == 1
        assert buf.fifo_hold_until() == 701
        buf.close()

    def test_hold_count_and_deadline_survive_restart_and_clear_together(
        self, tmp_path: Path
    ) -> None:
        path = tmp_path / "hold.db"
        buf = OfflineBuffer(path)
        row = buf.enqueue("/api/agent/results", {"i": "waiting"})
        assert buf.fifo_hold_until() is None
        assert buf.hold_fifo(now=100, first_s=600, then_s=3600) == 1
        assert buf.fifo_hold_until() == 700
        buf.close()

        reopened = OfflineBuffer(path)
        assert reopened.fifo_hold_until() == 700
        assert reopened.hold_fifo(now=700, first_s=600, then_s=3600) == 2
        assert reopened.fifo_hold_until() == 4300
        assert [item.id for item in reopened.pending()] == [row]
        assert reopened.drop_counts() == (0, 0)
        reopened.clear_fifo_hold()
        assert reopened.fifo_hold_until() is None
        reopened.close()

        cleared = OfflineBuffer(path)
        assert cleared.fifo_hold_until() is None
        assert cleared.hold_fifo(now=5000, first_s=600, then_s=3600) == 1
        assert cleared.fifo_hold_until() == 5600
        cleared.clear_fifo_hold()
        cleared.clear_fifo_hold()
        assert cleared.fifo_hold_until() is None
        assert [item.id for item in cleared.pending()] == [row]
        assert cleared.drop_counts() == (0, 0)
        cleared.close()


class TestSchemaUpgrade:
    @pytest.mark.parametrize("with_parked_tables", [False, True])
    def test_existing_rows_and_drop_counters_survive_additive_upgrade(
        self, tmp_path: Path, with_parked_tables: bool
    ) -> None:
        path = tmp_path / "existing.db"
        conn = sqlite3.connect(path)
        with conn:
            conn.executescript("""
                CREATE TABLE buffered (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    path TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL
                );
                CREATE TABLE buffer_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
                INSERT INTO buffer_meta VALUES ('dropped_total', 9), ('unreported_dropped', 4);
                INSERT INTO buffered VALUES
                    (1, '/api/agent/results', '{"i": 1}', '2026-10-18T00:00:00Z'),
                    (2, '/api/agent/results', '{"i": 2}', '2026-10-18T00:01:00Z');
            """)
            if with_parked_tables:
                conn.executescript("""
                    CREATE TABLE parked (
                        id INTEGER PRIMARY KEY, path TEXT NOT NULL, payload TEXT NOT NULL,
                        created_at TEXT NOT NULL, parked_at REAL NOT NULL, status INTEGER NOT NULL,
                        code TEXT NOT NULL, attempts INTEGER NOT NULL, next_retry_at REAL NOT NULL
                    );
                    CREATE TABLE server_failures (
                        id INTEGER PRIMARY KEY, failures INTEGER NOT NULL,
                        first_failed_at REAL NOT NULL
                    );
                    INSERT INTO parked VALUES
                        (3, '/api/agent/results', '{"i": 3}', '2026-10-18T00:02:00Z', 100,
                         404, 'camera_not_found', 2, 200);
                    INSERT INTO server_failures VALUES (1, 3, 100);
                """)
        conn.close()

        buf = OfflineBuffer(path)
        assert [(row.id, row.payload) for row in buf.pending()] == [(1, {"i": 1}), (2, {"i": 2})]
        assert buf.drop_counts() == (9, 4)
        assert buf.fifo_hold_until() is None
        assert buf.parked_count() == int(with_parked_tables)
        if with_parked_tables:
            [parked] = buf.due_parked(now=200)
            assert (parked.id, parked.payload, parked.status, parked.code, parked.attempts) == (
                3,
                {"i": 3},
                404,
                "camera_not_found",
                2,
            )
            assert buf.record_server_failure(1, now=300) == (4, 100)
        buf.close()

        conn = sqlite3.connect(path)
        try:
            assert conn.execute("SELECT created_at FROM buffered ORDER BY id").fetchall() == [
                ("2026-10-18T00:00:00Z",),
                ("2026-10-18T00:01:00Z",),
            ]
            indexed_columns = [
                column[2]
                for index in conn.execute("PRAGMA index_list(parked)").fetchall()
                for column in conn.execute(
                    "SELECT * FROM pragma_index_info(?)", (index[1],)
                ).fetchall()
            ]
            assert "next_retry_at" in indexed_columns
        finally:
            conn.close()

    def test_initialization_uses_only_additive_guarded_ddl(
        self, tmp_path: Path, monkeypatch
    ) -> None:
        from procuremate_agent.cloud import buffer as buffer_module

        original = buffer_module.connect_with_heal
        statements: list[str] = []

        def checked_connect(path, ddl):
            statements.extend(ddl)
            assert all(
                re.match(
                    r"^CREATE (?:TABLE|INDEX) IF NOT EXISTS\s", statement.strip(), re.IGNORECASE
                )
                for statement in ddl
            )
            return original(path, ddl)

        monkeypatch.setattr(buffer_module, "connect_with_heal", checked_connect)
        buf = OfflineBuffer(tmp_path / "ddl.db")
        buf.close()
        assert any(
            re.match(r"^CREATE INDEX IF NOT EXISTS\s", statement.strip(), re.IGNORECASE)
            for statement in statements
        )

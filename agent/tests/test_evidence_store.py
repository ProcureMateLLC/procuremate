from __future__ import annotations

import json
import threading
from pathlib import Path

import pytest

from procuremate_agent.evidence.store import (
    EVIDENCE_MAX_EVENTS,
    EVIDENCE_MAX_PAIRS_PER_EVENT,
    EVIDENCE_RETENTION_DAYS,
    EvidenceStore,
    run_prune_loop,
)

# A minimal but genuine JPEG: SOI + EOI markers around a little padding. The
# store validates magic bytes, not decodability — it never decodes.
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 64 + b"\xff\xd9"


def _store(tmp_path: Path, *, now: float = 1_000_000.0) -> tuple[EvidenceStore, list[float]]:
    clock = [now]
    return EvidenceStore(tmp_path, clock=lambda: clock[0]), clock


def test_record_and_read_round_trip(tmp_path: Path) -> None:
    store, _clock = _store(tmp_path)

    recorded = store.record("req-1", [(JPEG, JPEG), (JPEG + b"x", JPEG + b"y")])

    assert recorded == 2
    assert store.pair_count("req-1") == 2
    assert store.read("req-1", 0, "before") == JPEG
    assert store.read("req-1", 1, "after") == JPEG + b"y"
    # Out of range / unknown event reads answer None, never raise.
    assert store.read("req-1", 5, "before") is None
    assert store.read("nope", 0, "after") is None
    assert store.pair_count("nope") == 0


def test_caps_pairs_per_event(tmp_path: Path) -> None:
    """An event can have up to four changed spots (PM-475); anything past the
    cap is dropped with the count saying what was kept."""
    store, _clock = _store(tmp_path)

    recorded = store.record("req-1", [(JPEG, JPEG)] * (EVIDENCE_MAX_PAIRS_PER_EVENT + 3))

    assert recorded == EVIDENCE_MAX_PAIRS_PER_EVENT
    assert store.pair_count("req-1") == EVIDENCE_MAX_PAIRS_PER_EVENT


def test_rejects_non_jpeg_and_oversized_bytes(tmp_path: Path) -> None:
    store, _clock = _store(tmp_path)

    assert store.record("req-1", [(b"not a jpeg", JPEG)]) == 0
    assert store.record("req-2", [(JPEG, b"\xff\xd8" + b"\x00" * (3 * 1024 * 1024))]) == 0
    assert store.pair_count("req-1") == 0
    assert store.pair_count("req-2") == 0


def test_rejects_unsafe_request_ids(tmp_path: Path) -> None:
    """The id becomes a directory name; anything that could traverse is refused
    outright rather than sanitized into a collision."""
    store, _clock = _store(tmp_path)

    for bad in ("../etc", "a/b", "a\\b", "", "x" * 200, "id with spaces"):
        assert store.record(bad, [(JPEG, JPEG)]) == 0
        assert store.pair_count(bad) == 0
    assert list(tmp_path.glob("evidence/*")) == []


def test_prunes_by_age(tmp_path: Path) -> None:
    store, clock = _store(tmp_path)
    store.record("old", [(JPEG, JPEG)])

    clock[0] += (EVIDENCE_RETENTION_DAYS * 24 * 3600) + 60
    store.record("fresh", [(JPEG, JPEG)])

    assert store.pair_count("old") == 0
    assert store.pair_count("fresh") == 1


def test_prunes_oldest_events_past_the_count_cap(tmp_path: Path) -> None:
    store, clock = _store(tmp_path)
    for n in range(EVIDENCE_MAX_EVENTS + 5):
        clock[0] += 1.0
        store.record(f"req-{n}", [(JPEG, JPEG)])

    assert store.pair_count("req-0") == 0
    assert store.pair_count(f"req-{EVIDENCE_MAX_EVENTS + 4}") == 1
    kept = [p for p in (tmp_path / "evidence").iterdir() if p.is_dir()]
    assert len(kept) == EVIDENCE_MAX_EVENTS


def test_re_recording_an_event_replaces_it(tmp_path: Path) -> None:
    """The durable buffer can replay a result; its evidence must not stack."""
    store, _clock = _store(tmp_path)
    store.record("req-1", [(JPEG, JPEG), (JPEG, JPEG)])

    recorded = store.record("req-1", [(JPEG + b"2", JPEG + b"2")])

    assert recorded == 1
    assert store.pair_count("req-1") == 1
    assert store.read("req-1", 0, "before") == JPEG + b"2"


def test_startup_prune_clears_expired_events(tmp_path: Path) -> None:
    store, clock = _store(tmp_path)
    store.record("stale", [(JPEG, JPEG)])
    clock[0] += (EVIDENCE_RETENTION_DAYS * 24 * 3600) + 60

    # A fresh store over the same directory (helper restart) prunes on init.
    reopened = EvidenceStore(tmp_path, clock=lambda: clock[0])

    assert reopened.pair_count("stale") == 0
    assert not (tmp_path / "evidence" / "stale").exists()


def test_read_never_escapes_the_evidence_dir(tmp_path: Path) -> None:
    store, _clock = _store(tmp_path)
    (tmp_path / "secret.txt").write_bytes(b"keychain")

    assert store.read("..", 0, "before") is None
    assert store.pair_count("..") == 0


@pytest.mark.parametrize("side", ["before", "after"])
def test_sides_are_stored_separately(tmp_path: Path, side: str) -> None:
    store, _clock = _store(tmp_path)
    store.record("req-1", [(JPEG + b"B", JPEG + b"A")])

    expected = JPEG + (b"B" if side == "before" else b"A")
    assert store.read("req-1", 0, side) == expected


class _PruneTicks(threading.Event):
    def __init__(self, ticks: int) -> None:
        super().__init__()
        self.ticks = ticks
        self.waits: list[float | None] = []

    def wait(self, timeout: float | None = None) -> bool:
        self.waits.append(timeout)
        if self.ticks == 0:
            self.set()
            return True
        self.ticks -= 1
        return False


def test_idle_prune_removes_expired_evidence_without_another_record(tmp_path: Path) -> None:
    store, clock = _store(tmp_path)
    store.record("old", [(JPEG, JPEG)])
    clock[0] += 6 * 86400
    store.record("fresh", [(JPEG, JPEG)])
    clock[0] += 2 * 86400
    assert (tmp_path / "evidence/old").exists()
    stop = _PruneTicks(1)
    run_prune_loop(store, stop)
    assert not (tmp_path / "evidence/old").exists()
    assert store.read("fresh", 0, "before") == JPEG
    assert stop.waits == [3600.0, 3600.0]
    assert stop.is_set()


def test_prune_loop_retries_after_disk_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    store, _clock = _store(tmp_path)
    calls = []

    def prune() -> None:
        calls.append(True)
        if len(calls) == 1:
            raise OSError("disk busy")

    monkeypatch.setattr(store, "prune", prune)
    run_prune_loop(store, _PruneTicks(2), interval_s=30)
    assert len(calls) == 2
    assert "could not prune local evidence; will retry" in caplog.text


def test_prune_loop_exits_immediately_when_stopped(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store, _clock = _store(tmp_path)
    calls = []
    monkeypatch.setattr(store, "prune", lambda: calls.append(True))
    stop = threading.Event()
    stop.set()
    run_prune_loop(store, stop)
    assert calls == []


def test_previous_evidence_scopes_persist_dedupe_and_expire(tmp_path: Path) -> None:
    store, clock = _store(tmp_path)
    store.remember_previous_scope("")
    path = tmp_path / "evidence/previous-scopes.json"
    assert not path.exists()
    store.remember_previous_scope("old")
    clock[0] += 60
    store.remember_previous_scope("old")
    assert json.loads(path.read_text()) == [{"scope": "old", "remembered_at": 1_000_000.0}]
    store.prune()
    assert path.exists()
    clock[0] += EVIDENCE_RETENTION_DAYS * 86400
    restarted = EvidenceStore(tmp_path, clock=lambda: clock[0])
    restarted.remember_previous_scope("next")
    assert json.loads(path.read_text()) == [{"scope": "next", "remembered_at": clock[0]}]


def test_event_grant_adopts_only_remembered_scope_without_extending_retention(
    tmp_path: Path,
) -> None:
    scope = ["old"]
    clock = [1_000_000.0]
    store = EvidenceStore(tmp_path, clock=lambda: clock[0], scope_provider=lambda: scope[0])
    store.record("event", [(JPEG, JPEG)])
    store.record("other", [(JPEG, JPEG)])
    store.remember_previous_scope("old")
    age = (tmp_path / "evidence/event").stat().st_mtime_ns
    scope[0] = "new"
    restarted = EvidenceStore(tmp_path, clock=lambda: clock[0], scope_provider=lambda: scope[0])
    assert restarted.pair_count("event") == 0
    assert restarted.adopt_for_grant("event") is True
    assert restarted.pair_count("event") == 1
    assert restarted.read("event", 0, "before") == JPEG
    assert (tmp_path / "evidence/event/agent-id").read_text() == "new"
    assert (tmp_path / "evidence/event").stat().st_mtime_ns == age
    assert restarted.pair_count("other") == 0
    assert (tmp_path / "evidence/other/agent-id").read_text() == "old"


@pytest.mark.parametrize(
    "reason",
    ["unknown", "expired", "expired-scope", "expired-event", "no-provider", "empty", "unsafe"],
)
def test_event_grant_cannot_adopt_unrelated_or_expired_scope(tmp_path: Path, reason: str) -> None:
    scope = ["old"]
    clock = [1_000_000.0]
    store = EvidenceStore(tmp_path, clock=lambda: clock[0], scope_provider=lambda: scope[0])
    store.record("event", [(JPEG, JPEG)])
    if reason != "unknown":
        store.remember_previous_scope("old")
    if reason == "expired-scope":
        clock[0] += EVIDENCE_RETENTION_DAYS * 86400 + 1
        store.record("event", [(JPEG, JPEG)])
    if reason == "expired-event":
        clock[0] += EVIDENCE_RETENTION_DAYS * 86400 + 1
        store.remember_previous_scope("old")
    scope[0] = "new"
    if reason == "expired":
        clock[0] += EVIDENCE_RETENTION_DAYS * 86400 + 1
    if reason == "no-provider":
        store = EvidenceStore(tmp_path, clock=lambda: clock[0])
    if reason == "empty":
        scope[0] = ""
    request_id = "../event" if reason == "unsafe" else "event"
    assert store.adopt_for_grant(request_id) is False
    assert (tmp_path / "evidence/event/agent-id").read_text() == "old"


def test_current_evidence_scope_needs_no_stamp_write(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = EvidenceStore(tmp_path, scope_provider=lambda: "current")
    store.record("event", [(JPEG, JPEG)])

    def no_write(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("already-current grant must not rewrite its stamp")

    monkeypatch.setattr(Path, "write_text", no_write)
    monkeypatch.setattr("procuremate_agent.evidence.store.os.replace", no_write)
    assert store.adopt_for_grant("event") is True


def test_scope_write_failure_keeps_old_metadata_and_never_raises(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    store, _clock = _store(tmp_path)
    store.remember_previous_scope("old")

    def unavailable(*_args: object) -> None:
        raise OSError("disk unavailable")

    monkeypatch.setattr("procuremate_agent.evidence.store.os.replace", unavailable)
    store.remember_previous_scope("new")
    path = tmp_path / "evidence/previous-scopes.json"
    assert json.loads(path.read_text())[0]["scope"] == "old"
    assert len(json.loads(path.read_text())) == 1
    assert "could not remember previous evidence scope" in caplog.text
    assert list(path.parent.glob("*.tmp")) == []


def test_event_grant_from_an_earlier_workspace_cannot_stamp_current_scope(tmp_path: Path) -> None:
    scope = ["old"]
    store = EvidenceStore(tmp_path, scope_provider=lambda: scope[0])
    store.record("event", [(JPEG, JPEG)])
    store.remember_previous_scope("old")
    scope[0] = "different-workspace"
    assert store.adopt_for_grant("event", expected_scope="grant-workspace") is False
    assert (tmp_path / "evidence/event/agent-id").read_text() == "old"


def test_failed_event_adoption_keeps_old_stamp_and_age(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    scope = ["old"]
    store = EvidenceStore(tmp_path, scope_provider=lambda: scope[0])
    store.record("event", [(JPEG, JPEG)])
    store.remember_previous_scope("old")
    age = (tmp_path / "evidence/event").stat().st_mtime_ns
    scope[0] = "new"

    def unavailable(*_args: object) -> None:
        raise OSError("disk unavailable")

    monkeypatch.setattr("procuremate_agent.evidence.store.os.replace", unavailable)
    assert store.adopt_for_grant("event") is False
    assert (tmp_path / "evidence/event/agent-id").read_text() == "old"
    assert (tmp_path / "evidence/event").stat().st_mtime_ns == age
    assert "could not recover saved evidence after relinking" in caplog.text

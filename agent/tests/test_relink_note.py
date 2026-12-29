from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from procuremate_agent.relink_note import (
    REASON_CLOUD_REJECTED,
    REASON_WORKSPACE_SWITCH,
    RelinkNote,
    RelinkNoteStore,
    describe_when,
    relink_copy,
)

_NOW = datetime(2026, 8, 21, 12, 30, tzinfo=UTC)


def test_note_requires_a_known_reason_and_a_timezone() -> None:
    with pytest.raises(ValueError):
        RelinkNote(reason="because", at="2026-08-20T13:48:12+00:00")
    with pytest.raises(ValueError):
        RelinkNote(reason=REASON_CLOUD_REJECTED, at="2026-08-20T13:48:12")


def test_store_round_trips_and_clears(tmp_path: Path) -> None:
    store = RelinkNoteStore(tmp_path / "relink.json")
    assert store.read() is None

    note = RelinkNote(
        reason=REASON_CLOUD_REJECTED,
        at="2026-08-20T13:48:12+00:00",
        previous_agent_id="48cdd842-eaea-420e-8f40-02cd3a625100",
    )
    store.write(note)
    assert store.read() == note
    assert not list(tmp_path.glob(".relink.json.*.tmp"))

    store.clear()
    assert store.read() is None
    store.clear()  # idempotent


def test_store_tolerates_corrupt_or_foreign_content(tmp_path: Path) -> None:
    path = tmp_path / "relink.json"
    store = RelinkNoteStore(path)
    path.write_text("{not json", encoding="utf-8")
    assert store.read() is None
    path.write_text('{"reason": "mystery", "at": "2026-08-20T13:48:12+00:00"}', encoding="utf-8")
    assert store.read() is None
    path.write_text('["list"]', encoding="utf-8")
    assert store.read() is None


@pytest.mark.parametrize(
    ("at", "expected"),
    [
        (_NOW - timedelta(seconds=20), "just now"),
        (_NOW - timedelta(minutes=1), "1 minute ago"),
        (_NOW - timedelta(minutes=12), "12 minutes ago"),
        (_NOW - timedelta(hours=3), "3 hours ago"),
        (_NOW - timedelta(hours=23), "23 hours ago"),
        (_NOW - timedelta(hours=26, minutes=42), "yesterday at 9:48 AM"),
        (_NOW - timedelta(days=3), "on Aug 18 at 12:30 PM"),
    ],
)
def test_describe_when_reads_like_a_person_said_it(at: datetime, expected: str) -> None:
    assert describe_when(at.isoformat(), now=_NOW, local_tz=UTC) == expected


def test_cloud_rejection_copy_names_what_happened_and_what_is_safe() -> None:
    note = RelinkNote(reason=REASON_CLOUD_REJECTED, at=(_NOW - timedelta(hours=2)).isoformat())
    headline, detail = relink_copy(note, now=_NOW, local_tz=UTC)
    assert "stopped trusting this helper" in headline
    assert "link it again" in headline
    assert "2 hours ago" in detail
    assert "Revoke helper" in detail
    assert "still on this computer" in detail
    assert "setup link" in detail
    assert "code" not in detail.lower()


def test_workspace_switch_copy_is_not_an_alarm() -> None:
    note = RelinkNote(reason=REASON_WORKSPACE_SWITCH, at=(_NOW - timedelta(minutes=5)).isoformat())
    headline, detail = relink_copy(note, now=_NOW, local_tz=UTC)
    assert headline == "Link this helper to its new workspace"
    assert "You chose to switch" in detail
    assert "5 minutes ago" in detail
    assert "finished sending all queued camera evidence before it switched" in detail
    assert "pending results are still" not in detail
    assert "stopped trusting" not in detail

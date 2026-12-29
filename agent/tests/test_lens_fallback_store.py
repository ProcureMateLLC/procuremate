"""The toward-lens fallback resumes after a Helper restart, for the same scene only."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.lens_fallback import HOUR_S, LensFallback, LensFallbackConfig
from procuremate_agent.inference.lens_fallback_store import (
    LensFallbackState,
    LensFallbackStore,
    PersistentLensFallback,
)

CAMERA = "11111111-1111-4111-8111-111111111111"
ROOM = "22222222-2222-4222-8222-222222222222"
BOX = NormalizedBox(0.38, 0.48, 0.23, 0.32)
SMALL = LensFallbackConfig(window=4, engage_held=3, release_held=1, hourly_reads=2)


class Clock:
    def __init__(self, now: float = 1_000_000.0) -> None:
        self.now = now

    def __call__(self) -> float:
        return self.now


def _kept(
    store: LensFallbackStore, config: LensFallbackConfig = SMALL, *, now: float = 0.0
) -> PersistentLensFallback:
    """What a restarted Helper builds for the camera: the kept state, saving each change."""
    restored = store.load(CAMERA, ROOM, BOX, config)
    return PersistentLensFallback(
        config,
        restored=restored,
        now=now,
        on_change=lambda state: store.save(CAMERA, ROOM, BOX, config, state),
    )


def test_a_restart_resumes_an_engaged_fallback_instead_of_dropping_reaches(
    tmp_path: Path,
) -> None:
    store = LensFallbackStore(tmp_path / "lens", clock=Clock())
    before = _kept(store)
    assert [before.decide(True, t=float(t)) for t in range(4)] == [
        "held",
        "held",
        "held",
        "sent",
    ]
    assert before.engaged

    after = _kept(store, now=10.0)
    assert after.engaged
    # A cold fallback would drop this reach as held to the lens.
    assert after.decide(True, t=11.0) == "sent"
    assert LensFallback(SMALL).decide(True, t=11.0) == "held"


def test_a_partly_judged_window_carries_over(tmp_path: Path) -> None:
    store = LensFallbackStore(tmp_path / "lens", clock=Clock())
    before = _kept(store)
    assert [before.decide(True, t=float(t)) for t in range(2)] == ["held", "held"]

    after = _kept(store, now=5.0)
    assert not after.engaged
    assert [after.decide(True, t=6.0), after.decide(True, t=7.0)] == ["held", "sent"]


def test_reads_spent_before_a_restart_still_count_against_the_hour(tmp_path: Path) -> None:
    clock = Clock()
    store = LensFallbackStore(tmp_path / "lens", clock=clock)
    before = _kept(store)
    decisions = [before.decide(True, t=float(t)) for t in range(5)]
    assert decisions == ["held", "held", "held", "sent", "sent"]

    clock.now += 60.0
    after = _kept(store, now=500.0)
    assert after.decide(True, t=501.0) == "capped"

    clock.now += HOUR_S
    later = _kept(store, now=9_000.0)
    assert later.decide(True, t=9_001.0) == "sent"


def test_a_send_time_ahead_of_the_wall_clock_counts_as_now(tmp_path: Path) -> None:
    clock = Clock()
    store = LensFallbackStore(tmp_path / "lens", clock=clock)
    store.save(
        CAMERA, ROOM, BOX, SMALL, LensFallbackState((True,) * 4, True, sent_ago_s=(0.0, 0.0))
    )
    clock.now -= 600.0  # the wall clock was set back
    restored = store.load(CAMERA, ROOM, BOX, SMALL)
    assert restored is not None and restored.sent_ago_s == (0.0, 0.0)


@pytest.mark.parametrize(
    "camera_id, room_id, box, config",
    [
        (CAMERA, "33333333-3333-4333-8333-333333333333", BOX, SMALL),
        (CAMERA, ROOM, NormalizedBox(0.1, 0.1, 0.5, 0.5), SMALL),
        (CAMERA, ROOM, BOX, LensFallbackConfig()),
    ],
    ids=["another room", "a redrawn area", "other settings"],
)
def test_state_judged_under_another_scene_is_deleted(
    tmp_path: Path,
    camera_id: str,
    room_id: str,
    box: NormalizedBox,
    config: LensFallbackConfig,
) -> None:
    store = LensFallbackStore(tmp_path / "lens", clock=Clock())
    store.save(CAMERA, ROOM, BOX, SMALL, LensFallbackState((True,) * 4, True, ()))
    assert store.load(camera_id, room_id, box, config) is None
    assert list((tmp_path / "lens").iterdir()) == []


@pytest.mark.parametrize(
    "content",
    [
        "{not json",
        json.dumps({"version": 2}),
        json.dumps([1, 2]),
    ],
)
def test_a_damaged_file_starts_cold_and_is_deleted(tmp_path: Path, content: str) -> None:
    directory = tmp_path / "lens"
    directory.mkdir()
    (directory / f"{CAMERA}.json").write_text(content, encoding="utf-8")
    store = LensFallbackStore(directory, clock=Clock())
    assert store.load(CAMERA, ROOM, BOX, SMALL) is None
    assert list(directory.iterdir()) == []


@pytest.mark.parametrize(
    "field, value",
    [
        ("recent", [True] * 5),
        ("recent", [1, 0, 1]),
        ("engaged", "yes"),
        ("sent_at", [1.0, 2.0, 3.0]),
        ("sent_at", ["soon"]),
        ("sent_at", [True]),
    ],
)
def test_a_tampered_state_starts_cold(tmp_path: Path, field: str, value: object) -> None:
    directory = tmp_path / "lens"
    store = LensFallbackStore(directory, clock=Clock())
    store.save(CAMERA, ROOM, BOX, SMALL, LensFallbackState((True,) * 4, True, ()))
    path = directory / f"{CAMERA}.json"
    document = json.loads(path.read_text(encoding="utf-8"))
    document[field] = value
    path.write_text(json.dumps(document), encoding="utf-8")
    assert store.load(CAMERA, ROOM, BOX, SMALL) is None
    assert not path.exists()


def test_the_file_holds_only_answers_and_times(tmp_path: Path) -> None:
    store = LensFallbackStore(tmp_path / "lens", clock=Clock())
    store.save(CAMERA, ROOM, BOX, SMALL, LensFallbackState((True, False), False, (5.0,)))
    document = json.loads((tmp_path / "lens" / f"{CAMERA}.json").read_text(encoding="utf-8"))
    assert set(document) == {
        "version",
        "camera_id",
        "room_id",
        "box",
        "config",
        "recent",
        "engaged",
        "sent_at",
        "saved_at",
    }
    assert document["recent"] == [True, False]


def test_an_unsafe_camera_id_is_never_a_file_name(tmp_path: Path) -> None:
    directory = tmp_path / "lens"
    store = LensFallbackStore(directory, clock=Clock())
    store.save("../escape", ROOM, BOX, SMALL, LensFallbackState((), False, ()))
    assert not directory.exists()
    assert store.load("../escape", ROOM, BOX, SMALL) is None


def test_keep_only_deletes_other_cameras_and_strays(tmp_path: Path) -> None:
    directory = tmp_path / "lens"
    store = LensFallbackStore(directory, clock=Clock())
    other = "44444444-4444-4444-8444-444444444444"
    for camera_id in (CAMERA, other):
        store.save(camera_id, ROOM, BOX, SMALL, LensFallbackState((), False, ()))
    (directory / ".stray.tmp").write_text("", encoding="utf-8")
    (directory / "notes.txt").write_text("", encoding="utf-8")
    store.keep_only([CAMERA])
    assert sorted(entry.name for entry in directory.iterdir()) == [f"{CAMERA}.json", "notes.txt"]
    store.keep_only(())
    assert [entry.name for entry in directory.iterdir()] == ["notes.txt"]

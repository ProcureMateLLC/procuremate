from __future__ import annotations

from dataclasses import replace
from pathlib import Path

import cv2
import numpy as np
import pytest

from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.scene_check import (
    SceneCheck,
    SceneCheckConfig,
    SceneReference,
    SceneReferenceStore,
)

AREA = NormalizedBox(0.38, 0.48, 0.23, 0.32)


def scene() -> np.ndarray:
    rng = np.random.default_rng(42)
    blocks = rng.integers(20, 230, (36, 64, 3), dtype=np.uint8)
    return cv2.resize(blocks, (1280, 720), interpolation=cv2.INTER_NEAREST)


def learned(frame: np.ndarray) -> SceneCheck:
    check = SceneCheck(AREA)
    for index in range(15):
        step = check.observe(frame, index * 4.0, quiet=True)
        assert step.state == ("steady" if index == 14 else "learning")
        assert not step.checked
    return check


@pytest.mark.parametrize(
    "changes",
    [
        {"learn_samples": 0},
        {"signature_width": 1},
        {"learn_every_s": 0},
        {"check_every_s": float("nan")},
        {"min_response": 2},
        {"moved_checks": 0},
        {"steady_checks": 0},
        {"unclear_checks": 0},
        {"steady_area_share": 0.3},
    ],
)
def test_invalid_scene_configuration_is_rejected(changes) -> None:
    with pytest.raises(ValueError):
        replace(SceneCheckConfig(), **changes)


def test_learning_samples_only_due_quiet_frames(monkeypatch: pytest.MonkeyPatch) -> None:
    frame = scene()
    check = SceneCheck(AREA)
    signatures = []
    original = check._signature

    def counted(image):
        signatures.append(True)
        return original(image)

    monkeypatch.setattr(check, "_signature", counted)
    for index in range(57):
        check.observe(frame, float(index), quiet=index != 4)
    assert len(signatures) == 14
    assert check.report()["state"] == "learning"
    assert check.observe(frame, 57.0, quiet=True).state == "steady"
    assert len(signatures) == 15
    for stamp in (58.0, 100.0, 116.9):
        assert not check.observe(frame, stamp, quiet=True).checked
    assert len(signatures) == 15
    assert not check.observe(frame, 117.0, quiet=False).checked
    assert check.observe(frame, 118.0, quiet=True).checked
    assert len(signatures) == 16


def test_lighting_noise_and_repeated_checks_do_not_move_or_mutate_reference() -> None:
    frame = scene()
    check = learned(frame)
    reference = check._reference.copy()
    noise = np.random.default_rng(11).normal(0, 3, frame.shape)
    dim = np.clip(frame.astype(float) * 0.6 + noise, 0, 255).astype(np.uint8)
    for index in range(1, 15):
        step = check.observe(dim, 56 + index * 60, quiet=True)
        assert step.checked and step.state == "steady" and not step.changed
    np.testing.assert_array_equal(check._reference, reference)


def test_move_requires_ten_matching_checks_and_recovers_after_three() -> None:
    frame = scene()
    check = learned(frame)
    moved = np.roll(frame, round(frame.shape[1] * 0.12), axis=1)
    for index in range(1, 11):
        step = check.observe(moved, 56 + index * 60, quiet=True)
        assert step.checked
        assert step.state == ("moved" if index == 10 else "steady")
        assert step.changed is (index == 10)
    assert check.report()["shift_x"] == pytest.approx(0.52, abs=0.04)
    for index in range(1, 4):
        step = check.observe(frame, 656 + index * 60, quiet=True)
        assert step.state == ("steady" if index == 3 else "moved")
    assert step.changed


def test_darkness_becomes_unclear_and_requires_three_clear_checks_to_recover() -> None:
    frame = scene()
    check = learned(frame)
    for index in range(1, 31):
        step = check.observe(np.zeros_like(frame), 56 + index * 60, quiet=True)
        assert step.state == ("unclear" if index == 30 else "steady")
    for index in range(1, 4):
        step = check.observe(frame, 1856 + index * 60, quiet=True)
        assert step.state == ("steady" if index == 3 else "unclear")


def test_inconsistent_shifts_never_confirm_a_move() -> None:
    frame = scene()
    check = learned(frame)
    for index in range(1, 25):
        shifted = np.roll(frame, 150 if index % 2 else -150, axis=1)
        assert check.observe(shifted, 56 + index * 60, quiet=True).state == "steady"


def test_aspect_change_relearns_and_stored_arrays_are_only_small_signatures() -> None:
    frame = scene()
    check = learned(frame)
    assert check._learning == []
    assert check._reference.shape == (54, 96)
    assert check.observe(frame[:, :1000], 60, quiet=False).state == "learning"
    assert check._reference is None
    assert check._learning == []
    check.observe(frame[:, :1000], 61, quiet=True)
    assert len(check._learning) == 1
    assert check._learning[0].shape == (69, 96)


def test_unclear_check_breaks_consecutive_steady_recovery() -> None:
    frame = scene()
    check = learned(frame)
    moved = np.roll(frame, 150, axis=1)
    for index in range(1, 11):
        check.observe(moved, 56 + index * 60, quiet=True)
    assert check.observe(frame, 716, quiet=True).state == "moved"
    assert check.observe(np.zeros_like(frame), 776, quiet=True).state == "moved"
    assert check.observe(frame, 836, quiet=True).state == "moved"
    assert check.observe(frame, 896, quiet=True).state == "moved"
    assert check.observe(frame, 956, quiet=True).state == "steady"


def test_small_aspect_changes_compare_to_learned_reference_without_shape_drift() -> None:
    frame = scene()
    check = learned(frame)
    assert check.observe(frame[:, :1275], 116, quiet=True).state == "steady"
    assert check.observe(frame[:, :1270], 176, quiet=True).state == "steady"
    assert check.observe(frame[:, :1265], 236, quiet=True).state == "learning"


CAMERA_ID = "11111111-1111-4111-8111-111111111111"


def test_learning_hands_its_reference_over_once_as_a_small_float16_outline() -> None:
    frame = scene()
    kept: list[SceneReference] = []
    check = SceneCheck(AREA, on_learned=kept.append)
    for index in range(30):
        check.observe(frame, index * 4.0, quiet=True)
    assert len(kept) == 1
    assert kept[0].signature.dtype == np.float16
    assert kept[0].signature.shape == (54, 96)
    assert kept[0].aspect == pytest.approx(1280 / 720)
    assert SceneCheck(AREA).export_reference() is None


def test_a_kept_reference_gives_the_same_verdicts_as_the_learned_one() -> None:
    frame = scene()
    original = learned(frame)
    reference = original.export_reference()
    assert reference is not None
    restored = SceneCheck.from_reference(AREA, reference)
    assert restored.report()["state"] == "steady"
    moved = np.roll(frame, round(frame.shape[1] * 0.12), axis=1)
    for stamp, image in [(56 + i * 60, moved) for i in range(1, 11)] + [
        (656 + i * 60, frame) for i in range(1, 4)
    ]:
        a = original.observe(image, stamp, quiet=True)
        b = restored.observe(image, stamp, quiet=True)
        assert (a.checked, a.state, a.changed) == (b.checked, b.state, b.changed)
        if stamp == 656:
            assert b.state == "moved"
            assert restored.report()["shift_x"] == pytest.approx(
                original.report()["shift_x"], abs=0.02
            )
    assert restored.report()["state"] == "steady"


@pytest.mark.parametrize(
    "signature,aspect",
    [
        (np.zeros((54, 95), np.float16), 1280 / 720),
        (np.zeros((54, 96), np.float16), 4 / 3),
        (np.full((54, 96), np.inf, np.float16), 1280 / 720),
        (np.zeros((54, 96), np.float16), 0.0),
        (np.zeros((54, 96), np.float16), float("nan")),
    ],
)
def test_a_reference_that_does_not_fit_the_check_is_refused(
    signature: np.ndarray, aspect: float
) -> None:
    with pytest.raises(ValueError):
        SceneCheck.from_reference(AREA, SceneReference(aspect, signature))


def _saved(tmp_path: Path) -> tuple[SceneReferenceStore, Path, SceneReference]:
    store = SceneReferenceStore(tmp_path / "scene")
    reference = learned(scene()).export_reference()
    assert reference is not None
    store.save(CAMERA_ID, "room", AREA, reference)
    return store, tmp_path / "scene" / f"{CAMERA_ID}.npz", reference


def test_the_store_keeps_an_outline_and_nothing_else(tmp_path: Path) -> None:
    store, path, reference = _saved(tmp_path)
    assert [entry.name for entry in path.parent.iterdir()] == [path.name]
    with np.load(path, allow_pickle=False) as data:
        assert set(data.files) == {
            "camera_id",
            "room_id",
            "box",
            "aspect",
            "created_at",
            "signature",
        }
        assert data["signature"].dtype == np.float16
        assert data["signature"].size == 54 * 96
    kept = store.load(CAMERA_ID, "room", AREA)
    assert kept is not None
    np.testing.assert_array_equal(kept.signature, reference.signature)
    assert kept.aspect == reference.aspect


@pytest.mark.parametrize(
    "room,box",
    [("room", NormalizedBox(0.1, 0.1, 0.5, 0.5)), ("kitchen", AREA)],
)
def test_an_outline_for_another_room_or_area_is_ignored_and_deleted(
    tmp_path: Path, room: str, box: NormalizedBox
) -> None:
    store, path, _reference = _saved(tmp_path)
    assert store.load(CAMERA_ID, room, box) is None
    assert not path.exists()


@pytest.mark.parametrize("content", [b"", b"not an outline", b"PK broken"])
def test_a_damaged_outline_is_deleted_so_the_check_learns_again(
    tmp_path: Path, content: bytes
) -> None:
    store, path, _reference = _saved(tmp_path)
    path.write_bytes(content)
    assert store.load(CAMERA_ID, "room", AREA) is None
    assert not path.exists()


def test_keep_only_deletes_other_cameras_and_stray_temporaries(tmp_path: Path) -> None:
    store, path, reference = _saved(tmp_path)
    store.save("22222222-2222-4222-8222-222222222222", "room", AREA, reference)
    (path.parent / f".{CAMERA_ID}.dead.tmp").write_bytes(b"partial")
    (path.parent / "unrelated.txt").write_text("left alone")
    store.keep_only([CAMERA_ID])
    assert sorted(entry.name for entry in path.parent.iterdir()) == [path.name, "unrelated.txt"]
    store.keep_only([])
    assert [entry.name for entry in path.parent.iterdir()] == ["unrelated.txt"]
    SceneReferenceStore(tmp_path / "missing").keep_only([])


def test_an_unsafe_camera_id_is_never_written_or_read(tmp_path: Path) -> None:
    reference = learned(scene()).export_reference()
    assert reference is not None
    store = SceneReferenceStore(tmp_path / "scene")
    store.save("../outside", "room", AREA, reference)
    assert not (tmp_path / "scene").exists()
    assert not (tmp_path / "outside.npz").exists()
    assert store.load("../outside", "room", AREA) is None

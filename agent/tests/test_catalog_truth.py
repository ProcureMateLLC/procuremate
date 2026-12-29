"""Synthetic catalog adjudication contracts, not measurements of any model."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

import pytest

from scripts import room_catalog
from scripts.clip_contract import FrozenRoomCatalog
from scripts.event_labels import ClipLabels, LabelledEvent
from scripts.exact_clip_truth import (
    ExactCatalogTarget,
    ExactClipTruth,
    ExactTruth,
    load_exact_truth,
    validate_catalog_truth,
)

ITEM_A = "11111111-1111-4111-8111-111111111111"
ITEM_B = "22222222-2222-4222-8222-222222222222"
OUTSIDE = "33333333-3333-4333-8333-333333333333"
CATALOG = FrozenRoomCatalog.model_validate(
    {
        "contract": "room-catalog-v1",
        "snapshot_id": "sha256:" + "a" * 64,
        "room_id": "44444444-4444-4444-8444-444444444444",
        "truncated": False,
        "items": [
            {
                "inventory_item_id": item_id,
                "canonical_item_id": None,
                "display_name": name,
                "canonical_name": name,
                "brand": "",
                "unit_name": "bottle",
            }
            for item_id, name in ((ITEM_A, "Synthetic A"), (ITEM_B, "Synthetic B"))
        ],
    }
)


def _raw_truth(
    *,
    clip: str = "synthetic-a",
    targets: tuple[str | None, ...] = (ITEM_A,),
    skus: tuple[str, ...] | None = None,
    catalog_hash: str | None = CATALOG.sha256,
    annotate: bool = True,
    paired: bool = False,
) -> dict[str, Any]:
    sku_values = skus or tuple("sku-a" for _ in targets)
    actions = []
    for index, (target, sku) in enumerate(zip(targets, sku_values, strict=True)):
        action: dict[str, Any] = {
            "event_index": index,
            "sku": sku,
            "quantity": 2,
            "unit": "bottle",
            "identities": [{"name": sku, "brand": "", "variant": "", "size": "500 ml"}],
            "pair_id": "synthetic-return" if paired else None,
        }
        if annotate:
            action["catalog_target"] = {"inventory_item_id": target}
        actions.append(action)
    return {
        "clip": clip,
        "source_sha256": "b" * 64,
        "adjudicated_by": "synthetic validation fixture",
        "adjudicated_at": "2026-10-06T12:00:00Z",
        "complete": True,
        "room_catalog_sha256": catalog_hash,
        "actions": actions,
    }


def _load(tmp_path: Path, *clips: dict[str, Any]) -> ExactTruth:
    labels_path = tmp_path / "labels.jsonl"
    labels_path.write_text("synthetic label-file binding", encoding="utf-8")
    path = tmp_path / "truth.json"
    path.write_text(
        json.dumps(
            {
                "version": 1,
                "labels_sha256": hashlib.sha256(labels_path.read_bytes()).hexdigest(),
                "clips": clips,
            }
        ),
        encoding="utf-8",
    )
    labels = [
        ClipLabels(
            raw["clip"],
            "synthetic",
            "arms",
            (0.1, 0.1, 0.8, 0.8),
            10,
            tuple(
                LabelledEvent(
                    "take" if index == 0 else "putback",
                    1 + index * 3,
                    1.2 + index * 3,
                    1.5 + index * 3,
                    "synthetic",
                    (0.1, 0.1, 0.1, 0.1),
                    None,
                    None,
                )
                for index, _ in enumerate(raw["actions"])
            ),
        )
        for raw in clips
    ]
    return load_exact_truth(path, labels_path, labels)


def test_target_field_is_required_and_null_is_an_explicit_not_on_list_annotation() -> None:
    with pytest.raises(ValueError):
        ExactCatalogTarget.model_validate({})
    target = ExactCatalogTarget.model_validate({"inventory_item_id": None})
    assert target.inventory_item_id is None
    truth = ExactClipTruth.model_validate(_raw_truth(targets=(None,)))
    assert truth.actions[0].catalog_target == target
    absent = ExactClipTruth.model_validate(_raw_truth(annotate=False, catalog_hash=None))
    assert absent.actions[0].catalog_target is None


@pytest.mark.parametrize(
    "value",
    [
        ITEM_A,
        "ABCDEFAB-CDEF-4ABC-8DEF-ABCDEFABCDEF",
        "00000000-0000-0000-0000-000000000000",
        "ffffffff-ffff-ffff-ffff-ffffffffffff",
        "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF",
        "12345678-1234-8123-9123-123456789012",
    ],
)
def test_target_uses_the_frozen_catalog_uuid_rules_without_rewriting_spelling(value: str) -> None:
    raw = CATALOG.wire()
    raw["items"][0]["inventory_item_id"] = value
    assert FrozenRoomCatalog.model_validate(raw).items[0].inventory_item_id == value
    assert (
        ExactCatalogTarget.model_validate({"inventory_item_id": value}).inventory_item_id == value
    )


@pytest.mark.parametrize(
    "value",
    [
        True,
        1,
        1.0,
        float("nan"),
        float("inf"),
        [],
        {},
        "",
        "not-a-uuid",
        "11111111-1111-0111-8111-111111111111",
        "11111111-1111-4111-1111-111111111111",
        ITEM_A.replace("-", ""),
        " " + ITEM_A,
        ITEM_A + "\n",
    ],
)
def test_malformed_target_ids_are_refused(value: object) -> None:
    with pytest.raises(ValueError):
        ExactCatalogTarget.model_validate({"inventory_item_id": value})


def test_target_rejects_extra_fields_and_is_frozen() -> None:
    with pytest.raises(ValueError):
        ExactCatalogTarget.model_validate({"inventory_item_id": ITEM_A, "status": "matched"})
    target = ExactCatalogTarget(inventory_item_id=ITEM_A)
    with pytest.raises(ValueError):
        target.inventory_item_id = ITEM_B


@pytest.mark.parametrize(
    "value",
    [
        True,
        1,
        float("nan"),
        float("inf"),
        "A" * 64,
        "a" * 63,
        "a" * 65,
        "sha256:" + "a" * 64,
        " " + "a" * 64,
        "a" * 64 + "\n",
    ],
)
def test_catalog_hash_must_be_exactly_lowercase_hex(value: object) -> None:
    raw = _raw_truth()
    raw["room_catalog_sha256"] = value
    with pytest.raises(ValueError):
        ExactClipTruth.model_validate(raw)


@pytest.mark.parametrize("target", [ITEM_A, None])
@pytest.mark.parametrize("omit_hash", [False, True])
def test_any_catalog_annotation_requires_a_clip_catalog_hash(
    target: str | None, omit_hash: bool
) -> None:
    raw = _raw_truth(targets=(target,), catalog_hash=None)
    if omit_hash:
        del raw["room_catalog_sha256"]
    with pytest.raises(ValueError, match="room_catalog_sha256"):
        ExactClipTruth.model_validate(raw)


@pytest.mark.parametrize("target", [ITEM_A, None])
def test_bound_known_and_explicit_absent_targets_validate(target: str | None) -> None:
    validate_catalog_truth(ExactClipTruth.model_validate(_raw_truth(targets=(target,))), CATALOG)


def test_missing_catalog_annotations_remain_unverified_instead_of_being_filled() -> None:
    truth = ExactClipTruth.model_validate(_raw_truth(annotate=False, catalog_hash=None))
    validate_catalog_truth(truth, CATALOG)
    assert truth.room_catalog_sha256 is None
    assert truth.actions[0].catalog_target is None


@pytest.mark.parametrize("annotate", [False, True])
def test_any_supplied_catalog_hash_mismatch_is_rejected(annotate: bool) -> None:
    truth = ExactClipTruth.model_validate(_raw_truth(annotate=annotate, catalog_hash="c" * 64))
    with pytest.raises(ValueError, match="room_catalog_sha256"):
        validate_catalog_truth(truth, CATALOG)


def test_changed_catalog_contents_cannot_reuse_a_claimed_snapshot_id() -> None:
    truth = ExactClipTruth.model_validate(_raw_truth())
    raw = CATALOG.wire()
    raw["items"][0]["display_name"] = "changed independently of snapshot_id"
    changed = FrozenRoomCatalog.model_validate(raw)
    assert changed.snapshot_id == CATALOG.snapshot_id
    with pytest.raises(ValueError, match="room_catalog_sha256"):
        validate_catalog_truth(truth, changed)


def test_expected_uuid_must_exist_in_the_supplied_catalog() -> None:
    truth = ExactClipTruth.model_validate(_raw_truth(targets=(OUTSIDE,)))
    with pytest.raises(ValueError, match="not in"):
        validate_catalog_truth(truth, CATALOG)


@pytest.mark.parametrize("target", [ITEM_A, None])
def test_truncated_catalog_cannot_support_even_an_explicit_not_on_list_target(
    target: str | None,
) -> None:
    catalog = FrozenRoomCatalog.model_validate({**CATALOG.wire(), "truncated": True, "items": []})
    truth = ExactClipTruth.model_validate(
        _raw_truth(targets=(target,), catalog_hash=catalog.sha256)
    )
    with pytest.raises(ValueError, match="truncated"):
        validate_catalog_truth(truth, catalog)
    unverified = ExactClipTruth.model_validate(
        _raw_truth(annotate=False, catalog_hash=catalog.sha256)
    )
    validate_catalog_truth(unverified, catalog)
    assert unverified.actions[0].catalog_target is None


def test_version_one_accepts_old_truth_and_optional_targets(tmp_path: Path) -> None:
    old = _raw_truth(annotate=False, catalog_hash=None)
    del old["room_catalog_sha256"]
    annotated = _raw_truth(clip="synthetic-b")
    loaded = _load(tmp_path, old, annotated)
    assert loaded[old["clip"]].room_catalog_sha256 is None
    assert loaded[old["clip"]].actions[0].catalog_target is None
    assert (
        loaded[annotated["clip"]]
        .actions[0]
        .matches(
            name="sku-a",
            brand="",
            variant="",
            size="500 ml",
        )
    )


@pytest.mark.parametrize("targets", [(ITEM_A, ITEM_B), (ITEM_A, None), (None, ITEM_A)])
def test_manifest_rejects_a_sku_mapped_to_different_targets_across_clips(
    tmp_path: Path,
    targets: tuple[str | None, str | None],
) -> None:
    with pytest.raises(ValueError, match="SKU.*catalog target"):
        _load(
            tmp_path,
            _raw_truth(targets=(targets[0],)),
            _raw_truth(clip="synthetic-b", targets=(targets[1],)),
        )


def test_manifest_rejects_one_inventory_id_mapped_to_different_skus(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="catalog target.*SKU"):
        _load(tmp_path, _raw_truth(), _raw_truth(clip="synthetic-b", skus=("sku-b",)))


@pytest.mark.parametrize("targets", [(ITEM_A, ITEM_B), (ITEM_A, None)])
def test_pair_targets_cannot_contradict_the_shared_sku_mapping(
    tmp_path: Path,
    targets: tuple[str | None, str | None],
) -> None:
    with pytest.raises(ValueError, match="SKU.*catalog target"):
        _load(tmp_path, _raw_truth(targets=targets, paired=True))


@pytest.mark.parametrize("target", [ITEM_A, None])
def test_consistent_pair_targets_and_missing_pair_annotation_are_preserved(
    tmp_path: Path,
    target: str | None,
) -> None:
    paired = _raw_truth(targets=(target, target), paired=True)
    assert len(_load(tmp_path, paired)["synthetic-a"].actions) == 2
    del paired["actions"][1]["catalog_target"]
    truth = _load(tmp_path, paired)["synthetic-a"]
    assert truth.actions[0].catalog_target is not None
    assert truth.actions[1].catalog_target is None


def test_mappings_are_scoped_by_catalog_hash_and_null_may_cover_multiple_skus(
    tmp_path: Path,
) -> None:
    first = _raw_truth(targets=(ITEM_A, None), skus=("sku-a", "sku-absent-a"))
    second = _raw_truth(clip="synthetic-b", targets=(None,), skus=("sku-absent-b",))
    third = _raw_truth(clip="synthetic-c", targets=(ITEM_B,), catalog_hash="d" * 64)
    fourth = _raw_truth(
        clip="synthetic-d", targets=(ITEM_A,), skus=("sku-b",), catalog_hash="e" * 64
    )
    assert len(_load(tmp_path, first, second, third, fourth)) == 4


def test_known_mapping_does_not_fill_a_missing_target_on_another_clip(tmp_path: Path) -> None:
    first = _raw_truth()
    second = _raw_truth(clip="synthetic-b", annotate=False)
    loaded = _load(tmp_path, first, second)
    assert loaded["synthetic-b"].actions[0].catalog_target is None


def test_programmatic_catalog_preflight_also_rejects_contradictory_targets() -> None:
    truth = ExactClipTruth.model_validate(_raw_truth(targets=(ITEM_A, ITEM_B)))
    with pytest.raises(ValueError, match="SKU.*catalog target"):
        validate_catalog_truth(truth, CATALOG)


@pytest.mark.parametrize("corruption", ["duplicate_target", "nonfinite"])
def test_manifest_cannot_silently_overwrite_targets_or_accept_nonfinite_json(
    tmp_path: Path,
    corruption: str,
) -> None:
    _load(tmp_path, _raw_truth())
    path = tmp_path / "truth.json"
    text = path.read_text(encoding="utf-8")
    if corruption == "duplicate_target":
        key = f'"inventory_item_id": "{ITEM_A}"'
        text = text.replace(key, f'"inventory_item_id": "{ITEM_B}", {key}', 1)
    else:
        text = text.replace('"quantity": 2', '"quantity": NaN', 1)
    path.write_text(text, encoding="utf-8")
    with pytest.raises(ValueError, match="duplicate JSON key|not JSON"):
        load_exact_truth(path, tmp_path / "labels.jsonl", [])


def test_a_room_the_catalog_tool_drafted_binds_truth_by_its_contents_hash() -> None:
    # A hand-made room (scripts/room_catalog.py): its row ids are what a person adjudicates.
    rows = room_catalog.parse_rows(
        ",".join(room_catalog.COLUMNS)
        + "\nsyrup,Synthetic A,,Synthetic A,bottle,,,2\nsoap,Synthetic B,,Synthetic B,bottle,,,1\n"
    )
    room = room_catalog.draft(rows, "synthetic-room")
    truth = ExactClipTruth.model_validate(
        _raw_truth(targets=(room.ids["syrup"],), catalog_hash=room.catalog.sha256)
    )
    validate_catalog_truth(truth, room.catalog)
    # Drafting the same rows again is the same list, so the binding holds.
    validate_catalog_truth(truth, room_catalog.draft(rows, "synthetic-room").catalog)
    # Another room's rows are another list: its hash and its ids never bind here.
    other = room_catalog.draft(rows, "another-room")
    with pytest.raises(ValueError, match="room_catalog_sha256"):
        validate_catalog_truth(truth, other.catalog)
    stranger = ExactClipTruth.model_validate(
        _raw_truth(targets=(other.ids["syrup"],), catalog_hash=room.catalog.sha256)
    )
    with pytest.raises(ValueError, match="not in"):
        validate_catalog_truth(stranger, room.catalog)

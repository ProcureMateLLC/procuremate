"""The counted reader (room-catalog-v2) as the Gemini evaluation reads it.

``fixtures/camera/room-product-counted-contract.json`` is generated from the route's
own request builder and parser (``room-product-counted-contract.test.ts``); every
answer here must be the route's.
"""

from __future__ import annotations

import json
from dataclasses import replace
from typing import Any

import pytest

from procuremate_agent.inference.clip import (
    ClipRecognition,
    movement_candidate,
    read_movement_with_fault,
)
from scripts import clip_contract
from scripts.clip_contract import (
    COUNTED_CONTRACT,
    ROOM_CATALOG_V2,
    CountedCatalogClipContract,
    FrozenRoomCatalog,
    ReadingMalformedError,
    load_catalog_contract,
    load_contract,
    load_counted_contract,
    load_variant,
    printed_pack_count,
)

CONTRACT = load_contract()
FIXTURE: dict[str, Any] = json.loads(COUNTED_CONTRACT.read_text(encoding="utf-8"))
CATALOG = FrozenRoomCatalog.model_validate(FIXTURE["examples"][0]["catalog"])
# The counted instructions the evaluation measures (the quantity prompt, then the
# counted catalog prompt), pinned as the v1 suffix is: a change to either regenerates
# the fixture and fails here until the evaluation is re-run on it.
COUNTED_SUFFIX_SHA256 = "491b7b85bc11b38fab9d954105e40dec6d2add8ef25afd859a35b6707d769502"


def _counted(catalog: FrozenRoomCatalog = CATALOG) -> CountedCatalogClipContract:
    return load_counted_contract(catalog, baseline=CONTRACT)


def test_the_counted_contract_is_the_routes_room_catalog_v2() -> None:
    assert FIXTURE["contract"] == ROOM_CATALOG_V2
    counted = _counted()
    assert counted.selection_rule == FIXTURE["selection_rule"] == "grounded-name-brand-size-v2"
    assert counted.quantity_rule == FIXTURE["quantity_rule"]
    assert counted.prompt_suffix == FIXTURE["quantity_prompt"] + FIXTURE["catalog_prompt"]


def test_the_counted_prompts_are_the_ones_the_evaluation_measures() -> None:
    counted = _counted()
    assert counted.prompt_suffix_sha256 == COUNTED_SUFFIX_SHA256, (
        "the production counted prompts changed: re-run scripts/evaluate_gemini_clip.py "
        "with --clip-contract room-catalog-v2, then re-pin COUNTED_SUFFIX_SHA256"
    )
    example = FIXTURE["examples"][0]
    sent = counted.request(example["frames"], model=FIXTURE["model"])
    text = sent["messages"][0]["content"][0]["text"]
    # The production prompt, the quantity rules, the counted catalog rules, then the list.
    assert text.startswith(CONTRACT.prompt + FIXTURE["quantity_prompt"] + FIXTURE["catalog_prompt"])
    assert text.endswith(json.dumps(CATALOG.wire(), separators=(",", ":"), ensure_ascii=False))


@pytest.mark.parametrize("example_index", [0, 1])
def test_a_counted_request_and_its_policy_are_the_routes(example_index: int) -> None:
    example = FIXTURE["examples"][example_index]
    # User JSON key order must not change what Zod's ordered output sends or hashes.
    raw = dict(reversed(list(example["catalog"].items())))
    raw["items"] = [dict(reversed(list(item.items()))) for item in raw["items"]]
    counted = _counted(FrozenRoomCatalog.model_validate(raw))
    assert counted.request(example["frames"], model=FIXTURE["model"]) == example["request"]
    assert counted.policy_id(FIXTURE["model"], example["sampling"]) == example["policy_id"]
    assert counted.model_id(FIXTURE["model"]) == example["model_id"]


def test_the_counted_policy_binds_the_rules_not_the_lists_contents() -> None:
    full, empty = FIXTURE["examples"]
    assert full["policy_id"] == empty["policy_id"]
    legacy = load_catalog_contract(CATALOG, baseline=CONTRACT)
    assert legacy.policy_id(FIXTURE["model"], full["sampling"]) != full["policy_id"]
    with pytest.raises(ValueError, match="selection rule"):
        replace(_counted(), selection_rule="grounded-v1")
    with pytest.raises(ValueError, match="quantity rule"):
        replace(_counted(), quantity_rule="unchecked-v0")
    with pytest.raises(ValueError, match="quantity prompt, then the catalog prompt"):
        replace(_counted(), prompt_suffix=FIXTURE["catalog_prompt"])


def test_the_counted_replica_leaves_the_routes_number_writing_alone() -> None:
    # JSON.stringify's spelling for the policy's sampling numbers: an integral float
    # loses its ".0", and a number JavaScript would write in exponent form is refused.
    assert clip_contract._js_number(1.0) == 1
    with pytest.raises(ValueError, match="JSON.stringify"):
        clip_contract._js_number(1e-7)


def test_counted_replies_are_read_exactly_as_the_route_reads_them() -> None:
    counted = _counted()
    for case in FIXTURE["replies"]:
        reading = counted.read(case["text"])
        answer = case["answer"]
        assert reading.movements == answer["movements"], case["text"]
        assert reading.demoted == answer["demoted"], case["text"]
        assert list(reading.salvaged) == [entry["index"] for entry in answer["salvaged"]]
        assert reading.quantity_unchecked == answer["quantityUnchecked"], case["text"]
        assert counted.parse_reading(case["text"]) == answer["movements"]


@pytest.mark.parametrize(
    ("case", "unchecked", "has_product", "has_evidence", "salvaged"),
    [
        ("no_evidence", 1, True, False, ()),
        ("valid", 0, True, True, ()),
        ("already_null", 0, False, False, ()),
        ("rejected", 1, True, False, ()),
        ("salvaged", 0, False, False, (0,)),
    ],
)
def test_counted_readings_count_only_named_movements_whose_count_is_unchecked(
    case: str,
    unchecked: int,
    has_product: bool,
    has_evidence: bool,
    salvaged: tuple[int, ...],
) -> None:
    # keeps-identity-v2: a count the route cannot check keeps the product and its
    # choice, without evidence; quantity_unchecked counts those movements.
    observed = json.loads(FIXTURE["replies"][0]["text"])
    movement = observed["movements"][0]
    if case == "no_evidence":
        movement["quantity_evidence"] = None
    elif case == "already_null":
        movement["product"] = None
        movement["quantity_evidence"] = None
    elif case == "rejected":
        movement["quantity_evidence"]["after"] = 1
    elif case == "salvaged":
        movement["quantity_evidence"]["kind"] = "invalid"
    text = json.dumps(observed)
    counted = _counted()
    reading = counted.read(text)
    assert reading.quantity_unchecked == unchecked
    [read] = reading.movements
    assert (read["product"] is not None) is has_product
    assert (read["quantity_evidence"] is not None) is has_evidence
    if case in ("no_evidence", "rejected"):
        assert read["product"] == movement["product"]  # the model's own package count
        assert read["catalog_selection"]["status"] == "matched"
    assert reading.salvaged == salvaged
    # WS13-T3's dropped-name views stay for the pinned answer path, always empty now.
    assert (reading.quantity_dropped_s, reading.dropped_no_evidence) == ((), 0)
    assert reading.dropped_rejected == 0
    assert counted.parse_reading(text) == reading.movements


def test_every_unchecked_movement_is_counted_and_keeps_its_label() -> None:
    observed = json.loads(FIXTURE["replies"][0]["text"])
    original = observed["movements"][0]
    missing = {**original, "quantity_evidence": None}
    rejected = {
        **original,
        "seconds": 3,
        "quantity_evidence": {**original["quantity_evidence"], "after": 1},
    }
    reading = _counted().read(json.dumps({"movements": [missing, missing, rejected]}))
    assert reading.quantity_unchecked == 3
    assert len(reading.movements) == 3  # never folded: only checked repeats are
    assert all(movement["product"] == original["product"] for movement in reading.movements)
    assert all(movement["quantity_evidence"] is None for movement in reading.movements)


def test_the_fixture_exercises_every_counted_rule() -> None:
    answers = [case["answer"] for case in FIXTURE["replies"]]
    movements = [movement for answer in answers for movement in answer["movements"]]
    evidence = [m["quantity_evidence"] for m in movements if m["quantity_evidence"] is not None]
    assert any(item["kind"] == "beverage_pack" for item in evidence)
    assert any(item["before"] is None for item in evidence)
    assert any(m["product"] is None and m["quantity_evidence"] is None for m in movements)
    assert any(m["product"] is not None and m["product"]["quantity"] > 1 for m in movements)
    assert any(answer["demoted"] for answer in answers)
    assert any(answer["salvaged"] for answer in answers)


def test_counted_refusals_are_the_routes() -> None:
    counted = _counted()
    for text in FIXTURE["refusals"]:
        with pytest.raises(ReadingMalformedError):
            counted.read(text)


def test_printed_pack_counts_are_read_as_the_route_reads_them() -> None:
    for case in FIXTURE["pack_counts"]:
        assert printed_pack_count(case["label"]) == case["count"], case["label"]


def test_counted_choices_are_grounded_exactly_as_the_route_grounds_them() -> None:
    statuses: list[str] = []
    for group in FIXTURE["grounding"]:
        counted = _counted(FrozenRoomCatalog.model_validate(group["catalog"]))
        for case in group["replies"]:
            reading = counted.read(case["text"])
            assert reading.movements == case["answer"]["movements"], case["text"]
            assert reading.demoted == case["answer"]["demoted"]
            statuses.append(reading.movements[0]["catalog_selection"]["status"])
    assert "matched" in statuses and "uncertain" in statuses


@pytest.mark.parametrize("status", ["matched", "not_on_list", "uncertain"])
def test_a_truncated_catalog_always_stamps_an_uncertain_counted_choice(status: str) -> None:
    truncated = FrozenRoomCatalog.model_validate(
        {**FIXTURE["examples"][0]["catalog"], "truncated": True, "items": []}
    )
    observed = json.loads(FIXTURE["replies"][0]["text"])
    item = CATALOG.items[1].inventory_item_id if status == "matched" else None
    observed["movements"][0]["selection"] = {"status": status, "inventory_item_id": item}
    [reading] = _counted(truncated).parse_reading(json.dumps(observed))
    assert reading["catalog_selection"]["status"] == "uncertain"
    assert reading["product"] is not None and reading["quantity_evidence"] is not None


def test_a_variant_extends_the_counted_request_as_production_does() -> None:
    example = FIXTURE["examples"][0]
    hinted = load_variant("reach-window-hint").with_reach({"entry_s": 2.0, "exit_s": 4.25})
    counted = load_counted_contract(CATALOG, baseline=hinted)
    sent = counted.request(example["frames"], model=FIXTURE["model"])
    baseline = hinted.request(example["frames"], model=FIXTURE["model"])
    text = sent["messages"][0]["content"][0]["text"]
    assert text.startswith(baseline["messages"][0]["content"][0]["text"] + counted.prompt_suffix)
    assert counted.policy_id(FIXTURE["model"], example["sampling"]) != example["policy_id"]


def test_every_counted_answer_reaches_the_installed_helper_as_a_change_or_a_question() -> None:
    # Helpers 0.3.16+ parse each movement on its own: a counted one keeps its stock
    # units and evidence, a quantity the route cannot check keeps its label and asks
    # the count (a product card without evidence), an uncertain direction is asked
    # about, and a label the Helper's own stricter grounding refuses is a question too.
    example = FIXTURE["examples"][0]
    refused = 0
    unchecked = 0
    for case in FIXTURE["replies"]:
        reading = ClipRecognition.model_validate(
            {
                "movements": case["answer"]["movements"],
                "model_id": example["model_id"],
                "policy_id": example["policy_id"],
            }
        )
        for raw in reading.movements:
            _seconds, movement, fault = read_movement_with_fault(raw)
            if fault is not None:
                assert fault == "grounding_invalid" and raw["product"] is not None
                refused += 1
                continue
            assert movement is not None
            candidate = movement_candidate(movement)
            if raw["product"] is None:
                assert candidate.reason in ("identity_unreadable", "movement_unresolved")
                assert movement.quantity_evidence is None
            elif raw["direction"] == "uncertain":
                assert candidate.reason == "movement_unresolved"
                assert movement.quantity_evidence is None
                unchecked += 1
            elif raw["quantity_evidence"] is None:
                assert candidate.reason == "observed_movement"
                assert candidate.quantity == raw["product"]["quantity"]
                assert candidate.quantity_evidence is None
                unchecked += 1
            else:
                assert candidate.reason == "observed_movement"
                assert candidate.quantity == raw["product"]["quantity"]
                assert movement.quantity_evidence is not None
                assert movement.quantity_evidence.model_dump() == raw["quantity_evidence"]
    assert 0 < refused < len(FIXTURE["replies"])
    assert unchecked > 0

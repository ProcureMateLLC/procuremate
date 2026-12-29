"""One counted stock evidence case file, answered by the Helper and the database replica.

``fixtures/camera/counted-evidence-cases.json`` names three verdicts per case. This file
answers two of them: ``helper`` through the Helper's real reply path (each case as the
cloud's reply movement, read by ``read_movement``, turned into a candidate by
``movement_candidate`` and published by ``build_semantic_result``), and ``database``
through the line-for-line Python replica of
``camera_attribution.valid_stock_quantity``. The web's vitest answers ``http``, and CI's
pgTAP job answers ``database`` in a real database from the generated
``supabase/tests/camera_counted_evidence_cases.test.sql``.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from procuremate_agent.cloud.semantic_results import build_semantic_result
from procuremate_agent.inference.clip import ClipRecognition, movement_candidate, read_movement
from scripts import reviewer_scorecard as scorecard
from scripts.counted_evidence_cases import (
    COUNTED_CASES,
    REVIEW_ONLY_PATTERN,
    CountedEvidenceCase,
    load_counted_evidence_cases,
)

CASES = load_counted_evidence_cases()
BY_ID = {case.id: case for case in CASES.cases}


def _reply_movement(body: dict[str, Any]) -> dict[str, Any]:
    """The case as the recognize route answers it: one movement of the cloud's reply."""
    observation = body["observation"]
    label = body["observed_label"]
    return {
        "seconds": 1.0,
        "direction": "removed" if observation["direction"] == "taken" else "added",
        "product": {
            **observation["product"],
            "visible_text": label["visible_text"],
            "identity_readable": label["identity_readable"],
            "quantity": observation["quantity"],
        },
        "catalog_selection": body["catalog_selection"],
        "quantity_evidence": body["quantity_evidence"],
    }


def _helper_payload(body: dict[str, Any]) -> dict[str, Any] | None:
    """What the Helper would publish for ``body``, or None when its reply path refuses it.

    The installed Helper's own path: the reply envelope, ``read_movement`` (``ClipMovement``
    and its ``checked_stock_quantity`` validator, ``ObservedProduct``'s grounding), then
    ``movement_candidate`` and ``build_semantic_result``. A stock rule added at any of
    those steps moves this verdict.
    """
    observation = body["observation"]
    reply = ClipRecognition.model_validate(
        {
            "movements": [_reply_movement(body)],
            "model_id": observation["model_id"],
            "policy_id": observation["policy_id"],
        }
    )
    [raw] = reply.movements
    _seconds, movement = read_movement(raw)
    if movement is None:
        return None
    try:
        return build_semantic_result(
            movement_candidate(movement),
            camera_id=body["camera_id"],
            room_id=body["room_id"],
            request_id=body["agent_request_id"],
            captured_at=body["captured_at"],
            config_revision=body["config_revision"],
            model_id=observation["model_id"],
            policy_id=observation["policy_id"],
        )
    except ValueError:  # an unmeasured or unidentified candidate cannot use semantic-v1
        return None


def test_the_file_holds_the_fifteen_planned_cases_in_order() -> None:
    assert list(BY_ID) == [
        "individual-counted",
        "individual-shelf-unseen",
        "one-shelf-count-missing",
        "count-moves-the-wrong-way",
        "individual-with-pack-text",
        "drink-pack",
        "drink-pack-of-phrase",
        "drink-pack-in-a-box",
        "drink-pack-count-not-printed",
        "name-not-on-label",
        "brand-not-on-label",
        "variant-not-on-label",
        "size-not-on-label",
        "fullwidth-size-on-label",
        "eszett-on-label",
    ]
    assert {case.id for case in CASES.cases if case.known_divergence} == {
        "drink-pack-count-not-printed",
        "eszett-on-label",
    }
    assert {case.id for case in CASES.cases if case.review_only} == {
        "name-not-on-label",
        "brand-not-on-label",
        "variant-not-on-label",
        "size-not-on-label",
    }
    for case in CASES.cases:
        if case.review_only:
            assert case.expect.verdicts() == REVIEW_ONLY_PATTERN


@pytest.mark.parametrize("case", CASES.cases, ids=lambda case: case.id)
def test_every_body_uses_the_fixed_result_values(case: CountedEvidenceCase) -> None:
    body = case.body
    assert body["contract"] == "semantic-v1"
    assert body["camera_id"] == "22222222-2222-4222-8222-222222222222"
    assert body["room_id"] == "33333333-3333-4333-8333-333333333333"
    assert body["agent_request_id"] == f"counted-evidence-{case.id}"
    assert body["captured_at"] == "2026-10-14T12:00:00.000Z"
    assert body["config_revision"] == "counted-evidence-cases"
    assert body["observation"]["model_id"] == "sha256:" + "a" * 64
    assert body["observation"]["policy_id"] == "sha256:" + "b" * 64
    assert body["observation"]["quantity_basis"] == "package_count"
    assert body["catalog_selection"] == {
        "contract": "room-catalog-v1",
        "snapshot_id": "sha256:" + "c" * 64,
        "status": "matched",
        "inventory_item_id": "11111111-1111-4111-8111-111111111111",
    }
    assert body["observed_label"]["identity_readable"] is True
    assert "evidence" not in body


@pytest.mark.parametrize("case", CASES.cases, ids=lambda case: case.id)
def test_the_database_replica_answers_the_database_column(case: CountedEvidenceCase) -> None:
    assert scorecard.valid_stock_quantity(scorecard.semantic_summary(case.body)) is (
        case.expect.database
    ), f"{case.id}: {case.what}"
    assert case.database_verdict() is case.expect.database


@pytest.mark.parametrize("case", CASES.cases, ids=lambda case: case.id)
def test_the_helper_answers_the_helper_column(case: CountedEvidenceCase) -> None:
    payload = _helper_payload(case.body)
    assert (payload is not None) is case.expect.helper, f"{case.id}: {case.what}"
    if payload is not None:
        # The case is written in the form the Helper publishes and the route stores.
        assert payload == case.body


def _write(tmp_path: Path, edit: Any) -> Path:
    raw = json.loads(COUNTED_CASES.read_text(encoding="utf-8"))
    edit(raw["cases"])
    path = tmp_path / "counted-evidence-cases.json"
    path.write_text(json.dumps(raw), encoding="utf-8")
    return path


def _case(cases: list[dict[str, Any]], case_id: str) -> dict[str, Any]:
    return next(case for case in cases if case["id"] == case_id)


def test_a_disagreement_without_a_reason_fails_to_load_and_names_the_case(
    tmp_path: Path,
) -> None:
    path = _write(tmp_path, lambda cases: _case(cases, "eszett-on-label").pop("known_divergence"))
    with pytest.raises(ValueError, match="eszett-on-label: the verdicts differ"):
        load_counted_evidence_cases(path)


def test_review_only_explains_one_pattern_only(tmp_path: Path) -> None:
    def edit(cases: list[dict[str, Any]]) -> None:
        case = _case(cases, "drink-pack-count-not-printed")
        case["review_only"] = case.pop("known_divergence")

    with pytest.raises(ValueError, match="drink-pack-count-not-printed: review_only"):
        load_counted_evidence_cases(_write(tmp_path, edit))


def test_agreeing_verdicts_carry_no_explanation(tmp_path: Path) -> None:
    path = _write(
        tmp_path,
        lambda cases: _case(cases, "drink-pack").update(known_divergence="Not needed."),
    )
    with pytest.raises(ValueError, match="drink-pack: the three verdicts agree"):
        load_counted_evidence_cases(path)


def test_a_case_gives_one_reason_not_two_and_never_a_blank_one(tmp_path: Path) -> None:
    both = _write(
        tmp_path,
        lambda cases: _case(cases, "size-not-on-label").update(known_divergence="Twice."),
    )
    with pytest.raises(ValueError, match="size-not-on-label: the verdicts differ"):
        load_counted_evidence_cases(both)
    blank = _write(
        tmp_path, lambda cases: _case(cases, "size-not-on-label").update(review_only="  ")
    )
    with pytest.raises(ValueError, match="size-not-on-label: an explanation must be a sentence"):
        load_counted_evidence_cases(blank)


def test_case_ids_must_not_repeat(tmp_path: Path) -> None:
    path = _write(tmp_path, lambda cases: cases.append(dict(cases[0])))
    with pytest.raises(ValueError, match="case ids must not repeat"):
        load_counted_evidence_cases(path)

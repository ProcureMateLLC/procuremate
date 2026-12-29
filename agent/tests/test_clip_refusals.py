"""Clip refusal decisions and the bounded note already accepted by the result contract."""

from __future__ import annotations

from dataclasses import FrozenInstanceError

import pytest

from procuremate_agent.inference.clip_refusals import (
    RefusalResponse,
    classify_recognize_refusal,
    question_note,
)


@pytest.mark.parametrize(
    "status,code,expected",
    [
        (
            503,
            "recognition_not_configured",
            RefusalResponse("recheck_readiness", "cloud_not_configured"),
        ),
        (426, None, RefusalResponse("recheck_readiness", "update_required")),
        (426, "unknown", RefusalResponse("recheck_readiness", "update_required")),
        (503, "helper_update_required", RefusalResponse("recheck_readiness", "update_required")),
        (402, "ai_credit_exhausted", RefusalResponse("pause_reads", "ai_credit_exhausted", 600)),
        (403, "plan_required", RefusalResponse("pause_reads", "plan_required", 600)),
        (424, "recognizer_refused", RefusalResponse("pause_reads", "recognizer_refused", 600)),
        (
            503,
            "rate_limit_unavailable",
            RefusalResponse("pause_reads", "rate_limit_unavailable", 60),
        ),
        (409, "monitoring_config_changed", RefusalResponse("per_clip", refresh_config=True)),
        (None, None, RefusalResponse("per_clip")),
        (503, None, RefusalResponse("per_clip")),
        (500, "internal", RefusalResponse("per_clip")),
        (503, "unknown", RefusalResponse("per_clip")),
        (403, "unknown", RefusalResponse("per_clip")),
        (403, "ai_credit_exhausted", RefusalResponse("per_clip")),
        (402, "plan_required", RefusalResponse("per_clip")),
        (424, None, RefusalResponse("per_clip")),
        (422, "reading_unusable", RefusalResponse("per_clip")),
        (409, "catalog_config_changed", RefusalResponse("per_clip")),
        (500, "recognition_not_configured", RefusalResponse("per_clip")),
    ],
)
def test_full_clip_refusal_table(
    status: int | None, code: str | None, expected: RefusalResponse
) -> None:
    assert classify_recognize_refusal(status, code) == expected


def test_response_cannot_be_mutated_by_a_consumer() -> None:
    response = classify_recognize_refusal(403, "plan_required")
    with pytest.raises(FrozenInstanceError):
        response.pause_s = 0  # type: ignore[misc]


@pytest.mark.parametrize(
    "reason,expected",
    [
        (None, "A shelf action could not be identified reliably. Inventory was not changed."),
        (
            "ai_credit_exhausted",
            "The camera saw a shelf action, but this workspace’s AI credit is used up, "
            "so it could not name the product. Inventory was not changed.",
        ),
        (
            "plan_required",
            "The camera saw a shelf action while this workspace’s plan did not cover this camera, "
            "so it could not name the product. Inventory was not changed.",
        ),
        (
            "recognizer_refused",
            "The camera saw a shelf action, but ProcureMate’s product reader was unavailable, "
            "so it could not name the product. Inventory was not changed.",
        ),
        (
            "rate_limit_unavailable",
            "The camera saw a shelf action, but ProcureMate’s product reader was unavailable, "
            "so it could not name the product. Inventory was not changed.",
        ),
        (
            "offline",
            "The camera saw a shelf action while this computer was offline, "
            "so it could not name the product. Inventory was not changed.",
        ),
    ],
)
def test_question_note_explains_the_reason_without_changing_inventory(
    reason: str | None, expected: str
) -> None:
    assert question_note(reason) == expected


@pytest.mark.parametrize(
    "reason",
    [
        None,
        "cloud_not_configured",
        "update_required",
        "ai_credit_exhausted",
        "plan_required",
        "recognizer_refused",
        "rate_limit_unavailable",
        "offline",
        "unknown",
        "rtsp://private:secret@192.0.2.1/stream",
    ],
)
def test_notes_are_bounded_plain_language_and_never_echo_internal_reasons(
    reason: str | None,
) -> None:
    note = question_note(reason)
    assert len(note) <= 300
    assert "Inventory was not changed." in note
    assert "_" not in note
    assert "HTTP" not in note
    assert "rtsp://" not in note
    assert "192.0.2.1" not in note
    assert "secret" not in note


@pytest.mark.parametrize("reason", ["unknown", "cloud_not_configured", "update_required"])
def test_unrecognized_question_reasons_keep_the_existing_fallback(reason: str) -> None:
    assert question_note(reason) == question_note(None)

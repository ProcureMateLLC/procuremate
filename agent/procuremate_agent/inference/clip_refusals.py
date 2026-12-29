"""Pure responses to clip refusals; pausing uploads never revokes capture readiness."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal


@dataclass(frozen=True)
class RefusalResponse:
    kind: Literal["recheck_readiness", "pause_reads", "per_clip"]
    reason: str | None = None
    pause_s: float = 0.0
    refresh_config: bool = False


def classify_recognize_refusal(status: int | None, code: str | None) -> RefusalResponse:
    """Choose a bounded response from a cloud status and its stable error code."""
    if status == 503 and code == "recognition_not_configured":
        return RefusalResponse("recheck_readiness", "cloud_not_configured")
    if status == 426 or (status == 503 and code == "helper_update_required"):
        return RefusalResponse("recheck_readiness", "update_required")
    if (status, code) in {
        (402, "ai_credit_exhausted"),
        (403, "plan_required"),
        (424, "recognizer_refused"),
    }:
        return RefusalResponse("pause_reads", code, 600.0)
    if status == 503 and code == "rate_limit_unavailable":
        return RefusalResponse("pause_reads", code, 60.0)
    return RefusalResponse(
        "per_clip", refresh_config=status == 409 and code == "monitoring_config_changed"
    )


_DEFAULT_NOTE = "A shelf action could not be identified reliably. Inventory was not changed."
_UNAVAILABLE_NOTE = (
    "The camera saw a shelf action, but ProcureMate’s product reader was unavailable, "
    "so it could not name the product. Inventory was not changed."
)
_QUESTION_NOTES = {
    "ai_credit_exhausted": (
        "The camera saw a shelf action, but this workspace’s AI credit is used up, "
        "so it could not name the product. Inventory was not changed."
    ),
    "plan_required": (
        "The camera saw a shelf action while this workspace’s plan did not cover this camera, "
        "so it could not name the product. Inventory was not changed."
    ),
    "recognizer_refused": _UNAVAILABLE_NOTE,
    "rate_limit_unavailable": _UNAVAILABLE_NOTE,
    "offline": (
        "The camera saw a shelf action while this computer was offline, "
        "so it could not name the product. Inventory was not changed."
    ),
}


def question_note(reason: str | None) -> str:
    """Use fixed plain-language notes within the existing 300-character wire limit."""
    return _QUESTION_NOTES.get(reason or "", _DEFAULT_NOTE)

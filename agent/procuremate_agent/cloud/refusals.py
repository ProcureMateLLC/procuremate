"""Pure delivery decisions from the cloud's status and stable error code."""

from __future__ import annotations

import re
from typing import Literal

ResultRefusal = Literal["hold", "park", "discard_stale", "discard_invalid"]

SERVER_WIDE_5XX_CODES = frozenset(
    {
        "helper_update_required",
        "recognition_not_configured",
        "agent_auth_unavailable",
        "camera_lookup_unavailable",
        "rate_limit_unavailable",
    }
)
ROW_DETERMINISTIC_5XX_CODES = frozenset({"catalog_config_unavailable"})
_REPORTABLE_CODE = re.compile(r"[a-z0-9_]{1,40}")


def classify_result_refusal(status: int, code: str | None) -> ResultRefusal:
    """Classify a permanent non-authentication 4xx result refusal."""
    if status == 403 and code == "plan_required":
        return "hold"
    if status == 409 and code in {"monitoring_config_changed", "catalog_config_changed"}:
        return "discard_stale"
    if status in {400, 413, 422} or (status == 409 and code == "idempotency_conflict"):
        return "discard_invalid"
    return "park"


def answered_status(error: BaseException) -> tuple[int, str | None] | None:
    """Find the first answered status in a transport failure's explicit cause chain."""
    # Transport consumes these pure decisions; resolve its error type only when
    # called, after the module has initialized, to avoid an import cycle.
    from procuremate_agent.cloud.transport import TransportError

    link: BaseException | None = error
    while link is not None:
        if isinstance(link, TransportError) and link.status is not None:
            return link.status, link.code
        link = link.__cause__
    return None


def is_outage_answer(status: int, code: str | None) -> bool:
    """Throttling and known workspace-wide failures cannot justify reordering rows."""
    return status < 500 or code in SERVER_WIDE_5XX_CODES


def park_code(status: int, code: str | None) -> str:
    """Keep only bounded plain identifiers in parked gauges and warnings."""
    return code if code is not None and _REPORTABLE_CODE.fullmatch(code) else f"http_{status}"

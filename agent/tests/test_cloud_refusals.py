"""Pure classification of cloud refusals without sending or changing the journal."""

from __future__ import annotations

import pytest

from procuremate_agent.cloud.refusals import (
    ROW_DETERMINISTIC_5XX_CODES,
    SERVER_WIDE_5XX_CODES,
    answered_status,
    classify_result_refusal,
    is_outage_answer,
    park_code,
)
from procuremate_agent.cloud.transport import NonRetryableError, TransportError


@pytest.mark.parametrize(
    "status,code,expected",
    [
        (403, "plan_required", "hold"),
        (409, "monitoring_config_changed", "discard_stale"),
        (409, "catalog_config_changed", "discard_stale"),
        (409, "idempotency_conflict", "discard_invalid"),
        (400, None, "discard_invalid"),
        (400, "unknown", "discard_invalid"),
        (413, None, "discard_invalid"),
        (413, "plan_required", "discard_invalid"),
        (422, None, "discard_invalid"),
        (422, "unknown", "discard_invalid"),
        (422, "monitoring_config_changed", "discard_invalid"),
        (404, "camera_not_found", "park"),
        (402, None, "park"),
        (403, None, "park"),
        (403, "unknown", "park"),
        (403, "monitoring_config_changed", "park"),
        (404, "plan_required", "park"),
        (409, None, "park"),
        (409, "unknown", "park"),
        (426, "helper_update_required", "park"),
        (499, "unknown", "park"),
    ],
)
def test_result_refusal_table(status: int, code: str | None, expected: str) -> None:
    assert classify_result_refusal(status, code) == expected


def test_answered_status_preserves_direct_permanent_refusal() -> None:
    error = NonRetryableError("refused", status=404, code="camera_not_found")
    assert answered_status(error) == (404, "camera_not_found")


def test_answered_status_finds_the_first_answer_in_a_cause_chain() -> None:
    older = TransportError("older", status=500, code="internal")
    answered = TransportError("answered", status=503, code="catalog_config_unavailable")
    answered.__cause__ = older
    wrapper = RuntimeError("wrapper")
    wrapper.__cause__ = answered
    exhausted = TransportError("attempts exhausted")
    exhausted.__cause__ = wrapper
    assert answered_status(exhausted) == (503, "catalog_config_unavailable")


def test_answered_status_accepts_an_uncoded_transport_answer() -> None:
    assert answered_status(TransportError("answered", status=503)) == (503, None)


def test_network_only_cause_chain_has_no_answer() -> None:
    exhausted = TransportError("attempts exhausted")
    exhausted.__cause__ = OSError("offline")
    assert answered_status(exhausted) is None
    assert answered_status(OSError("offline")) is None


def test_error_code_sets_distinguish_outages_from_deterministic_row_failures() -> None:
    assert SERVER_WIDE_5XX_CODES == frozenset(
        {
            "helper_update_required",
            "recognition_not_configured",
            "agent_auth_unavailable",
            "camera_lookup_unavailable",
            "rate_limit_unavailable",
        }
    )
    assert ROW_DETERMINISTIC_5XX_CODES == frozenset({"catalog_config_unavailable"})
    assert not SERVER_WIDE_5XX_CODES & ROW_DETERMINISTIC_5XX_CODES


@pytest.mark.parametrize("status", [408, 425, 429])
def test_transient_client_answers_stop_the_flush(status: int) -> None:
    assert is_outage_answer(status, None)


@pytest.mark.parametrize(
    "code",
    [
        "helper_update_required",
        "recognition_not_configured",
        "agent_auth_unavailable",
        "camera_lookup_unavailable",
        "rate_limit_unavailable",
    ],
)
def test_known_server_wide_answers_stop_the_flush(code: str) -> None:
    assert is_outage_answer(503, code)


@pytest.mark.parametrize(
    "status,code", [(500, None), (500, "internal"), (503, "catalog_config_unavailable")]
)
def test_other_server_answers_need_row_evidence_before_parking(
    status: int, code: str | None
) -> None:
    assert not is_outage_answer(status, code)


@pytest.mark.parametrize("code", ["camera_not_found", "http_503", "a" * 40])
def test_park_code_retains_only_plain_identifiers(code: str) -> None:
    assert park_code(404, code) == code


@pytest.mark.parametrize(
    "code",
    [
        None,
        "",
        "CAMERA_NOT_FOUND",
        "a" * 41,
        "camera_not_found\n",
        "rtsp://private:password@192.0.2.1/stream",
        "caf\u00e9",
    ],
)
def test_park_code_replaces_unreportable_values_with_status(code: str | None) -> None:
    assert park_code(503, code) == "http_503"

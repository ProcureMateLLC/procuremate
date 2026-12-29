from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from procuremate_agent.cloud.buffer import OfflineBuffer
from procuremate_agent.cloud.semantic_results import build_semantic_result
from procuremate_agent.cloud.transport import CloudTransport
from procuremate_agent.inference.clip import ClipMovement, movement_candidate, read_movement
from procuremate_agent.inference.diagnostics import QUESTION_CAUSES, LossCounters
from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.pipeline import CameraReachPipeline
from procuremate_agent.inference.semantic_observation import MovementCandidate, ObservedProduct

PRODUCT = ObservedProduct(
    name="Rice",
    brand="Acme",
    variant="Brown",
    size="1 kg",
    package_type="bag",
    visible_text="Acme Brown Rice 1 kg",
    identity_readable=True,
    quantity=3,
)
CANDIDATE = MovementCandidate("observed_movement", PRODUCT, 3, "added")
CONTEXT = dict(
    camera_id="11111111-1111-4111-a111-111111111111",
    room_id="22222222-2222-4222-a222-222222222222",
    request_id="semantic-event-1",
    captured_at="2026-09-02T12:00:00Z",
    config_revision="monitoring-v1:test",
    model_id="sha256:" + "a" * 64,
    policy_id="sha256:" + "b" * 64,
)


def test_stock_evidence_reaches_the_durable_result_without_multiplying_twice() -> None:
    evidence = dict(
        kind="beverage_pack",
        packages_moved=1,
        units_per_package=6,
        label_text="6 BOTTLES",
        before=0,
        after=6,
    )
    raw = {
        "seconds": 2.0,
        "direction": "added",
        "product": dict(
            name="WATER",
            brand="",
            variant="",
            size="",
            package_type="bottle",
            visible_text="WATER 6 BOTTLES",
            identity_readable=True,
            quantity=6,
        ),
        "catalog_selection": {
            "contract": "room-catalog-v1",
            "snapshot_id": "sha256:" + "c" * 64,
            "status": "not_on_list",
            "inventory_item_id": None,
        },
        "quantity_evidence": evidence,
    }
    _, movement = read_movement(raw)
    assert movement is not None
    payload = build_semantic_result(movement_candidate(movement), **CONTEXT)
    assert payload["observation"]["quantity"] == 6
    assert payload["quantity_evidence"] == evidence


def test_an_unchecked_count_publishes_its_label_and_choice_without_evidence() -> None:
    # keeps-identity-v2 (WS4-T2): a kept product whose count the route could not check.
    raw = {
        "seconds": 1.0,
        "direction": "removed",
        "product": dict(
            name="Total Care",
            brand="Listerine",
            variant="",
            size="",
            package_type="bottle",
            visible_text="LISTERINE TOTAL CARE",
            identity_readable=True,
            quantity=1,
        ),
        "catalog_selection": {
            "contract": "room-catalog-v1",
            "snapshot_id": "sha256:" + "c" * 64,
            "status": "matched",
            "inventory_item_id": "44444444-4444-4444-8444-444444444444",
        },
        "quantity_evidence": None,
    }
    _, movement = read_movement(raw)
    assert movement is not None
    payload = build_semantic_result(movement_candidate(movement), **CONTEXT)
    assert "quantity_evidence" not in payload
    assert payload["observation"]["quantity"] == 1
    assert payload["catalog_selection"] == raw["catalog_selection"]
    assert payload["observed_label"] == {
        "visible_text": "LISTERINE TOTAL CARE",
        "identity_readable": True,
    }


@pytest.mark.parametrize("quantity,after", [(1, 6), (6, 7)])
def test_helper_rejects_a_stock_transition_that_disagrees_with_the_quantity(
    quantity: int, after: int
) -> None:
    _, movement = read_movement(
        {
            "seconds": 2.0,
            "direction": "added",
            "product": {**PRODUCT.model_dump(), "quantity": quantity},
            "quantity_evidence": dict(
                kind="individual",
                packages_moved=quantity,
                units_per_package=1,
                label_text="",
                before=0,
                after=after,
            ),
        }
    )
    assert movement is None


def test_measured_packages_and_event_identity_survive_transport() -> None:
    payload = build_semantic_result(CANDIDATE, **CONTEXT)
    assert payload["contract"] == "semantic-v1"
    assert payload["agent_request_id"] == CONTEXT["request_id"]
    observation = payload["observation"]
    assert observation["quantity"] == 3
    assert observation["quantity_basis"] == "package_count"
    assert observation["product"] == dict(
        name="Rice",
        brand="Acme",
        variant="Brown",
        size="1 kg",
        package_type="bag",
    )
    assert "confidence" not in observation
    assert "catalog_version" not in payload
    assert "evidence" not in payload
    assert "catalog_selection" not in payload
    assert "observed_label" not in payload


def test_take_direction_is_preserved_with_only_local_evidence_count() -> None:
    payload = build_semantic_result(
        replace(CANDIDATE, direction="taken"), **CONTEXT, evidence_pairs=2
    )
    assert payload["observation"]["direction"] == "taken"
    assert payload["evidence"] == {"pairs": 2}


@pytest.mark.parametrize(
    "candidate",
    [
        MovementCandidate("movement_unresolved"),
        replace(CANDIDATE, quantity=1),
        replace(CANDIDATE, direction=None),
        replace(CANDIDATE, reason="observations_disagree"),
        replace(CANDIDATE, product=PRODUCT.model_copy(update={"identity_readable": False})),
    ],
)
def test_unresolved_or_inconsistent_candidates_cannot_claim_measured_facts(
    candidate: MovementCandidate,
) -> None:
    with pytest.raises(ValueError, match="measured"):
        build_semantic_result(candidate, **CONTEXT)


def test_unpinned_model_is_refused() -> None:
    with pytest.raises(ValueError, match="content-addressed"):
        build_semantic_result(CANDIDATE, **{**CONTEXT, "model_id": "unverified-model:latest"})


def test_a_size_the_camera_could_not_read_travels_as_empty_not_as_a_refusal() -> None:
    # Net quantity is ~3 mm print. The gate in the database decides what a
    # size-less reading may do: recognise a stocked product, never create one.
    sizeless = replace(CANDIDATE, product=PRODUCT.model_copy(update={"size": ""}))
    payload = build_semantic_result(sizeless, **CONTEXT)
    assert payload["observation"]["product"]["size"] == ""


def _catalog_candidate(status: str = "matched") -> MovementCandidate:
    return movement_candidate(
        ClipMovement.model_validate(
            {
                "seconds": 1.0,
                "direction": "added",
                "product": PRODUCT.model_dump(),
                "catalog_selection": {
                    "contract": "room-catalog-v1",
                    "snapshot_id": "sha256:" + "c" * 64,
                    "status": status,
                    "inventory_item_id": (
                        "12345678-1234-4234-8234-123456789abc" if status == "matched" else None
                    ),
                },
            }
        )
    )


@pytest.mark.parametrize("status", ["matched", "not_on_list", "uncertain"])
def test_catalog_metadata_and_label_are_siblings_of_the_unchanged_observation(status: str) -> None:
    candidate = _catalog_candidate(status)
    payload = build_semantic_result(candidate, **CONTEXT)
    assert candidate.catalog_selection is not None
    assert payload["catalog_selection"] == candidate.catalog_selection.model_dump(mode="json")
    assert payload["observed_label"] == {
        "visible_text": PRODUCT.visible_text,
        "identity_readable": True,
    }
    assert payload["observation"] == build_semantic_result(CANDIDATE, **CONTEXT)["observation"]


def test_a_matched_reading_with_the_brand_as_its_name_publishes_without_the_brand() -> None:
    selection = {
        "contract": "room-catalog-v1",
        "snapshot_id": "sha256:" + "c" * 64,
        "status": "matched",
        "inventory_item_id": "5f910126-f90e-5737-b724-e7c6ea06ff52",
    }
    candidate = movement_candidate(
        ClipMovement.model_validate(
            {
                "seconds": 3.0,
                "direction": "removed",
                "product": {
                    "name": "LISTERINE",
                    "brand": "LISTERINE",
                    "variant": "TOTAL CARE",
                    "size": "",
                    "package_type": "bottle",
                    "visible_text": "LISTERINE TOTAL CARE",
                    "identity_readable": True,
                    "quantity": 1,
                },
                "catalog_selection": selection,
            }
        )
    )
    payload = build_semantic_result(candidate, **CONTEXT)
    assert payload["observation"]["product"] == {
        "name": "LISTERINE",
        "brand": "",
        "variant": "TOTAL CARE",
        "size": "",
        "package_type": "bottle",
    }
    assert payload["observed_label"]["visible_text"] == "LISTERINE TOTAL CARE"
    assert payload["catalog_selection"] == selection


def test_catalog_metadata_survives_durable_reopen_and_offline_retry(tmp_path: Path) -> None:
    payload = build_semantic_result(_catalog_candidate(), **CONTEXT)
    path = tmp_path / "catalog-results.db"
    buffer = OfflineBuffer(path)
    transport = CloudTransport("https://example.com", "test-token", buffer=buffer)
    assert transport.enqueue_result(payload) == CONTEXT["request_id"]
    buffer.close()

    # A process restart reloads only the JSON result, never the clip or a provider key.
    buffer = OfflineBuffer(path)
    sends: list[tuple[str, dict[str, object], dict[str, str]]] = []

    def send(
        url: str, body: dict[str, object], headers: dict[str, str]
    ) -> tuple[int, dict[str, object]]:
        sends.append((url, body, headers))
        return (503, {}) if len(sends) == 1 else (200, {"ok": True})

    transport = CloudTransport(
        "https://example.com", "test-token", buffer=buffer, sender=send, max_attempts=1
    )
    try:
        assert transport.flush() == 0
        assert buffer.count() == 1
        assert transport.flush() == 1
        assert buffer.count() == 0
        assert len(sends) == 2
        for url, sent, headers in sends:
            assert url.endswith("/api/agent/results")
            assert sent == payload
            assert headers["X-Request-Id"] == CONTEXT["request_id"]
            assert "X-ProcureMate-Clip-Contract" not in headers
    finally:
        buffer.close()


@pytest.mark.parametrize("cause", ["read_failed", "tied_arms"])
def test_a_question_reaches_the_cloud_without_its_cause(tmp_path: Path, cause: str) -> None:
    # Why a reach became a question rides the heartbeat counters (M15). The
    # strict result the cloud receives is the same card whatever the cause.
    questions = LossCounters(QUESTION_CAUSES)
    sent: list[dict[str, object]] = []

    def send(
        _url: str, body: dict[str, object], _headers: dict[str, str]
    ) -> tuple[int, dict[str, object]]:
        sent.append(body)
        return 200, {"ok": True}

    buffer = OfflineBuffer(tmp_path / "questions.db")
    transport = CloudTransport(
        "https://example.com", "test-token", buffer=buffer, sender=send, max_attempts=1
    )
    unused: Any = SimpleNamespace()
    pipeline = CameraReachPipeline(
        camera_id=CONTEXT["camera_id"],
        room_id=CONTEXT["room_id"],
        config_revision=CONTEXT["config_revision"],
        monitoring_box=NormalizedBox(x=0.2, y=0.2, width=0.6, height=0.6),
        pose_sampler=unused,
        clip_recognizer=unused,
        result_sink=transport.enqueue_result,
        request_id_factory=lambda: CONTEXT["request_id"],
        questions_by_cause=questions,
    )
    try:
        pipeline._emit_unidentified(  # noqa: SLF001
            1.0, captured_at=CONTEXT["captured_at"], cause=cause
        )
        assert transport.flush() == 1
    finally:
        buffer.close()
    assert sent == [
        {
            "camera_id": CONTEXT["camera_id"],
            "room_id": CONTEXT["room_id"],
            "agent_request_id": CONTEXT["request_id"],
            "captured_at": CONTEXT["captured_at"],
            "config_revision": CONTEXT["config_revision"],
            "outcome": "unidentified_grab",
            "note": "A shelf action could not be identified reliably. Inventory was not changed.",
        }
    ]
    assert questions.report()[cause] == {"since_report": 1, "total": 1}

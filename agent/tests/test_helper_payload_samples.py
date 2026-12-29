"""Capture the real outbound contract; never regenerate a published version from newer code."""

from __future__ import annotations

import json
import os
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from procuremate_agent.cloud.semantic_results import build_semantic_result
from procuremate_agent.cloud.state import ConnectedCamera
from procuremate_agent.inference.clip import ClipMovement, movement_candidate, read_movement
from procuremate_agent.inference.event_monitor import CaptureHealthSnapshot
from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.pipeline import CameraReachPipeline, review_hint, review_note
from procuremate_agent.main import Agent
from procuremate_agent.version import __version__
from tests.test_main import FakeConnectedStore, FakeCycleTransport, FakeStore

CAMERA_ID = "11111111-1111-4111-8111-111111111111"
ROOM_ID = "22222222-2222-4222-8222-222222222222"
CAPTURED_AT = "2026-10-01T12:00:00+00:00"
CONFIG_REVISION = "monitoring-v1:contract-sample"
SAMPLES_ROOT = Path(__file__).resolve().parents[2] / "fixtures/contracts/helper-payloads"


def capture_payloads(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> dict[str, Any]:
    """Exercise production builders using fake transport/credentials, never network or keyring."""
    transport = FakeCycleTransport(dropped_total=2, dropped_since_report=1)
    agent = Agent(
        agent_version=__version__,
        transport_factory=lambda _token: transport,
        store=FakeStore(),
        discover=lambda: [],
        resolve_stream=lambda *args, **kwargs: SimpleNamespace(),
        connected_store=FakeConnectedStore(
            [
                ConnectedCamera(camera_id=CAMERA_ID, mac=None, ip="192.0.2.1"),
            ]
        ),
        clock=lambda: CAPTURED_AT,
        monotonic=lambda: 100.0,
        rtsp_login_check=None,
        login_refusals_path=tmp_path / "login-refusals.json",
        run_id="33333333-3333-4333-8333-333333333333",
        run_started_at=CAPTURED_AT,
    )
    monkeypatch.setattr(
        agent._event_monitor_manager,
        "heartbeat_capture_health",
        lambda: CaptureHealthSnapshot(
            active_camera_ids=[CAMERA_ID],
            failed_camera_ids=[],
            login_rejected_camera_ids=[],
            camera_resume_markers={},
        ),
    )
    try:
        agent._send_heartbeat(transport)
    finally:
        assert agent._event_monitor_manager.close(timeout_s=2)
        assert agent._recognition_manager.stop(timeout_s=2, permanent=True)
    assert len(transport.heartbeat_calls) == 1

    _, movement = read_movement(
        {
            "seconds": 2.0,
            "direction": "added",
            "product": {
                "name": "WATER",
                "brand": "",
                "variant": "",
                "size": "",
                "package_type": "bottle",
                "visible_text": "WATER 6 BOTTLES",
                "identity_readable": True,
                "quantity": 6,
            },
            "catalog_selection": {
                "contract": "room-catalog-v1",
                "snapshot_id": "sha256:" + "c" * 64,
                "status": "not_on_list",
                "inventory_item_id": None,
            },
            "quantity_evidence": {
                "kind": "beverage_pack",
                "packages_moved": 1,
                "units_per_package": 6,
                "label_text": "6 BOTTLES",
                "before": 0,
                "after": 6,
            },
        }
    )
    assert movement is not None
    counted_result = build_semantic_result(
        movement_candidate(movement),
        camera_id=CAMERA_ID,
        room_id=ROOM_ID,
        request_id="counted-contract-sample",
        captured_at=CAPTURED_AT,
        config_revision=CONFIG_REVISION,
        model_id="sha256:" + "a" * 64,
        policy_id="sha256:" + "b" * 64,
        evidence_pairs=2,
    )

    unidentified_results: list[dict[str, object]] = []
    request_ids = iter(
        (
            "unidentified-contract-sample",
            "prefilled-question-contract-sample",
            "described-question-contract-sample",
        )
    )
    pipeline = CameraReachPipeline(
        camera_id=CAMERA_ID,
        room_id=ROOM_ID,
        config_revision=CONFIG_REVISION,
        monitoring_box=NormalizedBox(x=0, y=0, width=1, height=1),
        pose_sampler=SimpleNamespace(),
        clip_recognizer=SimpleNamespace(),
        result_sink=unidentified_results.append,
        request_id_factory=lambda: next(request_ids),
        monotonic=lambda: 100.0,
    )
    pipeline._emit_unidentified(100.0, captured_at=CAPTURED_AT)
    # A movement the reader named but could not place offers its label and count
    # as hints for a person to choose the item and confirm the unit (Helper 0.3.23).
    unsure = ClipMovement.model_validate(
        {
            "seconds": 1.0,
            "direction": "uncertain",
            "product": {
                "name": "Rubbing Alcohol",
                "brand": "Leader",
                "variant": "91%",
                "size": "",
                "package_type": "bottle",
                "visible_text": "LEADER Rubbing Alcohol 91%",
                "identity_readable": True,
                "quantity": 2,
            },
        }
    )
    pipeline._emit_unidentified(
        100.0,
        captured_at=CAPTURED_AT,
        cause="movement_unreadable",
        review=review_hint(unsure),
    )
    # A product whose label could not be read: the reader's description rides the
    # note, never item_name, so a description cannot masquerade as a read label (Helper 0.3.23).
    described = ClipMovement.model_validate(
        {
            "seconds": 1.0,
            "direction": "added",
            "product": {
                "name": "White plastic tub",
                "brand": "",
                "variant": "",
                "size": "",
                "package_type": "each",
                "visible_text": "",
                "identity_readable": False,
                "quantity": 3,
            },
        }
    )
    pipeline._emit_unidentified(
        100.0,
        captured_at=CAPTURED_AT,
        cause="movement_unreadable",
        note=review_note(described),
        review=review_hint(described),
    )
    assert len(unidentified_results) == 3
    return {
        "helper_version": __version__,
        "heartbeats": transport.heartbeat_calls,
        "results": [counted_result, *unidentified_results],
    }


def test_helper_payload_samples(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    sample = capture_payloads(monkeypatch, tmp_path)
    destination = SAMPLES_ROOT / f"{__version__}.json"
    if os.environ.get("PROCUREMATE_UPDATE_CONTRACT_SAMPLES") == "1":
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_text(
            json.dumps(sample, indent=2, sort_keys=True) + "\n", encoding="utf-8", newline="\n"
        )
    assert destination.exists(), (
        f"Missing Helper payload sample {destination.name}. From agent/, regenerate with "
        "PROCUREMATE_UPDATE_CONTRACT_SAMPLES=1 python -B -m pytest "
        "tests/test_helper_payload_samples.py. "
        "Published versions must be generated from their release tag and its dependency lock."
    )
    assert json.loads(destination.read_text(encoding="utf-8")) == sample, (
        "Helper payloads changed. Raise the Helper version before regenerating its sample; "
        "never overwrite a published version with newer runtime behavior."
    )

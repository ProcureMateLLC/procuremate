from pathlib import Path
from unittest.mock import patch

import cv2
import numpy as np

from procuremate_agent.evidence.recording import LocalEvidenceRecorder
from procuremate_agent.evidence.store import EvidenceStore


def test_records_the_two_selected_crops_under_the_result_id(tmp_path: Path) -> None:
    store = EvidenceStore(tmp_path)
    recorder = LocalEvidenceRecorder(store)
    before = np.full((64, 64, 3), 30, dtype=np.uint8)
    after = np.full((64, 64, 3), 190, dtype=np.uint8)

    assert recorder("request-123", [(before, after)]) == 1
    for side, expected in (("before", 30), ("after", 190)):
        encoded = store.read("request-123", 0, side)
        assert encoded is not None
        decoded = cv2.imdecode(np.frombuffer(encoded, dtype=np.uint8), cv2.IMREAD_COLOR)
        assert decoded.shape == (64, 64, 3)
        assert abs(float(decoded.mean()) - expected) < 2


def test_records_every_view_in_the_existing_four_pair_store(tmp_path: Path) -> None:
    store = EvidenceStore(tmp_path)
    pairs = [
        (np.full((64, 64, 3), i * 25, np.uint8), np.full((64, 64, 3), 100 + i * 25, np.uint8))
        for i in range(4)
    ]
    assert LocalEvidenceRecorder(store)("all-views", pairs) == 4
    for i in range(4):
        for side, expected in (("before", i * 25), ("after", 100 + i * 25)):
            encoded = store.read("all-views", i, side)
            assert encoded is not None
            decoded = cv2.imdecode(np.frombuffer(encoded, np.uint8), cv2.IMREAD_COLOR)
            assert abs(float(decoded.mean()) - expected) < 2


def test_disk_failure_does_not_drop_the_inventory_question(tmp_path: Path) -> None:
    store = EvidenceStore(tmp_path)
    recorder = LocalEvidenceRecorder(store)
    crop = np.zeros((64, 64, 3), dtype=np.uint8)
    with patch.object(store, "record", side_effect=OSError("disk full")):
        assert recorder("request-123", [(crop, crop)]) == 0


def test_encoding_failure_never_records_a_partial_pair(tmp_path: Path) -> None:
    store = EvidenceStore(tmp_path)
    recorder = LocalEvidenceRecorder(store)
    crop = np.zeros((64, 64, 3), dtype=np.uint8)
    with patch("procuremate_agent.evidence.recording.cv2.imencode", return_value=(False, None)):
        assert recorder("request-123", [(crop, crop)]) == 0
    assert store.pair_count("request-123") == 0


def test_workspace_relink_cannot_read_the_previous_agents_evidence(tmp_path: Path) -> None:
    active_agent: list[str | None] = ["agent-a"]
    store = EvidenceStore(tmp_path, scope_provider=lambda: active_agent[0])
    crop = np.zeros((64, 64, 3), dtype=np.uint8)
    recorder = LocalEvidenceRecorder(store)
    assert recorder("old-request", [(crop, crop)]) == 1
    assert store.pair_count("old-request") == 1

    for new_scope in (None, "agent-b"):
        active_agent[0] = new_scope
        assert store.pair_count("old-request") == 0
        assert store.read("old-request", 0, "before") is None
    active_agent[0] = None
    assert recorder("unpaired-request", [(crop, crop)]) == 0


def test_expired_evidence_is_unreadable_even_without_another_write(tmp_path: Path) -> None:
    now = [1_000_000.0]
    store = EvidenceStore(tmp_path, clock=lambda: now[0])
    crop = np.zeros((64, 64, 3), dtype=np.uint8)
    assert LocalEvidenceRecorder(store)("request", [(crop, crop)]) == 1
    now[0] += 8 * 86400
    assert store.pair_count("request") == 0
    assert store.read("request", 0, "before") is None

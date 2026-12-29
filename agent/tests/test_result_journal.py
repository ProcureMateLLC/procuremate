from __future__ import annotations

import pytest

from procuremate_agent.cloud.buffer import OfflineBuffer
from procuremate_agent.cloud.transport import CloudTransport, TransportError


def test_enqueue_result_is_durable_fifo_and_preserves_request_id(tmp_path) -> None:
    buffer = OfflineBuffer(tmp_path / "offline.db")
    transport = CloudTransport("https://example.com", "token", buffer=buffer)
    payload = {
        "camera_id": "camera-1",
        "agent_request_id": "request-123",
        "outcome": "unidentified_grab",
    }

    assert transport.enqueue_result(payload) == "request-123"
    pending = buffer.pending()
    assert len(pending) == 1
    assert pending[0].path == "/api/agent/results"
    assert pending[0].payload == payload


def test_enqueue_result_adds_one_stable_id_without_mutating_caller(tmp_path) -> None:
    buffer = OfflineBuffer(tmp_path / "offline.db")
    transport = CloudTransport("https://example.com", "token", buffer=buffer)
    payload = {"outcome": "unidentified_grab"}

    request_id = transport.enqueue_result(payload)
    assert payload == {"outcome": "unidentified_grab"}
    assert buffer.pending()[0].payload["agent_request_id"] == request_id


def test_enqueue_result_requires_the_durable_journal() -> None:
    transport = CloudTransport("https://example.com", "token")
    with pytest.raises(TransportError, match="durable"):
        transport.enqueue_result({"outcome": "unidentified_grab"})

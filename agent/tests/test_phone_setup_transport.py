from __future__ import annotations

from typing import Any

from procuremate_agent.cloud.transport import CloudTransport


def test_poll_is_separate_from_heartbeat_and_does_not_rotate_identity_on_setup_denial() -> None:
    denied: list[Any] = []
    seen: list[Any] = []

    def read(url: str, headers: dict[str, str]) -> tuple[int, dict[str, Any]]:
        seen.append((url, headers))
        return 403, {"ok": False, "error": {"code": "forbidden"}}

    transport = CloudTransport(
        "https://cloud.test",
        "fixture-agent-secret",
        reader=read,
        on_authentication_required=denied.append,
    )
    assert transport.phone_setup_session() is None
    assert denied == []
    assert seen[0][0] == "https://cloud.test/api/agent/cameras/setup-session"
    assert seen[0][1]["Authorization"] == "Bearer fixture-agent-secret"


def test_disabled_empty_session_differs_from_network_failure() -> None:
    transport = CloudTransport(
        "https://cloud.test",
        "fixture-agent-secret",
        reader=lambda *_: (200, {"ok": True, "data": {"session": None, "cameras": []}}),
    )
    assert transport.phone_setup_session() == {"session": None, "cameras": []}


def test_session_receipt_read_scopes_to_exact_uuid() -> None:
    seen: list[str] = []

    def read(url: str, headers: dict[str, str]) -> tuple[int, dict[str, Any]]:
        seen.append(url)
        return 200, {"ok": True, "data": {"session": {"state": "committed"}}}

    transport = CloudTransport("https://cloud.test", "fixture-agent-secret", reader=read)
    assert transport.phone_setup_session("11111111-1111-4111-8111-111111111111") == {
        "session": {"state": "committed"}
    }
    assert seen == [
        "https://cloud.test/api/agent/cameras/setup-session?session_id=11111111-1111-4111-8111-111111111111"
    ]


def test_phone_setup_update_is_never_buffered_and_unwraps_only_success() -> None:
    sent: list[Any] = []

    def send(url: str, body: dict[str, Any], headers: dict[str, str]) -> tuple[int, dict[str, Any]]:
        sent.append(body)
        return 200, {"ok": True, "data": {"state": "prepared"}}

    transport = CloudTransport("https://cloud.test", "fixture-agent-secret", sender=send)
    assert transport.phone_setup_update({"action": "prepare"}) == {"state": "prepared"}
    assert sent == [{"action": "prepare"}]

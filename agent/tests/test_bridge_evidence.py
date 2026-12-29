"""The bridge's /evidence surface (PM-475): local-only viewing, gated reads."""

from __future__ import annotations

import http.client
import json
import shutil
import subprocess
import threading
from http.server import ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

from procuremate_agent.bridge.server import (
    _EVIDENCE_JS,
    BridgeDeps,
    BridgeSessionStore,
    make_handler,
)
from procuremate_agent.bridge.state import RuntimeState
from procuremate_agent.evidence.store import EvidenceStore

JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 32 + b"\xff\xd9"


class _Server:
    def __init__(self, deps: BridgeDeps) -> None:
        self._httpd = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(deps))
        self.port = self._httpd.server_address[1]
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)
        self._thread.start()

    def request(
        self,
        path: str,
        *,
        method: str = "GET",
        body: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, bytes, str]:
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            connection.request(
                method,
                path,
                body=json.dumps(body) if body is not None else None,
                headers=headers or {},
            )
            response = connection.getresponse()
            return response.status, response.read(), response.getheader("Content-Type") or ""
        finally:
            connection.close()

    def close(self) -> None:
        self._httpd.shutdown()
        self._httpd.server_close()


@pytest.fixture
def harness(tmp_path: Path) -> Any:
    store = EvidenceStore(tmp_path)
    store.record("req-1", [(JPEG, JPEG + b"A"), (JPEG, JPEG)])
    state = RuntimeState(version="0.0.0-test")
    state.mark_paired("11111111-1111-4111-8111-111111111111")
    deps = BridgeDeps(
        state,
        resolve_stream=lambda *args, **kwargs: None,
        credential_store=object(),
        connected_store=_FakeConnectedStore(),
        evidence_store=store,
        authorize_browser=lambda _assertion: 400.0,
    )
    server = _Server(deps)
    try:
        status, body, _ = server.request(
            "/authorize",
            method="POST",
            body={"assertion": "signed-setup-assertion"},
            headers={"Origin": "https://www.procuremateai.com"},
        )
        assert status == 200
        yield server, json.loads(body)["session"]
    finally:
        server.close()


class _FakeConnectedStore:
    def all(self) -> list[Any]:
        return []

    def get(self, _camera_id: str) -> Any | None:
        return None


def test_viewer_page_serves_to_a_plain_navigation(harness: Any, monkeypatch: Any) -> None:
    monkeypatch.setenv("PROCUREMATE_CLOUD_URL", "https://camera-preview.example")
    server, _token = harness

    status, body, content_type = server.request("/evidence/req-1")

    assert status == 200
    assert "text/html" in content_type
    assert b"data-request-id='req-1'" in body
    assert b"Before" in body
    assert b"href='https://camera-preview.example/inventory?tab=needs_review'" in body
    assert b"Back to inventory review" in body
    assert b"Selected before-and-after views" in body
    assert b"exact pictures" not in body


def test_meta_and_images_require_the_gate(harness: Any) -> None:
    server, session = harness

    assert server.request("/evidence/req-1/meta")[0] == 403
    assert server.request("/evidence/req-1/0/before.jpg")[0] == 403

    status, body, _type = server.request(f"/evidence/req-1/meta?session={session}")
    assert status == 200
    assert json.loads(body)["pairs"] == 2

    status, body, content_type = server.request(f"/evidence/req-1/0/after.jpg?session={session}")
    assert status == 200
    assert content_type == "image/jpeg"
    assert body == JPEG + b"A"


def test_unknown_event_reads_as_nothing_stored(harness: Any) -> None:
    server, session = harness

    status, body, _type = server.request(f"/evidence/no-such/meta?session={session}")
    assert status == 200
    assert json.loads(body)["pairs"] == 0
    assert server.request(f"/evidence/no-such/0/before.jpg?session={session}")[0] == 404


def test_traversal_and_malformed_paths_answer_404(harness: Any) -> None:
    server, session = harness

    assert server.request(f"/evidence/req-1/9/before.jpg?session={session}")[0] == 404
    assert server.request(f"/evidence/req-1/x/before.jpg?session={session}")[0] == 404
    assert server.request(f"/evidence/req-1/0/sideways.jpg?session={session}")[0] == 404
    # An id that could traverse never becomes a path; it reads as not-found.
    assert server.request(f"/evidence/..%2F..%2Fsecrets/meta?session={session}")[0] == 200
    status, body, _type = server.request(f"/evidence/..%2F..%2Fsecrets/meta?session={session}")
    assert json.loads(body)["pairs"] == 0


def test_evidence_script_is_served(harness: Any) -> None:
    server, _token = harness

    status, body, content_type = server.request("/evidence.js")

    assert status == 200
    assert "javascript" in content_type
    assert b"authorize" in body


@pytest.mark.parametrize("relinking", [False, True])
@pytest.mark.parametrize("query_name", ["token", "session"])
@pytest.mark.parametrize("resource", ["meta", "0/before.jpg", "0/after.jpg"])
def test_unpaired_bootstrap_token_never_reads_saved_evidence(
    tmp_path: Path, relinking: bool, query_name: str, resource: str
) -> None:
    store = EvidenceStore(tmp_path)
    store.record("req-1", [(JPEG, JPEG + b"A")])
    state = RuntimeState(version="test")
    if relinking:
        state.mark_paired("11111111-1111-4111-8111-111111111111")
        state.mark_relinking()
    server = _Server(
        BridgeDeps(
            state,
            resolve_stream=lambda *_args, **_kwargs: None,
            credential_store=object(),
            connected_store=_FakeConnectedStore(),
            evidence_store=store,
        )
    )
    try:
        status, body, content_type = server.request(
            f"/evidence/req-1/{resource}?{query_name}={state.bridge_token}"
        )
        assert status == 403
        assert json.loads(body) == {"error": "bad_token"}
        assert content_type != "image/jpeg"
    finally:
        server.close()


def test_evidence_session_is_short_lived_and_cannot_authorize_setup_or_other_events(
    tmp_path: Path,
) -> None:
    now = [100.0]
    sessions = BridgeSessionStore(clock=lambda: now[0])
    store = EvidenceStore(tmp_path)
    store.record("req-1", [(JPEG, JPEG)])
    store.record("req-2", [(JPEG, JPEG)])
    state = RuntimeState(version="test")
    state.mark_paired("agent-1")
    calls: list[tuple[str, str]] = []
    deps = BridgeDeps(
        state,
        resolve_stream=lambda *_args, **_kwargs: None,
        credential_store=object(),
        connected_store=_FakeConnectedStore(),
        bridge_sessions=sessions,
        evidence_store=store,
        authorize_evidence=lambda assertion, request_id: (
            calls.append((assertion, request_id)) or 400.0
        ),
    )
    server = _Server(deps)
    origin = {"Origin": f"http://127.0.0.1:{server.port}"}
    try:
        status, body, _ = server.request(
            "/evidence-authorize",
            method="POST",
            headers=origin,
            body={"assertion": "signed-assertion", "agent_request_id": "req-1"},
        )
        assert status == 200
        authorization = json.loads(body)
        token = authorization["session"]
        assert authorization["expires_at"] == 400.0
        assert calls == [("signed-assertion", "req-1")]
        assert server.request(f"/evidence/req-1/meta?session={token}")[0] == 200
        assert server.request(f"/evidence/req-1/0/before.jpg?session={token}")[1] == JPEG
        assert server.request(f"/evidence/req-2/meta?session={token}")[0] == 403
        assert server.request(f"/evidence/req-2/0/before.jpg?session={token}")[0] == 403
        assert server.request(f"/snapshot/camera?session={token}")[0] == 403
        headers = {**origin, "X-Bridge-Session": token}
        assert server.request("/state", headers=headers)[0] == 403
        assert (
            server.request(
                "/preview/start", method="POST", headers=headers, body={"key": "camera"}
            )[0]
            == 403
        )
        assert server.request("/credentials", method="POST", headers=headers, body={})[0] == 403
        assert sessions.valid(token, "agent-1") is False
        setup_token = sessions.issue(600.0, "agent-1")
        assert (
            server.request("/state", headers={**origin, "X-Bridge-Session": setup_token})[0] == 200
        )
        assert server.request(f"/evidence/req-2/meta?session={setup_token}")[0] == 200
        state.mark_relinking()
        assert server.request(f"/evidence/req-1/meta?session={token}")[0] == 403
        state.mark_paired("agent-2")
        assert server.request(f"/evidence/req-1/meta?session={token}")[0] == 403
        state.mark_paired("agent-1")
        now[0] = 400.0
        assert server.request(f"/evidence/req-1/meta?session={token}")[0] == 403
        sessions.clear()
        assert not sessions.valid(token, "agent-1", evidence_request_id="req-1")
    finally:
        server.close()


@pytest.mark.parametrize("failure", ["origin", "request_id", "unpaired", "expired", "relinked"])
def test_evidence_authorization_refuses_invalid_grants(tmp_path: Path, failure: str) -> None:
    sessions = BridgeSessionStore(clock=lambda: 100.0)
    state = RuntimeState(version="test")
    if failure != "unpaired":
        state.mark_paired("agent-1")

    def authorize(_assertion: str, _request_id: str) -> float:
        if failure == "relinked":
            state.mark_paired("agent-2")
        return 99.0 if failure == "expired" else 400.0

    deps = BridgeDeps(
        state,
        resolve_stream=lambda *_args, **_kwargs: None,
        credential_store=object(),
        connected_store=_FakeConnectedStore(),
        bridge_sessions=sessions,
        evidence_store=EvidenceStore(tmp_path),
        authorize_evidence=authorize,
    )
    server = _Server(deps)
    try:
        status, body, _ = server.request(
            "/evidence-authorize",
            method="POST",
            headers={
                "Origin": "https://evil.example"
                if failure == "origin"
                else f"http://127.0.0.1:{server.port}"
            },
            body={
                "assertion": "private-assertion",
                "agent_request_id": "../req-1" if failure == "request_id" else "req-1",
            },
        )
        assert status == {"origin": 403, "request_id": 422, "unpaired": 409}.get(failure, 403)
        assert "session" not in json.loads(body)
        assert b"private-assertion" not in body
    finally:
        server.close()


@pytest.mark.parametrize(
    ("return_to", "expected"),
    [
        (
            "/inventory/review?reviewPage=2&camera=cam-1#camera-review-result-2",
            "https://app.example/inventory/review?reviewPage=2&camera=cam-1#camera-review-result-2",
        ),
        ("https://evil.example/inventory/review", None),
        ("//evil.example/inventory/review", None),
        ("javascript:alert(1)", None),
        ("https://user:pass@app.example/inventory/review", None),
        ("/settings", None),
        ("/inventory/review/../../settings", None),
        ("https://[malformed", None),
    ],
)
def test_evidence_return_stays_on_configured_review_origin(return_to, expected) -> None:
    node = shutil.which("node")
    if node is None:
        pytest.skip("Node is required to execute the evidence navigation script")
    program = r"""
const vm = require('node:vm');
const fs = require('node:fs');
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const fallback = 'https://app.example/inventory?tab=needs_review';
const back = { href: fallback };
const requests = [];
const history = [];
const mount = { getAttribute: () => 'req-1', innerHTML: '', textContent: '' };
vm.runInNewContext(input.script, {
  URL, URLSearchParams,
  document: { getElementById: id => id === 'evidence-back' ? back : mount },
  window: {
    location: {
      hash: '#assertion=private-test-assertion&returnTo=' + encodeURIComponent(input.returnTo),
      pathname: '/evidence/req-1',
    },
    history: { replaceState: (...args) => history.push(args) },
    setTimeout,
  },
  fetch: async (url, options) => {
    requests.push({ url, body: options && options.body });
    return { ok: true, json: async () => ({ session: 'local-test-session', pairs: 0 }) };
  },
});
setImmediate(() => process.stdout.write(JSON.stringify({ href: back.href, requests, history })));
"""
    result = subprocess.run(  # noqa: S603
        [node, "-e", program],
        input=json.dumps({"script": _EVIDENCE_JS.decode("utf-8"), "returnTo": return_to}),
        capture_output=True,
        text=True,
        timeout=10,
        check=True,
    )
    actual = json.loads(result.stdout)
    assert actual["href"] == (expected or "https://app.example/inventory?tab=needs_review")
    assert actual["requests"] == [
        {
            "url": "/evidence-authorize",
            "body": json.dumps(
                {"assertion": "private-test-assertion", "agent_request_id": "req-1"},
                separators=(",", ":"),
            ),
        },
        {"url": "/evidence/req-1/meta?session=local-test-session"},
    ]
    assert actual["history"] == [[None, "", "/evidence/req-1"]]


@pytest.mark.parametrize("grant", [False, True])
@pytest.mark.parametrize("remembered", [False, True])
def test_relinked_pictures_require_event_grant_and_remembered_scope(
    tmp_path: Path, grant: bool, remembered: bool
) -> None:
    scope = ["old"]
    store = EvidenceStore(tmp_path, scope_provider=lambda: scope[0])
    store.record("event-r", [(JPEG, JPEG)])
    store.record("event-s", [(JPEG, JPEG)])
    if remembered:
        store.remember_previous_scope("old")
    scope[0] = "new"
    state = RuntimeState(version="test")
    state.mark_paired("new")
    sessions = BridgeSessionStore(clock=lambda: 100.0)
    token = sessions.issue(400.0, "new", evidence_request_id="event-r" if grant else None)
    server = _Server(
        BridgeDeps(
            state,
            resolve_stream=lambda *_args: None,
            credential_store=object(),
            connected_store=_FakeConnectedStore(),
            evidence_store=store,
            bridge_sessions=sessions,
        )
    )
    try:
        status, body, _ = server.request(f"/evidence/event-r/meta?session={token}")
        assert status == 200
        allowed = grant and remembered
        assert json.loads(body)["pairs"] == (1 if allowed else 0)
        assert server.request(f"/evidence/event-r/0/before.jpg?session={token}")[0] == (
            200 if allowed else 404
        )
        assert (tmp_path / "evidence/event-r/agent-id").read_text() == ("new" if allowed else "old")
        assert (tmp_path / "evidence/event-s/agent-id").read_text() == "old"
        status, body, _ = server.request(f"/evidence/event-s/meta?session={token}")
        assert status == (403 if grant else 200)
        if not grant:
            assert json.loads(body)["pairs"] == 0
    finally:
        server.close()

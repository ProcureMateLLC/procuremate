from __future__ import annotations

import json
import logging
import threading
from collections.abc import Callable
from copy import deepcopy
from pathlib import Path
from typing import Any

import pytest

from procuremate_agent.models.sync import ModelManifestError, ModelSyncManager, _parse_manifest

MANIFEST = json.loads(
    (
        Path(__file__).resolve().parents[2] / "fixtures/contracts/agent-models-manifest.json"
    ).read_text(encoding="utf-8")
)


def test_the_shared_manifest_is_strictly_parsed() -> None:
    data = manifest()["data"]
    _parse_manifest(data)
    with pytest.raises(ModelManifestError, match="unexpected fields"):
        _parse_manifest({**data, "extra_field": True})


def manifest() -> dict[str, Any]:
    return deepcopy(MANIFEST)


class Clock:
    """Monotonic seconds that only move when a test says so."""

    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


def manager(
    *,
    reader: Callable[[str, dict[str, str]], tuple[int, dict[str, Any]]] | None = None,
    token_provider: Callable[[], str | None] = lambda: "current-link",
    stop: threading.Event | None = None,
    on_change: Callable[[bool], None] | None = None,
    clock: Callable[[], float] | None = None,
) -> ModelSyncManager:
    return ModelSyncManager(
        cloud_url="https://cloud.test/",
        token_provider=token_provider,
        stop_event=stop or threading.Event(),
        agent_version="0.3.0",
        json_reader=reader or (lambda _url, _headers: (200, manifest())),
        on_configuration_changed=on_change,
        **({"monotonic": clock} if clock is not None else {}),
    )


@pytest.mark.parametrize(
    ("status", "payload", "code"),
    [
        (401, {"error": {"code": "agent_token_invalid"}}, "agent_token_invalid"),
        (403, {"error": {"code": "agent_disabled"}}, "agent_disabled"),
        (426, {"error": {"code": "helper_update_required"}}, "helper_update_required"),
        (426, {}, "none"),
        (503, {"error": {"code": "helper_update_required"}}, "helper_update_required"),
        (503, {"error": {"code": "recognition_not_configured"}}, "recognition_not_configured"),
        (200, {"ok": False}, "invalid_manifest"),
        (200, {"ok": True, "data": {"schema_version": 4}}, "invalid_manifest"),
    ],
)
def test_definitive_configuration_refusals_log_once_until_the_refusal_changes(
    caplog: pytest.LogCaptureFixture, status: int, payload: dict[str, Any], code: str
) -> None:
    sync = manager(reader=lambda *_: (status, payload))
    with caplog.at_level(logging.WARNING, logger="agent.models.sync"):
        assert not sync.sync_once()
        assert not sync.sync_once()
        assert not sync.cloud_recognition_ready()
        sync.snapshot()
    assert [record.getMessage() for record in caplog.records] == [
        f"cloud recognition configuration refused: status={status} code={code}"
    ]


def test_configuration_refusal_logs_follow_status_code_and_recovery_transitions(
    caplog: pytest.LogCaptureFixture,
) -> None:
    replies = iter(
        [
            (403, {"error": {"code": "agent_disabled"}}),
            (403, {"error": {"code": "agent_disabled"}}),
            (403, {"error": {"code": "agent_token_invalid"}}),
            (401, {"error": {"code": "agent_token_invalid"}}),
            (200, manifest()),
            (403, {"error": {"code": "agent_disabled"}}),
            (403, {"error": {"code": "agent_disabled"}}),
        ]
    )
    sync = manager(reader=lambda *_: next(replies))
    with caplog.at_level(logging.WARNING, logger="agent.models.sync"):
        assert [sync.sync_once() for _ in range(7)] == [False] * 4 + [True, False, False]
    assert [record.getMessage() for record in caplog.records] == [
        "cloud recognition configuration refused: status=403 code=agent_disabled",
        "cloud recognition configuration refused: status=403 code=agent_token_invalid",
        "cloud recognition configuration refused: status=401 code=agent_token_invalid",
        "cloud recognition configuration refused: status=403 code=agent_disabled",
    ]


@pytest.mark.parametrize(
    "code", [None, 7, {}, "rtsp://name:secret@192.0.2.1", "injected\nline", "x" * 65]
)
def test_refusal_logs_never_include_unsafe_codes_or_reply_messages(
    caplog: pytest.LogCaptureFixture, code: object
) -> None:
    payload = {"error": {"code": code, "message": "private-reply-message"}, "private": "body"}
    sync = manager(reader=lambda *_: (401, payload))
    with caplog.at_level(logging.WARNING, logger="agent.models.sync"):
        assert not sync.sync_once()
        assert not sync.sync_once()
    assert [record.getMessage() for record in caplog.records] == [
        "cloud recognition configuration refused: status=401 code=none"
    ]


def test_transient_check_warnings_remain_separate_from_definitive_refusals(
    caplog: pytest.LogCaptureFixture,
) -> None:
    replies: list[Exception | tuple[int, dict[str, Any]]] = [
        (401, {}),
        OSError("private-network-message"),
        OSError("private-network-message"),
        (500, {}),
        (401, {}),
    ]

    def reader(*_: object) -> tuple[int, dict[str, Any]]:
        reply = replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return reply

    sync = manager(reader=reader)
    with caplog.at_level(logging.WARNING, logger="agent.models.sync"):
        assert [sync.sync_once() for _ in range(5)] == [False] * 5
    assert [record.getMessage() for record in caplog.records] == [
        "cloud recognition configuration refused: status=401 code=none",
        "cloud recognition check failed: OSError",
        "cloud recognition check failed: OSError",
        "cloud recognition configuration refused: status=401 code=none",
    ]


def test_cloud_v5_readiness_requires_successful_authenticated_check() -> None:
    requests: list[tuple[str, dict[str, str]]] = []
    notices: list[bool] = []

    def reader(url: str, headers: dict[str, str]) -> tuple[int, dict[str, Any]]:
        requests.append((url, headers))
        return 200, manifest()

    sync = manager(reader=reader, on_change=notices.append)
    assert not sync.cloud_recognition_ready()
    assert sync.sync_once()
    assert sync.cloud_recognition_ready()
    assert sync.snapshot() == {"status": "ready", "message": ""}
    assert notices == [True]
    assert requests == [
        (
            "https://cloud.test/api/agent/models",
            {
                "Accept": "application/json",
                "Authorization": "Bearer current-link",
                "X-ProcureMate-Model-Manifest": "5",
                "X-ProcureMate-Partial-Models": "1",
                "X-ProcureMate-Agent-Version": "0.3.0",
            },
        )
    ]


@pytest.mark.parametrize("version", [None, 1, 2, 3, 4, 6, True, 5.0, "5"])
def test_legacy_and_unknown_manifests_cannot_enable_a_local_fallback(version: object) -> None:
    payload = manifest()
    payload["data"]["schema_version"] = version
    sync = manager(reader=lambda _url, _headers: (200, payload))
    assert not sync.sync_once()
    assert not sync.cloud_recognition_ready()
    assert "requires cloud recognition configuration v5" in sync.snapshot()["message"]


@pytest.mark.parametrize(
    "patch",
    [
        {"recognition": {"mode": "local"}},
        {"recognition": None},
        {"artifacts": [{"role": "semantic", "url": "https://never-download.test/model"}]},
        {"required_roles": ["embedding"]},
        {"unavailable_roles": [{"role": "pose"}]},
        {"artifacts": None},
        {"model_id": "legacy-id"},
        {"url": "https://never-download.test/model"},
    ],
)
def test_cloud_reply_cannot_smuggle_local_models(patch: dict[str, Any]) -> None:
    payload = manifest()
    payload["data"].update(patch)
    sync = manager(reader=lambda _url, _headers: (200, payload))
    assert not sync.sync_once()
    assert not sync.cloud_recognition_ready()
    assert sync.snapshot()["status"] == "error"


@pytest.mark.parametrize("payload", [{}, {"ok": 1, "data": {}}, {"ok": True, "data": []}])
def test_malformed_success_cannot_enable_recognition(payload: dict[str, Any]) -> None:
    sync = manager(reader=lambda _url, _headers: (200, payload))
    assert not sync.sync_once()
    assert not sync.cloud_recognition_ready()


def test_unlinked_desktop_waits_without_network_call_and_notifies_runtime() -> None:
    notices: list[bool] = []
    sync = manager(
        token_provider=lambda: None,
        on_change=notices.append,
        reader=lambda *_: pytest.fail("unlinked Desktop made a request"),
    )
    assert not sync.sync_once()
    assert sync.snapshot()["status"] == "waiting_link"
    assert "Camera setup" in sync.snapshot()["message"]
    assert notices == [False]
    assert sync._retry_delay(False) == 30


@pytest.mark.parametrize(
    "status,payload,message",
    [
        (401, {}, "link this Desktop"),
        (403, {}, "link this Desktop"),
        (426, {"error": {"code": "helper_update_required"}}, "Update ProcureMate Desktop"),
        (426, {}, "Update ProcureMate Desktop"),
        # Below the server's minimum version: retryable for old Helpers, final here.
        (503, {"error": {"code": "helper_update_required"}}, "Update ProcureMate Desktop"),
        (503, {"error": {"code": "recognition_not_configured"}}, "not configured"),
    ],
)
def test_a_definitive_answer_revokes_prior_readiness_at_once(
    status: int, payload: dict[str, Any], message: str
) -> None:
    replies = iter([(200, manifest()), (status, payload), (200, manifest())])
    notices: list[bool] = []
    sync = manager(reader=lambda *_: next(replies), on_change=notices.append)
    assert sync.sync_once()
    assert not sync.sync_once()
    assert not sync.cloud_recognition_ready()
    assert message in sync.snapshot()["message"]
    assert sync.sync_once()
    assert sync.cloud_recognition_ready()
    assert notices == [True, False, True]


@pytest.mark.parametrize(
    "reply,message",
    [
        (OSError("timed out"), "internet or VPN"),
        (TimeoutError(), "internet or VPN"),
        ((429, {}), "HTTP 429"),
        ((500, {}), "HTTP 500"),
        ((503, {"error": []}), "HTTP 503"),
        ((503, {"error": {"code": "agent_auth_unavailable"}}), "HTTP 503"),
    ],
)
def test_a_transient_recheck_failure_keeps_readiness_and_retries_with_backoff(
    reply: Exception | tuple[int, dict[str, Any]], message: str
) -> None:
    replies = iter([(200, manifest()), reply, reply, (200, manifest())])

    def reader(*_: object) -> tuple[int, dict[str, Any]]:
        answer = next(replies)
        if isinstance(answer, Exception):
            raise answer
        return answer

    notices: list[bool] = []
    sync = manager(reader=reader, on_change=notices.append, clock=Clock())
    assert sync.sync_once()
    assert sync._retry_delay(True) == 3600
    # The hourly re-check fails for a reason that says nothing about the link.
    assert sync.sync_once()
    assert sync.cloud_recognition_ready()
    assert sync.snapshot() == {"status": "retrying", "message": sync.snapshot()["message"]}
    assert message in sync.snapshot()["message"]
    # It retries on the failure backoff, not the hourly schedule.
    assert sync._retry_delay(True) == 60
    assert sync.sync_once()
    assert sync._retry_delay(True) == 120
    assert sync.sync_once()
    assert sync.snapshot() == {"status": "ready", "message": ""}
    assert sync._retry_delay(True) == 3600
    assert notices == [True, True, True, True]


def test_network_error_cannot_leak_secret_or_keep_readiness_past_its_validity(
    caplog: pytest.LogCaptureFixture,
) -> None:
    fail = False

    def reader(*_: object) -> tuple[int, dict[str, Any]]:
        if fail:
            raise OSError("never-display-secret")
        return 200, manifest()

    clock = Clock()
    sync = manager(reader=reader, clock=clock)
    assert sync.sync_once()
    confirmed_at = clock.now
    # The manager keeps a digest of the link, never the credential itself.
    assert "current-link" not in repr(vars(sync))
    fail = True
    clock.now = confirmed_at + 3600  # the routine re-check times out
    assert sync.sync_once()
    assert sync.cloud_recognition_ready()
    assert "internet or VPN" in sync.snapshot()["message"]
    # One confirmation vouches for two check intervals, and not a moment longer.
    clock.now = confirmed_at + 2 * 3600 - 0.001
    assert sync.cloud_recognition_ready()
    clock.now = confirmed_at + 2 * 3600
    assert not sync.cloud_recognition_ready()
    assert sync.snapshot()["status"] == "error"
    assert "internet or VPN" in sync.snapshot()["message"]
    # Nothing confirmed outlives its expiry, and the error never shows the secret.
    assert sync._ready_link is None and sync._ready_until is None
    assert "current-link" not in repr(vars(sync))
    assert "never-display-secret" not in str(sync.snapshot()) + caplog.text
    # A further failure after expiry cannot restore readiness.
    assert not sync.sync_once()
    assert not sync.cloud_recognition_ready()
    delays = []
    for _ in range(12):
        delays.append(sync._retry_delay(False))
        sync.sync_once()
    assert delays[:4] == [120, 240, 480, 900]
    assert max(delays) == 900
    fail = False
    assert sync.sync_once()
    assert sync.cloud_recognition_ready()


def test_a_failed_first_check_never_grants_readiness() -> None:
    sync = manager(reader=lambda *_: (500, {}), clock=Clock())
    assert not sync.sync_once()
    assert not sync.cloud_recognition_ready()
    assert sync.snapshot()["status"] == "error"
    assert sync._retry_delay(False) == 60


def test_readiness_expires_without_a_check_after_its_validity() -> None:
    clock = Clock()
    sync = manager(clock=clock)
    assert sync.sync_once()
    clock.now += 2 * 3600
    assert not sync.cloud_recognition_ready()
    assert sync.snapshot() == {
        "status": "error",
        "message": (
            "Cloud recognition could not be re-confirmed with ProcureMate recently. "
            "Desktop will retry."
        ),
    }


def test_a_requested_check_runs_at_once_and_moves_the_poll_schedule() -> None:
    fail = True
    checked = threading.Event()

    def reader(*_: object) -> tuple[int, dict[str, Any]]:
        if fail:
            raise OSError("offline")
        return 200, manifest()

    def changed(ready: bool) -> None:
        if ready:
            checked.set()

    clock = Clock()
    sync = manager(reader=reader, on_change=changed, clock=clock)
    assert not sync.sync_once()
    assert sync._next_check_at == clock.now + 60
    fail = False  # the network came back
    clock.now += 5
    assert sync.request_check_now()
    assert checked.wait(2)
    assert sync._recheck is not None
    sync._recheck.join(2)
    assert sync.cloud_recognition_ready()
    # The polling loop now waits the hourly interval from this check, not the old backoff.
    assert sync._next_check_at == clock.now + 3600
    # A confirmed link whose last check succeeded needs no extra check.
    assert not sync.request_check_now()


def test_a_forced_ready_check_is_async_and_rate_limited_on_the_injected_clock() -> None:
    entered, release = threading.Event(), threading.Event()
    clock = Clock()
    clock.now = 0.0
    requests: list[int] = []
    notices: list[bool] = []

    def reader(*_: object) -> tuple[int, dict[str, Any]]:
        requests.append(1)
        if len(requests) == 2:
            entered.set()
            assert release.wait(2)
            return 503, {"error": {"code": "recognition_not_configured"}}
        return 200, manifest()

    sync = manager(reader=reader, clock=clock, on_change=notices.append)
    assert sync.sync_once()
    assert not sync.request_check_now()
    try:
        assert sync.request_check_now(force=True)
        assert entered.wait(2)
        assert sync.cloud_recognition_ready()
        assert sync.snapshot() == {
            "status": "checking",
            "message": "Checking cloud camera recognition.",
        }
        assert notices == [True]
    finally:
        release.set()
        if sync._recheck is not None:
            sync._recheck.join(2)

    assert not sync.cloud_recognition_ready()
    assert notices == [True, False]
    assert sync.snapshot() == {
        "status": "waiting_cloud",
        "message": (
            "Cloud camera recognition is not configured. Contact ProcureMate support; "
            "Desktop will retry automatically."
        ),
    }
    clock.now = 59.999
    assert not sync.request_check_now(force=True)
    assert len(requests) == 2
    clock.now = 60.0
    assert sync.request_check_now(force=True)
    assert sync._recheck is not None
    sync._recheck.join(2)
    assert not sync._recheck.is_alive()
    assert sync.cloud_recognition_ready()
    assert sync.snapshot() == {"status": "ready", "message": ""}
    assert notices == [True, False, True]
    assert len(requests) == 3


def test_force_cooldown_does_not_block_unforced_recovery() -> None:
    replies = iter(
        [
            (200, manifest()),
            (503, {"error": {"code": "recognition_not_configured"}}),
            (200, manifest()),
        ]
    )
    sync = manager(reader=lambda *_: next(replies), clock=Clock())
    assert sync.sync_once()
    assert sync.request_check_now(force=True)
    assert sync._recheck is not None
    sync._recheck.join(2)
    assert not sync.cloud_recognition_ready()
    assert not sync.request_check_now(force=True)
    assert sync.request_check_now()
    assert sync._recheck is not None
    sync._recheck.join(2)
    assert sync.cloud_recognition_ready()
    assert sync.snapshot() == {"status": "ready", "message": ""}


def test_force_still_refuses_a_second_inflight_recheck_without_consuming_its_next_slot() -> None:
    entered, release = threading.Event(), threading.Event()
    clock = Clock()
    calls: list[int] = []

    def reader(*_: object) -> tuple[int, dict[str, Any]]:
        calls.append(1)
        if len(calls) == 2:
            entered.set()
            assert release.wait(2)
        return 200, manifest()

    sync = manager(reader=reader, clock=clock)
    assert sync.sync_once()
    try:
        assert sync.request_check_now(force=True)
        assert entered.wait(2)
        clock.now += 60
        assert not sync.request_check_now(force=True)
        assert calls == [1, 1]
    finally:
        release.set()
        if sync._recheck is not None:
            sync._recheck.join(2)
    assert sync.request_check_now(force=True)
    assert sync._recheck is not None
    sync._recheck.join(2)
    assert calls == [1, 1, 1]


def test_forced_ready_check_never_starts_after_stop() -> None:
    stop = threading.Event()
    sync = manager(stop=stop)
    assert sync.sync_once()
    stop.set()
    assert not sync.request_check_now(force=True)
    assert sync._recheck is None


def test_a_requested_check_never_runs_after_stop() -> None:
    stop = threading.Event()
    sync = manager(reader=lambda *_: (500, {}), stop=stop)
    assert not sync.sync_once()
    stop.set()
    assert not sync.request_check_now()


def test_a_requested_check_defers_to_one_already_in_flight() -> None:
    entered, release = threading.Event(), threading.Event()
    calls: list[int] = []

    def reader(*_: object) -> tuple[int, dict[str, Any]]:
        calls.append(1)
        entered.set()
        assert release.wait(2)
        return 200, manifest()

    sync = manager(reader=reader)
    polling = threading.Thread(target=sync.sync_once)
    polling.start()
    try:
        assert entered.wait(2)
        assert sync.request_check_now()
        assert sync._recheck is not None
        sync._recheck.join(2)
        assert not sync._recheck.is_alive()
    finally:
        release.set()
        polling.join(2)
    assert calls == [1]
    assert sync.cloud_recognition_ready()


def test_link_change_revokes_readiness_before_next_poll() -> None:
    token: str | None = "workspace-a"
    sync = manager(token_provider=lambda: token)
    assert sync.sync_once()
    token = "workspace-b"
    assert not sync.cloud_recognition_ready()
    assert sync.sync_once()
    assert sync.cloud_recognition_ready()
    token = None
    assert not sync.cloud_recognition_ready()


def test_inflight_reply_from_previous_workspace_is_discarded() -> None:
    token = "workspace-a"

    def reader(*_: object) -> tuple[int, dict[str, Any]]:
        nonlocal token
        token = "workspace-b"
        return 200, manifest()

    notices: list[bool] = []
    sync = manager(reader=reader, token_provider=lambda: token, on_change=notices.append)
    assert not sync.sync_once()
    assert not sync.cloud_recognition_ready()
    assert sync.snapshot()["status"] == "waiting_link"
    assert notices == [False]


def test_stop_during_check_never_activates_or_notifies() -> None:
    stop = threading.Event()

    def reader(*_: object) -> tuple[int, dict[str, Any]]:
        stop.set()
        return 200, manifest()

    notices: list[bool] = []
    sync = manager(reader=reader, stop=stop, on_change=notices.append)
    assert not sync.sync_once()
    assert not sync.cloud_recognition_ready()
    assert notices == []


def test_bad_replacement_manifest_revokes_prior_readiness() -> None:
    old = deepcopy(manifest())
    old["data"]["schema_version"] = 4
    replies = iter([(200, manifest()), (200, old)])
    sync = manager(reader=lambda *_: next(replies))
    assert sync.sync_once()
    assert not sync.sync_once()
    assert not sync.cloud_recognition_ready()


def test_successful_refresh_preserves_readiness_until_a_real_failure() -> None:
    during_request: list[bool] = []

    def reader(*_: object) -> tuple[int, dict[str, Any]]:
        assert sync.snapshot()["status"] == "checking"
        during_request.append(sync.cloud_recognition_ready())
        if len(during_request) == 3:
            return 401, {}
        return 200, manifest()

    sync = manager(reader=reader)
    assert sync.sync_once()  # First request has never been authorized.
    assert sync.sync_once()  # A routine successful refresh must not cancel clips.
    assert not sync.sync_once()
    assert during_request == [False, True, True]
    assert not sync.cloud_recognition_ready()


def test_changed_link_is_checked_without_waiting_for_hourly_poll() -> None:
    token = "workspace-a"
    requests: list[str] = []
    waits: list[float | None] = []

    class ScriptedStop(threading.Event):
        def wait(self, timeout: float | None = None) -> bool:
            nonlocal token
            waits.append(timeout)
            token = "workspace-b"
            return self.is_set()

    stop = ScriptedStop()

    def reader(_url: str, headers: dict[str, str]) -> tuple[int, dict[str, Any]]:
        requests.append(headers["Authorization"])
        if len(requests) == 2:
            stop.set()
        return 200, manifest()

    sync = manager(reader=reader, stop=stop, token_provider=lambda: token)
    sync._run()
    assert requests == ["Bearer workspace-a", "Bearer workspace-b"]
    assert waits[0] == 30
    assert not sync.cloud_recognition_ready()


def test_an_unswitched_workspace_shows_the_servers_reason_without_logging_it(
    caplog: pytest.LogCaptureFixture,
) -> None:
    reason = "Camera clip reading is not switched on for this workspace yet."
    payload = {"error": {"code": "recognition_not_configured", "message": reason}}
    sync = manager(reader=lambda *_: (503, payload))
    with caplog.at_level(logging.WARNING, logger="agent.models.sync"):
        assert not sync.sync_once()
    snapshot = sync.snapshot()
    assert snapshot["status"] == "waiting_cloud"
    assert snapshot["message"] == (
        f"{reason} Contact ProcureMate support; Desktop will check again automatically."
    )
    assert reason not in caplog.text


@pytest.mark.parametrize(
    "message", [None, 7, "", "line one\nline two" + "\x00", "x" * 201, "bell\x07"]
)
def test_an_unusable_server_reason_falls_back_to_the_fixed_sentence(message: object) -> None:
    payload = {"error": {"code": "recognition_not_configured", "message": message}}
    sync = manager(reader=lambda *_: (503, payload))
    assert not sync.sync_once()
    assert sync.snapshot()["message"] == (
        "Cloud camera recognition is not configured. Contact ProcureMate support; "
        "Desktop will retry automatically."
    )


def test_a_reason_spread_over_lines_is_shown_as_one_line() -> None:
    payload = {
        "error": {
            "code": "recognition_not_configured",
            "message": "Camera clip reading\n  is not switched on yet.",
        }
    }
    sync = manager(reader=lambda *_: (503, payload))
    assert not sync.sync_once()
    assert sync.snapshot()["message"].startswith(
        "Camera clip reading is not switched on yet. Contact ProcureMate support;"
    )

"""Tests for CloudTransport — outbound POST + offline buffer/flush (AT5).

All tests inject a fake ``sender`` so no network I/O occurs.  The injected
``sleep`` is a no-op so backoff doesn't slow tests down.
"""

from __future__ import annotations

import logging
import threading
import time
from collections import deque
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest

from procuremate_agent.cloud.buffer import OfflineBuffer
from procuremate_agent.cloud.transport import (
    AuthenticationRequiredError,
    CloudTransport,
    NonRetryableError,
    ReplyContractError,
    TransportError,
)
from procuremate_agent.inference.diagnostics import SILENT_LOSS_CAUSES, LossCounters

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


class ScriptedSender:
    """Fake sender that replays a pre-set script of (status, body) | Exception."""

    def __init__(
        self, script: list[tuple[int, dict[str, Any]] | type[Exception] | Exception]
    ) -> None:
        self._script: deque[tuple[int, dict[str, Any]] | type[Exception] | Exception] = deque(
            script
        )
        self.calls: list[tuple[str, dict[str, Any], dict[str, str]]] = []

    def __call__(
        self, url: str, payload: dict[str, Any], headers: dict[str, str]
    ) -> tuple[int, dict[str, Any]]:
        self.calls.append((url, payload, headers))
        if not self._script:
            raise RuntimeError("ScriptedSender: script exhausted")
        item = self._script.popleft()
        if isinstance(item, BaseException):
            raise item
        if isinstance(item, type) and issubclass(item, BaseException):
            raise item()
        # item is (status, body)
        status, body = item  # type: ignore[misc]
        return status, body


def make_transport(
    script: list[tuple[int, dict[str, Any]] | type[Exception] | Exception],
    *,
    buffer: OfflineBuffer | None = None,
    max_attempts: int = 3,
    base_url: str = "https://example.com",
    token: str = "secret-token-xyz",
    agent_version: str | None = None,
    silent_losses: LossCounters | None = None,
    clock: Callable[[], float] | None = None,
) -> tuple[CloudTransport, ScriptedSender]:
    sender = ScriptedSender(script)
    transport = CloudTransport(
        base_url=base_url,
        token=token,
        agent_version=agent_version,
        sender=sender,
        buffer=buffer,
        max_attempts=max_attempts,
        backoff_base=0.0,
        sleep=lambda _: None,
        silent_losses=silent_losses,
        **({"clock": clock} if clock is not None else {}),
    )
    return transport, sender


class FakeClock:
    """Wall-clock seconds a test moves by hand."""

    def __init__(self, now: float = 1_000_000.0) -> None:
        self.now = now

    def __call__(self) -> float:
        return self.now


@pytest.fixture
def result_buffer(tmp_path: Path) -> Iterator[OfflineBuffer]:
    buffer = OfflineBuffer(tmp_path / "results.db")
    try:
        yield buffer
    finally:
        buffer.close()


# ---------------------------------------------------------------------------
# Result journal — successful delivery
# ---------------------------------------------------------------------------


class TestResultDeliverySuccess:
    def test_sender_called_once(self) -> None:
        transport, sender = make_transport([(200, {"ok": True})])
        assert transport.heartbeat({"status": "running"}) is True
        assert len(sender.calls) == 1

    def test_bearer_header_is_set(self) -> None:
        transport, sender = make_transport([(200, {"ok": True})], token="secret-token-xyz")
        assert transport.heartbeat({"status": "running"}) is True
        _, _, headers = sender.calls[0]
        assert headers.get("Authorization") == "Bearer secret-token-xyz"

    def test_running_version_is_sent_on_every_authenticated_post(self) -> None:
        transport, sender = make_transport(
            [(200, {"ok": True})],
            agent_version="0.2.0",
        )
        assert transport.heartbeat({"status": "running"}) is True
        _, _, headers = sender.calls[0]
        assert headers["X-ProcureMate-Agent-Version"] == "0.2.0"

    def test_success_removes_the_journaled_result(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        transport, _ = make_transport([(200, {"ok": True})], buffer=buf)
        transport.enqueue_result({"camera_id": "cam-1", "captured_at": "2026-06-11T00:00:00Z"})
        assert buf.count() == 1
        assert transport.flush() == 1
        assert buf.count() == 0
        buf.close()

    def test_url_constructed_correctly(self, result_buffer: OfflineBuffer) -> None:
        transport, sender = make_transport(
            [(200, {"ok": True})], base_url="https://app.example.com", buffer=result_buffer
        )
        transport.enqueue_result({"camera_id": "cam-1", "captured_at": "2026-06-11T00:00:00Z"})
        assert transport.flush() == 1
        url, _, _ = sender.calls[0]
        assert url == "https://app.example.com/api/agent/results"


# ---------------------------------------------------------------------------
# Result journal — failed delivery preserves queued work
# ---------------------------------------------------------------------------


class TestFinalHeartbeat:
    @pytest.mark.parametrize("timeout_s", [2.5, 0.75])
    def test_one_direct_send_after_stop_with_timeout_and_authenticated_headers(
        self, timeout_s: float
    ) -> None:
        stopped = threading.Event()
        stopped.set()
        calls: list[tuple[str, dict[str, Any], dict[str, str], float]] = []
        normal = ScriptedSender([])
        sleep_calls: list[float] = []

        def send(
            url: str, payload: dict[str, Any], headers: dict[str, str], *, timeout_s: float
        ) -> tuple[int, dict[str, Any]]:
            calls.append((url, payload, headers, timeout_s))
            return 200, {"ok": True}

        transport = CloudTransport(
            "https://example.com/",
            "final-token",
            agent_version="0.3.20",
            sender=normal,
            final_sender=send,
            max_attempts=5,
            stop_event=stopped,
            sleep=sleep_calls.append,
        )
        payload = {"status": "offline", "stop_reason": "update"}
        if timeout_s == 2.5:
            accepted = transport.send_final_heartbeat(payload)
        else:
            accepted = transport.send_final_heartbeat(payload, timeout_s=timeout_s)
        assert accepted is True
        assert calls == [
            (
                "https://example.com/api/agent/heartbeat",
                payload,
                {
                    "Authorization": "Bearer final-token",
                    "Content-Type": "application/json",
                    "X-ProcureMate-Agent-Version": "0.3.20",
                },
                timeout_s,
            )
        ]
        assert normal.calls == []
        assert sleep_calls == []

    @pytest.mark.parametrize("status", [204, 302, 401, 403, 429, 503])
    def test_status_is_returned_without_retry_auth_side_effect_or_response_logging(
        self, status: int, caplog: pytest.LogCaptureFixture, result_buffer: OfflineBuffer
    ) -> None:
        calls: list[int] = []
        auth_calls: list[AuthenticationRequiredError] = []

        def send(
            url: str, payload: dict[str, Any], headers: dict[str, str], *, timeout_s: float
        ) -> tuple[int, dict[str, Any], dict[str, str]]:
            calls.append(status)
            return status, {"private": "response-private-value"}, {"Retry-After": "60"}

        transport = CloudTransport(
            "https://example.com",
            "final-token-private",
            final_sender=send,
            buffer=result_buffer,
            on_authentication_required=auth_calls.append,
            sleep=lambda _: pytest.fail("final heartbeat must not back off"),
        )
        transport.enqueue_result({"camera_id": "unchanged-camera"})
        with caplog.at_level(logging.INFO):
            assert transport.send_final_heartbeat({"private": "payload-private-value"}) is (
                200 <= status < 300
            )
        assert calls == [status]
        assert auth_calls == []
        assert result_buffer.count() == 1
        assert f"status_class={status // 100}xx" in caplog.text
        for private in ("response-private-value", "payload-private-value", "final-token-private"):
            assert private not in caplog.text

    @pytest.mark.parametrize("error_type", [OSError, TimeoutError, ValueError])
    def test_network_and_sender_errors_return_false_once_without_logging_details(
        self, error_type: type[Exception], caplog: pytest.LogCaptureFixture
    ) -> None:
        calls: list[float] = []

        def send(
            url: str, payload: dict[str, Any], headers: dict[str, str], *, timeout_s: float
        ) -> tuple[int, dict[str, Any]]:
            calls.append(timeout_s)
            raise error_type("private-sender-error")

        transport = CloudTransport("https://example.com", "token", final_sender=send)
        assert transport.send_final_heartbeat({"status": "offline"}) is False
        assert calls == [2.5]
        assert "status_class=no_response" in caplog.text
        assert "private-sender-error" not in caplog.text

    def test_default_sender_uses_existing_redirect_guard_and_timeout(self) -> None:
        import urllib.error
        from http.client import HTTPMessage
        from io import BytesIO
        from unittest.mock import patch

        headers = HTTPMessage()
        headers["Location"] = "https://untrusted.example/heartbeat"
        redirect = urllib.error.HTTPError(
            "https://example.com/api/agent/heartbeat", 307, "redirect", headers, BytesIO(b"")
        )
        transport = CloudTransport("https://example.com", "final-token")
        with patch("urllib.request.urlopen", side_effect=redirect) as open_url:
            assert transport.send_final_heartbeat({"status": "offline"}, timeout_s=0.75) is False
        assert open_url.call_count == 1
        request = open_url.call_args.args[0]
        assert request.full_url == "https://example.com/api/agent/heartbeat"
        assert request.get_header("Authorization") == "Bearer final-token"
        assert open_url.call_args.kwargs == {"timeout": 0.75}


class TestResultDeliveryFailure:
    def test_keeps_result_when_sender_always_raises(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        # All 3 attempts fail
        transport, _ = make_transport(
            [ConnectionError(), ConnectionError(), ConnectionError()],
            buffer=buf,
            max_attempts=3,
        )
        transport.enqueue_result({"camera_id": "cam-1", "captured_at": "2026-06-11T00:00:00Z"})
        assert transport.flush() == 0
        assert buf.count() == 1
        buf.close()

    def test_keeps_result_on_5xx(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        transport, _ = make_transport(
            [(503, {}), (503, {}), (503, {})],
            buffer=buf,
            max_attempts=3,
        )
        transport.enqueue_result({"camera_id": "cam-1", "captured_at": "2026-06-11T00:00:00Z"})
        assert transport.flush() == 0
        assert buf.count() == 1
        buf.close()

    def test_existing_backlog_queues_without_direct_send(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        buf.enqueue("/api/agent/results", {"camera_id": "older"})
        transport, sender = make_transport([], buffer=buf, max_attempts=1)

        request_id = transport.enqueue_result({"camera_id": "fresh"})

        assert request_id
        assert sender.calls == []
        assert [item.payload["camera_id"] for item in buf.pending()] == ["older", "fresh"]
        buf.close()


# ---------------------------------------------------------------------------
# AT5 — buffer-then-flush scenario
# ---------------------------------------------------------------------------


class TestAT5BufferThenFlush:
    def test_journal_survives_failure_then_flush_delivers(self, tmp_path: Path) -> None:
        """AT5: failed delivery keeps the journal; a recovered sender drains it."""
        buf = OfflineBuffer(tmp_path / "buf.db")

        # Phase 1: journal first; every delivery attempt fails.
        transport1, _ = make_transport(
            [ConnectionError(), ConnectionError(), ConnectionError()],
            buffer=buf,
            max_attempts=3,
        )
        transport1.enqueue_result({"camera_id": "cam-at5", "captured_at": "2026-06-11T00:00:00Z"})
        assert transport1.flush() == 0
        assert buf.count() == 1

        # Phase 2: sender now succeeds → flush delivers
        transport2, sender2 = make_transport(
            [(200, {"ok": True})],
            buffer=buf,
            max_attempts=3,
        )
        flushed = transport2.flush()
        assert flushed == 1
        assert buf.count() == 0
        # The flush sent exactly one call
        assert len(sender2.calls) == 1
        buf.close()

    def test_flush_multiple_items_oldest_first(self, tmp_path: Path) -> None:
        """Multiple buffered items flushed oldest-first."""
        buf = OfflineBuffer(tmp_path / "buf.db")

        # Journal three items without waiting on the network.
        transport, _ = make_transport([], buffer=buf)
        for i in range(3):
            transport.enqueue_result(
                {"camera_id": f"cam-{i}", "captured_at": "2026-06-11T00:00:00Z"}
            )

        assert buf.count() == 3

        # Flush with 3 success responses
        transport_flush, sender = make_transport(
            [(200, {}), (200, {}), (200, {})],
            buffer=buf,
            max_attempts=1,
        )
        flushed = transport_flush.flush()
        assert flushed == 3
        assert buf.count() == 0
        # Verify they were sent in oldest-first order (cam-0, cam-1, cam-2)
        sent_payloads = [call[1] for call in sender.calls]
        cam_ids = [p["camera_id"] for p in sent_payloads]
        assert cam_ids == ["cam-0", "cam-1", "cam-2"]
        buf.close()

    def test_flush_drains_multiple_hundred_row_batches_oldest_first(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        for i in range(205):
            buf.enqueue("/api/agent/results", {"order": i})
        transport, sender = make_transport(
            [(200, {}) for _ in range(205)],
            buffer=buf,
            max_attempts=1,
        )

        assert transport.flush() == 205

        assert buf.count() == 0
        assert [call[1]["order"] for call in sender.calls] == list(range(205))
        buf.close()


# ---------------------------------------------------------------------------
# flush — stop-on-failure
# ---------------------------------------------------------------------------


class TestFlushStopsOnFailure:
    def test_flush_stops_on_first_failure(self, tmp_path: Path) -> None:
        """flush() stops at the first failure, leaving the rest buffered."""
        buf = OfflineBuffer(tmp_path / "buf.db")

        # Buffer 2 items
        transport, _ = make_transport([], buffer=buf)
        for i in range(2):
            transport.enqueue_result(
                {"camera_id": f"cam-{i}", "captured_at": "2026-06-11T00:00:00Z"}
            )

        assert buf.count() == 2

        # Flush: first succeeds, second fails → stop
        transport_flush, _ = make_transport(
            [(200, {}), ConnectionError()],
            buffer=buf,
            max_attempts=1,
        )
        flushed = transport_flush.flush()
        assert flushed == 1
        assert buf.count() == 1
        buf.close()

    def test_failure_in_second_batch_keeps_failed_row_and_every_later_row(
        self, tmp_path: Path
    ) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        for i in range(105):
            buf.enqueue("/api/agent/results", {"order": i})
        transport, _ = make_transport(
            [*((200, {}) for _ in range(100)), ConnectionError()],
            buffer=buf,
            max_attempts=1,
        )

        assert transport.flush() == 100

        assert [item.payload["order"] for item in buf.pending()] == list(range(100, 105))
        buf.close()

    def test_flush_with_no_buffer_returns_zero(self) -> None:
        transport, _ = make_transport([], buffer=None)
        assert transport.flush() == 0

    def test_flush_empty_buffer_returns_zero(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        transport, _ = make_transport([], buffer=buf)
        assert transport.flush() == 0
        buf.close()


# ---------------------------------------------------------------------------
# flush never holds the result journal across the network (audit helper-6)
# ---------------------------------------------------------------------------


class HeldSender:
    """A cloud that holds each send open until released, then answers ``status``."""

    def __init__(self, status: int = 200) -> None:
        self.status = status
        self.entered = threading.Event()
        self.release = threading.Event()
        self.sent: list[str] = []
        self._lock = threading.Lock()

    def __call__(
        self, _url: str, payload: dict[str, Any], _headers: dict[str, str]
    ) -> tuple[int, dict[str, Any]]:
        with self._lock:
            self.sent.append(str(payload["agent_request_id"]))
        self.entered.set()
        assert self.release.wait(5)
        return self.status, {}


def _held_transport(sender: HeldSender, buf: OfflineBuffer, attempts: int = 1) -> CloudTransport:
    return CloudTransport(
        "https://example.com",
        "secret-token-xyz",
        sender=sender,
        buffer=buf,
        max_attempts=attempts,
        backoff_base=0.0,
        sleep=lambda _: None,
    )


class TestFlushReleasesTheJournalWhileSending:
    def test_an_enqueue_during_a_slow_flush_returns_at_once(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        sender = HeldSender()
        transport = _held_transport(sender, buf)
        for index in range(3):
            transport.enqueue_result({"agent_request_id": f"old-{index}"})
        flusher = threading.Thread(target=transport.flush)
        flusher.start()
        try:
            assert sender.entered.wait(2)
            started = time.monotonic()
            # A camera thread journals a new result while the cloud holds a send.
            assert transport.enqueue_result({"agent_request_id": "fresh"}) == "fresh"
            waited = time.monotonic() - started
            assert waited < 0.5
            assert sender.sent == ["old-0"] and not sender.release.is_set()
        finally:
            sender.release.set()
            flusher.join(5)
        # Oldest first: the backlog, then what was journaled during the drain.
        assert sender.sent == ["old-0", "old-1", "old-2", "fresh"]
        assert buf.count() == 0
        buf.close()

    def test_an_enqueue_while_the_cloud_fails_returns_at_once_and_keeps_order(
        self, tmp_path: Path
    ) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        sender = HeldSender(status=503)
        transport = _held_transport(sender, buf, attempts=3)
        transport.enqueue_result({"agent_request_id": "old"})
        flusher = threading.Thread(target=transport.flush)
        flusher.start()
        try:
            assert sender.entered.wait(2)
            started = time.monotonic()
            transport.enqueue_result({"agent_request_id": "fresh"})
            assert time.monotonic() - started < 0.5
        finally:
            sender.release.set()
            flusher.join(5)
        # Every retry was of the oldest row, which stays first behind the new one.
        assert sender.sent == ["old", "old", "old"]
        assert [item.payload["agent_request_id"] for item in buf.pending()] == ["old", "fresh"]
        buf.close()

    def test_two_drains_at_once_send_each_row_once(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        sender = HeldSender()
        first, second = _held_transport(sender, buf), _held_transport(sender, buf)
        for index in range(3):
            first.enqueue_result({"agent_request_id": f"row-{index}"})
        flushes = [threading.Thread(target=first.flush) for _ in range(2)]
        for thread in flushes:
            thread.start()
        try:
            assert sender.entered.wait(2)
        finally:
            sender.release.set()
            for thread in flushes:
                thread.join(5)
        assert sender.sent == ["row-0", "row-1", "row-2"]
        assert second.flush() == 0
        buf.close()

    def test_a_row_evicted_while_it_is_sent_is_counted_and_not_resent(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db", capacity=2)
        sender = HeldSender()
        transport = _held_transport(sender, buf)
        transport.enqueue_result({"agent_request_id": "oldest"})
        flusher = threading.Thread(target=transport.flush)
        flusher.start()
        try:
            assert sender.entered.wait(2)
            for name in ("next", "newest"):
                transport.enqueue_result({"agent_request_id": name})
            # The full ring evicted the row being sent: counted, conservatively.
            assert buf.drop_counts() == (1, 1)
        finally:
            sender.release.set()
            flusher.join(5)
        assert sender.sent == ["oldest", "next", "newest"]
        assert buf.count() == 0
        buf.close()


# ---------------------------------------------------------------------------
# _send retry logic
# ---------------------------------------------------------------------------


class TestSendRetryLogic:
    def test_retries_on_5xx_then_succeeds(self) -> None:
        """503 on first attempt, 200 on second → success (within max_attempts=3)."""
        transport, sender = make_transport(
            [(503, {}), (200, {"ok": True})],
            max_attempts=3,
        )
        assert transport.heartbeat({"status": "running"}) is True
        assert len(sender.calls) == 2

    def test_reports_failure_after_exhausting_attempts(self) -> None:
        transport, sender = make_transport(
            [ConnectionError(), ConnectionError(), ConnectionError()],
            buffer=None,
            max_attempts=3,
        )
        assert transport.heartbeat({"status": "running"}) is False
        assert len(sender.calls) == 3

    def test_does_not_retry_on_4xx(self) -> None:
        """400 → heartbeat fails immediately, sender called only once."""
        transport, sender = make_transport(
            [(400, {"error": "bad request"})],
            buffer=None,
            max_attempts=3,
        )
        assert transport.heartbeat({"status": "running"}) is False
        assert len(sender.calls) == 1

    def test_retries_on_network_exception(self) -> None:
        """Exception on first call, success on second."""
        transport, sender = make_transport(
            [ConnectionError(), (200, {"ok": True})],
            max_attempts=3,
        )
        assert transport.heartbeat({"status": "running"}) is True
        assert len(sender.calls) == 2


# ---------------------------------------------------------------------------
# Token must never appear in logs
# ---------------------------------------------------------------------------


class TestTokenNotLogged:
    def test_token_not_in_caplog_on_success(self, caplog: pytest.LogCaptureFixture) -> None:
        transport, _ = make_transport([(200, {"ok": True})], token="my-secret-bearer-tok")
        with caplog.at_level(logging.DEBUG):
            assert transport.heartbeat({"status": "running"}) is True
        full_output = " ".join(r.getMessage() for r in caplog.records)
        assert "my-secret-bearer-tok" not in full_output

    def test_token_not_in_caplog_on_failure(
        self, tmp_path: Path, caplog: pytest.LogCaptureFixture
    ) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        transport, _ = make_transport(
            [ConnectionError(), ConnectionError(), ConnectionError()],
            buffer=buf,
            max_attempts=3,
            token="my-secret-bearer-tok",
        )
        with caplog.at_level(logging.DEBUG):
            transport.enqueue_result({"camera_id": "cam-1", "captured_at": "2026-06-11T00:00:00Z"})
            assert transport.flush() == 0
        full_output = " ".join(r.getMessage() for r in caplog.records)
        assert "my-secret-bearer-tok" not in full_output
        buf.close()

    def test_token_not_in_caplog_on_5xx_retry(self, caplog: pytest.LogCaptureFixture) -> None:
        transport, _ = make_transport(
            [(503, {}), (200, {"ok": True})],
            max_attempts=3,
            token="my-secret-bearer-tok",
        )
        with caplog.at_level(logging.DEBUG):
            assert transport.heartbeat({"status": "running"}) is True
        full_output = " ".join(r.getMessage() for r in caplog.records)
        assert "my-secret-bearer-tok" not in full_output


# ---------------------------------------------------------------------------
# heartbeat + report_discovered — best-effort, not buffered
# ---------------------------------------------------------------------------


class TestBestEffortMethods:
    def test_heartbeat_success(self) -> None:
        transport, sender = make_transport([(200, {"ok": True})])
        result = transport.heartbeat({"agent_version": "0.1.0", "status": "running"})
        assert result is True
        assert len(sender.calls) == 1

    def test_a_heartbeat_reply_can_ask_for_a_recognition_check(self) -> None:
        transport, _ = make_transport(
            [
                (200, {"ok": True, "data": {"heartbeat": "recorded", "recheck_recognition": True}}),
                (200, {"ok": True, "data": {"heartbeat": "recorded"}}),
                (200, {"ok": True, "data": {"recheck_recognition": "yes"}}),
                (200, {"ok": False, "data": {"recheck_recognition": True}}),
            ]
        )
        assert transport.asks_recognition_recheck() is False
        answers = []
        for _ in range(4):
            assert transport.heartbeat({"status": "online"}) is True
            answers.append(transport.asks_recognition_recheck())
        assert answers == [True, False, False, False]

    def test_a_failed_heartbeat_asks_for_nothing(self) -> None:
        transport, _ = make_transport(
            [
                (200, {"ok": True, "data": {"recheck_recognition": True}}),
                ConnectionError(),
                ConnectionError(),
                ConnectionError(),
            ],
            buffer=None,
            max_attempts=3,
        )
        assert transport.heartbeat({"status": "online"}) is True
        assert transport.heartbeat({"status": "online"}) is False
        assert transport.asks_recognition_recheck() is False

    def test_heartbeat_swallows_transport_error(self) -> None:
        transport, _ = make_transport(
            [ConnectionError(), ConnectionError(), ConnectionError()],
            buffer=None,
            max_attempts=3,
        )
        # Should not raise
        assert transport.heartbeat({"status": "running"}) is False

    def test_heartbeat_not_buffered_on_failure(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        transport, _ = make_transport(
            [ConnectionError(), ConnectionError(), ConnectionError()],
            buffer=buf,
            max_attempts=3,
        )
        transport.heartbeat({"status": "running"})
        assert buf.count() == 0
        buf.close()

    def test_report_discovered_success(self) -> None:
        transport, sender = make_transport([(200, {"ok": True})])
        transport.report_discovered({"cameras": []})
        assert len(sender.calls) == 1

    def test_report_discovered_swallows_transport_error(self) -> None:
        transport, _ = make_transport(
            [ConnectionError(), ConnectionError(), ConnectionError()],
            buffer=None,
            max_attempts=3,
        )
        # Should not raise
        transport.report_discovered({"cameras": []})


class TestBridgeAuthorization:
    def test_posts_assertion_with_agent_bearer_and_returns_expiry(self) -> None:
        transport, sender = make_transport(
            [
                (
                    200,
                    {
                        "ok": True,
                        "data": {"expires_at": "2026-08-17T12:05:00.000Z"},
                    },
                )
            ],
            base_url="https://app.example.com",
            token="paired-agent-token",
        )

        expires_at = transport.authorize_bridge("signed-browser-assertion")

        assert expires_at == "2026-08-17T12:05:00.000Z"
        url, payload, headers = sender.calls[0]
        assert url == "https://app.example.com/api/agent/bridge/authorize"
        assert payload == {"assertion": "signed-browser-assertion"}
        assert headers["Authorization"] == "Bearer paired-agent-token"

    def test_rejects_a_malformed_success_response(self) -> None:
        transport, _ = make_transport([(200, {"ok": True, "data": {}})])

        with pytest.raises(TransportError, match="expires_at"):
            transport.authorize_bridge("signed-browser-assertion")


# ---------------------------------------------------------------------------
# BUG 1 — idempotency key (agent_request_id)
# ---------------------------------------------------------------------------


class TestEvidenceAuthorization:
    def test_posts_exact_event_with_agent_bearer_and_returns_expiry(self) -> None:
        transport, sender = make_transport(
            [(200, {"ok": True, "data": {"expires_at": "2026-10-05T12:05:00Z"}})],
            token="paired-agent-token",
        )
        assert (
            transport.authorize_evidence("signed-event-assertion", "req-1")
            == "2026-10-05T12:05:00Z"
        )
        url, body, headers = sender.calls[0]
        assert url == "https://example.com/api/agent/bridge/evidence-authorize"
        assert body == {"assertion": "signed-event-assertion", "agent_request_id": "req-1"}
        assert headers["Authorization"] == "Bearer paired-agent-token"

    @pytest.mark.parametrize(
        "body", [{"ok": True, "data": {}}, {"expires_at": "2026-10-05T12:05:00Z"}]
    )
    def test_requires_the_scoped_endpoint_receipt(self, body: dict[str, Any]) -> None:
        transport, _ = make_transport([(200, body)])
        with pytest.raises(TransportError, match="expires_at"):
            transport.authorize_evidence("signed-event-assertion", "req-1")


class TestIdempotencyKey:
    def test_journal_attaches_non_empty_agent_request_id(
        self, result_buffer: OfflineBuffer
    ) -> None:
        """The journal attaches an id before any delivery attempt."""
        transport, sender = make_transport([(200, {"ok": True})], buffer=result_buffer)
        original = {"camera_id": "cam-1", "captured_at": "2026-06-11T00:00:00Z"}
        request_id = transport.enqueue_result(original)
        assert "agent_request_id" not in original
        assert sender.calls == []
        assert transport.flush() == 1
        _, sent_payload, _ = sender.calls[0]
        assert "agent_request_id" in sent_payload
        assert sent_payload["agent_request_id"]  # non-empty
        assert sent_payload["agent_request_id"] == request_id

    def test_journaled_payload_carries_agent_request_id(self, tmp_path: Path) -> None:
        """When buffered, the stored payload must contain agent_request_id."""
        buf = OfflineBuffer(tmp_path / "buf.db")
        transport, sender = make_transport([], buffer=buf)
        transport.enqueue_result({"camera_id": "cam-1", "captured_at": "2026-06-11T00:00:00Z"})
        assert sender.calls == []
        items = buf.pending()
        assert len(items) == 1
        assert "agent_request_id" in items[0].payload
        assert items[0].payload["agent_request_id"]  # non-empty
        buf.close()

    def test_caller_supplied_agent_request_id_is_preserved(
        self, result_buffer: OfflineBuffer
    ) -> None:
        """If the caller already set agent_request_id, it must not be overwritten."""
        transport, sender = make_transport([(200, {"ok": True})], buffer=result_buffer)
        transport.enqueue_result(
            {
                "camera_id": "cam-1",
                "captured_at": "2026-06-11T00:00:00Z",
                "agent_request_id": "my-stable-id",
            }
        )
        assert transport.flush() == 1
        _, sent_payload, _ = sender.calls[0]
        assert sent_payload["agent_request_id"] == "my-stable-id"

    def test_same_agent_request_id_survives_buffer_to_reflush(self, tmp_path: Path) -> None:
        """The key written to the buffer is the same key sent during flush."""
        buf = OfflineBuffer(tmp_path / "buf.db")

        # Phase 1: journal, then retain it after failed delivery.
        transport1, _ = make_transport(
            [ConnectionError(), ConnectionError(), ConnectionError()],
            buffer=buf,
            max_attempts=3,
        )
        transport1.enqueue_result({"camera_id": "cam-1", "captured_at": "2026-06-11T00:00:00Z"})
        assert transport1.flush() == 0
        buffered_key = buf.pending()[0].payload["agent_request_id"]
        assert buffered_key  # non-empty

        # Phase 2: flush
        transport2, sender2 = make_transport([(200, {"ok": True})], buffer=buf)
        transport2.flush()
        _, flushed_payload, _ = sender2.calls[0]
        assert flushed_payload["agent_request_id"] == buffered_key
        buf.close()


# ---------------------------------------------------------------------------
# BUG 2 — buffer thread-safety
# ---------------------------------------------------------------------------


class TestBufferThreadSafety:
    def test_concurrent_enqueue_no_exception(self, tmp_path: Path) -> None:
        """8 threads each enqueueing 10 items must not raise any exception."""
        buf = OfflineBuffer(tmp_path / "buf.db")
        errors: list[Exception] = []

        def worker() -> None:
            try:
                for i in range(10):
                    buf.enqueue("/api/agent/results", {"i": i})
            except Exception as exc:  # noqa: BLE001
                errors.append(exc)

        threads = [threading.Thread(target=worker) for _ in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        assert errors == [], f"Thread exceptions: {errors}"
        # 8 threads × 10 items = 80, but capacity default 1000 so nothing dropped
        assert buf.count() == 80
        buf.close()

    def test_concurrent_enqueue_capped_at_capacity(self, tmp_path: Path) -> None:
        """Concurrent enqueue with capacity < total must stay at capacity, no exception."""
        buf = OfflineBuffer(tmp_path / "buf.db", capacity=20)
        errors: list[Exception] = []

        def worker() -> None:
            try:
                for i in range(10):
                    buf.enqueue("/api/agent/results", {"i": i})
            except Exception as exc:  # noqa: BLE001
                errors.append(exc)

        threads = [threading.Thread(target=worker) for _ in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        assert errors == [], f"Thread exceptions: {errors}"
        assert buf.count() <= 20
        buf.close()


# ---------------------------------------------------------------------------
# Permanent 4xx leaves FIFO but remains in the parked journal
# ---------------------------------------------------------------------------


class TestNonRetryableError:
    def test_4xx_is_parked_as_non_retryable(self, result_buffer: OfflineBuffer) -> None:
        transport, sender = make_transport([(400, {"error": "bad request"})], buffer=result_buffer)
        transport.enqueue_result({"camera_id": "cam-1"})
        assert transport.flush() == 0
        assert result_buffer.count() == 0
        assert transport.parked_results() == {}
        assert len(sender.calls) == 1

    def test_preserves_stable_server_code_for_actionable_pairing_errors(self) -> None:
        transport, _ = make_transport(
            [
                (
                    426,
                    {
                        "ok": False,
                        "error": {
                            "code": "update_required",
                            "message": "Install the latest Camera Helper.",
                        },
                    },
                )
            ],
            max_attempts=1,
            token="",
        )
        with pytest.raises(NonRetryableError) as caught:
            transport.pair_start("a" * 64, "0.1.0")
        assert caught.value.status == 426
        assert caught.value.code == "update_required"

    def test_4xx_sender_called_exactly_once(self) -> None:
        """_send must not retry a 4xx — sender called exactly once."""
        transport, sender = make_transport(
            [(400, {"error": "bad request"})],
            buffer=None,
            max_attempts=3,
        )
        assert transport.heartbeat({"status": "running"}) is False
        assert len(sender.calls) == 1

    def test_flush_parks_a_refused_4xx_and_delivers_the_next(
        self, tmp_path: Path, caplog: pytest.LogCaptureFixture
    ) -> None:
        """flush: a 4xx row leaves the queue (warned) but is kept; the next row is sent."""
        buf = OfflineBuffer(tmp_path / "buf.db")
        buf.enqueue(
            "/api/agent/results",
            {"camera_id": "refused", "captured_at": "2026-06-11T00:00:00Z"},
        )
        buf.enqueue(
            "/api/agent/results",
            {"camera_id": "valid", "captured_at": "2026-06-11T00:00:00Z"},
        )
        assert buf.count() == 2

        transport, sender = make_transport(
            [_refusal(404, "camera_not_found"), (200, {"ok": True})],
            buffer=buf,
            max_attempts=1,
        )
        with caplog.at_level(logging.WARNING):
            flushed = transport.flush()

        assert flushed == 1
        assert buf.count() == 0
        assert len(sender.calls) == 2
        assert transport.parked_results() == {"camera_not_found": 1}
        buf.close()

    def test_flush_stops_on_retryable_5xx(self, tmp_path: Path) -> None:
        """flush still stops on a retryable 5xx leaving item buffered."""
        buf = OfflineBuffer(tmp_path / "buf.db")
        buf.enqueue(
            "/api/agent/results",
            {"camera_id": "cam-1", "captured_at": "2026-06-11T00:00:00Z"},
        )

        transport, _ = make_transport(
            [(503, {}), (503, {}), (503, {})],
            buffer=buf,
            max_attempts=3,
        )
        flushed = transport.flush()
        assert flushed == 0
        assert buf.count() == 1
        buf.close()


class TestRejectedResultsAreCounted:
    def _rejected(self, losses: LossCounters) -> dict[str, int]:
        return losses.report()["results_rejected_4xx"]

    def test_a_result_refused_with_a_permanent_4xx_is_counted(
        self, result_buffer: OfflineBuffer
    ) -> None:
        losses = LossCounters(SILENT_LOSS_CAUSES)
        transport, _ = make_transport(
            [(422, {"ok": False})], silent_losses=losses, buffer=result_buffer
        )
        transport.enqueue_result({"camera_id": "cam-1"})
        assert transport.flush() == 0
        assert transport.parked_results() == {}
        assert self._rejected(losses) == {"since_report": 1, "total": 1}
        assert transport.flush() == 0
        assert self._rejected(losses) == {"since_report": 1, "total": 1}

    def test_flush_counts_stale_and_invalid_discards_separately(self, tmp_path: Path) -> None:
        losses = LossCounters(SILENT_LOSS_CAUSES)
        buf = OfflineBuffer(tmp_path / "buf.db")
        for camera_id in ("stale-revision", "invalid", "valid"):
            buf.enqueue("/api/agent/results", {"camera_id": camera_id})
        transport, _ = make_transport(
            [_refusal(409, "monitoring_config_changed"), (422, {}), (200, {"ok": True})],
            buffer=buf,
            max_attempts=1,
            silent_losses=losses,
        )
        assert transport.flush() == 1
        assert buf.count() == 0
        assert self._rejected(losses) == {"since_report": 1, "total": 1}
        assert losses.report()["results_stale_config"]["total"] == 1
        buf.close()

    @pytest.mark.parametrize("status", [401, 429, 503])
    def test_kept_results_and_retries_are_not_rejections(self, tmp_path: Path, status: int) -> None:
        losses = LossCounters(SILENT_LOSS_CAUSES)
        buf = OfflineBuffer(tmp_path / "buf.db")
        transport, _ = make_transport(
            [(status, {}), (status, {})], buffer=buf, max_attempts=1, silent_losses=losses
        )
        transport.enqueue_result({"camera_id": "cam-1"})
        assert transport.flush() == 0
        assert transport.flush() == 0
        assert buf.count() == 1
        assert self._rejected(losses) == {"since_report": 0, "total": 0}
        buf.close()

    def test_a_refused_heartbeat_is_not_a_rejected_result(self) -> None:
        losses = LossCounters(SILENT_LOSS_CAUSES)
        transport, _ = make_transport([(422, {})], silent_losses=losses)
        assert transport.heartbeat({"status": "online"}) is False
        assert self._rejected(losses) == {"since_report": 0, "total": 0}


_HOUR = 3600.0


def _refusal(status: int, code: str) -> tuple[int, dict[str, Any]]:
    return status, {"ok": False, "error": {"code": code, "message": "refused"}}


class TestRefusedResultsAreParked:
    """Recoverable refusals retry before fresh facts; permanent ones are counted."""

    @pytest.mark.parametrize("same_camera", [False, True])
    def test_a_permanently_refused_row_cannot_starve_a_recovered_row(
        self, result_buffer: OfflineBuffer, same_camera: bool
    ) -> None:
        clock = FakeClock()
        for request, camera in (
            ("poisoned", "cam-a"),
            *((f"recovered-{index}", "cam-a" if same_camera else "cam-b") for index in range(3)),
        ):
            row = result_buffer.enqueue(
                "/api/agent/results", {"agent_request_id": request, "camera_id": camera}
            )
            result_buffer.park(
                row, status=404, code="camera_not_found", now=clock.now, retry_after_s=0
            )
        calls: list[str] = []

        def send(_url: str, payload: dict[str, Any], _headers: dict[str, str]):
            calls.append(payload["agent_request_id"])
            return _refusal(404, "camera_not_found") if calls[-1] == "poisoned" else (200, {})

        transport = CloudTransport(
            "https://cloud.test",
            "test-token",
            sender=send,
            buffer=result_buffer,
            max_attempts=1,
            clock=clock,
        )
        first = transport.flush()
        clock.now += _HOUR
        second = transport.flush()
        assert first + second == 3
        assert [request for request in calls if request.startswith("recovered")] == [
            "recovered-0",
            "recovered-1",
            "recovered-2",
        ]
        assert transport.parked_results() == {"camera_not_found": 1}

    def test_two_cameras_recover_in_capture_order_after_two_hours_of_refusals(
        self, result_buffer: OfflineBuffer
    ) -> None:
        clock = FakeClock()
        recovered = False
        calls: list[tuple[str, int]] = []
        for index in range(4):
            for camera in ("a", "b"):
                row = result_buffer.enqueue(
                    "/api/agent/results", {"camera_id": camera, "index": index}
                )
                result_buffer.park(
                    row, status=404, code="camera_not_found", now=clock.now, retry_after_s=0
                )

        def send(_url: str, payload: dict[str, Any], _headers: dict[str, str]):
            calls.append((payload["camera_id"], payload["index"]))
            return (200, {}) if recovered else _refusal(404, "camera_not_found")

        transport = CloudTransport(
            "https://cloud.test", "token", sender=send, buffer=result_buffer, clock=clock
        )
        for _ in range(2):
            assert transport.flush() == 0
            clock.now += _HOUR
        calls.clear()
        recovered = True
        assert transport.flush() == 8
        for camera in ("a", "b"):
            assert [index for sent_camera, index in calls if sent_camera == camera] == list(
                range(4)
            )
        assert result_buffer.parked_count() == 0

    @pytest.mark.parametrize(
        "reply",
        [_refusal(404, "camera_not_found"), _refusal(503, "catalog_config_unavailable")],
    )
    def test_two_probes_per_hour_rotate_without_reordering_the_oldest_probe(
        self, result_buffer: OfflineBuffer, reply: tuple[int, dict[str, Any]]
    ) -> None:
        clock = FakeClock()
        for index in range(4):
            row = result_buffer.enqueue("/api/agent/results", {"camera_id": "a", "index": index})
            result_buffer.park(
                row, status=reply[0], code=reply[1]["error"]["code"], now=clock.now, retry_after_s=0
            )
        transport, sender = make_transport([reply] * 6, buffer=result_buffer, clock=clock)
        for count in range(1, 4):
            assert transport.flush() == 0
            assert len(sender.calls) == count * 2
            assert transport.flush() == 0
            assert len(sender.calls) == count * 2
            clock.now += _HOUR
        assert [payload["index"] for _, payload, _ in sender.calls] == [0, 1, 0, 2, 0, 3]

    def test_second_probe_can_reach_beyond_the_retry_batch_then_drains_in_id_order(
        self, result_buffer: OfflineBuffer
    ) -> None:
        clock = FakeClock()
        for index in range(55):
            row = result_buffer.enqueue("/api/agent/results", {"camera_id": "a", "index": index})
            result_buffer.park(
                row, status=404, code="camera_not_found", now=clock.now, retry_after_s=0
            )
            if index < 54:
                result_buffer.reschedule_parked(
                    row, status=404, code="camera_not_found", now=clock.now, retry_after_s=0
                )
        transport, sender = make_transport(
            [_refusal(404, "camera_not_found"), *((200, {}) for _ in range(49))],
            buffer=result_buffer,
            max_attempts=1,
            clock=clock,
        )
        assert transport.flush() == 49
        assert [payload["index"] for _, payload, _ in sender.calls] == [0, 54, *range(1, 49)]
        assert result_buffer.parked_count() == 6

    def test_staggered_due_rows_share_the_retry_hour_after_restart(self, tmp_path: Path) -> None:
        clock = FakeClock()
        path = tmp_path / "staggered.db"
        buffer = OfflineBuffer(path)
        for index, delay in enumerate((0, 0, 60, 2 * _HOUR)):
            row = buffer.enqueue("/api/agent/results", {"camera_id": "a", "index": index})
            buffer.park(
                row, status=404, code="camera_not_found", now=clock.now, retry_after_s=delay
            )
        transport, sender = make_transport(
            [_refusal(404, "camera_not_found")] * 2, buffer=buffer, clock=clock
        )
        assert transport.flush() == 0
        assert [payload["index"] for _, payload, _ in sender.calls] == [0, 1]
        buffer.close()

        buffer = OfflineBuffer(path)
        try:
            clock.now += 60
            transport, sender = make_transport([(200, {})] * 3, buffer=buffer, clock=clock)
            assert transport.flush() == 0
            assert sender.calls == []
            clock.now += _HOUR - 60
            assert transport.flush() == 3
            assert [payload["index"] for _, payload, _ in sender.calls] == [0, 1, 2]
            assert buffer.parked_count() == 1
        finally:
            buffer.close()

    def test_newly_parked_row_joins_existing_retry_hour_after_restart(self, tmp_path: Path) -> None:
        clock = FakeClock()
        path = tmp_path / "new-parked.db"
        buffer = OfflineBuffer(path)
        for index in range(2):
            row = buffer.enqueue("/api/agent/results", {"camera_id": "a", "index": index})
            buffer.park(row, status=404, code="camera_not_found", now=clock.now, retry_after_s=0)
        transport, sender = make_transport(
            [_refusal(404, "camera_not_found")] * 3, buffer=buffer, clock=clock
        )
        assert transport.flush() == 0
        clock.now += 60
        transport.enqueue_result({"camera_id": "a", "index": 2})
        assert transport.flush() == 0
        assert [payload["index"] for _, payload, _ in sender.calls] == [0, 1, 2]
        buffer.close()

        buffer = OfflineBuffer(path)
        try:
            clock.now += 600
            transport, sender = make_transport([(200, {})] * 3, buffer=buffer, clock=clock)
            assert transport.flush() == 0
            assert sender.calls == []
            clock.now += _HOUR - 660
            assert transport.flush() == 3
            assert [payload["index"] for _, payload, _ in sender.calls] == [0, 1, 2]
            assert buffer.parked_count() == 0
        finally:
            buffer.close()

    @pytest.mark.parametrize("reply", [(422, {}), _refusal(409, "monitoring_config_changed")])
    @pytest.mark.parametrize("discard_first", [False, True])
    def test_discarding_a_probe_does_not_allow_a_third_before_recovery(
        self,
        result_buffer: OfflineBuffer,
        reply: tuple[int, dict[str, Any]],
        discard_first: bool,
    ) -> None:
        clock = FakeClock()
        for index in range(3):
            row = result_buffer.enqueue("/api/agent/results", {"camera_id": "a", "index": index})
            result_buffer.park(
                row, status=404, code="camera_not_found", now=clock.now, retry_after_s=0
            )
        script = [_refusal(404, "camera_not_found"), reply]
        if discard_first:
            script.reverse()
        transport, sender = make_transport(
            [*script, (200, {})],
            buffer=result_buffer,
            clock=clock,
        )
        assert transport.flush() == 0
        assert [payload["index"] for _, payload, _ in sender.calls] == [0, 1]
        assert transport.flush() == 0
        assert len(sender.calls) == 2
        assert result_buffer.parked_count() == 2

    def test_a_parked_result_delivers_before_the_fifo(self, result_buffer: OfflineBuffer) -> None:
        clock = FakeClock()
        transport, sender = make_transport(
            [_refusal(404, "camera_not_found"), (200, {}), (200, {})],
            buffer=result_buffer,
            max_attempts=1,
            clock=clock,
        )
        transport.enqueue_result({"agent_request_id": "old"})
        assert transport.flush() == 0
        assert transport.parked_results() == {"camera_not_found": 1}
        clock.now += 599
        assert transport.flush() == 0
        assert len(sender.calls) == 1
        transport.enqueue_result({"agent_request_id": "fresh"})
        clock.now += 1
        assert transport.flush() == 2
        assert [payload["agent_request_id"] for _, payload, _ in sender.calls] == [
            "old",
            "old",
            "fresh",
        ]
        assert transport.parked_results() == {}

    def test_changed_refusal_reschedules_the_original_cohort_once(
        self,
        result_buffer: OfflineBuffer,
    ) -> None:
        clock = FakeClock()
        for index in range(100):
            row = result_buffer.enqueue("/api/agent/results", {"index": index})
            result_buffer.park(
                row, status=404, code="camera_not_found", now=clock.now, retry_after_s=0
            )
        transport, sender = make_transport(
            [_refusal(403, "camera_not_owned")] * 2,
            buffer=result_buffer,
            max_attempts=1,
            clock=clock,
        )
        assert transport.flush() == 0
        assert len(sender.calls) == 2
        assert result_buffer.due_parked(clock.now) == []
        rows = result_buffer.due_parked(clock.now + _HOUR, limit=100)
        assert len(rows) == 100
        assert all(row.attempts == 1 for row in rows[2:])
        assert all(row.attempts == 2 for row in rows[:2])
        assert all(row.code == "camera_not_owned" for row in rows[:2])
        assert all(row.code == "camera_not_found" for row in rows[2:])
        assert transport.flush() == 0
        assert len(sender.calls) == 2

    @pytest.mark.parametrize(
        "second_reply,expected_calls,still_parked",
        [
            # One blip: retried at once, delivered in capture order.
            ([(500, {}), (200, {})], [0, 1, 1, 2], 0),
            # Two in a row: the row waits its hour, as before.
            ([(500, {}), (502, {})], [0, 1, 1, 2], 1),
            # A row-deterministic 5xx is never retried.
            ([_refusal(503, "catalog_config_unavailable")], [0, 1, 2], 1),
        ],
    )
    def test_a_recovering_cohorts_row_gets_one_retry_after_a_transient_5xx(
        self,
        result_buffer: OfflineBuffer,
        second_reply: list[tuple[int, dict[str, Any]]],
        expected_calls: list[int],
        still_parked: int,
    ) -> None:
        clock = FakeClock()
        for index in range(3):
            row = result_buffer.enqueue("/api/agent/results", {"camera_id": "a", "index": index})
            result_buffer.park(
                row, status=404, code="camera_not_found", now=clock.now, retry_after_s=0
            )
        replies = {0: [(200, {})], 1: list(second_reply), 2: [(200, {})]}
        calls: list[int] = []

        def send(_url: str, payload: dict[str, Any], _headers: dict[str, str]):
            calls.append(payload["index"])
            return replies[payload["index"]].pop(0)

        transport = CloudTransport(
            "https://cloud.test",
            "token",
            sender=send,
            buffer=result_buffer,
            backoff_base=0.0,
            sleep=lambda _: None,
            clock=clock,
        )
        assert transport.flush() == 3 - still_parked
        assert calls == expected_calls
        assert result_buffer.parked_count() == still_parked
        if still_parked:
            assert result_buffer.due_parked(clock.now + _HOUR - 1) == []

    def test_a_cohort_that_has_not_recovered_gets_no_extra_5xx_retry(
        self, result_buffer: OfflineBuffer
    ) -> None:
        clock = FakeClock()
        row = result_buffer.enqueue("/api/agent/results", {"camera_id": "a"})
        result_buffer.park(row, status=404, code="camera_not_found", now=clock.now, retry_after_s=0)
        transport, sender = make_transport([(500, {})], buffer=result_buffer, clock=clock)
        assert transport.flush() == 0
        assert len(sender.calls) == 1
        assert result_buffer.parked_count() == 1

    def test_successful_cohort_drains_up_to_fifty_then_fifo(
        self,
        result_buffer: OfflineBuffer,
    ) -> None:
        clock = FakeClock()
        for index in range(60):
            row = result_buffer.enqueue("/api/agent/results", {"index": index})
            result_buffer.park(
                row, status=404, code="camera_not_found", now=clock.now, retry_after_s=0
            )
        result_buffer.enqueue("/api/agent/results", {"index": 60})
        transport, sender = make_transport(
            [(200, {})] * 51,
            buffer=result_buffer,
            max_attempts=1,
            clock=clock,
        )
        assert transport.flush() == 51
        assert [payload["index"] for _, payload, _ in sender.calls] == [*range(50), 60]
        assert transport.parked_results() == {"camera_not_found": 10}
        assert result_buffer.count() == 0

    @pytest.mark.parametrize(
        "reply,counter",
        [
            (_refusal(409, "monitoring_config_changed"), "results_stale_config"),
            (_refusal(409, "catalog_config_changed"), "results_stale_config"),
            ((422, {}), "results_rejected_4xx"),
        ],
    )
    def test_parked_rows_now_permanently_refused_are_discarded(
        self,
        result_buffer: OfflineBuffer,
        reply: tuple[int, dict[str, Any]],
        counter: str,
    ) -> None:
        clock = FakeClock()
        for index in range(2):
            row = result_buffer.enqueue("/api/agent/results", {"index": index})
            result_buffer.park(
                row, status=404, code="camera_not_found", now=clock.now, retry_after_s=0
            )
        losses = LossCounters(SILENT_LOSS_CAUSES)
        transport, sender = make_transport(
            [reply, reply],
            buffer=result_buffer,
            max_attempts=1,
            clock=clock,
            silent_losses=losses,
        )
        assert transport.flush() == 0
        assert len(sender.calls) == 2
        assert transport.parked_results() == {}
        assert losses.report()[counter]["total"] == 2
        assert transport.dropped_results() == (0, 0)

    @pytest.mark.parametrize(
        "reply",
        [
            OSError("offline"),
            (401, {}),
            (429, {}),
            _refusal(503, "helper_update_required"),
            _refusal(503, "agent_auth_unavailable"),
            _refusal(503, "camera_lookup_unavailable"),
            _refusal(503, "rate_limit_unavailable"),
        ],
    )
    def test_outage_or_auth_stops_parked_and_fifo(
        self,
        result_buffer: OfflineBuffer,
        reply: Any,
    ) -> None:
        clock = FakeClock()
        row = result_buffer.enqueue("/api/agent/results", {"name": "old"})
        result_buffer.park(row, status=404, code="camera_not_found", now=clock.now, retry_after_s=0)
        result_buffer.enqueue("/api/agent/results", {"name": "new"})
        transport, sender = make_transport(
            [reply],
            buffer=result_buffer,
            max_attempts=1,
            clock=clock,
        )
        assert transport.flush() == 0
        assert [payload["name"] for _, payload, _ in sender.calls] == ["old"]
        assert result_buffer.count() == 1
        assert transport.parked_results() == {"camera_not_found": 1}

    def test_parked_5xx_retry_does_not_block_fifo(self, result_buffer: OfflineBuffer) -> None:
        clock = FakeClock()
        row = result_buffer.enqueue("/api/agent/results", {"name": "old"})
        result_buffer.park(row, status=500, code="internal", now=clock.now, retry_after_s=0)
        result_buffer.enqueue("/api/agent/results", {"name": "new"})
        transport, sender = make_transport(
            [_refusal(500, "internal"), (200, {})],
            buffer=result_buffer,
            max_attempts=1,
            clock=clock,
        )
        assert transport.flush() == 1
        assert [payload["name"] for _, payload, _ in sender.calls] == ["old", "new"]
        assert result_buffer.due_parked(clock.now + _HOUR - 1) == []
        assert len(result_buffer.due_parked(clock.now + _HOUR)) == 1

    def test_expiration_runs_during_a_fifo_hold(self, result_buffer: OfflineBuffer) -> None:
        clock = FakeClock()
        row = result_buffer.enqueue("/api/agent/results", {"name": "old"})
        result_buffer.park(row, status=404, code="camera_not_found", now=clock.now - 72 * _HOUR - 1)
        result_buffer.hold_fifo(now=clock.now, first_s=600, then_s=3600)
        result_buffer.enqueue("/api/agent/results", {"name": "held"})
        losses = LossCounters(SILENT_LOSS_CAUSES)
        transport, sender = make_transport(
            [],
            buffer=result_buffer,
            max_attempts=1,
            clock=clock,
            silent_losses=losses,
        )
        assert transport.flush() == 0
        assert sender.calls == []
        assert transport.parked_results() == {}
        assert result_buffer.count() == 1
        assert losses.report()["results_parked_expired"]["total"] == 1
        assert transport.dropped_results() == (1, 1)
        assert transport.flush() == 0
        assert losses.report()["results_parked_expired"]["total"] == 1

    def test_retention_cap_is_two_thousand(self, result_buffer: OfflineBuffer) -> None:
        clock = FakeClock()
        for index in range(2001):
            row = result_buffer.enqueue("/api/agent/results", {"index": index})
            result_buffer.park(row, status=404, code="camera_not_found", now=clock.now)
        transport, sender = make_transport([], buffer=result_buffer, clock=clock)
        assert transport.flush() == 0
        assert sender.calls == []
        assert transport.parked_results() == {"camera_not_found": 2000}
        assert transport.dropped_results() == (1, 1)

    def test_bad_refusal_code_is_never_reported_or_logged(
        self,
        result_buffer: OfflineBuffer,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        transport, _ = make_transport(
            [_refusal(404, "Bad secret-token-code!")],
            buffer=result_buffer,
            max_attempts=1,
            clock=FakeClock(),
        )
        transport.enqueue_result({"camera_id": "cam-1"})
        transport.flush()
        assert transport.parked_results() == {"http_404": 1}
        assert "Bad secret-token-code!" not in caplog.text


class TestPlanHoldsPreserveOrder:
    def test_plan_hold_survives_restart_and_uses_ten_minutes_then_hourly(
        self,
        tmp_path: Path,
    ) -> None:
        path = tmp_path / "buf.db"
        clock = FakeClock()
        buf = OfflineBuffer(path)
        for name in ("old", "new"):
            buf.enqueue("/api/agent/results", {"name": name})
        transport, sender = make_transport(
            [_refusal(403, "plan_required")],
            buffer=buf,
            max_attempts=1,
            clock=clock,
        )
        assert transport.flush() == 0
        assert [row.payload["name"] for row in buf.pending()] == ["old", "new"]
        assert buf.parked_counts() == {}
        buf.close()
        buf = OfflineBuffer(path)
        try:
            resumed, sender = make_transport(
                [_refusal(403, "plan_required"), (200, {}), (200, {})],
                buffer=buf,
                max_attempts=1,
                clock=clock,
            )
            clock.now += 599
            assert resumed.flush() == 0
            assert sender.calls == []
            clock.now += 1
            assert resumed.flush() == 0
            assert len(sender.calls) == 1
            clock.now += 3599
            assert resumed.flush() == 0
            assert len(sender.calls) == 1
            clock.now += 1
            assert resumed.flush() == 2
            assert [payload["name"] for _, payload, _ in sender.calls] == ["old", "old", "new"]
            assert buf.fifo_hold_until() is None
            assert resumed.dropped_results() == (0, 0)
        finally:
            buf.close()

    def test_a_clock_stepped_back_past_the_hourly_retry_does_not_stretch_the_hold(
        self, result_buffer: OfflineBuffer
    ) -> None:
        clock = FakeClock()
        result_buffer.enqueue("/api/agent/results", {"name": "held"})
        transport, sender = make_transport(
            [_refusal(403, "plan_required"), _refusal(403, "plan_required"), (200, {})],
            buffer=result_buffer,
            max_attempts=1,
            clock=clock,
        )
        assert transport.flush() == 0
        assert result_buffer.fifo_hold_until() == clock.now + 600
        # A small step back stays inside a real hold: still held.
        clock.now -= 100
        assert transport.flush() == 0
        assert len(sender.calls) == 1
        # A day back would make the ten-minute hold last a day; it counts as over.
        clock.now -= 24 * _HOUR
        assert transport.flush() == 0
        assert len(sender.calls) == 2
        assert result_buffer.fifo_hold_until() == clock.now + _HOUR
        clock.now += _HOUR
        assert transport.flush() == 1
        assert result_buffer.fifo_hold_until() is None

    def test_parked_plan_refusal_holds_the_fifo(self, result_buffer: OfflineBuffer) -> None:
        clock = FakeClock()
        row = result_buffer.enqueue("/api/agent/results", {"name": "old"})
        result_buffer.park(row, status=404, code="camera_not_found", now=clock.now, retry_after_s=0)
        result_buffer.enqueue("/api/agent/results", {"name": "new"})
        transport, sender = make_transport(
            [_refusal(403, "plan_required")],
            buffer=result_buffer,
            max_attempts=1,
            clock=clock,
        )
        assert transport.flush() == 0
        assert len(sender.calls) == 1
        assert result_buffer.count() == 1
        assert result_buffer.fifo_hold_until() == clock.now + 600
        assert transport.parked_results() == {"camera_not_found": 1}


class TestServerErrorsDoNotBlockTheQueue:
    """A row the cloud answers 5xx for, again and again, is set aside so the queue moves."""

    def _drain(
        self, buf: OfflineBuffer, clock: FakeClock, script: list[Any], losses: LossCounters
    ) -> tuple[int, ScriptedSender]:
        transport, sender = make_transport(
            script, buffer=buf, max_attempts=1, silent_losses=losses, clock=clock
        )
        return transport.flush(), sender

    def test_a_row_failing_five_times_over_half_an_hour_is_parked(self, tmp_path: Path) -> None:
        clock = FakeClock()
        losses = LossCounters(SILENT_LOSS_CAUSES)
        buf = OfflineBuffer(tmp_path / "buf.db")
        buf.enqueue("/api/agent/results", {"camera_id": "stuck"})
        buf.enqueue("/api/agent/results", {"camera_id": "next"})
        for _ in range(4):
            assert self._drain(buf, clock, [(500, {})], losses)[0] == 0
            clock.now += 10 * 60
        assert buf.count() == 2

        flushed, sender = self._drain(
            buf, clock, [_refusal(503, "catalog_config_unavailable"), (200, {"ok": True})], losses
        )

        assert flushed == 1
        assert [payload["camera_id"] for _, payload, _ in sender.calls] == ["stuck", "next"]
        assert buf.count() == 0
        assert buf.parked_counts() == {"catalog_config_unavailable": 1}
        assert losses.report()["results_parked_5xx"]["total"] == 1
        buf.close()

    def test_five_quick_failures_do_not_park_the_row(self, tmp_path: Path) -> None:
        clock = FakeClock()
        losses = LossCounters(SILENT_LOSS_CAUSES)
        buf = OfflineBuffer(tmp_path / "buf.db")
        buf.enqueue("/api/agent/results", {"camera_id": "stuck"})
        for _ in range(5):
            self._drain(buf, clock, [(500, {})], losses)
            clock.now += 60

        assert buf.count() == 1
        assert buf.parked_counts() == {}
        buf.close()

    def test_an_unreachable_cloud_never_counts_against_a_row(self, tmp_path: Path) -> None:
        clock = FakeClock()
        losses = LossCounters(SILENT_LOSS_CAUSES)
        buf = OfflineBuffer(tmp_path / "buf.db")
        buf.enqueue("/api/agent/results", {"camera_id": "cam-1"})
        for _ in range(10):
            self._drain(buf, clock, [OSError("offline")], losses)
            clock.now += 10 * 60

        assert buf.count() == 1
        assert buf.parked_counts() == {}
        buf.close()

    def test_rate_limiting_never_counts_against_a_row(self, tmp_path: Path) -> None:
        clock = FakeClock()
        losses = LossCounters(SILENT_LOSS_CAUSES)
        buf = OfflineBuffer(tmp_path / "buf.db")
        buf.enqueue("/api/agent/results", {"camera_id": "cam-1"})
        for _ in range(10):
            self._drain(buf, clock, [(429, {})], losses)
            clock.now += 10 * 60

        assert buf.count() == 1
        buf.close()


class TestServerFailureProbe:
    @pytest.mark.parametrize(
        "probe_reply,flushed,parked,remaining",
        [
            ((200, {}), 2, {"internal": 1}, []),
            (_refusal(404, "camera_not_found"), 1, {"internal": 1, "camera_not_found": 1}, []),
            (_refusal(409, "monitoring_config_changed"), 1, {"internal": 1}, []),
            ((422, {}), 1, {"internal": 1}, []),
            (_refusal(403, "plan_required"), 0, {}, ["head", "probe", "fresh"]),
            (_refusal(500, "internal"), 0, {}, ["head", "probe", "fresh"]),
            ((500, {}), 0, {}, ["head", "probe", "fresh"]),
            (OSError("offline"), 0, {}, ["head", "probe", "fresh"]),
            ((429, {}), 0, {}, ["head", "probe", "fresh"]),
            ((401, {}), 0, {}, ["head", "probe", "fresh"]),
            (_refusal(503, "helper_update_required"), 0, {}, ["head", "probe", "fresh"]),
        ],
    )
    def test_probe_distinguishes_row_failure_from_outage(
        self,
        result_buffer: OfflineBuffer,
        probe_reply: Any,
        flushed: int,
        parked: dict[str, int],
        remaining: list[str],
    ) -> None:
        clock = FakeClock()
        head = result_buffer.enqueue("/api/agent/results", {"name": "head"})
        for _ in range(4):
            result_buffer.record_server_failure(head, clock.now - 1800)
        for name in ("probe", "fresh"):
            result_buffer.enqueue("/api/agent/results", {"name": name})
        losses = LossCounters(SILENT_LOSS_CAUSES)
        transport, sender = make_transport(
            [_refusal(500, "internal"), probe_reply, (200, {})],
            buffer=result_buffer,
            max_attempts=1,
            clock=clock,
            silent_losses=losses,
        )
        assert transport.flush() == flushed
        assert transport.parked_results() == parked
        assert [row.payload["name"] for row in result_buffer.pending()] == remaining
        expected_calls = ["head", "probe"] + (["fresh"] if not remaining else [])
        assert [payload["name"] for _, payload, _ in sender.calls] == expected_calls
        assert losses.report()["results_parked_5xx"]["total"] == int(bool(parked))
        if parked:
            # A 5xx dead letter waits an hour, not the first 4xx ten-minute wait.
            assert all(
                row.payload["name"] != "head" for row in result_buffer.due_parked(clock.now + 3599)
            )

    @pytest.mark.parametrize(
        "head_code",
        [
            "helper_update_required",
            "agent_auth_unavailable",
            "camera_lookup_unavailable",
            "rate_limit_unavailable",
        ],
    )
    def test_known_outage_never_probes_or_strikes_the_head(
        self,
        result_buffer: OfflineBuffer,
        head_code: str,
    ) -> None:
        clock = FakeClock()
        head = result_buffer.enqueue("/api/agent/results", {"name": "head"})
        result_buffer.enqueue("/api/agent/results", {"name": "new"})
        transport, sender = make_transport(
            [_refusal(503, head_code)] * 10,
            buffer=result_buffer,
            max_attempts=1,
            clock=clock,
        )
        for _ in range(10):
            assert transport.flush() == 0
            clock.now += 600
        assert [payload["name"] for _, payload, _ in sender.calls] == ["head"] * 10
        assert result_buffer.record_server_failure(head, clock.now) == (1, clock.now)
        assert transport.parked_results() == {}

    def test_two_generic_uncoded_errors_keep_fifo(self, result_buffer: OfflineBuffer) -> None:
        clock = FakeClock()
        head = result_buffer.enqueue("/api/agent/results", {"name": "head"})
        result_buffer.enqueue("/api/agent/results", {"name": "probe"})
        for _ in range(4):
            result_buffer.record_server_failure(head, clock.now - 1800)
        transport, sender = make_transport(
            [(500, {}), (500, {})],
            buffer=result_buffer,
            max_attempts=1,
            clock=clock,
        )
        assert transport.flush() == 0
        assert len(sender.calls) == 2
        assert result_buffer.count() == 2
        assert transport.parked_results() == {}

    def test_no_next_row_means_no_proof_to_park(self, result_buffer: OfflineBuffer) -> None:
        clock = FakeClock()
        head = result_buffer.enqueue("/api/agent/results", {"name": "head"})
        for _ in range(4):
            result_buffer.record_server_failure(head, clock.now - 1800)
        transport, sender = make_transport(
            [(500, {})],
            buffer=result_buffer,
            max_attempts=1,
            clock=clock,
        )
        assert transport.flush() == 0
        assert len(sender.calls) == 1
        assert result_buffer.count() == 1
        assert transport.parked_results() == {}

    def test_deterministic_catalog_rows_eventually_free_the_next_camera(
        self,
        result_buffer: OfflineBuffer,
    ) -> None:
        clock = FakeClock()
        for name in ("bad-1", "bad-2", "valid"):
            result_buffer.enqueue("/api/agent/results", {"name": name})
        sent: list[str] = []

        def sender(_url: str, payload: dict[str, Any], _headers: dict[str, str]) -> Any:
            name = payload["name"]
            sent.append(name)
            return _refusal(503, "catalog_config_unavailable") if name != "valid" else (200, {})

        transport = CloudTransport(
            "https://example.com",
            "token",
            sender=sender,
            buffer=result_buffer,
            max_attempts=1,
            clock=clock,
        )
        delivered = 0
        for _ in range(10):
            delivered += transport.flush()
            clock.now += 600
        assert delivered == 1
        assert sent.count("valid") == 1
        assert result_buffer.count() == 0
        assert transport.parked_results() == {"catalog_config_unavailable": 2}

    def test_one_probe_per_flush(self, result_buffer: OfflineBuffer) -> None:
        clock = FakeClock()
        for name in ("bad-1", "good-1", "bad-2", "good-2"):
            row = result_buffer.enqueue("/api/agent/results", {"name": name})
            if name.startswith("bad"):
                for _ in range(4):
                    result_buffer.record_server_failure(row, clock.now - 1800)
        transport, sender = make_transport(
            [(500, {}), (200, {}), (500, {})],
            buffer=result_buffer,
            max_attempts=1,
            clock=clock,
        )
        assert transport.flush() == 1
        assert [payload["name"] for _, payload, _ in sender.calls] == ["bad-1", "good-1", "bad-2"]
        assert [row.payload["name"] for row in result_buffer.pending()] == ["bad-2", "good-2"]
        assert transport.parked_results() == {"http_500": 1}


class TestTransientClientErrors:
    @pytest.mark.parametrize("status", [408, 425, 429])
    def test_transient_4xx_is_retried_then_kept(self, tmp_path: Path, status: int) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        transport, sender = make_transport(
            [(status, {}), (status, {}), (status, {})],
            buffer=buf,
            max_attempts=3,
        )

        transport.enqueue_result({"camera_id": "cam-1"})

        assert transport.flush() == 0
        assert len(sender.calls) == 3
        assert buf.count() == 1
        buf.close()

    @pytest.mark.parametrize("status", [408, 425, 429])
    def test_transient_4xx_does_not_remove_queued_result(self, tmp_path: Path, status: int) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        buf.enqueue("/api/agent/results", {"camera_id": "cam-1"})
        transport, _ = make_transport(
            [(status, {}), (status, {}), (status, {})],
            buffer=buf,
            max_attempts=3,
        )

        assert transport.flush() == 0
        assert buf.count() == 1
        buf.close()

    def test_retry_after_is_honored_and_never_sleeps_more_than_sixty_seconds(self) -> None:
        sleeps: list[float] = []

        def sender(
            _url: str, _payload: dict[str, Any], _headers: dict[str, str]
        ) -> tuple[int, dict[str, Any], dict[str, str]]:
            return 429, {}, {"retry-after": "300"}

        transport = CloudTransport(
            "https://example.com",
            "tok",
            sender=sender,
            max_attempts=2,
            backoff_base=1.0,
            sleep=sleeps.append,
        )

        assert transport.heartbeat({"status": "running"}) is False

        assert sleeps == [60.0]


class TestAuthenticationRequired:
    @pytest.mark.parametrize(
        ("status", "code"),
        [(401, None), (403, None), (403, "unauthorized"), (403, "agent_revoked")],
    )
    def test_authentication_failure_surfaces_operator_callback(
        self, status: int, code: str | None
    ) -> None:
        surfaced: list[AuthenticationRequiredError] = []
        transport = CloudTransport(
            "https://example.com",
            "tok",
            sender=ScriptedSender([(status, {"error": {"code": code}})]),
            max_attempts=1,
            on_authentication_required=surfaced.append,
        )

        assert transport.heartbeat({"status": "running"}) is False
        assert len(surfaced) == 1
        assert isinstance(surfaced[0], AuthenticationRequiredError)
        assert surfaced[0].status == status
        assert surfaced[0].code == code

    def test_plan_denial_does_not_discard_a_working_identity(self, tmp_path: Path) -> None:
        surfaced: list[int] = []
        sender = ScriptedSender(
            [
                (403, {"ok": False, "error": {"code": "plan_required"}}),
                (200, {"ok": True}),
            ]
        )
        buf = OfflineBuffer(tmp_path / "buf.db")
        transport = CloudTransport(
            "https://example.com",
            "tok",
            sender=sender,
            buffer=buf,
            max_attempts=1,
            on_authentication_required=lambda error: surfaced.append(error.status),
        )

        try:
            transport.enqueue_result({"camera_id": "cam-1"})
            assert transport.flush() == 0
            assert transport.parked_results() == {}
            assert surfaced == []
            assert buf.count() == 1
            assert transport.heartbeat({"status": "online"})
            assert all(headers["Authorization"] == "Bearer tok" for _, _, headers in sender.calls)
        finally:
            buf.close()

    def test_forbidden_read_does_not_request_new_pairing(self) -> None:
        surfaced: list[int] = []
        transport = CloudTransport(
            "https://example.com",
            "tok",
            reader=lambda _url, _headers: (403, {"error": {"code": "plan_required"}}),
            on_authentication_required=lambda error: surfaced.append(error.status),
        )

        assert transport.fetch_camera_config() is None
        assert surfaced == []


class TestFetchReassociations:
    @pytest.mark.parametrize(
        "status,body",
        [
            (503, {}),
            (200, {"data": {}}),
            (200, {"data": {"receipts": ["invalid"]}}),
        ],
    )
    def test_unavailable_or_malformed_receipts_are_not_an_empty_success(
        self, status: int, body: dict[str, Any]
    ) -> None:
        transport = CloudTransport(
            "https://example.com", "tok", reader=lambda _url, _headers: (status, body)
        )
        assert transport.fetch_reassociations() is None

    def test_empty_verified_receipts_complete_the_startup_check(self) -> None:
        calls: list[tuple[str, dict[str, str]]] = []

        def read(url: str, headers: dict[str, str]) -> tuple[int, dict[str, Any]]:
            calls.append((url, headers))
            return 200, {"ok": True, "data": {"receipts": []}}

        transport = CloudTransport("https://example.com", "tok", reader=read)
        assert transport.fetch_reassociations() == []
        assert calls[0][0] == "https://example.com/api/agent/cameras/reassociations"
        assert calls[0][1]["Authorization"] == "Bearer tok"


class TestAuthenticationRequiredBuffering:
    @pytest.mark.parametrize("status", [401, 403])
    def test_journaled_result_is_kept_while_authentication_is_required(
        self, tmp_path: Path, status: int
    ) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        surfaced: list[int] = []
        transport = CloudTransport(
            "https://example.com",
            "tok",
            sender=ScriptedSender([(status, {})]),
            buffer=buf,
            max_attempts=1,
            on_authentication_required=lambda error: surfaced.append(error.status),
        )

        transport.enqueue_result({"camera_id": "cam-1"})

        assert transport.flush() == 0
        assert buf.count() == 1
        assert surfaced == [status]
        buf.close()

    @pytest.mark.parametrize("status", [401, 403])
    def test_authentication_failure_keeps_queued_result(self, tmp_path: Path, status: int) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        buf.enqueue("/api/agent/results", {"camera_id": "cam-1"})
        transport, _ = make_transport([(status, {})], buffer=buf, max_attempts=1)

        assert transport.flush() == 0
        assert buf.count() == 1
        buf.close()


# ---------------------------------------------------------------------------
# BUG 4 — backoff must not sleep after the final attempt
# ---------------------------------------------------------------------------


class TestBackoffNoFinalSleep:
    def test_sleep_called_exactly_n_minus_1_times(self) -> None:
        """With max_attempts=3 and all attempts failing, sleep is called exactly 2 times."""
        sleep_calls: list[float] = []

        transport = CloudTransport(
            base_url="https://example.com",
            token="tok",
            sender=ScriptedSender([ConnectionError(), ConnectionError(), ConnectionError()]),
            buffer=None,
            max_attempts=3,
            backoff_base=1.0,
            sleep=lambda secs: sleep_calls.append(secs),
        )
        assert transport.heartbeat({"status": "running"}) is False

        assert len(sleep_calls) == 2  # attempts 0,1 sleep; attempt 2 (final) does NOT

    def test_sleep_called_zero_times_for_max_attempts_1(self) -> None:
        """With max_attempts=1, sleep should never be called."""
        sleep_calls: list[float] = []

        transport = CloudTransport(
            base_url="https://example.com",
            token="tok",
            sender=ScriptedSender([ConnectionError()]),
            buffer=None,
            max_attempts=1,
            backoff_base=1.0,
            sleep=lambda secs: sleep_calls.append(secs),
        )
        assert transport.heartbeat({"status": "running"}) is False

        assert len(sleep_calls) == 0


# ---------------------------------------------------------------------------
# BUG 5 — non-JSON 2xx body must not raise
# ---------------------------------------------------------------------------


class TestUrllibSenderNonJsonBody:
    def test_empty_2xx_body_delivers_the_result(self, result_buffer: OfflineBuffer) -> None:
        """The sender's empty-body reply is a successful result delivery."""
        transport, sender = make_transport([(200, {})], buffer=result_buffer)
        transport.enqueue_result({"camera_id": "cam-1", "captured_at": "2026-06-11T00:00:00Z"})
        assert transport.flush() == 1
        assert result_buffer.count() == 0
        assert len(sender.calls) == 1

    def test_urllib_sender_json_decode_error_returns_empty_dict(self) -> None:
        """Direct unit test: _urllib_sender returns (2xx, {}) when body is not JSON."""
        from unittest.mock import MagicMock, patch

        from procuremate_agent.cloud.transport import _urllib_sender

        # Simulate a 200 response with non-JSON body
        mock_response = MagicMock()
        mock_response.status = 200
        mock_response.read.return_value = b"OK not json"
        mock_response.__enter__ = lambda s: s
        mock_response.__exit__ = MagicMock(return_value=False)

        with patch("urllib.request.urlopen", return_value=mock_response):
            status, body, _headers = _urllib_sender(
                "https://example.com/api/agent/results",
                {"camera_id": "cam-1"},
                {"Authorization": "Bearer tok"},
            )

        assert status == 200
        assert body == {}


class TestUrllibSenderFollowsRedirect:
    """The canonical helper URL avoids cross-origin redirects. Same-origin
    redirects remain bounded; cross-origin redirects never receive payloads."""

    def test_rejects_cross_origin_redirect_without_reposting_payload(self) -> None:
        import urllib.error
        from http.client import HTTPMessage
        from io import BytesIO
        from unittest.mock import patch

        from procuremate_agent.cloud.transport import _urllib_sender

        hdrs = HTTPMessage()
        hdrs["Location"] = "https://www.example.com/api/agent/pair/start"
        redirect = urllib.error.HTTPError(
            "https://example.com/api/agent/pair/start",
            307,
            "Temporary Redirect",
            hdrs,
            BytesIO(b""),
        )

        calls: list[tuple[str, dict[str, str]]] = []

        def fake_urlopen(req: Any, timeout: int = 10) -> Any:
            calls.append((req.full_url, dict(req.headers)))
            raise redirect

        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            status, body, _headers = _urllib_sender(
                "https://example.com/api/agent/pair/start",
                {"token_hash": "h"},
                {"Authorization": "Bearer tok"},
            )

        assert status == 307
        assert body == {}
        assert [c[0] for c in calls] == ["https://example.com/api/agent/pair/start"]
        assert "Authorization" in calls[0][1]

    def test_same_host_redirect_keeps_authorization(self) -> None:
        """A same-host redirect (e.g. trailing slash) preserves the bearer token."""
        import urllib.error
        from http.client import HTTPMessage
        from io import BytesIO
        from unittest.mock import MagicMock, patch

        from procuremate_agent.cloud.transport import _urllib_sender

        hdrs = HTTPMessage()
        hdrs["Location"] = "https://example.com/api/agent/results/"  # same host
        redirect = urllib.error.HTTPError(
            "https://example.com/api/agent/results",
            308,
            "Permanent Redirect",
            hdrs,
            BytesIO(b""),
        )
        ok = MagicMock()
        ok.status = 200
        ok.read.return_value = b'{"ok": true}'
        ok.__enter__ = lambda s: s
        ok.__exit__ = MagicMock(return_value=False)

        seen: list[dict[str, str]] = []

        def fake_urlopen(req: Any, timeout: int = 10) -> Any:
            seen.append(dict(req.headers))
            if len(seen) == 1:
                raise redirect
            return ok

        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            status, _, _headers = _urllib_sender(
                "https://example.com/api/agent/results",
                {"camera_id": "c"},
                {"Authorization": "Bearer tok"},
            )

        assert status == 200
        assert "Authorization" in seen[1]  # preserved on same-host redirect

    def test_caps_redirect_loops(self) -> None:
        """A redirect that never resolves returns the 3xx (no infinite loop)."""
        import urllib.error
        from http.client import HTTPMessage
        from io import BytesIO
        from unittest.mock import patch

        from procuremate_agent.cloud.transport import _urllib_sender

        def make_redirect() -> urllib.error.HTTPError:
            hdrs = HTTPMessage()
            hdrs["Location"] = "https://loop.example.com/x"
            return urllib.error.HTTPError(
                "https://loop.example.com/x", 308, "Permanent Redirect", hdrs, BytesIO(b"")
            )

        def _raise_redirect(*a, **k):
            raise make_redirect()

        with patch("urllib.request.urlopen", side_effect=_raise_redirect):
            status, _, _headers = _urllib_sender(
                "https://example.com/x", {"a": 1}, {"Authorization": "Bearer tok"}
            )

        assert status == 308  # gave up after the cap rather than looping forever


# ---------------------------------------------------------------------------
# Pairing — pair_start / pair_poll (token HASH only, never the raw token)
# ---------------------------------------------------------------------------


class TestPairing:
    def test_pair_start_returns_data_envelope(self) -> None:
        transport, sender = make_transport(
            [
                (
                    200,
                    {
                        "ok": True,
                        "data": {"agent_id": "ag-1", "expires_at": "2026-05-29T14:15:00Z"},
                    },
                )
            ],
            token="",
        )
        data = transport.pair_start("hash-abc", "0.1.0")
        assert data == {"agent_id": "ag-1", "expires_at": "2026-05-29T14:15:00Z"}

    def test_pair_start_posts_path_and_body(self) -> None:
        transport, sender = make_transport(
            [(200, {"ok": True, "data": {"agent_id": "ag-1"}})],
            base_url="https://app.example.com",
            token="",
        )
        transport.pair_start("hash-abc", "0.1.0")
        url, payload, _ = sender.calls[0]
        assert url == "https://app.example.com/api/agent/pair/start"
        assert payload == {
            "token_hash": "hash-abc",
            "agent_version": "0.1.0",
        }

    def test_pair_start_can_request_same_agent_expiry_refresh(self) -> None:
        transport, sender = make_transport(
            [
                (
                    200,
                    {
                        "ok": True,
                        "data": {"agent_id": "ag-1", "expires_at": "2026-05-29T14:30:00Z"},
                    },
                )
            ],
            base_url="https://app.example.com",
            token="",
        )

        transport.pair_start("hash-abc", "0.1.0", refresh=True)

        url, payload, _ = sender.calls[0]
        assert url == "https://app.example.com/api/agent/pair/start"
        assert payload == {
            "token_hash": "hash-abc",
            "agent_version": "0.1.0",
            "refresh": True,
        }

    def test_pair_poll_returns_data_envelope(self) -> None:
        transport, sender = make_transport(
            [(200, {"ok": True, "data": {"claimed": True, "organization_id": "org-9"}})],
            token="",
        )
        data = transport.pair_poll("hash-abc")
        assert data == {"claimed": True, "organization_id": "org-9"}

    def test_pair_poll_posts_path_and_body(self) -> None:
        transport, sender = make_transport(
            [(200, {"ok": True, "data": {"claimed": False}})],
            base_url="https://app.example.com",
            token="",
        )
        transport.pair_poll("hash-abc")
        url, payload, _ = sender.calls[0]
        assert url == "https://app.example.com/api/agent/pair/poll"
        assert payload == {"token_hash": "hash-abc"}

    def test_falls_back_to_raw_body_without_data_envelope(self) -> None:
        transport, _ = make_transport(
            [(200, {"agent_id": "ag-2", "expires_at": "2026-05-29T14:15:00Z"})],
            token="",
        )
        data = transport.pair_start("h", "0.1.0")
        assert data == {"agent_id": "ag-2", "expires_at": "2026-05-29T14:15:00Z"}


# ---------------------------------------------------------------------------
# Cross-boundary correlation (foundations audit, Wave 2)
# ---------------------------------------------------------------------------


class TestRequestIdHeader:
    """The idempotency key doubles as the agent -> API correlation id.

    The audit found nothing tied a log line to the request that produced it
    across the agent -> API -> DB hop. The payload already carried a stable
    ``agent_request_id``; sending the same value as ``X-Request-Id`` gives the
    agent's own logs and the cloud event one shared, searchable key.
    """

    def test_send_puts_agent_request_id_in_x_request_id_header(
        self, result_buffer: OfflineBuffer
    ) -> None:
        transport, sender = make_transport([(200, {"ok": True})], buffer=result_buffer)
        transport.enqueue_result({"camera_id": "cam-1", "captured_at": "2026-06-11T00:00:00Z"})
        assert transport.flush() == 1
        _, sent_payload, sent_headers = sender.calls[0]
        assert sent_headers["X-Request-Id"] == sent_payload["agent_request_id"]

    def test_caller_supplied_id_is_used_verbatim(self, result_buffer: OfflineBuffer) -> None:
        """A caller-supplied id must reach the API unchanged, or the two sides
        cannot be joined."""
        transport, sender = make_transport([(200, {"ok": True})], buffer=result_buffer)
        transport.enqueue_result({"camera_id": "cam-1", "agent_request_id": "agent-run-abc_123"})
        assert transport.flush() == 1
        _, sent_payload, sent_headers = sender.calls[0]
        assert sent_headers["X-Request-Id"] == "agent-run-abc_123"
        assert sent_payload["agent_request_id"] == "agent-run-abc_123"

    def test_header_omitted_when_payload_has_no_id(self) -> None:
        """Heartbeats carry no agent_request_id — send no header rather than an
        empty or invented one, which the API would discard anyway."""
        transport, sender = make_transport([(200, {"ok": True})])
        transport.heartbeat({"status": "ok"})
        _, _, sent_headers = sender.calls[0]
        assert "X-Request-Id" not in sent_headers

    def test_invalid_caller_id_is_not_sent_as_a_header(self, result_buffer: OfflineBuffer) -> None:
        """The server silently DISCARDS an id failing its regex, so sending one
        anyway means both sides believe they are correlating on different
        values. A non-latin-1 id would also make http.client raise at send
        time — caught by the retry loop, buffered, and redelivered forever."""
        transport, sender = make_transport([(200, {"ok": True})], buffer=result_buffer)
        transport.enqueue_result({"camera_id": "cam-1", "agent_request_id": "run.2026:06/11"})
        assert transport.flush() == 1
        _, sent_payload, sent_headers = sender.calls[0]
        assert "X-Request-Id" not in sent_headers
        assert sent_payload["agent_request_id"] == "run.2026:06/11"

    def test_non_latin1_id_is_not_sent_as_a_header(self, result_buffer: OfflineBuffer) -> None:
        transport, sender = make_transport([(200, {"ok": True})], buffer=result_buffer)
        transport.enqueue_result({"camera_id": "cam-1", "agent_request_id": "run-caf\u00e9"})
        assert transport.flush() == 1
        _, sent_payload, sent_headers = sender.calls[0]
        assert "X-Request-Id" not in sent_headers
        assert sent_payload["agent_request_id"] == "run-caf\u00e9"

    def test_buffered_redelivery_reuses_the_original_id(self, tmp_path: Path) -> None:
        """The journal fixes the key before the first send, retries and later delivery."""
        buf = OfflineBuffer(tmp_path / "buf.db")
        transport, sender = make_transport(
            [ConnectionError(), ConnectionError(), ConnectionError()],
            buffer=buf,
            max_attempts=3,
        )
        transport.enqueue_result({"camera_id": "cam-1"})
        first_id = buf.pending()[0].payload["agent_request_id"]
        assert transport.flush() == 0
        assert len(sender.calls) == 3
        assert all(payload["agent_request_id"] == first_id for _, payload, _ in sender.calls)
        assert all(headers["X-Request-Id"] == first_id for _, _, headers in sender.calls)

        transport2, sender2 = make_transport([(200, {"ok": True})], buffer=buf)
        assert transport2.flush() == 1
        _, _, flushed_headers = sender2.calls[0]
        assert flushed_headers["X-Request-Id"] == first_id
        buf.close()

    def test_authorization_header_still_present(self, result_buffer: OfflineBuffer) -> None:
        """Guard against the new header block clobbering auth."""
        transport, sender = make_transport([(200, {"ok": True})], buffer=result_buffer)
        transport.enqueue_result({"camera_id": "cam-1"})
        assert transport.flush() == 1
        _, _, sent_headers = sender.calls[0]
        assert sent_headers["Authorization"].startswith("Bearer ")
        assert sent_headers["Content-Type"] == "application/json"


# ---------------------------------------------------------------------------
# Reach clips for cloud identification (2026-09-24) — sent once, never buffered
# ---------------------------------------------------------------------------


def _clip_payload(frames: int = 2) -> dict[str, Any]:
    return {
        "camera_id": "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
        "agent_request_id": "d3b07384-d9a0-4c85-b5c3-2f4c8a1e9b77",
        "frames": [{"t": index / 4, "jpeg_b64": "/9j/AA=="} for index in range(frames)],
    }


class TestRecognizeClip:
    def test_returns_the_envelope_data_and_correlates_the_request(self) -> None:
        reading = {
            "movements": [],
            "model_id": "sha256:" + "a" * 64,
            "policy_id": "sha256:" + "b" * 64,
        }
        transport, sender = make_transport([(200, {"ok": True, "data": reading})])

        assert transport.recognize_clip(_clip_payload()) == reading
        url, payload, headers = sender.calls[0]
        assert url.endswith("/api/agent/recognize")
        assert len(payload["frames"]) == 2
        assert headers["X-Request-Id"] == "d3b07384-d9a0-4c85-b5c3-2f4c8a1e9b77"
        assert headers["X-ProcureMate-Clip-Contract"] == "room-catalog-v2"

    def test_only_clip_requests_negotiate_the_catalog_even_after_a_retry(
        self, result_buffer: OfflineBuffer
    ) -> None:
        transport, sender = make_transport(
            [
                (503, {}),
                (200, {"ok": True, "data": {"movements": []}}),
                (200, {"ok": True}),
                (200, {"ok": True}),
            ],
            buffer=result_buffer,
        )
        transport.recognize_clip(_clip_payload())
        transport.heartbeat({"status": "ok"})
        transport.enqueue_result({"camera_id": "cam-1"})
        assert transport.flush() == 1
        header = "X-ProcureMate-Clip-Contract"
        assert [headers.get(header) for _, _, headers in sender.calls] == [
            "room-catalog-v2",
            "room-catalog-v2",
            None,
            None,
        ]

    def test_older_server_falls_back_only_on_explicit_unsupported_contract(self) -> None:
        transport, sender = make_transport(
            [
                (
                    422,
                    {
                        "ok": False,
                        "error": {
                            "code": "unsupported_recognition_contract",
                            "message": "unsupported",
                        },
                    },
                ),
                (200, {"ok": True, "data": {"movements": []}}),
            ]
        )
        assert transport.recognize_clip(_clip_payload()) == {"movements": []}
        assert [headers["X-ProcureMate-Clip-Contract"] for _, _, headers in sender.calls] == [
            "room-catalog-v2",
            "room-catalog-v1",
        ]

    def test_never_buffers_a_clip_when_the_cloud_is_unreachable(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        transport, sender = make_transport([OSError, OSError], buffer=buf, max_attempts=2)
        with pytest.raises(TransportError):
            transport.recognize_clip(_clip_payload())
        assert len(sender.calls) == 2  # retried, then gave up
        assert buf.count() == 0
        buf.close()

    def test_a_reply_without_a_reading_is_a_transport_error(self) -> None:
        transport, _ = make_transport([(200, {"ok": True})])
        with pytest.raises(TransportError):
            transport.recognize_clip(_clip_payload())

    def test_a_reply_without_a_reading_is_named_a_contract_break(self) -> None:
        # The cloud answered 2xx, so this is neither the network nor a refusal.
        transport, _ = make_transport([(200, {"ok": True, "data": ["not", "a", "reading"]})])
        with pytest.raises(ReplyContractError) as caught:
            transport.recognize_clip(_clip_payload())
        assert caught.value.status is None and caught.value.__cause__ is None

    def test_a_server_error_after_the_retries_keeps_the_last_status_and_code(self) -> None:
        refusal = {"ok": False, "error": {"code": "temporarily_unavailable"}}
        transport, sender = make_transport([(502, {}), (503, refusal)], max_attempts=2)
        with pytest.raises(TransportError) as caught:
            transport.recognize_clip(_clip_payload())
        assert len(sender.calls) == 2
        last = caught.value.__cause__
        assert isinstance(last, TransportError)
        assert (last.status, last.code) == (503, "temporarily_unavailable")
        # The final error is still the plain "gave up" that every caller catches.
        assert type(caught.value) is TransportError and caught.value.status is None

    def test_a_network_failure_after_the_retries_carries_no_status(self) -> None:
        transport, _ = make_transport([OSError, TimeoutError], max_attempts=2)
        with pytest.raises(TransportError) as caught:
            transport.recognize_clip(_clip_payload())
        assert caught.value.status is None and caught.value.code is None
        assert isinstance(caught.value.__cause__, TimeoutError)

    def test_refuses_to_send_fewer_than_two_frames(self) -> None:
        transport, sender = make_transport([(200, {"ok": True, "data": {}})])
        with pytest.raises(ValueError):
            transport.recognize_clip(_clip_payload(frames=1))
        assert sender.calls == []

    def test_a_permanent_refusal_is_not_retried(self) -> None:
        transport, sender = make_transport([(422, {"ok": False, "error": {"code": "bad"}})])
        with pytest.raises(NonRetryableError) as caught:
            transport.recognize_clip(_clip_payload())
        assert caught.value.code == "bad"
        assert len(sender.calls) == 1


class TestDefinitiveServerRefusals:
    @pytest.mark.parametrize(
        "code",
        [
            "recognition_not_configured",
            "helper_update_required",
            "rate_limit_unavailable",
        ],
    )
    def test_definitive_503_is_answered_once_without_backoff(self, code: str) -> None:
        sender = ScriptedSender([_refusal(503, code)] * 3)
        sleeps: list[float] = []
        transport = CloudTransport(
            "https://example.com",
            "token",
            sender=sender,
            max_attempts=3,
            sleep=sleeps.append,
        )
        with pytest.raises(TransportError) as caught:
            transport.recognize_clip({"frames": [{}, {}]})
        assert type(caught.value) is TransportError
        assert caught.value.status == 503 and caught.value.code == code
        assert len(sender.calls) == 1
        assert sleeps == []

    def test_other_503_still_retries(self) -> None:
        sender = ScriptedSender([_refusal(503, "catalog_config_unavailable")] * 3)
        sleeps: list[float] = []
        transport = CloudTransport(
            "https://example.com",
            "token",
            sender=sender,
            max_attempts=3,
            sleep=sleeps.append,
        )
        with pytest.raises(TransportError):
            transport.recognize_clip({"frames": [{}, {}]})
        assert len(sender.calls) == 3
        assert len(sleeps) == 2

    @pytest.mark.parametrize("parked", [False, True])
    def test_unconfigured_recognition_keeps_results_without_strikes_or_probe(
        self,
        result_buffer: OfflineBuffer,
        parked: bool,
    ) -> None:
        clock = FakeClock()
        first = result_buffer.enqueue("/api/agent/results", {"name": "first"})
        if parked:
            result_buffer.park(first, status=500, code="internal", now=clock.now, retry_after_s=0)
        result_buffer.enqueue("/api/agent/results", {"name": "next"})
        transport, sender = make_transport(
            [_refusal(503, "recognition_not_configured")] * 15,
            buffer=result_buffer,
            max_attempts=3,
            clock=clock,
        )
        for _ in range(5):
            assert transport.flush() == 0
            clock.now += 600
        assert [payload["name"] for _, payload, _ in sender.calls] == ["first"] * 5
        assert result_buffer.count() == (1 if parked else 2)
        assert transport.parked_results() == ({"internal": 1} if parked else {})
        if not parked:
            assert result_buffer.record_server_failure(first, clock.now) == (1, clock.now)


@pytest.mark.parametrize(
    "reply,expected",
    [
        ((200, {"ok": True}), True),
        ((401, {"error": "private reply"}), True),
        ((403, {}), True),
        ((403, {"error": {"code": "unauthorized"}}), True),
        ((403, {"error": {"code": "agent_revoked"}}), True),
        ((403, {"error": {"code": "plan_required"}}), False),
        ((404, {}), False),
        ((503, {}), False),
        (OSError("private network detail"), False),
    ],
)
def test_retire_identity_has_one_isolated_send(reply, expected, monkeypatch, caplog):
    from procuremate_agent.cloud.transport import retire_identity

    sender = ScriptedSender([reply])
    created = []
    original = CloudTransport.__init__

    def observe(self, *args, **kwargs):
        created.append(kwargs)
        original(self, *args, **kwargs)

    monkeypatch.setattr(CloudTransport, "__init__", observe)
    assert (
        retire_identity(
            "https://cloud.test", "old-private-token", agent_version="test", sender=sender
        )
        is expected
    )
    assert sender.calls == [
        (
            "https://cloud.test/api/agent/unlink",
            {},
            {
                "Authorization": "Bearer old-private-token",
                "Content-Type": "application/json",
                "X-ProcureMate-Agent-Version": "test",
            },
        )
    ]
    assert created[0]["on_authentication_required"] is None
    assert created[0]["buffer"] is None and created[0]["max_attempts"] == 1
    assert "old-private-token" not in caplog.text
    assert "private reply" not in caplog.text
    assert "private network detail" not in caplog.text


def test_retire_identity_contains_cancellation():
    from procuremate_agent.cloud.transport import retire_identity

    stop = threading.Event()
    stop.set()
    sender = ScriptedSender([])
    assert (
        retire_identity(
            "https://cloud.test", "old-token", agent_version="test", sender=sender, stop_event=stop
        )
        is False
    )
    assert sender.calls == []

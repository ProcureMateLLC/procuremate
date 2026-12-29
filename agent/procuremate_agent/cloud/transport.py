"""Outbound cloud transport with offline buffering (AT5).

``CloudTransport`` posts agent results, heartbeats, and discovery reports to the
ProcureMate cloud endpoints. ``enqueue_result`` journals results durably in an
``OfflineBuffer``; ``flush()`` sends them and retains unaccepted rows for retry.

Design decisions
----------------
* **Injected sender** — ``Sender(url, payload, headers) -> (status, body)`` allows
  unit tests to never touch the network.  The default is a tiny urllib helper.
* **Injected sleep** — exponential backoff uses the injected ``sleep`` callable so
  tests run instantly with ``backoff_base=0.0`` and ``sleep=lambda _: None``.
* **No token in logs** — the redacting logger from ``util.logging`` is used; the
  token never appears in any log line (the filter strips ``Authorization:`` headers
  and ``token=…`` patterns automatically).
* **Result refusals** — plan lapses hold the FIFO; recoverable row refusals
  park for retry. Stale or invalid rows are discarded with separate counters.
  Request timeout, Too Early, and rate limiting remain transient.
* **heartbeat / report_discovered** — best-effort; ``TransportError`` is swallowed
  (logged as a warning) and nothing is buffered.
"""

from __future__ import annotations

import functools
import json
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections.abc import Callable
from typing import Any, Protocol

from procuremate_agent.cancellation import (
    OperationCancelled,
    raise_if_cancelled,
    run_cancellable,
    wait_or_cancel,
)
from procuremate_agent.cloud.buffer import PARKED_RETRY_S, OfflineBuffer, ParkedItem
from procuremate_agent.cloud.refusals import (
    ROW_DETERMINISTIC_5XX_CODES,
    answered_status,
    classify_result_refusal,
    is_outage_answer,
    park_code,
)
from procuremate_agent.inference.diagnostics import SILENT_LOSS_CAUSES, LossCounters
from procuremate_agent.util.logging import get_logger

_log = get_logger(__name__)

# Mirrors the server-side contract in apps/web/lib/observability/request-id.ts.
_VALID_REQUEST_ID = re.compile(r"[A-Za-z0-9_-]{1,200}")
# Upload of a reach clip plus the cloud model's reading of it. PR #795 measured
# whole-clip reads at 10-40 s; the route itself gives up well before this.
_CLIP_TIMEOUT_S = 180.0
# A row-specific 5xx needs repeated failures and a successful next-row probe.
_PARK_AFTER_SERVER_FAILURES = 5
_PARK_AFTER_SERVER_FAILURE_S = 30 * 60.0
_PARKED_FIRST_RETRY_S = 10 * 60.0
_PARKED_MAX_AGE_S = 72 * 60 * 60.0
_PARKED_MAX_ROWS = 2_000
_PARKED_RETRY_BATCH = 50
# These answers need a configuration check or a timed upload pause, not
# another identical request in the same send.
_DEFINITIVE_SERVER_REFUSALS = frozenset(
    {"recognition_not_configured", "helper_update_required", "rate_limit_unavailable"}
)
# Request timeout, Too Early and rate limiting: the cloud is fine, retry later.
_TRANSIENT_CLIENT_STATUSES = frozenset({408, 425, 429})

# ---------------------------------------------------------------------------
# Types
# ---------------------------------------------------------------------------

#: ``(url, payload, headers) -> (status, body[, response_headers])``
SenderResponse = tuple[int, dict[str, Any]] | tuple[int, dict[str, Any], dict[str, str]]
Sender = Callable[[str, dict[str, Any], dict[str, str]], SenderResponse]
#: A read. Separate from ``Sender`` because that one exists to re-POST a body
#: across redirects by hand; urllib follows a redirect on GET by itself, so a
#: read needs none of that machinery.
Reader = Callable[[str, dict[str, str]], tuple[int, dict[str, Any]]]


class TimedSender(Protocol):
    def __call__(
        self,
        url: str,
        payload: dict[str, Any],
        headers: dict[str, str],
        *,
        timeout_s: float,
    ) -> SenderResponse: ...


class TransportError(Exception):
    """Raised when a cloud request fails after all retry attempts.

    ``status`` and ``code`` are the cloud's HTTP status and error code when this
    failure is one of its answers (the last retried answer is the ``__cause__`` of
    the final error); both are ``None`` when the cloud did not answer.
    """

    def __init__(self, message: str, *, status: int | None = None, code: str | None = None) -> None:
        super().__init__(message)
        self.status = status
        self.code = code


class NonRetryableError(TransportError):
    """Raised immediately on permanent client errors."""

    status: int

    def __init__(self, message: str, *, status: int, code: str | None = None) -> None:
        super().__init__(message, status=status, code=code)


class ReplyContractError(TransportError):
    """The cloud answered 2xx without the reply its contract promises."""


class AuthenticationRequiredError(NonRetryableError):
    """The persisted agent identity is no longer accepted by the cloud."""


def _is_identity_rejection(status: int, body: dict[str, Any]) -> bool:
    if status == 401:
        return True
    if status != 403:
        return False
    error = body.get("error")
    code = error.get("code") if isinstance(error, dict) else None
    # Keep the existing uncoded 403 auth contract, but a named policy denial
    # (for example plan_required) must not discard a valid workspace link.
    return not isinstance(code, str) or code in {"unauthorized", "agent_revoked"}


# ---------------------------------------------------------------------------
# Default sender (urllib — never called by unit tests)
# ---------------------------------------------------------------------------


#: How many redirect hops ``_urllib_sender`` will follow before giving up.
_MAX_REDIRECTS = 5


def _urllib_reader(url: str, headers: dict[str, str]) -> tuple[int, dict[str, Any]]:
    """Minimal urllib GET used by the production transport.

    No manual redirect handling: urllib follows redirects on GET already, and a
    read carries no body to replay. A non-2xx surfaces as its status rather than
    an exception so the caller can distinguish "rejected identity" from "cloud
    unreachable" the same way the POST path does.
    """
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            try:
                body: dict[str, Any] = json.loads(resp.read())
            except json.JSONDecodeError:
                body = {}
            return resp.status, body
    except urllib.error.HTTPError as exc:
        try:
            error_body: dict[str, Any] = json.loads(exc.read())
        except (json.JSONDecodeError, ValueError, OSError):
            error_body = {}
        return exc.code, error_body


def _urllib_sender(
    url: str, payload: dict[str, Any], headers: dict[str, str], *, timeout_s: float = 10.0
) -> SenderResponse:
    """Minimal urllib POST used by the production transport.

    Follows redirects manually because urllib's default handler will **not**
    auto-follow a 307/308 on a POST (it raises ``HTTPError`` instead).  That is
    exactly what bit pairing: the apex ``procuremateai.com`` 307-redirects to
    ``www.procuremateai.com``, urllib refused to follow it for a POST, and the
    transport treated the 307 as a retryable error and died after 3 attempts.
    Here we re-POST (same method, body, and headers) to the ``Location`` for any
    redirect, capped at ``_MAX_REDIRECTS`` to avoid loops.
    """
    data = json.dumps(payload).encode()
    hops = 0
    while True:
        req = urllib.request.Request(url, data=data, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=timeout_s) as resp:
                try:
                    body: dict[str, Any] = json.loads(resp.read())
                except json.JSONDecodeError:
                    body = {}
                return (
                    resp.status,
                    body,
                    {key.lower(): value for key, value in resp.headers.items()},
                )
        except urllib.error.HTTPError as exc:
            location = (
                exc.headers.get("Location") if exc.code in (301, 302, 303, 307, 308) else None
            )
            if location and hops < _MAX_REDIRECTS:
                hops += 1
                new_url = urllib.parse.urljoin(url, location)
                # Drop the bearer token (and any cookies) when the redirect crosses
                # origin (scheme/host/port). This matches urllib's and requests'
                # behavior and prevents leaking the Authorization header to a
                # different host if the server is ever compromised/MITM'd. The real
                # apex->www hop is unauthenticated pairing (token=""), and authed
                # calls target the canonical host directly, so this costs nothing.
                cur = urllib.parse.urlsplit(url)
                nxt = urllib.parse.urlsplit(new_url)
                if (cur.scheme, cur.hostname, cur.port) != (nxt.scheme, nxt.hostname, nxt.port):
                    # Dropping Authorization is not enough: results and clip
                    # frames live in the request body. Never repost any agent
                    # payload to a different origin.
                    return exc.code, {}, {}
                url = new_url
                continue
            body = {}
            try:
                body = json.loads(exc.read())
            except Exception:  # noqa: BLE001
                pass
            return (
                exc.code,
                body,
                {key.lower(): value for key, value in exc.headers.items()},
            )


# ---------------------------------------------------------------------------
# Transport
# ---------------------------------------------------------------------------


def retire_identity(
    base_url: str,
    token: str,
    *,
    agent_version: str | None,
    sender: Sender | None = None,
    stop_event: threading.Event | None = None,
) -> bool:
    """Retire only the captured old identity, with no process-wide auth callback."""
    try:
        transport = CloudTransport(
            base_url,
            token,
            agent_version=agent_version,
            sender=sender,
            buffer=None,
            max_attempts=1,
            on_authentication_required=None,
            stop_event=stop_event,
        )
        transport._send("/api/agent/unlink", {})
        return True
    except AuthenticationRequiredError:
        return True  # An earlier request or an admin already retired it.
    except Exception:  # noqa: BLE001 — retirement never interrupts a completed local switch
        return False


def _asks_recognition_recheck(reply: object) -> bool:
    """A heartbeat reply's ``recheck_recognition: true``; anything else is no."""
    if not isinstance(reply, dict) or reply.get("ok") is not True:
        return False
    data = reply.get("data")
    return isinstance(data, dict) and data.get("recheck_recognition") is True


class CloudTransport:
    """HTTP client that posts to the ProcureMate cloud, with offline buffering.

    Parameters
    ----------
    base_url:
        Root URL, e.g. ``https://procuremateai.com``.  Path segments are
        appended per-call.
    token:
        Bearer token for ``Authorization`` header.  **Never logged.**
    agent_version:
        Running Helper version sent on every authenticated request. This lets
        the cloud distinguish an in-place 0.2 replacement from the older
        version recorded by its last pre-upgrade heartbeat.
    sender:
        Injected HTTP callable — defaults to ``_urllib_sender``.  Signature:
        ``(url, payload, headers) -> (status, body[, response_headers])``.
    final_sender:
        Single shutdown request, accepting the same arguments plus keyword
        ``timeout_s``. Defaults to the same guarded urllib sender.
    buffer:
        Optional ``OfflineBuffer``.  Required for buffering / flush; if ``None``
        and a send fails, ``TransportError`` propagates to the caller.
    max_attempts:
        Total attempts per ``_send`` call (1 = no retries).
    backoff_base:
        Base seconds for exponential backoff: ``backoff_base * 2 ** attempt``.
        Set to ``0.0`` in tests.
    sleep:
        Injected sleep callable — defaults to ``time.sleep``.
    on_authentication_required:
        Optional operator-state callback invoked when the cloud rejects the
        persisted agent identity, excluding named operation-policy denials.
    silent_losses:
        Process-wide heartbeat counters. A transport is built per cycle, so a
        count kept on the instance would be lost with it.
    clock:
        Wall-clock seconds for the parked-result schedule, which must survive a
        restart. Injected so tests can move time.
    """

    def __init__(
        self,
        base_url: str,
        token: str,
        *,
        agent_version: str | None = None,
        sender: Sender | None = None,
        final_sender: TimedSender | None = None,
        reader: Reader | None = None,
        buffer: OfflineBuffer | None = None,
        max_attempts: int = 3,
        backoff_base: float = 1.0,
        sleep: Callable[[float], None] = time.sleep,
        stop_event: threading.Event | None = None,
        on_authentication_required: Callable[[AuthenticationRequiredError], None] | None = None,
        silent_losses: LossCounters | None = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._base_url = base_url.rstrip("/")
        self._clock = clock
        self._silent_losses = (
            silent_losses if silent_losses is not None else LossCounters(SILENT_LOSS_CAUSES)
        )
        self._token = token
        self._agent_version = agent_version
        self._sender: Sender = sender if sender is not None else _urllib_sender
        self._final_sender: TimedSender = (
            final_sender if final_sender is not None else _urllib_sender
        )
        # A reach clip is a few megabytes and the cloud waits on a model to read
        # it, so it gets its own patient sender. An injected sender is used for
        # both, so tests observe every request through one seam.
        self._clip_sender: Sender = (
            sender
            if sender is not None
            else functools.partial(_urllib_sender, timeout_s=_CLIP_TIMEOUT_S)
        )
        self._reader: Reader = reader if reader is not None else _urllib_reader
        self._buffer = buffer
        self._max_attempts = max_attempts
        self._backoff_base = backoff_base
        self._recheck_recognition = False
        self._sleep = sleep
        self._stop_event = stop_event
        self._on_authentication_required = on_authentication_required
        self._result_queue_lock = threading.Lock()
        # One drain at a time. Separate from the journal lock, which a drain
        # takes only between sends so camera threads can journal meanwhile.
        self._flush_lock = threading.Lock()

    def _request_headers(self, *, accept_json: bool = False) -> dict[str, str]:
        headers = {"Authorization": f"Bearer {self._token}"}
        headers["Accept" if accept_json else "Content-Type"] = "application/json"
        if self._agent_version:
            headers["X-ProcureMate-Agent-Version"] = self._agent_version
        return headers

    # ------------------------------------------------------------------
    # Internal
    # ------------------------------------------------------------------

    def _send(
        self,
        path: str,
        payload: dict[str, Any],
        *,
        sender: Sender | None = None,
        extra_headers: dict[str, str] | None = None,
        max_attempts: int | None = None,
    ) -> dict[str, Any]:
        """POST ``payload`` to ``base_url + path``.

        Retries up to the configured ``max_attempts`` on network errors, 408/425/429, or 5xx
        responses. Raises ``TransportError`` immediately on permanent 4xx.
        Raises ``TransportError`` after exhausting all attempts on other errors.
        Parked probes override this to one request, preserving their hourly cap.

        The Bearer token is placed in the ``Authorization`` header and is
        **never logged**.
        """
        url = f"{self._base_url}{path}"
        headers = self._request_headers()
        if extra_headers is not None:
            headers.update(extra_headers)
        # Correlation across the agent -> API hop. The payload already carries a
        # stable ``agent_request_id`` for idempotency; sending the same value as
        # ``X-Request-Id`` means an agent-side log line and the cloud event it
        # produced share one searchable key. The API validates and echoes it
        # (apps/web/lib/observability/request-id.ts); a redelivered buffered item
        # reuses its original id, so a retry correlates to the first attempt.
        # Mirror the server's contract exactly (SAFE_ID / MAX_INBOUND_LENGTH in
        # apps/web/lib/observability/request-id.ts). Two reasons this is a
        # validation and not a passthrough:
        #   1. The server silently DISCARDS an id that fails its regex, so an
        #      unvalidated one means the agent logs one id and the cloud logs
        #      another while both believe they are correlating.
        #   2. A non-latin-1 value makes http.client raise at send time. That
        #      would be caught by the blanket retry below, buffered, redelivered
        #      and fail identically forever — telemetry permanently poisoning a
        #      real inference result.
        request_id = payload.get("agent_request_id")
        if isinstance(request_id, str) and _VALID_REQUEST_ID.fullmatch(request_id):
            headers["X-Request-Id"] = request_id
        elif request_id:
            _log.debug("agent_request_id is not a valid correlation id; header omitted")
        last_exc: Exception | None = None
        send = sender if sender is not None else self._sender
        attempt_limit = self._max_attempts if max_attempts is None else max_attempts

        for attempt in range(attempt_limit):
            raise_if_cancelled(self._stop_event)
            response_headers: dict[str, str] = {}
            try:
                response = run_cancellable(
                    lambda: send(url, payload, headers),
                    stop_event=self._stop_event,
                )
                if len(response) == 3:
                    status, body, response_headers = response
                    response_headers = {
                        key.lower(): value for key, value in response_headers.items()
                    }
                else:
                    status, body = response
            except OperationCancelled:
                raise
            except Exception as exc:  # noqa: BLE001
                last_exc = exc
                _log.warning(
                    "send attempt %d/%d failed for %s; retrying",
                    attempt + 1,
                    attempt_limit,
                    path,
                )
                if attempt < attempt_limit - 1:
                    wait_or_cancel(
                        min(60.0, self._backoff_base * (2**attempt)),
                        stop_event=self._stop_event,
                        sleep=self._sleep,
                    )
                continue

            if 200 <= status < 300:
                _log.info("sent %s → %d", path, status)
                return body

            if _is_identity_rejection(status, body):
                error = body.get("error")
                code = error.get("code") if isinstance(error, dict) else None
                auth_error = AuthenticationRequiredError(
                    f"authentication required ({status}) from {path}",
                    status=status,
                    code=code if isinstance(code, str) else None,
                )
                if self._on_authentication_required is not None:
                    try:
                        self._on_authentication_required(auth_error)
                    except Exception:  # noqa: BLE001 — status reporting must not mask auth loss
                        _log.warning("authentication-required callback failed")
                raise auth_error

            if 400 <= status < 500 and status not in _TRANSIENT_CLIENT_STATUSES:
                # No immediate retry; result delivery classifies whether to hold, park or discard.
                error = body.get("error")
                code = error.get("code") if isinstance(error, dict) else None
                raise NonRetryableError(
                    f"non-retryable {status} from {path}",
                    status=status,
                    code=code if isinstance(code, str) else None,
                )

            # 5xx or other — retryable
            error = body.get("error")
            code = error.get("code") if isinstance(error, dict) else None
            last_exc = TransportError(
                f"server error {status} from {path}",
                status=status,
                code=code if isinstance(code, str) else None,
            )
            if status == 503 and last_exc.code in _DEFINITIVE_SERVER_REFUSALS:
                raise last_exc
            _log.warning(
                "send attempt %d/%d got %d for %s; retrying",
                attempt + 1,
                attempt_limit,
                status,
                path,
            )
            if attempt < attempt_limit - 1:
                retry_after = response_headers.get("retry-after")
                try:
                    server_delay = float(retry_after) if retry_after is not None else 0.0
                except ValueError:
                    server_delay = 0.0
                if server_delay < 0.0:
                    server_delay = 0.0
                server_delay = min(server_delay, 60.0)
                wait_or_cancel(
                    min(60.0, max(self._backoff_base * (2**attempt), server_delay)),
                    stop_event=self._stop_event,
                    sleep=self._sleep,
                )

        raise TransportError(f"all {attempt_limit} attempts failed for {path}") from last_exc

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    def enqueue_result(self, payload: dict[str, Any]) -> str:
        """Journal a text result durably without waiting on the network.

        Camera capture threads use this seam. A reach should take milliseconds
        to commit to SQLite, not block frame decoding through HTTP retries. The
        normal agent cycle calls :meth:`flush`, preserving FIFO and retrying the
        same stable ``agent_request_id`` until the cloud accepts it.
        """
        if self._buffer is None:
            raise TransportError("durable result buffering is not configured")
        queued = {**payload}
        request_id = queued.get("agent_request_id")
        if not isinstance(request_id, str) or not request_id:
            request_id = str(uuid.uuid4())
            queued["agent_request_id"] = request_id
        with self._result_queue_lock:
            self._buffer.enqueue("/api/agent/results", queued)
        return request_id

    def recognize_clip(self, payload: dict[str, Any]) -> dict[str, Any]:
        """POST one reach clip for cloud identification and return the reading.

        Never buffered: a clip is a few megabytes of the last few seconds and is
        only worth reading now. A failure after the retries in :meth:`_send`
        raises ``TransportError`` and the caller reports the reach as an
        unidentified grab, so the person still learns something happened.
        The wire is the ``data`` half of the API envelope.
        Catalog-aware readings are negotiated by header; an older server can
        return its original reading without changing the request body.
        """
        if not isinstance(payload.get("frames"), list) or len(payload["frames"]) < 2:
            raise ValueError("a clip carries at least two frames")
        try:
            body = self._send(
                "/api/agent/recognize",
                payload,
                sender=self._clip_sender,
                extra_headers={"X-ProcureMate-Clip-Contract": "room-catalog-v2"},
            )
        except NonRetryableError as error:
            # Rolling deployment: this exact refusal happens before model work.
            # Do not pay for another read after any other refusal or malformed reply.
            if error.status != 422 or error.code != "unsupported_recognition_contract":
                raise
            body = self._send(
                "/api/agent/recognize",
                payload,
                sender=self._clip_sender,
                extra_headers={"X-ProcureMate-Clip-Contract": "room-catalog-v1"},
            )
        data = body.get("data")
        if not isinstance(data, dict):
            raise ReplyContractError("the cloud recognizer answered without a reading")
        return data

    def flush(self) -> int:
        """Retry due parked facts, then drain the FIFO without holding its lock over HTTP.

        A workspace plan refusal holds all delivery in order. Recoverable row
        refusals park; stale configuration and invalid requests are discarded
        with separate counters. A repeated row-specific 5xx is parked only after
        probing the next row proves the cloud is otherwise accepting work.
        Network, authentication and known server-wide failures preserve the FIFO.

        Retention expiry is durable and counted even during a hold. Every send
        keeps the journaled request ID, so a crash or lost response retries the
        same fact. A concurrently evicted row can be counted as dropped even if
        its send succeeds: an over-count, never a hidden loss.
        """
        buffer = self._buffer
        if buffer is None:
            return 0
        with self._flush_lock:
            now = self._clock()
            with self._result_queue_lock:
                expired = buffer.expire_parked(
                    now, max_age_s=_PARKED_MAX_AGE_S, max_rows=_PARKED_MAX_ROWS
                )
                hold_until = buffer.fifo_hold_until()
            if expired:
                self._silent_losses.add("results_parked_expired", expired)
                _log.warning("dropped %d parked result(s): retention window or cap", expired)
            # No hold is set further ahead than the hourly retry (plus the ceil
            # of its integer storage). A deadline beyond that means the wall
            # clock stepped back, so the hold counts as over: a refusal holds
            # again from the corrected clock instead of waiting out the step.
            if hold_until is not None and now < hold_until <= now + PARKED_RETRY_S + 1:
                return 0
            flushed, can_continue = self._retry_parked(buffer)
            if not can_continue:
                return flushed
            probed = False
            while True:
                with self._result_queue_lock:
                    batch = buffer.pending(limit=1)
                if not batch:
                    return flushed
                item = batch[0]
                try:
                    self._send(item.path, item.payload)
                except AuthenticationRequiredError:
                    return flushed
                except NonRetryableError as error:
                    if not self._handle_result_refusal(buffer, item.id, error):
                        return flushed
                except TransportError as error:
                    answer = answered_status(error)
                    if answer is None or is_outage_answer(*answer):
                        return flushed
                    now = self._clock()
                    with self._result_queue_lock:
                        failures, first_failed_at = buffer.record_server_failure(item.id, now)
                    if (
                        failures < _PARK_AFTER_SERVER_FAILURES
                        or now - first_failed_at < _PARK_AFTER_SERVER_FAILURE_S
                        or probed
                    ):
                        return flushed
                    with self._result_queue_lock:
                        next_rows = buffer.pending(limit=2)
                    if len(next_rows) < 2 or next_rows[0].id != item.id:
                        return flushed
                    probe_item = next_rows[1]
                    probed = True
                    try:
                        self._send(probe_item.path, probe_item.payload)
                    except AuthenticationRequiredError:
                        return flushed
                    except NonRetryableError as probe_error:
                        if not self._handle_result_refusal(buffer, probe_item.id, probe_error):
                            return flushed
                    except TransportError as probe_error:
                        probe_answer = answered_status(probe_error)
                        if (
                            probe_answer is None
                            or is_outage_answer(*probe_answer)
                            or probe_answer[1] != answer[1]
                            or probe_answer[1] not in ROW_DETERMINISTIC_5XX_CODES
                        ):
                            return flushed
                        with self._result_queue_lock:
                            buffer.record_server_failure(probe_item.id, self._clock())
                    else:
                        with self._result_queue_lock:
                            buffer.remove(probe_item.id)
                            buffer.clear_fifo_hold()
                        flushed += 1
                    if self._park(buffer, item.id, *answer, retry_after_s=PARKED_RETRY_S):
                        self._silent_losses.add("results_parked_5xx")
                    # Read a fresh head: the probe may already have delivered or
                    # been removed, and enqueue can evict rows during any send.
                else:
                    with self._result_queue_lock:
                        buffer.remove(item.id)
                        buffer.clear_fifo_hold()
                    flushed += 1

    def _hold_results(self, buffer: OfflineBuffer) -> None:
        with self._result_queue_lock:
            count = buffer.hold_fifo(
                now=self._clock(), first_s=_PARKED_FIRST_RETRY_S, then_s=PARKED_RETRY_S
            )
        if count == 1:
            _log.warning("result delivery held (code=plan_required); queued facts keep their order")

    def _handle_result_refusal(
        self, buffer: OfflineBuffer, item_id: int, error: NonRetryableError, *, parked: bool = False
    ) -> bool:
        """Apply a permanent refusal; return whether delivery may continue."""
        action = classify_result_refusal(error.status, error.code)
        if action == "hold":
            self._hold_results(buffer)
            return False
        if action == "park":
            self._park(buffer, item_id, error.status, error.code)
        else:
            with self._result_queue_lock:
                if parked:
                    buffer.remove_parked(item_id)
                else:
                    buffer.remove(item_id)
            self._silent_losses.add(
                "results_stale_config" if action == "discard_stale" else "results_rejected_4xx"
            )
        return True

    def _park(
        self,
        buffer: OfflineBuffer,
        item_id: int,
        status: int,
        code: str | None,
        *,
        retry_after_s: float = _PARKED_FIRST_RETRY_S,
    ) -> bool:
        """Set a queued row aside with a sanitized answer, retaining its request ID."""
        parked_code = park_code(status, code)
        with self._result_queue_lock:
            parked = buffer.park(
                item_id,
                status=status,
                code=parked_code,
                now=self._clock(),
                retry_after_s=retry_after_s,
            )
        if parked:
            _log.warning(
                "flush parked a refused result (status=%d, code=%s); it will be offered again",
                status,
                parked_code,
            )
        return parked

    def _retry_parked(self, buffer: OfflineBuffer) -> tuple[int, bool]:
        """Return delivered count and whether the FIFO may drain after these retries."""
        now = self._clock()
        delivered = 0
        attempted: dict[tuple[int, str, str | None], int] = {}
        recovered: set[tuple[int, str, str | None]] = set()
        probe: ParkedItem | None = None
        for attempt in range(_PARKED_RETRY_BATCH):
            with self._result_queue_lock:
                if probe is not None:
                    item, probe = probe, None
                else:
                    due = buffer.due_parked(now, limit=1)
                    if not due:
                        break
                    item = due[0]
            camera_id = item.payload.get("camera_id")
            original = (item.status, item.code, camera_id if isinstance(camera_id, str) else None)
            attempted[original] = attempted.get(original, 0) + 1
            try:
                self._send_parked(item, retry_transient=original in recovered)
            except AuthenticationRequiredError:
                return delivered, False
            except NonRetryableError as error:
                action = classify_result_refusal(error.status, error.code)
                if action != "park":
                    if not self._handle_result_refusal(buffer, item.id, error, parked=True):
                        return delivered, False
                    if original not in recovered and attempted[original] >= 2:
                        with self._result_queue_lock:
                            buffer.reschedule_parked_matching(
                                status=original[0],
                                code=original[1],
                                camera_id=original[2],
                                now=now,
                                retry_after_s=PARKED_RETRY_S,
                            )
                    continue
                answer = (error.status, error.code)
            except TransportError as error:
                failed_answer = answered_status(error)
                if failed_answer is None or is_outage_answer(*failed_answer):
                    return delivered, False
                answer = failed_answer
            else:
                with self._result_queue_lock:
                    buffer.remove_parked(item.id)
                    buffer.clear_fifo_hold()
                delivered += 1
                recovered.add(original)
                continue
            # Oldest first protects recovery order. Only its refusal permits a
            # second, rotating probe; acceptance lets the rest drain by ID.
            with self._result_queue_lock:
                buffer.reschedule_parked(
                    item.id,
                    status=answer[0],
                    code=park_code(*answer),
                    now=now,
                    retry_after_s=PARKED_RETRY_S,
                )
                if original in recovered:
                    continue
                if attempted[original] < 2 and attempt + 1 < _PARKED_RETRY_BATCH:
                    probe = buffer.due_parked_probe(
                        now=now, status=original[0], code=original[1], camera_id=original[2]
                    )
                if probe is None:
                    buffer.reschedule_parked_matching(
                        status=original[0],
                        code=original[1],
                        camera_id=original[2],
                        now=now,
                        retry_after_s=PARKED_RETRY_S,
                    )
        return delivered, True

    def _send_parked(self, item: ParkedItem, *, retry_transient: bool) -> None:
        """Send one parked row once; a recovering cohort's row gets one more try.

        Once a cohort has delivered a row, the cloud is accepting it again, so a
        single 5xx is more likely a blip than the row's own fault. Rescheduling
        on that blip would put the row an hour behind the rest of its cohort.
        Outage answers and row-deterministic 5xx codes are not retried.
        """
        try:
            self._send(item.path, item.payload, max_attempts=1)
        except NonRetryableError:
            raise
        except TransportError as error:
            answer = answered_status(error)
            if (
                not retry_transient
                or answer is None
                or is_outage_answer(*answer)
                or answer[1] in ROW_DETERMINISTIC_5XX_CODES
            ):
                raise
            wait_or_cancel(self._backoff_base, stop_event=self._stop_event, sleep=self._sleep)
            self._send(item.path, item.payload, max_attempts=1)

    def parked_results(self) -> dict[str, int]:
        """Parked results by the cloud's code, for the heartbeat."""
        if self._buffer is None:
            return {}
        return self._buffer.parked_counts()

    def dropped_results(self) -> tuple[int, int]:
        """Return durable ``(total, unreported)`` local result-loss counts."""
        if self._buffer is None:
            return 0, 0
        return self._buffer.drop_counts()

    def acknowledge_dropped_results(self, count: int) -> None:
        """Mark exactly *count* reported drops acknowledged by the cloud."""
        if self._buffer is not None:
            self._buffer.acknowledge_drops(count)

    def heartbeat(self, payload: dict[str, Any]) -> bool:
        """POST a heartbeat best-effort and report whether the cloud accepted it.

        The reply may ask this Helper to check cloud recognition again now (the
        workspace was switched on for clip reading since its last check);
        :meth:`asks_recognition_recheck` answers for the latest heartbeat.
        """
        self._recheck_recognition = False
        try:
            reply = self._send("/api/agent/heartbeat", payload)
            self._recheck_recognition = _asks_recognition_recheck(reply)
            return True
        except TransportError as error:
            # Name the failure class so a day of these can be read back later:
            # "all N attempts failed" + a URLError cause is this computer's network,
            # "server error 5xx" is the cloud, a 4xx status is the cloud saying no.
            # Only our own messages and exception type names — never a response
            # body or the cause's message, which can echo request data.
            cause = error.__cause__
            _log.warning(
                "heartbeat failed (swallowed): %s%s%s",
                error,
                f" [status={error.status}]" if isinstance(error, NonRetryableError) else "",
                f" caused by {type(cause).__name__}" if cause is not None else "",
            )
            return False

    def asks_recognition_recheck(self) -> bool:
        """Whether the latest accepted heartbeat's reply asked for a recognition check."""
        return self._recheck_recognition

    def send_final_heartbeat(self, payload: dict[str, Any], *, timeout_s: float = 2.5) -> bool:
        """Try once after cancellation, without retrying or changing local identity."""
        try:
            response = self._final_sender(
                f"{self._base_url}/api/agent/heartbeat",
                payload,
                self._request_headers(),
                timeout_s=timeout_s,
            )
            status = response[0]
            accepted = 200 <= status < 300
        except Exception:  # noqa: BLE001 — shutdown telemetry must never prevent exit
            _log.warning("final heartbeat status_class=no_response")
            return False
        _log.info("final heartbeat status_class=%dxx", status // 100)
        return accepted

    def phone_setup_session(self, session_id: str | None = None) -> dict[str, Any] | None:
        """Separate optional setup channel; a policy denial never discards Helper identity."""
        query = "?" + urllib.parse.urlencode({"session_id": session_id}) if session_id else ""
        try:
            status, body = run_cancellable(
                lambda: self._reader(
                    f"{self._base_url}/api/agent/cameras/setup-session{query}",
                    self._request_headers(accept_json=True),
                ),
                stop_event=self._stop_event,
            )
            data = body.get("data")
            return (
                data
                if 200 <= status < 300 and body.get("ok") is True and isinstance(data, dict)
                else None
            )
        except OperationCancelled:
            raise
        except Exception:  # noqa: BLE001 — no setup response/credential content in logs
            return None

    def phone_setup_update(self, command: dict[str, Any]) -> dict[str, Any] | None:
        """Short-lived coordination is never an offline-buffered stock command."""
        try:
            body = self._send("/api/agent/cameras/setup-session", command)
            data = body.get("data")
            return data if body.get("ok") is True and isinstance(data, dict) else None
        except TransportError:
            return None

    def fetch_reassociations(self) -> list[dict[str, Any]] | None:
        """Verified server receipts only; a browser callback is never proof of commit."""
        try:
            status, body = run_cancellable(
                lambda: self._reader(
                    f"{self._base_url}/api/agent/cameras/reassociations",
                    self._request_headers(accept_json=True),
                ),
                stop_event=self._stop_event,
            )
            if not 200 <= status < 300:
                return None
            data = body.get("data")
            receipts = data.get("receipts") if isinstance(data, dict) else None
            return (
                receipts
                if isinstance(receipts, list) and all(isinstance(entry, dict) for entry in receipts)
                else None
            )
        except OperationCancelled:
            raise
        except Exception:  # noqa: BLE001 — retry next cycle, without changing local state
            _log.warning("camera reconnect receipt read failed")
            return None

    def fetch_camera_config(self) -> list[dict[str, Any]] | None:
        """What the cloud says this helper should be watching right now.

        Returns one entry per active, room-assigned camera, or ``None`` when the
        configuration could not be read at all. ``None`` is not an empty list:
        an unreachable cloud must leave the helper watching exactly what it was
        watching a minute ago, whereas an empty list genuinely means "nothing".

        Best-effort by design. Monitoring is a local activity; losing contact
        with the cloud is not a reason to stop watching a shelf.
        """
        url = f"{self._base_url}/api/agent/cameras"
        headers = self._request_headers(accept_json=True)
        try:
            status, body = run_cancellable(
                lambda: self._reader(url, headers),
                stop_event=self._stop_event,
            )
        except OperationCancelled:
            raise
        except Exception:  # noqa: BLE001 — never let a config read stop a cycle
            _log.warning("camera config read failed (swallowed)")
            return None
        if _is_identity_rejection(status, body):
            # Same operator-visible state the POST path raises, but without the
            # exception: there is nothing queued to preserve, and the next
            # heartbeat or delivery will drive the relink.
            error = body.get("error")
            code = error.get("code") if isinstance(error, dict) else None
            auth_error = AuthenticationRequiredError(
                f"authentication required ({status}) from /api/agent/cameras",
                status=status,
                code=code if isinstance(code, str) else None,
            )
            if self._on_authentication_required is not None:
                try:
                    self._on_authentication_required(auth_error)
                except Exception:  # noqa: BLE001
                    _log.warning("authentication-required callback failed")
            return None
        if not 200 <= status < 300:
            _log.warning("camera config read returned %d", status)
            return None
        data = body.get("data")
        cameras = data.get("cameras") if isinstance(data, dict) else None
        if not isinstance(cameras, list):
            _log.warning("camera config response omitted its camera list")
            return None
        return [entry for entry in cameras if isinstance(entry, dict)]

    def report_discovered(self, payload: dict[str, Any]) -> None:
        """POST a discovery report — best-effort; errors are logged but not buffered."""
        try:
            self._send("/api/agent/cameras/discovered", payload)
        except TransportError:
            _log.warning("report_discovered failed (swallowed)")

    def authorize_bridge(self, assertion: str) -> str:
        """Exchange a browser assertion for its cloud-verified expiry."""
        body = self._send("/api/agent/bridge/authorize", {"assertion": assertion})
        data = body.get("data", body)
        expires_at = data.get("expires_at") if isinstance(data, dict) else None
        if not isinstance(expires_at, str) or not expires_at:
            raise TransportError("bridge authorization response omitted expires_at")
        return expires_at

    def authorize_evidence(self, assertion: str, agent_request_id: str) -> str:
        """Verify an event-specific browser grant using the paired agent identity."""
        body = self._send(
            "/api/agent/bridge/evidence-authorize",
            {"assertion": assertion, "agent_request_id": agent_request_id},
        )
        data = body.get("data")
        expires_at = data.get("expires_at") if isinstance(data, dict) else None
        if not isinstance(expires_at, str) or not expires_at:
            raise TransportError("evidence authorization response omitted expires_at")
        return expires_at

    def authorize_camera_view(self, assertion: str) -> dict[str, Any]:
        """Verify a camera-specific view purpose; never mint a full bridge session."""
        body = self._send("/api/agent/bridge/view-authorize", {"assertion": assertion})
        data = body.get("data")
        if not isinstance(data, dict):
            raise TransportError("camera view authorization omitted its receipt")
        return data

    # ------------------------------------------------------------------
    # Pairing (unauthenticated — construct the transport with token="")
    # ------------------------------------------------------------------

    def pair_start(
        self, token_hash: str, agent_version: str, *, refresh: bool = False
    ) -> dict[str, Any]:
        """Begin pairing — POST the token **hash** and agent version.

        Returns the ``data`` envelope (``{agent_id, expires_at}``),
        falling back to the raw body if the cloud did not wrap it.
        """
        payload: dict[str, Any] = {
            "token_hash": token_hash,
            "agent_version": agent_version,
        }
        if refresh:
            payload["refresh"] = True
        body = self._send("/api/agent/pair/start", payload)
        data = body.get("data", body)
        return data if isinstance(data, dict) else body

    def pair_poll(self, token_hash: str) -> dict[str, Any]:
        """Poll for pairing completion — POST the token **hash** only.

        Returns the ``data`` envelope (``{claimed, organization_id}``), falling
        back to the raw body if the cloud did not wrap it.
        """
        body = self._send("/api/agent/pair/poll", {"token_hash": token_hash})
        data = body.get("data", body)
        return data if isinstance(data, dict) else body

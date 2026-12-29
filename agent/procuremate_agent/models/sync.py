"""Check cloud recognition configuration for the current link; never download models."""

from __future__ import annotations

import hashlib
import json
import re
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping
from dataclasses import asdict, dataclass
from typing import Any

from procuremate_agent.util.logging import get_logger

logger = get_logger("agent.models.sync")
_CHECK_INTERVAL_S = 60 * 60.0
_RETRY_BASE_S = 60.0
_RETRY_MAX_S = 15 * 60.0
_UNLINKED_RETRY_S = 30.0
_FORCED_CHECK_INTERVAL_S = 60.0
_MANIFEST_SCHEMA_VERSION = 5
# Only bounded error codes may enter a log; never a reply body or message.
_LOGGABLE_CODE = re.compile(r"[A-Za-z0-9_.-]{1,64}")
# A successful check vouches for its link for this many check intervals. The
# routine re-check falls halfway through, so a network blip at that moment (and
# the retries after it) does not stop recognition; a link nothing re-confirms
# for this long stops recognizing and forgets the credential it was confirmed for.
_VALID_FOR_CHECKS = 2
# Statuses in which a confirmed link still recognizes. "retrying" is a confirmed
# link whose latest re-check failed for a reason that says nothing about it.
_READY_STATUSES = frozenset({"ready", "checking", "retrying"})
_EXPIRED_MESSAGE = (
    "Cloud recognition could not be re-confirmed with ProcureMate recently. Desktop will retry."
)
_NOT_CONFIGURED_MESSAGE = (
    "Cloud camera recognition is not configured. Contact ProcureMate support; "
    "Desktop will retry automatically."
)
#: The longest server sentence shown in place of the fixed "not configured" text.
_SERVER_SENTENCE_MAX = 200


def _server_sentence(error_payload: object) -> str | None:
    """The server's own one-line reason, when it is short plain text.

    One ``recognition_not_configured`` code covers a deployment without clip
    reading and a workspace not yet switched on for it, so installed Helpers keep
    treating both alike; only the sentence tells them apart. Shown, never logged.
    """
    if not isinstance(error_payload, Mapping):
        return None
    message = error_payload.get("message")
    if not isinstance(message, str):
        return None
    sentence = " ".join(message.split())
    if not sentence or len(sentence) > _SERVER_SENTENCE_MAX or not sentence.isprintable():
        return None
    return sentence


class ModelManifestError(RuntimeError):
    """The server did not establish the supported cloud recognition contract."""


@dataclass(frozen=True)
class ModelSyncSnapshot:
    status: str = "idle"
    message: str = ""

    def to_dict(self) -> dict[str, str]:
        return asdict(self)


def _default_json_reader(url: str, headers: dict[str, str]) -> tuple[int, dict[str, Any]]:
    request = urllib.request.Request(url, headers=headers, method="GET")  # noqa: S310
    try:
        with urllib.request.urlopen(request, timeout=15) as response:  # noqa: S310
            return response.status, json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        try:
            return error.code, json.loads(error.read().decode("utf-8"))
        except Exception:  # noqa: BLE001 — a non-JSON error body is still an HTTP status
            return error.code, {}


def _link(token: str | None) -> str | None:
    """A digest that tells links apart, so the manager never keeps a credential."""
    return None if token is None else hashlib.sha256(token.encode("utf-8")).hexdigest()


def _parse_manifest(data: object) -> None:
    if not isinstance(data, Mapping):
        raise ModelManifestError("Cloud recognition configuration was malformed.")
    version = data.get("schema_version")
    if type(version) is not int or version != _MANIFEST_SCHEMA_VERSION:
        raise ModelManifestError(
            "This Desktop requires cloud recognition configuration v5. "
            "Update the ProcureMate server configuration; local recognition is no longer supported."
        )
    if set(data) != {
        "schema_version",
        "recognition",
        "required_roles",
        "artifacts",
        "unavailable_roles",
    }:
        raise ModelManifestError("Cloud recognition configuration contained unexpected fields.")
    if data.get("recognition") != {"mode": "cloud"}:
        raise ModelManifestError(
            "Enable cloud camera recognition in ProcureMate; "
            "local recognition is no longer supported."
        )
    for name in ("required_roles", "artifacts", "unavailable_roles"):
        if data.get(name) != []:
            raise ModelManifestError("Cloud recognition must not require downloaded local models.")


class ModelSyncManager:
    """Poll readiness with bounded retries and no artifact cache or local fallback.

    Only a definitive answer revokes a confirmed link at once: the link refused
    (401/403), this Desktop too old (426, or 503 ``helper_update_required``),
    recognition not configured (503 ``recognition_not_configured``) or an
    invalid manifest. A failure that says nothing about the configuration (no
    connection, a timeout, 429, another 5xx or status) keeps the link
    recognizing until its validity window ends, so a blip during the hourly
    re-check does not blind every camera.
    """

    def __init__(
        self,
        *,
        cloud_url: str,
        token_provider: Callable[[], str | None],
        stop_event: threading.Event,
        agent_version: str | None = None,
        json_reader: Callable[[str, dict[str, str]], tuple[int, dict[str, Any]]] = (
            _default_json_reader
        ),
        check_interval_s: float = _CHECK_INTERVAL_S,
        on_configuration_changed: Callable[[bool], None] | None = None,
        monotonic: Callable[[], float] = time.monotonic,
    ) -> None:
        self._cloud_url = cloud_url.rstrip("/")
        self._token_provider = token_provider
        self._agent_version = agent_version
        self._stop_event = stop_event
        self._json_reader = json_reader
        self._check_interval_s = max(_RETRY_BASE_S, check_interval_s)
        self._valid_s = _VALID_FOR_CHECKS * self._check_interval_s
        self._on_configuration_changed = on_configuration_changed
        self._monotonic = monotonic
        self._lock = threading.Lock()
        self._sync_lock = threading.Lock()
        # The link (a digest, never the credential) a successful check confirmed,
        # and until when. Both are forgotten together when the window ends.
        self._ready_link: str | None = None
        self._ready_until: float | None = None
        self._checked_link: str | None = None
        self._snapshot = ModelSyncSnapshot()
        self._last_refusal: tuple[int, str | None] | None = None
        self._worker: threading.Thread | None = None
        self._recheck: threading.Thread | None = None
        self._last_forced_check_at: float | None = None
        self._next_check_at = 0.0
        self._failures = 0

    def _current_token(self) -> str | None:
        try:
            return self._token_provider() or None
        except Exception:  # noqa: BLE001 — credential access cannot leave an old link ready
            return None

    def _expire_locked(self) -> None:
        """Forget a confirmation whose validity window has ended. Hold ``_lock``."""
        if self._ready_until is None or self._monotonic() < self._ready_until:
            return
        self._ready_link = None
        self._ready_until = None
        if self._snapshot.status in _READY_STATUSES:
            message = (
                self._snapshot.message if self._snapshot.status == "retrying" else _EXPIRED_MESSAGE
            )
            self._snapshot = ModelSyncSnapshot(status="error", message=message)

    def cloud_recognition_ready(self) -> bool:
        """A prior workspace's reply can never authorize the current workspace."""
        link = _link(self._current_token())
        with self._lock:
            self._expire_locked()
            return (
                not self._stop_event.is_set()
                and link is not None
                and link == self._ready_link
                and self._snapshot.status in _READY_STATUSES
            )

    def snapshot(self) -> dict[str, str]:
        with self._lock:
            self._expire_locked()
            return self._snapshot.to_dict()

    def start(self) -> None:
        if self._worker is not None and self._worker.is_alive():
            return
        self._worker = threading.Thread(target=self._run, name="model-sync", daemon=True)
        self._worker.start()

    def sync_once(self) -> bool:
        """Finish one check and notify runtime even when recognition cannot start."""
        with self._sync_lock:
            return self._sync_locked()

    def _sync_locked(self) -> bool:
        ready = False
        try:
            ready = self._check()
            return ready
        finally:
            # The polling loop follows this, so a check run elsewhere (the
            # network came back) also moves the next routine one.
            self._next_check_at = self._monotonic() + self._retry_delay(ready)
            if not self._stop_event.is_set() and self._on_configuration_changed is not None:
                try:
                    self._on_configuration_changed(ready)
                except Exception as error:  # noqa: BLE001 — retry after consumer faults
                    logger.warning("recognition refresh failed: %s", type(error).__name__)

    def request_check_now(self, *, force: bool = False) -> bool:
        """Check at once instead of waiting out the backoff, e.g. when the network is back.

        Runs on its own short-lived thread so the caller (the heartbeat) never
        waits on the request. Returns whether a check started: none starts
        while the link is confirmed and its last check succeeded, while another
        requested check is still running, or after stop. A forced request can
        recheck a confirmed link, at most once per minute. Only the normal
        cloud response can revoke readiness; starting the request does not.
        """
        with self._lock:
            self._expire_locked()
            if (
                self._stop_event.is_set()
                or (not force and self._snapshot.status == "ready")
                or (self._recheck is not None and self._recheck.is_alive())
            ):
                return False
            if force:
                now = self._monotonic()
                if (
                    self._last_forced_check_at is not None
                    and now - self._last_forced_check_at < _FORCED_CHECK_INTERVAL_S
                ):
                    return False
                self._last_forced_check_at = now
            thread = threading.Thread(target=self._check_now, name="model-recheck", daemon=True)
            self._recheck = thread
        thread.start()
        return True

    def _check_now(self) -> None:
        # A check already in flight answers the same question; never queue a second.
        if not self._sync_lock.acquire(blocking=False):
            return
        try:
            self._sync_locked()
        except Exception as error:  # noqa: BLE001 — the polling loop keeps retrying
            logger.warning("cloud recognition re-check failed: %s", type(error).__name__)
        finally:
            self._sync_lock.release()

    def _set_status(
        self,
        status: str,
        message: str = "",
        *,
        link: str | None = None,
        refusal: tuple[int, str | None] | None = None,
    ) -> None:
        with self._lock:
            if status == "ready":
                self._ready_link = link
                self._ready_until = self._monotonic() + self._valid_s
            elif status != "checking" or link != self._ready_link:
                self._ready_link = None
                self._ready_until = None
            self._snapshot = ModelSyncSnapshot(status=status, message=message)
            if refusal is not None:
                if refusal != self._last_refusal:
                    logger.warning(
                        "cloud recognition configuration refused: status=%s code=%s",
                        refusal[0],
                        refusal[1] or "none",
                    )
                self._last_refusal = refusal
            elif status != "checking":
                # Polls briefly become checking; only a completed change clears
                # the last refusal, so repeated identical answers stay quiet.
                self._last_refusal = None

    def _fail(self, message: str, *, refusal: tuple[int, str | None] | None = None) -> bool:
        self._failures += 1
        self._set_status("error", message, refusal=refusal)
        return False

    def _fail_transiently(self, message: str, link: str | None) -> bool:
        """A failure that says nothing about the configuration.

        A link confirmed within its validity window keeps recognizing while
        Desktop retries; anything else fails as usual.
        """
        self._failures += 1
        with self._lock:
            self._expire_locked()
            if link is not None and link == self._ready_link:
                self._snapshot = ModelSyncSnapshot(status="retrying", message=message)
                return True
        self._set_status("error", message)
        return False

    def _check(self) -> bool:
        token = self._current_token()
        link = _link(token)
        self._checked_link = link
        if self._stop_event.is_set():
            self._set_status("idle")
            return False
        if token is None:
            self._failures = 0
            self._set_status(
                "waiting_link", "Open Camera setup and link this Desktop to your account."
            )
            return False
        # An ordinary refresh must not invalidate in-flight clips for the same
        # authenticated link. Its result, not the request starting, revokes it.
        self._set_status("checking", "Checking cloud camera recognition.", link=link)
        try:
            headers = {
                "Accept": "application/json",
                "Authorization": f"Bearer {token}",
                "X-ProcureMate-Model-Manifest": str(_MANIFEST_SCHEMA_VERSION),
                "X-ProcureMate-Partial-Models": "1",
            }
            if self._agent_version:
                headers["X-ProcureMate-Agent-Version"] = self._agent_version
            status, payload = self._json_reader(f"{self._cloud_url}/api/agent/models", headers)
        except Exception as error:  # noqa: BLE001 — network faults retry, never crash
            logger.warning("cloud recognition check failed: %s", type(error).__name__)
            return self._fail_transiently(
                "Cannot reach ProcureMate. Check this computer's internet or VPN; "
                "Desktop will retry.",
                link,
            )
        if self._stop_event.is_set():
            self._set_status("idle")
            return False
        if link != _link(self._current_token()):
            self._set_status("waiting_link", "Workspace link changed; checking the new link next.")
            return False
        error_payload = payload.get("error") if isinstance(payload, Mapping) else None
        raw_code = error_payload.get("code") if isinstance(error_payload, Mapping) else None
        code = (
            raw_code if isinstance(raw_code, str) and _LOGGABLE_CODE.fullmatch(raw_code) else None
        )
        if status in (401, 403):
            return self._fail(
                "Open Camera setup and link this Desktop to your account again.",
                refusal=(status, code),
            )
        # 426 for an old manifest request; 503 with this code for a Helper below
        # the server's minimum version (a retryable status so old Helpers keep
        # their queue). Either way this Desktop must update before it recognizes.
        if status == 426 or (status == 503 and code == "helper_update_required"):
            return self._fail(
                "Update ProcureMate Desktop to the latest version, then restart camera monitoring.",
                refusal=(status, code),
            )
        if status == 503 and code == "recognition_not_configured":
            self._failures += 1
            reason = _server_sentence(error_payload)
            self._set_status(
                "waiting_cloud",
                (
                    f"{reason} Contact ProcureMate support; Desktop will check again automatically."
                    if reason is not None
                    else _NOT_CONFIGURED_MESSAGE
                ),
                refusal=(status, code),
            )
            return False
        if status != 200:
            return self._fail_transiently(
                f"Cloud recognition check answered HTTP {status}. Desktop will retry; "
                "contact ProcureMate support if this continues.",
                link,
            )
        try:
            if not isinstance(payload, Mapping) or payload.get("ok") is not True:
                raise ModelManifestError("Cloud recognition configuration had an invalid response.")
            _parse_manifest(payload.get("data"))
        except ModelManifestError as error:
            return self._fail(
                f"{error} Contact ProcureMate support; Desktop will retry.",
                refusal=(status, "invalid_manifest"),
            )
        self._failures = 0
        self._set_status("ready", link=link)
        return True

    def _retry_delay(self, ready: bool) -> float:
        status = self.snapshot()["status"]
        if status == "waiting_link":
            return _UNLINKED_RETRY_S
        # A link still recognizing after a failed re-check retries like a failure.
        if ready and status != "retrying":
            return self._check_interval_s
        return float(min(_RETRY_MAX_S, _RETRY_BASE_S * (2 ** min(max(self._failures - 1, 0), 6))))

    def _run(self) -> None:
        while not self._stop_event.is_set():
            try:
                self.sync_once()
            except Exception as error:  # noqa: BLE001 — keep polling after unexpected failures
                logger.warning("cloud recognition sync failed: %s", type(error).__name__)
                self._fail(
                    "Cloud recognition check failed. Restart Desktop if retries do not recover."
                )
                self._next_check_at = self._monotonic() + self._retry_delay(False)
            # A newly linked workspace need not wait an hour for the next check,
            # and a check run elsewhere (the network came back) moves the schedule.
            # Readiness itself checks identity on every call, before this retry.
            while (remaining := self._next_check_at - self._monotonic()) > 0:
                if self._stop_event.wait(min(remaining, _UNLINKED_RETRY_S)):
                    return
                if _link(self._current_token()) != self._checked_link:
                    break

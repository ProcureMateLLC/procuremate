"""Tests for the Agent orchestrator / state machine (spec §3.1).

Everything is injected as a fake — NO network, NO OS keychain, NO onvif/opencv.
The transitions verified here:
  * already-paired store → skip pairing entirely,
  * fresh pairing → token HASH (never the raw token) sent, poll
    until claimed, identity persisted, code displayed,
  * one running cycle reports discovery, flushes, heartbeats — best-effort
    (a failing sub-step never aborts the cycle),
  * token never appears in logs.
"""

from __future__ import annotations

import hashlib
import io
import json
import logging
import signal
import threading
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from procuremate_agent.bridge.state import RuntimeState, camera_key
from procuremate_agent.cloud.buffer import OfflineBuffer
from procuremate_agent.cloud.state import ConnectedCamera, ConnectedCameraStore
from procuremate_agent.cloud.transport import TransportError
from procuremate_agent.discovery.identity import camera_identity
from procuremate_agent.discovery.models import DiscoveredCamera, DiscoveryMethod, StreamSource
from procuremate_agent.inference.diagnostics import (
    QUESTION_CAUSES,
    SILENT_LOSS_CAUSES,
    LossCounters,
)
from procuremate_agent.inference.event_monitor import CaptureHealthSnapshot, LiveCameraFrame
from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.main import (
    _CLOUD_UNREACHABLE_MESSAGE,
    _K_AGENT_ID,
    _K_IDENTITY,
    _K_PENDING_PAIRING,
    _K_PRIVKEY,
    _K_TOKEN,
    BRIDGE_PORT_FAULT_MESSAGE,
    DESKTOP_HELPER_CONFLICT_EXIT_CODE,
    Agent,
    CycleSummary,
    Identity,
    PairingTimeoutError,
    ShutdownRequested,
    WorkspaceSwitchResult,
    _desktop_readiness_line,
    _emit_desktop_readiness,
    _handle_bridge_port_unavailable,
    _handle_existing_helper_instance,
    _install_signal_handlers,
    _pair_resiliently,
    _purge_legacy_evidence_journal,
    _retry_bridge_bind,
    _run_agent_worker,
    _run_ready_supervised_agent_worker,
    _ShutdownCoordinator,
    _supervise_agent_worker,
    main,
)
from procuremate_agent.version import __version__

FIXED_TOKEN = "fixed-raw-token-never-sent"  # noqa: S105 — test literal, not a real secret
FIXED_TOKEN_HASH = hashlib.sha256(FIXED_TOKEN.encode("utf-8")).hexdigest()


@pytest.fixture(autouse=True)
def stop_owned_workers(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """A test's real background workers must not outlive its fakes or log capture."""
    shutdowns: list[tuple[Callable[..., bool], Callable[..., bool]]] = []
    original_init = Agent.__init__

    def track_init(agent: Agent, *args: Any, **kwargs: Any) -> None:
        original_init(agent, *args, **kwargs)
        # Capture the original owners before a test substitutes a shutdown fake.
        shutdowns.append((agent._event_monitor_manager.close, agent._recognition_manager.stop))

    monkeypatch.setattr(Agent, "__init__", track_init)
    yield
    for close_capture, stop_recognition in shutdowns:
        assert close_capture(timeout_s=2)
        assert stop_recognition(timeout_s=2, permanent=True)


class FakeStore:
    """In-memory secure store — get_secret / set_secret over a dict.

    Also serves camera credentials keyed by mac so stream resolution can read them."""

    def __init__(self, initial: dict[str, str] | None = None) -> None:
        self._d: dict[str, str] = dict(initial or {})
        self.camera_creds: dict[str, dict[str, str]] = {}
        self.credential_lookups: list[tuple[str, list[str]]] = []

    def get_secret(self, name: str) -> str | None:
        return self._d.get(name)

    def set_secret(self, name: str, value: str) -> None:
        self._d[name] = value

    def delete_secret(self, name: str) -> None:
        self._d.pop(name, None)

    def get_camera_credentials(self, mac: str) -> dict[str, str] | None:
        return self.camera_creds.get(mac)

    def get_camera_credentials_for(
        self, identity_key: str, aliases: list[str], *, retain_aliases: bool = False
    ) -> dict[str, str] | None:
        self.credential_lookups.append((identity_key, aliases))
        for key in [identity_key, *aliases]:
            if key in self.camera_creds:
                credentials = self.camera_creds[key]
                if key != identity_key:
                    self.camera_creds[identity_key] = credentials
                    if not retain_aliases:
                        del self.camera_creds[key]
                return credentials
        return None

    def retire_camera_credential_aliases(self, identity_key: str, aliases: list[str]) -> None:
        for alias in aliases:
            if alias != identity_key and self.camera_creds.get(alias) == self.camera_creds.get(
                identity_key
            ):
                self.camera_creds.pop(alias, None)


class IdentityDeleteFailureStore(FakeStore):
    def __init__(self, initial: dict[str, str], *, mode: str) -> None:
        super().__init__(initial)
        self.mode = mode
        self.identity_delete_attempts = 0

    def delete_secret(self, name: str) -> None:
        if name != _K_IDENTITY:
            super().delete_secret(name)
            return
        self.identity_delete_attempts += 1
        if self.mode == "raise":
            raise OSError("private keychain failure")
        if self.mode == "silent":
            return
        raise AssertionError(f"unexpected failure mode: {self.mode}")


class IdentityRollbackFailureStore(FakeStore):
    """Delete commits, its verification read fails, then rollback cannot persist."""

    def __init__(self, initial: dict[str, str]) -> None:
        super().__init__(initial)
        self._identity_deleted = False
        self._fail_next_identity_read = False

    def get_secret(self, name: str) -> str | None:
        if name == _K_IDENTITY and self._fail_next_identity_read:
            self._fail_next_identity_read = False
            raise OSError("identity verification read failed")
        return super().get_secret(name)

    def set_secret(self, name: str, value: str) -> None:
        if name == _K_IDENTITY and self._identity_deleted:
            raise OSError("identity rollback write failed")
        super().set_secret(name, value)

    def delete_secret(self, name: str) -> None:
        super().delete_secret(name)
        if name == _K_IDENTITY:
            self._identity_deleted = True
            self._fail_next_identity_read = True


class FakeConnectedStore:
    """In-memory ConnectedCameraStore — upsert/all over a dict keyed by camera_id."""

    def __init__(self, cams: list[ConnectedCamera] | None = None) -> None:
        self._cams: dict[str, ConnectedCamera] = {c.camera_id: c for c in (cams or [])}

    def upsert(self, cam: ConnectedCamera) -> None:
        self._cams[cam.camera_id] = cam

    def upsert_many(self, cameras: list[ConnectedCamera]) -> None:
        self._cams.update({camera.camera_id: camera for camera in cameras})

    def all(self, *, include_view_only: bool = False) -> list[ConnectedCamera]:
        return [
            cam for cam in self._cams.values() if include_view_only or cam.counting_owner is None
        ]

    def get(self, camera_id: str) -> ConnectedCamera | None:
        return self._cams.get(camera_id)

    def remove(self, camera_id: str) -> None:
        self._cams.pop(camera_id, None)


class FakePairTransport:
    """Records pair_start/pair_poll calls; pair_poll replays a scripted claimed flag."""

    def __init__(
        self,
        poll_script: list[dict[str, Any]],
        *,
        expires_at: str | None = None,
    ) -> None:
        self.pair_start_calls: list[tuple[str, str]] = []
        self.pair_poll_calls: list[str] = []
        self._poll_script = list(poll_script)
        self._expires_at = expires_at

    def pair_start(self, token_hash: str, agent_version: str) -> dict[str, Any]:
        self.pair_start_calls.append((token_hash, agent_version))
        response = {"agent_id": "ag-1"}
        if self._expires_at is not None:
            response["expires_at"] = self._expires_at
        return response

    def pair_poll(self, token_hash: str) -> dict[str, Any]:
        self.pair_poll_calls.append(token_hash)
        return self._poll_script.pop(0)


class FakeCycleTransport:
    """Records report_discovered/flush/heartbeat calls."""

    def __init__(
        self,
        *,
        dropped_total: int = 0,
        dropped_since_report: int = 0,
        heartbeat_success: bool = True,
        camera_config: list[dict[str, Any]] | None = None,
        parked: dict[str, int] | None = None,
    ) -> None:
        self.parked = parked or {}
        # None means "the cloud could not be read", which is deliberately NOT the
        # same as an empty list; run_cycle must leave local areas alone for the
        # first and clear them for the second.
        self.camera_config = camera_config
        self.camera_config_calls = 0
        self.enqueued_results: list[dict[str, object]] = []
        self.report_discovered_calls: list[dict[str, Any]] = []
        self.flush_calls = 0
        self.heartbeat_calls: list[dict[str, Any]] = []
        self.dropped_total = dropped_total
        self.dropped_since_report = dropped_since_report
        self.heartbeat_success = heartbeat_success
        self.acknowledged_drops: list[int] = []

    def fetch_camera_config(self) -> list[dict[str, Any]] | None:
        self.camera_config_calls += 1
        return self.camera_config

    def enqueue_result(self, payload: dict[str, object]) -> str:
        self.enqueued_results.append(payload)
        return str(payload.get("agent_request_id") or "generated-request")

    def report_discovered(self, payload: dict[str, Any]) -> None:
        self.report_discovered_calls.append(payload)

    def flush(self) -> int:
        self.flush_calls += 1
        return 0

    def heartbeat(self, payload: dict[str, Any]) -> bool:
        self.heartbeat_calls.append(payload)
        return self.heartbeat_success

    def dropped_results(self) -> tuple[int, int]:
        return self.dropped_total, self.dropped_since_report

    def acknowledge_dropped_results(self, count: int) -> None:
        self.acknowledged_drops.append(count)
        self.dropped_since_report = max(0, self.dropped_since_report - count)

    def parked_results(self) -> dict[str, int]:
        return dict(self.parked)


@pytest.mark.parametrize("expiry", ["2026-10-05T12:05:00Z", "2026-10-05T12:05:00+00:00"])
def test_evidence_authorization_uses_paired_transport_and_parses_expiry(expiry: str) -> None:
    calls: list[tuple[str, str]] = []
    transport = SimpleNamespace(
        authorize_evidence=lambda assertion, request_id: (
            calls.append((assertion, request_id)) or expiry
        )
    )
    agent = make_agent(
        store=FakeStore({_K_AGENT_ID: "agent-1", _K_TOKEN: "token"}), transport=transport
    )
    assert agent.authorize_evidence("assertion", "req-1") == 1791201900.0
    assert calls == [("assertion", "req-1")]


@pytest.mark.parametrize("failure", ["unpaired", "switching", "relinked", "timezone"])
def test_evidence_authorization_rejects_invalid_or_changed_identity(failure: str) -> None:
    store = FakeStore({_K_AGENT_ID: "agent-1", _K_TOKEN: "token"})

    def authorize(_assertion: str, _request_id: str) -> str:
        if failure == "relinked":
            agent._persist_identity(Identity("agent-2", "new-token"))
        return "2026-10-05T12:05:00" if failure == "timezone" else "2026-10-05T12:05:00Z"

    agent = make_agent(
        store=FakeStore() if failure == "unpaired" else store,
        transport=SimpleNamespace(authorize_evidence=authorize),
    )
    if failure == "switching":
        agent._workspace_switching = True
    with pytest.raises(RuntimeError):
        agent.authorize_evidence("assertion", "req-1")


def fake_camera(ip: str, mac: str, method: DiscoveryMethod = DiscoveryMethod.ONVIF) -> Any:
    return SimpleNamespace(
        ip=ip,
        mac=mac,
        onvif_epr=None,
        identity_key=camera_identity(mac=mac, ip=ip),
        onvif_xaddr=f"http://{ip}:80/onvif/device_service",
        manufacturer="Acme",
        model="Cam100",
        method=method,
        source=StreamSource.CAMERA,
    )


@pytest.mark.parametrize(
    "restriction",
    [
        "none",
        "missing",
        "view_only",
        "no_area",
        "suspended",
        "closing",
        "switching",
        "unchecked",
        "reassociating",
    ],
)
def test_live_frame_only_reads_an_eligible_existing_monitor(
    monkeypatch: pytest.MonkeyPatch,
    restriction: str,
) -> None:
    camera = ConnectedCamera(
        camera_id="cam-1",
        mac=None,
        ip="192.0.2.1",
        monitoring_box=None
        if restriction in {"view_only", "no_area"}
        else {
            "x": 0.0,
            "y": 0.0,
            "width": 1.0,
            "height": 1.0,
        },
        counting_owner="Other computer" if restriction == "view_only" else None,
    )
    agent = make_agent(
        store=FakeStore(),
        transport=SimpleNamespace(),
        connected_store=FakeConnectedStore([] if restriction == "missing" else [camera]),
    )
    agent._reassociations_checked = restriction != "unchecked"
    agent._closing = restriction == "closing"
    agent._workspace_switching = restriction == "switching"
    if restriction == "suspended":
        agent._system_suspended.set()
    if restriction == "reassociating":
        agent._pending_reassociations.add("cam-1")
    reads: list[str] = []
    frame = LiveCameraFrame("live", b"jpeg", time.time())
    monkeypatch.setattr(
        agent._event_monitor_manager,
        "live_frame",
        lambda camera_id: reads.append(camera_id) or frame,
    )
    assert agent.live_camera_frame("cam-1") == (
        frame if restriction == "none" else LiveCameraFrame("unavailable")
    )
    assert reads == (["cam-1"] if restriction == "none" else [])


def make_agent(
    *,
    store: FakeStore,
    transport: Any,
    cloud_url: str = "https://cloud.test",
    discover: Any = lambda: [],
    pair_poll_interval_s: float = 0.0,
    pairing_timeout_s: float = 20 * 60.0,
    workspace_switch_timeout_s: float = 75.0,
    monotonic: Any = None,
    connected_store: Any = None,
    resolve_stream: Any = None,
    runtime: RuntimeState | None = None,
    sleep: Any = None,
    clock: Any = None,
    capture_factory: Any = None,
    offline_result_count: Any = None,
    unreported_dropped_result_count: Any = None,
    parked_result_count: Any = None,
    relink_notes: Any = None,
    remember_evidence_scope: Any = None,
    stop_event: threading.Event | None = None,
    rtsp_login_check: Any = None,
    login_refusals_path: Path | None = None,
    silent_losses: LossCounters | None = None,
    questions_by_cause: LossCounters | None = None,
    camera_counters: Any = None,
    final_transport_factory: Any = None,
    run_id: str | None = None,
    run_started_at: str | None = None,
    previous_exit: Any = None,
    retire_identity: Any = None,
    run_in_background: Any = None,
    scene_references_dir: Path | None = None,
) -> Agent:
    return Agent(
        agent_version="0.1.0",
        cloud_url=cloud_url,
        transport_factory=lambda _token: transport,
        retire_identity=retire_identity,
        run_in_background=run_in_background,
        store=store,
        discover=discover,
        resolve_stream=resolve_stream or (lambda *a, **k: SimpleNamespace()),
        connected_store=connected_store if connected_store is not None else FakeConnectedStore(),
        runtime=runtime,
        relink_notes=relink_notes,
        remember_evidence_scope=remember_evidence_scope,
        pair_poll_interval_s=pair_poll_interval_s,
        pairing_timeout_s=pairing_timeout_s,
        workspace_switch_timeout_s=workspace_switch_timeout_s,
        token_factory=lambda: FIXED_TOKEN,
        sleep=sleep if sleep is not None else (lambda _s: None),
        monotonic=monotonic if monotonic is not None else time.monotonic,
        clock=clock if clock is not None else (lambda: "2026-05-29T14:00:00+00:00"),
        capture_factory=capture_factory,
        offline_result_count=offline_result_count,
        unreported_dropped_result_count=unreported_dropped_result_count,
        parked_result_count=parked_result_count,
        stop_event=stop_event,
        # Unit tests dial fake addresses; never send a real RTSP login check.
        rtsp_login_check=rtsp_login_check,
        login_refusals_path=login_refusals_path,
        scene_references_dir=scene_references_dir,
        silent_losses=silent_losses,
        questions_by_cause=questions_by_cause,
        camera_counters=camera_counters,
        final_transport_factory=final_transport_factory,
        run_id=run_id,
        run_started_at=run_started_at,
        previous_exit=previous_exit,
    )


# ---------------------------------------------------------------------------
# ensure_paired — already paired
# ---------------------------------------------------------------------------


class TestEnsurePairedAlreadyPaired:
    def test_current_token_reads_the_canonical_identity_blob(self) -> None:
        store = FakeStore(
            {
                _K_IDENTITY: json.dumps(
                    {
                        "version": 2,
                        "agent_id": "ag-existing",
                        "token": "tok-existing",
                    }
                )
            }
        )
        agent = make_agent(store=store, transport=FakePairTransport([]))

        assert agent.current_token() == "tok-existing"

    def test_returns_stored_identity_without_pairing(self) -> None:
        store = FakeStore(
            {
                _K_IDENTITY: json.dumps(
                    {
                        "version": 1,
                        "agent_id": "ag-existing",
                        "token": "tok-existing",
                        "private_key_b64": "priv-existing",
                    }
                )
            }
        )
        transport = FakePairTransport([])
        runtime = RuntimeState()
        agent = make_agent(store=store, transport=transport, runtime=runtime)

        ident = agent.ensure_paired(display=lambda _c: None)

        assert ident == Identity(agent_id="ag-existing", token="tok-existing")
        assert json.loads(store.get_secret(_K_IDENTITY) or "") == {
            "version": 2,
            "agent_id": "ag-existing",
            "token": "tok-existing",
        }
        # pair_start is NEVER called when already paired
        assert transport.pair_start_calls == []
        assert transport.pair_poll_calls == []
        assert runtime.snapshot()["agent_id"] == "ag-existing"

    def test_refresh_request_is_rejected_after_pairing(self) -> None:
        store = FakeStore(
            {
                _K_IDENTITY: json.dumps(
                    {
                        "version": 2,
                        "agent_id": "ag-existing",
                        "token": "tok-existing",
                    }
                )
            }
        )
        runtime = RuntimeState()
        agent = make_agent(store=store, transport=FakePairTransport([]), runtime=runtime)

        assert agent.request_new_pairing_code() is False
        assert runtime.snapshot()["pairing_refreshing"] is False

    def test_relink_clears_only_agent_identity_and_keeps_camera_state(self) -> None:
        store = FakeStore(
            {
                _K_IDENTITY: json.dumps({"version": 2, "agent_id": "ag-old", "token": "tok-old"}),
                _K_PENDING_PAIRING: "stale-pairing",
            }
        )
        store.camera_creds["mac:AA:BB:CC:DD:EE:FF"] = {
            "username": "camera-user",
            "password": "camera-password",
        }
        connected = FakeConnectedStore(
            [ConnectedCamera(camera_id="cam-1", mac="AA:BB:CC:DD:EE:FF")]
        )
        runtime = RuntimeState()
        runtime.mark_paired("ag-old")
        runtime.set_authentication_required("Link this Camera Helper again.")
        agent = make_agent(
            store=store,
            transport=FakeCycleTransport(),
            connected_store=connected,
            runtime=runtime,
        )

        agent.prepare_for_relink()

        assert store.get_secret(_K_IDENTITY) is None
        assert store.get_secret(_K_PENDING_PAIRING) is None
        assert store.camera_creds["mac:AA:BB:CC:DD:EE:FF"]["username"] == "camera-user"
        assert connected.get("cam-1") is not None
        assert runtime.snapshot()["paired"] is False
        assert runtime.snapshot()["authentication_required"] is not None

    def test_complete_legacy_identity_migrates_to_verified_blob(self) -> None:
        store = FakeStore(
            {_K_AGENT_ID: "ag-existing", _K_TOKEN: "tok-existing", _K_PRIVKEY: "priv-existing"}
        )
        agent = make_agent(store=store, transport=FakePairTransport([]))

        assert agent.ensure_paired(display=lambda _c: None) == Identity(
            agent_id="ag-existing", token="tok-existing"
        )
        assert json.loads(store.get_secret(_K_IDENTITY) or "") == {
            "version": 2,
            "agent_id": "ag-existing",
            "token": "tok-existing",
        }
        assert store.get_secret(_K_AGENT_ID) is None
        assert store.get_secret(_K_TOKEN) is None
        assert store.get_secret(_K_PRIVKEY) is None

    def test_legacy_identity_without_retired_private_key_still_migrates(self) -> None:
        store = FakeStore({_K_AGENT_ID: "stale-agent", _K_TOKEN: "stale-token"})
        transport = FakePairTransport([])
        agent = make_agent(store=store, transport=transport)

        ident = agent.ensure_paired(display=lambda _c: None)

        assert ident == Identity(agent_id="stale-agent", token="stale-token")
        assert json.loads(store.get_secret(_K_IDENTITY) or "") == {
            "version": 2,
            "agent_id": "stale-agent",
            "token": "stale-token",
        }
        assert transport.pair_start_calls == []


# ---------------------------------------------------------------------------
# ensure_paired — fresh pairing
# ---------------------------------------------------------------------------


class TestEnsurePairedGuards:
    def test_missing_agent_id_raises_not_keyerror(self) -> None:
        """A 2xx body without agent_id must raise a clear error, not a bare KeyError."""

        class T:
            def pair_start(self, *_a: Any) -> dict[str, Any]:
                return {"expires_at": "2026-05-29T14:10:00+00:00"}  # agent_id absent

            def pair_poll(self, *_a: Any) -> dict[str, Any]:
                return {"claimed": True}

        agent = make_agent(store=FakeStore(), transport=T())
        with pytest.raises(RuntimeError):
            agent.ensure_paired(display=lambda _c: None)

    def test_blank_agent_id_raises(self) -> None:
        class T:
            def pair_start(self, *_a: Any) -> dict[str, Any]:
                return {"agent_id": ""}  # present but unusable — no claim URL

            def pair_poll(self, *_a: Any) -> dict[str, Any]:
                return {"claimed": True}

        agent = make_agent(store=FakeStore(), transport=T())
        with pytest.raises(RuntimeError):
            agent.ensure_paired(display=lambda _c: None)

    def test_pairing_times_out_when_never_claimed(self) -> None:
        """A setup link the user never opens must raise (not spin forever)."""

        class T:
            def __init__(self) -> None:
                self.polls = 0

            def pair_start(self, *_a: Any) -> dict[str, Any]:
                return {"agent_id": "ag-1"}

            def pair_poll(self, *_a: Any) -> dict[str, Any]:
                self.polls += 1
                return {"claimed": False}

        t = T()
        # monotonic: deadline computed from first call (0.0); the in-loop check
        # then reads past the timeout so it raises after one poll.
        ticks = iter([0.0, 0.0, 100.0])
        agent = make_agent(
            store=FakeStore(),
            transport=t,
            pairing_timeout_s=10.0,
            monotonic=lambda: next(ticks),
        )
        with pytest.raises(RuntimeError):
            agent.ensure_paired(display=lambda _c: None)
        assert t.polls >= 1

    def test_z_expiry_shorter_than_local_timeout_caps_sleep_and_clears_link(self) -> None:
        runtime = RuntimeState()
        sleeps: list[float] = []
        transport = FakePairTransport(
            [{"claimed": False}],
            expires_at="2026-05-29T14:00:02Z",
        )
        ticks = iter([10.0, 10.0, 11.5, 12.0])
        agent = make_agent(
            store=FakeStore(),
            transport=transport,
            pairing_timeout_s=60.0,
            pair_poll_interval_s=3.0,
            monotonic=lambda: next(ticks),
            sleep=sleeps.append,
            runtime=runtime,
        )

        with pytest.raises(PairingTimeoutError, match="timed out"):
            agent.ensure_paired(display=lambda _c: None)

        assert sleeps == [0.5]
        snap = runtime.snapshot()
        assert snap["pairing_url"] is None
        # Legacy wire key (desktop supervisor contract): the claim window lapsed.
        assert snap["pairing_code_expired"] is True


class TestEnsurePairedFresh:
    def test_pairs_polls_persists_and_displays(self) -> None:
        store = FakeStore()  # empty
        transport = FakePairTransport([{"claimed": False}, {"claimed": True}])
        runtime = RuntimeState()
        agent = make_agent(store=store, transport=transport, runtime=runtime)
        displayed: list[str] = []

        ident = agent.ensure_paired(display=displayed.append)

        # pair_start got the SHA256 hash (not the raw token); no public key is
        # required by the reusable pairing contract.
        assert len(transport.pair_start_calls) == 1
        sent_hash, sent_version = transport.pair_start_calls[0]
        assert sent_hash == FIXED_TOKEN_HASH
        assert sent_version == "0.1.0"

        # the display callback received the browser claim URL
        assert any("https://cloud.test/camera/connect?pair=ag-1" in line for line in displayed)

        # poll happened twice (claimed False then True)
        assert len(transport.pair_poll_calls) == 2

        # identity persisted to the store
        assert json.loads(store.get_secret(_K_IDENTITY) or "") == {
            "version": 2,
            "agent_id": "ag-1",
            "token": FIXED_TOKEN,
        }
        assert store.get_secret(_K_AGENT_ID) is None
        assert store.get_secret(_K_TOKEN) is None
        assert store.get_secret(_K_PRIVKEY) is None
        assert ident == Identity(agent_id="ag-1", token=FIXED_TOKEN)
        assert runtime.snapshot()["agent_id"] == "ag-1"

    def test_only_token_hash_reaches_cloud_never_raw_token(self) -> None:
        store = FakeStore()
        transport = FakePairTransport([{"claimed": True}])
        agent = make_agent(store=store, transport=transport)

        agent.ensure_paired(display=lambda _c: None)

        # The raw token must never appear in any pairing call args.
        assert transport.pair_start_calls[0][0] == FIXED_TOKEN_HASH
        for call in transport.pair_start_calls:
            assert FIXED_TOKEN not in call
        for token_hash in transport.pair_poll_calls:
            assert token_hash == FIXED_TOKEN_HASH
            assert token_hash != FIXED_TOKEN

    def test_restart_resumes_same_unexpired_pending_attempt(self) -> None:
        class StartsThenFails(FakePairTransport):
            def pair_poll(self, token_hash: str) -> dict[str, Any]:
                self.pair_poll_calls.append(token_hash)
                raise TransportError("offline")

        store = FakeStore()
        first = StartsThenFails(
            [],
            expires_at="2026-05-29T14:10:00+00:00",
        )
        runtime = RuntimeState()
        with pytest.raises(TransportError):
            make_agent(store=store, transport=first, runtime=runtime).ensure_paired(
                display=lambda _line: None
            )

        pending = json.loads(store.get_secret(_K_PENDING_PAIRING) or "")
        assert pending["token"] == FIXED_TOKEN
        assert pending["token_hash"] == FIXED_TOKEN_HASH
        assert pending["agent_id"] == "ag-1"
        assert "pairing_code" not in pending
        assert runtime.snapshot()["pairing_url"] == "https://cloud.test/camera/connect?pair=ag-1"

        second = FakePairTransport([{"claimed": True}])
        ident = make_agent(store=store, transport=second).ensure_paired(display=lambda _line: None)

        assert second.pair_start_calls == []
        assert second.pair_poll_calls == [FIXED_TOKEN_HASH]
        assert ident.token == FIXED_TOKEN
        assert store.get_secret(_K_PENDING_PAIRING) is None

    def test_expired_pending_attempt_is_replaced_once(self) -> None:
        store = FakeStore(
            {
                _K_PENDING_PAIRING: json.dumps(
                    {
                        "version": 1,
                        "token": "expired-token",
                        "token_hash": hashlib.sha256(b"expired-token").hexdigest(),
                        "private_key_b64": "expired-private",
                        "agent_id": "expired-agent",
                        "pairing_code": "OLD12345",
                        "expires_at": "2026-05-29T13:59:59+00:00",
                    }
                )
            }
        )
        transport = FakePairTransport([{"claimed": True}])

        ident = make_agent(store=store, transport=transport).ensure_paired(
            display=lambda _line: None
        )

        assert transport.pair_start_calls == [(FIXED_TOKEN_HASH, "0.1.0")]
        assert ident.token == FIXED_TOKEN

    def test_refresh_request_from_expired_state_uses_one_fresh_start(self) -> None:
        runtime = RuntimeState()
        runtime.mark_pairing_url_expired()
        transport = FakePairTransport([{"claimed": True}])
        agent = make_agent(store=FakeStore(), transport=transport, runtime=runtime)

        assert agent.request_new_pairing_code() is True
        ident = agent.ensure_paired(display=lambda _line: None)

        assert ident.agent_id == "ag-1"
        assert transport.pair_start_calls == [(FIXED_TOKEN_HASH, "0.1.0")]
        snap = runtime.snapshot()
        assert snap["pairing_code_expired"] is False
        assert snap["pairing_refreshing"] is False

    def test_refresh_request_after_replacement_is_published_rotates_again(self) -> None:
        class BlockingRuntime(RuntimeState):
            def __init__(self) -> None:
                super().__init__()
                self.link_published = threading.Event()
                self.release_publish = threading.Event()

            def set_pairing_url(self, url: str) -> None:
                super().set_pairing_url(url)
                self.link_published.set()
                assert self.release_publish.wait(timeout=2)

        class RefreshTransport:
            def __init__(self) -> None:
                self.pair_start_calls: list[bool] = []

            def pair_start(
                self, _token_hash: str, _agent_version: str, *, refresh: bool = False
            ) -> dict[str, Any]:
                self.pair_start_calls.append(refresh)
                return {"agent_id": "ag-1"}

            def pair_poll(self, _token_hash: str) -> dict[str, Any]:
                return {"claimed": True}

        runtime = BlockingRuntime()
        transport = RefreshTransport()
        agent = make_agent(store=FakeStore(), transport=transport, runtime=runtime)
        result: list[Identity] = []

        worker = threading.Thread(
            target=lambda: result.append(agent.ensure_paired(display=lambda _line: None))
        )
        worker.start()
        assert runtime.link_published.wait(timeout=2)

        assert agent.request_new_pairing_code() is True
        runtime.release_publish.set()
        worker.join(timeout=2)

        assert not worker.is_alive()
        assert result == [Identity(agent_id="ag-1", token=FIXED_TOKEN)]
        assert transport.pair_start_calls == [False, True]

    def test_pending_is_removed_only_after_identity_is_read_back(self) -> None:
        class VerifyingStore(FakeStore):
            def delete_secret(self, name: str) -> None:
                if name == _K_PENDING_PAIRING:
                    identity = json.loads(self.get_secret(_K_IDENTITY) or "")
                    assert identity["agent_id"] == "ag-1"
                    assert identity["token"] == FIXED_TOKEN
                super().delete_secret(name)

        store = VerifyingStore()

        make_agent(
            store=store,
            transport=FakePairTransport([{"claimed": True}]),
        ).ensure_paired(display=lambda _line: None)

        assert store.get_secret(_K_PENDING_PAIRING) is None

    def test_duplicate_refresh_requests_rotate_once_and_continue_pairing(self) -> None:
        class RefreshTransport:
            def __init__(self) -> None:
                self.poll_started = threading.Event()
                self.release_first_poll = threading.Event()
                self.refresh_calls: list[tuple[str, str, bool]] = []

            def pair_start(
                self, token_hash: str, agent_version: str, *, refresh: bool = False
            ) -> dict[str, Any]:
                self.refresh_calls.append((token_hash, agent_version, refresh))
                return {
                    "agent_id": "ag-1",
                    "expires_at": "2026-05-29T14:10:00+00:00",
                }

            def pair_poll(self, _token_hash: str) -> dict[str, Any]:
                if not self.refresh_calls:
                    self.poll_started.set()
                    assert self.release_first_poll.wait(timeout=2)
                    return {"claimed": False}
                return {"claimed": True}

        # The persisted blob predates PM-481 and still carries a pairing_code —
        # the decoder must tolerate (and ignore) it while resuming the attempt.
        store = FakeStore(
            {
                _K_PENDING_PAIRING: json.dumps(
                    {
                        "version": 2,
                        "token": FIXED_TOKEN,
                        "token_hash": FIXED_TOKEN_HASH,
                        "agent_id": "ag-1",
                        "pairing_code": "OLD23456",
                        "expires_at": "2026-05-29T14:10:00+00:00",
                    }
                )
            }
        )
        transport = RefreshTransport()
        runtime = RuntimeState()
        displayed: list[str] = []
        agent = make_agent(
            store=store,
            transport=transport,
            runtime=runtime,
            pair_poll_interval_s=0,
        )
        result: list[Identity] = []
        failure: list[BaseException] = []

        def pair() -> None:
            try:
                result.append(agent.ensure_paired(display=displayed.append))
            except BaseException as exc:  # pragma: no cover - asserted below
                failure.append(exc)

        worker = threading.Thread(target=pair)
        worker.start()
        assert transport.poll_started.wait(timeout=2)

        assert agent.request_new_pairing_code() is True
        assert agent.request_new_pairing_code() is True
        assert runtime.snapshot()["pairing_refreshing"] is True
        transport.release_first_poll.set()
        worker.join(timeout=2)

        assert not worker.is_alive()
        assert failure == []
        assert result == [Identity(agent_id="ag-1", token=FIXED_TOKEN)]
        assert transport.refresh_calls == [(FIXED_TOKEN_HASH, "0.1.0", True)]
        # The resumed attempt showed the claim URL once, and the refresh
        # re-published it after re-arming the expiry.
        claim_url = "https://cloud.test/camera/connect?pair=ag-1"
        assert [line for line in displayed if claim_url in line] == [
            f"ProcureMate setup link: {claim_url}",
            f"ProcureMate setup link: {claim_url}",
        ]
        assert runtime.snapshot()["pairing_refreshing"] is False
        assert runtime.snapshot()["paired"] is True


# ---------------------------------------------------------------------------
# run_cycle
# ---------------------------------------------------------------------------


class TestRunCycle:
    def test_reports_discovery_flushes_and_heartbeats(self) -> None:
        store = FakeStore()
        transport = FakeCycleTransport()
        cams = [fake_camera("10.0.0.5", "AA:BB"), fake_camera("10.0.0.6", "CC:DD")]
        agent = make_agent(store=store, transport=transport, discover=lambda: cams)

        summary = agent.run_cycle(Identity(agent_id="ag-1", token="tok"))

        assert summary == CycleSummary(discovered=2)
        assert len(transport.report_discovered_calls) == 1
        reported = transport.report_discovered_calls[0]["cameras"]
        assert len(reported) == 2
        assert transport.flush_calls == 1
        assert len(transport.heartbeat_calls) == 1

    def test_reported_cameras_carry_no_rtsp_or_url_field(self) -> None:
        store = FakeStore()
        transport = FakeCycleTransport()
        cams = [fake_camera("10.0.0.5", "02:00:00:00:00:01")]
        agent = make_agent(store=store, transport=transport, discover=lambda: cams)

        agent.run_cycle(Identity(agent_id="ag-1", token="tok"))

        reported = transport.report_discovered_calls[0]["cameras"][0]
        assert reported["agent_identity"] == "mac:02:00:00:00:00:01"
        assert reported["mac_address"] == "02:00:00:00:00:01"
        assert reported["ip_address"] == "10.0.0.5"
        assert reported["brand"] == "Acme"
        # No rtsp / stream-url leakage in the discovery report
        for key, value in reported.items():
            assert "rtsp" not in key.lower()
            if isinstance(value, str):
                assert "rtsp://" not in value.lower()

    def test_discovery_failure_does_not_abort_cycle(self) -> None:
        store = FakeStore()
        transport = FakeCycleTransport()

        def boom() -> list[Any]:
            raise RuntimeError("discovery exploded")

        agent = make_agent(store=store, transport=transport, discover=boom)

        summary = agent.run_cycle(Identity(agent_id="ag-1", token="tok"))

        # discovery failed, but flush + heartbeat still ran
        assert summary.discovered == 0
        assert transport.report_discovered_calls == []
        assert transport.flush_calls == 1
        assert len(transport.heartbeat_calls) == 1

    def test_successful_heartbeat_reports_and_acknowledges_durable_drops(self) -> None:
        runtime = RuntimeState()
        transport = FakeCycleTransport(
            dropped_total=9, dropped_since_report=3, parked={"plan_required": 2}
        )
        agent = make_agent(
            store=FakeStore(),
            transport=transport,
            runtime=runtime,
        )

        agent.run_cycle(Identity(agent_id="ag-1", token="tok"))

        assert transport.heartbeat_calls == [
            {
                "agent_version": "0.1.0",
                "status": "online",
                "camera_ids": [],
                "active_camera_ids": [],
                "failed_camera_ids": [],
                "login_rejected_camera_ids": [],
                "camera_resume_markers": {},
                "dropped_results_total": 9,
                "dropped_results_since_report": 3,
                "silent_losses": {
                    cause: {"since_report": 0, "total": 0} for cause in SILENT_LOSS_CAUSES
                },
                "questions_by_cause": {
                    cause: {"since_report": 0, "total": 0} for cause in QUESTION_CAUSES
                },
                # No readiness check has confirmed cloud recognition here.
                "recognition_ready": False,
                # Still starting: not reading, and nothing to explain yet.
                "recognition_fault": None,
                "parked_results": {"plan_required": 2},
                "camera_counters": {},
                "queued_results": 0,
                "run_id": agent._run_id,
                "run_started_at": "2026-05-29T14:00:00+00:00",
                "previous_exit": None,
            }
        ]
        assert transport.acknowledged_drops == [3]
        assert runtime.snapshot()["dropped_results_total"] == 9
        assert runtime.snapshot()["dropped_results_since_report"] == 0

    def test_heartbeat_reports_silent_losses_and_clears_them_only_once_accepted(self) -> None:
        losses = LossCounters(SILENT_LOSS_CAUSES)
        losses.add("held_to_lens", 2)
        losses.add("results_rejected_4xx")
        transport = FakeCycleTransport(heartbeat_success=False)
        agent = make_agent(store=FakeStore(), transport=transport, silent_losses=losses)
        identity = Identity(agent_id="ag-1", token="tok")

        agent.run_cycle(identity)
        refused = transport.heartbeat_calls[-1]["silent_losses"]
        assert set(refused) == set(SILENT_LOSS_CAUSES)
        assert refused["held_to_lens"] == {"since_report": 2, "total": 2}
        assert refused["results_rejected_4xx"] == {"since_report": 1, "total": 1}
        assert refused["empty_reply"] == {"since_report": 0, "total": 0}

        transport.heartbeat_success = True
        agent.run_cycle(identity)  # counts in a refused heartbeat are sent again
        assert transport.heartbeat_calls[-1]["silent_losses"]["held_to_lens"] == {
            "since_report": 2,
            "total": 2,
        }
        losses.add("held_to_lens")
        agent.run_cycle(identity)
        accepted = transport.heartbeat_calls[-1]["silent_losses"]
        assert accepted["held_to_lens"] == {"since_report": 1, "total": 3}
        assert accepted["results_rejected_4xx"] == {"since_report": 0, "total": 1}

    def test_heartbeat_reports_question_causes_and_clears_them_only_once_accepted(self) -> None:
        questions = LossCounters(QUESTION_CAUSES)
        questions.add("read_failed", 2)
        transport = FakeCycleTransport(heartbeat_success=False)
        agent = make_agent(store=FakeStore(), transport=transport, questions_by_cause=questions)
        identity = Identity(agent_id="ag-1", token="tok")

        agent.run_cycle(identity)
        refused = transport.heartbeat_calls[-1]["questions_by_cause"]
        assert set(refused) == set(QUESTION_CAUSES)
        assert refused["read_failed"] == {"since_report": 2, "total": 2}
        assert refused["queue_full"] == {"since_report": 0, "total": 0}

        transport.heartbeat_success = True
        agent.run_cycle(identity)  # counts in a refused heartbeat are sent again
        assert transport.heartbeat_calls[-1]["questions_by_cause"]["read_failed"] == {
            "since_report": 2,
            "total": 2,
        }
        questions.add("tied_arms")
        agent.run_cycle(identity)
        accepted = transport.heartbeat_calls[-1]["questions_by_cause"]
        assert accepted["read_failed"] == {"since_report": 0, "total": 2}
        assert accepted["tied_arms"] == {"since_report": 1, "total": 1}

    def test_camera_recognition_counts_into_the_heartbeat_counters(self) -> None:
        losses = LossCounters(SILENT_LOSS_CAUSES)
        questions = LossCounters(QUESTION_CAUSES)
        agent = make_agent(
            store=FakeStore(),
            transport=FakeCycleTransport(),
            silent_losses=losses,
            questions_by_cause=questions,
        )
        assert agent._recognition_manager._silent_losses is losses  # noqa: SLF001
        assert agent._recognition_manager._questions_by_cause is questions  # noqa: SLF001

    def test_heartbeat_reports_locally_connected_camera_ids_after_relink(self) -> None:
        transport = FakeCycleTransport()
        connected = FakeConnectedStore(
            [
                ConnectedCamera(
                    camera_id="11111111-1111-4111-8111-111111111111",
                    mac="AA:BB:CC:DD:EE:01",
                ),
                ConnectedCamera(
                    camera_id="22222222-2222-4222-8222-222222222222",
                    mac="AA:BB:CC:DD:EE:02",
                ),
            ]
        )
        agent = make_agent(
            store=FakeStore(),
            transport=transport,
            connected_store=connected,
        )

        agent.run_cycle(Identity(agent_id="ag-new", token="tok-new"))

        assert transport.heartbeat_calls[0]["camera_ids"] == [
            "11111111-1111-4111-8111-111111111111",
            "22222222-2222-4222-8222-222222222222",
        ]
        assert transport.heartbeat_calls[0]["active_camera_ids"] == []

    def test_heartbeat_reports_only_cameras_with_recent_successful_frames_as_active(self) -> None:
        transport = FakeCycleTransport()
        connected = FakeConnectedStore(
            [
                ConnectedCamera(
                    camera_id="11111111-1111-4111-8111-111111111111", mac=None, ip="10.0.0.4"
                )
            ]
        )
        agent = make_agent(store=FakeStore(), transport=transport, connected_store=connected)
        agent._event_monitor_manager.heartbeat_capture_health = lambda **_kw: (  # type: ignore[method-assign]
            CaptureHealthSnapshot(
                ["11111111-1111-4111-8111-111111111111"],
                [],
                {},
                [],
            )
        )

        agent.run_cycle(Identity(agent_id="ag-1", token="tok"))

        assert transport.heartbeat_calls[0]["active_camera_ids"] == [
            "11111111-1111-4111-8111-111111111111"
        ]

    def test_heartbeat_reports_disjoint_health_from_one_snapshot_in_connected_scope(self) -> None:
        transport = FakeCycleTransport()
        connected = FakeConnectedStore(
            [
                ConnectedCamera(camera_id="live", mac=None, ip="10.0.0.1"),
                ConnectedCamera(camera_id="failed", mac=None, ip="10.0.0.2"),
                ConnectedCamera(camera_id="starting", mac=None, ip="10.0.0.3"),
            ]
        )
        agent = make_agent(store=FakeStore(), transport=transport, connected_store=connected)
        snapshots = iter(
            [
                CaptureHealthSnapshot(
                    ["live", "unowned-live"],
                    ["failed", "unowned-failed"],
                    {"live": "resume-1", "failed": "resume-2", "unowned-live": "resume-3"},
                    ["failed", "unowned-failed", "live", "starting"],
                ),
                CaptureHealthSnapshot(
                    ["failed"],
                    ["live"],
                    {"failed": "resume-2", "live": "resume-1"},
                    [],
                ),
            ]
        )
        snapshot_calls: list[bool] = []
        connected_reads: list[bool] = []
        original_all = connected.all

        def read_connected() -> list[ConnectedCamera]:
            connected_reads.append(True)
            return original_all()

        def snapshot() -> CaptureHealthSnapshot:
            snapshot_calls.append(True)
            return next(snapshots)

        connected.all = read_connected  # type: ignore[method-assign]
        agent._event_monitor_manager.heartbeat_capture_health = snapshot  # type: ignore[method-assign]
        agent._send_heartbeat(transport)
        agent._send_heartbeat(transport)

        assert len(snapshot_calls) == len(connected_reads) == 2
        assert [call["active_camera_ids"] for call in transport.heartbeat_calls] == [
            ["live"],
            ["failed"],
        ]
        assert [call["failed_camera_ids"] for call in transport.heartbeat_calls] == [
            ["failed"],
            ["live"],
        ]
        assert [call["login_rejected_camera_ids"] for call in transport.heartbeat_calls] == [
            ["failed"],
            [],
        ]
        assert [call["camera_resume_markers"] for call in transport.heartbeat_calls] == [
            {"live": "resume-1", "failed": "resume-2"},
            {"failed": "resume-2", "live": "resume-1"},
        ]
        for call in transport.heartbeat_calls:
            assert call["camera_ids"] == ["live", "failed", "starting"]
            assert not set(call["active_camera_ids"]) & set(call["failed_camera_ids"])
            assert set(call["login_rejected_camera_ids"]) <= set(call["failed_camera_ids"])

    def test_failed_heartbeat_preserves_unreported_drops(self) -> None:
        runtime = RuntimeState()
        transport = FakeCycleTransport(
            dropped_total=9,
            dropped_since_report=3,
            heartbeat_success=False,
        )
        agent = make_agent(
            store=FakeStore(),
            transport=transport,
            runtime=runtime,
        )

        agent.run_cycle(Identity(agent_id="ag-1", token="tok"))

        assert transport.acknowledged_drops == []
        assert runtime.snapshot()["dropped_results_since_report"] == 3

    def test_reports_the_brand_and_model_a_camera_login_read(self) -> None:
        """PM-545: discovery alone rarely names a camera. Once someone signs in to
        it, the cloud row learns what the login read, so the Cameras page can tell
        the Tapo apart from the other unassigned cameras."""
        runtime = RuntimeState()
        transport = FakeCycleTransport()
        cam = fake_camera("10.0.0.7", "02:00:00:00:00:07")
        cam.manufacturer = None
        cam.model = None
        runtime.set_discovered([cam])
        runtime.set_stream(
            camera_key(cam),
            SimpleNamespace(manufacturer="TP-Link", model="Tapo C200"),
            "u",
            "p",
        )
        agent = make_agent(
            store=FakeStore(), transport=transport, discover=lambda: [cam], runtime=runtime
        )

        agent.run_cycle(Identity(agent_id="ag-1", token="tok"))

        reported = transport.report_discovered_calls[0]["cameras"][0]
        assert (reported["brand"], reported["model"]) == ("TP-Link", "Tapo C200")


# ---------------------------------------------------------------------------
# _to_report — source + discovery_method mapping
# ---------------------------------------------------------------------------


class TestToReport:
    def test_reports_stable_epr_identity_without_leaking_epr_into_mac(self) -> None:
        camera = DiscoveredCamera(
            ip="10.0.0.5",
            mac="URN:UUID:CAMERA-1",
            onvif_epr="URN:UUID:CAMERA-1",
            method=DiscoveryMethod.ONVIF,
        )

        report = Agent._to_report(camera)

        assert report["agent_identity"] == "onvif:urn:uuid:camera-1"
        assert report["mac_address"] is None

    def test_source_field_emitted(self) -> None:
        report = Agent._to_report(fake_camera("10.0.0.5", "AA:BB"))
        assert report["source"] == "camera"

    def test_onvif_and_subnet_methods_pass_through(self) -> None:
        onvif = Agent._to_report(fake_camera("10.0.0.5", "AA:BB", DiscoveryMethod.ONVIF))
        subnet = Agent._to_report(fake_camera("10.0.0.6", "CC:DD", DiscoveryMethod.SUBNET))
        assert onvif["discovery_method"] == "onvif"
        assert subnet["discovery_method"] == "subnet"

    def test_disallowed_methods_omitted(self) -> None:
        for m in (
            DiscoveryMethod.MDNS,
            DiscoveryMethod.SSDP,
            DiscoveryMethod.USB,
            DiscoveryMethod.NVR,
        ):
            report = Agent._to_report(fake_camera("10.0.0.5", "AA:BB", m))
            assert report["discovery_method"] is None

    def test_known_hardware_outranks_the_discovery_observation(self) -> None:
        camera = fake_camera("10.0.0.5", "AA:BB")
        camera.manufacturer = None
        camera.model = None

        report = Agent._to_report(camera, ("TP-Link", "Tapo C200"))

        assert (report["brand"], report["model"]) == ("TP-Link", "Tapo C200")

    def test_device_text_the_cloud_would_reject_is_dropped_not_sent(self) -> None:
        # discoveredCameraSchema caps brand/model at 120 characters and rejects the
        # WHOLE report past it, so one camera's odd scope text cannot cost the rest.
        for brand, model in (("x" * 121, "Cam100"), ("Acme\nInc", "C\u0000200")):
            camera = fake_camera("10.0.0.5", "AA:BB")
            camera.manufacturer = brand
            camera.model = model

            report = Agent._to_report(camera)

            assert report["brand"] is None
        assert Agent._to_report(camera)["model"] is None
        camera.manufacturer = "  Acme  "
        assert Agent._to_report(camera)["brand"] == "Acme"


# ---------------------------------------------------------------------------
# run_cycle — reconciling connected cameras and re-resolving their streams
# ---------------------------------------------------------------------------


class TestRunCycleReconciliation:
    @pytest.mark.parametrize(
        ("previous_identity", "previous_epr"),
        [
            ("onvif:urn:uuid:camera-1", "urn:uuid:camera-1"),
        ],
        ids=["onvif-to-mac"],
    )
    def test_identity_promotion_migrates_prior_canonical_credentials(
        self, previous_identity: str, previous_epr: str | None
    ) -> None:
        current_identity = "mac:AA:BB:CC:DD:EE:FE"
        store = FakeStore()
        store.camera_creds[previous_identity] = {"username": "u", "password": "p"}
        transport = FakeCycleTransport()
        connected = FakeConnectedStore(
            [
                ConnectedCamera(
                    camera_id="cloud-cam-1",
                    identity_key=previous_identity,
                    mac=None,
                    onvif_epr=previous_epr,
                    ip="10.0.0.8",
                    onvif_xaddr="http://10.0.0.8/onvif/device_service",
                )
            ]
        )
        current = DiscoveredCamera(
            ip="10.0.0.8",
            mac="AA:BB:CC:DD:EE:FE",
            onvif_epr=previous_epr,
            onvif_xaddr="http://10.0.0.8/onvif/device_service",
            method=DiscoveryMethod.ONVIF,
        )
        resolve_calls: list[tuple[str, str, str]] = []
        agent = make_agent(
            store=store,
            transport=transport,
            discover=lambda: [current],
            connected_store=connected,
            resolve_stream=lambda xaddr, user, pwd: (
                resolve_calls.append((xaddr, user, pwd))
                or SimpleNamespace(video_reference="rtsp://camera/sub")
            ),
        )

        agent.run_cycle(Identity(agent_id="ag-1", token="tok"))
        # The credential read happens when a monitor resolves its stream. Call
        # that seam directly rather than racing the monitor's own thread.
        assert agent._resolve_stream_for_monitor("cloud-cam-1") is not None  # noqa: SLF001

        assert resolve_calls == [("http://10.0.0.8/onvif/device_service", "u", "p")]
        assert store.camera_creds[current_identity] == {
            "username": "u",
            "password": "p",
        }
        assert previous_identity not in store.camera_creds
        lookup_identity, aliases = store.credential_lookups[0]
        assert lookup_identity == current_identity
        assert previous_identity in aliases

    def test_reconciles_dhcp_change_before_monitoring_and_persists_it(self) -> None:
        identity = "mac:AA:BB:CC:DD:EE:FE"
        store = FakeStore()
        store.camera_creds[identity] = {"username": "u", "password": "p"}
        transport = FakeCycleTransport()
        connected = FakeConnectedStore(
            [
                ConnectedCamera(
                    camera_id="cloud-cam-1",
                    identity_key=identity,
                    mac="AA:BB:CC:DD:EE:FE",
                    onvif_epr="urn:uuid:camera-1",
                    ip="10.0.0.8",
                    onvif_xaddr="http://camera-old.local/onvif/device_service",
                )
            ]
        )
        current = DiscoveredCamera(
            ip="10.0.0.9",
            mac="AA:BB:CC:DD:EE:FE",
            onvif_epr="urn:uuid:camera-1",
            onvif_xaddr="http://camera-new.local/onvif/device_service",
            method=DiscoveryMethod.ONVIF,
        )
        resolve_calls: list[tuple[str, str, str]] = []

        agent = make_agent(
            store=store,
            transport=transport,
            discover=lambda: [current],
            connected_store=connected,
            resolve_stream=lambda xaddr, user, pwd: (
                resolve_calls.append((xaddr, user, pwd))
                or SimpleNamespace(video_reference="rtsp://camera/sub")
            ),
        )

        agent.run_cycle(Identity(agent_id="ag-1", token="tok"))
        assert agent._resolve_stream_for_monitor("cloud-cam-1") is not None  # noqa: SLF001

        assert resolve_calls == [("http://camera-new.local/onvif/device_service", "u", "p")]
        persisted = connected.get("cloud-cam-1")
        assert persisted is not None
        assert persisted.ip == "10.0.0.9"
        assert persisted.onvif_xaddr == "http://camera-new.local/onvif/device_service"
        assert store.credential_lookups[-1:] == [
            (
                identity,
                [
                    "onvif:urn:uuid:camera-1",
                    "ip:10.0.0.9",
                    "ip:10.0.0.8",
                    "AA:BB:CC:DD:EE:FE",
                    "10.0.0.9",
                    "10.0.0.8",
                    "camera-new.local",
                    "camera-old.local",
                ],
            )
        ]

    @pytest.mark.parametrize("address_change", ["ip", "service"])
    def test_discovery_miss_keeps_saved_onvif_until_address_changes(
        self,
        monkeypatch: pytest.MonkeyPatch,
        address_change: str,
    ) -> None:
        identity = "mac:AA:BB:CC:DD:EE:FE"
        xaddr = "http://10.0.0.8/onvif/device_service"
        store = FakeStore()
        store.camera_creds[identity] = {"username": "u", "password": "p"}
        connected = FakeConnectedStore(
            [
                ConnectedCamera(
                    camera_id="cloud-cam-1",
                    identity_key=identity,
                    mac="AA:BB:CC:DD:EE:FE",
                    ip="10.0.0.8",
                    onvif_xaddr=xaddr,
                ),
            ]
        )
        current = DiscoveredCamera(
            ip="10.0.0.8",
            mac="AA:BB:CC:DD:EE:FE",
            method=DiscoveryMethod.SUBNET,
        )
        agent = make_agent(
            store=store,
            transport=FakeCycleTransport(),
            discover=lambda: [current],
            connected_store=connected,
        )
        interrupts: list[set[str]] = []
        monkeypatch.setattr(agent._event_monitor_manager, "interrupt", interrupts.append)
        monkeypatch.setattr(agent._event_monitor_manager, "sync", lambda _targets: None)
        ident = Identity(agent_id="ag-1", token="tok")

        agent.run_cycle(ident)
        saved = connected.get("cloud-cam-1")
        assert saved is not None and saved.onvif_xaddr == xaddr
        assert interrupts == []

        current = current.model_copy(
            update={
                "onvif_xaddr": xaddr,
                "method": DiscoveryMethod.ONVIF,
            }
        )
        agent.run_cycle(ident)
        assert interrupts == []

        updated = (
            {"ip": "10.0.0.9", "onvif_xaddr": None}
            if address_change == "ip"
            else {"onvif_xaddr": "http://10.0.0.8:8080/onvif/device_service"}
        )
        current = current.model_copy(update=updated)
        agent.run_cycle(ident)
        saved = connected.get("cloud-cam-1")
        assert saved is not None and saved.onvif_xaddr == updated["onvif_xaddr"]
        assert saved.ip == current.ip
        assert interrupts == [{"cloud-cam-1"}]

    def test_an_unusable_monitoring_box_skips_only_its_own_camera(self) -> None:
        """Defense in depth. ConnectedCamera already validates persisted boxes,
        so this guards any future caller that reaches the sync unvalidated."""

        synced: list[list[Any]] = []
        agent = make_agent(
            store=FakeStore(),
            transport=FakeCycleTransport(),
            connected_store=FakeConnectedStore([]),
        )
        agent._connected_store = SimpleNamespace(  # noqa: SLF001 — bypass validation
            all=lambda: [
                SimpleNamespace(
                    camera_id="unknown-key-cam",
                    monitoring_access_expires_at=None,
                    monitoring_box={"x": 0.1, "y": 0.1, "w": 0.5, "height": 0.5},
                ),
                SimpleNamespace(
                    camera_id="zero-area-cam",
                    monitoring_access_expires_at=None,
                    monitoring_box={"x": 0.0, "y": 0.0, "width": 0.0, "height": 0.5},
                ),
                SimpleNamespace(
                    camera_id="good-cam",
                    monitoring_access_expires_at=None,
                    monitoring_box={"x": 0.1, "y": 0.1, "width": 0.5, "height": 0.5},
                ),
            ]
        )
        agent._event_monitor_manager = SimpleNamespace(  # noqa: SLF001 — seam under test
            sync=lambda targets: synced.append(list(targets)),
            stop=lambda: None,
        )

        agent._apply_reassociations(FakeCycleTransport(), "ag-1")  # noqa: SLF001
        agent._sync_event_monitors()  # noqa: SLF001

        assert [target.camera_id for target in synced[0]] == ["good-cam"]

    def test_reconcile_failure_does_not_stop_event_monitors_from_starting(self) -> None:
        """These shared a try block, so any transient reconcile error left every
        camera dark while the heartbeat kept reporting the helper online."""

        synced: list[list[Any]] = []
        agent = make_agent(
            store=FakeStore(),
            transport=FakeCycleTransport(),
            connected_store=FakeConnectedStore([]),
        )

        def explode(_cams: Any) -> None:
            raise RuntimeError("keychain unavailable")

        agent._reconcile_connected = explode  # type: ignore[method-assign]  # noqa: SLF001
        agent._event_monitor_manager = SimpleNamespace(  # noqa: SLF001
            sync=lambda targets: synced.append(list(targets)),
            stop=lambda: None,
        )

        agent.run_cycle(Identity(agent_id="ag-1", token="tok"))

        assert synced, "monitors must still sync when reconciliation fails"

    def test_persisted_8554_port_is_used_after_restart(self) -> None:
        connected = FakeConnectedStore(
            [
                ConnectedCamera(
                    camera_id="cloud-cam-8554",
                    mac=None,
                    ip="10.0.0.8",
                    rtsp_port=8554,
                    rtsp_scheme="rtsps",
                    rtsp_path="/cam/realmonitor?channel=1&subtype=1",
                )
            ]
        )
        probed: list[str] = []

        class Cap:
            def __init__(self, ref: str) -> None:
                self.ref = ref

            def isOpened(self) -> bool:  # noqa: N802
                return (
                    self.ref.startswith("rtsps://")
                    and ":8554/" in self.ref
                    and "?channel=1&subtype=1" in self.ref
                )

            def read(self) -> tuple[bool, object | None]:
                return (True, object()) if self.isOpened() else (False, None)

            def release(self) -> None:
                return

        def capture_factory(ref: str) -> Cap:
            probed.append(ref)
            return Cap(ref)

        agent = make_agent(
            store=FakeStore(),
            transport=FakeCycleTransport(),
            connected_store=connected,
            capture_factory=capture_factory,
        )

        resolved = agent._resolve_connected_stream(connected.all()[0])  # noqa: SLF001

        assert resolved is not None
        # The persisted scheme/port/path is dialled first and works, so there is
        # exactly one probe — no re-walking the recovery path list on restart.
        assert probed == ["rtsps://10.0.0.8:8554/cam/realmonitor?channel=1&subtype=1"]

    def test_a_confirmed_camera_login_ends_refusal_waits_and_retries_now(self) -> None:
        """PM-573: a refused login waits minutes; a proven one must not."""
        calls: list[str] = []
        agent = make_agent(store=FakeStore(), transport=FakeCycleTransport())
        agent._event_monitor_manager = SimpleNamespace(  # noqa: SLF001
            clear_login_refusals=lambda ids: calls.append(("clear", set(ids))),
            retry_failed=lambda: calls.append("retry"),
        )

        agent.camera_login_confirmed({"cam-1"})

        assert calls == [("clear", {"cam-1"}), "retry"]
        assert agent._event_ready.is_set()  # noqa: SLF001 — the cycle resyncs monitors

    def test_agent_restores_refusals_and_setup_clears_the_persisted_deadline(
        self,
        tmp_path: Path,
    ) -> None:
        import time

        path = tmp_path / "camera-login-refusals.json"
        path.write_text(json.dumps({"cam-1": time.time() + 600, "cam-2": time.time() + 600}))
        agent = make_agent(
            store=FakeStore(),
            transport=FakeCycleTransport(),
            login_refusals_path=path,
            monotonic=lambda: 0.0,
        )
        manager = agent._event_monitor_manager
        assert 590 < manager._login_retry_in("cam-1") <= 600
        agent.camera_login_confirmed({"cam-1"})
        assert manager._login_retry_in("cam-1") == 0
        assert set(json.loads(path.read_text())) == {"cam-2"}

    def test_a_rejected_saved_login_stops_after_one_confirming_open(self, tmp_path: Path) -> None:
        """PM-573: recovery used to open every vendor path with a login the
        camera had refused, ~29 attempts per cycle, keeping it locked."""
        from procuremate_agent.cameras.rtsp_login import LoginCheck
        from procuremate_agent.cameras.rtsp_probe import CameraLoginRejected

        saved = ConnectedCamera(
            camera_id="tapo-c110",
            mac=None,
            ip="10.0.0.8",
            rtsp_port=554,
            rtsp_scheme="rtsp",
            rtsp_path="/stream2",
        )
        connected = ConnectedCameraStore(tmp_path / "connected-cameras.json")
        connected.upsert(saved)
        probed: list[str] = []
        checked: list[str] = []

        class Cap:
            def isOpened(self) -> bool:  # noqa: N802
                return True

            def read(self) -> tuple[bool, object | None]:
                return False, None

            def release(self) -> None:
                return

        def capture_factory(ref: str) -> Cap:
            probed.append(ref)
            return Cap()

        def rejected(_host: str, _port: int, _user: str, _password: str, path: str) -> Any:
            checked.append(path)
            return LoginCheck.REJECTED

        agent = make_agent(
            store=FakeStore(),
            transport=FakeCycleTransport(),
            connected_store=connected,
            capture_factory=capture_factory,
            rtsp_login_check=rejected,
        )

        with pytest.raises(CameraLoginRejected):
            agent._resolve_connected_stream(saved)  # noqa: SLF001

        assert checked == ["/stream2"]
        assert [ref.rsplit(":554", 1)[-1] for ref in probed] == ["/stream2"]
        assert ConnectedCameraStore(tmp_path / "connected-cameras.json").get("tapo-c110") == saved

    @pytest.mark.parametrize("saved_path", ["/stream1", "/stream2"])
    @pytest.mark.parametrize("onvif_xaddr", [None, "http://10.0.0.8/onvif/device_service"])
    def test_recovery_keeps_chosen_stream_through_failure_retry_and_restart(
        self, tmp_path: Path, saved_path: str, onvif_xaddr: str | None
    ) -> None:
        original = ConnectedCamera(
            camera_id="tapo-c120",
            mac=None,
            ip="10.0.0.8",
            onvif_xaddr=onvif_xaddr,
            rtsp_port=554,
            rtsp_scheme="rtsp",
            rtsp_path=saved_path,
        )
        connected_path = tmp_path / "connected-cameras.json"
        connected = ConnectedCameraStore(connected_path)
        connected.upsert(original)
        probed: list[str] = []
        reselected: list[bool] = []
        saved_available = False

        def resolve_onvif(*_args: Any) -> SimpleNamespace:
            reselected.append(True)
            return SimpleNamespace(video_reference="rtsp://10.0.0.8:554/stream1")

        class Cap:
            def __init__(self, ref: str) -> None:
                self.ref = ref

            def isOpened(self) -> bool:  # noqa: N802
                return True

            def read(self) -> tuple[bool, object | None]:
                # The sibling stream works throughout; only the selected one
                # suffers a transient failure, then becomes available again.
                available = saved_available or not self.ref.endswith(saved_path)
                return (True, object()) if available else (False, None)

            def release(self) -> None:
                return

        def capture_factory(ref: str) -> Cap:
            probed.append(ref)
            return Cap(ref)

        agent = make_agent(
            store=FakeStore(),
            transport=FakeCycleTransport(),
            connected_store=connected,
            capture_factory=capture_factory,
            resolve_stream=resolve_onvif,
        )

        assert agent._resolve_connected_stream(original) is None  # noqa: SLF001
        assert probed == [f"rtsp://10.0.0.8:554{saved_path}"]
        assert ConnectedCameraStore(connected_path).get("tapo-c120") == original

        saved_available = True
        resolved = agent._resolve_connected_stream(connected.get("tapo-c120"))  # noqa: SLF001
        assert resolved is not None
        assert resolved.video_reference.endswith(saved_path)

        # A new Helper starts from the same durable selection, not the sibling
        # that happened to answer during the previous connection attempt.
        restarted_store = ConnectedCameraStore(connected_path)
        restarted = make_agent(
            store=FakeStore(),
            transport=FakeCycleTransport(),
            connected_store=restarted_store,
            capture_factory=capture_factory,
            resolve_stream=resolve_onvif,
        )
        resolved = restarted._resolve_connected_stream(  # noqa: SLF001
            restarted_store.get("tapo-c120")
        )
        assert resolved is not None
        assert resolved.video_reference.endswith(saved_path)
        assert probed == [f"rtsp://10.0.0.8:554{saved_path}"] * 3
        assert reselected == []
        assert ConnectedCameraStore(connected_path).get("tapo-c120") == original

    @pytest.mark.parametrize("status", [401, 403, None])
    def test_wrapped_onvif_rejection_uses_existing_monitor_login_backoff(self, status) -> None:
        from onvif.exceptions import ONVIFError
        from zeep.exceptions import Fault, TransportError

        from procuremate_agent.cameras.rtsp_probe import CameraLoginRejected

        saved = ConnectedCamera(
            camera_id="onvif-camera",
            mac=None,
            ip="10.0.0.8",
            onvif_xaddr="http://10.0.0.8/onvif/device_service",
        )
        underlying = (
            TransportError("camera detail", status_code=status)
            if status is not None
            else Fault("camera detail", code="ter:NotAuthorized")
        )

        def resolve(*_args):
            raise ONVIFError(underlying)

        def unexpected(*_args):
            pytest.fail("definitive ONVIF rejection must stop before RTSP")

        agent = make_agent(
            store=FakeStore(),
            transport=FakeCycleTransport(),
            resolve_stream=resolve,
            capture_factory=unexpected,
            rtsp_login_check=unexpected,
        )
        with pytest.raises(CameraLoginRejected, match="camera rejected this login"):
            agent._resolve_connected_stream(saved)

    def test_reconciled_connected_camera_is_restored_in_runtime_ui(self) -> None:
        runtime = RuntimeState()
        discovered = fake_camera("10.0.0.99", "AA:BB:CC:DD:EE:FF")
        connected = FakeConnectedStore(
            [
                ConnectedCamera(
                    camera_id="cloud-cam-1",
                    mac="AA:BB:CC:DD:EE:FF",
                    ip="10.0.0.2",
                )
            ]
        )
        agent = make_agent(
            store=FakeStore(),
            transport=FakeCycleTransport(),
            connected_store=connected,
            discover=lambda: [discovered],
            runtime=runtime,
        )

        agent.run_cycle(Identity(agent_id="ag-1", token="tok"))

        camera = runtime.snapshot()["cameras"][0]
        assert camera["ip"] == "10.0.0.99"
        assert camera["connected"] is True


class TestWatchStatePublishing:
    """The window shows what each camera is actually doing, from the runtime's
    own signals — never "Connected" from a saved login alone (#614)."""

    BOX = {"x": 0.1, "y": 0.1, "width": 0.5, "height": 0.5}

    @staticmethod
    def _agent(
        *,
        box: dict[str, float] | None,
        config: list[dict[str, Any]] | None,
        active: list[str] | None = None,
        failing: list[str] | None = None,
    ) -> tuple[Agent, RuntimeState]:
        runtime = RuntimeState()
        connected = FakeConnectedStore(
            [
                ConnectedCamera(
                    camera_id="cloud-cam-1",
                    mac="AA:BB:CC:DD:EE:FF",
                    ip="10.0.0.2",
                    monitoring_box=box,
                )
            ]
        )
        agent = make_agent(
            store=FakeStore(),
            transport=FakeCycleTransport(camera_config=config),
            connected_store=connected,
            discover=lambda: [fake_camera("10.0.0.2", "AA:BB:CC:DD:EE:FF")],
            runtime=runtime,
        )
        manager = agent._event_monitor_manager  # noqa: SLF001
        manager.heartbeat_capture_health = lambda **_kw: CaptureHealthSnapshot(  # type: ignore[method-assign]
            list(active or []),
            list(failing or []),
            {},
            [],
        )
        return agent, runtime

    @staticmethod
    def _watch_state(runtime: RuntimeState) -> str | None:
        (camera,) = runtime.snapshot()["cameras"]
        assert camera["connected"] is True
        state = camera["watch_state"]
        assert state is None or isinstance(state, str)
        return state

    def test_a_camera_with_a_recent_frame_is_watching(self) -> None:
        agent, runtime = self._agent(
            box=self.BOX,
            config=[{"camera_id": "cloud-cam-1", "monitoring_box": dict(self.BOX)}],
            active=["cloud-cam-1"],
        )
        agent.run_cycle(Identity(agent_id="ag-1", token="tok"))
        assert self._watch_state(runtime) == "watching"

    def test_a_camera_whose_capture_keeps_failing_has_no_stream(self) -> None:
        # The #614 log: "no RTSP path yielded a frame ... (29 tried)" for ten
        # hours, while the window said Connected.
        agent, runtime = self._agent(
            box=self.BOX,
            config=[{"camera_id": "cloud-cam-1", "monitoring_box": dict(self.BOX)}],
            failing=["cloud-cam-1"],
        )
        agent.run_cycle(Identity(agent_id="ag-1", token="tok"))
        assert self._watch_state(runtime) == "no_stream"

    def test_a_camera_the_cloud_lists_without_an_area_is_no_area(self) -> None:
        agent, runtime = self._agent(
            box=self.BOX,
            config=[{"camera_id": "cloud-cam-1", "monitoring_box": None}],
            active=["cloud-cam-1"],
        )
        agent.run_cycle(Identity(agent_id="ag-1", token="tok"))
        assert self._watch_state(runtime) == "no_area"

    def test_a_camera_the_cloud_does_not_list_is_not_enabled(self) -> None:
        agent, runtime = self._agent(box=self.BOX, config=[], active=["cloud-cam-1"])
        agent.run_cycle(Identity(agent_id="ag-1", token="tok"))
        assert self._watch_state(runtime) == "not_enabled"

    @pytest.mark.parametrize("enabled", [True, False])
    def test_cloud_area_sync_refreshes_setup_readiness_in_the_same_cycle(
        self, enabled: bool
    ) -> None:
        agent, runtime = self._agent(
            box=None if enabled else self.BOX,
            config=[{"camera_id": "cloud-cam-1", "monitoring_box": dict(self.BOX)}]
            if enabled
            else [],
        )
        agent.run_cycle(Identity(agent_id="ag-1", token="tok"))
        camera = runtime.snapshot()["cameras"][0]
        assert camera["connected"] is True
        assert camera["monitoring_configured"] is enabled

    def test_an_unreadable_config_keeps_yesterdays_monitoring_answer(self) -> None:
        # None = the read failed. A network hiccup must not relabel every
        # camera "Monitoring not enabled" (nor clear its area — same rule).
        agent, runtime = self._agent(box=self.BOX, config=None)
        agent.run_cycle(Identity(agent_id="ag-1", token="tok"))
        assert self._watch_state(runtime) == "starting"

        agent, runtime = self._agent(box=None, config=None)
        agent.run_cycle(Identity(agent_id="ag-1", token="tok"))
        assert self._watch_state(runtime) == "no_area"

    def test_the_heartbeat_refreshes_the_verdict_between_cycles(self) -> None:
        agent, runtime = self._agent(
            box=self.BOX,
            config=[{"camera_id": "cloud-cam-1", "monitoring_box": dict(self.BOX)}],
        )
        transport = FakeCycleTransport()
        agent.run_cycle(Identity(agent_id="ag-1", token="tok"))
        assert self._watch_state(runtime) == "starting"

        manager = agent._event_monitor_manager  # noqa: SLF001
        manager.heartbeat_capture_health = lambda **_kw: CaptureHealthSnapshot(  # type: ignore[method-assign]
            ["cloud-cam-1"], [], {}, []
        )
        agent._send_heartbeat(transport)  # noqa: SLF001

        assert self._watch_state(runtime) == "watching"
        # The cloud receives the same decoded-frame state as the local window.
        assert transport.heartbeat_calls[0]["active_camera_ids"] == ["cloud-cam-1"]
        assert transport.heartbeat_calls[0]["failed_camera_ids"] == []
        assert transport.heartbeat_calls[0]["camera_ids"] == ["cloud-cam-1"]

    def test_the_verdict_is_published_even_when_the_heartbeat_fails(self) -> None:
        agent, runtime = self._agent(
            box=self.BOX,
            config=[{"camera_id": "cloud-cam-1", "monitoring_box": dict(self.BOX)}],
            failing=["cloud-cam-1"],
        )
        agent.run_cycle(Identity(agent_id="ag-1", token="tok"))

        agent._send_heartbeat(FakeCycleTransport(heartbeat_success=False))  # noqa: SLF001

        assert self._watch_state(runtime) == "no_stream"

    def test_a_stale_heartbeat_generation_publishes_nothing(self) -> None:
        agent, runtime = self._agent(
            box=self.BOX,
            config=[{"camera_id": "cloud-cam-1", "monitoring_box": dict(self.BOX)}],
        )
        agent.run_cycle(Identity(agent_id="ag-1", token="tok"))
        manager = agent._event_monitor_manager  # noqa: SLF001
        manager.heartbeat_capture_health = lambda **_kw: CaptureHealthSnapshot(  # type: ignore[method-assign]
            ["cloud-cam-1"], [], {}, []
        )
        stop = threading.Event()
        stop.set()

        agent._send_heartbeat(FakeCycleTransport(), generation=99, stop=stop)  # noqa: SLF001

        assert self._watch_state(runtime) == "starting"


def _one_camera_store() -> FakeConnectedStore:
    return FakeConnectedStore(
        [ConnectedCamera(camera_id="cam-1", mac=None, onvif_xaddr="http://x/onvif")]
    )


class TestStreamFailureLogging:
    def test_stream_error_never_echoes_a_credentialed_url(
        self, caplog: pytest.LogCaptureFixture
    ) -> None:
        # ONVIF resolution carries the camera's login in the URL it dials, so a
        # failure from it must never be echoed — not even as `%s` of the
        # exception, which the redacting filter would not catch.
        leaky = "rtsp://secret@bad/sub"

        def boom(*a: Any, **k: Any) -> Any:
            raise ConnectionError(leaky)

        connected = _one_camera_store()
        agent = make_agent(
            store=FakeStore(),
            transport=FakeCycleTransport(),
            connected_store=connected,
            resolve_stream=boom,
        )
        with caplog.at_level(logging.DEBUG):
            # The camera has no validated RTSP fallback, so this is the whole
            # resolution attempt for it this cycle.
            assert agent._resolve_connected_stream(connected.all()[0]) is None  # noqa: SLF001

        assert leaky not in caplog.text
        assert "secret" not in caplog.text


# ---------------------------------------------------------------------------
# run_forever
# ---------------------------------------------------------------------------


class TestRunForever:
    def test_runs_exactly_max_cycles(self) -> None:
        store = FakeStore()
        transport = FakeCycleTransport()
        agent = make_agent(store=store, transport=transport, discover=lambda: [])

        agent.run_forever(
            Identity(agent_id="ag-1", token="tok"),
            cycle_interval_s=0.0,
            max_cycles=2,
        )

        # Two cycles → flush + heartbeat each ran twice.
        assert transport.flush_calls == 2
        assert len(transport.heartbeat_calls) == 2

    def test_cycle_wait_is_interrupted_by_shared_stop_event(self) -> None:
        class _StopAfterFirstWait:
            def __init__(self) -> None:
                self.waits: list[float] = []

            def is_set(self) -> bool:
                return False

            def wait(self, timeout: float | None = None) -> bool:
                assert timeout is not None
                self.waits.append(timeout)
                return True

        stop_event = _StopAfterFirstWait()
        transport = FakeCycleTransport()
        agent = make_agent(store=FakeStore(), transport=transport, discover=lambda: [])

        agent.run_forever(
            Identity(agent_id="ag-1", token="tok"),
            cycle_interval_s=60.0,
            stop_event=stop_event,  # type: ignore[arg-type]
        )

        assert transport.flush_calls == 1
        assert stop_event.waits == [0.25]

    def test_worker_relinks_and_resumes_with_a_fresh_identity(self) -> None:
        stop_event = threading.Event()
        authentication_required = threading.Event()
        runtime = RuntimeState()
        identities = iter(
            [
                Identity(agent_id="ag-old", token="tok-old"),
                Identity(agent_id="ag-new", token="tok-new"),
            ]
        )

        class RelinkingAgent:
            def __init__(self) -> None:
                self.run_tokens: list[str] = []
                self.relink_count = 0
                self.expected_identity: Identity | None = None

            def run_forever(self, ident: Identity, _interval: float, **_kwargs: Any) -> None:
                self.run_tokens.append(ident.token)
                if len(self.run_tokens) == 1:
                    authentication_required.set()
                else:
                    stop_event.set()

            def prepare_for_relink(self, *, expected_identity: Identity | None = None) -> bool:
                self.relink_count += 1
                self.expected_identity = expected_identity
                return True

        agent = RelinkingAgent()

        _run_agent_worker(
            agent,  # type: ignore[arg-type]
            runtime,
            cycle_interval_s=60.0,
            stop_event=stop_event,
            authentication_required_event=authentication_required,
            pair=lambda *_args, **_kwargs: next(identities),
        )

        assert agent.run_tokens == ["tok-old", "tok-new"]
        assert agent.relink_count == 1
        assert agent.expected_identity == Identity(agent_id="ag-old", token="tok-old")

    def test_authentication_loss_returns_to_pairing_without_waiting_full_cycle(self) -> None:
        authentication_required = threading.Event()
        transport = FakeCycleTransport()
        agent = make_agent(store=FakeStore(), transport=transport, discover=lambda: [])

        original_cycle = agent.run_cycle

        def cycle_then_expire(ident: Identity) -> CycleSummary:
            result = original_cycle(ident)
            authentication_required.set()
            return result

        agent.run_cycle = cycle_then_expire  # type: ignore[method-assign]
        agent.run_forever(
            Identity(agent_id="ag-old", token="tok-old"),
            cycle_interval_s=60.0,
            authentication_required_event=authentication_required,
        )

        assert transport.flush_calls == 1

    def test_heartbeat_runs_while_a_cycle_is_blocked(self, monkeypatch: pytest.MonkeyPatch) -> None:
        cycle_started = threading.Event()
        release_cycle = threading.Event()
        heartbeat_seen = threading.Event()
        stop_event = threading.Event()

        class HeartbeatTransport(FakeCycleTransport):
            def heartbeat(self, payload: dict[str, Any]) -> bool:
                result = super().heartbeat(payload)
                heartbeat_seen.set()
                return result

        transport = HeartbeatTransport()
        agent = make_agent(store=FakeStore(), transport=transport, discover=lambda: [])

        def blocked_cycle(_ident: Identity) -> CycleSummary:
            cycle_started.set()
            release_cycle.wait(timeout=2)
            stop_event.set()
            return CycleSummary(discovered=0)

        monkeypatch.setattr(agent, "run_cycle", blocked_cycle)
        worker = threading.Thread(
            target=agent.run_forever,
            kwargs={
                "ident": Identity(agent_id="ag-1", token="tok"),
                "cycle_interval_s": 60.0,
                "stop_event": stop_event,
            },
        )
        worker.start()
        try:
            assert cycle_started.wait(timeout=1)
            assert heartbeat_seen.wait(timeout=1)
            assert len(transport.heartbeat_calls) >= 1
        finally:
            release_cycle.set()
            worker.join(timeout=2)
        assert not worker.is_alive()


# ---------------------------------------------------------------------------
# Worker supervision — recovery is proven by the replacement generation
# ---------------------------------------------------------------------------


class TestWorkerSupervision:
    @staticmethod
    def _wait_until(predicate: Any, *, timeout: float = 1.0) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return
            time.sleep(0.005)
        raise AssertionError("condition did not become true before timeout")

    def test_transient_fault_clears_only_after_restarted_worker_stays_healthy(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr("procuremate_agent.main._WORKER_RESTART_BASE_S", 0.0)
        monkeypatch.setattr("procuremate_agent.main._WORKER_RESTART_MAX_S", 0.0)
        runtime = RuntimeState()
        stop = threading.Event()
        replacement_started = threading.Event()
        release_replacement = threading.Event()
        calls = 0

        def run(*_args: Any, **_kwargs: Any) -> None:
            nonlocal calls
            calls += 1
            if calls == 1:
                raise RuntimeError("first generation crashed")
            replacement_started.set()
            assert release_replacement.wait(timeout=2)
            stop.set()

        supervisor = threading.Thread(
            target=_supervise_agent_worker,
            args=(SimpleNamespace(), runtime),
            kwargs={
                "cycle_interval_s": 60.0,
                "stop_event": stop,
                "authentication_required_event": threading.Event(),
                "run": run,
                "healthy_after_s": 0.08,
            },
        )
        supervisor.start()
        try:
            assert replacement_started.wait(timeout=1)
            assert "restarting" in runtime.snapshot()["monitoring_fault"]
            self._wait_until(lambda: runtime.snapshot()["monitoring_fault"] is None)
        finally:
            release_replacement.set()
            stop.set()
            supervisor.join(timeout=2)
        assert not supervisor.is_alive()

    def test_recovery_timer_does_not_erase_a_newer_monitoring_fault(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr("procuremate_agent.main._WORKER_RESTART_BASE_S", 0.0)
        monkeypatch.setattr("procuremate_agent.main._WORKER_RESTART_MAX_S", 0.0)
        runtime = RuntimeState()
        stop = threading.Event()
        replacement_started = threading.Event()
        release_replacement = threading.Event()
        calls = 0

        def run(*_args: Any, **_kwargs: Any) -> None:
            nonlocal calls
            calls += 1
            if calls == 1:
                raise RuntimeError("first generation crashed")
            runtime.set_monitoring_fault("Camera stream needs attention.")
            replacement_started.set()
            assert release_replacement.wait(timeout=2)
            stop.set()

        supervisor = threading.Thread(
            target=_supervise_agent_worker,
            args=(SimpleNamespace(), runtime),
            kwargs={
                "cycle_interval_s": 60.0,
                "stop_event": stop,
                "authentication_required_event": threading.Event(),
                "run": run,
                "healthy_after_s": 0.03,
            },
        )
        supervisor.start()
        try:
            assert replacement_started.wait(timeout=1)
            time.sleep(0.08)
            assert runtime.snapshot()["monitoring_fault"] == "Camera stream needs attention."
        finally:
            release_replacement.set()
            stop.set()
            supervisor.join(timeout=2)
        assert not supervisor.is_alive()

    def test_desktop_fault_copy_uses_only_embedded_recovery_actions(self) -> None:
        def fail(*_args: Any, **_kwargs: Any) -> None:
            raise RuntimeError("boom")

        desktop_runtime = RuntimeState()
        _supervise_agent_worker(
            SimpleNamespace(),  # type: ignore[arg-type]
            desktop_runtime,
            cycle_interval_s=60.0,
            stop_event=threading.Event(),
            authentication_required_event=threading.Event(),
            run=fail,
            max_restarts=0,
            desktop_managed=True,
        )
        desktop_fault = desktop_runtime.snapshot()["monitoring_fault"]
        assert "ProcureMate Desktop" in desktop_fault
        assert "Camera Helper" not in desktop_fault
        assert "View logs" not in desktop_fault

        standalone_runtime = RuntimeState()
        _supervise_agent_worker(
            SimpleNamespace(),  # type: ignore[arg-type]
            standalone_runtime,
            cycle_interval_s=60.0,
            stop_event=threading.Event(),
            authentication_required_event=threading.Event(),
            run=fail,
            max_restarts=0,
        )
        standalone_fault = standalone_runtime.snapshot()["monitoring_fault"]
        assert "Camera Helper" in standalone_fault
        assert "View logs" in standalone_fault

    def test_worker_readiness_is_false_until_supervision_starts_and_after_escape(self) -> None:
        runtime = RuntimeState()
        entered = threading.Event()
        release = threading.Event()
        errors: list[Exception] = []

        def supervise(*_args: Any, **_kwargs: Any) -> None:
            assert runtime.snapshot()["monitoring_worker_ready"] is True
            entered.set()
            assert release.wait(timeout=2)
            raise RuntimeError("fatal supervisor escape")

        def run_wrapper() -> None:
            try:
                _run_ready_supervised_agent_worker(
                    SimpleNamespace(),  # type: ignore[arg-type]
                    runtime,
                    cycle_interval_s=60.0,
                    stop_event=threading.Event(),
                    authentication_required_event=threading.Event(),
                    desktop_managed=True,
                    supervise=supervise,
                )
            except Exception as exc:  # noqa: BLE001 — assert the fatal test escape explicitly
                errors.append(exc)

        worker = threading.Thread(target=run_wrapper)

        assert runtime.snapshot()["monitoring_worker_ready"] is False
        worker.start()
        assert entered.wait(timeout=1)
        assert runtime.snapshot()["monitoring_worker_ready"] is True
        release.set()
        worker.join(timeout=2)
        assert not worker.is_alive()
        assert len(errors) == 1
        assert str(errors[0]) == "fatal supervisor escape"
        assert runtime.snapshot()["monitoring_worker_ready"] is False


# ---------------------------------------------------------------------------
# Credential safety — token never logged
# ---------------------------------------------------------------------------


class TestCredentialSafety:
    def test_token_is_never_logged(self, caplog: pytest.LogCaptureFixture) -> None:
        store = FakeStore()
        pair_transport = FakePairTransport([{"claimed": True}])
        cycle_transport = FakeCycleTransport()

        # transport_factory: empty token (pairing) → pair transport, else cycle transport.
        def factory(token: str) -> Any:
            return pair_transport if token == "" else cycle_transport

        agent = Agent(
            agent_version="0.1.0",
            transport_factory=factory,
            store=store,
            discover=lambda: [fake_camera("10.0.0.5", "AA:BB")],
            resolve_stream=lambda *a, **k: SimpleNamespace(),
            connected_store=FakeConnectedStore(),
            pair_poll_interval_s=0.0,
            token_factory=lambda: FIXED_TOKEN,
            sleep=lambda _s: None,
        )

        with caplog.at_level(logging.DEBUG):
            ident = agent.ensure_paired(display=lambda _c: None)
            agent.run_cycle(ident)

        log_text = caplog.text
        assert FIXED_TOKEN not in log_text


# ---------------------------------------------------------------------------
# Resilient pairing — a transient cloud failure must not crash the agent
# ---------------------------------------------------------------------------


class _StubAgent:
    """Minimal Agent stand-in exposing only ensure_paired for _pair_resiliently."""

    def __init__(self, fail_times: int) -> None:
        self._fail = fail_times
        self.calls = 0

    def ensure_paired(self) -> Identity:
        self.calls += 1
        if self.calls <= self._fail:
            raise TransportError("cloud unreachable")
        return Identity(agent_id="a1", token="t")


class TestPairResiliently:
    def test_retries_transport_error_then_succeeds(self) -> None:
        rt = RuntimeState()
        agent = _StubAgent(fail_times=2)
        ident = _pair_resiliently(agent, rt, sleep=lambda _s: None)  # type: ignore[arg-type]
        assert ident.agent_id == "a1"
        assert agent.calls == 3
        # cloud_error cleared once pairing succeeds
        assert rt.snapshot()["cloud_error"] is None

    def test_publishes_cloud_error_while_failing(self) -> None:
        rt = RuntimeState()
        agent = _StubAgent(fail_times=99)
        # max_attempts bounds the test; production retries forever (None).
        with pytest.raises(RuntimeError):
            _pair_resiliently(agent, rt, sleep=lambda _s: None, max_attempts=3)  # type: ignore[arg-type]
        assert agent.calls == 3
        assert rt.snapshot()["cloud_error"] is not None

    def test_update_required_has_an_actionable_message_not_an_internet_error(self) -> None:
        from procuremate_agent.cloud.transport import NonRetryableError

        class _OldAgent:
            def ensure_paired(self) -> Identity:
                raise NonRetryableError(
                    "non-retryable 426 from /api/agent/pair/start",
                    status=426,
                    code="update_required",
                )

        runtime = RuntimeState()
        with pytest.raises(RuntimeError):
            _pair_resiliently(
                _OldAgent(),  # type: ignore[arg-type]
                runtime,
                sleep=lambda _seconds: None,
                max_attempts=1,
            )
        message = runtime.snapshot()["cloud_error"]
        assert "update" in str(message).lower()
        assert "internet" not in str(message).lower()

    def test_desktop_pairing_recovery_never_sends_users_to_the_legacy_helper(self) -> None:
        from procuremate_agent.cloud.transport import NonRetryableError

        class _RejectedAgent:
            def ensure_paired(self) -> Identity:
                raise NonRetryableError(
                    "non-retryable pairing rejection",
                    status=422,
                    code="invalid_pairing",
                )

        runtime = RuntimeState()
        with pytest.raises(RuntimeError):
            _pair_resiliently(
                _RejectedAgent(),  # type: ignore[arg-type]
                runtime,
                sleep=lambda _seconds: None,
                max_attempts=1,
                desktop_managed=True,
            )

        message = str(runtime.snapshot()["cloud_error"])
        assert "ProcureMate Desktop" in message
        assert "Camera Helper" not in message

    def test_runtime_error_is_retried_not_propagated(self) -> None:
        # ensure_paired raising RuntimeError (pairing timeout / malformed body)
        # must be retried, not crash the agent.
        rt = RuntimeState()
        calls = {"n": 0}

        class _RtErrAgent:
            def ensure_paired(self) -> Identity:
                calls["n"] += 1
                if calls["n"] < 2:
                    raise RuntimeError("pairing timed out")
                return Identity(agent_id="a2", token="t")

        ident = _pair_resiliently(_RtErrAgent(), rt, sleep=lambda _s: None)  # type: ignore[arg-type]
        assert ident.agent_id == "a2"
        assert calls["n"] == 2

    def test_pairing_timeout_keeps_expired_recovery_visible_during_retry(self) -> None:
        runtime = RuntimeState()
        retry_states: list[dict[str, Any]] = []

        class _ExpiredOnceAgent:
            def __init__(self) -> None:
                self.calls = 0

            def ensure_paired(self) -> Identity:
                self.calls += 1
                if self.calls == 1:
                    runtime.mark_pairing_url_expired()
                    raise PairingTimeoutError("pairing timed out")
                return Identity(agent_id="a2", token="t")

        ident = _pair_resiliently(
            _ExpiredOnceAgent(),  # type: ignore[arg-type]
            runtime,
            sleep=lambda _seconds: retry_states.append(runtime.snapshot()),
        )

        assert ident.agent_id == "a2"
        assert retry_states[0]["pairing_code_expired"] is True
        assert retry_states[0]["cloud_error"] is None

    def test_retry_wait_is_interrupted_by_shared_stop_event(self) -> None:
        stop_event = threading.Event()

        class _FailOnce:
            def ensure_paired(self) -> Identity:
                stop_event.set()
                raise TransportError("cloud unreachable")

        with pytest.raises(ShutdownRequested):
            _pair_resiliently(
                _FailOnce(),  # type: ignore[arg-type]
                RuntimeState(),
                stop_event=stop_event,
            )


class TestGracefulShutdown:
    def test_signal_handlers_only_request_shutdown(self) -> None:
        registered: dict[int, Any] = {}
        stop_event = threading.Event()

        _install_signal_handlers(
            stop_event,
            register=lambda signum, handler: registered.__setitem__(signum, handler),
        )

        assert signal.SIGTERM in registered
        assert signal.SIGINT in registered
        registered[signal.SIGTERM](signal.SIGTERM, None)
        assert stop_event.is_set()

    def test_pairing_poll_wait_is_interruptible(self) -> None:
        stop_event = threading.Event()
        stop_event.set()
        transport = FakePairTransport([{"claimed": False}])
        agent = Agent(
            agent_version="0.1.0",
            transport_factory=lambda _token: transport,
            store=FakeStore(),
            discover=lambda: [],
            resolve_stream=lambda *a, **k: SimpleNamespace(),
            connected_store=FakeConnectedStore(),
            pair_poll_interval_s=60.0,
            token_factory=lambda: FIXED_TOKEN,
            stop_event=stop_event,
        )

        with pytest.raises(ShutdownRequested):
            agent.ensure_paired(display=lambda _code: None)

        assert transport.pair_poll_calls == []

    def test_cleanup_is_idempotent_and_ordered(self) -> None:
        calls: list[str] = []

        class _Bridge:
            def stop(self) -> None:
                calls.append("bridge.stop")

        class _Worker:
            def join(self, timeout: float | None = None) -> None:
                calls.append(f"worker.join:{timeout}")

            def is_alive(self) -> bool:
                return False

        class _Store:
            def __init__(self, name: str) -> None:
                self.name = name

            def close(self) -> None:
                calls.append(f"{self.name}.close")

        coordinator = _ShutdownCoordinator(
            threading.Event(),
            buffer=_Store("buffer"),
            join_timeout_s=5.0,
        )
        coordinator.attach_bridge(_Bridge())
        coordinator.attach_worker(_Worker())  # type: ignore[arg-type]

        coordinator.close()
        coordinator.close()

        assert calls == [
            "bridge.stop",
            "worker.join:5.0",
            "buffer.close",
        ]

    def test_unconfirmed_capture_keeps_durable_stores_open(self) -> None:
        calls: list[str] = []

        class _Store:
            def close(self) -> None:
                calls.append("store.close")

        coordinator = _ShutdownCoordinator(threading.Event(), buffer=_Store())
        coordinator.attach_capture_shutdown(lambda _timeout: False, stopped=lambda: False)

        coordinator.close()

        assert calls == []

    def test_capture_attached_after_early_stop_is_still_quiesced(self) -> None:
        calls: list[str] = []
        coordinator = _ShutdownCoordinator(
            threading.Event(),
            buffer=SimpleNamespace(close=lambda: calls.append("store.close")),
        )

        coordinator.request_stop()
        coordinator.attach_capture_shutdown(
            lambda _timeout: calls.append("capture.stop") or True,
            stopped=lambda: True,
        )
        coordinator.close()

        assert calls == ["capture.stop", "store.close"]

    def test_blocked_flush_is_cancelled_before_capture_safe_store_close(self) -> None:
        from procuremate_agent.cancellation import OperationCancelled
        from procuremate_agent.cloud.transport import CloudTransport

        calls: list[str] = []
        sender_entered = threading.Event()
        release_sender = threading.Event()
        stop = threading.Event()

        class _Buffer:
            def __init__(self) -> None:
                self.item = SimpleNamespace(
                    id=1,
                    path="/api/agent/results",
                    payload={"agent_request_id": "shutdown-flush"},
                )
                self.removed = False

            def pending(self, *, limit: int) -> list[Any]:
                assert limit == 100
                return [] if self.removed else [self.item]

            def remove(self, item_id: int) -> None:
                assert item_id == self.item.id
                self.removed = True

            def count(self) -> int:
                return 0 if self.removed else 1

            def close(self) -> None:
                calls.append("buffer.close")

        buffer = _Buffer()

        def blocked_sender(*_args: Any) -> tuple[int, dict[str, Any]]:
            sender_entered.set()
            assert release_sender.wait(timeout=2)
            return 200, {"ok": True}

        transport = CloudTransport(
            "https://example.test",
            "old-token",
            sender=blocked_sender,
            reader=lambda *_args: (200, {"data": {"cameras": []}}),
            buffer=buffer,  # type: ignore[arg-type]
            max_attempts=1,
            stop_event=stop,
        )
        agent = make_agent(
            store=FakeStore(),
            transport=transport,
            stop_event=stop,
        )

        def run_cycle() -> None:
            try:
                agent.run_cycle(Identity(agent_id="ag-old", token="old-token"))
            except (OperationCancelled, ShutdownRequested):
                calls.append("worker.cancelled")

        worker = threading.Thread(target=run_cycle)
        coordinator = _ShutdownCoordinator(
            stop,
            buffer=buffer,
            join_timeout_s=1.0,
        )

        def stop_capture(timeout_s: float) -> bool:
            calls.append("capture.stop")
            return agent.begin_shutdown(timeout_s)

        coordinator.attach_capture_shutdown(stop_capture, stopped=agent.capture_stopped)
        coordinator.attach_worker(worker)
        worker.start()
        assert sender_entered.wait(timeout=1)

        started = time.monotonic()
        try:
            coordinator.close()
        finally:
            release_sender.set()
        elapsed = time.monotonic() - started

        assert elapsed < 0.75
        assert not worker.is_alive()
        assert buffer.removed is False
        assert calls.index("capture.stop") < calls.index("buffer.close")
        assert calls.index("worker.cancelled") < calls.index("buffer.close")


class TestPurgeLegacyEvidenceJournal:
    """Pre-0.2.0 builds journaled masked shelf crops (JPEG bytes) to disk while
    they awaited hosted identification. Nothing reads those files any more
    (that pipeline went in 0.2.0), so startup deletes the journal and its
    quarantine copies rather than retaining facility imagery nobody asked to keep."""

    def test_removes_the_journal_and_its_quarantine_siblings(self, tmp_path: Path) -> None:
        journal = tmp_path / "pending-inference.sqlite3"
        journal.write_bytes(b"sqlite-journal-with-jpeg-evidence")
        quarantine_a = tmp_path / "pending-inference.sqlite3.corrupt-20260810T120000"
        quarantine_a.write_bytes(b"quarantined-copy")
        quarantine_b = tmp_path / "pending-inference.sqlite3.corrupt-20260815T093000"
        quarantine_b.write_bytes(b"another-quarantined-copy")
        unrelated = tmp_path / "buffer.sqlite3"
        unrelated.write_bytes(b"offline-results-stay")

        _purge_legacy_evidence_journal(journal)

        assert not journal.exists()
        assert not quarantine_a.exists()
        assert not quarantine_b.exists()
        assert unrelated.exists()

    def test_tolerates_an_absent_journal(self, tmp_path: Path) -> None:
        # A fresh 0.2.0 install never had the journal; startup must not care.
        _purge_legacy_evidence_journal(tmp_path / "pending-inference.sqlite3")

    def test_tolerates_a_journal_directory_that_does_not_exist(self, tmp_path: Path) -> None:
        _purge_legacy_evidence_journal(tmp_path / "never-created" / "pending-inference.sqlite3")


class TestDiagnosticCli:
    def test_version_exits_before_runtime_side_effects(
        self,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.setattr(
            "procuremate_agent.main._install_signal_handlers",
            lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("runtime initialized")),
        )

        assert main(["--version"]) == 0
        assert __version__ in capsys.readouterr().out

    def test_self_test_exits_before_runtime_side_effects(
        self,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.setattr(
            "procuremate_agent.main._install_signal_handlers",
            lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("runtime initialized")),
        )

        assert main(["--self-test"]) == 0
        output = capsys.readouterr().out
        assert "SELF-TEST OK" in output
        assert "onnxruntime=ok" in output
        assert "hand_model=ok" in output
        assert "ffmpeg=ok" in output
        assert "phone_setup_tls=ok" in output
        assert "tls_trust=platform" in output

    def test_ca_trust_is_configured_before_any_command(
        self,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        calls: list[str] = []
        monkeypatch.setattr(
            "procuremate_agent.main.use_bundled_ca_certificates", lambda: calls.append("trust")
        )
        assert main(["--version"]) == 0
        assert main(["--unknown"]) == 2
        assert calls == ["trust", "trust"]
        capsys.readouterr()

    def test_self_test_never_passes_without_ffmpeg(
        self,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.setattr(
            "procuremate_agent.diagnostics.opencv_ffmpeg_problem",
            lambda _cv2: "OpenCV was built without FFmpeg",
        )

        with pytest.raises(RuntimeError, match="built without FFmpeg"):
            main(["--self-test"])
        assert "SELF-TEST OK" not in capsys.readouterr().out

    def test_video_io_diagnostic_exits_before_runtime_side_effects(self, capsys, monkeypatch):
        monkeypatch.setattr(
            "procuremate_agent.main._install_signal_handlers",
            lambda *_args, **_kwargs: pytest.fail("runtime initialized"),
        )
        assert main(["--self-test-video-io"]) == 0
        output = capsys.readouterr().out
        assert "HELPER OPENCV VIDEO IO" in output
        assert "FFMPEG:" in output
        assert "Install to:" not in output
        assert main(["--self-test-video-io", "extra"]) == 2

    def test_desktop_managed_mode_requires_a_parent_control_token(
        self,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.delenv("PROCUREMATE_DESKTOP_TOKEN", raising=False)
        monkeypatch.setattr(
            "procuremate_agent.main._install_signal_handlers",
            lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("runtime initialized")),
        )

        assert main(["--desktop-managed"]) == 2
        assert "secure parent control token" in capsys.readouterr().err

    def test_desktop_managed_helper_conflict_never_opens_a_browser(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        opened: list[str] = []
        monkeypatch.setattr("procuremate_agent.main._open_browser", opened.append)

        result = _handle_existing_helper_instance(
            desktop_managed=True,
            setup_url="http://127.0.0.1:47615/setup",
        )

        assert result == DESKTOP_HELPER_CONFLICT_EXIT_CODE
        assert opened == []

    def test_standalone_helper_conflict_still_opens_existing_setup(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        opened: list[str] = []
        monkeypatch.setattr("procuremate_agent.main._open_browser", opened.append)

        result = _handle_existing_helper_instance(
            desktop_managed=False,
            setup_url="http://127.0.0.1:47615/setup",
        )

        assert result == 0
        assert opened == ["http://127.0.0.1:47615/setup"]


class TestDesktopReadinessProof:
    def test_proof_is_domain_bound_and_does_not_expose_the_control_token(self) -> None:
        first = _desktop_readiness_line("a" * 32)
        second = _desktop_readiness_line("b" * 32)

        assert first.startswith("PROCUREMATE_DESKTOP_READY_V1:")
        assert first != second
        assert "a" * 32 not in first

    def test_emits_exactly_one_flushed_line_to_the_parent_pipe(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        class TrackingStream(io.StringIO):
            flushed = False

            def flush(self) -> None:
                self.flushed = True
                super().flush()

        stream = TrackingStream()
        monkeypatch.setattr("procuremate_agent.main.sys.stdout", stream)

        assert _emit_desktop_readiness("ready-token" * 4) is True
        assert stream.getvalue() == f"{_desktop_readiness_line('ready-token' * 4)}\n"
        assert stream.flushed is True

    def test_fails_closed_when_windowed_runtime_has_no_parent_pipe(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr("procuremate_agent.main.sys.stdout", None)

        assert _emit_desktop_readiness("ready-token" * 4) is False


class TestMonitoringAreaSync:
    """The drawn rectangle decides which pixels leave the building, and the cloud
    is authoritative for it.

    Before this, the area was written once by the connect wizard and never read
    again: the web app let an admin edit it, stored the change, and nothing
    carried it to the machine doing the cropping. A privacy control that looked
    adjustable was not.
    """

    @staticmethod
    def _camera(box: dict[str, float] | None) -> ConnectedCamera:
        return ConnectedCamera(
            camera_id="cam-1",
            mac="AA:BB:CC:DD:EE:FF",
            identity_key="mac:aabbccddeeff",
            onvif_xaddr="http://10.0.0.5/onvif/device_service",
            ip="10.0.0.5",
            monitoring_box=box,
        )

    def _run(
        self,
        *,
        stored: dict[str, float] | None,
        config: list[dict[str, Any]] | None,
    ) -> tuple[ConnectedCamera, FakeCycleTransport]:
        store = FakeStore()
        connected = FakeConnectedStore([self._camera(stored)])
        transport = FakeCycleTransport(camera_config=config)
        agent = make_agent(store=store, transport=transport, connected_store=connected)
        agent.run_cycle(Identity(agent_id="agent-1", token=FIXED_TOKEN))
        cam = connected.get("cam-1")
        assert cam is not None
        return cam, transport

    def test_a_widened_area_reaches_the_helper(self) -> None:
        narrow = {"x": 0.1, "y": 0.1, "width": 0.2, "height": 0.2}
        wide = {"x": 0.0, "y": 0.0, "width": 0.9, "height": 0.9}
        cam, transport = self._run(
            stored=narrow,
            config=[{"camera_id": "cam-1", "room_id": "room-1", "monitoring_box": wide}],
        )
        assert cam.monitoring_box == wide
        assert transport.camera_config_calls == 1

    def test_a_camera_the_cloud_no_longer_lists_stops_being_watched(self) -> None:
        # Paused, deactivated, or unassigned from its room. Clearing the area is
        # what stops its monitor on the next sync.
        cam, _ = self._run(
            stored={"x": 0.1, "y": 0.1, "width": 0.2, "height": 0.2},
            config=[],
        )
        assert cam.monitoring_box is None

    def test_connection_details_survive_so_resuming_is_not_a_site_visit(self) -> None:
        cam, _ = self._run(
            stored={"x": 0.1, "y": 0.1, "width": 0.2, "height": 0.2},
            config=[],
        )
        assert cam.onvif_xaddr == "http://10.0.0.5/onvif/device_service"
        assert cam.identity_key == "mac:aabbccddeeff"

    def test_an_unreadable_config_keeps_yesterdays_answer(self) -> None:
        # None means the read failed. Blinding every camera because the network
        # hiccuped would be a far worse failure than showing a stale rectangle.
        stored = {"x": 0.1, "y": 0.1, "width": 0.2, "height": 0.2}
        cam, _ = self._run(stored=stored, config=None)
        assert cam.monitoring_box == stored

    def test_a_malformed_box_clears_rather_than_being_stored(self) -> None:
        # The server validates before sending, so this is defence in depth: a
        # non-dict here must never reach NormalizedBox, which would raise per
        # camera inside the monitor sync.
        cam, _ = self._run(
            stored={"x": 0.1, "y": 0.1, "width": 0.2, "height": 0.2},
            config=[{"camera_id": "cam-1", "monitoring_box": "not-a-box"}],
        )
        assert cam.monitoring_box is None

    def test_an_unchanged_area_is_not_rewritten(self) -> None:
        box = {"x": 0.1, "y": 0.1, "width": 0.2, "height": 0.2}
        store = FakeStore()

        class CountingStore(FakeConnectedStore):
            def __init__(self, cams: list[ConnectedCamera]) -> None:
                super().__init__(cams)
                self.upserts = 0

            def upsert(self, cam: ConnectedCamera) -> None:
                self.upserts += 1
                super().upsert(cam)

        connected = CountingStore([self._camera(box)])
        transport = FakeCycleTransport(
            camera_config=[{"camera_id": "cam-1", "monitoring_box": dict(box)}]
        )
        agent = make_agent(store=store, transport=transport, connected_store=connected)
        agent.run_cycle(Identity(agent_id="agent-1", token=FIXED_TOKEN))
        assert connected.upserts == 0

    def test_changed_target_is_reconciled_without_catalog_reads(self) -> None:
        old = {"x": 0.1, "y": 0.1, "width": 0.2, "height": 0.2}
        new = {"x": 0.2, "y": 0.2, "width": 0.3, "height": 0.3}

        class CloudTransport(FakeCycleTransport):
            def fetch_room_catalog(self, _room_id: str) -> None:
                pytest.fail("cloud recognition fetched a local embedding catalog")

        transport = CloudTransport(
            camera_config=[
                {
                    "camera_id": "cam-1",
                    "room_id": "room-1",
                    "monitoring_box": new,
                    "monitoring_config_revision": "monitoring-v1:new",
                    "catalog_version": "old-v1",
                }
            ]
        )
        agent = make_agent(
            store=FakeStore(),
            transport=transport,
            connected_store=FakeConnectedStore([self._camera(old)]),
        )
        synced: list[list[Any]] = []
        agent._event_monitor_manager = SimpleNamespace(
            sync=lambda targets: synced.append(list(targets)),
            stop=lambda: True,
        )
        agent._apply_reassociations(transport, "ag-1")
        agent._apply_camera_config(transport)
        assert len(synced) == 1
        assert synced[0][0].config_revision == "monitoring-v1:new"
        assert synced[0][0].monitoring_box == NormalizedBox(**new)
        assert synced[0][0].catalog_version is None
        # Old catalog metadata cannot restart cloud recognition or fetch embeddings.
        assert transport.camera_config is not None
        transport.camera_config[0]["catalog_version"] = "old-v2"
        agent._apply_camera_config(transport)
        assert len(synced) == 1

        # Resume is a generation change even when a pause and resume both happened
        # between config polls, leaving the room/area revision unchanged.
        marker = "2026-10-07T19:00:00.123456+00:00"
        transport.camera_config[0]["monitoring_resumed_at"] = marker
        agent._apply_camera_config(transport)
        assert len(synced) == 2
        assert synced[1][0].monitoring_resumed_at == marker
        assert synced[1][0].config_revision == synced[0][0].config_revision
        agent._apply_camera_config(transport)
        assert len(synced) == 2
        transport.camera_config = None
        agent._apply_camera_config(transport)
        assert agent._camera_resume_markers == {"cam-1": marker}

    def test_a_readable_sync_deletes_outlines_of_cameras_gone_from_this_helper(
        self, tmp_path: Path
    ) -> None:
        scene = tmp_path / "scene"
        scene.mkdir()
        for name in ("cam-1.npz", "cam-gone.npz"):
            (scene / name).write_bytes(b"outline")
        transport = FakeCycleTransport(camera_config=None)
        agent = make_agent(
            store=FakeStore(),
            transport=transport,
            connected_store=FakeConnectedStore([self._camera(None)]),
            scene_references_dir=scene,
        )
        agent._event_monitor_manager = SimpleNamespace(
            sync=lambda _targets: None, stop=lambda: True
        )
        # An unreadable config keeps yesterday's answer: nothing is deleted.
        agent._apply_camera_config(transport)
        assert sorted(entry.name for entry in scene.iterdir()) == ["cam-1.npz", "cam-gone.npz"]
        # The cloud no longer lists cam-1 (paused): it keeps its outline.
        transport.camera_config = []
        agent._apply_camera_config(transport)
        assert [entry.name for entry in scene.iterdir()] == ["cam-1.npz"]

    def test_local_result_is_journaled_and_wakes_delivery(self) -> None:
        transport = FakeCycleTransport(camera_config=[])
        agent = make_agent(store=FakeStore(), transport=transport)
        agent.run_cycle(Identity(agent_id="agent-1", token=FIXED_TOKEN))

        agent._queue_camera_result(
            {
                "camera_id": "cam-1",
                "agent_request_id": "request-123",
                "outcome": "unidentified_grab",
            }
        )

        assert transport.enqueued_results == [
            {
                "camera_id": "cam-1",
                "agent_request_id": "request-123",
                "outcome": "unidentified_grab",
            }
        ]
        assert agent._delivery_ready.is_set()
        assert not agent._event_ready.is_set()

    def test_result_journal_failure_degrades_monitoring_until_a_write_recovers(self) -> None:
        runtime = RuntimeState()
        transport = FakeCycleTransport(camera_config=[])
        agent = make_agent(store=FakeStore(), transport=transport, runtime=runtime)
        agent.run_cycle(Identity(agent_id="agent-1", token=FIXED_TOKEN))
        original_enqueue = transport.enqueue_result

        def disk_full(_payload: dict[str, object]) -> str:
            raise OSError("disk full")

        transport.enqueue_result = disk_full  # type: ignore[method-assign]
        with pytest.raises(OSError, match="disk full"):
            agent._queue_camera_result({"camera_id": "cam-1", "outcome": "matched"})

        fault = runtime.snapshot()["monitoring_fault"]
        assert "could not be saved" in fault
        assert "free disk space" in fault
        assert not agent._event_ready.is_set()
        assert not agent._delivery_ready.is_set()

        transport.enqueue_result = original_enqueue  # type: ignore[method-assign]
        agent._queue_camera_result({"camera_id": "cam-1", "outcome": "matched"})

        assert runtime.snapshot()["monitoring_fault"] is None
        assert agent._delivery_ready.is_set()
        assert not agent._event_ready.is_set()


# ---------------------------------------------------------------------------
# Bridge bind retry (_retry_bridge_bind)
# ---------------------------------------------------------------------------


class ScriptedBridge:
    """start() plays back a script: 'busy' raises, 'sibling' returns None, an
    int is a successful bind on that port."""

    def __init__(self, script: list[object]) -> None:
        self.script = list(script)
        self.calls = 0

    def start(self) -> int | None:
        from procuremate_agent.bridge.server import BridgePortUnavailable

        self.calls += 1
        step = self.script.pop(0)
        if step == "busy":
            raise BridgePortUnavailable("port busy")
        if step == "sibling":
            return None
        assert isinstance(step, int)
        return step


class TestRetryBridgeBind:
    def _run(
        self,
        bridge: ScriptedBridge,
        runtime: RuntimeState,
        *,
        max_attempts: int,
        stop_event: threading.Event | None = None,
    ) -> list[float]:
        sleeps: list[float] = []
        thread = _retry_bridge_bind(
            bridge,
            runtime,
            port=47615,
            sleep=sleeps.append,
            stop_event=stop_event,
            max_attempts=max_attempts,
        )
        thread.join(timeout=5)
        assert not thread.is_alive()
        return sleeps

    def test_desktop_managed_bind_failure_exits_without_reusing_the_capability(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        retry = lambda *_args, **_kwargs: (_ for _ in ()).throw(  # noqa: E731
            AssertionError("desktop-managed runtime must not retry this generation")
        )
        monkeypatch.setattr("procuremate_agent.main._retry_bridge_bind", retry)

        result = _handle_bridge_port_unavailable(
            ScriptedBridge([47615]),  # type: ignore[arg-type]
            RuntimeState(),
            port=47615,
            stop_event=threading.Event(),
            desktop_managed=True,
        )

        assert result == DESKTOP_HELPER_CONFLICT_EXIT_CODE

    def test_recovers_when_the_port_frees_and_clears_the_fault(self) -> None:
        runtime = RuntimeState()
        runtime.set_monitoring_fault(BRIDGE_PORT_FAULT_MESSAGE)
        bridge = ScriptedBridge(["busy", "busy", 47615])

        sleeps = self._run(bridge, runtime, max_attempts=5)

        assert bridge.calls == 3
        assert len(sleeps) == 3  # one wait before every attempt
        assert runtime.snapshot()["monitoring_fault"] is None

    def test_a_newer_different_fault_is_not_clobbered_by_recovery(self) -> None:
        runtime = RuntimeState()
        runtime.set_monitoring_fault("camera worker crashed")  # arrived meanwhile
        bridge = ScriptedBridge([47615])

        self._run(bridge, runtime, max_attempts=2)

        assert runtime.snapshot()["monitoring_fault"] == "camera worker crashed"

    def test_a_verified_sibling_stops_the_retry_without_clearing(self) -> None:
        runtime = RuntimeState()
        runtime.set_monitoring_fault(BRIDGE_PORT_FAULT_MESSAGE)
        bridge = ScriptedBridge(["busy", "sibling", 47615])

        self._run(bridge, runtime, max_attempts=5)

        # Stopped at the sibling step; the final successful bind never runs.
        assert bridge.calls == 2
        assert runtime.snapshot()["monitoring_fault"] == BRIDGE_PORT_FAULT_MESSAGE

    def test_stop_event_ends_the_loop_before_binding(self) -> None:
        runtime = RuntimeState()
        stop = threading.Event()
        stop.set()
        bridge = ScriptedBridge([47615])

        self._run(bridge, runtime, max_attempts=3, stop_event=stop)

        assert bridge.calls == 0


# ---------------------------------------------------------------------------
# Relink note: the pairing screen after a discarded link explains itself
# ---------------------------------------------------------------------------


class TestRelinkNote:
    def _paired_store(self) -> FakeStore:
        store = FakeStore()
        store.set_secret(
            _K_IDENTITY, json.dumps({"version": 2, "agent_id": "ag-old", "token": "tok-old"})
        )
        return store

    def test_prepare_for_relink_records_why_and_who_for_the_next_start(self, tmp_path) -> None:
        from procuremate_agent.relink_note import RelinkNoteStore

        notes = RelinkNoteStore(tmp_path / "relink_note.json")
        runtime = RuntimeState()
        runtime.mark_paired("ag-old")
        agent = make_agent(
            store=self._paired_store(),
            transport=FakeCycleTransport(),
            runtime=runtime,
            relink_notes=notes,
            clock=lambda: "2026-08-20T13:48:12+00:00",
        )

        agent.prepare_for_relink()

        note = notes.read()
        assert note is not None
        assert note.reason == "cloud_rejected"
        assert note.at == "2026-08-20T13:48:12+00:00"
        assert note.previous_agent_id == "ag-old"
        snap = runtime.snapshot()
        assert snap["paired"] is False
        assert snap["relink_note"] == {
            "reason": "cloud_rejected",
            "at": "2026-08-20T13:48:12+00:00",
            "previous_agent_id": "ag-old",
        }

    @pytest.mark.parametrize("reason,kept", [("workspace_switch", False), ("cloud_rejected", True)])
    def test_only_a_workspace_switch_deletes_kept_view_outlines(
        self, tmp_path: Path, reason: str, kept: bool
    ) -> None:
        scene = tmp_path / "scene"
        scene.mkdir()
        (scene / "cam-1.npz").write_bytes(b"outline")
        agent = make_agent(
            store=self._paired_store(),
            transport=FakeCycleTransport(),
            runtime=RuntimeState(),
            scene_references_dir=scene,
        )

        assert agent.prepare_for_relink(reason=reason)

        assert (scene / "cam-1.npz").exists() is kept

    def test_workspace_switch_is_recorded_as_its_own_reason(self, tmp_path) -> None:
        from procuremate_agent.relink_note import RelinkNoteStore

        notes = RelinkNoteStore(tmp_path / "relink_note.json")
        agent = make_agent(
            store=self._paired_store(),
            transport=FakeCycleTransport(),
            runtime=RuntimeState(),
            relink_notes=notes,
        )

        agent.prepare_for_relink(reason="workspace_switch")

        assert notes.read().reason == "workspace_switch"

    @pytest.mark.parametrize("delete_mode", ["raise", "silent"])
    def test_cloud_rejected_identity_delete_failure_preserves_the_old_workspace(
        self,
        tmp_path: Path,
        delete_mode: str,
    ) -> None:
        from procuremate_agent.relink_note import RelinkNoteStore

        old_identity = Identity(agent_id="ag-old", token="tok-old")
        pending_pairing = "staged-pairing-secret"
        store = IdentityDeleteFailureStore(
            {
                _K_IDENTITY: json.dumps(
                    {"version": 2, "agent_id": old_identity.agent_id, "token": old_identity.token}
                ),
                _K_PENDING_PAIRING: pending_pairing,
            },
            mode=delete_mode,
        )
        notes = RelinkNoteStore(tmp_path / "relink_note.json")
        runtime = RuntimeState()
        runtime.mark_paired(old_identity.agent_id)
        agent = make_agent(
            store=store,
            transport=FakeCycleTransport(),
            runtime=runtime,
            relink_notes=notes,
        )
        authentication_required = threading.Event()
        stop = threading.Event()
        pair_calls = 0

        def pair_once(*_args: Any, **_kwargs: Any) -> Identity:
            nonlocal pair_calls
            pair_calls += 1
            return old_identity

        def reject_identity(*_args: Any, **_kwargs: Any) -> None:
            runtime.set_authentication_required("The saved workspace link was rejected.")
            authentication_required.set()

        agent.run_forever = reject_identity  # type: ignore[method-assign]

        _run_agent_worker(
            agent,
            runtime,
            cycle_interval_s=60.0,
            stop_event=stop,
            authentication_required_event=authentication_required,
            pair=pair_once,
        )

        assert pair_calls == 1
        assert store.identity_delete_attempts == 1
        assert agent.current_token() == old_identity.token
        assert store.get_secret(_K_PENDING_PAIRING) == pending_pairing
        assert notes.read() is None
        snapshot = runtime.snapshot()
        assert snapshot["paired"] is True
        assert snapshot["relink_note"] is None
        assert "couldn't securely reset" in snapshot["authentication_required"]

    def test_a_persisted_note_is_shown_again_after_restart_until_a_link_succeeds(
        self, tmp_path
    ) -> None:
        from procuremate_agent.relink_note import RelinkNote, RelinkNoteStore

        notes = RelinkNoteStore(tmp_path / "relink_note.json")
        notes.write(RelinkNote(reason="cloud_rejected", at="2026-08-20T13:48:12+00:00"))
        runtime = RuntimeState()
        # A fresh process with no identity: ensure_paired goes to pairing. Stop it
        # after the note is published by making pair_start raise.
        transport = FakeCycleTransport()
        transport.pair_start = lambda *a, **k: (_ for _ in ()).throw(RuntimeError("stop"))
        agent = make_agent(
            store=FakeStore(), transport=transport, runtime=runtime, relink_notes=notes
        )

        with pytest.raises(RuntimeError):
            agent.ensure_paired()

        assert runtime.snapshot()["relink_note"]["reason"] == "cloud_rejected"

    def test_a_readable_identity_makes_an_old_note_stale(self, tmp_path) -> None:
        from procuremate_agent.relink_note import RelinkNote, RelinkNoteStore

        notes = RelinkNoteStore(tmp_path / "relink_note.json")
        notes.write(RelinkNote(reason="cloud_rejected", at="2026-08-20T13:48:12+00:00"))
        runtime = RuntimeState()
        agent = make_agent(
            store=self._paired_store(),
            transport=FakeCycleTransport(),
            runtime=runtime,
            relink_notes=notes,
        )

        agent.ensure_paired()

        assert notes.read() is None
        assert runtime.snapshot()["relink_note"] is None
        assert runtime.snapshot()["paired"] is True


# ---------------------------------------------------------------------------
# Workspace switching: tenant-bound queues must be empty at one quiet boundary
# ---------------------------------------------------------------------------


class TestWorkspaceSwitch:
    @staticmethod
    def _paired_store() -> FakeStore:
        return FakeStore(
            {_K_IDENTITY: json.dumps({"version": 2, "agent_id": "ag-old", "token": "tok-old"})}
        )

    def test_unlinked_runtime_returns_not_paired(self) -> None:
        agent = make_agent(
            store=FakeStore(),
            transport=FakeCycleTransport(),
            offline_result_count=lambda: 0,
        )

        result = agent.request_workspace_switch()

        assert result.accepted is False
        assert result.reason == "not_paired"

    def test_active_recognition_prevents_identity_rotation_and_store_close(self) -> None:
        import numpy as np

        from procuremate_agent.inference.event_monitor import MonitorTarget
        from procuremate_agent.inference.recognition_worker import RecognitionFrame
        from procuremate_agent.inference.rolling_buffer import RollingFrameBuffer

        entered, release = threading.Event(), threading.Event()
        validity: list[bool] = []

        def blocked_model(work: RecognitionFrame) -> None:
            entered.set()
            assert release.wait(2)
            validity.append(work.is_current)

        store = self._paired_store()
        agent = make_agent(
            store=store,
            transport=FakeCycleTransport(),
            offline_result_count=lambda: 0,
            workspace_switch_timeout_s=0.02,
        )
        recognition = agent._recognition_manager
        recognition._worker._process = blocked_model
        target = MonitorTarget("camera", NormalizedBox(0.1, 0.1, 0.7, 0.7), "room", "roi", "cat")
        recognition.sync_targets([target])
        recognition.submit_frame(
            target, np.zeros((2, 2, 3), dtype=np.uint8), RollingFrameBuffer(), 1
        )
        try:
            assert entered.wait(1)
            result = agent.request_workspace_switch()
            assert result.accepted is False
            assert result.reason == "capture_wont_stop"
            assert agent.current_token() == "tok-old"
            assert agent.capture_stopped() is False
            release.set()
            assert recognition.stop(timeout_s=2)
            assert validity == [False]
            assert agent.capture_stopped() is True
            assert agent.request_workspace_switch().accepted is True
        finally:
            release.set()
            assert agent.begin_shutdown()

    def test_queue_safety_failure_returns_internal_without_touching_identity(self) -> None:
        store = self._paired_store()

        def failed_queue_read() -> int:
            raise OSError("private storage detail")

        agent = make_agent(
            store=store,
            transport=FakeCycleTransport(),
            offline_result_count=failed_queue_read,
        )

        result = agent.request_workspace_switch()

        assert result.accepted is False
        assert result.reason == "internal"
        assert agent.current_token() == "tok-old"

    def test_cycle_lock_timeout_refuses_without_a_later_identity_commit(self) -> None:
        store = self._paired_store()
        agent = make_agent(
            store=store,
            transport=FakeCycleTransport(),
            offline_result_count=lambda: 0,
            workspace_switch_timeout_s=0.02,
        )
        lock_held = threading.Event()
        release_lock = threading.Event()

        def hold_cycle_boundary() -> None:
            with agent._cycle_activity_lock:  # noqa: SLF001 — deterministic contention seam
                lock_held.set()
                assert release_lock.wait(timeout=2)

        blocker = threading.Thread(target=hold_cycle_boundary)
        blocker.start()
        assert lock_held.wait(timeout=1)

        started_at = time.monotonic()
        result = agent.request_workspace_switch()
        elapsed = time.monotonic() - started_at

        assert result.accepted is False
        assert result.reason == "internal"
        assert elapsed < 0.5
        assert agent.current_token() == "tok-old"

        release_lock.set()
        blocker.join(timeout=1)
        assert not blocker.is_alive()
        # A timed RLock acquisition has no waiter thread or deferred callback;
        # releasing the old cycle later cannot revive the refused request.
        time.sleep(0.03)
        assert agent.current_token() == "tok-old"
        assert agent._workspace_switching is False  # noqa: SLF001

    def test_monitor_manager_lock_timeout_refuses_without_late_commit(self) -> None:
        store = self._paired_store()
        agent = make_agent(
            store=store,
            transport=FakeCycleTransport(),
            offline_result_count=lambda: 0,
            workspace_switch_timeout_s=0.02,
        )
        lock_held = threading.Event()
        release_lock = threading.Event()
        manager = agent._event_monitor_manager  # noqa: SLF001 — contention seam

        def hold_monitor_manager() -> None:
            with manager._lock:  # noqa: SLF001 — deterministic contention seam
                lock_held.set()
                assert release_lock.wait(timeout=2)

        blocker = threading.Thread(target=hold_monitor_manager)
        blocker.start()
        assert lock_held.wait(timeout=1)

        started_at = time.monotonic()
        result = agent.request_workspace_switch()
        elapsed = time.monotonic() - started_at

        assert result.accepted is False
        assert result.reason == "capture_wont_stop"
        assert elapsed < 0.5
        assert agent.current_token() == "tok-old"
        release_lock.set()
        blocker.join(timeout=1)
        assert not blocker.is_alive()
        time.sleep(0.03)
        assert agent.current_token() == "tok-old"

    def test_secure_store_commit_crossing_deadline_rolls_identity_back(self) -> None:
        now = [0.0]

        class DeadlineCrossingStore(FakeStore):
            def delete_secret(self, name: str) -> None:
                super().delete_secret(name)
                if name == _K_IDENTITY:
                    now[0] = 2.0

        store = DeadlineCrossingStore(
            {_K_IDENTITY: json.dumps({"version": 2, "agent_id": "ag-old", "token": "tok-old"})}
        )
        agent = make_agent(
            store=store,
            transport=FakeCycleTransport(),
            offline_result_count=lambda: 0,
            monotonic=lambda: now[0],
            workspace_switch_timeout_s=1.0,
        )

        result = agent.request_workspace_switch()

        assert result.accepted is False
        assert result.reason == "internal"
        assert agent.current_token() == "tok-old"
        assert agent.identity_transition_ambiguous() is False
        assert agent._workspace_switching is False  # noqa: SLF001

    @pytest.mark.parametrize("delete_mode", ["raise", "silent"])
    def test_identity_delete_failure_refuses_switch_and_restores_staged_pairing(
        self,
        tmp_path: Path,
        delete_mode: str,
    ) -> None:
        from procuremate_agent.relink_note import RelinkNoteStore

        pending_pairing = "staged-pairing-secret"
        store = IdentityDeleteFailureStore(
            {
                _K_IDENTITY: json.dumps({"version": 2, "agent_id": "ag-old", "token": "tok-old"}),
                _K_PENDING_PAIRING: pending_pairing,
            },
            mode=delete_mode,
        )
        notes = RelinkNoteStore(tmp_path / "relink_note.json")
        runtime = RuntimeState()
        runtime.mark_paired("ag-old")
        agent = make_agent(
            store=store,
            transport=FakeCycleTransport(),
            runtime=runtime,
            offline_result_count=lambda: 0,
            relink_notes=notes,
        )

        result = agent.request_workspace_switch()

        assert result.accepted is False
        assert result.reason == "internal"
        assert store.identity_delete_attempts == 1
        assert agent.current_token() == "tok-old"
        assert store.get_secret(_K_PENDING_PAIRING) == pending_pairing
        assert notes.read() is None
        snapshot = runtime.snapshot()
        assert snapshot["paired"] is True
        assert snapshot["relink_note"] is None
        assert agent._event_ready.is_set()  # noqa: SLF001 — old monitoring resumed

    def test_failed_identity_rollback_enters_terminal_ambiguous_state(self) -> None:
        store = IdentityRollbackFailureStore(
            {_K_IDENTITY: json.dumps({"version": 2, "agent_id": "ag-old", "token": "tok-old"})}
        )
        runtime = RuntimeState()
        runtime.mark_paired("ag-old")
        agent = make_agent(
            store=store,
            transport=FakeCycleTransport(),
            runtime=runtime,
            offline_result_count=lambda: 0,
        )

        result = agent.request_workspace_switch()

        assert result.accepted is False
        assert result.reason == "internal"
        assert store.get_secret(_K_IDENTITY) is None
        assert agent.identity_transition_ambiguous() is True
        assert agent._workspace_switching is True  # noqa: SLF001 — terminal fence is the contract
        assert agent._event_ready.is_set() is False  # noqa: SLF001 — monitoring was not resumed
        snapshot = runtime.snapshot()
        assert snapshot["paired"] is True
        assert "monitoring is paused" in snapshot["authentication_required"]
        assert "Restart ProcureMate Desktop" in snapshot["monitoring_fault"]
        with pytest.raises(RuntimeError, match="requires application restart"):
            agent.ensure_paired()

    def test_offline_result_refuses_switch_and_wakes_old_monitoring(self) -> None:
        store = self._paired_store()
        agent = make_agent(
            store=store,
            transport=FakeCycleTransport(),
            offline_result_count=lambda: 1,
        )

        result = agent.request_workspace_switch()
        assert result.accepted is False
        assert result.reason == "pending_evidence"

        assert agent.current_token() == "tok-old"
        assert store.get_secret(_K_IDENTITY) is not None
        assert agent._event_ready.is_set()  # noqa: SLF001 — refusal wakeup is the contract

    def test_unreported_drops_stay_with_old_workspace_until_its_report_finishes(self) -> None:
        store = self._paired_store()
        drops_since_report = [2]
        transport = FakeCycleTransport(dropped_total=2, dropped_since_report=2)
        agent = make_agent(
            store=store,
            transport=transport,
            offline_result_count=lambda: 0,
            unreported_dropped_result_count=lambda: drops_since_report[0],
        )

        refused = agent.request_workspace_switch()

        assert refused.accepted is False
        assert refused.reason == "pending_evidence"
        assert agent.current_token() == "tok-old"

        # Model the old identity's successful heartbeat acknowledgement. Only
        # after that durable counter reaches zero may the tenant boundary move.
        drops_since_report[0] = 0
        transport.dropped_since_report = 0
        accepted = agent.request_workspace_switch()
        assert accepted.accepted is True

        store.set_secret(
            _K_IDENTITY,
            json.dumps({"version": 2, "agent_id": "ag-new", "token": "tok-new"}),
        )
        new_identity = agent.ensure_paired()
        agent.run_cycle(new_identity)

        assert transport.heartbeat_calls[-1]["dropped_results_since_report"] == 0

    def test_parked_results_survive_switch_refusals_until_delivered(self, tmp_path: Path) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        row = buf.enqueue("/api/agent/results", {"camera_id": "cam-1"})
        buf.park(row, status=403, code="plan_required", now=0.0)
        parked = buf.due_parked(3600.0)
        losses = LossCounters(SILENT_LOSS_CAUSES)
        agent = make_agent(
            store=self._paired_store(),
            transport=FakeCycleTransport(),
            offline_result_count=buf.count,
            unreported_dropped_result_count=lambda: buf.drop_counts()[1],
            parked_result_count=buf.parked_count,
            silent_losses=losses,
        )

        try:
            for _ in range(2):
                refused = agent.request_workspace_switch()
                assert refused.accepted is False
                assert refused.reason == "pending_evidence"
                assert agent.current_token() == "tok-old"
                assert agent._event_ready.is_set()
                assert buf.due_parked(3600.0) == parked
                assert buf.parked_counts() == {"plan_required": 1}
                assert buf.drop_counts() == (0, 0)
                assert losses.report()["results_parked_expired"]["total"] == 0

            # A successful delivery removes the parked row. Any newer FIFO row
            # must still be delivered under the original identity before switching.
            queued = buf.enqueue("/api/agent/results", {"camera_id": "cam-2"})
            buf.remove_parked(row)
            assert agent.request_workspace_switch().reason == "pending_evidence"
            assert [item.id for item in buf.pending()] == [queued]
            buf.remove(queued)
            assert agent.request_workspace_switch().accepted is True
            assert buf.drop_counts() == (0, 0)
            assert losses.report()["results_parked_expired"]["total"] == 0
        finally:
            buf.close()

    def test_expired_parked_results_block_switch_until_the_old_workspace_reports_loss(
        self, tmp_path: Path
    ) -> None:
        buf = OfflineBuffer(tmp_path / "buf.db")
        row = buf.enqueue("/api/agent/results", {"camera_id": "cam-1"})
        buf.park(row, status=404, code="camera_not_found", now=0.0)
        losses = LossCounters(SILENT_LOSS_CAUSES)
        agent = make_agent(
            store=self._paired_store(),
            transport=FakeCycleTransport(),
            offline_result_count=buf.count,
            unreported_dropped_result_count=lambda: buf.drop_counts()[1],
            parked_result_count=buf.parked_count,
            silent_losses=losses,
        )
        try:
            assert agent.request_workspace_switch().reason == "pending_evidence"
            # Model the transport's normal expiry and named loss accounting, not
            # a workspace-switch side effect. The old identity must report it.
            expired = buf.expire_parked(72 * 3600 + 1, max_age_s=72 * 3600, max_rows=2000)
            assert expired == 1
            losses.add("results_parked_expired", expired)
            assert buf.parked_counts() == {}
            for _ in range(2):
                refused = agent.request_workspace_switch()
                assert refused.reason == "pending_evidence"
                assert refused.accepted is False
                assert agent.current_token() == "tok-old"
                assert buf.drop_counts() == (1, 1)
                assert losses.report()["results_parked_expired"]["total"] == 1

            buf.acknowledge_drops(1)
            assert agent.request_workspace_switch().accepted is True
            assert buf.drop_counts() == (1, 0)
            assert losses.report()["results_parked_expired"]["total"] == 1
        finally:
            buf.close()

    def test_parked_count_failure_keeps_identity_and_resumes_monitoring(
        self, caplog: pytest.LogCaptureFixture
    ) -> None:
        def fail() -> int:
            raise OSError("private parked storage detail")

        agent = make_agent(
            store=self._paired_store(),
            transport=FakeCycleTransport(),
            parked_result_count=fail,
        )
        refused = agent.request_workspace_switch()
        assert refused.accepted is False
        assert refused.reason == "internal"
        assert agent.current_token() == "tok-old"
        assert agent._event_ready.is_set()
        assert "OSError" in caplog.text
        assert "private parked storage detail" not in caplog.text

    @pytest.mark.parametrize(
        ("offline", "dropped", "expected"),
        [
            (0, 0, None),
            (1, 0, "camera_view_pending_evidence"),
            (0, 1, "camera_view_pending_evidence"),
        ],
    )
    def test_camera_view_guard_does_not_consult_parked_results(
        self, offline: int, dropped: int, expected: str | None
    ) -> None:
        def parked_count() -> int:
            raise AssertionError("camera viewing must not inspect parked results")

        camera = fake_camera("192.0.2.1", "02:00:00:00:00:01")
        camera.cloud_provider = None
        camera.cloud_device_id = None
        runtime = RuntimeState()
        runtime.set_discovered([camera])
        connected = FakeConnectedStore()
        authorizations: list[str] = []

        def authorize(assertion: str) -> dict[str, Any]:
            authorizations.append(assertion)
            return {
                "camera_id": "44444444-4444-4444-8444-444444444444",
                "owner_agent_id": "55555555-5555-4555-8555-555555555555",
                "ip": camera.ip,
                "mac": camera.mac,
                "expires_at": "2099-01-01T00:00:00Z",
            }

        agent = make_agent(
            store=self._paired_store(),
            transport=SimpleNamespace(authorize_camera_view=authorize),
            runtime=runtime,
            connected_store=connected,
            offline_result_count=lambda: offline,
            unreported_dropped_result_count=lambda: dropped,
            parked_result_count=parked_count,
        )

        assert agent.enable_camera_view("signed-view", camera.identity_key) == expected
        assert authorizations == (["signed-view"] if expected is None else [])
        assert len(connected.all(include_view_only=True)) == (1 if expected is None else 0)

    def test_capture_backend_that_did_not_quiesce_refuses_switch(self) -> None:
        class StuckThread:
            def join(self, timeout: float | None = None) -> None:
                assert timeout == pytest.approx(6.0, abs=0.05)

            def is_alive(self) -> bool:
                return True

        store = self._paired_store()
        agent = make_agent(
            store=store,
            transport=FakeCycleTransport(),
            offline_result_count=lambda: 0,
        )
        stopped = threading.Event()
        manager = agent._event_monitor_manager  # noqa: SLF001 — stuck-backend seam
        with manager._lock:  # noqa: SLF001
            manager._workers["cam-stuck"] = SimpleNamespace(  # type: ignore[assignment]  # noqa: SLF001
                target=SimpleNamespace(camera_id="cam-stuck"),
                stop_event=stopped,
                thread=StuckThread(),
                release_thread=None,
            )

        result = agent.request_workspace_switch()
        assert result.accepted is False
        assert result.reason == "capture_wont_stop"

        assert stopped.is_set()
        assert agent.current_token() == "tok-old"
        with manager._lock:  # noqa: SLF001
            manager._workers.clear()  # noqa: SLF001

    def test_empty_queues_commit_switch_and_worker_cleanup_cannot_replace_reason(
        self, tmp_path: Path
    ) -> None:
        from procuremate_agent.relink_note import RelinkNoteStore

        notes = RelinkNoteStore(tmp_path / "relink_note.json")
        store = self._paired_store()
        agent = make_agent(
            store=store,
            transport=FakeCycleTransport(),
            offline_result_count=lambda: 0,
            relink_notes=notes,
        )
        old_identity = Identity(agent_id="ag-old", token="tok-old")

        result = agent.request_workspace_switch()
        assert result.accepted is True
        assert result.reason is None
        assert store.get_secret(_K_IDENTITY) is None
        note = notes.read()
        assert note is not None
        assert note.reason == "workspace_switch"

        # Simulate _run_agent_worker unwinding the old run_forever call. The old
        # generation no longer owns identity, so its default cloud-rejection
        # cleanup is a no-op and cannot overwrite the explicit reason.
        assert agent.prepare_for_relink(expected_identity=old_identity) is False
        unchanged_note = notes.read()
        assert unchanged_note is not None
        assert unchanged_note.reason == "workspace_switch"

    def test_switch_waits_for_cycle_then_refuses_queue_created_during_it(self) -> None:
        cycle_entered = threading.Event()
        release_cycle = threading.Event()
        buffered_results = [0]

        class BlockedConfigTransport(FakeCycleTransport):
            def fetch_camera_config(self) -> list[dict[str, Any]] | None:
                cycle_entered.set()
                assert release_cycle.wait(timeout=2)
                return None

        store = self._paired_store()
        agent = make_agent(
            store=store,
            transport=BlockedConfigTransport(),
            offline_result_count=lambda: buffered_results[0],
        )
        cycle = threading.Thread(
            target=agent.run_cycle,
            args=(Identity(agent_id="ag-old", token="tok-old"),),
        )
        switch_results: list[WorkspaceSwitchResult] = []
        switch_started = threading.Event()

        def switch() -> None:
            switch_started.set()
            switch_results.append(agent.request_workspace_switch())

        cycle.start()
        assert cycle_entered.wait(timeout=1)
        switch_thread = threading.Thread(target=switch)
        switch_thread.start()
        assert switch_started.wait(timeout=1)
        time.sleep(0.02)
        assert switch_results == []
        assert agent.current_token() == "tok-old"

        buffered_results[0] = 1
        release_cycle.set()
        cycle.join(timeout=2)
        switch_thread.join(timeout=2)

        assert not cycle.is_alive()
        assert not switch_thread.is_alive()
        assert len(switch_results) == 1
        assert switch_results[0].accepted is False
        assert switch_results[0].reason == "pending_evidence"
        assert agent.current_token() == "tok-old"

    def test_switch_waits_for_blocked_heartbeat_and_fences_its_late_result(self) -> None:
        heartbeat_entered = threading.Event()
        release_heartbeat = threading.Event()

        class BlockedHeartbeatTransport(FakeCycleTransport):
            def heartbeat(self, payload: dict[str, Any]) -> bool:
                self.heartbeat_calls.append(payload)
                heartbeat_entered.set()
                assert release_heartbeat.wait(timeout=2)
                return True

        store = self._paired_store()
        runtime = RuntimeState()
        runtime.mark_paired("ag-old")
        transport = BlockedHeartbeatTransport(dropped_total=2, dropped_since_report=2)
        agent = make_agent(
            store=store,
            transport=transport,
            runtime=runtime,
            offline_result_count=lambda: 0,
        )
        old_identity = Identity(agent_id="ag-old", token="tok-old")
        assert agent._start_dedicated_heartbeat(old_identity, None) is True  # noqa: SLF001
        assert heartbeat_entered.wait(timeout=1)

        switch_results: list[WorkspaceSwitchResult] = []
        switch = threading.Thread(
            target=lambda: switch_results.append(agent.request_workspace_switch())
        )
        switch.start()
        time.sleep(0.02)

        assert switch_results == []
        assert store.get_secret(_K_IDENTITY) is not None

        release_heartbeat.set()
        switch.join(timeout=2)

        assert not switch.is_alive()
        assert len(switch_results) == 1
        assert switch_results[0].accepted is True
        assert store.get_secret(_K_IDENTITY) is None
        # Stop was requested while heartbeat() was blocked, so its stale return
        # cannot acknowledge old-tenant drop state or rewrite the relinking UI.
        assert transport.acknowledged_drops == []
        assert runtime.snapshot()["paired"] is False

    def test_switch_refuses_if_an_inflight_heartbeat_cannot_stop_in_time(
        self,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        heartbeat_entered = threading.Event()
        release_heartbeat = threading.Event()
        successor_heartbeat = threading.Event()

        class StuckHeartbeatTransport(FakeCycleTransport):
            def heartbeat(self, payload: dict[str, Any]) -> bool:
                self.heartbeat_calls.append(payload)
                heartbeat_entered.set()
                if len(self.heartbeat_calls) >= 2:
                    successor_heartbeat.set()
                assert release_heartbeat.wait(timeout=2)
                return True

        monkeypatch.setattr("procuremate_agent.main._HEARTBEAT_STOP_TIMEOUT_S", 0.01)
        store = self._paired_store()
        runtime = RuntimeState()
        runtime.mark_paired("ag-old")
        transport = StuckHeartbeatTransport(dropped_total=1, dropped_since_report=1)
        agent = make_agent(
            store=store,
            transport=transport,
            runtime=runtime,
            offline_result_count=lambda: 0,
        )
        assert agent._start_dedicated_heartbeat(  # noqa: SLF001
            Identity(agent_id="ag-old", token="tok-old"),
            None,
        )
        assert heartbeat_entered.wait(timeout=1)

        result = agent.request_workspace_switch()

        assert result.accepted is False
        assert result.reason == "internal"
        assert agent.current_token() == "tok-old"
        assert runtime.snapshot()["paired"] is True

        release_heartbeat.set()
        assert successor_heartbeat.wait(timeout=1)
        monkeypatch.setattr("procuremate_agent.main._HEARTBEAT_STOP_TIMEOUT_S", 1.0)
        heartbeat_stopped, _context = agent._quiesce_dedicated_heartbeat()  # noqa: SLF001
        assert heartbeat_stopped is True
        assert len(transport.heartbeat_calls) >= 2
        # The stopped generation is fenced, while its successor resumes normal
        # reporting for the still-durable old identity.
        assert transport.acknowledged_drops == [1]


# ---------------------------------------------------------------------------
# Heartbeat: a run of failures is said out loud, then cleared on recovery
# ---------------------------------------------------------------------------


class _HeartbeatTransport:
    def __init__(self, outcomes: list[bool]) -> None:
        self._outcomes = list(outcomes)
        self.acknowledged: list[int] = []

    def dropped_results(self) -> tuple[int, int]:
        return (0, 0)

    def heartbeat(self, _payload: dict) -> bool:
        return self._outcomes.pop(0)

    def acknowledge_dropped_results(self, n: int) -> None:
        self.acknowledged.append(n)


class TestHeartbeatUnreachable:
    def test_offline_message_explains_the_limit_without_promising_kept_results(self) -> None:
        assert "results are kept" not in _CLOUD_UNREACHABLE_MESSAGE
        assert "monitoring continues" not in _CLOUD_UNREACHABLE_MESSAGE
        assert "internet or VPN" in _CLOUD_UNREACHABLE_MESSAGE
        assert "cameras can’t name products" in _CLOUD_UNREACHABLE_MESSAGE
        assert "within two hours shelf activity stops being recorded" in _CLOUD_UNREACHABLE_MESSAGE

    def test_three_failed_heartbeats_surface_a_cloud_error_one_success_clears_it(self) -> None:
        runtime = RuntimeState()
        runtime.mark_paired("ag-1")
        agent = make_agent(store=FakeStore(), transport=FakeCycleTransport(), runtime=runtime)
        transport = _HeartbeatTransport([False, False, False, True])

        agent._send_heartbeat(transport)
        agent._send_heartbeat(transport)
        assert runtime.snapshot()["cloud_error"] is None  # a blip is not news
        agent._send_heartbeat(transport)
        error = runtime.snapshot()["cloud_error"]
        assert error == _CLOUD_UNREACHABLE_MESSAGE

        agent._send_heartbeat(transport)
        assert runtime.snapshot()["cloud_error"] is None

    def test_a_recovered_heartbeat_asks_for_a_recognition_check_at_once(self) -> None:
        runtime = RuntimeState()
        runtime.mark_paired("ag-1")
        agent = make_agent(store=FakeStore(), transport=FakeCycleTransport(), runtime=runtime)
        requested: list[int] = []
        agent.set_recognition_configuration_provider(
            lambda: False, recheck=lambda: requested.append(1)
        )
        transport = _HeartbeatTransport([True, False, False, True, True])

        agent._send_heartbeat(transport)
        assert requested == []  # nothing was lost, nothing to recover
        agent._send_heartbeat(transport)
        agent._send_heartbeat(transport)
        assert requested == []
        agent._send_heartbeat(transport)  # the network is back
        assert requested == [1]
        agent._send_heartbeat(transport)
        assert requested == [1]

    def test_a_failing_recheck_request_does_not_fail_the_heartbeat(self) -> None:
        runtime = RuntimeState()
        runtime.mark_paired("ag-1")
        agent = make_agent(store=FakeStore(), transport=FakeCycleTransport(), runtime=runtime)

        def broken() -> None:
            raise RuntimeError("recheck exploded")

        agent.set_recognition_configuration_provider(lambda: False, recheck=broken)
        transport = _HeartbeatTransport([False, True])
        agent._send_heartbeat(transport)
        agent._send_heartbeat(transport)
        assert agent._heartbeat_failures == 0

    def test_the_heartbeat_reports_whether_recognition_is_reading(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        transport = FakeCycleTransport()
        agent = make_agent(store=FakeStore(), transport=transport)
        identity = Identity(agent_id="ag-1", token="tok")
        ready = True
        monkeypatch.setattr(agent._recognition_manager, "recognition_ready", lambda: ready)
        agent.run_cycle(identity)
        assert transport.heartbeat_calls[-1]["recognition_ready"] is True
        ready = False
        agent.run_cycle(identity)
        assert transport.heartbeat_calls[-1]["recognition_ready"] is False

        def broken() -> bool:
            raise RuntimeError("readiness exploded")

        monkeypatch.setattr(agent._recognition_manager, "recognition_ready", broken)
        agent.run_cycle(identity)
        # Liveness still ships; an unknown readiness is not reported as reading.
        assert transport.heartbeat_calls[-1]["recognition_ready"] is False

    def test_a_broken_parked_result_read_still_ships_the_heartbeat(self) -> None:
        class BrokenParkedTransport(FakeCycleTransport):
            def parked_results(self) -> dict[str, int]:
                raise OSError("database is locked")

        transport = BrokenParkedTransport()
        agent = make_agent(store=FakeStore(), transport=transport)
        agent.run_cycle(Identity(agent_id="ag-1", token="tok"))
        assert transport.heartbeat_calls[-1]["parked_results"] == {}

    def test_the_heartbeat_says_why_recognition_is_not_reading(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        runtime = RuntimeState()
        transport = FakeCycleTransport()
        agent = make_agent(store=FakeStore(), transport=transport, runtime=runtime)
        identity = Identity(agent_id="ag-1", token="tok")
        ready = False
        monkeypatch.setattr(agent._recognition_manager, "recognition_ready", lambda: ready)
        runtime.set_recognition_state(ready=False, fault="Camera recognition is paused. " * 20)

        agent.run_cycle(identity)
        # The Desktop window's own sentence, bounded for the heartbeat.
        fault = transport.heartbeat_calls[-1]["recognition_fault"]
        assert fault.startswith("Camera recognition is paused.")
        assert len(fault) == 300

        ready = True
        runtime.set_recognition_state(ready=True, fault=None)
        agent.run_cycle(identity)
        assert transport.heartbeat_calls[-1]["recognition_fault"] is None

    def test_heartbeat_failures_do_not_overwrite_a_pairing_message(self) -> None:
        runtime = RuntimeState()
        runtime.mark_paired("ag-1")
        runtime.set_cloud_error("Camera Helper update required.")
        agent = make_agent(store=FakeStore(), transport=FakeCycleTransport(), runtime=runtime)
        transport = _HeartbeatTransport([False, False, False, True])

        for _ in range(3):
            agent._send_heartbeat(transport)
        assert runtime.snapshot()["cloud_error"] == "Camera Helper update required."

        agent._send_heartbeat(transport)
        # Recovery clears only the message this loop set — never someone else's.
        assert runtime.snapshot()["cloud_error"] == "Camera Helper update required."

    def test_a_rejected_identity_is_not_mistaken_for_an_unreachable_cloud(self) -> None:
        runtime = RuntimeState()
        runtime.mark_paired("ag-1")
        agent = make_agent(store=FakeStore(), transport=FakeCycleTransport(), runtime=runtime)
        transport = _HeartbeatTransport([False, False, False, False])

        # The transport's 401 callback publishes this before heartbeat() returns False.
        runtime.set_authentication_required("Link this Camera Helper again.")
        for _ in range(4):
            agent._send_heartbeat(transport)

        assert runtime.snapshot()["cloud_error"] is None

    def test_relinking_clears_a_stale_unreachable_message_so_the_code_shows(self) -> None:
        runtime = RuntimeState()
        runtime.mark_paired("ag-1")
        store = FakeStore()
        store.set_secret(
            _K_IDENTITY, json.dumps({"version": 2, "agent_id": "ag-1", "token": "tok"})
        )
        agent = make_agent(store=store, transport=FakeCycleTransport(), runtime=runtime)
        for _ in range(3):
            agent._send_heartbeat(_HeartbeatTransport([False]))
        assert runtime.snapshot()["cloud_error"] is not None

        agent.prepare_for_relink()

        assert runtime.snapshot()["cloud_error"] is None
        assert runtime.snapshot()["paired"] is False


class TestPhoneSetupCommit:
    def test_remembers_connection_without_counting_and_replay_preserves_newer_settings(
        self, tmp_path: Path
    ) -> None:
        from dataclasses import replace

        from procuremate_agent.phone_setup.pending import PendingSetup

        agent_id = "11111111-1111-4111-8111-111111111111"
        session_id = "22222222-2222-4222-8222-222222222222"
        camera_id = "33333333-3333-4333-8333-333333333333"
        room_id = "44444444-4444-4444-8444-444444444444"
        box = {"x": 0.1, "y": 0.1, "width": 0.5, "height": 0.5}
        pending = PendingSetup(
            agent_id,
            session_id,
            room_id,
            box,
            ConnectedCamera(camera_id, "AA:BB:CC:DD:EE:FF", ip="192.168.1.50"),
        )
        receipt = {
            "id": session_id,
            "agent_id": agent_id,
            "state": "committed",
            "committed_camera_id": camera_id,
            "prepared": {"camera_id": camera_id, "room_id": room_id, "monitoring_box": box},
        }
        config = [{"camera_id": camera_id, "room_id": room_id, "monitoring_box": box}]
        connected = ConnectedCameraStore(tmp_path / "connected.json")
        agent = make_agent(
            store=FakeStore(), transport=FakeCycleTransport(), connected_store=connected
        )
        agent._persist_identity(Identity(agent_id, FIXED_TOKEN))
        assert not agent.finish_phone_setup(pending, receipt, [])  # Paused/removed.
        assert connected.all() == []
        assert agent.finish_phone_setup(pending, receipt, config)
        saved = connected.get(camera_id)
        assert saved is not None and saved.monitoring_box is None
        newer = replace(saved, monitoring_box={"x": 0.2, "y": 0.2, "width": 0.6, "height": 0.6})
        connected.upsert(newer)
        assert agent.finish_phone_setup(pending, receipt, config)
        assert connected.get(camera_id) == newer
        agent._workspace_switching = True
        assert not agent.finish_phone_setup(pending, receipt, config)
        assert connected.get(camera_id) == newer


class TestRecognitionRefreshRequests:
    def test_config_refusal_refresh_does_not_wait_for_frame_diagnostics(self) -> None:
        runtime = RuntimeState()
        runtime.mark_paired("ag-1")
        agent = make_agent(store=FakeStore(), transport=FakeCycleTransport(), runtime=runtime)
        finished = threading.Event()

        def refuse() -> None:
            agent._recognition_manager._on_clip_refusal(
                409, "monitoring_config_changed", is_current=lambda: True
            )
            finished.set()

        worker = threading.Thread(target=refuse)
        with agent._recognition_manager._lock:
            worker.start()
            completed_without_frame_lock = finished.wait(0.5)
        worker.join(timeout=2.0)
        assert not worker.is_alive()
        assert completed_without_frame_lock
        assert agent._event_ready.is_set()
        assert runtime.snapshot()["scan_requested"] is False

    def test_config_refresh_sees_relinking_without_collecting_diagnostics(self) -> None:
        runtime = RuntimeState()
        runtime.mark_paired("ag-1")
        agent = make_agent(store=FakeStore(), transport=FakeCycleTransport(), runtime=runtime)
        diagnostics_calls: list[bool] = []
        runtime.set_diagnostics_provider(lambda: diagnostics_calls.append(True) or {})
        runtime.mark_relinking()
        assert not agent.request_config_sync_now()
        assert not agent._event_ready.is_set()
        assert diagnostics_calls == []

    def test_forced_and_unforced_readiness_flags(self) -> None:
        agent = make_agent(store=FakeStore(), transport=FakeCycleTransport())
        requested: list[bool] = []
        agent.set_recognition_configuration_provider(
            lambda: False, recheck=lambda *, force=False: requested.append(force)
        )
        agent._request_recognition_recheck(force=True)
        agent._request_recognition_recheck()
        assert requested == [True, False]

    def test_a_heartbeat_that_asks_for_a_recognition_check_starts_one(self) -> None:
        transport = FakeCycleTransport()
        agent = make_agent(store=FakeStore(), transport=transport)
        requested: list[bool] = []
        agent.set_recognition_configuration_provider(
            lambda: False, recheck=lambda *, force=False: requested.append(force)
        )
        identity = Identity(agent_id="ag-1", token="tok")
        agent.run_cycle(identity)
        assert requested == []  # an older reply, or a fake without the method
        transport.asks_recognition_recheck = lambda: True  # type: ignore[attr-defined]
        agent.run_cycle(identity)
        assert requested == [False]
        transport.heartbeat_success = False
        agent.run_cycle(identity)
        assert requested == [False]

    def test_unforced_recheck_keeps_zero_argument_callers(self) -> None:
        agent = make_agent(store=FakeStore(), transport=FakeCycleTransport())
        requested: list[int] = []
        agent.set_recognition_configuration_provider(
            lambda: False, recheck=lambda: requested.append(1)
        )
        agent._request_recognition_recheck()
        assert requested == [1]

    def test_config_refresh_wakes_without_claiming_a_scan(self) -> None:
        runtime = RuntimeState()
        runtime.mark_paired("ag-1")
        now = [0.0]
        agent = make_agent(
            store=FakeStore(),
            transport=FakeCycleTransport(),
            runtime=runtime,
            monotonic=lambda: now[0],
        )
        assert agent.request_config_sync_now()
        assert agent._event_ready.is_set()
        assert runtime.snapshot()["scan_requested"] is False
        agent._event_ready.clear()
        now[0] = 59.999
        assert not agent.request_config_sync_now()
        assert not agent._event_ready.is_set()
        now[0] = 60.0
        assert agent.request_config_sync_now()
        assert agent._event_ready.is_set()
        assert runtime.snapshot()["scan_requested"] is False

    @pytest.mark.parametrize("state", ["unpaired", "stopping", "closing"])
    def test_config_refresh_does_not_wake_an_inactive_agent(self, state: str) -> None:
        runtime = RuntimeState()
        if state != "unpaired":
            runtime.mark_paired("ag-1")
        stop = threading.Event()
        agent = make_agent(
            store=FakeStore(),
            transport=FakeCycleTransport(),
            runtime=runtime,
            stop_event=stop,
        )
        if state == "stopping":
            stop.set()
        agent._closing = state == "closing"
        assert not agent.request_config_sync_now()
        assert not agent._event_ready.is_set()
        assert runtime.snapshot()["scan_requested"] is False

    def test_config_refresh_needs_identity_without_a_runtime_surface(self) -> None:
        store = FakeStore()
        agent = make_agent(store=store, transport=FakeCycleTransport())
        assert not agent.request_config_sync_now()
        store.set_secret(
            _K_IDENTITY, json.dumps({"version": 2, "agent_id": "ag-1", "token": "token"})
        )
        assert agent.request_config_sync_now()

    def test_runtime_refusal_callbacks_reach_the_forced_check_and_config_wake(self) -> None:
        runtime = RuntimeState()
        runtime.mark_paired("ag-1")
        agent = make_agent(store=FakeStore(), transport=FakeCycleTransport(), runtime=runtime)
        requested: list[bool] = []
        agent.set_recognition_configuration_provider(
            lambda: False, recheck=lambda *, force=False: requested.append(force)
        )
        agent._recognition_manager._on_clip_refusal(
            503, "recognition_not_configured", is_current=lambda: True
        )
        assert requested == [True]
        agent._recognition_manager._on_clip_refusal(
            409, "monitoring_config_changed", is_current=lambda: True
        )
        assert agent._event_ready.is_set()
        assert runtime.snapshot()["scan_requested"] is False


class TestCameraCounterHeartbeat:
    CAMERA = "11111111-1111-4111-8111-111111111111"

    def test_reports_every_five_minutes_and_acknowledges_only_success(self) -> None:
        from procuremate_agent.inference.diagnostics import CameraCounters

        counters = CameraCounters()
        counters.add(self.CAMERA, "frames", 7)
        now = [0.0]
        transport = FakeCycleTransport(heartbeat_success=False)
        agent = make_agent(
            store=FakeStore(),
            transport=transport,
            camera_counters=counters,
            monotonic=lambda: now[0],
            offline_result_count=lambda: 12,
        )
        assert agent._recognition_manager._camera_counters is counters
        agent._send_heartbeat(transport)
        assert transport.heartbeat_calls[-1]["camera_counters"] == {self.CAMERA: {"frames": 7}}
        assert transport.heartbeat_calls[-1]["queued_results"] == 12
        assert counters.report().payload == {self.CAMERA: {"frames": 7}}

        transport.heartbeat_success = True
        now[0] = 299.999
        agent._send_heartbeat(transport)
        assert "camera_counters" not in transport.heartbeat_calls[-1]
        assert "queued_results" not in transport.heartbeat_calls[-1]
        assert counters.report().payload == {self.CAMERA: {"frames": 7}}
        counters.add(self.CAMERA, "frames", 2)
        now[0] = 300.0
        agent._send_heartbeat(transport)
        assert transport.heartbeat_calls[-1]["camera_counters"] == {self.CAMERA: {"frames": 9}}
        assert counters.report().payload == {}

    def test_counts_arriving_during_the_send_survive_its_acknowledgement(self) -> None:
        from procuremate_agent.inference.diagnostics import CameraCounters

        counters = CameraCounters()
        counters.add(self.CAMERA, "reads", 1)

        class CountingTransport(FakeCycleTransport):
            def heartbeat(inner_self, payload: dict) -> bool:
                counters.add(self.CAMERA, "reads", 2)
                return super().heartbeat(payload)

        transport = CountingTransport()
        agent = make_agent(store=FakeStore(), transport=transport, camera_counters=counters)
        agent._send_heartbeat(transport)
        assert transport.heartbeat_calls[-1]["camera_counters"] == {self.CAMERA: {"reads": 1}}
        assert counters.report().payload == {self.CAMERA: {"reads": 2}}

    def test_oversized_report_falls_back_to_four_without_acknowledging_the_rest(self) -> None:
        from procuremate_agent.inference.diagnostics import CAMERA_COUNTER_KEYS, CameraCounters

        counters = CameraCounters()
        for index in range(16):
            camera = f"11111111-1111-4111-8111-{index:012d}"
            for key in CAMERA_COUNTER_KEYS:
                if key.endswith("_max"):
                    counters.observe_max(camera, key, 10_000_000)
                else:
                    counters.add(camera, key, 10_000_000)
        # The existing parked gauge also occupies bytes in the same request.
        transport = FakeCycleTransport(parked={f"refusal_{index:030d}": 1 for index in range(600)})
        agent = make_agent(store=FakeStore(), transport=transport, camera_counters=counters)
        agent._send_heartbeat(transport)
        payload = transport.heartbeat_calls[-1]
        assert len(payload["camera_counters"]) == 4
        assert len(json.dumps(payload).encode("utf-8")) <= 48_000
        assert len(counters.report().payload) == 12

    def test_oversized_fallback_omits_counters_without_acknowledging_them(self) -> None:
        from procuremate_agent.inference.diagnostics import CameraCounters

        counters = CameraCounters()
        counters.add(self.CAMERA, "frames")
        transport = FakeCycleTransport(parked={f"refusal_{index:030d}": 1 for index in range(1200)})
        agent = make_agent(store=FakeStore(), transport=transport, camera_counters=counters)
        agent._send_heartbeat(transport)
        assert "camera_counters" not in transport.heartbeat_calls[-1]
        assert counters.report().payload == {self.CAMERA: {"frames": 1}}
        assert transport.heartbeat_calls[-1]["status"] == "online"

    def test_counter_read_failure_does_not_fail_liveness(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        from procuremate_agent.inference.diagnostics import CameraCounters

        counters = CameraCounters()
        transport = FakeCycleTransport()
        agent = make_agent(store=FakeStore(), transport=transport, camera_counters=counters)

        def fail_report(*, max_cameras: int = 16) -> Any:
            raise RuntimeError("synthetic report fault")

        monkeypatch.setattr(counters, "report", fail_report)
        agent._send_heartbeat(transport)
        assert len(transport.heartbeat_calls) == 1
        assert "camera_counters" not in transport.heartbeat_calls[-1]
        assert transport.heartbeat_calls[-1]["status"] == "online"

    def test_successful_relink_clears_private_camera_counts_and_report_cadence(self) -> None:
        from procuremate_agent.inference.diagnostics import CameraCounters

        counters = CameraCounters()
        counters.add(self.CAMERA, "frames")
        transport = FakeCycleTransport(heartbeat_success=False)
        agent = make_agent(
            store=TestRelinkNote()._paired_store(),
            transport=transport,
            camera_counters=counters,
            monotonic=lambda: 0.0,
        )
        agent._send_heartbeat(transport)
        assert agent.prepare_for_relink()
        assert counters.report().payload == {}
        agent._send_heartbeat(transport)
        assert transport.heartbeat_calls[-1]["camera_counters"] == {}

    def test_refused_relink_keeps_private_camera_counts(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        from procuremate_agent.inference.diagnostics import CameraCounters

        counters = CameraCounters()
        counters.add(self.CAMERA, "frames")
        agent = make_agent(
            store=TestRelinkNote()._paired_store(),
            transport=FakeCycleTransport(),
            camera_counters=counters,
        )
        monkeypatch.setattr(agent, "_clear_relink_secrets", lambda *args, **kwargs: False)
        assert not agent.prepare_for_relink()
        assert counters.report().payload == {self.CAMERA: {"frames": 1}}


class TestRunHeartbeatReporting:
    @staticmethod
    def paired_store() -> FakeStore:
        return FakeStore(
            {
                _K_IDENTITY: json.dumps(
                    {"version": 2, "agent_id": "agent-test", "token": "test-final-token"}
                )
            }
        )

    def test_start_metadata_retries_until_first_accepted_heartbeat(self) -> None:
        transport = FakeCycleTransport(heartbeat_success=False)
        agent = make_agent(
            store=FakeStore(),
            transport=transport,
            run_id="90132558-5900-44d0-a0e4-6926715e7182",
            run_started_at="2026-10-19T12:00:00+00:00",
            previous_exit={"kind": "clean", "reason": "app_quit"},
        )
        agent._send_heartbeat(transport)
        transport.heartbeat_success = True
        agent._send_heartbeat(transport)
        agent._send_heartbeat(transport)
        first, accepted, later = transport.heartbeat_calls
        assert first["run_started_at"] == accepted["run_started_at"]
        assert first["previous_exit"] == {"kind": "clean", "reason": "app_quit"}
        assert accepted["previous_exit"] == first["previous_exit"]
        assert "run_started_at" not in later and "previous_exit" not in later
        assert {p["run_id"] for p in transport.heartbeat_calls} == {
            "90132558-5900-44d0-a0e4-6926715e7182"
        }

    @pytest.mark.parametrize("success", [True, False])
    @pytest.mark.parametrize("ready", [True, False])
    def test_final_reports_latest_deltas_even_inside_cadence_and_only_acks_success(
        self,
        success: bool,
        ready: bool,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        from procuremate_agent.inference.diagnostics import CameraCounters

        camera_id = "6870c939-819a-4671-9a39-a9110f3ac337"
        counters = CameraCounters()
        losses = LossCounters(SILENT_LOSS_CAUSES)
        questions = LossCounters(QUESTION_CAUSES)
        transport = FakeCycleTransport(
            dropped_total=9, dropped_since_report=2, parked={"camera_not_found": 2}
        )
        runtime = RuntimeState()
        sent: list[tuple[dict[str, Any], float]] = []

        def send(payload: dict[str, Any], *, timeout_s: float) -> bool:
            sent.append((payload, timeout_s))
            return success

        agent = make_agent(
            store=self.paired_store(),
            transport=transport,
            runtime=runtime,
            camera_counters=counters,
            silent_losses=losses,
            questions_by_cause=questions,
            offline_result_count=lambda: 3,
            final_transport_factory=lambda token: SimpleNamespace(send_final_heartbeat=send),
        )
        agent._send_heartbeat(transport)
        monkeypatch.setattr(agent._recognition_manager, "recognition_ready", lambda: ready)
        runtime.set_recognition_state(ready=ready, fault=None if ready else "Reader unavailable.")
        counters.add(camera_id, "frames", 7)
        losses.add("discarded_on_reset", 2)
        assert agent.send_final_heartbeat("app_quit", 5.0) is success
        assert len(sent) == 1
        payload, timeout = sent[0]
        assert timeout == 5.0
        assert payload["status"] == "offline" and payload["stop_reason"] == "app_quit"
        assert payload["run_id"] == transport.heartbeat_calls[0]["run_id"]
        assert payload["queued_results"] == 3
        assert payload["parked_results"] == {"camera_not_found": 2}
        assert payload["recognition_ready"] is ready
        assert payload["recognition_fault"] == (None if ready else "Reader unavailable.")
        assert payload["dropped_results_total"] == 9
        assert payload["silent_losses"]["discarded_on_reset"]["since_report"] == 2
        assert payload["camera_counters"][camera_id]["frames"] == 7
        assert not any(
            key in payload
            for key in (
                "camera_ids",
                "active_camera_ids",
                "failed_camera_ids",
                "login_rejected_camera_ids",
                "camera_resume_markers",
            )
        )
        assert losses.report()["discarded_on_reset"]["since_report"] == (0 if success else 2)
        assert counters.report().payload.get(camera_id, {}).get("frames", 0) == (
            0 if success else 7
        )
        agent._send_heartbeat(transport)
        assert len(transport.heartbeat_calls) == 1

    @pytest.mark.parametrize("blocked", ["unpaired", "authentication", "store_error"])
    def test_final_skips_missing_or_refused_identity_without_runtime_snapshot(
        self,
        blocked: str,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        runtime = RuntimeState(version="test")
        store = FakeStore() if blocked == "unpaired" else self.paired_store()
        if blocked == "authentication":
            runtime.set_authentication_required("Link again")
        if blocked == "store_error":
            monkeypatch.setattr(
                store, "get_secret", lambda _: (_ for _ in ()).throw(OSError("private-store-error"))
            )
        monkeypatch.setattr(
            runtime,
            "snapshot",
            lambda: (_ for _ in ()).throw(
                AssertionError("final reporting must not gather camera diagnostics")
            ),
        )
        created: list[str] = []
        agent = make_agent(
            store=store,
            runtime=runtime,
            transport=FakeCycleTransport(),
            final_transport_factory=lambda token: created.append(token),
        )
        assert agent.send_final_heartbeat("signal", 2.5) is False
        assert created == []

    def test_final_waits_for_online_send_then_prevents_successor(self) -> None:
        entered, release, final = threading.Event(), threading.Event(), threading.Event()
        order: list[str] = []

        class Transport(FakeCycleTransport):
            def heartbeat(self, payload: dict[str, Any]) -> bool:
                entered.set()
                assert release.wait(2)
                order.append("online")
                return super().heartbeat(payload)

        def send(payload: dict[str, Any], *, timeout_s: float) -> bool:
            order.append("offline")
            final.set()
            return True

        transport = Transport()
        agent = make_agent(
            store=self.paired_store(),
            transport=transport,
            final_transport_factory=lambda _: SimpleNamespace(send_final_heartbeat=send),
        )
        online = threading.Thread(target=lambda: agent._send_heartbeat(transport))
        offline = threading.Thread(target=lambda: agent.send_final_heartbeat("app_quit", 5))
        online.start()
        assert entered.wait(1)
        offline.start()
        try:
            assert not final.wait(0.05)
        finally:
            release.set()
            online.join(2)
            offline.join(2)
        assert not online.is_alive() and not offline.is_alive()
        assert order == ["online", "offline"]
        agent._send_heartbeat(transport)
        assert order == ["online", "offline"]

    @pytest.mark.parametrize("reason,budget", [("system_shutdown", 0.5), ("app_quit", 1.0)])
    def test_final_lock_timeout_still_sends_and_warns(
        self,
        reason: Any,
        budget: float,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        acquired: list[float] = []
        sent: list[dict[str, Any]] = []

        class BusyLock:
            def acquire(self, *, timeout: float) -> bool:
                acquired.append(timeout)
                return False

            def release(self) -> None:
                raise AssertionError("unowned lock released")

        agent = make_agent(
            store=self.paired_store(),
            transport=FakeCycleTransport(),
            final_transport_factory=lambda _: SimpleNamespace(
                send_final_heartbeat=lambda payload, **_: sent.append(payload) or True
            ),
        )
        agent._heartbeat_send_lock = BusyLock()  # type: ignore[assignment]
        with caplog.at_level(logging.WARNING):
            assert agent.send_final_heartbeat(reason, 2.5)
        assert acquired == [budget] and len(sent) == 1
        assert "final heartbeat sent while a regular heartbeat was in flight" in caplog.text

    def test_failed_final_factory_is_safe_and_keeps_pending_counters(
        self,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        losses = LossCounters(SILENT_LOSS_CAUSES)
        losses.add("discarded_on_reset")

        def fail(_token: str) -> Any:
            raise OSError("private-token-and-url")

        agent = make_agent(
            store=self.paired_store(),
            transport=FakeCycleTransport(),
            silent_losses=losses,
            final_transport_factory=fail,
        )
        with caplog.at_level(logging.INFO):
            assert agent.send_final_heartbeat("restart", 5) is False
        assert losses.report()["discarded_on_reset"]["since_report"] == 1
        assert "camera runtime stopping: reason=restart reported=False" in caplog.text
        assert "private-token-and-url" not in caplog.text

    def test_begin_shutdown_forwards_budget(self, monkeypatch: pytest.MonkeyPatch) -> None:
        agent = make_agent(store=FakeStore(), transport=FakeCycleTransport())
        seen: list[dict[str, Any]] = []
        monkeypatch.setattr(agent, "_quiesce_event_monitors", lambda **kw: seen.append(kw) or True)
        assert agent.begin_shutdown(2.0)
        assert seen == [{"timeout_s": 2.0, "permanent": True}]

    @pytest.mark.parametrize("success,lock_acquired", [(True, True), (False, True), (True, False)])
    def test_final_acknowledges_only_its_durable_drop_snapshot(
        self,
        success: bool,
        lock_acquired: bool,
    ) -> None:
        transport = FakeCycleTransport(dropped_total=9, dropped_since_report=2)

        def send(_payload: dict[str, Any], **_kwargs: Any) -> bool:
            transport.dropped_total += 3
            transport.dropped_since_report += 3
            return success

        agent = make_agent(
            store=self.paired_store(),
            transport=transport,
            final_transport_factory=lambda _: SimpleNamespace(send_final_heartbeat=send),
        )
        if not lock_acquired:
            agent._heartbeat_send_lock = SimpleNamespace(  # type: ignore[assignment]
                acquire=lambda **_: False,
                release=lambda: pytest.fail("released unowned lock"),
            )
        assert agent.send_final_heartbeat("app_quit", 5) is success
        assert transport.acknowledged_drops == ([2] if success and lock_acquired else [])
        assert transport.dropped_since_report == (3 if success and lock_acquired else 5)

    def test_default_final_transport_has_no_shutdown_cancellation_or_retries(
        self,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        created: list[tuple[Any, ...]] = []
        stop = threading.Event()
        stop.set()

        def transport_factory(*args: Any, **kwargs: Any) -> Any:
            created.append((args, kwargs))
            return SimpleNamespace(send_final_heartbeat=lambda *_a, **_kw: True)

        monkeypatch.setattr("procuremate_agent.cloud.transport.CloudTransport", transport_factory)
        agent = make_agent(
            store=self.paired_store(),
            transport=FakeCycleTransport(),
            stop_event=stop,
        )
        assert agent.send_final_heartbeat("signal", 2.5)
        assert created == [
            (
                ("https://cloud.test", "test-final-token"),
                {
                    "agent_version": "0.1.0",
                    "stop_event": None,
                    "max_attempts": 1,
                },
            )
        ]

    @pytest.mark.parametrize("change", ["identity", "authentication"])
    def test_final_rechecks_identity_and_auth_after_collecting_telemetry(self, change: str) -> None:
        runtime = RuntimeState(version="test")
        store = self.paired_store()
        sent: list[dict[str, Any]] = []
        losses = LossCounters(SILENT_LOSS_CAUSES)
        losses.add("discarded_on_reset")

        def queued_count() -> int:
            if change == "identity":
                store.delete_secret(_K_IDENTITY)
            else:
                runtime.set_authentication_required("Link again")
            return 4

        agent = make_agent(
            store=store,
            runtime=runtime,
            transport=FakeCycleTransport(),
            silent_losses=losses,
            offline_result_count=queued_count,
            final_transport_factory=lambda _: SimpleNamespace(
                send_final_heartbeat=lambda payload, **_: sent.append(payload) or True
            ),
        )
        assert agent.send_final_heartbeat("app_quit", 5) is False
        assert sent == []
        assert losses.report()["discarded_on_reset"]["since_report"] == 1

    def test_start_metadata_is_one_snapshot_when_accepted_online_send_clears_it(self) -> None:
        previous = {"kind": "clean", "reason": "restart"}
        agent = make_agent(
            store=FakeStore(),
            transport=FakeCycleTransport(),
            run_started_at="2026-10-19T12:00:00+00:00",
            previous_exit=previous,
        )

        class Payload(dict[str, Any]):
            def __setitem__(self, key: str, value: Any) -> None:
                super().__setitem__(key, value)
                if key == "run_started_at":
                    agent._acknowledge_run_start()

        payload = Payload()
        agent._add_run_telemetry(payload)
        assert payload["run_started_at"] == "2026-10-19T12:00:00+00:00"
        assert payload["previous_exit"] == previous
        later: dict[str, Any] = {}
        agent._add_run_telemetry(later)
        assert "run_started_at" not in later and "previous_exit" not in later


class TestQueuedResultDelivery:
    @pytest.mark.parametrize("offline", [False, True])
    def test_between_cycles_delivers_without_rescanning_or_moving_deadline(
        self,
        offline: bool,
    ) -> None:
        now = [0.0]
        discoveries: list[float] = []
        flushes: list[tuple[float, int]] = []
        queued = [0]

        class TimedTransport(FakeCycleTransport):
            def flush(self) -> int:
                flushes.append((now[0], len(discoveries)))
                return super().flush()

        transport = TimedTransport()

        def sleep(seconds: float) -> None:
            now[0] += seconds
            if queued[0] < 5:
                agent._queue_camera_result({"camera_id": "camera", "outcome": "matched"})
                queued[0] += 1

        agent = make_agent(
            store=FakeStore(),
            transport=transport,
            discover=lambda: discoveries.append(now[0]) or [],
            monotonic=lambda: now[0],
            sleep=sleep,
            offline_result_count=lambda: 5 if offline else 0,
        )
        agent.run_forever(Identity(agent_id="ag-1", token="tok"), 60, max_cycles=2)

        assert discoveries == [0, 60]
        delivered = [(at, scans) for at, scans in flushes if 0 < at < 60]
        assert len(delivered) == (1 if offline else 5)
        assert all(scans == 1 for _at, scans in delivered)
        assert delivered[0][0] <= 1
        assert flushes[-1] == (60, 2)
        assert agent._delivery_paused is False

    def test_mid_discovery_delivery_precedes_config_and_does_not_request_a_cycle(self) -> None:
        order: list[str] = []
        discoveries = [0]

        class OrderedTransport(FakeCycleTransport):
            def flush(self) -> int:
                order.append("flush")
                return super().flush()

            def fetch_camera_config(self) -> list[dict[str, Any]] | None:
                order.append("config")
                return super().fetch_camera_config()

        def discover() -> list[Any]:
            discoveries[0] += 1
            order.append("discover")
            if discoveries[0] == 2:
                agent._queue_camera_result({"camera_id": "camera"})
            return []

        agent = make_agent(store=FakeStore(), transport=OrderedTransport(), discover=discover)
        ident = Identity(agent_id="ag-1", token="tok")
        agent.run_cycle(ident)
        order.clear()
        agent.run_cycle(ident)

        assert order == ["discover", "flush", "config", "flush"]
        assert not agent._event_ready.is_set()
        assert not agent._delivery_ready.is_set()

    def test_discovery_does_not_hold_the_activity_lock(self) -> None:
        acquired: list[bool] = []

        def discover() -> list[Any]:
            def probe() -> None:
                locked = agent._cycle_activity_lock.acquire(blocking=False)
                acquired.append(locked)
                if locked:
                    agent._cycle_activity_lock.release()

            worker = threading.Thread(target=probe)
            worker.start()
            worker.join(timeout=1)
            assert not worker.is_alive()
            return []

        agent = make_agent(store=FakeStore(), transport=FakeCycleTransport(), discover=discover)
        agent.run_cycle(Identity(agent_id="ag-1", token="tok"))
        assert acquired == [True]

    def test_failed_discovery_does_not_invent_a_complete_miss(
        self,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        runtime = RuntimeState()
        camera = DiscoveredCamera(ip="10.0.0.8", method=DiscoveryMethod.ONVIF)
        runtime.set_discovered([camera])
        reconciled: list[list[Any]] = []
        observations: list[list[Any]] = []
        transport = FakeCycleTransport()

        def discover() -> list[Any]:
            raise OSError("discovery unavailable")

        agent = make_agent(
            store=FakeStore(),
            transport=transport,
            discover=discover,
            runtime=runtime,
        )
        monkeypatch.setattr(runtime, "set_discovered", observations.append)
        monkeypatch.setattr(agent, "_reconcile_connected", reconciled.append)
        agent.run_cycle(Identity(agent_id="ag-1", token="tok"))

        assert observations == []
        assert runtime.get_camera(camera.identity_key).complete_misses == 0
        assert not runtime.snapshot()["scanning"]
        assert transport.report_discovered_calls == []
        assert reconciled == [[]]
        assert transport.camera_config_calls == 1
        assert transport.flush_calls == 1

    def test_switch_during_discovery_prevents_old_identity_io(self) -> None:
        transport = FakeCycleTransport()

        def discover() -> list[Any]:
            agent._workspace_switching = True
            return [DiscoveredCamera(ip="10.0.0.8", method=DiscoveryMethod.ONVIF)]

        agent = make_agent(store=FakeStore(), transport=transport, discover=discover)
        agent.run_cycle(Identity(agent_id="ag-1", token="tok"))
        assert transport.report_discovered_calls == []
        assert transport.camera_config_calls == 0
        assert transport.flush_calls == 0

    @pytest.mark.parametrize("guard", ["missing_transport", "other_identity", "switching", "idle"])
    def test_delivery_requires_current_identity_and_pending_work(self, guard: str) -> None:
        transport = FakeCycleTransport()
        agent = make_agent(store=FakeStore(), transport=transport)
        ident = Identity(agent_id="ag-1", token="tok")
        if guard != "missing_transport":
            agent.run_cycle(ident)
        previous_flushes = transport.flush_calls
        if guard != "idle":
            agent._delivery_ready.set()
        if guard == "switching":
            agent._workspace_switching = True
        if guard == "other_identity":
            ident = Identity(agent_id="ag-2", token="new-token")
        agent.deliver_queued_results(ident)
        assert transport.flush_calls == previous_flushes
        if guard in {"missing_transport", "other_identity"}:
            assert not agent._delivery_ready.is_set()

    def test_busy_lock_preserves_the_pending_delivery(self) -> None:
        transport = FakeCycleTransport()
        agent = make_agent(store=FakeStore(), transport=transport)
        ident = Identity(agent_id="ag-1", token="tok")
        agent.run_cycle(ident)
        agent._delivery_lock_timeout_s = 0.01
        agent._delivery_ready.set()
        held = threading.Event()
        release = threading.Event()

        def hold_lock() -> None:
            with agent._cycle_activity_lock:
                held.set()
                assert release.wait(2)

        blocker = threading.Thread(target=hold_lock)
        blocker.start()
        try:
            assert held.wait(1)
            agent.deliver_queued_results(ident)
            assert transport.flush_calls == 1
            assert agent._delivery_ready.is_set()
        finally:
            release.set()
            blocker.join(timeout=1)
        agent.deliver_queued_results(ident)
        assert transport.flush_calls == 2

    def test_delivery_failure_pauses_until_the_next_full_cycle(
        self,
        monkeypatch: pytest.MonkeyPatch,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        transport = FakeCycleTransport()
        agent = make_agent(store=FakeStore(), transport=transport)
        ident = Identity(agent_id="ag-1", token="tok")
        agent.run_cycle(ident)
        calls: list[bool] = []

        def failed_flush() -> int:
            calls.append(True)
            raise OSError("private-token-must-not-be-logged")

        monkeypatch.setattr(transport, "flush", failed_flush)
        for _ in range(3):
            agent._queue_camera_result({"camera_id": "camera"})
            agent.deliver_queued_results(ident)
        assert calls == [True]
        assert agent._delivery_paused
        assert "private-token-must-not-be-logged" not in caplog.text
        monkeypatch.setattr(transport, "flush", lambda: 0)
        agent.run_cycle(ident)
        assert not agent._delivery_paused

    def test_cancelled_delivery_ends_the_run_loop(self) -> None:
        from procuremate_agent.cancellation import OperationCancelled

        now = [0.0]
        discoveries: list[bool] = []

        class CancelDelivery(FakeCycleTransport):
            def flush(self) -> int:
                if self.flush_calls:
                    raise OperationCancelled
                return super().flush()

        def sleep(seconds: float) -> None:
            now[0] += seconds
            agent._queue_camera_result({"camera_id": "camera"})

        transport = CancelDelivery()
        agent = make_agent(
            store=FakeStore(),
            transport=transport,
            sleep=sleep,
            monotonic=lambda: now[0],
            discover=lambda: discoveries.append(True) or [],
        )
        with pytest.raises(ShutdownRequested):
            agent.run_forever(Identity(agent_id="ag-1", token="tok"), 60, max_cycles=2)
        assert now[0] < 1
        assert discoveries == [True]


@pytest.mark.parametrize("already_paired", [False, True])
@pytest.mark.parametrize("reason", ["cloud_rejected", "workspace_switch"])
def test_relink_remembers_evidence_only_for_cloud_rejection_before_note_clear(
    tmp_path: Path, already_paired: bool, reason: str
) -> None:
    from procuremate_agent.relink_note import RelinkNote, RelinkNoteStore

    notes = RelinkNoteStore(tmp_path / "relink.json")
    notes.write(RelinkNote(reason=reason, at="2026-10-19T10:00:00+00:00", previous_agent_id="old"))
    store = FakeStore(
        {_K_IDENTITY: json.dumps({"version": 2, "agent_id": "current", "token": "token"})}
        if already_paired
        else {}
    )
    calls = []

    def remember(scope: str) -> None:
        assert notes.read() is not None
        assert store.get_secret(_K_IDENTITY) is not None
        calls.append(scope)

    agent = make_agent(
        store=store,
        transport=FakePairTransport([{"claimed": True}]),
        relink_notes=notes,
        remember_evidence_scope=remember,
    )
    agent.ensure_paired(display=lambda _message: None)
    assert calls == (["old"] if reason == "cloud_rejected" else [])
    assert notes.read() is None


def test_relink_scope_failure_does_not_block_pairing(tmp_path: Path) -> None:
    from procuremate_agent.relink_note import RelinkNote, RelinkNoteStore

    notes = RelinkNoteStore(tmp_path / "relink.json")
    notes.write(
        RelinkNote(reason="cloud_rejected", at="2026-10-19T10:00:00+00:00", previous_agent_id="old")
    )

    def unavailable(_scope: str) -> None:
        raise OSError("disk unavailable")

    agent = make_agent(
        store=FakeStore(),
        transport=FakePairTransport([{"claimed": True}]),
        relink_notes=notes,
        remember_evidence_scope=unavailable,
    )
    assert agent.ensure_paired(display=lambda _message: None).agent_id
    assert notes.read() is None


@pytest.mark.parametrize("previous_id", [None, "current"])
def test_relink_does_not_remember_missing_or_unchanged_identity(
    tmp_path: Path, previous_id: str | None
) -> None:
    from procuremate_agent.relink_note import RelinkNote, RelinkNoteStore

    notes = RelinkNoteStore(tmp_path / "relink.json")
    notes.write(
        RelinkNote(
            reason="cloud_rejected", at="2026-10-19T10:00:00+00:00", previous_agent_id=previous_id
        )
    )
    calls = []
    agent = make_agent(
        store=FakeStore(
            {_K_IDENTITY: json.dumps({"version": 2, "agent_id": "current", "token": "token"})}
        ),
        transport=FakePairTransport([]),
        relink_notes=notes,
        remember_evidence_scope=calls.append,
    )
    agent.ensure_paired(display=lambda _message: None)
    assert calls == []


@pytest.mark.parametrize("state", ["paired", "unpaired", "stopping", "closing"])
def test_setup_sync_wakes_without_requesting_a_scan(state):
    runtime = RuntimeState()
    if state != "unpaired":
        runtime.mark_paired("ag-1")
    stop = threading.Event()
    agent = make_agent(
        store=FakeStore(), transport=FakeCycleTransport(), runtime=runtime, stop_event=stop
    )
    if state == "stopping":
        stop.set()
    agent._closing = state == "closing"
    assert agent.request_sync_now() is (state == "paired")
    assert agent._event_ready.is_set() is (state == "paired")
    assert runtime.snapshot()["scan_requested"] is False


@pytest.mark.parametrize("kind", ["direct", "cause", "context", "network", "invalid", "cycle"])
def test_setup_check_records_refusals_and_reraises_same_error(kind):
    from procuremate_agent.bridge.setup_check import ReadRefusal, ReadRefusals
    from procuremate_agent.cloud.transport import NonRetryableError
    from procuremate_agent.main import _TransportClipRecognizer

    error = NonRetryableError("redacted", status=403, code="plan_required")
    expected = ReadRefusal(10, 403, "plan_required")
    if kind in ("cause", "context", "cycle"):
        error = TransportError("redacted")
        answer = TransportError("redacted", status=503, code="recognition_not_configured")
        if kind == "context":
            error.__context__ = answer
        else:
            error.__cause__ = answer
            error.__context__ = NonRetryableError("redacted", status=403)
        if kind == "cycle":
            answer.__cause__ = error
        expected = ReadRefusal(10, 503, "recognition_not_configured")
    elif kind == "network":
        error = TransportError("redacted")
        expected = ReadRefusal(10, None, None)
    elif kind == "invalid":
        error = NonRetryableError("redacted", status=403, code="secret value")
        expected = ReadRefusal(10, 403, None)

    def recognize(payload):
        raise error

    refusals = ReadRefusals(monotonic=lambda: 10)
    recognizer = _TransportClipRecognizer(SimpleNamespace(recognize_clip=recognize), refusals)
    with pytest.raises(TransportError) as caught:
        recognizer.recognize({"camera_id": "cam"})
    assert caught.value is error
    assert refusals.latest("cam") == expected


def test_setup_activity_reads_shared_totals_and_readiness_without_diagnostics():
    from procuremate_agent.inference.diagnostics import CameraCounters

    counters = CameraCounters()
    cam = "11111111-1111-4111-8111-111111111111"
    counters.add(cam, "reads", 1)
    runtime = RuntimeState()
    runtime.set_watch_states({cam: "watching"})
    runtime.set_recognition_state(ready=False, fault="Reading is not ready.")
    runtime.set_diagnostics_provider(lambda: pytest.fail("setup polling must not run diagnostics"))
    assert runtime.watch_state_for(cam) == "watching"
    assert runtime.watch_state_for("missing") is None
    assert runtime.recognition_state() == (False, "Reading is not ready.")
    agent = make_agent(store=FakeStore(), transport=FakeCycleTransport(), camera_counters=counters)
    assert agent.setup_check_activity(cam) == {"reads": 1}
    assert agent.last_read_refusal(cam) is None


def test_self_test_io_cli_prints_every_safe_result_and_exits_before_startup(monkeypatch, capsys):
    monkeypatch.setenv("PROCUREMATE_SELF_TEST_HTTPS_URL", "https://example.test/health")

    def probe(*, https_url):
        assert https_url == "https://example.test/health"
        return {
            "version": __version__,
            "keyring": "native",
            "http_status": 403,
            "tls_cafile": None,
            "tls_capath": None,
            "tls_cafile_exists": False,
            "tls_capath_exists": False,
        }

    monkeypatch.setattr("procuremate_agent.diagnostics.run_io_self_test", probe)
    monkeypatch.setattr(
        "procuremate_agent.main._install_signal_handlers", lambda *_: pytest.fail("runtime started")
    )
    assert main(["--self-test-io"]) == 0
    output = capsys.readouterr().out
    assert "SELF-TEST IO OK" in output and "keyring=native" in output
    assert "http_status=403" in output and "tls_cafile=" in output
    assert main(["--self-test-io", "extra"]) == 2


def test_self_test_io_cli_reports_stage_without_traceback(monkeypatch, capsys):
    from procuremate_agent.diagnostics import IOSelfTestError

    def fail(**kwargs):
        raise IOSelfTestError("https", "TLS certificate not trusted")

    monkeypatch.setattr("procuremate_agent.diagnostics.run_io_self_test", fail)
    assert main(["--self-test-io"]) == 1
    assert capsys.readouterr().err == "SELF-TEST IO FAILED https: TLS certificate not trusted\n"


def test_self_test_io_cli_redacts_unexpected_provider_failures(monkeypatch, capsys):
    def fail(**kwargs):
        raise RuntimeError("provider secret details")

    monkeypatch.setattr("procuremate_agent.diagnostics.run_io_self_test", fail)
    assert main(["--self-test-io"]) == 1
    output = capsys.readouterr()
    assert "FAILED internal" in output.err
    assert "provider secret" not in output.err and not output.out


class TestRetirePreviousWorkspace:
    @pytest.mark.parametrize("outcome", [True, False, RuntimeError("private detail")])
    def test_accepted_switch_retires_old_token_without_changing_relink_state(self, outcome, caplog):
        store = TestWorkspaceSwitch._paired_store()
        runtime = RuntimeState()
        runtime.mark_paired("ag-old")
        calls = []

        def retire(token):
            calls.append(token)
            if isinstance(outcome, Exception):
                raise outcome
            return outcome

        agent = make_agent(
            store=store,
            transport=FakeCycleTransport(),
            runtime=runtime,
            offline_result_count=lambda: 0,
            retire_identity=retire,
            run_in_background=lambda fn: fn(),
        )
        assert agent.request_workspace_switch().accepted
        assert calls == ["tok-old"]
        assert agent._load_identity() is None
        state = runtime.snapshot()
        assert not state["authentication_required"]
        assert state["relink_note"]["reason"] == "workspace_switch"
        assert "private detail" not in caplog.text

    @pytest.mark.parametrize(
        "reason", ["pending_evidence", "capture_wont_stop", "not_paired", "ambiguous"]
    )
    def test_refused_switch_never_retires_the_identity(self, reason, monkeypatch):
        store = (
            FakeStore()
            if reason == "not_paired"
            else IdentityRollbackFailureStore(
                {_K_IDENTITY: json.dumps({"version": 2, "agent_id": "ag-old", "token": "tok-old"})}
            )
            if reason == "ambiguous"
            else TestWorkspaceSwitch._paired_store()
        )
        calls = []
        agent = make_agent(
            store=store,
            transport=FakeCycleTransport(),
            offline_result_count=lambda: int(reason == "pending_evidence"),
            retire_identity=lambda token: calls.append(token),
            run_in_background=lambda fn: fn(),
        )
        if reason == "capture_wont_stop":
            monkeypatch.setattr(agent, "_quiesce_event_monitors", lambda **_kw: False)
        assert not agent.request_workspace_switch().accepted
        assert calls == []

    def test_retirement_after_new_pairing_keeps_the_new_identity(self):
        store = TestWorkspaceSwitch._paired_store()
        runtime = RuntimeState()
        runtime.mark_paired("ag-old")
        pending, calls = [], []
        agent = make_agent(
            store=store,
            transport=FakeCycleTransport(),
            runtime=runtime,
            offline_result_count=lambda: 0,
            retire_identity=lambda token: calls.append(token) or True,
            run_in_background=pending.append,
        )
        assert agent.request_workspace_switch().accepted
        assert len(pending) == 1 and calls == []
        store.set_secret(
            _K_IDENTITY, json.dumps({"version": 2, "agent_id": "ag-new", "token": "tok-new"})
        )
        assert agent.ensure_paired().agent_id == "ag-new"
        pending.pop()()
        assert calls == ["tok-old"]
        assert agent._load_identity() == Identity(agent_id="ag-new", token="tok-new")
        assert not runtime.snapshot()["authentication_required"]
        assert runtime.snapshot()["paired"] is True

    def test_thread_start_failure_does_not_turn_a_completed_switch_into_a_refusal(self, caplog):
        def reject(_fn):
            raise RuntimeError("private scheduler error")

        agent = make_agent(
            store=TestWorkspaceSwitch._paired_store(),
            transport=FakeCycleTransport(),
            offline_result_count=lambda: 0,
            retire_identity=lambda _token: True,
            run_in_background=reject,
        )
        assert agent.request_workspace_switch().accepted
        assert agent._load_identity() is None
        assert "private scheduler error" not in caplog.text


@pytest.mark.parametrize(
    "failed,login,expected", [([], [], False), (["cam"], [], True), (["cam"], ["cam"], False)]
)
def test_subnet_capture_failure_excludes_refused_logins(failed, login, expected, monkeypatch):
    agent = make_agent(store=FakeStore(), transport=FakeCycleTransport())
    monkeypatch.setattr(
        agent._event_monitor_manager,
        "heartbeat_capture_health",
        lambda: SimpleNamespace(failed_camera_ids=failed, login_rejected_camera_ids=login),
    )
    assert agent.subnet_capture_failing() is expected


def test_subnet_only_camera_survives_skips_and_explicit_scan_forces_a_sweep(tmp_path):
    from procuremate_agent.discovery.combined import discover_cameras
    from procuremate_agent.discovery.models import DiscoveredCamera, DiscoveryMethod
    from procuremate_agent.discovery.sweep_policy import SubnetSweepGate

    now, sweeps = [0.0], []
    camera = DiscoveredCamera(
        ip="10.0.0.4", mac="02:00:00:00:00:04", open_ports=[554], method=DiscoveryMethod.SUBNET
    )
    runtime = RuntimeState()
    runtime.mark_paired("ag-1")
    connected = ConnectedCameraStore(tmp_path / "connected.json")
    connected.upsert(ConnectedCamera(camera_id="cam", ip=camera.ip, mac=camera.mac))
    transport = FakeCycleTransport()
    agent = make_agent(
        store=FakeStore(), transport=transport, runtime=runtime, connected_store=connected
    )
    gate = SubnetSweepGate(
        scan=lambda: sweeps.append(now[0]) or [camera],
        interval_s=600,
        sweep_requested=agent.consume_sweep_request,
        setup_active=lambda: False,
        capture_failing=agent.subnet_capture_failing,
        monotonic=lambda: now[0],
    )
    agent._discover = lambda: discover_cameras(onvif=lambda: [], subnet=gate, cloud=lambda: [])
    identity = Identity(agent_id="ag-1", token=FIXED_TOKEN)
    for cycle in range(6):
        now[0] = cycle * 60
        agent.run_cycle(identity)
    assert sweeps == [0]
    assert runtime.get_camera(camera.identity_key) is not None
    assert agent.request_scan_now()
    agent.run_cycle(identity)
    assert sweeps == [0, 300]
    assert not runtime.snapshot()["scan_requested"]
    for cycle in range(6, 16):
        now[0] = cycle * 60
        agent.run_cycle(identity)
    assert sweeps == [0, 300, 900]
    assert sum(bool(payload["cameras"]) for payload in transport.report_discovered_calls) == 3


@pytest.mark.parametrize("login_rejected,expected", [(False, [0, 120, 240]), (True, [0])])
def test_capture_recovery_sweeps_are_throttled(login_rejected, expected, monkeypatch):
    from procuremate_agent.discovery.sweep_policy import SubnetSweepGate

    agent = make_agent(store=FakeStore(), transport=FakeCycleTransport())
    monkeypatch.setattr(
        agent._event_monitor_manager,
        "heartbeat_capture_health",
        lambda: SimpleNamespace(
            failed_camera_ids=["camera"],
            login_rejected_camera_ids=["camera"] if login_rejected else [],
        ),
    )
    now, sweeps = [0.0], []
    gate = SubnetSweepGate(
        scan=lambda: sweeps.append(now[0]) or [],
        interval_s=600,
        sweep_requested=agent.consume_sweep_request,
        setup_active=lambda: False,
        capture_failing=agent.subnet_capture_failing,
        monotonic=lambda: now[0],
    )
    for tick in range(5):
        now[0] = tick * 60
        gate()
    assert sweeps == expected


class TestTrialMonitoringDeadline:
    BOX = {"x": 0.1, "y": 0.1, "width": 0.5, "height": 0.5}

    @pytest.fixture
    def setup(self, monkeypatch):
        timers = []

        class ManualTimer:
            def __init__(self, interval, function, args=None, kwargs=None):
                self.interval = interval
                self.function = function
                self.args = args or ()
                self.kwargs = kwargs or {}
                self.cancelled = False
                self.daemon = False
                timers.append(self)

            def start(self):
                pass

            def cancel(self):
                self.cancelled = True

            def fire(self):
                # A callback can already be running when cancel() is called.
                self.function(*self.args, **self.kwargs)

        monkeypatch.setattr("procuremate_agent.main.threading.Timer", ManualTimer)
        now = ["2026-05-29T14:00:00Z"]
        connected = FakeConnectedStore()
        transport = FakeCycleTransport(camera_config=None)
        agent = make_agent(
            store=TestWorkspaceSwitch._paired_store(),
            connected_store=connected,
            transport=transport,
            clock=lambda: now[0],
        )
        agent._reassociations_checked = True
        synced = []
        monkeypatch.setattr(
            agent._event_monitor_manager, "sync", lambda targets: synced.append(targets)
        )
        monkeypatch.setattr(agent._recognition_manager, "sync_targets", lambda targets: None)
        yield agent, connected, transport, now, timers, synced
        agent.stop_event_monitors()

    def camera(self, camera_id, deadline):
        return ConnectedCamera(
            camera_id=camera_id,
            mac=None,
            identity_key="test:" + camera_id,
            monitoring_box=self.BOX,
            monitoring_access_expires_at=deadline,
        )

    @pytest.mark.parametrize(
        "deadline", ["2026-05-29T14:00:00Z", "invalid", "", "2026-05-30T14:00:00"]
    )
    def test_offline_expiry_fails_closed_without_stopping_paid_camera(self, setup, deadline):
        agent, connected, transport, _, _, synced = setup
        connected.upsert(self.camera("trial", deadline))
        connected.upsert(self.camera("paid", None))
        agent._camera_inference_config = {"trial": ("room", "revision")}

        agent._apply_camera_config(transport)

        assert connected.get("trial").monitoring_box is None
        assert connected.get("paid").monitoring_box == self.BOX
        assert "trial" not in agent._camera_inference_config
        assert [target.camera_id for target in synced[-1]] == ["paid"]

    def test_offline_restart_arms_saved_deadline_and_rearms_next_camera(self, setup):
        agent, connected, transport, now, timers, _ = setup
        connected.upsert(self.camera("first", "2026-05-29T14:00:10Z"))
        connected.upsert(self.camera("second", "2026-05-29T14:00:20Z"))
        agent._apply_camera_config(transport)
        assert timers[-1].interval == 10

        now[0] = "2026-05-29T14:00:10Z"
        timers[-1].fire()
        assert connected.get("first").monitoring_box is None
        assert connected.get("second").monitoring_box == self.BOX
        assert timers[-1].interval == 10
        now[0] = "2026-05-29T14:00:20Z"
        timers[-1].fire()
        assert connected.get("second").monitoring_box is None
        assert agent._trial_expiry_timer is None

    def test_distant_trial_deadline_uses_bounded_timer_and_rearms(self, setup):
        agent, connected, transport, now, timers, _ = setup
        connected.upsert(self.camera("trial", "2027-05-29T14:00:00Z"))
        agent._apply_camera_config(transport)
        assert timers[-1].interval == 6 * 3600
        now[0] = "2026-05-29T20:00:00Z"
        timers[-1].fire()
        assert connected.get("trial").monitoring_box == self.BOX
        assert timers[-1].interval == 6 * 3600

    def test_cloud_deadline_is_saved_even_when_area_has_not_changed(self, setup):
        agent, connected, transport, _, timers, _ = setup
        connected.upsert(self.camera("trial", None))
        transport.camera_config = [
            {
                "camera_id": "trial",
                "monitoring_box": self.BOX,
                "monitoring_access_expires_at": "2026-05-29T14:01:00Z",
            }
        ]
        agent._apply_camera_config(transport)
        assert connected.get("trial").monitoring_access_expires_at == "2026-05-29T14:01:00Z"
        assert timers[-1].interval == 60

    @pytest.mark.parametrize("deadline", ["2026-05-29T13:59:59Z", "invalid", 123, ""])
    def test_expired_cloud_config_cannot_restart_monitoring(self, setup, deadline):
        agent, connected, transport, _, _, synced = setup
        connected.upsert(self.camera("trial", None))
        transport.camera_config = [
            {
                "camera_id": "trial",
                "room_id": "room",
                "monitoring_box": self.BOX,
                "monitoring_config_revision": "rev",
                "monitoring_access_expires_at": deadline,
            }
        ]
        agent._apply_camera_config(transport)
        assert connected.get("trial").monitoring_box is None
        assert "trial" not in agent._camera_inference_config
        assert not synced[-1]

    def test_paid_upgrade_cancels_old_timer_and_resumes_expired_camera(self, setup):
        agent, connected, transport, now, timers, _ = setup
        connected.upsert(self.camera("trial", "2026-05-29T14:01:00Z"))
        agent._apply_camera_config(transport)
        previous = timers[-1]
        now[0] = "2026-05-29T14:01:00Z"
        previous.fire()
        assert connected.get("trial").monitoring_box is None
        transport.camera_config = [{"camera_id": "trial", "monitoring_box": self.BOX}]
        agent._apply_camera_config(transport)
        previous.fire()
        assert previous.cancelled
        assert connected.get("trial").monitoring_box == self.BOX
        assert connected.get("trial").monitoring_access_expires_at is None
        assert agent._trial_expiry_timer is None

    def test_sync_never_starts_an_expired_saved_target(self, setup):
        agent, connected, _, _, _, synced = setup
        connected.upsert(self.camera("trial", "2026-05-29T14:00:00Z"))
        agent._sync_event_monitors()
        assert synced == [[]]

    @pytest.mark.parametrize("transition", ["reset", "switch"])
    def test_identity_transition_fences_a_timer_already_waiting_on_cycle_lock(
        self, setup, transition
    ):
        agent, connected, transport, now, timers, synced = setup
        connected.upsert(self.camera("trial", "2026-05-29T14:01:00Z"))
        agent._apply_camera_config(transport)
        previous = timers[-1]
        entered, completed = threading.Event(), threading.Event()
        errors = []

        def callback():
            entered.set()
            try:
                previous.fire()
            except Exception as error:
                errors.append(error)
            finally:
                completed.set()

        with agent._cycle_activity_lock:
            now[0] = "2026-05-29T14:01:00Z"
            worker = threading.Thread(target=callback)
            worker.start()
            assert entered.wait(1)
            assert not completed.wait(0.05), "expiry bypassed the cycle lock"
            if transition == "switch":
                assert agent.request_workspace_switch().accepted
            else:
                assert agent.prepare_for_relink()
            assert previous.cancelled
            assert agent._trial_expiry_timer is None
            # Simulate relinking before the waiting old callback acquires the lock.
            agent._workspace_switching = False
            connected.upsert(self.camera("next-workspace", "2026-05-29T14:00:00Z"))
            calls = len(synced)
        worker.join(1)
        assert not worker.is_alive()
        assert not errors
        assert connected.get("next-workspace").monitoring_box == self.BOX
        assert len(synced) == calls

    def test_refused_workspace_switch_retains_deadline(self, setup):
        agent, connected, transport, now, timers, _ = setup
        connected.upsert(self.camera("trial", "2026-05-29T14:01:00Z"))
        agent._apply_camera_config(transport)
        previous = timers[-1]
        agent._offline_result_count = lambda: 1
        assert agent.request_workspace_switch().reason == "pending_evidence"
        assert not previous.cancelled
        now[0] = "2026-05-29T14:01:00Z"
        previous.fire()
        assert connected.get("trial").monitoring_box is None

    def test_shutdown_cancels_timer_without_restart(self, setup):
        agent, connected, transport, now, timers, synced = setup
        connected.upsert(self.camera("trial", "2026-05-29T14:01:00Z"))
        agent._apply_camera_config(transport)
        previous = timers[-1]
        agent.begin_shutdown()
        now[0] = "2026-05-29T14:01:00Z"
        calls = len(synced)
        previous.fire()
        assert previous.cancelled
        assert agent._trial_expiry_timer is None
        assert len(synced) == calls

    def test_failed_reset_retains_timer(self, setup, monkeypatch):
        agent, connected, transport, now, timers, _ = setup
        connected.upsert(self.camera("trial", "2026-05-29T14:01:00Z"))
        agent._apply_camera_config(transport)
        previous = timers[-1]
        monkeypatch.setattr(agent, "_clear_relink_secrets", lambda *_args, **_kwargs: False)
        assert not agent.prepare_for_relink()
        assert not previous.cancelled
        now[0] = "2026-05-29T14:01:00Z"
        previous.fire()
        assert connected.get("trial").monitoring_box is None

    def test_disk_full_cannot_leave_an_expired_target_running(self, setup, monkeypatch):
        agent, connected, transport, now, timers, synced = setup
        connected.upsert(self.camera("trial", "2026-05-29T14:01:00Z"))
        connected.upsert(self.camera("later", "2026-05-29T14:02:00Z"))
        agent._apply_camera_config(transport)

        def fail_save(_camera):
            raise OSError("disk full")

        monkeypatch.setattr(connected, "upsert", fail_save)
        now[0] = "2026-05-29T14:01:00Z"
        timers[-1].fire()
        assert [target.camera_id for target in synced[-1]] == ["later"]
        assert timers[-1].interval == 60

    def test_deadline_crossed_while_applying_config_still_schedules_immediate_stop(
        self, setup, monkeypatch
    ):
        agent, connected, transport, now, timers, _ = setup
        connected.upsert(self.camera("trial", None))
        transport.camera_config = [
            {
                "camera_id": "trial",
                "monitoring_box": self.BOX,
                "monitoring_access_expires_at": "2026-05-29T14:00:01Z",
            }
        ]
        sync = agent._sync_event_monitors

        def slow_sync():
            sync()
            now[0] = "2026-05-29T14:00:02Z"

        monkeypatch.setattr(agent, "_sync_event_monitors", slow_sync)
        agent._apply_camera_config(transport)
        assert timers[-1].interval == 0
        timers[-1].fire()
        assert connected.get("trial").monitoring_box is None

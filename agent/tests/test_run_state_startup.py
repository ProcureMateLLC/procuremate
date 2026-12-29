"""Exercise real main startup ownership with all device, credential and network IO replaced."""

from __future__ import annotations

import json
import signal
import threading
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import Mock
from uuid import UUID

import pytest

import procuremate_agent.main as module
from procuremate_agent.bridge.server import BridgePortUnavailable
from procuremate_agent.config import AgentConfig
from procuremate_agent.run_state import RunStateStore, StopReason

START = "2026-10-19T12:00:00+00:00"
RUN_ID = "11111111-1111-4111-8111-111111111111"


@pytest.fixture
def startup(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    """Only RunStateStore and the shutdown coordinator perform their real work.

    Fake threads execute only mocked worker/report callbacks; the capture watcher
    never waits. No provider, keyring, config, phone listener, model, native window,
    updater, bridge socket, signal registration or real background thread runs.
    """
    state_dir = tmp_path / "state"
    state_dir.mkdir()
    marker = state_dir / "run-state.json"
    marker.write_text(
        json.dumps(
            {
                "v": 1,
                "run_id": "old-run",
                "started_at": START,
                "stopped_at": START,
                "clean": True,
                "reason": "update",
            }
        )
    )
    rig = SimpleNamespace(
        marker=marker,
        original_marker=marker.read_bytes(),
        bind="success",
        proof=True,
        signal_to_send=None,
        begins=[],
        finishes=[],
        agent_arguments=[],
        registered={},
        events=[],
        threads=[],
    )
    cfg = AgentConfig(cloud_url="https://startup.example.invalid", state_dir=state_dir)
    monkeypatch.setattr(AgentConfig, "from_env", classmethod(lambda _cls, _env=None: cfg))
    monkeypatch.setenv("PROCUREMATE_DESKTOP_TOKEN", "synthetic-parent-control-token-0000")
    monkeypatch.delenv("PROCUREMATE_PREVIOUS_EXIT", raising=False)
    monkeypatch.setattr(module, "enable_file_logging", Mock())
    monkeypatch.setattr(module, "_purge_legacy_evidence_journal", Mock())
    monkeypatch.setattr(module, "_utc_now_iso", lambda: START)
    monkeypatch.setattr(module, "uuid4", lambda: UUID(RUN_ID))

    class TrackingRunState(RunStateStore):
        def __init__(self, path: Path) -> None:
            assert path == marker
            super().__init__(path, clock=lambda: START, environ={})

        def begin(self, run_id: str) -> Any:
            rig.begins.append(run_id)
            rig.events.append("begin")
            return super().begin(run_id)

        def finish(self, reason: StopReason) -> None:
            rig.finishes.append(reason)
            rig.events.append("finish")
            super().finish(reason)

    monkeypatch.setattr(module, "RunStateStore", TrackingRunState)
    real_install = module._install_signal_handlers

    def install(stop_event: threading.Event, *, on_signal: Callable[[], None]) -> None:
        rig.stop_event = stop_event
        real_install(stop_event, on_signal=on_signal, register=rig.registered.__setitem__)

    monkeypatch.setattr(module, "_install_signal_handlers", install)

    class FakeThread:
        def __init__(
            self,
            *,
            target: Callable[..., None],
            name: str,
            daemon: bool,
            args: tuple[Any, ...] = (),
        ) -> None:
            assert daemon
            self.target, self.name, self.args = target, name, args
            rig.threads.append(name)

        def start(self) -> None:
            if self.name in ("agent-worker", "final-camera-heartbeat"):
                self.target(*self.args)

        def join(self, timeout: float) -> None:
            rig.events.append("join")

        def is_alive(self) -> bool:
            return False

    # Replace the main module's namespace, not threading.Thread globally.
    thread_api = dict(vars(threading))
    thread_api["Thread"] = FakeThread
    monkeypatch.setattr(module, "threading", SimpleNamespace(**thread_api))

    runtime = Mock(name="in_memory_runtime")
    runtime.snapshot.return_value = {}
    rig.runtime = runtime
    monkeypatch.setattr(module, "RuntimeState", Mock(return_value=runtime))
    monkeypatch.setattr(module, "ConnectedCameraStore", Mock())
    monkeypatch.setattr(module, "RelinkNoteStore", Mock())
    monkeypatch.setattr("procuremate_agent.cameras.credentials.CredentialStore", Mock())
    buffer = Mock(name="offline_buffer")
    buffer.drop_counts.return_value = (0, 0)
    buffer.count.return_value = 0
    buffer.parked_count.return_value = 0
    buffer.close.side_effect = lambda: rig.events.append("buffer_close")
    rig.buffer = buffer
    monkeypatch.setattr("procuremate_agent.cloud.buffer.OfflineBuffer", Mock(return_value=buffer))
    monkeypatch.setattr("procuremate_agent.cloud_cameras.registry.build_providers", lambda: [])
    monkeypatch.setattr("procuremate_agent.startup.register_current_user_startup", Mock())
    monkeypatch.setattr("procuremate_agent.evidence.store.EvidenceStore", Mock())
    monkeypatch.setattr("procuremate_agent.evidence.recording.LocalEvidenceRecorder", Mock())
    monkeypatch.setattr("procuremate_agent.phone_setup.pending.PendingSetupStore", Mock())
    monkeypatch.setattr("procuremate_agent.phone_setup.manager.PhoneSetupManager", Mock())
    monkeypatch.setattr("procuremate_agent.models.sync.ModelSyncManager", Mock())
    monkeypatch.setattr("procuremate_agent.updater.UpdateManager", Mock())
    for seam in (
        "procuremate_agent.cameras.onvif_client.resolve_stream",
        "procuremate_agent.cloud.transport.CloudTransport",
        "procuremate_agent.discovery.cloud_discovery.discover_cloud",
        "procuremate_agent.discovery.combined.discover_cameras",
        "procuremate_agent.discovery.combined.prioritize_subnet_host",
        "procuremate_agent.discovery.target.inspect_target",
    ):
        monkeypatch.setattr(seam, Mock(side_effect=AssertionError("unexpected external IO")))

    def deps(state: Any, **kwargs: Any) -> SimpleNamespace:
        rig.bridge_deps = SimpleNamespace(state=state, bridge_sessions=Mock(), **kwargs)
        return rig.bridge_deps

    class FakeBridge:
        def __init__(self, _deps: Any, *, port: int) -> None:
            self.port = port

        def start(self) -> int | None:
            rig.events.append("bind")
            if rig.bind == "busy":
                raise BridgePortUnavailable("synthetic busy port")
            return None if rig.bind == "sibling" else self.port

        def stop(self) -> None:
            rig.events.append("bridge_stop")

    monkeypatch.setattr("procuremate_agent.bridge.server.BridgeDeps", deps)
    monkeypatch.setattr("procuremate_agent.bridge.server.BridgeServer", FakeBridge)
    rig.retry_bind = Mock()
    monkeypatch.setattr(module, "_retry_bridge_bind", rig.retry_bind)
    monkeypatch.setattr(module, "_open_browser", Mock(side_effect=AssertionError("browser opened")))
    rig.readiness = Mock(side_effect=lambda _token: rig.proof)
    monkeypatch.setattr(module, "_emit_desktop_readiness", rig.readiness)

    agent = Mock(name="agent")
    agent.begin_shutdown.return_value = True
    agent.capture_stopped.return_value = True
    agent.send_final_heartbeat.return_value = True
    rig.agent = agent

    def make_agent(**kwargs: Any) -> Any:
        rig.agent_arguments.append(kwargs)
        return agent

    monkeypatch.setattr(module, "Agent", make_agent)

    def run_worker(_agent: Any, _runtime: Any, **kwargs: Any) -> None:
        assert rig.begins == [RUN_ID]
        if rig.signal_to_send is not None:
            rig.registered[rig.signal_to_send](rig.signal_to_send, None)
        elif kwargs["desktop_managed"]:
            kwargs["stop_event"].set()

    monkeypatch.setattr(module, "_run_ready_supervised_agent_worker", run_worker)
    rig.window = Mock()
    monkeypatch.setattr("procuremate_agent.ui.status_window.run_status_window", rig.window)
    return rig


def test_existing_desktop_instance_exit_73_does_not_own_run_marker(
    startup: SimpleNamespace,
) -> None:
    startup.bind = "sibling"
    assert module.main(["--desktop-managed"]) == 73
    assert startup.begins == startup.finishes == []
    assert startup.marker.read_bytes() == startup.original_marker
    assert startup.agent_arguments == []
    startup.readiness.assert_not_called()
    startup.buffer.close.assert_called_once()


def test_bind_failure_exit_does_not_begin_or_finish_a_run(startup: SimpleNamespace) -> None:
    startup.bind = "busy"
    assert module.main(["--desktop-managed"]) == 73
    assert startup.begins == startup.finishes == []
    assert startup.marker.read_bytes() == startup.original_marker
    assert startup.agent_arguments == []
    startup.retry_bind.assert_not_called()


def test_unavailable_bridge_that_keeps_running_begins_once(startup: SimpleNamespace) -> None:
    startup.bind = "busy"
    assert module.main([]) == 0
    assert startup.begins == [RUN_ID]
    assert startup.finishes == ["app_quit"]
    startup.retry_bind.assert_called_once()
    startup.runtime.set_monitoring_fault.assert_called_once_with(module.BRIDGE_PORT_FAULT_MESSAGE)
    assert startup.events.index("bind") < startup.events.index("begin")


@pytest.mark.parametrize("args", [[], ["--desktop-managed"]])
def test_successful_bind_begins_once_and_threads_prior_exit_to_agent(
    startup: SimpleNamespace, args: list[str]
) -> None:
    assert module.main(args) == 0
    assert startup.begins == [RUN_ID]
    assert len(startup.finishes) == 1
    assert len(startup.agent_arguments) == 1
    options = startup.agent_arguments[0]
    assert options["run_id"] == RUN_ID
    assert options["run_started_at"] == START
    assert options["previous_exit"] == {"kind": "clean", "reason": "update"}
    assert startup.events.index("bind") < startup.events.index("begin")
    assert startup.events.index("finish") < startup.events.index("buffer_close")
    marker = json.loads(startup.marker.read_text())
    assert marker["run_id"] == RUN_ID
    assert marker["started_at"] == START
    assert marker["clean"] is True


def test_failed_desktop_parent_proof_does_not_take_marker_ownership(
    startup: SimpleNamespace,
) -> None:
    startup.proof = False
    assert module.main(["--desktop-managed"]) == 1
    startup.readiness.assert_called_once()
    assert startup.begins == startup.finishes == []
    assert startup.marker.read_bytes() == startup.original_marker
    assert startup.agent_arguments == []


def test_standalone_window_exit_records_app_quit(startup: SimpleNamespace) -> None:
    assert module.main([]) == 0
    startup.window.assert_called_once()
    assert startup.finishes == ["app_quit"]
    assert json.loads(startup.marker.read_text())["reason"] == "app_quit"
    startup.agent.send_final_heartbeat.assert_called_once_with("app_quit", 5.0)


@pytest.mark.parametrize("signum", [signal.SIGTERM, signal.SIGINT])
def test_main_installs_signal_reason_hook_for_desktop_mode(
    startup: SimpleNamespace, signum: int
) -> None:
    startup.signal_to_send = signum
    assert module.main(["--desktop-managed"]) == 0
    assert startup.finishes == ["signal"]
    assert json.loads(startup.marker.read_text())["reason"] == "signal"
    startup.agent.send_final_heartbeat.assert_called_once_with("signal", 5.0)


def test_signal_records_reason_before_publishing_stop() -> None:
    holder = module._StopReasonHolder()
    registered: dict[int, Any] = {}
    observed = []

    class ObservedStop:
        def set(self) -> None:
            observed.append(holder.get())

    module._install_signal_handlers(
        ObservedStop(),  # type: ignore[arg-type]
        on_signal=lambda: holder.record("signal"),
        register=registered.__setitem__,
    )
    registered[signal.SIGTERM](signal.SIGTERM, None)
    assert observed == ["signal"]

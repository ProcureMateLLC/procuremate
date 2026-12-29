"""Tests for AgentConfig — env parsing + defaults (spec §2). Pure; no I/O."""

from __future__ import annotations

from pathlib import Path

import pytest

from procuremate_agent.config import AgentConfig
from procuremate_agent.version import __version__


class TestDefaults:
    def test_defaults_when_env_empty(self) -> None:
        cfg = AgentConfig.from_env({})
        # Canonical www host — the apex 307-redirects to www, which urllib will
        # not auto-follow on a POST (it would brick pairing).
        assert cfg.cloud_url == "https://www.procuremateai.com"
        assert cfg.state_dir == Path.home() / ".procuremate-agent"
        assert cfg.cycle_interval_s == 60.0
        assert cfg.pair_poll_interval_s == 3.0
        assert cfg.bridge_port == 47615
        assert cfg.agent_version == __version__
        assert cfg.offline_buffer_capacity == 10_000


class TestOverrides:
    def test_overrides_from_env_dict(self) -> None:
        cfg = AgentConfig.from_env(
            {
                "PROCUREMATE_CLOUD_URL": "https://cloud.test",
                "PROCUREMATE_AGENT_STATE_DIR": "/var/lib/pm-agent",
                "PROCUREMATE_CYCLE_INTERVAL_S": "15",
                "PROCUREMATE_PAIR_POLL_INTERVAL_S": "1.5",
                "PROCUREMATE_BRIDGE_PORT": "5000",
                "PROCUREMATE_AGENT_VERSION": "9.9.9",
                "PROCUREMATE_OFFLINE_BUFFER_CAPACITY": "2500",
            }
        )
        assert cfg.cloud_url == "https://cloud.test"
        assert cfg.state_dir == Path("/var/lib/pm-agent")
        assert cfg.cycle_interval_s == 15.0
        assert cfg.pair_poll_interval_s == 1.5
        assert cfg.bridge_port == 5000
        assert cfg.agent_version == __version__
        assert cfg.offline_buffer_capacity == 2500

    def test_offline_buffer_capacity_must_be_positive(self) -> None:
        for value in ("0", "-1"):
            with pytest.raises(
                ValueError, match="PROCUREMATE_OFFLINE_BUFFER_CAPACITY must be positive"
            ):
                AgentConfig.from_env({"PROCUREMATE_OFFLINE_BUFFER_CAPACITY": value})


class TestInferenceConfig:
    def test_connected_cameras_path(self) -> None:
        cfg = AgentConfig.from_env({"PROCUREMATE_AGENT_STATE_DIR": "/state"})
        assert cfg.connected_cameras_path == Path("/state") / "connected_cameras.json"


class TestDerived:
    def test_buffer_db_path(self) -> None:
        cfg = AgentConfig.from_env({"PROCUREMATE_AGENT_STATE_DIR": "/state"})
        assert cfg.buffer_db_path == Path("/state") / "buffer.sqlite3"

    def test_trailing_slash_stripped_from_cloud_url(self) -> None:
        cfg = AgentConfig.from_env({"PROCUREMATE_CLOUD_URL": "https://cloud.test/"})
        assert cfg.cloud_url == "https://cloud.test"


@pytest.mark.parametrize("value", ["0", "-1", "721", "nan", "inf"])
def test_rejects_subnet_sweep_interval_that_can_hide_cameras(value):
    with pytest.raises(ValueError, match="PROCUREMATE_SUBNET_SWEEP_INTERVAL_S"):
        AgentConfig.from_env({"PROCUREMATE_SUBNET_SWEEP_INTERVAL_S": value})


def test_subnet_sweep_interval_defaults_and_override():
    assert AgentConfig.from_env({}).subnet_sweep_interval_s == 600
    assert (
        AgentConfig.from_env({"PROCUREMATE_SUBNET_SWEEP_INTERVAL_S": "720"}).subnet_sweep_interval_s
        == 720
    )

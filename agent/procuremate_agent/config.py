"""Agent configuration (spec §2)."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from procuremate_agent.version import __version__


@dataclass(frozen=True)
class AgentConfig:
    cloud_url: str
    state_dir: Path
    cycle_interval_s: float = 60.0
    pair_poll_interval_s: float = 3.0
    bridge_port: int = 47615
    agent_version: str = __version__
    offline_buffer_capacity: int = 10_000
    subnet_sweep_interval_s: float = 600.0

    @property
    def buffer_db_path(self) -> Path:
        return self.state_dir / "buffer.sqlite3"

    @property
    def pending_inference_db_path(self) -> Path:
        # Pre-0.2.0 crop-evidence journal. Nothing writes it any more (0.2.0
        # deleted the crop pipeline); startup purges it and its quarantine
        # copies so no facility imagery lingers on disk.
        return self.state_dir / "pending-inference.sqlite3"

    @property
    def connected_cameras_path(self) -> Path:
        return self.state_dir / "connected_cameras.json"

    @property
    def relink_note_path(self) -> Path:
        return self.state_dir / "relink_note.json"

    @classmethod
    def from_env(cls, env: dict[str, str] | None = None) -> AgentConfig:
        e = env if env is not None else dict(os.environ)
        # Default to the canonical www host. The apex (procuremateai.com) 307-
        # redirects to www, and a 307 on POST is not auto-followed by urllib —
        # which would brick pairing. CloudTransport now follows redirects too, but
        # pointing at the canonical host avoids the extra round-trip entirely.
        cloud_url = e.get("PROCUREMATE_CLOUD_URL", "https://www.procuremateai.com").rstrip("/")
        state_dir = Path(
            e.get("PROCUREMATE_AGENT_STATE_DIR", str(Path.home() / ".procuremate-agent"))
        )
        offline_buffer_capacity = int(e.get("PROCUREMATE_OFFLINE_BUFFER_CAPACITY", "10000"))
        if offline_buffer_capacity <= 0:
            raise ValueError("PROCUREMATE_OFFLINE_BUFFER_CAPACITY must be positive")
        subnet_sweep_interval_s = float(e.get("PROCUREMATE_SUBNET_SWEEP_INTERVAL_S", "600"))
        if not 0 < subnet_sweep_interval_s <= 720:
            raise ValueError("PROCUREMATE_SUBNET_SWEEP_INTERVAL_S must be in (0, 720]")
        return cls(
            cloud_url=cloud_url,
            state_dir=state_dir,
            cycle_interval_s=float(e.get("PROCUREMATE_CYCLE_INTERVAL_S", "60")),
            pair_poll_interval_s=float(e.get("PROCUREMATE_PAIR_POLL_INTERVAL_S", "3")),
            bridge_port=int(e.get("PROCUREMATE_BRIDGE_PORT", "47615")),
            agent_version=__version__,
            offline_buffer_capacity=offline_buffer_capacity,
            subnet_sweep_interval_s=subnet_sweep_interval_s,
        )

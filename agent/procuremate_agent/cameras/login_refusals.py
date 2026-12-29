"""Persist refused-login deadlines across Helper restarts (PM-577).

Only camera IDs and UTC deadlines reach disk. The live manager still uses its
monotonic clock; wall time is used solely to carry the remaining wait across a
process boundary. A backward clock change can never restore more than one wait.
"""

from __future__ import annotations

import json
import math
import os
import tempfile
from pathlib import Path

from procuremate_agent.util.logging import get_logger

logger = get_logger("agent.cameras.login_refusals")


def load_login_refusals(
    path: Path, *, now: float, wall_time: float, max_wait_s: float
) -> dict[str, float]:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except (OSError, ValueError):
        logger.warning("could not restore camera login retry deadlines")
        return {}
    if not isinstance(raw, dict):
        return {}
    restored: dict[str, float] = {}
    for camera_id, deadline in raw.items():
        if not camera_id or type(deadline) not in (int, float):
            continue
        try:
            stamp = float(deadline)
        except OverflowError:
            continue
        if not math.isfinite(stamp):
            continue
        remaining = min(max_wait_s, stamp - wall_time)
        if remaining > 0:
            restored[camera_id] = now + remaining
    return restored


def save_login_refusals(
    path: Path, refusals: dict[str, float], *, now: float, wall_time: float
) -> None:
    deadlines = {
        camera_id: wall_time + until - now for camera_id, until in refusals.items() if until > now
    }
    temporary_path: Path | None = None
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=path.parent,
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as temporary:
            temporary_path = Path(temporary.name)
            json.dump(deadlines, temporary)
            temporary.flush()
            os.fsync(temporary.fileno())
        os.replace(temporary_path, path)
    except OSError:
        # The in-process wait remains authoritative if the disk is unavailable.
        # Never log exceptions: filesystem paths may contain customer details.
        logger.warning("could not save camera login retry deadlines")
    finally:
        if temporary_path is not None:
            try:
                temporary_path.unlink(missing_ok=True)
            except OSError:
                pass

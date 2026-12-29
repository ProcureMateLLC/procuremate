"""Atomic local run markers and the Desktop's bounded previous-exit envelope."""

from __future__ import annotations

import json
import os
import re
import tempfile
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal, TypedDict

from procuremate_agent.util.logging import get_logger

logger = get_logger("agent.run_state")

StopReason = Literal[
    "app_quit", "update", "restart", "system_shutdown", "user_logoff", "signal", "unknown"
]
STOP_REASONS: tuple[StopReason, ...] = (
    "app_quit",
    "update",
    "restart",
    "system_shutdown",
    "user_logoff",
    "signal",
    "unknown",
)


class GaveUp(TypedDict):
    kind: Literal["crash", "watchdog"]
    at: str


class _ExitKind(TypedDict):
    kind: Literal["clean", "unclean", "crash", "forced", "watchdog"]


class PreviousExit(_ExitKind, total=False):
    reason: StopReason
    exit_code: int | None
    signal: str | None
    consecutive_crashes: int
    gave_up: GaveUp | None


_DESKTOP_KEYS = frozenset({"kind", "exit_code", "signal", "consecutive_crashes", "gave_up"})
_ISO_DATETIME = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})")


def _utc_now_iso() -> str:
    return datetime.now(UTC).isoformat()


def _is_datetime(value: object) -> bool:
    if not isinstance(value, str) or not _ISO_DATETIME.fullmatch(value):
        return False
    try:
        return datetime.fromisoformat(value).tzinfo is not None
    except ValueError:
        return False


def _desktop_previous_exit(raw: str) -> PreviousExit | None:
    """Validate every field before keeping any; never return arbitrary Desktop text."""
    try:
        value = json.loads(raw)
    except (ValueError, RecursionError):
        return None
    if (
        not isinstance(value, dict)
        or not value.keys() <= _DESKTOP_KEYS
        or value.get("kind") not in ("crash", "forced", "watchdog")
    ):
        return None
    result: PreviousExit = {"kind": value["kind"]}
    if "exit_code" in value:
        code = value["exit_code"]
        if code is not None and (type(code) is not int or not -2147483648 <= code <= 4294967295):
            return None
        result["exit_code"] = code
    if "signal" in value:
        signal = value["signal"]
        if signal is not None and (
            not isinstance(signal, str) or not re.fullmatch(r"[A-Z0-9]{1,16}", signal)
        ):
            return None
        result["signal"] = signal
    if "consecutive_crashes" in value:
        count = value["consecutive_crashes"]
        if type(count) is not int or not 0 <= count <= 100:
            return None
        result["consecutive_crashes"] = count
    if "gave_up" in value:
        gave_up = value["gave_up"]
        if gave_up is None:
            result["gave_up"] = None
        elif (
            isinstance(gave_up, dict)
            and gave_up.keys() == {"kind", "at"}
            and gave_up["kind"] in ("crash", "watchdog")
            and _is_datetime(gave_up["at"])
        ):
            result["gave_up"] = {"kind": gave_up["kind"], "at": gave_up["at"]}
        else:
            return None
    return result


class RunStateStore:
    """One process owns its marker only after begin's atomic write succeeds.

    File version and run timestamps stay local. Only allowlisted previous-exit
    facts are returned for the heartbeat. IO errors propagate to the caller;
    neither their messages nor the Desktop environment value are logged here.
    """

    def __init__(
        self,
        path: Path,
        *,
        clock: Callable[[], str] = _utc_now_iso,
        environ: Mapping[str, str] | None = None,
    ) -> None:
        self._path = path
        self._clock = clock
        self._environ = os.environ if environ is None else environ
        self._run_id: str | None = None
        self._started_at: str | None = None

    @property
    def started_at(self) -> str:
        if self._started_at is None:
            raise RuntimeError("run marker has not begun")
        return self._started_at

    def _previous(self) -> PreviousExit | None:
        try:
            value = json.loads(self._path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return None
        except (ValueError, RecursionError, OSError):
            return {"kind": "unclean"}
        if isinstance(value, dict) and value.get("clean") is True:
            reason = value.get("reason")
            if isinstance(reason, str) and reason in STOP_REASONS:
                return {"kind": "clean", "reason": reason}
        return {"kind": "unclean"}

    def begin(self, run_id: str) -> PreviousExit | None:
        if self._run_id is not None:
            raise RuntimeError("run marker has already begun")
        previous = self._previous()
        raw = self._environ.get("PROCUREMATE_PREVIOUS_EXIT")
        if raw is not None:
            desktop = _desktop_previous_exit(raw)
            if desktop is None:
                logger.warning("invalid Desktop previous-exit report ignored")
            else:
                # Desktop can observe a watchdog restart even when its child
                # finished cleanly. Keep that child's reason, but not its kind.
                if previous is not None and previous["kind"] == "clean":
                    desktop["reason"] = previous["reason"]
                previous = desktop
        started_at = self._clock()
        self._write({"v": 1, "run_id": run_id, "started_at": started_at, "clean": False})
        self._run_id, self._started_at = run_id, started_at
        return previous

    def finish(self, reason: StopReason) -> None:
        if self._run_id is None:
            return
        if reason not in STOP_REASONS:
            raise ValueError("unknown run stop reason")
        self._write(
            {
                "v": 1,
                "run_id": self._run_id,
                "started_at": self.started_at,
                "clean": True,
                "stopped_at": self._clock(),
                "reason": reason,
            }
        )

    def _write(self, marker: Mapping[str, object]) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        temporary_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=self._path.parent,
                prefix=f".{self._path.name}.",
                suffix=".tmp",
                delete=False,
            ) as temporary:
                temporary_path = Path(temporary.name)
                json.dump(marker, temporary)
                temporary.flush()
                os.fsync(temporary.fileno())
            os.replace(temporary_path, self._path)
        finally:
            if temporary_path is not None:
                try:
                    temporary_path.unlink(missing_ok=True)
                except OSError:
                    pass

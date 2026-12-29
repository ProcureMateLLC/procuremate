"""Why this helper is asking to be linked again.

When the cloud stops accepting the helper's identity (an administrator pressed
"Revoke helper", or the operator switched workspaces) the helper forgets that
identity and offers a fresh setup link. Without a note of *why*, the window
after the next restart reads like a first install — "Almost there" — which
tells the person at the desk nothing about what happened or whether their
cameras are still set up.

The note is plain state, not a secret, so it lives in the state directory next
to ``connected_cameras.json`` rather than in the OS keychain. It is written
when an identity is discarded and cleared the moment a link succeeds.
"""

from __future__ import annotations

import json
import os
import tempfile
from dataclasses import asdict, dataclass
from datetime import UTC, datetime, timedelta, tzinfo
from pathlib import Path

REASON_CLOUD_REJECTED = "cloud_rejected"
REASON_WORKSPACE_SWITCH = "workspace_switch"
_REASONS = frozenset({REASON_CLOUD_REJECTED, REASON_WORKSPACE_SWITCH})


@dataclass(frozen=True)
class RelinkNote:
    reason: str
    at: str  # ISO-8601 with timezone
    previous_agent_id: str | None = None

    def __post_init__(self) -> None:
        if self.reason not in _REASONS:
            raise ValueError(f"unknown relink reason: {self.reason!r}")
        parsed = datetime.fromisoformat(self.at)
        if parsed.tzinfo is None:
            raise ValueError("relink note timestamps must include a timezone")

    def to_dict(self) -> dict[str, str | None]:
        return asdict(self)


class RelinkNoteStore:
    """Read/write/clear the single relink note. Missing or corrupt → ``None``."""

    def __init__(self, path: Path) -> None:
        self._path = path

    def read(self) -> RelinkNote | None:
        try:
            raw = json.loads(self._path.read_text(encoding="utf-8"))
        except (FileNotFoundError, ValueError, OSError):
            return None
        if not isinstance(raw, dict):
            return None
        reason = raw.get("reason")
        at = raw.get("at")
        previous = raw.get("previous_agent_id")
        if not isinstance(reason, str) or not isinstance(at, str):
            return None
        try:
            return RelinkNote(
                reason=reason,
                at=at,
                previous_agent_id=previous if isinstance(previous, str) and previous else None,
            )
        except ValueError:
            return None

    def write(self, note: RelinkNote) -> None:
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
                json.dump(note.to_dict(), temporary)
                temporary.flush()
                os.fsync(temporary.fileno())
            os.replace(temporary_path, self._path)
        finally:
            if temporary_path is not None:
                try:
                    temporary_path.unlink(missing_ok=True)
                except OSError:
                    pass

    def clear(self) -> None:
        try:
            self._path.unlink(missing_ok=True)
        except OSError:
            pass


def describe_when(at_iso: str, *, now: datetime, local_tz: tzinfo | None = None) -> str:
    """A plain-language time the person at the desk can place: "12 minutes ago",
    "3 hours ago", "yesterday at 9:48 AM", "on Aug 20 at 9:48 AM"."""
    at = datetime.fromisoformat(at_iso)
    if now.tzinfo is None:
        now = now.replace(tzinfo=UTC)
    elapsed = now - at
    if elapsed < timedelta(minutes=1):
        return "just now"
    if elapsed < timedelta(hours=1):
        minutes = int(elapsed.total_seconds() // 60)
        return f"{minutes} minute{'s' if minutes != 1 else ''} ago"
    if elapsed < timedelta(hours=24):
        hours = int(elapsed.total_seconds() // 3600)
        return f"{hours} hour{'s' if hours != 1 else ''} ago"
    local = at.astimezone(local_tz) if local_tz is not None else at.astimezone()
    local_now = now.astimezone(local_tz) if local_tz is not None else now.astimezone()
    clock = local.strftime("%I:%M %p").lstrip("0")
    if local.date() == (local_now - timedelta(days=1)).date():
        return f"yesterday at {clock}"
    return f"on {local.strftime('%b')} {local.day} at {clock}"


def relink_copy(
    note: RelinkNote, *, now: datetime, local_tz: tzinfo | None = None
) -> tuple[str, str]:
    """(headline, detail) for the pairing state that follows a discarded link.

    The headline names what happened so nobody mistakes this for a fresh
    install; the detail says when, reassures that nothing local was lost, and
    gives the one next action.
    """
    when = describe_when(note.at, now=now, local_tz=local_tz)
    if note.reason == REASON_WORKSPACE_SWITCH:
        return (
            "Link this helper to its new workspace",
            f"You chose to switch workspaces {when}. ProcureMate finished sending all "
            "queued camera evidence before it switched. Your cameras and camera logins "
            "are still on this computer. Sign in to the workspace you want in your "
            "browser, then finish sign-in from this helper's setup link.",
        )
    return (
        "ProcureMate stopped trusting this helper — link it again",
        f"ProcureMate stopped accepting this helper's secure link {when} (this happens "
        "after “Revoke helper” on the camera page). Your cameras, camera logins and "
        "pending results are still on this computer. Finish sign-in in your browser "
        "from this helper's setup link to reconnect them.",
    )

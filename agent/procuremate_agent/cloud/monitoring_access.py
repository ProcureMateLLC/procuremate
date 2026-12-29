"""Interpret cloud monitoring deadlines without trusting malformed grants."""

from datetime import datetime


def monitoring_deadline(value: object, *, now: datetime) -> datetime | None:
    """Return the grant's end, or expire it now if a supplied value is invalid.

    Only ``None`` means unlimited access. A timezone is required so an offline
    Helper makes the same decision regardless of the computer's local timezone.
    """
    if value is None:
        return None
    if not isinstance(value, str):
        return now
    try:
        deadline = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return now
    return deadline if deadline.utcoffset() is not None else now

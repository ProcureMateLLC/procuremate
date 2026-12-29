"""Ground truth for recorded camera footage, and the scoring that compares a run to it.

Pure: no models, video or IO beyond reading one JSON Lines file. One line per
clip. An event is ONE reach into the storage: the hand crosses into the shelf
area, grasps or releases something, and withdraws. A take followed later by a
put-back is two events. Showing an item to the camera, reflections in a mirror
and walking past are not events; they are listed as distractors so a false
alarm can be attributed to what caused it.
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass, field
from pathlib import Path

Box = tuple[float, float, float, float]  # x, y, width, height in frame-relative units

EVENT_KINDS = frozenset({"take", "putback", "touch_no_change", "rearrange", "unclear"})


@dataclass(frozen=True)
class LabelledEvent:
    kind: str
    start_s: float
    contact_s: float
    end_s: float
    product: str
    hand_box: Box
    best_view_s: float | None
    best_view_box: Box | None


@dataclass(frozen=True)
class ClipLabels:
    clip: str
    setup: str
    body_visibility: str
    zone: Box
    duration_s: float
    events: tuple[LabelledEvent, ...]
    distractors: tuple[tuple[float, float, str], ...] = field(default_factory=tuple)
    split: str = "dev"
    #: The registered recording session the line belongs to, for labels made from a
    #: session's timed script (``dataset_registry labels-template``); ``None`` for the
    #: committed historical labels. A holdout session's clips are read only under its
    #: sealed lifecycle, never as the labels' former holdout.
    session: str | None = None


#: A recording session's name: the one rule, which the registry names sessions by too
#: (``dataset_registry``).
SESSION_NAME = r"^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$"
_SESSION = re.compile(SESSION_NAME)


def _number(value: object, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(f"{name} must be a finite number")
    return float(value)


def _box(value: object, name: str) -> Box:
    if not isinstance(value, (list, tuple)) or len(value) != 4:
        raise ValueError(f"{name} must be [x, y, width, height]")
    x, y, width, height = (_number(part, name) for part in value)
    if not (0 <= x <= 1 and 0 <= y <= 1 and 0 < width <= 1 and 0 < height <= 1):
        raise ValueError(f"{name} must lie in frame-relative 0..1 units")
    return x, y, width, height


def _event(raw: dict[str, object], clip: str) -> LabelledEvent:
    kind = raw.get("kind")
    if kind not in EVENT_KINDS:
        raise ValueError(f"{clip}: unknown event kind {kind!r}")
    start, contact, end = (
        _number(raw.get(key), f"{clip} {key}") for key in ("start_s", "contact_s", "end_s")
    )
    if not start <= contact <= end:
        raise ValueError(f"{clip}: an event must satisfy start <= contact <= end")
    best = raw.get("best_view_s")
    best_s = None if best is None or best == -1 else _number(best, f"{clip} best_view_s")
    best_box = raw.get("best_view_box")
    return LabelledEvent(
        kind=str(kind),
        start_s=start,
        contact_s=contact,
        end_s=end,
        product=str(raw.get("product") or ""),
        hand_box=_box(raw.get("hand_box"), f"{clip} hand_box"),
        best_view_s=best_s,
        best_view_box=_box(best_box, f"{clip} best_view_box") if best_box else None,
    )


def load_labels(path: Path) -> list[ClipLabels]:
    """Read and validate a labels file; a malformed line fails the whole file."""
    return parse_labels(path.read_text(encoding="utf-8"))


def parse_labels(text: str) -> list[ClipLabels]:
    """A labels file's text, validated as ``load_labels`` validates it."""
    clips: list[ClipLabels] = []
    seen: set[str] = set()
    for number, line in enumerate(text.splitlines(), 1):
        if not line.strip():
            continue
        raw = json.loads(line)
        if not isinstance(raw, dict) or not isinstance(raw.get("clip"), str):
            raise ValueError(f"line {number}: each line must be an object naming its clip")
        clip = raw["clip"]
        if clip in seen:
            raise ValueError(f"line {number}: clip {clip} is labelled twice")
        seen.add(clip)
        raw_events = raw.get("events")
        if not isinstance(raw_events, list):
            raise ValueError(f"{clip}: events must be a list")
        distractors = tuple(
            (_number(item["start_s"], clip), _number(item["end_s"], clip), str(item["what"]))
            for item in raw.get("distractors", [])
        )
        split = raw.get("split", "dev")
        if split not in ("dev", "holdout"):
            raise ValueError(f"{clip}: split must be dev or holdout")
        session = raw.get("session")
        if session is not None and not (isinstance(session, str) and _SESSION.match(session)):
            raise ValueError(f"{clip}: session must be a registered session's name")
        clips.append(
            ClipLabels(
                clip=clip,
                setup=str(raw.get("setup") or "unknown"),
                body_visibility=str(raw.get("body_visibility") or "unknown"),
                zone=_box(raw.get("zone"), f"{clip} zone"),
                duration_s=_number(raw.get("duration_s"), f"{clip} duration_s"),
                events=tuple(
                    sorted((_event(event, clip) for event in raw_events), key=lambda e: e.start_s)
                ),
                distractors=distractors,
                split=split,
                session=session,
            )
        )
    return clips


def select_clips(
    clips: Iterable[ClipLabels], prefixes: Sequence[str] | None, split: str
) -> list[ClipLabels]:
    """The clips a run reads: named by a prefix (every clip when none is given), of one
    split (or ``all``)."""
    return [
        labels
        for labels in clips
        if (not prefixes or any(labels.clip.startswith(prefix) for prefix in prefixes))
        and (split == "all" or labels.split == split)
    ]


_FACE = re.compile(r"\bfaces?\b", re.IGNORECASE)


def _strings(value: object) -> Iterator[str]:
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from _strings(item)
    elif isinstance(value, list):
        for item in value:
            yield from _strings(item)


def clips_mentioning_faces(path: Path) -> frozenset[str]:
    """The clips whose label line mentions a face anywhere in its text (the word ``face``
    or ``faces``, any case): such a clip is never uploaded for pay (decision D12).

    Every text value of the line counts, including fields the loader does not keep.
    The match is deliberately broad: a false match only keeps a clip off the paid path.
    """
    found: set[str] = set()
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        raw = json.loads(line)
        if not isinstance(raw, dict) or not isinstance(raw.get("clip"), str):
            continue
        if any(_FACE.search(text) for text in _strings(raw)):
            found.add(raw["clip"])
    return frozenset(found)


@dataclass(frozen=True)
class Detected:
    """One reach the pipeline acted on, in clip seconds."""

    entry_s: float
    exit_s: float


@dataclass(frozen=True)
class ClipScore:
    clip: str
    setup: str
    events: int
    hits: int
    duplicates: int
    false_alarms: int
    minutes: float
    #: Labelled event index -> the detection matched to it.
    matches: tuple[tuple[int, int], ...]
    #: Detection indices that matched nothing, with what they overlapped.
    false_alarm_causes: tuple[tuple[int, str], ...]
    #: Per false alarm, in the same order, every labelled distractor it overlaps.
    false_alarm_distractors: tuple[tuple[str, ...], ...] = ()


def _overlaps(detection: Detected, start: float, end: float, slack_s: float) -> float:
    """Seconds of overlap with [start, end] widened by `slack_s` (negative: none)."""
    return min(detection.exit_s, end + slack_s) - max(detection.entry_s, start - slack_s)


def score_clip(
    labels: ClipLabels, detections: list[Detected], *, slack_s: float = 0.5
) -> ClipScore:
    """Match detections to labelled events one-to-one by greatest overlap.

    The slack forgives a label's edges when matching. A detection left over is a
    duplicate only if it overlaps an action itself (one real action reported
    twice -- the failure that double-counts stock); any other is a false alarm,
    attributed to any distractor it overlaps.
    """
    candidates = sorted(
        (
            (_overlaps(detection, event.start_s, event.end_s, slack_s), event_index, index)
            for event_index, event in enumerate(labels.events)
            for index, detection in enumerate(detections)
        ),
        reverse=True,
    )
    matched_events: dict[int, int] = {}
    used: set[int] = set()
    for overlap, event_index, index in candidates:
        if overlap < 0 or event_index in matched_events or index in used:
            continue
        matched_events[event_index] = index
        used.add(index)
    duplicates = 0
    causes: list[tuple[int, str]] = []
    overlapped: list[tuple[str, ...]] = []
    for index, detection in enumerate(detections):
        if index in used:
            continue
        if any(
            _overlaps(detection, event.start_s, event.end_s, 0.0) > 0 for event in labels.events
        ):
            duplicates += 1
            continue
        whats = tuple(
            what
            for start, end, what in labels.distractors
            if _overlaps(detection, start, end, slack_s) >= 0
        )
        causes.append((index, whats[0] if whats else "unattributed"))
        overlapped.append(whats)
    return ClipScore(
        clip=labels.clip,
        setup=labels.setup,
        events=len(labels.events),
        hits=len(matched_events),
        duplicates=duplicates,
        false_alarms=len(causes),
        minutes=labels.duration_s / 60,
        matches=tuple(sorted(matched_events.items())),
        false_alarm_causes=tuple(causes),
        false_alarm_distractors=tuple(overlapped),
    )


@dataclass(frozen=True)
class Summary:
    clips: int
    events: int
    hits: int
    duplicates: int
    false_alarms: int
    minutes: float
    #: False alarms no labelled distractor explains: on an empty-room recording,
    #: reaches imagined with nobody there.
    unattributed: int = 0

    @property
    def recall(self) -> float | None:
        return self.hits / self.events if self.events else None

    @property
    def false_alarms_per_minute(self) -> float | None:
        return self.false_alarms / self.minutes if self.minutes else None

    def to_dict(self) -> dict[str, object]:
        return {
            "clips": self.clips,
            "events": self.events,
            "hits": self.hits,
            "recall": None if self.recall is None else round(self.recall, 4),
            "duplicates": self.duplicates,
            "false_alarms": self.false_alarms,
            "false_alarms_per_minute": (
                None
                if self.false_alarms_per_minute is None
                else round(self.false_alarms_per_minute, 4)
            ),
            "false_alarms_per_hour": (
                None if not self.minutes else round(60 * self.false_alarms / self.minutes, 3)
            ),
            "unattributed_false_alarms": self.unattributed,
            "minutes": round(self.minutes, 3),
        }


def summarize(scores: Iterable[ClipScore]) -> Summary:
    rows = list(scores)
    return Summary(
        clips=len(rows),
        events=sum(row.events for row in rows),
        hits=sum(row.hits for row in rows),
        duplicates=sum(row.duplicates for row in rows),
        false_alarms=sum(row.false_alarms for row in rows),
        minutes=sum(row.minutes for row in rows),
        unattributed=sum(
            cause == "unattributed" for row in rows for _, cause in row.false_alarm_causes
        ),
    )


def containment(outer: Box, inner: Box) -> float:
    """Share of `inner` that lies inside `outer` (1.0 = fully contained)."""
    across = min(outer[0] + outer[2], inner[0] + inner[2]) - max(outer[0], inner[0])
    down = min(outer[1] + outer[3], inner[1] + inner[3]) - max(outer[1], inner[1])
    area = inner[2] * inner[3]
    return max(0.0, across) * max(0.0, down) / area if area > 0 else 0.0

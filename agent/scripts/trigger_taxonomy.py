"""Why a labelled shelf action produced no reach: the trigger's own gates, asked again.

Pure: no frames, models or IO. Each labelled action is given the first cause,
in the order below, that explains what the run did with it. The questions are
the trigger's own, asked with the segmenter's own helpers
(``procuremate_agent/inference/reach.py``: the open/close state machine, the
join, the cut at depth troughs, and the duration and depth gates), so the
replay cannot drift from the code it explains: ``replay_gates`` keeps exactly
what ``segment_reaches`` keeps (``tests/test_trigger_taxonomy.py``).
``reach.py`` itself is not changed.

Causes, in the order they are decided (code: name):

- T0 ``emitted``: the scoring matched a reported reach to the action. The match
  forgives the scoring's slack past the label's edges and does not ask that the
  moment of contact lie in a reach window; ``contact_in_a_reach_window``, which
  does, stays the metric that decides trigger work, and the receipt counts
  matched actions without it (``emitted_contact_outside_reach_window``).
- T1 ``claimed_by_neighbour_action``: a reported reach overlaps the action, but
  the one-to-one match gave it to a neighbouring action.
- T2 ``held_to_lens``: a reach overlapping it was dropped as a product held up to
  the camera (the knuckles pointed at the lens throughout).
- T3 ``no_palm_in_crop``: no palm was seen near the action.
- T4 ``palm_below_open_score``: palms were seen, none strong enough to open a reach.
- T5 ``outside_zone``: strong palms were seen, none with its fingers in the watched area.
- T6 ``not_opened``: strong palms in the area never opened a reach window.
- T10 ``passed_gates_not_emitted``: a segment passed every gate, but the pipeline
  did not report it (an earlier report covered it, too few samples followed it,
  or two arms tied in depth).
- T7 ``trough_split``: the whole window would have passed the gates, but the cuts
  at depth troughs left no piece that did.
- T8 ``duration``: a piece was deep enough but too brief.
- T9 ``depth``: no piece reached the minimum depth.

"Near" is within the scoring's slack of the label's edges. A cause's detail
holds numbers only, never label text. ``distractor_category`` reduces the
labelled distractors a false reach overlaps to a fixed, coarse category, so a
receipt can count false reaches without quoting a label.
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field

from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.reach import (
    _TIME_EPSILON_S,
    PoseSample,
    ReachConfig,
    ReachEvent,
    _event,
    _join,
    _split,
    _windows_for_person,
    depth_in,
)
from scripts.event_labels import Detected, LabelledEvent

#: The actions that change stock, and so decide trigger work.
STOCK_KINDS = ("take", "putback")

#: Every cause by name, with its code, in the order they are decided.
CAUSES: dict[str, str] = {
    "emitted": "T0",
    "claimed_by_neighbour_action": "T1",
    "held_to_lens": "T2",
    "no_palm_in_crop": "T3",
    "palm_below_open_score": "T4",
    "outside_zone": "T5",
    "not_opened": "T6",
    "passed_gates_not_emitted": "T10",
    "trough_split": "T7",
    "duration": "T8",
    "depth": "T9",
}


@dataclass(frozen=True)
class Segment:
    """One piece the segmenter cut from a reach window, and the gates it meets.

    ``window`` is the whole joined window the piece was cut from, as one reach:
    what the gates would have judged had the trough cut not been made.
    """

    reach: ReachEvent
    window: ReachEvent
    long_enough: bool
    deep_enough: bool

    @property
    def emitted(self) -> bool:
        """Kept by ``segment_reaches``."""
        return self.long_enough and self.deep_enough


def _long_enough(reach: ReachEvent, config: ReachConfig) -> bool:
    return reach.duration_s + _TIME_EPSILON_S >= config.min_duration_s


def _deep_enough(reach: ReachEvent, config: ReachConfig) -> bool:
    return reach.peak_depth >= config.min_peak_depth


def replay_gates(
    samples: Iterable[PoseSample], area: NormalizedBox, config: ReachConfig
) -> list[Segment]:
    """Every piece ``segment_reaches`` cuts, kept or not, in the order it cuts them.

    The same steps in the same order: per arm, the open/close state machine,
    then the join, then the cut at depth troughs, then the duration and depth
    gates. The pieces that pass both are exactly what ``segment_reaches`` returns.
    """
    by_person: dict[int, list[PoseSample]] = {}
    for sample in samples:
        by_person.setdefault(sample.person, []).append(sample)
    segments: list[Segment] = []
    for person, person_samples in by_person.items():
        person_samples.sort(key=lambda sample: sample.t)
        for window in _join(_windows_for_person(person_samples, area, config), config):
            whole = _event(window, person)
            for piece in _split(window, config):
                reach = _event(piece, person)
                segments.append(
                    Segment(
                        reach=reach,
                        window=whole,
                        long_enough=_long_enough(reach, config),
                        deep_enough=_deep_enough(reach, config),
                    )
                )
    return segments


@dataclass(frozen=True)
class Cause:
    """Why one labelled action was or was not reported. ``detail`` holds numbers only."""

    name: str
    detail: dict[str, float] = field(default_factory=dict)

    @property
    def code(self) -> str:
        return CAUSES[self.name]


def _meets(start: float, end: float, low: float, high: float) -> bool:
    """[start, end] touches [low, high]."""
    return min(end, high) - max(start, low) >= 0


def classify_event(
    event: LabelledEvent,
    *,
    matched: bool,
    detections: Sequence[Detected],
    held_to_lens: Sequence[tuple[float, float]],
    samples: Sequence[PoseSample],
    area: NormalizedBox,
    config: ReachConfig,
    slack_s: float,
) -> Cause:
    """The first cause, in the trigger's order, that explains this action's outcome.

    ``matched``: the scoring gave the action a reported reach. ``detections``:
    every reach the run reported. ``held_to_lens``: (entry, exit) of each reach
    dropped as a product held up to the camera. ``samples``: every arm sample
    the run took, with ``config`` the reach rules it ran. The action is looked
    for within ``slack_s`` of its labelled edges, as the scoring matches it.
    """
    if matched:
        return Cause("emitted")
    low, high = event.start_s - slack_s, event.end_s + slack_s
    if any(_meets(d.entry_s, d.exit_s, low, high) for d in detections):
        return Cause("claimed_by_neighbour_action")
    if any(_meets(entry, exit_s, low, high) for entry, exit_s in held_to_lens):
        return Cause("held_to_lens")
    nearby = [sample for sample in samples if low <= sample.t <= high]
    palms = [(sample, sample.wrist) for sample in nearby if sample.wrist is not None]
    if not palms:
        return Cause("no_palm_in_crop", {"samples": len(nearby)})
    strong = [(s, wrist) for s, wrist in palms if s.wrist_visibility >= config.open_visibility]
    if not strong:
        return Cause(
            "palm_below_open_score",
            {"max_score": round(max(s.wrist_visibility for s, _ in palms), 3)},
        )
    margin = config.picture_edge_margin
    inside = [s for s, wrist in strong if depth_in(area, wrist, picture_edge_margin=margin) > 0]
    if not inside:
        return Cause("outside_zone", {"strong": len(strong)})
    gated = replay_gates(samples, area, config)
    pieces = [s for s in gated if _meets(s.reach.start_t, s.reach.end_t, low, high)]
    if not pieces:
        return Cause("not_opened", {"inside_strong": len(inside)})
    detail = {
        "max_peak_depth": round(max(piece.reach.peak_depth for piece in pieces), 4),
        "max_duration_s": round(max(piece.reach.duration_s for piece in pieces), 3),
    }
    if any(piece.emitted for piece in pieces):
        return Cause("passed_gates_not_emitted", detail)
    windows = [s.window for s in gated if _meets(s.window.start_t, s.window.end_t, low, high)]
    if any(_long_enough(w, config) and _deep_enough(w, config) for w in windows):
        return Cause("trough_split", detail)
    if any(piece.deep_enough for piece in pieces):
        return Cause("duration", detail)
    return Cause("depth", detail)


#: Coarse kinds of labelled distractor, by keyword, checked in this order.
_DISTRACTOR_KINDS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("wave", re.compile(r"\bwav(e|ed|es|ing)\b")),
    (
        "held_up_shown",
        re.compile(
            r"(hold|held|holding|show|shown|showing|display|present|raise|lift).{0,80}(camera|lens)"
            r"|(camera|lens).{0,30}(hold|held|show|display)"
            r"|label facing|toward(s)? the (camera|lens)|up to the (camera|lens)|shows? (it|the)"
        ),
    ),
    ("reflection", re.compile(r"reflect")),
    (
        "walk_by",
        re.compile(
            r"\bwalk|\bpass(es|ing)?\b|\bpast\b|\benters?\b|\bleaves?\b|\bexits?\b|carr(y|ies|ying)"
        ),
    ),
    ("door", re.compile(r"\bdoors?\b")),
)

#: What a false reach counts under, in order of precedence.
FALSE_ALARM_CATEGORIES = (
    *(name for name, _ in _DISTRACTOR_KINDS),
    "other",
    "unattributed",
)


def distractor_category(what: str) -> str:
    """The coarse category a labelled distractor's description falls in."""
    low = what.lower()
    return next((name for name, pattern in _DISTRACTOR_KINDS if pattern.search(low)), "other")


def false_alarm_category(overlaps: Iterable[str]) -> str:
    """The one category a false reach counts under: its distractors' first, else unattributed."""
    found = {distractor_category(what) for what in overlaps}
    return next((name for name in FALSE_ALARM_CATEGORIES if name in found), "unattributed")

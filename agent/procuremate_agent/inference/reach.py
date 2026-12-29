"""Pure segmentation of timestamped hand observations into shelf reaches.

The bundled palm detector supplies these observations in production. Saved pose
observations use the same contract when replaying historical evaluation fixtures.
No frames, network requests or inventory decisions belong in this module.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

from .geometry import NormalizedBox

Point = tuple[float, float]
_TIME_EPSILON_S = 1e-6  # Float clock subtraction must not move an inclusive boundary.


@dataclass(frozen=True)
class PoseSample:
    """One person's arm landmarks at one instant, in frame-relative 0..1 space.

    `wrist` is None when the model reported no wrist at all. A wrist that was
    reported but poorly seen belongs in `wrist_visibility`, not here -- the
    difference matters, because a low-confidence wrist is exactly the signal that
    hallucinated 110 windows in an empty bathroom.
    """

    t: float
    person: int
    wrist: Point | None
    wrist_visibility: float
    elbow: Point | None = None
    elbow_visibility: float = 0.0
    #: The person's on-screen height as a fraction of the frame's height, when
    #: the pose adapter reports a box. The crop needs it, because it is the only
    #: measurement here that tracks how far away someone is without also moving
    #: when they change pose (PM-491). Reach segmentation reads it only for the
    #: palm-scale withdrawal cut (``ReachConfig.split_scale_ratio``).
    body_scale: float | None = None
    #: The hand trigger's judgement that this palm points its knuckles at the lens:
    #: a product being shown to the camera. None when the sampler cannot tell.
    toward_lens: bool | None = None
    #: The pose model's left minus right shoulder x, in frame widths, for this arm's
    #: person: positive when they face the camera. None without a person.
    shoulder_span: float | None = None


@dataclass(frozen=True)
class ReachConfig:
    # Open strict, sustain forgiving. Field round 2 found that a strict threshold
    # everywhere removed every false window on an idle scene but then missed a
    # real grab made with the camera's far-side arm, where the torso hid the
    # wrist for the whole reach. Neither value works alone.
    open_visibility: float = 0.65
    sustain_visibility: float = 0.40
    # An elbow can SUSTAIN a reach but never START one -- see resolve_position.
    elbow_visibility: float = 0.65

    open_samples: int = 2
    close_samples: int = 4
    # A far camera sees a reaching palm at 0.50 to 0.65, under open_visibility, all
    # the way in (RJ room1, 2026-10-23). When set, a palm at or above this, inside
    # the area, may open a reach too, but only on steady_open_samples consecutive
    # samples of the same tracked arm whose points spread more than
    # steady_open_travel of the frame: a still low-score palm (one hallucinated onto
    # a shelf bottle) or one flickering in place never does. 0.03 is twice the still
    # spot's radius (hands.StaticPalmConfig). It only adds openings: a run whose last
    # open_samples samples are confident opens as it would without it. None keeps
    # the confident opener alone.
    steady_open_visibility: float | None = None
    steady_open_samples: int = 4
    steady_open_travel: float = 0.03
    # When enabled, confident opening observations may bridge a missing wrist
    # for up to this elapsed time. Missing samples never count as positives;
    # a visible wrist outside the area or below open_visibility resets the run.
    # Both sides of a bridged gap must also reach min_peak_depth; a boundary
    # brush plus one deep observation is not enough evidence through a dropout.
    # Zero retains the historical consecutive-sample opener.
    open_gap_s: float = 0.0

    # Fragmentation and merging are the same missing piece from opposite sides.
    # Join first, then split: a gap shorter than this is a tracking dropout, not
    # the end of a reach.
    join_gap_s: float = 0.6

    # Splitting. Depth is how far inside the watched area the wrist is, 0 at the
    # boundary and 1 at the centre. One reach is one excursion: in, peak, out. The
    # hand falling from a peak to this fraction of it or less, then heading in
    # again, is the boundary between two reaches. The cut is made as the hand
    # turns back in, before the next peak exists, so a small rise on the way out
    # can still become a second reach of its own.
    #
    # 0.55 was a first guess and it over-split real footage: on the test clips the
    # dominant cause of fragmentation was this rule, not tracking dropouts (only
    # 6 of the gaps between consecutive events exceeded join_gap_s -- the rest
    # had been joined and were then cut again here). A single fridge visit came
    # out as 8 events against a target of about five.
    #
    # PR #698 measured fewer fragments at 0.15: every clip containing
    # real activity still fires in both rooms (kitchen
    # 56 -> 32 events, bathroom incl. IR night 16 -> 11, idle clip still silent),
    # and the MERL browsing case this split exists to fix survives down to 0.10,
    # so this sits a 1.5x margin above where it regresses. TestSplitRatioCalibration
    # pins both ends. These are activity/segmentation checks, not product or
    # quantity accuracy, and they predate measuring the dip from the peak
    # (2026-09-28). Re-measure before moving it further down.
    split_trough_ratio: float = 0.15
    min_peak_depth: float = 0.08

    min_duration_s: float = 0.15

    # An edge of the watched area this close to the edge of the picture is the
    # picture's edge, not a way in (see depth_in). Off by default: the thresholds
    # above were calibrated on areas measured against all four edges.
    picture_edge_margin: float = 0.0

    # A second way to tell two reaches apart, for a camera close to the shelf: the
    # hand came out of the shelf toward the lens and went back in, without leaving
    # the watched area in the picture. Its palm then looks much larger than at the
    # shelf. A sample whose scale (``PoseSample.body_scale``) is more than
    # ``split_scale_ratio`` times the shelf scale is in front of the shelf;
    # ``split_scale_samples`` of them in a row, then the hand back at shelf scale,
    # cut the reach -- only if the hand had gone ``split_scale_min_depth`` deep at
    # shelf scale since the last cut. The shelf scale is the second smallest the
    # window has shown, so one undersized palm box cannot make a steady reach look
    # in front of the shelf. This only adds cuts; every depth-trough cut stays.
    # 0 switches it off. On clip 19-41-31 a put-back and the take after it were
    # one reach: between them the palm came out to 1.9-2.9 times its shelf size
    # for 2 s while staying inside the area in the picture.
    split_scale_ratio: float = 0.0
    split_scale_samples: int = 4
    # How deep the hand must have gone at shelf scale before such a cut. Its own
    # setting, not min_peak_depth, so relaxing the reach gates for evaluation
    # (scripts/reach_features.py) never relaxes the cut.
    split_scale_min_depth: float = 0.2

    def __post_init__(self) -> None:
        if not 0 < self.sustain_visibility <= self.open_visibility <= 1:
            raise ValueError(
                "visibility thresholds must satisfy 0 < sustain <= open <= 1; "
                "hysteresis is only meaningful in one direction"
            )
        if self.open_samples < 1 or self.close_samples < 1:
            raise ValueError("open_samples and close_samples must be at least 1")
        if not math.isfinite(self.open_gap_s) or self.open_gap_s < 0:
            raise ValueError("open_gap_s must be finite and nonnegative")
        if not 0 <= self.split_trough_ratio <= 1:
            raise ValueError("split_trough_ratio must be within 0..1")
        if not 0 <= self.picture_edge_margin < 0.5:
            raise ValueError("picture_edge_margin must be within 0..0.5")
        if self.steady_open_visibility is not None and not (
            0 < self.steady_open_visibility < self.open_visibility
        ):
            raise ValueError("steady_open_visibility must be within 0..open_visibility")
        if self.steady_open_samples < self.open_samples:
            raise ValueError("steady_open_samples must be at least open_samples")
        if not 0 <= self.steady_open_travel < 1:
            raise ValueError("steady_open_travel must be within 0..1")
        if not math.isfinite(self.split_scale_ratio) or self.split_scale_ratio < 0:
            raise ValueError("split_scale_ratio must be finite and nonnegative")
        if self.split_scale_samples < 1:
            raise ValueError("split_scale_samples must be at least 1")


@dataclass(frozen=True)
class ReachEvent:
    """One reach into the watched area by one person.

    `entry_*` and `exit_*` name the two moments the direction decision compares:
    the hand going in against the hand coming out. They are deliberately part of
    the event rather than recomputed downstream, so the crop comparer cannot
    disagree with the segmenter about which frames constitute this reach.
    """

    person: int
    start_t: float
    end_t: float
    entry_t: float
    exit_t: float
    entry_wrist: Point
    exit_wrist: Point
    peak_t: float
    peak_depth: float

    @property
    def duration_s(self) -> float:
        return self.end_t - self.start_t


def _finite(value: float) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _ways_in(area: NormalizedBox, picture_edge_margin: float) -> tuple[bool, bool, bool, bool]:
    """Which edges of `area` (left, top, right, bottom) a hand can come in by."""
    if picture_edge_margin <= 0:
        return True, True, True, True
    near = picture_edge_margin + 1e-9
    ways = (
        area.x > near,
        area.y > near,
        area.x + area.width < 1 - near,
        area.y + area.height < 1 - near,
    )
    # Drawn against every edge of the picture, the area says nothing about where
    # hands come from: measure against all four edges, as for any other area.
    return ways if any(ways) else (True, True, True, True)


def reach_area(area: NormalizedBox, *, picture_edge_margin: float = 0.0) -> NormalizedBox:
    """`area` carried out to the edges of the picture it was drawn against.

    An area drawn from 4% below the top of the picture still holds fingers on
    the top shelf at 1%. Unchanged when every edge is a way in.
    """
    left_in, top_in, right_in, bottom_in = _ways_in(area, picture_edge_margin)
    left = area.x if left_in else 0.0
    top = area.y if top_in else 0.0
    right = area.x + area.width if right_in else 1.0
    bottom = area.y + area.height if bottom_in else 1.0
    if (left, top, right, bottom) == (area.x, area.y, area.x + area.width, area.y + area.height):
        return area
    return NormalizedBox(left, top, right - left, bottom - top)


def _axis_depth(value: float, low: float, high: float, *, low_in: bool, high_in: bool) -> float:
    """Distance from the nearest edge a hand can cross along one axis, 0..1."""
    extent = high - low
    if low_in and high_in:
        return min(value - low, high - value) / (extent / 2)
    if low_in:
        return (value - low) / extent
    if high_in:
        return (high - value) / extent
    return 1.0


def depth_in(area: NormalizedBox, point: Point, *, picture_edge_margin: float = 0.0) -> float:
    """How far inside `area` a point is: 0 on the boundary or outside, 1 deepest.

    Distance to the NEAREST edge a hand can come in by, rather than depth past a
    particular edge -- we do not know which side a shelf is approached from, and
    setup does not ask. With a `picture_edge_margin`, an edge lying on the edge
    of the picture is not one: a camera mounted at a cabinet has the top shelf
    against the top of the frame, and measured from there the hand placing a
    bottle on that shelf looked like a hand leaving it (one put-back on the test
    19-53-52 was reported three times). Such edges are skipped, the area reaches
    the picture edge (reach_area), and an axis with no way in does not limit
    depth.
    """
    x, y = point
    ways = _ways_in(area, picture_edge_margin)
    if all(ways):
        left, right = area.x, area.x + area.width
        top, bottom = area.y, area.y + area.height
        if not (left <= x <= right and top <= y <= bottom):
            return 0.0
        horizontal = min(x - left, right - x) / (area.width / 2)
        vertical = min(y - top, bottom - y) / (area.height / 2)
        return max(0.0, min(1.0, min(horizontal, vertical)))
    region = reach_area(area, picture_edge_margin=picture_edge_margin)
    left, right = region.x, region.x + region.width
    top, bottom = region.y, region.y + region.height
    if not (left <= x <= right and top <= y <= bottom):
        return 0.0
    horizontal = _axis_depth(x, left, right, low_in=ways[0], high_in=ways[2])
    vertical = _axis_depth(y, top, bottom, low_in=ways[1], high_in=ways[3])
    return max(0.0, min(1.0, min(horizontal, vertical)))


def _resolve(sample: PoseSample, config: ReachConfig, *, is_open: bool) -> Point | None:
    """The landmark that counts for this sample, or None.

    Hysteresis lives here: while a reach is open the wrist only has to clear the
    forgiving threshold, and a confident elbow can stand in for a wrist that has
    been lost behind a torso. Neither concession applies while closed, because
    both would readmit the failure they exist to survive -- a low-confidence
    wrist hallucinated onto a shelf bottle, or someone leaning an elbow on the
    shelf without reaching for anything.
    """
    threshold = config.sustain_visibility if is_open else config.open_visibility
    if sample.wrist is not None and sample.wrist_visibility >= threshold:
        return sample.wrist
    if is_open and sample.elbow is not None and sample.elbow_visibility >= config.elbow_visibility:
        return sample.elbow
    return None


@dataclass(frozen=True)
class _Active:
    """A sample that counted, with its depth into the watched area."""

    t: float
    point: Point
    depth: float
    scale: float | None = None


@dataclass
class ReachDiagnostics:
    """Counts for one segmentation of a sample window, never process-lifetime totals.

    Supply a fresh instance for each snapshot. Runtime repeatedly segments the
    same history; accumulating these as events would count one reach many times.
    """

    observed_palms: int = 0
    confident_palms: int = 0
    inside_palms: int = 0
    inside_low_palms: int = 0
    opening_resets: int = 0
    open_tracks: int = 0
    short_candidates: int = 0
    shallow_candidates: int = 0
    eligible_candidates: int = 0


def _opens(pending: list[_Active], steady: list[bool], config: ReachConfig) -> int | None:
    """Where a run of opening samples opens a reach (an index into ``pending``), or None.

    The steady opener only adds openings. When the last ``open_samples`` samples are
    all confident the reach opens exactly as it would without it, at the start of that
    confident run, whatever low-score samples came before (a low sample there used to
    reset the run). Otherwise a run holding a low-score (steady) sample opens once it
    is ``steady_open_samples`` long and its last ``steady_open_samples`` points travel
    more than ``steady_open_travel``: a palm flickering in one place never does.
    Only that validated suffix starts the reach; older stationary pending points
    are not evidence that the moving reach was already underway.
    """
    confident = 0
    for low in reversed(steady):
        if low:
            break
        confident += 1
    if confident >= config.open_samples:
        return len(pending) - confident
    if not any(steady) or len(pending) < config.steady_open_samples:
        return None
    last = pending[-config.steady_open_samples :]
    travel = max(
        math.hypot(a.point[0] - b.point[0], a.point[1] - b.point[1]) for a in last for b in last
    )
    return len(pending) - len(last) if travel > config.steady_open_travel else None


def _windows_for_person(
    samples: list[PoseSample],
    area: NormalizedBox,
    config: ReachConfig,
    diagnostics: ReachDiagnostics | None = None,
) -> list[list[_Active]]:
    """Open/close state machine over one person's samples."""
    windows: list[list[_Active]] = []
    current: list[_Active] = []
    pending: list[_Active] = []
    pending_missing = False
    inactive_run = 0

    # Per pending sample: whether only the steady opener let it count.
    pending_steady: list[bool] = []

    for sample in samples:
        point = _resolve(sample, config, is_open=bool(current))
        steady = False
        if (
            point is None
            and not current
            and config.steady_open_visibility is not None
            and sample.wrist is not None
            and sample.wrist_visibility >= config.steady_open_visibility
        ):
            point, steady = sample.wrist, True
        depth = (
            depth_in(area, point, picture_edge_margin=config.picture_edge_margin)
            if point is not None
            else 0.0
        )
        active = point is not None and depth > 0

        if current:
            if active:
                current.append(_Active(sample.t, point, depth, sample.body_scale))  # type: ignore[arg-type]
                inactive_run = 0
            else:
                inactive_run += 1
                if inactive_run >= config.close_samples:
                    windows.append(current)
                    current = []
                    inactive_run = 0
            continue

        if active:
            if pending_missing and (
                sample.t - pending[-1].t > config.open_gap_s + _TIME_EPSILON_S
                or depth < config.min_peak_depth
            ):
                if diagnostics is not None:
                    diagnostics.opening_resets += 1
                pending = []
            if not pending:
                pending_steady = []
            pending_missing = False
            pending.append(_Active(sample.t, point, depth, sample.body_scale))  # type: ignore[arg-type]
            pending_steady.append(steady)
            start = _opens(pending, pending_steady, config)
            if start is not None:
                current = pending[start:]
                pending = []
                pending_steady = []
                inactive_run = 0
        elif (
            sample.wrist is None
            and config.open_gap_s > 0
            and pending
            and pending[-1].depth >= config.min_peak_depth
            and sample.t - pending[-1].t <= config.open_gap_s + _TIME_EPSILON_S
        ):
            pending_missing = True
        else:
            if pending and diagnostics is not None:
                diagnostics.opening_resets += 1
            pending = []
            pending_missing = False

    if current:
        windows.append(current)
        if diagnostics is not None:
            diagnostics.open_tracks += 1
    return windows


def _join(windows: list[list[_Active]], config: ReachConfig) -> list[list[_Active]]:
    """Merge windows separated by less than `join_gap_s`.

    A short gap is the tracker losing the wrist, not the arm leaving. Field round
    2 chopped single grabs into three and four events this way.
    """
    if not windows:
        return []
    joined = [windows[0]]
    for window in windows[1:]:
        if window[0].t - joined[-1][-1].t <= config.join_gap_s + _TIME_EPSILON_S:
            joined[-1] = joined[-1] + window
        else:
            joined.append(window)
    return joined


def _split(window: list[_Active], config: ReachConfig) -> list[list[_Active]]:
    """Cut one window into one segment per reach, at depth troughs.

    Continuous browsing keeps a wrist inside the area, so consecutive reaches
    arrive as a single window and score as one hit plus N-1 misses. This is where
    the spike put the next 10-15 recall points. With ``split_scale_ratio`` set, a
    palm back at shelf scale after a run in front of the shelf also cuts.
    """
    if len(window) < 3:
        return [window]

    peak = max(sample.depth for sample in window)
    if peak <= 0:
        return [window]

    segments: list[list[_Active]] = []
    current: list[_Active] = [window[0]]
    # Depth reached since the last cut, and the deepest point of the run before it.
    run_peak = window[0].depth
    previous_peak = 0.0
    # The shallowest point since this run last went deeper. Measured from the
    # peak, never from where the run came in: a hand enters shallow, and taking
    # that entry for a dip cut one steady reach in two on clip 19-30-56.
    dip = run_peak
    # The palm-scale withdrawal cut, decided from past samples only: the two
    # smallest scales the window has shown (the second is the shelf scale), how
    # many samples in a row have been in front of the shelf, and how deep the
    # hand went at shelf scale since the last cut.
    ratio = config.split_scale_ratio
    first_scale = window[0].scale
    seen: list[float] = [first_scale] if ratio > 0 and first_scale else []
    in_front_run = 0
    shelf_peak = window[0].depth

    for sample in window[1:]:
        rising = sample.depth > current[-1].depth
        in_front = False
        if ratio > 0 and sample.scale is not None and sample.scale > 0:
            seen = sorted([*seen, sample.scale])[:2]
            reference = seen[1] if len(seen) > 1 else seen[0]
            in_front = sample.scale > ratio * reference
        # A cut is only meaningful between two peaks: the hand must have gone
        # deep, come back toward the boundary, and be heading in again.
        if (
            rising
            and previous_peak > 0
            and dip <= config.split_trough_ratio * min(previous_peak, run_peak)
        ) or (
            not in_front
            and in_front_run >= config.split_scale_samples
            and shelf_peak >= config.split_scale_min_depth
        ):
            segments.append(current)
            current = []
            previous_peak = run_peak
            run_peak = 0.0
            shelf_peak = 0.0
        current.append(sample)
        if sample.depth > run_peak:
            run_peak = dip = sample.depth
        else:
            dip = min(dip, sample.depth)
        if not rising and run_peak > previous_peak:
            previous_peak = run_peak
        if in_front:
            in_front_run += 1
        else:
            in_front_run = 0
            shelf_peak = max(shelf_peak, sample.depth)

    if current:
        segments.append(current)
    return [segment for segment in segments if segment]


def _event(segment: list[_Active], person: int) -> ReachEvent:
    deepest = max(segment, key=lambda sample: sample.depth)
    return ReachEvent(
        person=person,
        start_t=segment[0].t,
        end_t=segment[-1].t,
        entry_t=segment[0].t,
        exit_t=segment[-1].t,
        entry_wrist=segment[0].point,
        exit_wrist=segment[-1].point,
        peak_t=deepest.t,
        peak_depth=deepest.depth,
    )


def segment_reaches(
    samples: list[PoseSample],
    area: NormalizedBox,
    config: ReachConfig | None = None,
    *,
    diagnostics: ReachDiagnostics | None = None,
) -> list[ReachEvent]:
    """Turn a stream of pose landmarks into one event per reach.

    Ordering is join-then-split on purpose. Joining first repairs tracking
    dropouts so a single grab is one window; splitting then cuts that window
    wherever the hand actually withdrew and went back in. Doing it the other way
    round would split on the dropouts themselves.

    Samples may arrive in any order and may interleave people.
    """
    config = config or ReachConfig()

    by_person: dict[int, list[PoseSample]] = {}
    for sample in samples:
        if not _finite(sample.t):
            raise ValueError("pose sample timestamps must be finite")
        by_person.setdefault(sample.person, []).append(sample)
        if diagnostics is not None and sample.wrist is not None:
            diagnostics.observed_palms += 1
            if sample.wrist_visibility >= config.open_visibility:
                diagnostics.confident_palms += 1
                if depth_in(area, sample.wrist, picture_edge_margin=config.picture_edge_margin) > 0:
                    diagnostics.inside_palms += 1
            elif depth_in(area, sample.wrist, picture_edge_margin=config.picture_edge_margin) > 0:
                diagnostics.inside_low_palms += 1

    events: list[ReachEvent] = []
    for person, person_samples in by_person.items():
        person_samples.sort(key=lambda sample: sample.t)
        for window in _join(_windows_for_person(person_samples, area, config, diagnostics), config):
            for segment in _split(window, config):
                event = _event(segment, person)
                # A reach too brief or too shallow to be a reach. Dropped after
                # segmentation, not before, so a shallow moment inside a real
                # reach cannot delete the reach around it.
                if event.duration_s + _TIME_EPSILON_S < config.min_duration_s:
                    if diagnostics is not None:
                        diagnostics.short_candidates += 1
                    continue
                if event.peak_depth < config.min_peak_depth:
                    if diagnostics is not None:
                        diagnostics.shallow_candidates += 1
                    continue
                events.append(event)
                if diagnostics is not None:
                    diagnostics.eligible_candidates += 1

    events.sort(key=lambda event: (event.start_t, event.person))
    return events

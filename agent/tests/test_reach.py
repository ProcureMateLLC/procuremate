"""Reach segmentation and direction rules (PM-458).

Every case here encodes a failure mode the PM-438 spike actually measured on the
MERL Shopping Dataset or on the test Tapo footage, so a regression breaks a test
that names the scene it came from.
"""

from __future__ import annotations

import dataclasses

import pytest

from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.reach import (
    PoseSample,
    ReachConfig,
    ReachDiagnostics,
    depth_in,
    reach_area,
    segment_reaches,
)
from procuremate_agent.inference.trigger import HANDS

# The cabinet interior from field round 2, normalized.
AREA = NormalizedBox(x=0.26, y=0.28, width=0.37, height=0.44)
CENTER = (AREA.x + AREA.width / 2, AREA.y + AREA.height / 2)
OUTSIDE = (0.9, 0.9)
STRIDE = 0.1  # 10 Hz, roughly the spike's 20fps/stride-2


def track(
    entries: list[tuple[int, tuple[float, float] | None, float]],
    *,
    person: int = 0,
    start: float = 0.0,
    elbow: tuple[float, float] | None = None,
    elbow_visibility: float = 0.0,
) -> list[PoseSample]:
    """Expand (repeat, wrist, visibility) triples into a sample stream."""
    samples: list[PoseSample] = []
    t = start
    for repeat, wrist, visibility in entries:
        for _ in range(repeat):
            samples.append(
                PoseSample(
                    t=t,
                    person=person,
                    wrist=wrist,
                    wrist_visibility=visibility,
                    elbow=elbow,
                    elbow_visibility=elbow_visibility,
                )
            )
            t += STRIDE
    return samples


def at(depth: float) -> tuple[float, float]:
    """A wrist `depth` of the way from the area's left edge to its centre."""
    return (AREA.x + depth * AREA.width / 2, CENTER[1])


def test_a_clean_grab_is_one_event():
    samples = track([(5, OUTSIDE, 0.9), (8, CENTER, 0.9), (8, OUTSIDE, 0.9)])
    events = segment_reaches(samples, AREA)
    assert len(events) == 1
    assert events[0].person == 0
    assert events[0].start_t < events[0].end_t


def test_an_empty_scene_produces_nothing():
    samples = track([(60, None, 0.0)])
    assert segment_reaches(samples, AREA) == []


def test_hallucinated_low_visibility_wrists_produce_nothing():
    # clip 10-minute screen recording: MediaPipe always emits a skeleton, and at
    # visibility 0.3 it planted wrists on shelf bottles in an empty room. 110
    # windows became zero once the open threshold rose to 0.65.
    samples = track([(60, CENTER, 0.35)])
    assert segment_reaches(samples, AREA) == []


def test_a_reach_outside_the_watched_area_is_ignored():
    samples = track([(20, OUTSIDE, 0.95)])
    assert segment_reaches(samples, AREA) == []


def test_diagnostics_name_the_stage_that_rejected_each_observation():
    samples = [
        *track([(4, None, 0.0)], person=0),
        *track([(4, CENTER, 0.5)], person=1),
        *track([(4, OUTSIDE, 0.95)], person=2),
        *track([(1, CENTER, 0.95), (5, OUTSIDE, 0.95)], person=3),
        *track([(3, CENTER, 0.95), (5, OUTSIDE, 0.95)], person=4),
        *track([(6, at(0.1), 0.95), (5, OUTSIDE, 0.95)], person=5),
        *track([(6, CENTER, 0.95), (5, OUTSIDE, 0.95)], person=6),
    ]
    diagnostics = ReachDiagnostics()
    events = segment_reaches(samples, AREA, HANDS.reach, diagnostics=diagnostics)

    assert events == segment_reaches(samples, AREA, HANDS.reach)
    assert len(events) == 1 and events[0].person == 6
    assert diagnostics.observed_palms == 44
    assert diagnostics.confident_palms == 40
    assert diagnostics.inside_palms == 16
    assert diagnostics.inside_low_palms == 4
    assert diagnostics.opening_resets == 1
    assert diagnostics.short_candidates == 1
    assert diagnostics.shallow_candidates == 1
    assert diagnostics.eligible_candidates == 1
    assert diagnostics.open_tracks == 0


def test_diagnostics_report_the_current_window_without_accumulating_replays():
    samples = track([(6, CENTER, 0.95)])
    first, second = ReachDiagnostics(), ReachDiagnostics()
    assert segment_reaches(samples, AREA, HANDS.reach, diagnostics=first) == segment_reaches(
        samples, AREA, HANDS.reach, diagnostics=second
    )
    assert first == second
    assert first.open_tracks == first.eligible_candidates == 1


def test_an_open_short_candidate_can_become_eligible_in_the_next_snapshot():
    samples = [PoseSample(t, 0, CENTER, 0.95) for t in (0.0, 0.2, 0.4)]
    opening, developing = ReachDiagnostics(), ReachDiagnostics()
    assert segment_reaches(samples[:2], AREA, HANDS.reach, diagnostics=opening) == []
    assert opening.open_tracks == opening.short_candidates == 1
    assert opening.eligible_candidates == 0
    assert len(segment_reaches(samples, AREA, HANDS.reach, diagnostics=developing)) == 1
    assert developing.open_tracks == developing.eligible_candidates == 1
    assert developing.short_candidates == 0


def test_a_fast_grab_under_half_a_second_is_kept():
    # 3/3 on the spike's fast-grab census. Sub-second reaches are real and common.
    samples = track([(5, OUTSIDE, 0.9), (4, CENTER, 0.9), (5, OUTSIDE, 0.9)])
    events = segment_reaches(samples, AREA)
    assert len(events) == 1


@pytest.mark.parametrize("start", [0.0, 0.2, 1.0, 11.2, 1_000_000.2])
def test_minimum_reach_duration_is_independent_of_clock_origin(start):
    samples = [PoseSample(start + step, 1, CENTER, 0.95) for step in (0.0, 0.2, 0.4)]
    assert len(segment_reaches(samples, AREA, HANDS.reach)) == 1


def test_a_reach_shorter_than_the_duration_floor_is_still_rejected():
    samples = [PoseSample(step, 1, CENTER, 0.95) for step in (0.0, 0.2, 0.399)]
    assert segment_reaches(samples, AREA, HANDS.reach) == []


@pytest.mark.parametrize("start", [0.0, 1.0, 10.0, 1_000_000.0])
@pytest.mark.parametrize("gap", [0.6, 0.601])
def test_join_gap_is_independent_of_clock_origin(start, gap):
    samples = [
        PoseSample(start + step, 1, CENTER if inside else OUTSIDE, 0.95)
        for step, inside in (
            (0.0, True),
            (0.2, True),
            (0.4, True),
            (0.6, False),
            (0.8, False),
            (0.4 + gap, True),
            (0.6 + gap, True),
            (0.8 + gap, True),
        )
    ]
    config = ReachConfig(close_samples=2, min_duration_s=0.1, join_gap_s=0.6)
    assert len(segment_reaches(samples, AREA, config)) == (1 if gap == 0.6 else 2)


class TestPalmOpeningDropout:
    """PM-597: the tracked palm disappears between two confident observations."""

    def test_one_missing_sample_does_not_erase_a_confident_palm(self):
        # 17-26-57: strict observations at 6.8 and 7.2, no palm at 7.0.
        samples = [
            PoseSample(6.8, 1, CENTER, 0.694),
            PoseSample(7.0, 1, None, 0.0),
            PoseSample(7.2, 1, CENTER, 0.805),
        ]
        events = segment_reaches(samples, AREA, HANDS.reach)
        assert len(events) == 1
        assert events[0].start_t == 6.8
        assert events[0].end_t == 7.2
        # Pose/historical defaults still require consecutive observations.
        assert segment_reaches(samples, AREA) == []

    @pytest.mark.parametrize("middle,visibility", [(OUTSIDE, 0.95), (CENTER, 0.64)])
    def test_visible_contradictory_evidence_resets_the_opener(self, middle, visibility):
        samples = [
            PoseSample(6.8, 1, CENTER, 0.9),
            PoseSample(7.0, 1, middle, visibility),
            PoseSample(7.2, 1, CENTER, 0.9),
        ]
        assert segment_reaches(samples, AREA, HANDS.reach) == []

    @pytest.mark.parametrize("missing_times", [(7.0,), (7.0, 7.2, 7.4)])
    def test_a_long_dropout_cannot_join_isolated_observations(self, missing_times):
        samples = (
            [PoseSample(6.8, 1, CENTER, 0.9)]
            + [PoseSample(t, 1, None, 0.0) for t in missing_times]
            + [PoseSample(7.6, 1, CENTER, 0.9)]
        )
        assert segment_reaches(samples, AREA, HANDS.reach) == []

    def test_consecutive_confident_observations_still_work_at_a_slower_cadence(self):
        # A slower camera is not a detector dropout: keep the existing opener.
        samples = [PoseSample(t, 1, CENTER, 0.9) for t in (6.8, 7.3, 7.8)]
        assert len(segment_reaches(samples, AREA, HANDS.reach)) == 1

    @pytest.mark.parametrize("depths", [(0.05, 0.7), (0.7, 0.05)])
    def test_a_dropout_cannot_turn_a_boundary_brush_into_a_reach(self, depths):
        # 13-30-27's wave has one confident deep observation, between two
        # shallow boundary brushes. Only clear shelf observations may bridge.
        samples = [
            PoseSample(2.8, 0, at(depths[0]), 0.95),
            PoseSample(3.0, 0, None, 0.0),
            PoseSample(3.2, 0, at(depths[1]), 0.95),
            PoseSample(3.4, 0, OUTSIDE, 0.95),
        ]
        assert segment_reaches(samples, AREA, HANDS.reach) == []

    @pytest.mark.parametrize("gap", [-0.1, float("nan"), float("inf")])
    def test_dropout_tolerance_must_be_finite_and_nonnegative(self, gap):
        with pytest.raises(ValueError, match="open_gap_s"):
            ReachConfig(open_gap_s=gap)

    def test_missing_samples_never_count_as_positive_observations(self):
        samples = [PoseSample(6.8, 1, CENTER, 0.9)] + [
            PoseSample(t, 1, None, 0.0) for t in (7.0, 7.2, 7.4)
        ]
        assert segment_reaches(samples, AREA, HANDS.reach) == []

    def test_two_different_hands_cannot_open_a_reach_together(self):
        samples = [
            PoseSample(6.8, 0, CENTER, 0.9),
            PoseSample(7.0, 0, None, 0.0),
            PoseSample(7.2, 1, CENTER, 0.9),
        ]
        assert segment_reaches(samples, AREA, HANDS.reach) == []


class TestBurstSegmentation:
    """The dominant miss mode, worth ~10-15 recall points (spike risk #1)."""

    def test_continuous_browsing_splits_into_one_event_per_reach(self):
        # MERL: continuous browsing keeps a wrist in the area, so three reaches
        # collapsed into one window and scored as 1 hit + 2 misses.
        deep = CENTER
        shallow = (AREA.x + 0.01, CENTER[1])  # withdrawn to the area's edge
        samples = track(
            [
                (4, OUTSIDE, 0.9),
                (5, deep, 0.9),
                (3, shallow, 0.9),
                (5, deep, 0.9),
                (3, shallow, 0.9),
                (5, deep, 0.9),
                (6, OUTSIDE, 0.9),
            ]
        )
        events = segment_reaches(samples, AREA)
        assert len(events) == 3

    def test_a_momentary_visibility_dropout_stays_one_event(self):
        # Clips 3 and 4 of field round 2: one grab chopped into three or four
        # events. The join rule is the other half of the same fix.
        samples = track(
            [
                (4, OUTSIDE, 0.9),
                (5, CENTER, 0.9),
                (2, None, 0.0),  # 0.2s dropout mid-reach
                (5, CENTER, 0.9),
                (6, OUTSIDE, 0.9),
            ]
        )
        events = segment_reaches(samples, AREA)
        assert len(events) == 1

    def test_two_reaches_separated_by_a_real_exit_stay_separate(self):
        # The join must not swallow a genuine second grab. The arm fully leaves.
        samples = track(
            [
                (4, OUTSIDE, 0.9),
                (5, CENTER, 0.9),
                (12, OUTSIDE, 0.9),  # 1.2s away, longer than join_gap_s
                (5, CENTER, 0.9),
                (6, OUTSIDE, 0.9),
            ]
        )
        events = segment_reaches(samples, AREA)
        assert len(events) == 2

    def test_a_shallow_wobble_does_not_split_one_reach(self):
        # Hand jitter while holding position inside the shelf is not two reaches.
        deep = CENTER
        barely = (CENTER[0] + 0.01, CENTER[1])
        samples = track(
            [
                (4, OUTSIDE, 0.9),
                (5, deep, 0.9),
                (2, barely, 0.9),
                (5, deep, 0.9),
                (6, OUTSIDE, 0.9),
            ]
        )
        events = segment_reaches(samples, AREA)
        assert len(events) == 1

    def test_a_wobble_after_a_shallow_entry_does_not_split_one_reach(self):
        # A hand comes in at the edge of the area, so a reach starts shallow. The
        # dip that separates two reaches is the one after the peak; where the hand
        # came in is not a dip, however shallow it was.
        samples = track(
            [
                (4, OUTSIDE, 0.9),
                (1, at(0.05), 0.9),
                (4, CENTER, 0.9),
                (1, at(0.9), 0.9),
                (4, CENTER, 0.9),
                (6, OUTSIDE, 0.9),
            ]
        )
        events = segment_reaches(samples, AREA)
        assert len(events) == 1

    def test_a_hand_still_on_its_way_in_is_one_reach(self):
        # The 2026-09-26 19-30-56: after one take the hand eased back to the
        # edge and went in for another, rising steadily to 0.78 deep. The second
        # take was cut in two mid-climb, each piece too short to count, and lost.
        samples = track(
            [
                (4, OUTSIDE, 0.9),
                (5, CENTER, 0.9),
                (2, at(0.02), 0.9),
                (1, at(0.1), 0.9),
                (1, at(0.56), 0.9),
                (1, at(0.74), 0.9),
                (1, at(0.77), 0.9),
                (1, at(0.78), 0.9),
                (1, at(0.64), 0.9),
                (6, OUTSIDE, 0.9),
            ]
        )
        events = segment_reaches(samples, AREA)
        assert len(events) == 2
        second = events[1]
        assert second.entry_t == pytest.approx(0.4 + 0.7)
        assert second.peak_depth == pytest.approx(0.78)


class TestOcclusionHysteresis:
    """Field round 2 clip 5: the only miss, and why strict-everywhere is wrong."""

    def test_visibility_dipping_below_the_open_threshold_sustains_a_reach(self):
        # Reaching with the far-side arm put the torso across the wrist for the
        # whole reach. Open strict, sustain forgiving.
        samples = track(
            [
                (4, OUTSIDE, 0.9),
                (3, CENTER, 0.9),  # opens
                (6, CENTER, 0.45),  # torso occludes; still above sustain
                (3, CENTER, 0.9),
                (6, OUTSIDE, 0.9),
            ]
        )
        events = segment_reaches(samples, AREA)
        assert len(events) == 1

    def test_a_reach_can_never_open_on_the_forgiving_threshold(self):
        # Otherwise the hallucinated-wrist case walks straight back in.
        samples = track([(30, CENTER, 0.45)])
        assert segment_reaches(samples, AREA) == []

    def test_a_confident_elbow_sustains_a_reach_when_the_wrist_is_lost(self):
        samples = track([(4, OUTSIDE, 0.9), (3, CENTER, 0.9)]) + track(
            [(6, None, 0.0), (3, CENTER, 0.9), (6, OUTSIDE, 0.9)],
            start=0.7,
            elbow=CENTER,
            elbow_visibility=0.9,
        )
        events = segment_reaches(samples, AREA)
        assert len(events) == 1

    def test_a_confident_elbow_alone_never_opens_a_reach(self):
        # Someone leaning on the shelf puts an elbow in the area without reaching.
        # The elbow is evidence a reach continues, never evidence one began.
        samples = track([(40, None, 0.0)], elbow=CENTER, elbow_visibility=0.95)
        assert segment_reaches(samples, AREA) == []


class TestMultiplePeople:
    """Two staff at a shelf together is normal (spike risk #3)."""

    def test_two_people_reaching_produce_two_events(self):
        a = track([(4, OUTSIDE, 0.9), (6, CENTER, 0.9), (6, OUTSIDE, 0.9)], person=1)
        b = track([(4, OUTSIDE, 0.9), (6, CENTER, 0.9), (6, OUTSIDE, 0.9)], person=2)
        events = segment_reaches(a + b, AREA)
        assert len(events) == 2
        assert {event.person for event in events} == {1, 2}

    def test_one_persons_dropout_is_not_joined_across_to_another(self):
        a = track([(4, OUTSIDE, 0.9), (5, CENTER, 0.9), (10, OUTSIDE, 0.9)], person=1)
        b = track([(9, OUTSIDE, 0.9), (5, CENTER, 0.9), (5, OUTSIDE, 0.9)], person=2)
        events = segment_reaches(a + b, AREA)
        assert len(events) == 2

    def test_events_come_back_in_time_order(self):
        a = track([(2, OUTSIDE, 0.9), (5, CENTER, 0.9), (20, OUTSIDE, 0.9)], person=1)
        b = track([(15, OUTSIDE, 0.9), (5, CENTER, 0.9), (5, OUTSIDE, 0.9)], person=2)
        events = segment_reaches(a + b, AREA)
        assert [event.start_t for event in events] == sorted(event.start_t for event in events)


class TestEventShape:
    def test_an_event_names_the_frames_the_crop_comparison_needs(self):
        # Direction is decided by comparing the hand entering against the hand
        # leaving, so the event has to say exactly which moments those are.
        samples = track([(4, OUTSIDE, 0.9), (8, CENTER, 0.9), (6, OUTSIDE, 0.9)])
        event = segment_reaches(samples, AREA)[0]
        assert event.start_t <= event.entry_t < event.exit_t <= event.end_t
        assert event.entry_wrist is not None
        assert event.exit_wrist is not None

    def test_unsorted_input_is_handled(self):
        samples = track([(4, OUTSIDE, 0.9), (6, CENTER, 0.9), (6, OUTSIDE, 0.9)])
        assert len(segment_reaches(list(reversed(samples)), AREA)) == 1

    def test_no_samples_is_not_an_error(self):
        assert segment_reaches([], AREA) == []


class TestConfigIsHonoured:
    def test_raising_the_open_threshold_suppresses_a_marginal_reach(self):
        samples = track([(4, OUTSIDE, 0.9), (6, CENTER, 0.7), (6, OUTSIDE, 0.9)])
        assert len(segment_reaches(samples, AREA)) == 1
        strict = ReachConfig(open_visibility=0.8)
        assert segment_reaches(samples, AREA, strict) == []

    def test_a_sustain_threshold_above_the_open_threshold_is_refused(self):
        # Hysteresis only means anything in one direction.
        with pytest.raises(ValueError):
            ReachConfig(open_visibility=0.5, sustain_visibility=0.6)


class TestSplitRatioCalibration:
    """The split ratio has a floor, and it is not far below the default."""

    def test_partial_withdrawal_during_one_reach_does_not_duplicate_it(self):
        # The hand stays a quarter of the way into the shelf, then extends
        # again. The old default split this into two potential stock changes.
        partial = (AREA.x + AREA.width / 8, CENTER[1])
        samples = track(
            [
                (4, OUTSIDE, 0.9),
                (5, CENTER, 0.9),
                (3, partial, 0.9),
                (5, CENTER, 0.9),
                (6, OUTSIDE, 0.9),
            ]
        )
        assert len(segment_reaches(samples, AREA, ReachConfig(split_trough_ratio=0.55))) == 2
        assert len(segment_reaches(samples, AREA)) == 1

    def test_the_browsing_case_survives_well_below_the_default(self):
        # Why 0.15 is safe to ship: the MERL browsing case this split exists to
        # fix keeps its three events all the way down to 0.10, so the default
        # sits a comfortable margin above the point where it regresses.
        deep = CENTER
        shallow = (AREA.x + 0.01, CENTER[1])
        samples = track(
            [
                (4, OUTSIDE, 0.9),
                (5, deep, 0.9),
                (3, shallow, 0.9),
                (5, deep, 0.9),
                (3, shallow, 0.9),
                (5, deep, 0.9),
                (6, OUTSIDE, 0.9),
            ]
        )
        for ratio in (0.55, 0.35, 0.15, 0.10):
            events = segment_reaches(samples, AREA, ReachConfig(split_trough_ratio=ratio))
            assert len(events) == 3, f"browsing regressed at split_trough_ratio={ratio}"

    def test_below_the_floor_the_browsing_case_collapses(self):
        # Pinned so the floor is visible rather than folklore: at 0.05 the three
        # reaches merge back into the single window PM-438 measured as 1 hit and
        # 2 misses. Do not lower the default past 0.10 without re-measuring.
        deep = CENTER
        shallow = (AREA.x + 0.01, CENTER[1])
        samples = track(
            [
                (4, OUTSIDE, 0.9),
                (5, deep, 0.9),
                (3, shallow, 0.9),
                (5, deep, 0.9),
                (3, shallow, 0.9),
                (5, deep, 0.9),
                (6, OUTSIDE, 0.9),
            ]
        )
        events = segment_reaches(samples, AREA, ReachConfig(split_trough_ratio=0.05))
        assert len(events) == 1


class TestPictureEdge:
    """A camera at the shelf: the watched area runs to the edge of the picture."""

    # The 2026-09-26 close mount: the shelves fill the left half of the frame,
    # the top shelf touches the top of the picture, and the person stands to the
    # right. The only way in is the right edge.
    CLOSE = NormalizedBox(x=0.0, y=0.03, width=0.5, height=0.87)
    EDGES = 0.1

    def test_an_edge_on_the_picture_border_is_not_a_way_in(self):
        # The hand at the top shelf is half the cabinet in from the only edge
        # it can cross, not 5% from the top of the picture.
        assert depth_in(self.CLOSE, (0.28, 0.05), picture_edge_margin=self.EDGES) == (
            pytest.approx(0.44)
        )

    def test_the_area_reaches_the_picture_edge_it_was_drawn_against(self):
        # Drawn from 3% below the top of the picture, the top shelf still runs to
        # the top of the picture: fingers at y=0.01 are on it, not outside it.
        assert depth_in(self.CLOSE, (0.25, 0.01), picture_edge_margin=self.EDGES) == (
            pytest.approx(0.5)
        )
        assert reach_area(self.CLOSE, picture_edge_margin=self.EDGES) == NormalizedBox(
            0.0, 0.0, 0.5, 1.0
        )

    def test_without_a_margin_depth_is_measured_exactly_as_before(self):
        # The pose route keeps the rules its thresholds were calibrated on.
        assert depth_in(self.CLOSE, (0.28, 0.05)) == pytest.approx(0.046, abs=1e-3)
        assert depth_in(self.CLOSE, (0.25, 0.01)) == 0.0
        assert reach_area(self.CLOSE) is self.CLOSE

    def test_an_area_inside_the_picture_is_measured_as_before(self):
        for point in ((AREA.x + AREA.width / 4, CENTER[1]), CENTER, OUTSIDE):
            assert depth_in(AREA, point, picture_edge_margin=self.EDGES) == depth_in(AREA, point)

    def test_an_area_against_every_edge_is_measured_against_all_of_them(self):
        # Nothing says where hands come from; every point would otherwise be
        # deepest, so splits, the peak-depth floor and arm choice would stop working.
        whole = NormalizedBox(0.05, 0.05, 0.9, 0.9)
        for point in ((0.06, 0.06), (0.5, 0.5), (0.98, 0.5)):
            assert depth_in(whole, point, picture_edge_margin=self.EDGES) == depth_in(whole, point)

    def test_an_edge_exactly_at_the_margin_counts_the_same_on_every_side(self):
        left = NormalizedBox(0.1, 0.3, 0.3, 0.4)
        right = NormalizedBox(0.6, 0.3, 0.3, 0.4)  # right edge at 0.8999999999999999
        assert depth_in(left, (0.12, 0.5), picture_edge_margin=self.EDGES) == pytest.approx(
            depth_in(right, (0.88, 0.5), picture_edge_margin=self.EDGES)
        )

    def test_a_put_back_on_the_top_shelf_is_one_reach(self):
        # The palm track of 19-53-52 (clip seconds, 5 fps): in at 9.4 s, on the
        # top shelf from 10.0 to 11.8 s, out at 13.0 s. Measured against the top
        # of the picture, the moment the bottle was placed (10.6 s) looked like
        # the hand leaving: in the live pipeline the one put-back was reported
        # three times, and no report contained the placement.
        path = [
            (0.35, 0.26), (0.32, 0.17), (0.29, 0.13), (0.30, 0.08), (0.31, 0.05),
            (0.28, 0.04), (0.26, 0.05), (0.25, 0.06), (0.25, 0.06), (0.25, 0.07),
            (0.25, 0.07), (0.27, 0.07), (0.31, 0.08), (0.43, 0.27), (0.41, 0.41),
            (0.42, 0.43), (0.43, 0.42), (0.48, 0.47), (0.69, 0.57),
        ]  # fmt: skip
        samples = [
            PoseSample(t=9.4 + 0.2 * i, person=0, wrist=point, wrist_visibility=0.9)
            for i, point in enumerate(path)
        ] + [
            PoseSample(t=13.2 + 0.2 * i, person=0, wrist=None, wrist_visibility=0.0)
            for i in range(5)
        ]
        placed = 10.6
        edge_blind = ReachConfig(min_peak_depth=0.2)
        assert not any(
            reach.entry_t <= placed <= reach.exit_t
            for reach in segment_reaches(samples, self.CLOSE, edge_blind)
        )
        edges = ReachConfig(min_peak_depth=0.2, picture_edge_margin=self.EDGES)
        [reach] = segment_reaches(samples, self.CLOSE, edges)
        assert (reach.entry_t, reach.exit_t) == pytest.approx((9.4, 12.8))


def test_the_new_sample_judgements_default_to_unknown_and_survive_replace():
    from dataclasses import replace

    sample = PoseSample(t=0.0, person=0, wrist=CENTER, wrist_visibility=0.9)
    assert (sample.toward_lens, sample.shoulder_span) == (None, None)
    judged = replace(sample, toward_lens=True, shoulder_span=0.1)
    assert replace(judged, wrist_visibility=0.5).toward_lens is True
    assert replace(judged, wrist_visibility=0.5).shoulder_span == 0.1


@pytest.mark.parametrize(
    ("point", "score", "inside", "inside_low"),
    [
        (CENTER, 0.5, 0, 1),
        (OUTSIDE, 0.5, 0, 0),
        (CENTER, 0.65, 1, 0),
        (CENTER, 0.95, 1, 0),
        (None, 0.5, 0, 0),
    ],
)
def test_low_confidence_inside_palm_is_diagnostic_only(point, score, inside, inside_low):
    samples = [PoseSample(t=0, person=0, wrist=point, wrist_visibility=score)]
    diagnostics = ReachDiagnostics()
    events = segment_reaches(samples, AREA, HANDS.reach, diagnostics=diagnostics)
    assert events == segment_reaches(samples, AREA, HANDS.reach)
    assert diagnostics.inside_palms == inside
    assert diagnostics.inside_low_palms == inside_low


# --- Far mounts: a steady, moving low-score palm may open a reach ------------------


def _approach(visibility: float, *, travel: float = 0.6) -> list[PoseSample]:
    """A palm moving in from the area's edge towards its centre at one score."""
    samples = []
    for index in range(12):
        x = AREA.x + AREA.width * (0.2 + travel * index / 11)
        samples.append(PoseSample(index * STRIDE, 0, (x, CENTER[1]), visibility))
    samples += [PoseSample(1.2 + i * STRIDE, 0, OUTSIDE, visibility) for i in range(6)]
    return samples


STEADY = ReachConfig(steady_open_visibility=0.5)


def test_a_low_score_palm_opens_nothing_by_default() -> None:
    assert segment_reaches(_approach(0.55), AREA, ReachConfig()) == []


def test_a_steady_moving_low_score_palm_opens_a_far_reach() -> None:
    [event] = segment_reaches(_approach(0.55), AREA, STEADY)
    assert event.entry_t < 0.5


def test_a_still_low_score_palm_never_opens_one() -> None:
    still = [PoseSample(i * STRIDE, 0, CENTER, 0.55) for i in range(12)]
    assert segment_reaches(still, AREA, STEADY) == []


def test_a_brief_low_score_palm_needs_the_steady_run() -> None:
    brief = _approach(0.55)[:3] + [PoseSample(0.3 + i * STRIDE, 0, OUTSIDE, 0.55) for i in range(6)]
    assert segment_reaches(brief, AREA, STEADY) == []


def test_a_palm_below_the_steady_bar_still_opens_nothing() -> None:
    assert segment_reaches(_approach(0.45), AREA, STEADY) == []


def _confident_after_low(stride: float, scores: list[float | None]) -> list[PoseSample]:
    """A palm moving into the area at ``scores`` (None: not seen), then gone."""
    samples = []
    for index, score in enumerate(scores):
        x = AREA.x + AREA.width * (0.25 + 0.05 * index)
        point = None if score is None else (x, CENTER[1])
        samples.append(PoseSample(index * stride, 0, point, score or 0.0))
    end = len(scores) * stride
    samples += [PoseSample(end + i * stride, 0, None, 0.0) for i in range(6)]
    return samples


@pytest.mark.parametrize("stride", [0.2, 0.4])  # 5 fps and the 2.5 fps halves
@pytest.mark.parametrize(
    "scores",
    [
        [0.55, 0.9, 0.9, None],
        [0.55, 0.9, 0.9, 0.9, 0.9, None],
        [0.9, 0.55, 0.9, 0.9, None],
        [0.55, 0.55, 0.9, 0.9, 0.9],
    ],
)
def test_the_steady_opener_never_delays_a_confident_reach(
    stride: float, scores: list[float | None]
) -> None:
    # A low-score palm before a confident run used to hold the run to the steady
    # rule (4 samples and travel). It only adds openings: the confident run opens
    # exactly as it does without it, where it does without it.
    samples = _confident_after_low(stride, scores)
    for base in (ReachConfig(), HANDS.reach):
        without = dataclasses.replace(base, steady_open_visibility=None)
        with_steady = dataclasses.replace(base, steady_open_visibility=0.5)
        assert segment_reaches(samples, AREA, with_steady) == segment_reaches(
            samples, AREA, without
        )
    assert segment_reaches(samples, AREA, STEADY) != []


def test_a_low_score_palm_jittering_in_place_never_opens() -> None:
    # Two points 0.02 apart: under twice the still spot's radius, however long.
    jitter = [
        PoseSample(i * STRIDE, 0, (CENTER[0] + (0.02 if i % 2 else 0.0), CENTER[1]), 0.55)
        for i in range(20)
    ]
    assert segment_reaches(jitter, AREA, STEADY) == []


def test_steady_opening_starts_with_the_validated_suffix_not_an_old_still_prefix() -> None:
    samples = [PoseSample(i * 0.2, 0, CENTER, 0.55) for i in range(20)]
    samples += [
        PoseSample(4.0 + i * 0.2, 0, (CENTER[0] + 0.02 * (i + 1), CENTER[1]), 0.55)
        for i in range(4)
    ]
    [event] = segment_reaches(samples, AREA, STEADY)
    # At 4.2 the last four points first prove motion. Earlier still samples
    # cannot turn a newly arriving hand into a reach lasting since t=0.
    assert event.entry_t == pytest.approx(3.6)


def test_a_still_palm_flickering_between_scores_never_opens() -> None:
    # Confident only every other sample, never two in a row, and never moving.
    flicker = [PoseSample(i * STRIDE, 0, CENTER, 0.9 if i % 2 else 0.55) for i in range(20)]
    assert segment_reaches(flicker, AREA, STEADY) == []


@pytest.mark.parametrize(
    "change",
    [
        {"steady_open_visibility": 0.7},
        {"steady_open_visibility": 0.0},
        {"steady_open_samples": 1},
        {"steady_open_travel": 1.5},
    ],
)
def test_the_steady_opener_refuses_settings_that_cannot_work(change: dict[str, float]) -> None:
    with pytest.raises(ValueError):
        ReachConfig(**change)  # type: ignore[arg-type]

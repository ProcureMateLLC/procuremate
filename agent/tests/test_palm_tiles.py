"""Far mounts: the palm detector looks again in native-resolution tiles."""

from __future__ import annotations

import dataclasses

import numpy as np
import pytest

from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.hands import HandDetection, HandSampler, Region
from procuremate_agent.inference.palm_tiles import (
    PalmTileConfig,
    TiledPalmDetector,
    merge_palms,
    tile_regions,
)
from procuremate_agent.inference.trigger import (
    HANDS,
    hand_search_region,
    shipped_palm_model_id,
    shipped_palms,
)

FRAME = np.zeros((1296, 2304, 3), np.uint8)
#: RJ room1's search region on 2026-10-23: about 1056 x 819 frame pixels.
FAR = hand_search_region(NormalizedBox(0.3607, 0.4303, 0.2291, 0.3159))


def _palm(score: float, x: float = 0.5, y: float = 0.5, size: float = 0.02) -> HandDetection:
    return HandDetection(
        score=score,
        box=(x - size / 2, y - size / 2, size, size),
        wrist=(x, y + size),
        palm=(x, y),
    )


class Fake:
    """Answers the overview with ``overview`` and each tile holding (x, y) with ``tiled``."""

    model_id = "palm-test"

    def __init__(self, overview: list[HandDetection], tiled: list[HandDetection]) -> None:
        self._overview = overview
        self._tiled = tiled
        self.regions: list[Region | None] = []

    def detect(self, frame: np.ndarray, region: Region | None = None) -> list[HandDetection]:
        self.regions.append(region)
        if len(self.regions) == 1:
            return list(self._overview)
        assert region is not None
        rx, ry, rw, rh = region
        return [
            palm
            for palm in self._tiled
            if rx <= palm.palm[0] < rx + rw and ry <= palm.palm[1] < ry + rh
        ]


def test_a_far_region_is_covered_by_overlapping_tiles_within_the_cap() -> None:
    tiles = tile_regions(FAR, 2304, 1296, PalmTileConfig())
    assert 1 < len(tiles) <= 12
    left, top, width, height = FAR
    # Every tile is inside the region, and together they cover all of it.
    for tx, ty, tw, th in tiles:
        # Tiles snap to whole frame pixels.
        assert tx * 2304 >= left * 2304 - 1 and ty * 1296 >= top * 1296 - 1
        assert (tx + tw) * 2304 <= (left + width) * 2304 + 1
        assert (ty + th) * 1296 <= (top + height) * 1296 + 1
    xs = sorted({round(t[0] * 2304) for t in tiles})
    widths = {round(t[2] * 2304) for t in tiles}
    assert xs[0] == round(left * 2304)
    assert max(xs) + max(widths) == pytest.approx(round((left + width) * 2304), abs=1)
    # Tiles are about 384 frame pixels: each is read at about half scale, not 0.18.
    assert widths == {384}


def test_a_region_already_read_finely_is_not_tiled() -> None:
    small = (0.4, 0.4, 400 / 2304, 300 / 1296)
    assert tile_regions(small, 2304, 1296, PalmTileConfig()) == []


def test_too_many_tiles_grow_into_fewer_coarser_ones() -> None:
    tiles = tile_regions(None, 3840, 2160, PalmTileConfig(max_tiles=6))
    assert len(tiles) <= 6
    assert min(round(t[2] * 3840) for t in tiles) > 384


def test_a_confident_overview_is_returned_untouched() -> None:
    sure = _palm(0.9)
    detector = Fake([sure], [_palm(0.95)])
    tiled = TiledPalmDetector(detector)
    assert tiled.detect(FRAME, FAR) == [sure]
    assert detector.regions == [FAR]
    assert tiled.tiles_read == 0


def test_an_unsure_overview_takes_the_tiles_best_reading_of_each_palm() -> None:
    faint = _palm(0.55, 0.45, 0.6)
    near_twin = _palm(0.8, 0.451, 0.601)  # the same palm, read again in a tile
    other = _palm(0.7, 0.62, 0.5)
    detector = Fake([faint], [near_twin, other])
    tiled = TiledPalmDetector(detector)
    found = tiled.detect(FRAME, FAR)
    assert [palm.score for palm in found] == [0.8]  # only the corroborated palm before calibration
    assert tiled.tiles_read == len(detector.regions) - 1 > 1


def test_nothing_anywhere_is_still_nothing() -> None:
    assert TiledPalmDetector(Fake([], [])).detect(FRAME, FAR) == []


#: A valid value other than the default, for every PalmTileConfig field.
CHANGED = {
    "tile_px": 320,
    "overlap": 0.3,
    "max_tiles": 8,
    "zoom_below": 0.7,
    "min_region_px": 500,
    "same_palm_iou": 0.4,
    "gate_on_activity": False,
    "motion_level": 15.0,
    "motion_share": 0.003,
    "hold_frames": 9,
    "map_width": 48,
    "min_hand_share": 0.5,
    "hand_reference": 40,
    "min_reference": 4,
    "max_hand_px": 16.0,
    "tiles_per_frame": 3,
    "still_radius": 0.02,
    "still_frames": 90,
    "forget_frames": 290,
}


def test_the_setting_is_part_of_the_model_id() -> None:
    base = TiledPalmDetector(Fake([], [])).model_id
    assert base.startswith("palm-test+tiles-384-pall-") and base.endswith("-v5")
    assert set(CHANGED) == {field.name for field in dataclasses.fields(PalmTileConfig)}
    for name, value in CHANGED.items():
        changed = TiledPalmDetector(Fake([], []), PalmTileConfig(**{name: value}))  # type: ignore[arg-type]
        assert changed.model_id != base, name


def test_merge_keeps_separate_palms_apart() -> None:
    left, right = _palm(0.6, 0.3, 0.5), _palm(0.6, 0.7, 0.5)
    assert len(merge_palms([left, right], 0.3)) == 2


@pytest.mark.parametrize(
    "change",
    [
        {"tile_px": 100},
        {"overlap": 0.95},
        {"max_tiles": 0},
        {"zoom_below": 0},
        {"min_region_px": 300},
        {"same_palm_iou": 1.0},
    ],
)
def test_the_setting_refuses_values_that_cannot_work(change: dict[str, float]) -> None:
    with pytest.raises(ValueError):
        PalmTileConfig(**change)  # type: ignore[arg-type]


class Counting:
    """Finds ``tiled`` palms in tiles only; counts every pass."""

    model_id = "palm-test"

    def __init__(self, tiled: list[HandDetection] | None = None) -> None:
        self.tiled = tiled or []
        self.passes = 0

    def detect(self, frame: np.ndarray, region: Region | None = None) -> list[HandDetection]:
        self.passes += 1
        return [] if region == FAR else list(self.tiled)


def _textured(seed: int) -> np.ndarray:
    """A still scene (seed 1) or the same scene with something new in the region."""
    frame = np.full(FRAME.shape, 90, np.uint8)
    if seed != 1:
        frame[700:820, 1000:1120] = 230  # a hand-sized change inside the search region
    return frame


def test_a_still_empty_region_is_never_tiled() -> None:
    detector = Counting()
    tiled = TiledPalmDetector(detector)
    still = _textured(1)
    for _ in range(30):
        assert tiled.detect(still, FAR) == []
    assert tiled.tiles_read == 0
    assert detector.passes == 30  # one overview pass a frame, as before tiles


def test_motion_tiles_for_the_hold_then_stops() -> None:
    detector = Counting()
    tiled = TiledPalmDetector(detector, PalmTileConfig(hold_frames=3))
    still, moved = _textured(1), _textured(2)
    tiled.detect(still, FAR)
    tiled.detect(moved, FAR)  # the region moved: tiles now and for 3 more frames
    per_frame = tiled.tiles_read
    assert per_frame > 0
    for _ in range(3):
        tiled.detect(moved, FAR)
    assert tiled.tiles_read == 4 * per_frame
    tiled.detect(moved, FAR)
    assert tiled.tiles_read == 4 * per_frame


def test_a_palm_only_the_tiles_see_keeps_them_looking() -> None:
    detector = Counting([_palm(0.7)])
    tiled = TiledPalmDetector(detector, PalmTileConfig(hold_frames=2, min_hand_share=0))
    still, moved = _textured(1), _textured(2)
    tiled.detect(still, FAR)
    tiled.detect(moved, FAR)
    for _ in range(10):  # the scene is still now, but the hand is still there
        assert tiled.detect(moved, FAR) != []
    assert tiled.tiles_read == 11 * len(tile_regions(FAR, 2304, 1296, PalmTileConfig()))


def test_an_overview_palm_at_any_score_counts_as_activity() -> None:
    class Faint(Counting):
        def detect(self, frame: np.ndarray, region: Region | None = None) -> list[HandDetection]:
            self.passes += 1
            return [_palm(0.52)] if region == FAR else []

    tiled = TiledPalmDetector(Faint())
    still = _textured(1)
    tiled.detect(still, FAR)
    tiled.detect(still, FAR)
    assert tiled.tiles_read > 0


def test_without_the_gate_an_unsure_overview_always_tiles() -> None:
    tiled = TiledPalmDetector(Counting(), PalmTileConfig(gate_on_activity=False))
    tiled.detect(_textured(1), FAR)
    assert tiled.tiles_read > 0
    assert "-act" not in tiled.model_id


class Sized(Counting):
    """Overview: one confident palm of ``hand`` size until ``after`` frames; tiles: ``tiled``."""

    def __init__(self, hand: float, tiled: list[HandDetection], after: int = 6) -> None:
        super().__init__(tiled)
        self.hand = hand
        self.after = after
        self.overviews = 0

    def detect(self, frame: np.ndarray, region: Region | None = None) -> list[HandDetection]:
        self.passes += 1
        if region != FAR:
            return list(self.tiled)
        self.overviews += 1
        if self.overviews <= self.after:
            return [_palm(0.9, 0.5, 0.5, self.hand)]
        return [_palm(0.52, 0.3, 0.3, 0.01)]  # unsure: tiles run


def test_a_tile_palm_much_smaller_than_the_cameras_hands_is_dropped() -> None:
    # Its hands are 0.1 of the frame; a tile finds a "palm" a fifth of that. (The
    # read-whole stop is lifted here to test the size rule on its own.)
    detector = Sized(hand=0.1, tiled=[_palm(0.7, 0.62, 0.5, 0.02)])
    tiled = TiledPalmDetector(detector, PalmTileConfig(max_hand_px=1000))
    scene = _textured(1)
    for _ in range(6):
        tiled.detect(scene, FAR)
    found = tiled.detect(scene, FAR)
    assert [palm.score for palm in found] == [0.52]  # the overview's own palm only
    assert tiled.tiles_read > 0


def test_a_tile_palm_about_the_cameras_hand_size_is_kept() -> None:
    # A far mount: its hands are small, and so is the palm a tile finds.
    detector = Sized(hand=0.02, tiled=[_palm(0.7, 0.62, 0.5, 0.018)])
    tiled = TiledPalmDetector(detector)
    scene = _textured(1)
    for _ in range(6):
        tiled.detect(scene, FAR)
    assert sorted(palm.score for palm in tiled.detect(scene, FAR)) == [0.52, 0.7]


def test_before_reference_a_novel_tile_palm_cannot_create_a_track() -> None:
    detector = Sized(hand=0.1, tiled=[_palm(0.7, 0.62, 0.5, 0.02)], after=2)
    tiled = TiledPalmDetector(detector, PalmTileConfig(min_reference=5))
    scene = _textured(1)
    tiled.detect(scene, FAR)
    tiled.detect(scene, FAR)  # two confident palms: fewer than min_reference
    assert [palm.score for palm in tiled.detect(scene, FAR)] == [0.52]


def test_faint_overview_and_confident_tile_can_bootstrap_far_hand_size() -> None:
    class Corroborated(Counting):
        def detect(self, frame: np.ndarray, region: Region | None = None) -> list[HandDetection]:
            if region == FAR:
                return [_palm(0.52, size=0.02)]
            return [_palm(0.8, size=0.02), _palm(0.9, x=0.6, size=0.02)]

    tiled = TiledPalmDetector(Corroborated(), PalmTileConfig(min_reference=5))
    for index in range(5):
        found = tiled.detect(FRAME, FAR)
        assert [palm.score for palm in found] == [0.8]
        # Overlapping tiles read the same hand; they are one size observation.
        assert len(tiled._hand_sizes) == index + 1
    assert sorted(palm.score for palm in tiled.detect(FRAME, FAR)) == [0.8, 0.9]


def test_corroborated_static_spot_is_retracted_from_startup_reference() -> None:
    class Corroborated(Counting):
        def detect(self, frame: np.ndarray, region: Region | None = None) -> list[HandDetection]:
            return [_palm(0.52 if region == FAR else 0.8, size=0.02)]

    tiled = TiledPalmDetector(Corroborated(), PalmTileConfig(still_frames=5, forget_frames=10))
    for _ in range(5):
        tiled.detect(FRAME, FAR)
    assert len(tiled._hand_sizes) == 5
    for _ in range(3):
        tiled.detect(FRAME, FAR)
    assert len(tiled._hand_sizes) == 0


def test_cold_tile_ghosts_cannot_block_a_confident_overview_quick_grab() -> None:
    class ArrivingHand(Counting):
        overviews = 0

        def detect(self, frame: np.ndarray, region: Region | None = None) -> list[HandDetection]:
            if region == FAR:
                self.overviews += 1
                return [_palm(0.95)] if self.overviews >= 3 else []
            return [_palm(0.99, 0.1, 0.1), _palm(0.99, 0.9, 0.9)]

    sampler = HandSampler(
        TiledPalmDetector(ArrivingHand(), PalmTileConfig(gate_on_activity=False)), region=FAR
    )
    for t in (0.0, 0.2):
        sampler.sample(FRAME, t)
    for t in (0.4, 0.6, 0.8):
        assert any(sample.wrist_visibility == 0.95 for sample in sampler.sample(FRAME, t))


def test_zero_size_share_explicitly_allows_uncalibrated_tile_palms() -> None:
    detector = Fake([], [_palm(0.9)])
    tiled = TiledPalmDetector(detector, PalmTileConfig(gate_on_activity=False, min_hand_share=0))
    assert tiled.detect(FRAME, FAR) == [_palm(0.9)]


def test_rejected_cold_tile_palms_do_not_renew_activity_or_hot_tiles() -> None:
    tiled = TiledPalmDetector(Counting([_palm(0.99)]), PalmTileConfig(hold_frames=2))
    tiled.detect(_textured(1), FAR)
    still = _textured(2)
    for _ in range(5):
        assert tiled.detect(still, FAR) == []
        assert not tiled._hot and not tiled._spots
    before = tiled.tiles_read
    assert before > 0
    for _ in range(10):
        tiled.detect(still, FAR)
    assert tiled.tiles_read == before


def test_the_shipped_trigger_tiles_its_palms() -> None:
    assert HANDS.palm_tiles is not None
    palms = shipped_palms(Counting())
    assert isinstance(palms, TiledPalmDetector)
    assert palms.model_id == shipped_palm_model_id("palm-test")
    bare = Counting()
    untiled = dataclasses.replace(HANDS, palm_tiles=None)
    assert shipped_palms(bare, untiled) is bare
    assert shipped_palm_model_id("palm-test", untiled) == "palm-test"


def test_a_camera_whose_hands_the_overview_reads_whole_stops_tiling() -> None:
    # Hands 0.1 of a 2304-px frame in a 1056-px region: about 42 model pixels.
    detector = Sized(hand=0.1, tiled=[_palm(0.7, 0.62, 0.5, 0.09)])
    tiled = TiledPalmDetector(detector)
    scene = _textured(1)
    for _ in range(6):
        tiled.detect(scene, FAR)
    assert [palm.score for palm in tiled.detect(scene, FAR)] == [0.52]
    assert tiled.tiles_read == 0


def test_a_far_camera_with_small_hands_keeps_tiling() -> None:
    # Hands 0.02 of the frame: about 8 model pixels, under max_hand_px.
    detector = Sized(hand=0.02, tiled=[_palm(0.7, 0.62, 0.5, 0.018)])
    tiled = TiledPalmDetector(detector)
    scene = _textured(1)
    for _ in range(6):
        tiled.detect(scene, FAR)
    tiled.detect(scene, FAR)
    assert tiled.tiles_read > 0


def test_a_close_camera_keeps_its_moving_hand_size_across_an_idle_period() -> None:
    class Visit(Counting):
        phase = "learn"
        step = 0

        def detect(self, frame: np.ndarray, region: Region | None = None) -> list[HandDetection]:
            if region != FAR:
                return [_palm(0.9, 0.6, 0.6, 0.02)]
            if self.phase == "learn":
                self.step += 1
                return [_palm(0.9, 0.3 + 0.03 * self.step, 0.6, 0.1)]
            return [_palm(0.55, 0.6, 0.6, 0.02)] if self.phase == "return" else []

    detector = Visit()
    config = PalmTileConfig(still_frames=5, forget_frames=12, tiles_per_frame=4)
    tiled = TiledPalmDetector(detector, config)
    still = _textured(1)
    for _ in range(6):
        tiled.detect(still, FAR)
    detector.phase = "idle"
    for _ in range(config.forget_frames + 1):
        tiled.detect(still, FAR)
    detector.phase = "return"
    before = tiled.tiles_read
    found = tiled.detect(_textured(2), FAR)
    # This camera still reads its shelf hands whole. Idle time is no evidence
    # that its old moving hands were stationary objects or changed size.
    assert [palm.score for palm in found] == [0.55]
    assert tiled.tiles_read == before


def test_a_confident_hand_revisiting_a_spot_is_not_a_stationary_object() -> None:
    class Returning(Counting):
        present = True

        def detect(self, frame: np.ndarray, region: Region | None = None) -> list[HandDetection]:
            if region != FAR:
                return [_palm(0.95, 0.6, 0.6, 0.02)] if self.present else []
            return [_palm(0.9, 0.45, 0.6, 0.02)] if self.present else []

    detector = Returning()
    tiled = TiledPalmDetector(
        detector, PalmTileConfig(still_frames=5, hold_frames=2, forget_frames=30, tiles_per_frame=4)
    )
    still = _textured(1)
    tiled.detect(still, FAR)
    detector.present = False
    for _ in range(15):  # longer than the complete 12-tile sweep, below forget_frames
        tiled.detect(still, FAR)
    detector.present = True
    before = tiled.tiles_read
    assert [palm.score for palm in tiled.detect(_textured(2), FAR)] == [0.9]
    assert tiled.tiles_read == before


class Grid:
    """Counts tile passes; finds a palm in the tiles listed in ``hot``."""

    model_id = "palm-test"

    def __init__(self, hot: set[int]) -> None:
        self.hot = hot
        self.read: list[int] = []
        self.tiles = tile_regions(FAR, 2304, 1296, PalmTileConfig(gate_on_activity=False))

    def detect(self, frame: np.ndarray, region: Region | None = None) -> list[HandDetection]:
        if region == FAR:
            return [_palm(0.52, 0.3, 0.3, 0.01)]  # unsure: tiles run every frame
        index = self.tiles.index(region)
        self.read.append(index)
        if index in self.hot:
            x, y, w, h = region
            return [_palm(0.8, x + w / 2, y + h / 2, 0.02)]
        return []


def test_a_tile_budget_reads_at_most_its_share_and_covers_the_region_in_turn() -> None:
    detector = Grid(hot=set())
    config = PalmTileConfig(gate_on_activity=False, tiles_per_frame=4)
    tiled = TiledPalmDetector(detector, config)
    count = len(detector.tiles)
    frames = -(-count // 4)  # every tile within ceil(count / 4) frames
    for _ in range(frames):
        before = len(detector.read)
        tiled.detect(FRAME, FAR)
        assert len(detector.read) - before == 4
    assert set(detector.read) == set(range(count))
    assert "-p4-" in tiled.model_id


def test_a_tile_that_found_a_palm_is_read_again_next_frame() -> None:
    detector = Grid(hot={5})
    tiled = TiledPalmDetector(
        detector, PalmTileConfig(gate_on_activity=False, tiles_per_frame=2, min_hand_share=0)
    )
    for _ in range(4):
        tiled.detect(FRAME, FAR)
    # Tile 5 is found on the third frame (tiles 4 and 5) and stays in every frame after.
    assert detector.read[:6] == [0, 1, 2, 3, 4, 5]
    assert detector.read[6] == 5


def test_without_a_budget_every_tile_is_read() -> None:
    detector = Grid(hot=set())
    tiled = TiledPalmDetector(detector, PalmTileConfig(gate_on_activity=False))
    tiled.detect(FRAME, FAR)
    assert detector.read == list(range(len(detector.tiles)))
    with pytest.raises(ValueError):
        PalmTileConfig(tiles_per_frame=0)


@pytest.mark.parametrize("budget", [1, 4])
def test_hot_tiles_cannot_starve_the_rest_of_the_shelf(budget: int) -> None:
    detector = Grid(hot=set(range(budget)))
    tiled = TiledPalmDetector(
        detector, PalmTileConfig(gate_on_activity=False, tiles_per_frame=budget, min_hand_share=0)
    )
    for _ in range(len(detector.tiles) + 1):
        before = len(detector.read)
        tiled.detect(FRAME, FAR)
        assert len(detector.read) - before == budget
    assert set(detector.read) == set(range(len(detector.tiles)))


@pytest.mark.parametrize("print_remains", [False, True])
def test_a_static_print_cannot_disable_later_far_hand_tiles(print_remains: bool) -> None:
    class PrintedThenFar(Counting):
        far_arrived = False

        def detect(self, frame: np.ndarray, region: Region | None = None) -> list[HandDetection]:
            if region != FAR:
                return [_palm(0.95, 0.55, 0.65, 0.02)] if self.far_arrived else []
            printed = [_palm(0.9, 0.45, 0.6, 0.1)]
            if not self.far_arrived:
                return printed
            return (printed if print_remains else []) + [_palm(0.55, 0.55, 0.65, 0.02)]

    detector = PrintedThenFar()
    tiled = TiledPalmDetector(detector, PalmTileConfig(tiles_per_frame=4))
    still = _textured(1)
    for _ in range(110):
        tiled.detect(still, FAR)
    detector.far_arrived = True
    before = tiled.tiles_read
    found = tiled.detect(_textured(2), FAR)
    assert tiled.tiles_read - before == 4
    assert any(palm.score == 0.95 for palm in found)


def test_a_still_palm_stops_keeping_tiles_running_after_the_bound() -> None:
    # A glove on the shelf at 0.55: a still frame, a palm that never leaves its spot.
    class Glove(Counting):
        def detect(self, frame: np.ndarray, region: Region | None = None) -> list[HandDetection]:
            self.passes += 1
            return [_palm(0.55, 0.45, 0.6)] if region == FAR else []

    config = PalmTileConfig(still_frames=5, hold_frames=2)
    tiled = TiledPalmDetector(Glove(), config)
    still = _textured(1)
    reads = []
    for _ in range(20):
        tiled.detect(still, FAR)
        reads.append(tiled.tiles_read)
    per_frame = reads[0]
    assert per_frame > 0
    # Tiles for the still bound (5 frames) and the hold after it (2), then never again.
    assert reads[-1] == reads[7] == 8 * per_frame
    assert reads[8:] == [reads[7]] * 12


def test_a_moving_palm_keeps_tiles_running() -> None:
    class Moving(Counting):
        def __init__(self) -> None:
            super().__init__()
            self.x = 0.3

        def detect(self, frame: np.ndarray, region: Region | None = None) -> list[HandDetection]:
            self.passes += 1
            if region != FAR:
                return []
            self.x += 0.02  # beyond the still radius every frame
            return [_palm(0.55, self.x, 0.6)]

    tiled = TiledPalmDetector(Moving(), PalmTileConfig(still_frames=5, hold_frames=2))
    still = _textured(1)
    for _ in range(15):
        tiled.detect(still, FAR)
    per_frame = len(tile_regions(FAR, 2304, 1296, PalmTileConfig()))
    assert tiled.tiles_read == 15 * per_frame


def test_a_still_palm_with_bounded_detector_dropouts_still_stops_tiling() -> None:
    class Flickering(Counting):
        overviews = 0

        def detect(self, frame: np.ndarray, region: Region | None = None) -> list[HandDetection]:
            if region != FAR:
                return []
            self.overviews += 1
            return [_palm(0.55, 0.45, 0.6)] if self.overviews % 2 else []

    tiled = TiledPalmDetector(
        Flickering(), PalmTileConfig(still_frames=5, hold_frames=2, tiles_per_frame=4)
    )
    still = _textured(1)
    for _ in range(15):
        tiled.detect(still, FAR)
    before = tiled.tiles_read
    assert before > 0
    for _ in range(15):
        tiled.detect(still, FAR)
    assert tiled.tiles_read == before


def test_a_tile_only_still_palm_stops_even_at_the_longest_sweep_gap() -> None:
    config = PalmTileConfig(
        still_frames=24, hold_frames=12, forget_frames=80, tiles_per_frame=1, min_hand_share=0
    )
    tiles = tile_regions(FAR, 2304, 1296, config)

    class OneTile(Counting):
        def detect(self, frame: np.ndarray, region: Region | None = None) -> list[HandDetection]:
            return [_palm(0.55, 0.45, 0.6)] if region == tiles[0] else []

    tiled = TiledPalmDetector(OneTile(), config)
    tiled.detect(_textured(1), FAR)
    moved = _textured(2)
    for _ in range(60):
        tiled.detect(moved, FAR)
    before = tiled.tiles_read
    assert before > len(tiles) * 2  # the same spot was found on several sweeps
    for _ in range(20):
        tiled.detect(moved, FAR)
    assert tiled.tiles_read == before


def test_a_confirmed_static_palm_stays_static_after_a_short_occlusion() -> None:
    class Occluded(Counting):
        present = True

        def detect(self, frame: np.ndarray, region: Region | None = None) -> list[HandDetection]:
            return [_palm(0.55, 0.45, 0.6)] if region == FAR and self.present else []

    detector = Occluded()
    tiled = TiledPalmDetector(
        detector, PalmTileConfig(still_frames=5, hold_frames=2, forget_frames=40, tiles_per_frame=4)
    )
    still = _textured(1)
    for _ in range(15):
        tiled.detect(still, FAR)
    before = tiled.tiles_read
    detector.present = False
    for _ in range(15):  # longer than the unconfirmed gap; shorter than static forgetting
        tiled.detect(still, FAR)
    detector.present = True
    for _ in range(10):
        tiled.detect(still, FAR)
    assert tiled.tiles_read == before


def test_a_still_confident_palm_never_sets_the_cameras_hand_size() -> None:
    # A hand printed on a box, read confidently in the same spot every frame.
    class Printed(Counting):
        def detect(self, frame: np.ndarray, region: Region | None = None) -> list[HandDetection]:
            self.passes += 1
            return [_palm(0.9, 0.45, 0.6, 0.1)] if region == FAR else []

    tiled = TiledPalmDetector(Printed(), PalmTileConfig(still_frames=5))
    for _ in range(30):
        tiled.detect(_textured(1), FAR)
    # Learning that the spot is still retracts its earlier size observations too.
    assert len(tiled._hand_sizes) == 0

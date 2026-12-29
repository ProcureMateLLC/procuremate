"""Look closer for palms a far camera sees small: overlapping native-resolution tiles.

The palm detector reads one 192 x 192 picture of the search region (the watched area
grown by half its size per side). On a far mount that region spans a thousand frame
pixels or more, so a hand across the room shrinks to a few model pixels and scores
under the bar that opens a reach. Measured on RJ room1 on 2026-10-23 (a wide-angle
camera about 2.5 m from a table, search region about 1056 x 819 of 2304 x 1296):
palms were found inside the watched area during most trials, at 0.50 to 0.65, and
no reach opened in the first thirteen trials.

When the whole-region pass finds no moving palm sure enough to open a reach, this also
reads the region in overlapping tiles about ``tile_px`` frame pixels across, so each
is scaled by at least 192 / ``tile_px``, and keeps every palm's best reading. A
close mount whose hands the overview already finds confidently is read exactly as
before.

Tiles cost additional detector passes, bounded by ``tiles_per_frame`` when set,
so they run only while the region shows activity: a new or moving palm was found,
or the region moved, now or within the last ``hold_frames`` frames. A confirmed
stationary palm does not keep this search running. An empty, still shelf costs the
one overview pass it always did (most frames of a working day).

A palm only the tiles find must also be about the size of the hands this camera
sees at its shelf: the median of its recent confident overview palms or confident
tile palms corroborated by an overview palm. Hands that
reach into the shelf are at the shelf, so a palm well under that size is farther
from the lens than the shelf, or not a hand. On the test footage (2026-10-23) the
palms tiles alone found on a close shelf were 0.32 to 0.37 of the camera's own
hand size at the median and two thirds were under 0.4; on far mounts they were
0.7 at the median and 3 to 5% were under 0.4. Until ``min_reference`` observations
establish size, tiles may improve only palms also seen in the overview. A faint
overview can bootstrap through cross-scale agreement; a camera whose overview
never sees a palm cannot bootstrap new tile-only tracks. Valid calibration
survives idle time; observations later confirmed stationary are removed from it.

And a camera whose shelf hands the overview already reads whole needs no tiles at
all: once that median is ``max_hand_px`` or more of the model's 192 input pixels in
the whole-region pass, tiles stop (close shelves measured 18 to 21, far mounts about
11). Pure apart from the detector it wraps; tested with a fake detector.
"""

from __future__ import annotations

import hashlib
import json
import math
import statistics
from collections import deque
from collections.abc import Sequence
from dataclasses import asdict, dataclass

import numpy as np

from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.hands import (
    PALM_INPUT_PX,
    HandDetection,
    HandDetector,
    Region,
)
from procuremate_agent.inference.shelf_change import area_map


@dataclass(frozen=True)
class PalmTileConfig:
    """When and how finely to tile. The defaults are the measured far-mount setting."""

    # Tile edge in frame pixels: 384 scales a tile by 0.5 into the 192 model input.
    tile_px: int = 384
    # Share of a tile's edge shared with its neighbour, so a palm on a seam is whole
    # in at least one tile.
    overlap: float = 0.25
    # Upper bound on tiles a frame: past it the tiles grow instead (a coarser look).
    max_tiles: int = 12
    # Tiles run only when the overview's best palm scores below this: the reach's
    # opening bar (ReachConfig.open_visibility).
    zoom_below: float = 0.65
    # A region this small is already read at 192 / min_region_px or finer.
    min_region_px: int = 480
    # Two readings of one palm, from the overview and a tile or from two tiles,
    # overlap at least this much (intersection over union).
    same_palm_iou: float = 0.3
    # Activity gate: tiles run only while the search region shows activity (see the
    # module docstring). A cell of the region's small grey map moved when it changed
    # by motion_level (0-255); the region moved when motion_share of its cells did.
    # A far hand is a few cells of the map, so the share is small. False tiles every
    # frame the overview is unsure of, idle or not.
    gate_on_activity: bool = True
    motion_level: float = 14.0
    motion_share: float = 0.002
    hold_frames: int = 10
    map_width: int = 64
    # At most this many tiles a frame (None: all). Tiles that found a palm last frame
    # go first, the rest in turn, so the whole region is still read every few frames
    # and a slow computer is not asked for twelve more passes a frame.
    tiles_per_frame: int | None = None
    # A palm that has not left a spot of still_radius (of the frame) for still_frames
    # frames is a still spot: a glove on the shelf, a hand printed on a box. It never
    # counts as activity, so it cannot keep tiles running, and its size never joins
    # the camera's hand size. These match hands.StaticPalmConfig (0.015, 20 s at the
    # 5 Hz capture deadline). A spot not seen for forget_frames is forgotten.
    still_radius: float = 0.015
    still_frames: int = 100
    forget_frames: int = 300
    # Shelf-hand size: a palm only the tiles find must be at least min_hand_share of
    # the median of the camera's last hand_reference validated palms (by their
    # longer edge in frame pixels). Until min_reference, only overview-corroborated
    # tiles are admitted. Zero explicitly disables both admission and size guards.
    min_hand_share: float = 0.45
    hand_reference: int = 50
    min_reference: int = 5
    # Tiles stop while that median is at least this many of the model's input pixels
    # in the whole-region pass: the overview reads this camera's hands whole.
    max_hand_px: float = 15.0

    def __post_init__(self) -> None:
        if self.tile_px < 192:
            raise ValueError("a tile must be at least the model's 192 pixels")
        if not 0 <= self.overlap < 0.9:
            raise ValueError("overlap must be within 0..0.9")
        if self.max_tiles < 1:
            raise ValueError("max_tiles must be at least 1")
        if not 0 < self.zoom_below <= 1:
            raise ValueError("zoom_below must be within 0..1")
        if self.min_region_px < self.tile_px:
            raise ValueError("min_region_px must be at least tile_px")
        if not 0 < self.same_palm_iou < 1:
            raise ValueError("same_palm_iou must be within 0..1")
        if not self.motion_level > 0 or not 0 < self.motion_share < 1:
            raise ValueError("motion_level must be positive and motion_share within 0..1")
        if self.hold_frames < 0 or self.map_width < 8:
            raise ValueError("hold_frames must be >= 0 and map_width >= 8")
        if self.tiles_per_frame is not None and self.tiles_per_frame < 1:
            raise ValueError("tiles_per_frame must be at least 1")
        if not 0 < self.still_radius < 1 or self.still_frames < 1:
            raise ValueError("still_radius must be within 0..1 and still_frames >= 1")
        if self.forget_frames < self.still_frames:
            raise ValueError("forget_frames must be at least still_frames")
        if not 0 <= self.min_hand_share < 1:
            raise ValueError("min_hand_share must be within 0..1")
        if not 1 <= self.min_reference <= self.hand_reference:
            raise ValueError("min_reference must be within 1..hand_reference")
        if not self.max_hand_px > 0:
            raise ValueError("max_hand_px must be positive")

    @property
    def tag(self) -> str:
        """Binds the setting into the trigger's model id and so the clip policy.

        A short readable part, then a digest of every field, so no setting can change
        without changing the id. The behaviour's own revision is the ``-v5`` suffix:
        bump it whenever TiledPalmDetector decides differently with the same fields.
        """
        digest = hashlib.sha256(
            json.dumps(asdict(self), sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest()[:12]
        budget = "all" if self.tiles_per_frame is None else str(self.tiles_per_frame)
        return f"tiles-{self.tile_px}-p{budget}-{digest}-v5"


def _axis(start: int, length: int, tile: int, overlap: float) -> list[tuple[int, int]]:
    """Tile spans along one axis of ``length`` pixels from ``start``: even, overlapping."""
    if length <= tile:
        return [(start, length)]
    count = math.ceil((length - tile) / (tile * (1 - overlap))) + 1
    step = (length - tile) / (count - 1)
    return [(start + round(index * step), tile) for index in range(count)]


def tile_regions(
    region: Region | None, frame_width: int, frame_height: int, config: PalmTileConfig
) -> list[Region]:
    """The tiles covering ``region`` (whole frame when None), or none when it is small."""
    rx, ry, rw, rh = region if region is not None else (0.0, 0.0, 1.0, 1.0)
    left, top = round(rx * frame_width), round(ry * frame_height)
    width = min(frame_width, round((rx + rw) * frame_width)) - left
    height = min(frame_height, round((ry + rh) * frame_height)) - top
    if max(width, height) <= config.min_region_px or min(width, height) < 2:
        return []
    tile = config.tile_px
    while True:
        xs = _axis(left, width, tile, config.overlap)
        ys = _axis(top, height, tile, config.overlap)
        if len(xs) * len(ys) <= config.max_tiles:
            break
        tile = math.ceil(tile * 1.25)
    return [
        (x / frame_width, y / frame_height, w / frame_width, h / frame_height)
        for y, h in ys
        for x, w in xs
    ]


def _iou(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> float:
    ax, ay, aw, ah = a
    bx, by, bw, bh = b
    across = max(0.0, min(ax + aw, bx + bw) - max(ax, bx))
    down = max(0.0, min(ay + ah, by + bh) - max(ay, by))
    shared = across * down
    union = aw * ah + bw * bh - shared
    return shared / union if union > 0 else 0.0


@dataclass
class _Spot:
    """One run of observations in a spot; absence alone never proves it stationary."""

    point: tuple[float, float]
    moved_at: int
    seen_at: int
    stationary: bool = False


def _centre(palm: HandDetection) -> tuple[float, float]:
    x, y, w, h = palm.box
    return (x + w / 2, y + h / 2)


def _edge_px(palm: HandDetection, frame_width: int, frame_height: int) -> float:
    """A palm's longer box edge in frame pixels."""
    return max(palm.box[2] * frame_width, palm.box[3] * frame_height)


def tiled_model_id(base: str, config: PalmTileConfig) -> str:
    """The id of ``base`` read through tiles set as ``config``."""
    return f"{base}+{config.tag}"


def merge_palms(found: Sequence[HandDetection], same_palm_iou: float) -> list[HandDetection]:
    """One reading per palm: the best-scoring of any readings that overlap enough."""
    kept: list[HandDetection] = []
    for detection in sorted(found, key=lambda palm: palm.score, reverse=True):
        if all(_iou(detection.box, other.box) < same_palm_iou for other in kept):
            kept.append(detection)
    return kept


class TiledPalmDetector:
    """A :class:`HandDetector` that zooms into tiles when the overview is unsure.

    The model id names the setting, so a clip policy built on it (``pose_model_id``)
    changes when the tiling does.
    """

    def __init__(self, detector: HandDetector, config: PalmTileConfig | None = None) -> None:
        self._detector = detector
        self._config = config or PalmTileConfig()
        self.tiles_read = 0
        # The tile budget's turn: the next tile index to read, and the tiles that
        # found a palm last frame, for a region of ``_tile_count`` tiles.
        self._next_tile = 0
        self._hot: set[int] = set()
        self._tile_count = 0
        # Keep each size with its spot so a later still-palm verdict also removes
        # the observations made before that spot was known to be static.
        self._hand_sizes: deque[tuple[float, _Spot]] = deque(maxlen=self._config.hand_reference)
        self._previous_map: np.ndarray | None = None
        # Frames since the region last showed activity; starts idle.
        self._quiet_frames = self._config.hold_frames + 1
        # Where palms have been seen (see PalmTileConfig.still_radius), by frame.
        self._frame = 0
        self._spots: list[_Spot] = []

    @property
    def model_id(self) -> str:
        return tiled_model_id(self._detector.model_id, self._config)

    def detect(self, frame: np.ndarray, region: Region | None = None) -> list[HandDetection]:
        overview = self._detector.detect(frame, region)
        height, width = frame.shape[:2]
        self._frame += 1
        spots = self._observe(overview)
        moving = [self._recently_moved(spot) for spot in spots]
        confident = [
            palm
            for palm, moves in zip(overview, moving, strict=True)
            if moves and palm.score >= self._config.zoom_below
        ]
        self._hand_sizes = deque(
            ((size, spot) for size, spot in self._hand_sizes if self._recently_moved(spot)),
            maxlen=self._config.hand_reference,
        )
        self._hand_sizes.extend(
            (_edge_px(palm, width, height), spot)
            for palm, spot, moves in zip(overview, spots, moving, strict=True)
            if moves and palm.score >= self._config.zoom_below
        )
        active = self._active(frame, region, any(moving))
        if confident or not active or self._hands_read_whole(region, width, height):
            return overview
        tiles = tile_regions(region, frame.shape[1], frame.shape[0], self._config)
        if not tiles:
            return overview
        smallest = self._smallest_hand_px()
        found = list(overview)
        hot: set[int] = set()
        corroborated: dict[int, HandDetection] = {}
        for index in self._tiles_to_read(len(tiles)):
            kept = []
            for palm in self._detector.detect(frame, tiles[index]):
                matches = [
                    i
                    for i, seen in enumerate(overview)
                    if _iou(palm.box, seen.box) >= self._config.same_palm_iou
                ]
                # Before calibration, a zoomed score alone cannot establish a
                # new hand: small shelf textures otherwise occupy real tracks.
                # Cross-scale agreement can improve even a faint overview palm.
                if (
                    self._config.min_hand_share <= 0
                    or (smallest is not None and _edge_px(palm, width, height) >= smallest)
                    or matches
                ):
                    kept.append(palm)
                if palm.score >= self._config.zoom_below:
                    for i in matches:
                        if moving[i] and (
                            i not in corroborated or palm.score > corroborated[i].score
                        ):
                            corroborated[i] = palm
            if kept:
                hot.add(index)
            found.extend(kept)
            self.tiles_read += 1
        self._hot = hot
        # A far overview need never reach the strict confidence bar: agreement
        # with a confident tile establishes size too. Overlapping tiles supply
        # at most one reference per overview palm per frame, attached to its
        # spot so a later static verdict retracts the calibration.
        self._hand_sizes.extend(
            (_edge_px(palm, width, height), spots[i]) for i, palm in corroborated.items()
        )
        tile_spots = self._observe(found[len(overview) :])
        if any(self._recently_moved(spot) for spot in tile_spots):
            # A hand only the tiles can see keeps them looking while it moves.
            self._quiet_frames = 0
        return merge_palms(found, self._config.same_palm_iou)

    def _recently_moved(self, spot: _Spot) -> bool:
        return not spot.stationary

    def _observe(self, palms: Sequence[HandDetection]) -> list[_Spot]:
        """The spot each palm occupies, including when it was first and last seen."""
        config = self._config
        # Allow detector dropouts within the activity hold, or a complete tile
        # sweep (one exploration slot per frame). A longer absence ends an
        # unconfirmed run: a hand revisiting that point starts fresh. Confirmed
        # static objects retain the existing longer forget window.
        gap = max(1, config.hold_frames, self._tile_count)
        self._spots = [
            spot
            for spot in self._spots
            if self._frame - spot.seen_at <= (config.forget_frames if spot.stationary else gap)
        ]
        observed: list[_Spot] = []
        for palm in palms:
            centre = _centre(palm)
            spot = next(
                (s for s in self._spots if math.dist(s.point, centre) <= config.still_radius),
                None,
            )
            if spot is None:
                spot = _Spot(centre, moved_at=self._frame, seen_at=self._frame)
                self._spots.append(spot)
            spot.seen_at = self._frame
            if self._frame - spot.moved_at > config.still_frames:
                spot.stationary = True
            observed.append(spot)
        return observed

    def _tiles_to_read(self, count: int) -> list[int]:
        """This frame's tiles: all of them, or the budget's share, hot tiles first."""
        budget = self._config.tiles_per_frame
        if count != self._tile_count:
            self._tile_count, self._next_tile, self._hot = count, 0, set()
        if budget is None or budget >= count:
            return list(range(count))
        # Reserve a rotating pass even when hot palms fill the entire budget.
        # Otherwise a few stationary detections can hide the rest of the shelf.
        chosen = sorted(self._hot)[: budget - 1]
        while len(chosen) < budget:
            if self._next_tile not in chosen:
                chosen.append(self._next_tile)
            self._next_tile = (self._next_tile + 1) % count
        return chosen

    def _hands_read_whole(self, region: Region | None, width: int, height: int) -> bool:
        """Whether the overview already sees this camera's shelf hands large enough."""
        config = self._config
        if len(self._hand_sizes) < config.min_reference:
            return False
        _, _, rw, rh = region if region is not None else (0.0, 0.0, 1.0, 1.0)
        region_px = max(rw * width, rh * height)
        if region_px <= 0:
            return False
        model_px = (
            statistics.median(size for size, _ in self._hand_sizes) * PALM_INPUT_PX / region_px
        )
        return model_px >= config.max_hand_px

    def _smallest_hand_px(self) -> float | None:
        """The smallest palm a tile may add, or None while the camera's hand size is unknown."""
        config = self._config
        if config.min_hand_share <= 0 or len(self._hand_sizes) < config.min_reference:
            return None
        return config.min_hand_share * statistics.median(size for size, _ in self._hand_sizes)

    def _active(self, frame: np.ndarray, region: Region | None, palm_seen: bool) -> bool:
        """Whether the region shows activity now or did within ``hold_frames`` frames."""
        config = self._config
        if not config.gate_on_activity:
            return True
        x, y, w, h = region if region is not None else (0.0, 0.0, 1.0, 1.0)
        current = area_map(frame, NormalizedBox(x=x, y=y, width=w, height=h), config.map_width)
        previous, self._previous_map = self._previous_map, current
        moved = (
            current is not None
            and previous is not None
            and previous.shape == current.shape
            and float(np.mean(np.abs(current - previous) >= config.motion_level))
            >= config.motion_share
        )
        self._quiet_frames = 0 if moved or palm_seen else self._quiet_frames + 1
        return self._quiet_frames <= config.hold_frames

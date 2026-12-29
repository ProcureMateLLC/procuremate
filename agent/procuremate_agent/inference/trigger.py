"""The bundled palm trigger and its watched-area search region."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.hands import HandDetector, Region
from procuremate_agent.inference.palm_tiles import (
    PalmTileConfig,
    TiledPalmDetector,
    tiled_model_id,
)
from procuremate_agent.inference.reach import ReachConfig


@dataclass(frozen=True)
class Trigger:
    name: Literal["pose", "hands"]
    reach: ReachConfig
    # A far camera's palms are a few model pixels in the whole-region pass; with a
    # setting here every camera also looks in native-resolution tiles when unsure.
    palm_tiles: PalmTileConfig | None = None


# A palm in plain view scores 0.85-0.98 on the labelled clips, so a reach still
# opens at 0.65. The detector reports no palm under 0.5, so a hand that fades
# is simply absent and the reach closes on the usual count of missing samples.
# A camera at the shelf has the shelves against the picture's edges, so depth is
# measured from the edges a hand can come in by. And what a hand does near a
# shelf without reaching in -- passing its edge, holding a product up to the lens
# in front of it -- is shallow or brief; a reach for stock is neither (see
# docs/camera/2026-09-28-event-detection-and-crops.md).
# Allow one missing 5 Hz observation between strict opening palms (PM-597).
# This repairs detector dropout without accepting a low-confidence palm.
# A palm more than twice its shelf size for 4 samples, then back at shelf size,
# is a hand that came out toward the lens and went back in without leaving the
# area in the picture: two reaches (section 10 of the document above).
# From across a room a reaching palm scores 0.50 to 0.65 all the way in (RJ room1,
# 2026-10-23), so a palm at 0.5 or more opens a reach too when one arm's samples
# keep coming for 4 samples and span more than 3% in normalized frame coordinates:
# a still low-score palm never does. The strict opener remains independent, so a
# faint first glimpse cannot prevent a later confident pair from opening a reach.
HANDS = Trigger(
    "hands",
    ReachConfig(
        min_peak_depth=0.2,
        min_duration_s=0.4,
        picture_edge_margin=0.1,
        open_gap_s=0.4,
        split_scale_ratio=2.0,
        split_scale_samples=4,
        steady_open_visibility=0.5,
    ),
    # At most 4 tiles a frame: prioritize active tiles but reserve a rotating pass
    # so they cannot hide another part of the shelf. Measured recall and timing
    # belong to the versioned fresh-video receipts in fixtures/camera/receipts/.
    palm_tiles=PalmTileConfig(tiles_per_frame=4),
)


def shipped_palms(detector: HandDetector, trigger: Trigger = HANDS) -> HandDetector:
    """The palm detector a camera runs: ``detector``, tiled when ``trigger`` says so.

    The runtime and every replay of it build their palms here, so a replay reads
    what a camera reads. One per camera or recording: tiling follows the region's
    recent activity.
    """
    if trigger.palm_tiles is None:
        return detector
    return TiledPalmDetector(detector, trigger.palm_tiles)


def shipped_palm_model_id(base: str, trigger: Trigger = HANDS) -> str:
    """What ``shipped_palms`` names a detector whose own id is ``base``."""
    return base if trigger.palm_tiles is None else tiled_model_id(base, trigger.palm_tiles)


def hand_search_region(area: NormalizedBox, margin: float = 0.5) -> Region:
    """The watched area grown by `margin` of its size per side, kept in the picture.

    Hands are found where they can reach the shelf from, at a higher effective
    resolution than the whole picture gives a palm detector.
    """
    left = max(0.0, area.x - area.width * margin)
    top = max(0.0, area.y - area.height * margin)
    right = min(1.0, area.x + area.width * (1 + margin))
    bottom = min(1.0, area.y + area.height * (1 + margin))
    return left, top, right - left, bottom - top

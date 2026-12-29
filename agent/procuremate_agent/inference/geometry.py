"""Frame-relative geometry shared by the monitor loop and the reach pipeline."""

from __future__ import annotations

import math
from dataclasses import dataclass


@dataclass(frozen=True)
class NormalizedBox:
    """A frame-relative region where every coordinate is in the inclusive 0..1 space."""

    x: float
    y: float
    width: float
    height: float

    def __post_init__(self) -> None:
        values = (self.x, self.y, self.width, self.height)
        # bool is a subclass of int; True as a coordinate is always a mistake.
        if not all(
            isinstance(value, (int, float)) and not isinstance(value, bool) for value in values
        ):
            raise ValueError("monitoring box coordinates must be numbers")
        if not all(math.isfinite(float(value)) for value in values):
            raise ValueError("monitoring box coordinates must be finite")
        if self.width <= 0 or self.height <= 0:
            raise ValueError("monitoring box must have positive dimensions")
        # Enforced, not merely documented: consumers treat the box as a bound on
        # what may be observed, so it can never extend past the frame it names.
        if self.x < 0 or self.y < 0:
            raise ValueError("monitoring box origin must be within the 0..1 space")
        if self.x + self.width > 1 or self.y + self.height > 1:
            raise ValueError("monitoring box must not extend past the frame")

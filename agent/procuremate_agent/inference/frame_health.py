"""Is this decoded frame actually a picture?

PM-459. Some cameras — the Tapo model our first customer already owns among
them — hand the decoder video it mishandles, and what comes back is a buffer of
identical pixels. `capture.read()` reports success, the shape is correct, and
the frame contains nothing.

That is uniquely dangerous here rather than merely wrong, because **the rebuilt
camera is deliberately silent when nothing happens.** No events and no
telemetry is the correct output for a quiet shelf, so a camera producing blank
frames looks exactly like a camera watching a shelf nobody has touched. A site
could run for a week, see nothing, and conclude the product does not work — and
neither they nor we would have any way to tell that apart from a quiet room.

The rule below is deliberately about whether *any* picture information
survived, not whether the picture is interesting. A frame with a single lit
pixel passes. Erring that way matters: declaring a working camera broken is a
worse failure than missing a subtle decode fault, and a genuinely unlit room at
night is near-black while still carrying real sensor noise.

Leaf module on purpose — numpy only, no OpenCV and no agent imports — so the
monitor and any later diagnostic can share one definition instead of each
growing its own idea of "blank".
"""

from __future__ import annotations

from typing import Any

import numpy as np

# Below this per-channel standard deviation a frame carries no picture.
#
# A decoder that fails this way emits pixels that are byte-identical, so the
# real measurement is 0.0 exactly. Ordinary sensor noise on even a very dark
# real image sits well above 1.0, which leaves the gap wide and makes a false
# "camera is broken" verdict implausible.
FLAT_FRAME_STD_THRESHOLD = 1.0


def is_usable_frame(frame: Any) -> bool:
    """True when `frame` varies at all, in at least one channel.

    Judged per channel, never across the array as a whole: a desynced decoder
    can emit flat green, whose channels differ from each other by a lot while
    the picture itself is empty. Measuring the array as one block would score
    that as high-variance and let it through.
    """

    if frame is None:
        return False
    array = np.asarray(frame)
    if array.size == 0:
        return False

    # (h, w) grayscale and (h, w, c) colour are both possible depending on the
    # backend; reshaping to (pixels, channels) makes one code path serve both.
    flattened = array.reshape(-1, array.shape[2]) if array.ndim == 3 else array.reshape(-1, 1)
    # float64 is deliberate: uint8 arithmetic wraps, which would understate the
    # spread of exactly the bright frames we must not misjudge.
    return bool(flattened.astype(np.float64).std(axis=0).max() >= FLAT_FRAME_STD_THRESHOLD)

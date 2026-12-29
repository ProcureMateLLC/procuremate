"""Decode bounded clip evidence for the local review viewer."""

from __future__ import annotations

import cv2
import numpy as np

from procuremate_agent.inference.rolling_buffer import BufferedFrame


def decode_frame(frame: BufferedFrame) -> np.ndarray | None:
    """Decode one retained JPEG for local review, or refuse damaged bytes."""
    encoded = np.frombuffer(frame.jpeg, dtype=np.uint8)
    if encoded.size == 0:
        return None
    try:
        decoded = cv2.imdecode(encoded, cv2.IMREAD_COLOR)
    except cv2.error:
        return None
    if decoded is None or decoded.ndim != 3 or decoded.shape[2] != 3:
        return None
    return decoded

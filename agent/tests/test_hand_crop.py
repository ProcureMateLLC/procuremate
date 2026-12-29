from __future__ import annotations

import cv2
import numpy as np
import pytest

from procuremate_agent.inference.hand_crop import decode_frame
from procuremate_agent.inference.rolling_buffer import BufferedFrame


def test_local_evidence_decodes_the_retained_clip_view() -> None:
    frame = np.full((16, 24, 3), 127, dtype=np.uint8)
    ok, encoded = cv2.imencode(".jpg", frame)
    assert ok
    decoded = decode_frame(BufferedFrame(2.5, encoded.tobytes()))
    assert decoded is not None
    assert decoded.shape == frame.shape
    np.testing.assert_array_equal(decoded, frame)


@pytest.mark.parametrize("jpeg", [b"", b"damaged jpeg", b"\xff\xd8\xff"])
def test_invalid_evidence_bytes_do_not_break_review(jpeg: bytes) -> None:
    assert decode_frame(BufferedFrame(0, jpeg)) is None

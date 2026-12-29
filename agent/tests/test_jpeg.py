"""The one JPEG encoder every frame passes through before local use.

What is pinned here is the split the module exists for: `encode_jpeg` raises so
a caller must decide what to do about an unusable frame, while
`encode_preview_jpeg` swallows it so one bad frame in a setup wizard is a
momentarily frozen image rather than a crash — plus the stepped degradation
that keeps any budgeted encode under its caller's byte cap.
"""

from __future__ import annotations

import cv2
import numpy as np
import pytest

from procuremate_agent.cameras.jpeg import PREVIEW_MAX_BYTES, encode_jpeg, encode_preview_jpeg


def _noisy_frame(height: int, width: int) -> np.ndarray:
    # Uncorrelated per-pixel noise is near a JPEG worst case, so a frame this
    # size genuinely overshoots the budget on the first attempt.
    rng = np.random.default_rng(42)
    return rng.integers(0, 256, size=(height, width, 3), dtype=np.uint8)


def test_a_preview_of_a_huge_frame_degrades_under_the_api_body_limit() -> None:
    encoded = encode_preview_jpeg(_noisy_frame(2400, 3600))

    assert encoded is not None
    assert len(encoded) <= PREVIEW_MAX_BYTES
    decoded = cv2.imdecode(np.frombuffer(encoded, dtype=np.uint8), cv2.IMREAD_COLOR)
    # Degraded, but still a decodable image a human can recognize a shelf in.
    assert decoded is not None
    assert min(decoded.shape[:2]) > 320


def test_max_bytes_degrades_an_oversized_frame_and_leaves_a_small_one_alone() -> None:
    budget = 200_000
    frame = _noisy_frame(1080, 1920)
    unbounded = encode_jpeg(frame)
    assert len(unbounded) > budget  # sanity: this input genuinely needs degrading

    bounded = encode_jpeg(frame, max_bytes=budget)

    assert len(bounded) <= budget
    assert bounded.startswith(b"\xff\xd8")  # still a valid, decodable JPEG
    assert len(bounded) < len(unbounded)

    small = _noisy_frame(64, 128)
    assert encode_jpeg(small, max_bytes=900_000) == encode_jpeg(small)


def test_max_width_downscales_before_the_first_encode() -> None:
    encoded = encode_jpeg(_noisy_frame(852, 1280), max_width=640)

    decoded = cv2.imdecode(np.frombuffer(encoded, dtype=np.uint8), cv2.IMREAD_COLOR)
    assert decoded is not None
    assert decoded.shape[1] == 640


def test_an_unencodable_frame_raises_for_evidence_but_is_dropped_for_a_preview() -> None:
    unusable = np.zeros((0, 0, 3), dtype=np.uint8)

    # Evidence: the caller has to know the window could not be encoded.
    with pytest.raises(cv2.error):
        encode_jpeg(unusable)

    # Preview: the grabber keeps the previous image and tries again in ~200ms.
    assert encode_preview_jpeg(unusable) is None

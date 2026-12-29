from __future__ import annotations

import numpy as np

from procuremate_agent.inference.frame_health import (
    FLAT_FRAME_STD_THRESHOLD,
    is_usable_frame,
)


def _bgr(height: int = 48, width: int = 64) -> np.ndarray:
    return np.zeros((height, width, 3), dtype=np.uint8)


class TestIsUsableFrame:
    """The Tapo failure (PM-459): the decoder hands back a buffer that is
    structurally a frame and carries no picture. `ok` is True, the shape is
    right, and every pixel is identical. Nothing downstream could tell that
    apart from a shelf nobody touched."""

    def test_an_all_black_frame_is_not_usable(self) -> None:
        assert is_usable_frame(_bgr()) is False

    def test_a_uniform_green_frame_is_not_usable(self) -> None:
        # A desynced decoder can emit flat green rather than flat black. Judging
        # the array as a whole would score this as high-variance (the channels
        # differ from each other) and wave it through, so the check has to be
        # per channel.
        frame = _bgr()
        frame[:, :, 1] = 255

        assert is_usable_frame(frame) is False

    def test_a_uniform_white_frame_is_not_usable(self) -> None:
        assert is_usable_frame(np.full((48, 64, 3), 255, dtype=np.uint8)) is False

    def test_a_real_looking_frame_is_usable(self) -> None:
        rng = np.random.default_rng(0)
        frame = rng.integers(0, 256, size=(48, 64, 3), dtype=np.uint8)

        assert is_usable_frame(frame) is True

    def test_a_dark_but_real_frame_is_usable(self) -> None:
        # An unlit supply room at night is genuinely near-black. It must not be
        # mistaken for a dead decoder: sensor noise alone clears the threshold,
        # and calling this broken would make the fix worse than the bug.
        rng = np.random.default_rng(1)
        frame = rng.integers(0, 12, size=(48, 64, 3), dtype=np.uint8)

        assert is_usable_frame(frame) is True

    def test_a_single_bright_pixel_makes_a_black_frame_usable(self) -> None:
        # Deliberate: the question is whether ANY picture information survived,
        # not whether the picture is interesting. Erring toward usable keeps a
        # working camera from being declared broken.
        frame = _bgr()
        frame[0, 0] = 255

        assert is_usable_frame(frame) is True

    def test_grayscale_frames_are_supported(self) -> None:
        assert is_usable_frame(np.zeros((48, 64), dtype=np.uint8)) is False

        rng = np.random.default_rng(2)
        assert is_usable_frame(rng.integers(0, 256, size=(48, 64), dtype=np.uint8)) is True

    def test_none_and_empty_frames_are_not_usable(self) -> None:
        assert is_usable_frame(None) is False
        assert is_usable_frame(np.zeros((0, 0, 3), dtype=np.uint8)) is False

    def test_the_threshold_sits_below_ordinary_sensor_noise(self) -> None:
        # Guards the constant itself. If someone raises it far enough to catch
        # "boring" frames, a real dark room starts reading as a fault.
        assert 0.0 < FLAT_FRAME_STD_THRESHOLD <= 1.0

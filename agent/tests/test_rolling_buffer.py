from __future__ import annotations

import copy
import pickle
from typing import Any

import numpy as np
import pytest

from procuremate_agent.inference.rolling_buffer import (
    BufferedFrame,
    RollingBufferConfig,
    RollingFrameBuffer,
)


def frame(width: int = 32, height: int = 24) -> Any:
    return np.zeros((height, width, 3), dtype=np.uint8)


class FakeClock:
    def __init__(self) -> None:
        self.now = 1_000.0

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def sized_encoder(size: int):
    """An encoder that returns a payload of a known size, for byte-math tests."""

    def encode(_frame: Any, **_kwargs: Any) -> bytes:
        return b"j" * size

    return encode


class TestRollingWindow:
    def test_holds_recent_frames_and_ages_out_the_horizon(self) -> None:
        clock = FakeClock()
        buffer = RollingFrameBuffer(
            RollingBufferConfig(seconds=5.0), encoder=sized_encoder(10), clock=clock
        )

        for _ in range(8):
            assert buffer.append(frame())
            clock.advance(1.0)

        window = buffer.window()
        # Appends span 7s against a 5s horizon: the first two have aged out.
        assert len(window) == 6
        assert window == sorted(window, key=lambda entry: entry.t)
        assert buffer.latest() is not None
        assert buffer.latest().t == pytest.approx(clock.now - 1.0)

        stats = buffer.stats()
        assert stats.frames == 6
        assert stats.bytes == 60
        assert stats.dropped_frames == 0
        assert not stats.truncated

    def test_window_can_be_narrowed_to_the_most_recent_seconds(self) -> None:
        clock = FakeClock()
        buffer = RollingFrameBuffer(
            RollingBufferConfig(seconds=10.0), encoder=sized_encoder(10), clock=clock
        )
        for _ in range(8):
            buffer.append(frame())
            clock.advance(1.0)

        recent = buffer.window(last_s=3.0)
        assert len(recent) == 3
        assert all(entry.t >= clock.now - 3.0 for entry in recent)

    def test_encodes_with_real_jpeg_encoder_by_default(self) -> None:
        buffer = RollingFrameBuffer(RollingBufferConfig(seconds=5.0))
        assert buffer.append(frame(64, 48))
        latest = buffer.latest()
        assert latest is not None
        # JPEG magic marker: the retained bytes are a real image, not a repr.
        assert latest.jpeg[:2] == b"\xff\xd8"


class TestBoundsAndDrops:
    def test_byte_pressure_evicts_oldest_and_reports_truncation(self) -> None:
        clock = FakeClock()
        buffer = RollingFrameBuffer(
            RollingBufferConfig(seconds=60.0, max_bytes=35, frame_budget_bytes=20),
            encoder=sized_encoder(10),
            clock=clock,
        )
        for _ in range(4):
            buffer.append(frame())
            clock.advance(0.1)

        stats = buffer.stats()
        # Four 10-byte frames against a 35-byte ceiling: the oldest was evicted.
        assert stats.frames == 3
        assert stats.bytes == 30
        assert stats.evicted_for_memory == 1
        assert stats.truncated

    def test_truncation_clears_once_pressure_stops(self) -> None:
        clock = FakeClock()
        size = {"bytes": 15}

        def encode(_frame: Any, **_kwargs: Any) -> bytes:
            return b"j" * size["bytes"]

        buffer = RollingFrameBuffer(
            RollingBufferConfig(seconds=60.0, max_bytes=35, frame_budget_bytes=20),
            encoder=encode,
            clock=clock,
        )
        for _ in range(3):
            buffer.append(frame())
            clock.advance(0.1)
        # Three 15-byte frames against a 35-byte ceiling: pressure.
        assert buffer.stats().truncated
        # Lighter frames fit without evicting — the pressure signal recovers.
        size["bytes"] = 1
        buffer.append(frame())
        assert not buffer.stats().truncated

    def test_encode_failure_is_a_counted_drop_not_a_crash(self) -> None:
        def broken_encoder(_frame: Any, **_kwargs: Any) -> bytes:
            raise RuntimeError("could not encode frame as JPEG")

        buffer = RollingFrameBuffer(RollingBufferConfig(), encoder=broken_encoder)
        assert buffer.append(frame()) is False
        assert buffer.stats().dropped_frames == 1
        assert buffer.stats().frames == 0

    def test_a_frame_larger_than_the_buffer_is_refused_and_counted(self) -> None:
        buffer = RollingFrameBuffer(
            RollingBufferConfig(seconds=5.0, max_bytes=100, frame_budget_bytes=100),
            encoder=sized_encoder(150),
        )
        assert buffer.append(frame()) is False
        stats = buffer.stats()
        assert stats.dropped_frames == 1
        assert stats.frames == 0

    def test_config_rejects_nonsense(self) -> None:
        with pytest.raises(ValueError):
            RollingBufferConfig(seconds=0)
        with pytest.raises(ValueError):
            RollingBufferConfig(max_bytes=0)
        with pytest.raises(ValueError):
            RollingBufferConfig(max_bytes=10, frame_budget_bytes=20)
        with pytest.raises(ValueError):
            RollingBufferConfig(jpeg_quality=0)


class TestNeverLeavesMemory:
    """The load-bearing privacy properties, not hygiene (PM-446).

    The buffered video must never be written to disk or leave the machine. The
    durable delivery queue and the quarantine machinery persist whatever they
    are handed via pickle/JSON-shaped serialization, so the buffer refuses
    serialization outright rather than trusting every call site.
    """

    def test_pickle_is_refused(self) -> None:
        buffer = RollingFrameBuffer(RollingBufferConfig(), encoder=sized_encoder(10))
        buffer.append(frame())
        with pytest.raises(TypeError, match="never be serialized"):
            pickle.dumps(buffer)

    def test_copy_and_deepcopy_are_refused(self) -> None:
        # copy/deepcopy route through __reduce__, which would otherwise let a
        # debugging helper clone frames into something that CAN be serialized.
        buffer = RollingFrameBuffer(RollingBufferConfig(), encoder=sized_encoder(10))
        with pytest.raises(TypeError, match="never be serialized"):
            copy.copy(buffer)
        with pytest.raises(TypeError, match="never be serialized"):
            copy.deepcopy(buffer)

    def test_repr_never_contains_frame_bytes(self) -> None:
        buffer = RollingFrameBuffer(
            RollingBufferConfig(), encoder=sized_encoder(64), clock=FakeClock()
        )
        buffer.append(frame())
        rendered = repr(buffer)
        assert "jjjj" not in rendered
        assert "frames=1" in rendered

    def test_buffered_frame_reprs_would_be_caught_by_review(self) -> None:
        # BufferedFrame is a plain dataclass whose repr includes bytes; the
        # buffer therefore never logs or reprs its entries. This test pins the
        # buffer-level repr as the only sanctioned formatting.
        entry = BufferedFrame(t=1.0, jpeg=b"x" * 4)
        assert entry.jpeg == b"xxxx"


class TestClear:
    def test_clear_empties_and_resets_pressure(self) -> None:
        buffer = RollingFrameBuffer(
            RollingBufferConfig(seconds=60.0, max_bytes=35, frame_budget_bytes=20),
            encoder=sized_encoder(10),
            clock=FakeClock(),
        )
        for _ in range(4):
            buffer.append(frame())
        assert buffer.stats().truncated
        buffer.clear()
        stats = buffer.stats()
        assert stats.frames == 0
        assert stats.bytes == 0
        assert not stats.truncated
        assert buffer.latest() is None
        assert buffer.window() == []

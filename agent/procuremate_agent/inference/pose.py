"""Shared contracts for local landmark sampling and the bundled palm ONNX session."""

from __future__ import annotations

from typing import Any, Protocol, runtime_checkable

import numpy as np

from procuremate_agent.inference.reach import PoseSample


class PoseUnavailableError(RuntimeError):
    """A local landmark model cannot produce trustworthy observations."""


class SessionInput(Protocol):
    name: str
    shape: list[Any]
    type: str


class Session(Protocol):
    def get_inputs(self) -> list[SessionInput]: ...

    def run(self, output_names: list[str] | None, input_feed: dict[str, Any]) -> list[Any]: ...


class PoseSampler(Protocol):
    """Per-camera stateful source of reach.py samples."""

    def sample(self, frame: np.ndarray, t: float) -> list[PoseSample]: ...


@runtime_checkable
class StaticArmSource(Protocol):
    """A sampler that can retire hand-like objects without reporting a reach."""

    def take_static_arms(self) -> set[int]: ...

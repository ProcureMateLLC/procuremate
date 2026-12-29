"""The Python half of the shared setup-journey contract.

Reads the SAME fixture table as apps/web/lib/cameras/__tests__/setup-journey.test.ts.
If these two disagree, one of them is wrong and CI says so.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from procuremate_agent.ui.journey import derive_setup_step

_FIXTURES = (
    Path(__file__).resolve().parents[2]
    / "fixtures"
    / "contracts"
    / "camera-setup-journey.fixtures.json"
)


def _cases() -> list[dict[str, Any]]:
    data = json.loads(_FIXTURES.read_text(encoding="utf-8"))
    return list(data["cases"])


def test_fixture_table_is_present_and_populated() -> None:
    """Guards the silent-empty-table failure: a moved or renamed fixture file
    would otherwise make every parametrised case vanish and the suite pass."""
    assert _FIXTURES.is_file(), f"contract fixture missing at {_FIXTURES}"
    assert len(_cases()) >= 7


@pytest.mark.parametrize("case", _cases(), ids=lambda c: c["name"])
def test_matches_the_shared_contract(case: dict[str, Any]) -> None:
    payload = case["input"]
    journey = derive_setup_step(
        helper_installed=payload["helperInstalled"],
        helper_online=payload["helperOnline"],
        helper_paired=payload["helperPaired"],
        cameras_discovered=payload["camerasDiscovered"],
        cameras_assigned=payload["camerasAssigned"],
    )
    expected = case["expected"]

    assert journey.active_step == expected["activeStep"]
    assert journey.complete == expected["complete"]
    assert [{"id": s.id, "state": s.state} for s in journey.steps] == expected["steps"]

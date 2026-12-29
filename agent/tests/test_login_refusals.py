from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from procuremate_agent.cameras import login_refusals


def test_deadlines_survive_a_new_monotonic_origin_and_are_bounded(tmp_path: Path) -> None:
    path = tmp_path / "retry.json"
    login_refusals.save_login_refusals(
        path,
        {"cam-1": 700.0, "expired": 90.0},
        now=100,
        wall_time=1000,
    )
    assert json.loads(path.read_text()) == {"cam-1": 1600.0}
    assert login_refusals.load_login_refusals(
        path,
        now=3,
        wall_time=1070,
        max_wait_s=600,
    ) == {"cam-1": 533.0}
    # A backward adjustment cannot turn ten minutes into hours.
    assert login_refusals.load_login_refusals(
        path,
        now=3,
        wall_time=1,
        max_wait_s=600,
    ) == {"cam-1": 603.0}
    assert (
        login_refusals.load_login_refusals(
            path,
            now=3,
            wall_time=1600,
            max_wait_s=600,
        )
        == {}
    )


@pytest.mark.parametrize("raw", ["truncated{", "[]", "null", '"wrong shape"'])
def test_unreadable_state_does_not_break_startup(tmp_path: Path, raw: str) -> None:
    path = tmp_path / "retry.json"
    assert login_refusals.load_login_refusals(path, now=1, wall_time=10, max_wait_s=600) == {}
    path.write_text(raw)
    assert login_refusals.load_login_refusals(path, now=1, wall_time=10, max_wait_s=600) == {}


def test_invalid_entries_do_not_hide_valid_refusals(tmp_path: Path) -> None:
    path = tmp_path / "retry.json"
    path.write_text(
        json.dumps(
            {
                "cam-1": 110,
                "expired": 9,
                "": 100,
                "bool": True,
                "nan": float("nan"),
                "infinite": float("inf"),
                "huge": 10**1000,
                "str": "110",
                "object": {},
            }
        )
    )
    assert login_refusals.load_login_refusals(path, now=1, wall_time=10, max_wait_s=600) == {
        "cam-1": 101.0,
    }


def test_failed_atomic_replace_keeps_the_previous_deadline_and_cleans_up(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    path = tmp_path / "retry.json"
    login_refusals.save_login_refusals(path, {"cam-1": 601}, now=1, wall_time=10)
    previous = path.read_bytes()

    def locked(*_args: object) -> None:
        raise OSError("private filesystem detail must not be logged")

    monkeypatch.setattr(os, "replace", locked)
    login_refusals.save_login_refusals(path, {"cam-2": 601}, now=1, wall_time=10)
    assert path.read_bytes() == previous
    assert list(tmp_path.iterdir()) == [path]
    assert "could not save camera login retry deadlines" in caplog.text
    assert "private filesystem detail" not in caplog.text

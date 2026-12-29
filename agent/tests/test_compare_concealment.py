"""Readers side by side: summaries in, one table per mode out."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from scripts import compare_concealment as compare


def _summary(reader: str, mode: str = "reader", **overrides: Any) -> dict[str, Any]:
    record: dict[str, Any] = {
        "format": "concealment-summary-v2",
        "reader": reader,
        "mode": mode,
        "positives": 22,
        "detected": 11,
        "destination_right": 9,
        "negatives": 20,
        "false_alerts": 2,
        "abstained": 3,
        "read_failed": 1,
        "no_read": 0,
        "stray_alerts": 0,
        "reads": 42,
        "median_latency_s": 4.2,
        "cost_per_read_usd": "0.0300",
        "population_sha256": "a" * 64,
        "input_sha256": "b" * 64,
    }
    record.update(overrides)
    return record


def _write(tmp_path: Path, name: str, record: dict[str, Any]) -> Path:
    path = tmp_path / f"{name}.json"
    path.write_text(json.dumps(record), encoding="utf-8")
    return path


def test_one_table_per_mode_with_a_column_per_reader(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    paths = [
        _write(tmp_path, "g-reader", _summary("gemini:gemini-3.8-flash")),
        _write(
            tmp_path,
            "v-reader",
            _summary(
                "vjepa:vjepa2-vitl-fpc64-256",
                detected=15,
                median_latency_s=0.8,
                cost_per_read_usd="0.0000",
            ),
        ),
        _write(tmp_path, "g-system", _summary("gemini:gemini-3.8-flash", mode="system")),
    ]
    assert compare.main([str(path) for path in paths]) == 0
    out = capsys.readouterr().out
    assert out.index("Mode system:") < out.index("Mode reader:")
    reader_table = out[out.index("Mode reader:") :]
    detected = next(
        line for line in reader_table.splitlines() if line.startswith("Concealment detected")
    )
    assert "11/22 (50%)" in detected and "15/22 (68%)" in detected
    assert "$0.0000" in reader_table and "0.8 s" in reader_table


def test_a_missing_latency_or_cost_reads_n_a() -> None:
    lines = compare.tables([_summary("x", median_latency_s=None, cost_per_read_usd=None)])
    assert next(line for line in lines if line.startswith("Median latency")).endswith("n/a")
    assert next(line for line in lines if line.startswith("Cost per read")).endswith("n/a")


def test_two_summaries_for_the_same_reader_and_mode_are_refused(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    paths = [
        _write(tmp_path, "a", _summary("gemini:x")),
        _write(tmp_path, "b", _summary("gemini:x")),
    ]
    with pytest.raises(SystemExit):
        compare.main([str(path) for path in paths])
    assert "two summaries for gemini:x in mode reader" in capsys.readouterr().err


def test_a_mode_whose_readers_scored_different_recordings_is_refused() -> None:
    gemini = _summary("gemini:x")
    vjepa = _summary("vjepa:y", population_sha256="b" * 64)
    with pytest.raises(ValueError) as refused:
        compare.tables([gemini, vjepa])
    assert str(refused.value) == (
        "reader summaries scored different recordings (population_sha256 differs): "
        "gemini:x, vjepa:y"
    )
    # Each mode is compared on its own: another mode may hold another population.
    compare.tables([gemini, _summary("vjepa:y", mode="system", population_sha256="b" * 64)])


def test_a_file_that_is_not_a_summary_is_refused(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="not a concealment summary"):
        compare.load_summary(_write(tmp_path, "x", {"format": "other"}))
    with pytest.raises(ValueError, match="detected must be a count"):
        compare.load_summary(_write(tmp_path, "y", _summary("gemini:x", detected=-1)))
    unbound = _summary("gemini:x")
    del unbound["population_sha256"]
    for record in (unbound, _summary("gemini:x", population_sha256="A" * 64)):
        with pytest.raises(ValueError, match="population_sha256 must be"):
            compare.load_summary(_write(tmp_path, "z", record))


def test_same_population_with_different_wire_inputs_cannot_be_compared() -> None:
    with pytest.raises(ValueError, match="different windows or frames"):
        compare.tables([_summary("gemini:x"), _summary("vjepa:y", input_sha256="c" * 64)])


def test_old_or_unbound_input_summaries_are_refused(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="not a concealment summary"):
        compare.load_summary(
            _write(tmp_path, "old", _summary("x", format="concealment-summary-v1"))
        )
    record = _summary("x")
    del record["input_sha256"]
    with pytest.raises(ValueError, match="input_sha256 must be"):
        compare.load_summary(_write(tmp_path, "unbound", record))

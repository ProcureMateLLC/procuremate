"""The trigger replayed at lower sample rates, and the gate for a trigger change."""

from __future__ import annotations

import json
from dataclasses import replace
from pathlib import Path

import pytest

from procuremate_agent.inference.lens_fallback import LensFallback
from scripts import trigger_robustness as robustness
from scripts.evaluate_event_detection import reaches, read_recording, replay_recorded
from scripts.event_labels import load_labels
from scripts.trigger_robustness import COUNTS, RATES, Rate, gate, thinned
from tests.test_event_detection_evaluation import record_palms


def test_the_rates_are_5fps_both_halves_and_seeded_drops() -> None:
    # The eleven replays the 2026-10-12 measurement used: change them deliberately.
    assert [(rate.name, rate.every, rate.first, rate.keep, rate.seed) for rate in RATES] == [
        ("5fps", 1, 0, None, 0),
        ("2.5fps-a", 2, 0, None, 0),
        ("2.5fps-b", 2, 1, None, 0),
        *((f"keep70-s{seed}", 1, 0, 0.7, seed) for seed in range(4)),
        *((f"keep50-s{seed}", 1, 0, 0.5, seed) for seed in range(4)),
    ]


def test_dropping_frames_is_seeded_per_clip(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, palms = record_palms(tmp_path, monkeypatch)
    outputs, _ = read_recording(palms / "synthetic.json", every_s=0.2)
    assert thinned(outputs, RATES[0]) is outputs
    half = Rate("half", keep=0.5, seed=1)
    kept = thinned(outputs, half)
    assert kept.frames == thinned(outputs, half).frames
    assert 0 < len(kept.frames) < len(outputs.frames)
    assert set(kept.frames) <= set(outputs.frames)
    # Another seed, or another clip, drops other frames.
    assert kept.frames != thinned(outputs, Rate("other", keep=0.5, seed=2)).frames
    assert thinned(replace(outputs, clip="another"), half).frames != kept.frames


def test_a_replay_at_5fps_is_the_recorded_run_and_every_rate_is_counted(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    labels_path, palms = record_palms(tmp_path, monkeypatch)
    out = tmp_path / "robust.json"
    assert (
        robustness.main(
            [
                "replay",
                "--labels",
                str(labels_path),
                "--model-outputs",
                str(palms),
                "--output",
                str(out),
            ]
        )
        == 0
    )
    document = json.loads(out.read_text(encoding="utf-8"))
    assert document["schema"] == "trigger-robustness-v1"
    assert (document["clips"], document["recorded_run_reproduced"]) == (1, 1)
    assert list(document["rates"]) == [rate.name for rate in RATES]
    [labels] = load_labels(labels_path)
    outputs, _ = read_recording(palms / "synthetic.json", every_s=0.2)
    run = replay_recorded(labels, outputs)
    [row] = document["rates"]["5fps"].values()
    assert list(row) == list(COUNTS)
    assert row["events"] == len(labels.events)
    assert row["hits"] + row["duplicates"] + row["false_alarms"] == len(reaches(run))
    # What each rate's camera's toward-lens fallback saw; compare does not gate it.
    assert list(document["lens_fallback"]) == [rate.name for rate in RATES]
    [camera] = document["lens_fallback"]["5fps"].values()
    assert camera["judged"] == len(reaches(run)) and (camera["sent"], camera["capped"]) == (0, 0)
    printed = capsys.readouterr().out
    assert "5fps" in printed and "toward-lens fallback: 0 sent, 0 capped" in printed
    # Never written over.
    with pytest.raises(SystemExit):
        robustness.main(
            [
                "replay",
                "--labels",
                str(labels_path),
                "--model-outputs",
                str(palms),
                "--output",
                str(out),
            ]
        )


def test_one_setups_clips_are_one_camera_afresh_at_every_rate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    labels_path, palms = record_palms(tmp_path, monkeypatch)
    [labels] = load_labels(labels_path)
    outputs, _ = read_recording(palms / "synthetic.json", every_s=0.2)
    again = replace(labels, clip="synthetic-again")
    elsewhere = replace(labels, clip="synthetic-elsewhere", setup="far_bathroom_cabinet")
    cameras: dict[str, dict[str, LensFallback]] = {}
    robustness.replay(
        [(labels, outputs), (again, outputs), (elsewhere, outputs)],
        rates=RATES[:2],
        fallbacks=cameras,
    )
    assert list(cameras) == ["5fps", "2.5fps-a"]
    for rate in cameras.values():
        assert set(rate) == {"close_cabinet_wall", "far_bathroom_cabinet"}
        shared, alone = rate["close_cabinet_wall"], rate["far_bathroom_cabinet"]
        assert shared.summary()["judged"] == 2 * alone.summary()["judged"] > 0
    assert cameras["5fps"]["close_cabinet_wall"] is not cameras["2.5fps-a"]["close_cabinet_wall"]


#: One replay's counts per setup and split; ``_results`` changes the close-shelf holdout.
ROWS = {
    "close_cabinet_wall/dev": dict(zip(COUNTS, (51, 53, 0, 5, 52), strict=True)),
    "close_cabinet_wall/holdout": dict(zip(COUNTS, (20, 22, 0, 1, 21), strict=True)),
    "far_bathroom_cabinet/dev": dict(zip(COUNTS, (26, 41, 3, 12, 30), strict=True)),
}


def _results(**changes: dict[str, int]) -> dict[str, dict[str, dict[str, int]]]:
    """Every rate's counts, with ``changes[rate]`` applied to the close-shelf holdout."""
    results: dict[str, dict[str, dict[str, int]]] = {}
    for rate in RATES:
        rows = {key: dict(row) for key, row in ROWS.items()}
        rows["close_cabinet_wall/holdout"].update(changes.get(rate.name, {}))
        results[rate.name] = rows
    return results


def test_the_gate_fails_a_candidate_that_adds_a_duplicate_or_a_false_alarm_anywhere() -> None:
    baseline = _results()
    passed, lines = gate(baseline, baseline)
    assert passed and lines == ["PASS: no setup gains a duplicate or a false alarm in any replay"]
    # One more action found at 2.5 fps, nothing else worse: a pass, and the change named.
    better = _results(**{"2.5fps-b": {"hits": 21, "contact_in_window": 22}})
    passed, lines = gate(baseline, better)
    assert passed
    assert (
        "ok   2.5fps-b close_cabinet_wall: found +1, dup +0, FA +0, contact in a window +1" in lines
    )
    # A false alarm gained in one seeded replay fails it, whatever it finds.
    noisier = _results(**{"keep50-s1": {"hits": 22, "false_alarms": 2}})
    passed, lines = gate(baseline, noisier)
    assert not passed
    assert any(line.startswith("FAIL keep50-s1 close_cabinet_wall: found +2") for line in lines)
    assert lines[-1] == "FAIL: a setup gains a duplicate or a false alarm"
    doubled = _results(**{"5fps": {"duplicates": 1}})
    assert not gate(baseline, doubled)[0]


def test_the_gate_never_compares_other_rates_or_other_clips() -> None:
    baseline = _results()
    fewer = {name: rows for name, rows in baseline.items() if name != "5fps"}
    with pytest.raises(ValueError, match="different rates"):
        gate(baseline, fewer)
    other = _results(**{"5fps": {"events": 23}})
    with pytest.raises(ValueError, match="different clips"):
        gate(baseline, other)


def test_the_compare_cli_exits_non_zero_on_a_failing_candidate(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    def write(name: str, results: dict[str, dict[str, dict[str, int]]]) -> Path:
        path = tmp_path / name
        document = {"schema": "trigger-robustness-v1", "labels_sha256": "1" * 64, "rates": results}
        path.write_text(json.dumps(document), encoding="utf-8")
        return path

    baseline = write("base.json", _results())
    worse = write("worse.json", _results(**{"keep70-s2": {"duplicates": 1}}))
    assert robustness.main(["compare", str(baseline), str(baseline)]) == 0
    assert robustness.main(["compare", str(baseline), str(worse)]) == 1
    assert "FAIL keep70-s2" in capsys.readouterr().out

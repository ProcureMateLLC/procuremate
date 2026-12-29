"""V-JEPA as a concealment reader, the pure half: frames, examples, the classifier, the cache."""

from __future__ import annotations

from typing import Any

import numpy as np
import pytest

from scripts.concealment import ConcealmentLabels, parse_labels
from scripts.vjepa_concealment import (
    CLEAR_BELOW,
    FLAG_AT,
    FRAMES,
    MODEL_ID,
    VJEPA_REVISION,
    Example,
    as_reading,
    check_split,
    examples_for,
    feature_record,
    fit_probe,
    parse_feature_record,
    predict,
    sessions_of,
    spread,
)


def _labels(**overrides: Any) -> ConcealmentLabels:
    line: dict[str, Any] = {
        "clip": "2026-10-20.10-00-00.conceal",
        "placement": "wide",
        "session": "conceal-a",
        "watched_area": [0.25, 0.25, 0.5, 0.5],
        "view": None,
        "duration_s": 60.0,
        "face_visible": False,
        "actions": [
            {"code": "C1", "start_s": 5.0, "end_s": 10.0},
            {"code": "K5", "start_s": 22.0, "end_s": 27.0},
        ],
    }
    line.update(overrides)
    return parse_labels(line)


def _cluster(center: list[float], count: int, seed: int) -> list[np.ndarray]:
    rng = np.random.default_rng(seed)
    return [np.asarray(center) + rng.normal(0.0, 0.3, len(center)) for _ in range(count)]


def test_spread_gives_exactly_the_frame_count_first_and_last_kept() -> None:
    assert spread(list(range(40)), 5) == [0, 10, 20, 29, 39]
    short = spread([0, 1, 2], FRAMES)
    assert len(short) == FRAMES and short[0] == 0 and short[-1] == 2
    with pytest.raises(ValueError):
        spread([], FRAMES)


def test_each_labelled_action_is_one_example_and_an_unreadable_window_none() -> None:
    labels = _labels()
    examples = examples_for(labels, [np.ones(3), np.zeros(3)])
    assert [(e.positive, e.destination) for e in examples] == [(True, "bag"), (False, None)]
    assert len(examples_for(labels, [np.ones(3), None])) == 1
    with pytest.raises(ValueError, match="for 2 actions"):
        examples_for(labels, [np.ones(3)])


def test_every_label_line_needs_a_session_and_lines_group_by_it() -> None:
    other = _labels(clip="2026-10-21.10-00-00.conceal", session="conceal-b")
    assert sorted(sessions_of([_labels(), other])) == ["conceal-a", "conceal-b"]
    with pytest.raises(ValueError, match="needs a session"):
        sessions_of([_labels(session=None)])


def test_a_session_is_never_both_trained_on_and_tested() -> None:
    known = ["conceal-a", "conceal-b"]
    check_split(["conceal-a"], ["conceal-b"], known)
    with pytest.raises(ValueError, match="conceal-a is in training and test"):
        check_split(["conceal-a"], ["conceal-a", "conceal-b"], known)
    with pytest.raises(ValueError, match="at least one"):
        check_split([], ["conceal-b"], known)
    with pytest.raises(ValueError, match="conceal-z"):
        check_split(["conceal-z"], ["conceal-b"], known)


def test_the_probe_separates_concealments_from_ordinary_actions_deterministically() -> None:
    zeros = [0.0] * 7
    examples = [Example(v, True, "bag") for v in _cluster([2.0, *zeros], 20, 1)]
    examples += [Example(v, False, None) for v in _cluster([-2.0, *zeros], 20, 2)]
    probe = fit_probe(examples)
    flagged, destination = predict(probe, np.array([2.0, *zeros]))
    assert flagged >= FLAG_AT and destination == "bag"
    assert predict(probe, np.array([-2.0, *zeros]))[0] < CLEAR_BELOW
    assert np.array_equal(probe.concealment, fit_probe(examples).concealment)


def test_a_constant_feature_does_not_break_the_probe() -> None:
    probe = fit_probe(
        [Example(np.array([1.0, 5.0]), True, "bag"), Example(np.array([-1.0, 5.0]), False, None)]
    )
    assert np.isfinite(probe.concealment).all()
    assert predict(probe, np.array([1.0, 5.0]))[0] >= FLAG_AT


def test_the_destination_head_names_the_nearest_destination() -> None:
    examples = [Example(v, True, "bag") for v in _cluster([3.0, 0.0, 0.0, 1.0], 6, 3)]
    examples += [Example(v, True, "pocket") for v in _cluster([0.0, 3.0, 0.0, 1.0], 6, 4)]
    examples += [Example(v, True, "inside_jacket") for v in _cluster([0.0, 0.0, 3.0, 1.0], 6, 5)]
    examples += [Example(v, False, None) for v in _cluster([0.0, 0.0, 0.0, -3.0], 6, 6)]
    probe = fit_probe(examples)
    assert probe.destinations == ("bag", "inside_jacket", "pocket")
    assert predict(probe, np.array([0.0, 3.0, 0.0, 1.0]))[1] == "pocket"
    assert predict(probe, np.array([0.0, 0.0, 3.0, 1.0]))[1] == "inside_jacket"


def test_training_needs_concealments_and_ordinary_actions() -> None:
    with pytest.raises(ValueError, match="concealments and ordinary actions"):
        fit_probe([Example(np.ones(2), False, None), Example(np.zeros(2), False, None)])
    with pytest.raises(ValueError, match="concealments and ordinary actions"):
        fit_probe([Example(np.ones(2), True, "bag")])
    with pytest.raises(ValueError, match="differ in length"):
        fit_probe([Example(np.ones(2), True, "bag"), Example(np.ones(3), False, None)])


def test_fixed_thresholds_turn_a_probability_into_gemini_s_three_answers() -> None:
    flagged = as_reading(FLAG_AT, "pocket")
    assert (flagged.observation, flagged.destination) == ("possible_concealment", "pocket")
    assert as_reading(0.64, "pocket").observation == "cannot_tell"
    assert as_reading(CLEAR_BELOW, "pocket").observation == "cannot_tell"
    cleared = as_reading(0.34, "pocket")
    assert (cleared.observation, cleared.destination) == ("no_concealment", None)


def test_a_cached_feature_is_reused_only_for_the_same_frames_and_model() -> None:
    hashes = ["a" * 64, "b" * 64]
    record = feature_record(hashes, np.array([0.5, -1.0]), 0.25)
    assert (record["model_id"], record["revision"]) == (MODEL_ID, VJEPA_REVISION)
    # v2 letterboxes whole frames; a v1 feature saw only the processor's centre crop.
    assert record["format"] == "vjepa-features-v2"
    assert parse_feature_record({**record, "format": "vjepa-features-v1"}, hashes) is None
    cached = parse_feature_record(record, hashes)
    assert cached is not None
    assert cached.features.tolist() == [0.5, -1.0] and cached.elapsed_s == 0.25
    assert parse_feature_record(record, ["c" * 64, "b" * 64]) is None
    assert parse_feature_record({**record, "revision": "0" * 40}, hashes) is None
    assert parse_feature_record({**record, "model_id": "other/model"}, hashes) is None
    assert parse_feature_record({**record, "features": [0.5, float("nan")]}, hashes) is None
    assert parse_feature_record({**record, "features": []}, hashes) is None
    assert parse_feature_record("not a record", hashes) is None

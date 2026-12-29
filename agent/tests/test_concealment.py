"""Possible-concealment evaluation: labels, the reading Gemini returns, and the scoring."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

from scripts.clip_contract import ReadingMalformedError, load_contract
from scripts.concealment import (
    BEHAVIOURS,
    CONTRACT,
    PROMPT,
    SCHEMA,
    ConcealmentLabels,
    Read,
    Reading,
    clips_showing_faces,
    concealment_contract,
    load_labels,
    parse_labels,
    parse_reading,
    population_sha256,
    receipt_lines,
    score_recording,
    summarize,
    summary_record,
)


def _line(**overrides: Any) -> dict[str, Any]:
    line: dict[str, Any] = {
        "clip": "2026-10-20.10-00-00.conceal",
        "placement": "wide",
        "watched_area": [0.1, 0.2, 0.3, 0.4],
        "view": None,
        "duration_s": 300.0,
        "face_visible": False,
        "session": "conceal-a",
        "actions": [
            {"code": "C1", "start_s": 20.0, "end_s": 27.0},
            {"code": "K5", "start_s": 80.0, "end_s": 86.0},
        ],
    }
    line.update(overrides)
    return line


def _reading(observation: str = "possible_concealment", **overrides: Any) -> str:
    concealed = observation == "possible_concealment"
    reply: dict[str, Any] = {
        "observation": observation,
        "destination": "bag" if concealed else None,
        "seconds": 5.5 if concealed else None,
        "reason": "The product goes from the hand into the open top of a shoulder bag.",
    }
    reply.update(overrides)
    return json.dumps(reply)


def _read(anchor_s: float, reply: str | None, failure: str | None = None) -> Read:
    reading = parse_reading(reply) if reply is not None else None
    return Read(anchor_s=anchor_s, start_s=anchor_s - 2.0, reading=reading, failure=failure)


# --- Behaviours ---------------------------------------------------------------


def test_every_destination_has_its_own_positive_code() -> None:
    destinations = [b.destination for b in BEHAVIOURS.values() if b.positive]
    assert None not in destinations
    assert sorted(d for d in destinations if d is not None) == sorted(
        ["bag", "pocket", "inside_jacket", "other_clothing"]
    )
    assert all(b.destination is None for b in BEHAVIOURS.values() if not b.positive)


def test_the_lookalike_negatives_the_ticket_names_are_all_scripted() -> None:
    # PM-620: carrying out of view, occlusion, a bag merely present, adjusting
    # clothing, a personal phone, and ordinary takes and returns.
    negatives = " ".join(b.do.lower() for b in BEHAVIOURS.values() if not b.positive)
    for words in ("out of view", "block", "bag", "adjust", "phone", "basket", "put it back"):
        assert words in negatives


# --- Labels -------------------------------------------------------------------


def test_parses_a_labelled_recording() -> None:
    labels = parse_labels(_line())

    assert labels.clip == "2026-10-20.10-00-00.conceal"
    assert labels.watched_area == (0.1, 0.2, 0.3, 0.4)
    assert labels.view is None
    assert [a.code for a in labels.actions] == ["C1", "K5"]
    assert labels.actions[0].start_s == 20.0


def test_face_visible_must_be_stated_not_assumed() -> None:
    line = _line()
    del line["face_visible"]
    with pytest.raises(ValueError, match="face_visible"):
        parse_labels(line)


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        ({"actions": [{"code": "Z9", "start_s": 1.0, "end_s": 2.0}]}, "unknown behaviour"),
        ({"actions": [{"code": "C1", "start_s": 5.0, "end_s": 5.0}]}, "before its end"),
        ({"actions": [{"code": "C1", "start_s": 290.0, "end_s": 301.0}]}, "recording"),
        (
            {
                "actions": [
                    {"code": "C1", "start_s": 10.0, "end_s": 20.0},
                    {"code": "K1", "start_s": 15.0, "end_s": 25.0},
                ]
            },
            "overlap",
        ),
        ({"watched_area": [0.5, 0.5, 0.0, 0.2]}, "watched_area"),
        ({"view": [0.0, 0.0, 1.2, 0.5]}, "view"),
        ({"clip": "../escape"}, "clip"),
        ({"unexpected": 1}, "unexpected"),
    ],
)
def test_refuses_labels_that_cannot_be_scored(overrides: dict[str, Any], message: str) -> None:
    with pytest.raises(ValueError, match=message):
        parse_labels(_line(**overrides))


def test_loads_a_file_and_refuses_a_repeated_clip(tmp_path: Path) -> None:
    path = tmp_path / "concealment-labels.jsonl"
    path.write_text(json.dumps(_line()) + "\n\n" + json.dumps(_line(clip="other")) + "\n")
    assert [labels.clip for labels in load_labels(path)] == [
        "2026-10-20.10-00-00.conceal",
        "other",
    ]

    path.write_text(json.dumps(_line()) + "\n" + json.dumps(_line()) + "\n")
    with pytest.raises(ValueError, match="twice"):
        load_labels(path)


def test_names_the_recordings_that_show_a_face() -> None:
    clips = [parse_labels(_line()), parse_labels(_line(clip="faced", face_visible=True))]
    assert clips_showing_faces(clips) == frozenset({"faced"})


# --- The read -----------------------------------------------------------------


def test_the_contract_is_the_reader_s_transport_with_its_own_prompt_and_schema() -> None:
    base = load_contract()
    contract = concealment_contract(base)

    assert contract.contract == CONTRACT
    assert (contract.endpoint, contract.model, contract.timeout_s) == (
        base.endpoint,
        base.model,
        base.timeout_s,
    )
    assert contract.generation == base.generation
    assert contract.prompt == PROMPT
    assert contract.response_schema == SCHEMA
    body = contract.request([{"t": 0.0, "jpeg_b64": "AAAA"}], model=base.model)
    assert body["response_format"]["json_schema"]["name"] == "concealment_reading"
    assert body["messages"][0]["content"][1] == {"type": "text", "text": "t=0.0s"}
    # Changing the prompt changes the policy a reply was read under.
    sampling = {"every_s": 0.5, "jpeg_quality": 80, "max_edge": 768}
    changed = replace(contract, prompt=contract.prompt + " ")
    assert contract.policy_id(base.model, sampling) != changed.policy_id(base.model, sampling)


def test_the_schema_has_no_field_that_could_describe_a_person() -> None:
    assert set(SCHEMA["properties"]) == {"observation", "destination", "seconds", "reason"}
    assert SCHEMA["additionalProperties"] is False
    assert "Never describe a person" in PROMPT


def test_reads_a_possible_concealment() -> None:
    reading = parse_reading(_reading())
    assert reading == Reading(
        observation="possible_concealment",
        destination="bag",
        seconds=5.5,
        reason="The product goes from the hand into the open top of a shoulder bag.",
    )


def test_reads_an_abstention_with_nothing_placed() -> None:
    reading = parse_reading(_reading("cannot_tell", reason="The product leaves the picture."))
    assert (reading.observation, reading.destination, reading.seconds) == (
        "cannot_tell",
        None,
        None,
    )


@pytest.mark.parametrize(
    "reply",
    [
        _reading(destination=None),
        _reading(seconds=None),
        _reading("no_concealment", destination="pocket"),
        _reading("cannot_tell", seconds=3.0),
        _reading(reason="   "),
        _reading(observation="theft"),
        _reading(seconds=-1.0),
        _reading(person="described"),
        "not json",
    ],
)
def test_refuses_a_reading_that_contradicts_itself(reply: str) -> None:
    with pytest.raises(ReadingMalformedError):
        parse_reading(reply)


# --- Scoring ------------------------------------------------------------------


def test_scores_a_flagged_concealment_and_a_clear_lookalike() -> None:
    labels = parse_labels(_line())
    score = score_recording(
        labels,
        [_read(21.0, _reading()), _read(81.0, _reading("no_concealment"))],
    )

    assert [(a.code, a.outcome) for a in score.actions] == [
        ("C1", "detected"),
        ("K5", "clear"),
    ]
    assert score.actions[0].destination_right is True
    assert score.stray_alerts == 0


def test_a_flag_on_a_lookalike_is_a_false_alert() -> None:
    labels = parse_labels(_line())
    score = score_recording(labels, [_read(81.0, _reading())])
    assert [(a.code, a.outcome) for a in score.actions] == [
        ("C1", "no_read"),
        ("K5", "false_alert"),
    ]


def test_wrong_destination_still_detects_but_says_so() -> None:
    labels = parse_labels(_line())
    score = score_recording(labels, [_read(21.0, _reading(destination="pocket"))])
    assert score.actions[0].outcome == "detected"
    assert score.actions[0].destination_right is False


def test_abstentions_misses_and_failed_reads_are_kept_apart() -> None:
    labels = parse_labels(
        _line(
            actions=[
                {"code": "C1", "start_s": 20.0, "end_s": 27.0},
                {"code": "C2", "start_s": 60.0, "end_s": 66.0},
                {"code": "C3", "start_s": 100.0, "end_s": 106.0},
            ]
        )
    )
    score = score_recording(
        labels,
        [
            _read(21.0, _reading("cannot_tell")),
            _read(61.0, _reading("no_concealment")),
            _read(101.0, None, failure="gemini answered 500"),
        ],
    )
    assert [a.outcome for a in score.actions] == ["abstained", "missed", "read_failed"]


def test_one_action_flagged_twice_counts_one_detection_and_one_duplicate() -> None:
    labels = parse_labels(_line())
    score = score_recording(labels, [_read(20.5, _reading()), _read(23.0, _reading())])
    assert score.actions[0].outcome == "detected"
    assert score.actions[0].duplicate_flags == 1


def test_a_flag_away_from_every_labelled_action_is_a_stray_alert() -> None:
    labels = parse_labels(_line())
    score = score_recording(
        labels, [_read(150.0, _reading()), _read(200.0, _reading("cannot_tell"))]
    )
    assert score.stray_alerts == 1
    assert score.stray_reads == 2


def test_a_read_belongs_to_the_action_it_started_in_or_just_before() -> None:
    labels = parse_labels(_line())
    # Anchored 1.5 s before the take's labelled start: within the slack.
    assert score_recording(labels, [_read(18.5, _reading())]).actions[0].outcome == "detected"
    # Anchored 5 s after it ended: not this action's read.
    assert score_recording(labels, [_read(32.0, _reading())]).actions[0].outcome == "no_read"


def test_summary_and_receipt_report_denominators_by_code_and_destination() -> None:
    first = parse_labels(_line())
    second = parse_labels(
        _line(
            clip="second",
            actions=[
                {"code": "C2", "start_s": 20.0, "end_s": 27.0},
                {"code": "K5", "start_s": 80.0, "end_s": 86.0},
            ],
        )
    )
    summary = summarize(
        [
            score_recording(
                first,
                [_read(21.0, _reading()), _read(81.0, _reading()), _read(150.0, _reading())],
            ),
            score_recording(second, [_read(81.0, _reading("no_concealment"))]),
        ]
    )

    # A stray flag is its own count, never folded into the labelled false-alert rate.
    assert summary.by_placement["wide"]["false_alerts"] == 1
    assert summary.by_placement["wide"]["stray_alerts"] == 1
    assert summary.positives == 2
    assert summary.detected == 1
    assert summary.negatives == 2
    assert summary.false_alerts == 1
    assert summary.by_code["C2"]["no_read"] == 1
    lines = receipt_lines(summary, mode="system")
    text = "\n".join(lines)
    assert "Possible concealment detected: 1 of 2" in text
    assert "False alerts on ordinary activity: 1 of 2" in text
    assert "bag" in text and "pocket" in text
    assert "system" in text
    # Aggregate only: no recording is named in the summary.
    assert "second" not in text


def test_the_mode_note_names_what_read_the_windows() -> None:
    summary = summarize([])
    # Gemini's wording, kept byte for byte.
    assert receipt_lines(summary, mode="system")[0] == (
        "Possible-concealment evaluation, mode system. Every reach the shipped palm trigger "
        "reported was read with the concealment prompt, so a concealment the trigger never "
        "opened counts as not read."
    )
    assert receipt_lines(summary, mode="reader")[0] == (
        "Possible-concealment evaluation, mode reader. Each labelled action's own window was "
        "read with the concealment prompt. This measures the reader on hand-picked windows; "
        "it says nothing about whether the trigger would have opened a clip."
    )
    other = receipt_lines(summary, mode="system", read_with="V-JEPA and its trained classifier")
    assert "reported was read with V-JEPA and its trained classifier, so" in other[0]
    assert "concealment prompt" not in other[0]


def test_labels_type_is_frozen() -> None:
    labels = parse_labels(_line())
    assert isinstance(labels, ConcealmentLabels)
    with pytest.raises(AttributeError):
        labels.clip = "changed"  # type: ignore[misc]


def test_summary_record_is_the_aggregate_every_reader_writes_and_names_no_recording() -> None:
    labels = parse_labels(
        _line(
            actions=[
                {"code": "C1", "start_s": 10.0, "end_s": 15.0},
                {"code": "K5", "start_s": 40.0, "end_s": 45.0},
            ]
        )
    )
    flag = Reading("possible_concealment", "pocket", 3.0, "The product goes into a pocket.")
    unsure = Reading("cannot_tell", None, None, "The body turns away from the camera.")
    score = score_recording(labels, [Read(10.0, 8.0, flag), Read(40.0, 38.0, unsure)])
    record = summary_record(
        summarize([score]),
        mode="reader",
        reader="gemini:test",
        reads=2,
        median_latency_s=1.5,
        cost_per_read_usd="0.0200",
        population_sha256="f" * 64,
        input_sha256="e" * 64,
    )
    assert record == {
        "format": "concealment-summary-v2",
        "reader": "gemini:test",
        "mode": "reader",
        "positives": 1,
        "detected": 1,
        "destination_right": 0,
        "negatives": 1,
        "false_alerts": 0,
        "abstained": 1,
        "read_failed": 0,
        "no_read": 0,
        "stray_alerts": 0,
        "reads": 2,
        "median_latency_s": 1.5,
        "cost_per_read_usd": "0.0200",
        "population_sha256": "f" * 64,
        "input_sha256": "e" * 64,
    }
    assert labels.clip not in json.dumps(record)


def test_the_population_fingerprint_is_the_recordings_and_their_actions_never_a_name() -> None:
    first = parse_labels(_line())
    second = parse_labels(
        _line(clip="second", actions=[{"code": "C2", "start_s": 20.0, "end_s": 27.0}])
    )
    fingerprint = population_sha256([("a" * 64, first), ("b" * 64, second)])
    assert re.fullmatch("[0-9a-f]{64}", fingerprint)
    # Order-independent, and keyed by the recording's hash, not its name.
    assert population_sha256([("b" * 64, second), ("a" * 64, first)]) == fingerprint
    renamed = replace(first, clip="renamed")
    assert population_sha256([("a" * 64, renamed), ("b" * 64, second)]) == fingerprint
    # Another recording, or an action labelled differently, is another population.
    assert population_sha256([("c" * 64, first), ("b" * 64, second)]) != fingerprint
    moved = parse_labels(
        _line(
            actions=[
                {"code": "C1", "start_s": 20.0, "end_s": 28.0},
                {"code": "K5", "start_s": 80.0, "end_s": 86.0},
            ]
        )
    )
    assert population_sha256([("a" * 64, moved), ("b" * 64, second)]) != fingerprint
    # Canonical JSON (sorted keys, no spaces) of the list sorted by recording hash.
    canonical = json.dumps(
        [
            {
                "recording": "a" * 64,
                "view": first.view,
                "watched_area": first.watched_area,
                "duration_s": first.duration_s,
                "actions": [["C1", 20.0, 27.0], ["K5", 80.0, 86.0]],
            }
        ],
        sort_keys=True,
        separators=(",", ":"),
    )
    expected = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    assert population_sha256([("a" * 64, first)]) == expected


@pytest.mark.parametrize(
    "change",
    [
        {"view": (0.0, 0.0, 0.5, 1.0)},
        {"watched_area": (0.0, 0.0, 0.5, 1.0)},
        {"duration_s": 301.0},
    ],
)
def test_population_binds_labelled_input_geometry_and_duration(change: dict[str, Any]) -> None:
    labels = parse_labels(_line())
    assert population_sha256([("a" * 64, labels)]) != population_sha256(
        [("a" * 64, replace(labels, **change))]
    )

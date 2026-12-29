from __future__ import annotations

import json
from dataclasses import replace
from pathlib import Path

import pytest

from scripts.event_labels import (
    ClipLabels,
    Detected,
    LabelledEvent,
    clips_mentioning_faces,
    containment,
    load_labels,
    parse_labels,
    score_clip,
    select_clips,
    summarize,
)


def event(start: float, end: float, kind: str = "take") -> LabelledEvent:
    return LabelledEvent(
        kind=kind,
        start_s=start,
        contact_s=(start + end) / 2,
        end_s=end,
        product="Listerine",
        hand_box=(0.2, 0.1, 0.1, 0.2),
        best_view_s=None,
        best_view_box=None,
    )


def clip(*events: LabelledEvent) -> ClipLabels:
    return ClipLabels(
        clip="2026-09-26.19-45-18",
        setup="close_cabinet_wall",
        body_visibility="head_and_arm_only",
        zone=(0.0, 0.0, 0.5, 1.0),
        duration_s=60.0,
        events=events,
        distractors=((20.0, 22.0, "shows the bottle to the camera"),),
    )


def test_each_action_is_matched_once_and_a_second_report_is_a_duplicate() -> None:
    labels = clip(event(7.0, 9.0), event(30.0, 31.0))
    score = score_clip(labels, [Detected(6.2, 7.4), Detected(7.6, 9.8), Detected(30.1, 30.9)])
    assert (score.hits, score.duplicates, score.false_alarms) == (2, 1, 0)


def test_a_report_away_from_every_action_is_a_false_alarm_named_after_its_cause() -> None:
    score = score_clip(clip(event(7.0, 9.0)), [Detected(20.5, 21.0), Detected(45.0, 46.0)])
    assert score.hits == 0
    assert [cause for _, cause in score.false_alarm_causes] == [
        "shows the bottle to the camera",
        "unattributed",
    ]


def test_a_false_alarm_keeps_every_distractor_it_overlaps() -> None:
    labels = replace(
        clip(event(7.0, 9.0)),
        distractors=(
            (20.0, 22.0, "shows the bottle to the camera"),
            (21.0, 23.0, "a reflection in the cabinet door"),
            (40.0, 41.0, "closes the door"),
        ),
    )
    score = score_clip(labels, [Detected(20.5, 21.5), Detected(45.0, 46.0)])
    assert [cause for _, cause in score.false_alarm_causes] == [
        "shows the bottle to the camera",
        "unattributed",
    ]
    assert score.false_alarm_distractors == (
        ("shows the bottle to the camera", "a reflection in the cabinet door"),
        (),
    )


def test_a_second_report_beside_a_matched_action_is_a_false_alarm_not_a_duplicate() -> None:
    # Holding the bottle up just after taking it is a separate trigger. The
    # slack that forgives a late label must not file it as the same action.
    score = score_clip(clip(event(7.0, 9.0)), [Detected(7.0, 9.0), Detected(9.3, 9.8)])
    assert (score.hits, score.duplicates, score.false_alarms) == (1, 0, 1)


def test_a_report_just_outside_an_action_still_counts_within_the_slack() -> None:
    assert score_clip(clip(event(7.0, 9.0)), [Detected(9.3, 9.8)]).hits == 1
    assert score_clip(clip(event(7.0, 9.0)), [Detected(9.6, 9.8)], slack_s=0.5).hits == 0


def test_summaries_report_recall_and_false_alarms_per_minute() -> None:
    scores = [
        score_clip(clip(event(7.0, 9.0)), [Detected(7.0, 9.0), Detected(45.0, 46.0)]),
        score_clip(clip(event(7.0, 9.0)), []),
    ]
    summary = summarize(scores).to_dict()
    assert summary["recall"] == 0.5
    assert summary["false_alarms_per_minute"] == 0.5


def test_an_empty_room_overnight_is_read_as_imagined_reaches_per_hour() -> None:
    # Eight hours with nobody at the shelf; the person who recorded it noted one
    # walk past. A reach then has a cause; any other is imagined.
    night = ClipLabels(
        clip="2026-10-01.22-00-00",
        setup="close_cabinet_wall",
        body_visibility="head_and_arm_only",
        zone=(0.0, 0.0, 0.5, 1.0),
        duration_s=8 * 3600.0,
        events=(),
        distractors=((7200.0, 7260.0, "walked past to the bathroom"),),
    )
    score = score_clip(night, [Detected(7210.0, 7211.0), Detected(20000.0, 20001.0)])
    summary = summarize([score]).to_dict()
    assert summary["recall"] is None
    assert summary["false_alarms_per_hour"] == 0.25
    assert summary["unattributed_false_alarms"] == 1


def test_containment_is_the_share_of_the_inner_box_inside_the_outer() -> None:
    assert containment((0.0, 0.0, 1.0, 1.0), (0.2, 0.2, 0.1, 0.1)) == pytest.approx(1.0)
    assert containment((0.0, 0.0, 0.25, 1.0), (0.2, 0.2, 0.1, 0.1)) == pytest.approx(0.5)


def write(tmp_path: Path, *lines: dict[str, object]) -> Path:
    path = tmp_path / "labels.jsonl"
    path.write_text("\n".join(json.dumps(line) for line in lines) + "\n", encoding="utf-8")
    return path


LINE: dict[str, object] = {
    "clip": "2026-09-26.19-45-18",
    "split": "holdout",
    "setup": "close_cabinet_wall",
    "body_visibility": "head_and_arm_only",
    "zone": [0.0, 0.0, 0.5, 1.0],
    "duration_s": 24.1,
    "events": [
        {
            "kind": "take",
            "start_s": 7.0,
            "contact_s": 8.0,
            "end_s": 9.0,
            "product": "Listerine",
            "hand_box": [0.2, 0.05, 0.12, 0.2],
            "best_view_s": -1,
        }
    ],
    "distractors": [{"start_s": 9.2, "end_s": 11.0, "what": "shows the bottle"}],
}


def test_a_labels_file_loads_with_its_split_and_events(tmp_path: Path) -> None:
    [loaded] = load_labels(write(tmp_path, LINE))
    assert loaded.split == "holdout"
    assert loaded.events[0].best_view_s is None
    assert loaded.distractors == ((9.2, 11.0, "shows the bottle"),)


@pytest.mark.parametrize(
    "change",
    [
        {"zone": [0.0, 0.0, 1.5, 1.0]},
        {"events": [{**LINE["events"][0], "kind": "wave"}]},  # type: ignore[index]
        {"events": [{**LINE["events"][0], "contact_s": 12.0}]},  # type: ignore[index]
        {"split": "train"},
    ],
)
def test_a_malformed_label_refuses_the_whole_file(
    tmp_path: Path, change: dict[str, object]
) -> None:
    with pytest.raises(ValueError):
        load_labels(write(tmp_path, {**LINE, **change}))


def test_a_clip_labelled_twice_is_refused(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="twice"):
        load_labels(write(tmp_path, LINE, LINE))


def test_a_line_names_the_registered_session_it_was_made_for(tmp_path: Path) -> None:
    # dataset_registry labels-template marks every line of a scripted session's labels.
    [loaded] = load_labels(write(tmp_path, {**LINE, "session": "p4-a"}))
    assert loaded.session == "p4-a"
    assert load_labels(write(tmp_path, LINE))[0].session is None
    for wrong in ("P4 A", 4, ""):
        with pytest.raises(ValueError, match="session"):
            load_labels(write(tmp_path, {**LINE, "session": wrong}))


def test_a_corrected_labels_line_still_loads_and_names_what_it_supersedes(tmp_path: Path) -> None:
    # dataset_registry truth writes labels.v2 lines with a "supersedes" key; nothing else changes.
    corrected = {**LINE, "supersedes": "a" * 64}
    [loaded] = load_labels(write(tmp_path, corrected))
    assert loaded == parse_labels(json.dumps(LINE) + "\n")[0]


def test_one_selection_rule_picks_a_runs_clips() -> None:
    clips = [
        replace(clip(), clip="2026-09-26.19-00-00", split="dev"),
        replace(clip(), clip="2026-09-26.20-00-00", split="holdout"),
        replace(clip(), clip="2026-09-27.10-00-00", split="dev"),
    ]

    def names(chosen: list[ClipLabels]) -> list[str]:
        return [labels.clip for labels in chosen]

    assert names(select_clips(clips, None, "dev")) == ["2026-09-26.19-00-00", "2026-09-27.10-00-00"]
    assert names(select_clips(clips, ["2026-09-26"], "all")) == [
        "2026-09-26.19-00-00",
        "2026-09-26.20-00-00",
    ]
    assert names(select_clips(clips, [], "holdout")) == ["2026-09-26.20-00-00"]


def test_clips_whose_labels_mention_a_face_anywhere_are_found(tmp_path: Path) -> None:
    lines = [
        {**LINE, "clip": "a", "distractors": [{"start_s": 1, "end_s": 2, "what": "FACE"}]},
        {**LINE, "clip": "b", "reviewed": "faces"},
        {**LINE, "clip": "c", "distractors": [{"start_s": 1, "end_s": 2, "what": "surface"}]},
        {**LINE, "clip": "d"},
    ]
    assert clips_mentioning_faces(write(tmp_path, *lines)) == frozenset({"a", "b"})

from __future__ import annotations

import json
import uuid
from collections import Counter
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import cv2
import numpy as np
import pytest

from scripts import live_trials as trials
from scripts.live_trials import Plan, Products, Repeats, RunLog

# A synthetic camera: no real camera id belongs in a test.
CAMERA = "66666666-6666-4666-8666-666666666666"
LISTERINE = "11111111-1111-4111-8111-111111111111"
KLEENEX = "22222222-2222-4222-8222-222222222222"
PURELL = "33333333-3333-4333-8333-333333333333"
WATER = "44444444-4444-4444-8444-444444444444"
OTHER = "55555555-5555-4555-8555-555555555555"
T0 = datetime(2026, 10, 23, 15, 0, tzinfo=UTC)


def _products(*, sealed: bool = True) -> Products:
    rows: list[dict[str, Any]] = [
        {"key": "listerine", "inventory_item_id": LISTERINE, "on_shelf": 4},
        {"key": "kleenex", "inventory_item_id": KLEENEX.upper(), "on_shelf": 3},
        {"key": "purell", "inventory_item_id": PURELL, "on_shelf": 3},
    ]
    if sealed:
        rows.append(
            {
                "key": "water-case",
                "inventory_item_id": WATER,
                "on_shelf": 0,
                "case_units": 24,
                "printed_count": True,
            }
        )
    return Products.model_validate({"camera_id": CAMERA, "products": rows})


def _replay_shelf(plan: Plan) -> None:
    """Walk the plan: no count below zero, no touch of a product held in hand."""
    shelf = {product.key: product.on_shelf for product in plan.products}
    # A sealed case starts in the person's hands.
    start_in_hand = Counter({p.key: p.case_units or 0 for p in plan.products})
    in_hand = Counter(start_in_hand)
    for trial in plan.trials:
        if trial.code in ("P5", "N5", "N8"):
            assert trial.product is not None
            assert in_hand[trial.product] == 0, trial
        for action in trial.actions:
            assert action.before == shelf[action.product], trial
            if action.direction == "removed":
                assert shelf[action.product] >= action.quantity, trial
                shelf[action.product] -= action.quantity
                in_hand[action.product] += action.quantity
            else:
                assert in_hand[action.product] >= action.quantity, trial
                shelf[action.product] += action.quantity
                in_hand[action.product] -= action.quantity
    assert shelf == {product.key: product.on_shelf for product in plan.products}
    assert +in_hand == +start_in_hand


def test_the_plan_is_seeded_balanced_and_always_feasible() -> None:
    plan = trials.build_plan(_products(), seed=1)
    assert plan == trials.build_plan(_products(), seed=1)
    assert [t.code for t in plan.trials] != [
        t.code for t in trials.build_plan(_products(), seed=2).trials
    ]
    codes = Counter((trial.code, trial.product) for trial in plan.trials)
    for product in ("listerine", "kleenex", "purell"):
        assert codes[("P1", product)] == codes[("P2", product)] == 4
        assert codes[("Q3", product)] == codes[("Q4", product)] == 3
        assert codes[("P5", product)] == 3
    assert codes[("S1", "water-case")] == codes[("S2", "water-case")] == 2
    assert sum(1 for t in plan.trials if t.category == "reach_negative") == 12
    assert sum(1 for t in plan.trials if t.category == "gesture_negative") == 6
    _replay_shelf(plan)
    for seed in range(40):
        _replay_shelf(trials.build_plan(_products(), seed=seed))


def test_the_plan_counts_a_sealed_case_in_its_inner_units_and_times_every_slot() -> None:
    plan = trials.build_plan(_products(), seed=3)
    sealed = [a for t in plan.trials for a in t.actions if t.category == "sealed"]
    assert {a.quantity for a in sealed} == {24}
    p5 = next(t for t in plan.trials if t.code == "P5")
    assert [a.offset_s for a in p5.actions] == [0, 12]
    assert p5.follow_up.startswith("Put the")
    starts = [t.start_s for t in plan.trials]
    assert starts == sorted(starts)
    assert all(b - a >= 35 for a, b in zip(starts, starts[1:], strict=False))
    actions = sum(len(t.actions) for t in plan.trials)
    assert plan.expected_reads == int(np.ceil(actions * 1.06 + 12 + 0.25 * 6))
    assert plan.expected_cost_usd == round(plan.expected_reads * 0.025, 2)
    lines = trials.plan_lines(plan)
    assert lines[1].startswith(f"about {plan.expected_reads} reads")


@pytest.mark.parametrize(
    ("rows", "message"),
    [
        ([{"key": "listerine", "inventory_item_id": LISTERINE, "on_shelf": 1}], "at least two"),
        ([{"key": "Listerine 1L", "inventory_item_id": LISTERINE, "on_shelf": 3}], "slug"),
        (
            [
                {"key": "a", "inventory_item_id": LISTERINE, "on_shelf": 3},
                {"key": "b", "inventory_item_id": LISTERINE, "on_shelf": 3},
            ],
            "own room item",
        ),
        (
            [{"key": "case", "inventory_item_id": WATER, "on_shelf": 0, "case_units": 12}],
            "not a sealed case",
        ),
        ([{"key": "a", "inventory_item_id": "not-a-uuid", "on_shelf": 3}], "UUID"),
    ],
)
def test_products_refuse_what_the_plan_cannot_run(rows: list[Any], message: str) -> None:
    with pytest.raises(ValueError, match=message):
        Products.model_validate({"camera_id": CAMERA, "products": rows})


class FakeClock:
    def __init__(self) -> None:
        self.at = T0
        self.said: list[tuple[float, str]] = []

    def now(self) -> datetime:
        return self.at

    def sleep(self, seconds: float) -> None:
        self.at += timedelta(seconds=seconds)

    def say(self, line: str) -> None:
        self.said.append(((self.at - T0).total_seconds(), line))


def _small_plan(**counts: int) -> Plan:
    repeats = Repeats(
        takes=counts.get("takes", 1),
        two_package=counts.get("two_package", 0),
        take_and_return=counts.get("take_and_return", 0),
        sealed=counts.get("sealed", 0),
        negatives=counts.get("negatives", 0),
    )
    products = Products.model_validate(
        {
            "camera_id": CAMERA,
            "products": [{"key": "listerine", "inventory_item_id": LISTERINE, "on_shelf": 4}],
        }
    )
    return trials.build_plan(products, seed=1, repeats=repeats)


def test_the_runner_says_each_trial_early_and_records_its_cue() -> None:
    plan = _small_plan(takes=1, take_and_return=1)
    clock = FakeClock()
    log = trials.run_trials(plan, now=clock.now, sleep=clock.sleep, say=clock.say)
    assert [c.number for c in log.cues] == [t.number for t in plan.trials]
    for trial, cue in zip(plan.trials, log.cues, strict=True):
        assert (cue.at - T0).total_seconds() == trials.ANNOUNCE_S + trial.start_s
    first = plan.trials[0]
    assert clock.said[0] == (
        first.start_s,
        f"Trial 1/{len(plan.trials)} in 5 s: {first.instruction}",
    )
    assert clock.said[1] == (first.start_s + 5, "Now.")
    p5 = next(t for t in plan.trials if t.code == "P5")
    assert (p5.start_s + 5 + 12, p5.follow_up) in clock.said
    assert clock.said[-1][1].startswith("Done.")
    assert log.camera_id == CAMERA
    assert RunLog.model_validate_json(log.model_dump_json(by_alias=True)) == log


def _reading_id(seed: str) -> str:
    return str(uuid.uuid5(uuid.NAMESPACE_URL, seed))


def _row(at: datetime, **fields: Any) -> dict[str, Any]:
    row: dict[str, Any] = {
        "id": fields.pop("id", _reading_id(f"r-{at.timestamp()}")),
        "captured_at": at.isoformat(),
        "created_at": (at + timedelta(seconds=fields.pop("latency", 14))).isoformat(),
        "status": fields.pop("status", "needs_review"),
        "contract": "semantic-v1",
        "event_type": "product_change",
    }
    row.update(fields)
    return row


def _counted(
    at: datetime,
    *,
    item: str | None = LISTERINE,
    direction: str = "taken",
    quantity: int = 1,
    before: int | None = 4,
    reason: str = "survived",
    **fields: Any,
) -> dict[str, Any]:
    after = None if before is None else before + (-quantity if direction == "taken" else quantity)
    return _row(
        at,
        direction=direction,
        quantity=quantity,
        evidence_kind="individual",
        evidence_packages_moved=quantity,
        evidence_units_per_package=1,
        evidence_before=before,
        evidence_after=after,
        suggested_item_id=item,
        suggestion_reason=reason,
        review_reason=fields.pop("review_reason", "semantic_policy_not_accepted"),
        **fields,
    )


def test_a_reading_with_label_text_is_refused_and_rows_files_are_read() -> None:
    row = _counted(T0)
    assert len(trials.read_readings(json.dumps({"rows": [row]}))) == 1
    with pytest.raises(ValueError, match="subject"):
        trials.read_readings(json.dumps([{**row, "subject": "Listerine Cool Mint"}]))
    with pytest.raises(ValueError, match="label_text"):
        trials.read_readings(json.dumps([{**row, "label_text": "24 pack"}]))


def _run_for(plan: Plan, *, offset_s: float = 0.0) -> RunLog:
    return RunLog.model_validate(
        {
            "schema": trials.RUN_SCHEMA,
            "camera_id": plan.camera_id,
            "started_at": T0,
            "cues": [
                {"number": t.number, "at": T0 + timedelta(seconds=5 + t.start_s + offset_s)}
                for t in plan.trials
            ],
        }
    )


def _cue(plan: Plan, run: RunLog, code: str, nth: int = 0) -> tuple[Any, datetime]:
    trial = [t for t in plan.trials if t.code == code][nth]
    cue = next(c.at for c in run.cues if c.number == trial.number)
    return trial, cue


def _score(plan: Plan, run: RunLog, rows: list[dict[str, Any]], **kwargs: Any) -> dict[str, Any]:
    return trials.score(plan, run, trials.read_readings(json.dumps(rows)), **kwargs)


def test_a_right_counted_take_would_update_by_itself_and_a_wrong_row_never_does() -> None:
    plan = _small_plan(takes=1)
    run = _run_for(plan)
    take, take_at = _cue(plan, run, "P1")
    back, back_at = _cue(plan, run, "P2")
    rows = [
        _counted(take_at + timedelta(seconds=2), before=take.actions[0].before),
        _counted(
            back_at + timedelta(seconds=2),
            item=OTHER,
            direction="added",
            before=back.actions[0].before,
        ),
    ]
    result = _score(plan, run, rows)
    first, second = result["per_action"]
    assert (first["bucket"], first["automatic"], first["before_check"]) == (
        "one_tap_correct",
        True,
        "before_agrees",
    )
    assert first["latency_s"] == 16.0
    assert (second["bucket"], second["wrong"], second["automatic"]) == (
        "one_tap_wrong",
        ["item"],
        False,
    )
    assert result["automatic"] == 1
    assert result["gates"]["no_wrong_one_tap"] == "fail"
    assert result["held_reasons"] == {"semantic_policy_not_accepted": 2}
    lines = trials.score_lines(result)
    assert lines[0].startswith("verdict: fail (insufficient evidence: 2 actions reached")
    assert lines[1].startswith("1/2 actions would have updated with no tap")


def test_misses_questions_duplicates_asked_counts_and_refused_evidence() -> None:
    plan = _small_plan(takes=3)
    run = _run_for(plan)
    cues = [next(c.at for c in run.cues if c.number == t.number) for t in plan.trials]
    actions = [t.actions[0] for t in plan.trials]

    def at(i: int) -> datetime:
        return cues[i] + timedelta(seconds=2)

    def direction(i: int) -> str:
        return "taken" if actions[i].direction == "removed" else "added"

    rows = [
        # 0: nothing arrives (silent miss)
        _row(at(1), event_type="unresolved_activity", contract="text-v1"),  # 1: question
        _counted(at(2), direction=direction(2), before=actions[2].before, id=_reading_id("d1")),
        _counted(
            at(2) + timedelta(seconds=1), direction=direction(2), id=_reading_id("d2")
        ),  # 2: duplicate
        _row(
            at(3),
            direction=direction(3),
            quantity=1,
            suggested_item_id=LISTERINE,
            suggestion_reason="survived",
        ),  # 3: no evidence: the count is asked
        _counted(
            at(4),
            direction=direction(4),
            before=actions[4].before,
            review_reason="semantic_evidence_invalid",
        ),  # 4: evidence refused
        _counted(at(5), direction=direction(5), item=None, reason="unit_mismatch"),  # 5: pick
    ]
    result = _score(plan, run, rows)
    buckets = [a["bucket"] for a in result["per_action"]]
    assert buckets == [
        "silent_miss",
        "question",
        "duplicate",
        "count_asked",
        "evidence_refused",
        "needs_a_pick",
    ]
    quantity = [a["quantity_bucket"] for a in result["per_action"]]
    assert quantity[3] == "quantity_asked" and quantity[4] == "quantity_refused"
    assert result["per_action"][4]["before_check"] == "before_unchecked"
    assert result["per_action"][0]["latency_s"] is None
    assert result["automatic"] == 0


def test_a_movement_on_a_no_change_trial_is_a_phantom_and_fails_the_gate() -> None:
    plan = _small_plan(takes=1, negatives=1)
    run = _run_for(plan)
    _, n7_at = _cue(plan, run, "N7")
    _, n2_at = _cue(plan, run, "N2")
    rows = [
        _counted(n7_at + timedelta(seconds=3)),
        _row(n2_at + timedelta(seconds=3), event_type="unresolved_activity", contract="text-v1"),
    ]
    result = _score(plan, run, rows)
    assert result["no_change_trials"] == 6
    assert (result["false_cards"], result["phantom_movements"]) == (2, 1)
    assert result["gates"]["no_phantom_movement"] == "fail"
    by_code = {n["code"]: n for n in result["per_no_change_trial"]}
    assert by_code["N7"]["by_type"] == {"one_tap": 1}
    assert by_code["N2"]["by_type"] == {"question": 1}


def test_automatic_writes_are_judged_against_the_shelf_and_outside_reads_are_counted() -> None:
    plan = _small_plan(takes=1, negatives=1)
    run = _run_for(plan)
    take, take_at = _cue(plan, run, "P1")
    back, back_at = _cue(plan, run, "P2")
    _, n5_at = _cue(plan, run, "N5")
    rows = [
        _counted(
            take_at,
            status="approved",
            acceptance="autonomous",
            applied_item_id=LISTERINE,
            applied_delta=-1,
            review_reason=None,
            before=take.actions[0].before,
        ),
        # An automatic +2 for a one-package put-back is a wrong write.
        _counted(
            back_at,
            direction="added",
            quantity=2,
            status="approved",
            acceptance="autonomous",
            applied_item_id=LISTERINE,
            applied_delta=2,
            review_reason=None,
            before=back.actions[0].before,
        ),
        _counted(
            n5_at,
            status="approved",
            acceptance="autonomous",
            applied_item_id=LISTERINE,
            applied_delta=-1,
            review_reason=None,
        ),
        _counted(T0 - timedelta(minutes=5)),
    ]
    result = _score(plan, run, rows)
    assert (result["applied_right"], result["applied_wrong"]) == (1, 2)
    assert result["approved_by_person"] == 0
    assert result["gates"]["no_wrong_automatic_write"] == "fail"
    assert result["readings_outside_trials"] == 1
    assert result["per_action"][0]["held_reason"] is None
    assert result["estimated_cost_usd"] == round(4 * 0.025, 2)


def test_a_take_and_return_splits_its_readings_by_time_and_exclusions_drop_a_trial() -> None:
    plan = _small_plan(takes=1, take_and_return=1)
    run = _run_for(plan)
    p5, p5_at = _cue(plan, run, "P5")
    first, second = p5.actions
    rows = [
        _counted(p5_at + timedelta(seconds=2), before=first.before),
        _counted(p5_at + timedelta(seconds=13), direction="added", before=second.before),
    ]
    result = _score(plan, run, rows)
    p5_actions = [a for a in result["per_action"] if a["code"] == "P5"]
    assert [a["bucket"] for a in p5_actions] == ["one_tap_correct", "one_tap_correct"]
    assert [a["before_check"] for a in p5_actions] == ["before_agrees", "before_agrees"]
    dropped = _score(plan, run, rows, excluded=[p5.number])
    assert all(a["code"] != "P5" for a in dropped["per_action"])
    assert dropped["readings_outside_trials"] == 0  # its window still claims its reads
    assert dropped["excluded_trials"] == [p5.number]


def test_a_sealed_case_is_right_only_with_its_inner_count() -> None:
    products = Products.model_validate(
        {
            "camera_id": CAMERA,
            "products": [
                {"key": "listerine", "inventory_item_id": LISTERINE, "on_shelf": 4},
                {"key": "water-case", "inventory_item_id": WATER, "on_shelf": 0, "case_units": 24},
            ],
        }
    )
    plan = trials.build_plan(
        products,
        seed=1,
        repeats=Repeats(takes=0, two_package=0, take_and_return=0, sealed=1, negatives=0),
    )
    run = _run_for(plan)
    _, s1_at = _cue(plan, run, "S1")
    _, s2_at = _cue(plan, run, "S2")
    rows = [
        # Counted as one package: a one tap that would write +1, not +24.
        _counted(s1_at, item=WATER, direction="added", quantity=1, before=0),
        # No evidence: the card asks the count, which is right for an unprinted case.
        _row(
            s2_at,
            direction="taken",
            quantity=1,
            suggested_item_id=WATER,
            suggestion_reason="survived",
        ),
    ]
    result = _score(plan, run, rows)
    s1, s2 = [a for a in result["per_action"] if a["category"] == "sealed"]
    assert (s1["bucket"], s1["wrong"], s1["quantity"]) == ("one_tap_wrong", ["quantity"], 24)
    assert s2["bucket"] == "count_asked"
    assert result["gates"]["no_sealed_case_one_tap_wrong"] == "fail"


def test_the_score_refuses_another_cameras_run() -> None:
    plan = _small_plan(takes=1)
    run = RunLog.model_validate(
        {"schema": trials.RUN_SCHEMA, "camera_id": OTHER, "started_at": T0, "cues": []}
    )
    with pytest.raises(ValueError, match="another camera"):
        trials.score(plan, run, [])


def _picture(path: Path, level: int, *, sharp: bool) -> None:
    rng = np.random.default_rng(level)
    texture = rng.integers(-40, 40, size=(120, 160)).astype(np.int16)
    if not sharp:
        texture = cv2.GaussianBlur(texture.astype(np.float32), (31, 31), 12).astype(np.int16)
    grey = np.clip(level + texture, 0, 255).astype(np.uint8)
    path.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(path), cv2.cvtColor(grey, cv2.COLOR_GRAY2BGR))


def test_camera_check_reads_the_stream_area_and_light_without_echoing_addresses(
    tmp_path: Path,
) -> None:
    lines = [
        f"2026-10-23 10:00:00,000 INFO agent.inference.pipeline camera trigger window: "
        f"camera_id={CAMERA} captured_at=x window_s=60.0 width=2304 height=1296 frames=297 "
        "at 192.168.1.20",
        f"2026-10-23 10:01:00,000 INFO agent.inference.pipeline camera trigger window: "
        f"camera_id={OTHER} captured_at=x window_s=60.0 width=640 height=360 frames=297",
    ]
    connected = [
        {
            "camera_id": CAMERA,
            "rtsp_path": "/stream1?user=secret",
            "ip": "192.168.1.20",
            "monitoring_box": {"x": 0.5, "y": 0.4, "width": 0.1835, "height": 0.321},
        }
    ]
    evidence = tmp_path / "evidence"
    _picture(evidence / "reading-a" / "0.before.jpg", 70, sharp=False)
    _picture(evidence / "reading-a" / "0.after.jpg", 70, sharp=False)
    result = trials.camera_check(
        CAMERA.upper(), log_lines=lines, connected=connected, evidence_dir=evidence
    )
    assert result["stream_size"] == "2304x1296"
    assert result["stream_sizes"] == {"2304x1296": 1}
    assert result["pixels"] == {
        "area_width": 423,
        "area_height": 416,
        "crop_width": 846,
        "crop_height": 832,
        "sent_width": 768,
        "sent_height": 756,
    }
    assert {row["view"] for row in result["clip_views"]} == {"0.before", "0.after"}
    assert any("too dark" in line for line in result["advice"])
    assert any("median sharpness" in line for line in result["advice"])
    rendered = json.dumps(result)
    for leak in ("192.168.", "secret", "stream1", "rtsp"):
        assert leak not in rendered
    bright = tmp_path / "bright"
    _picture(bright / "reading-b" / "0.after.jpg", 130, sharp=True)
    clean = trials.camera_check(CAMERA, log_lines=lines, connected=connected, evidence_dir=bright)
    assert clean["advice"] == []
    assert clean["clip_views"][0]["sharpness"] > result["clip_views"][0]["sharpness"]


def test_camera_check_says_what_is_missing() -> None:
    result = trials.camera_check(CAMERA, log_lines=[], connected=[], evidence_dir=None)
    assert result["stream_size"] is None and result["pixels"] is None
    assert result["advice"] == [
        "no trigger window for this camera in the Helper log: is it watching?",
        "no clip views on this computer yet: take one item and check again",
    ]
    small = trials.camera_check(
        CAMERA,
        log_lines=[f"camera trigger window: camera_id={CAMERA} width=640 height=360"],
        connected=[{"camera_id": CAMERA, "monitoring_box": {"width": 0.3, "height": 0.3}}],
        evidence_dir=None,
    )
    assert any("640x360" in line for line in small["advice"])
    assert any("move the camera closer" in line for line in small["advice"])


def test_the_command_line_plans_scores_and_keeps_outputs_out_of_the_repo(
    tmp_path: Path,
) -> None:
    products_path = tmp_path / "products.json"
    products_path.write_text(_products(sealed=False).model_dump_json(), encoding="utf-8")
    plan_path = tmp_path / "plan.json"
    said: list[str] = []
    assert (
        trials.main(
            ["plan", "--products", str(products_path), "--seed", "4", "--output", str(plan_path)],
            say=said.append,
        )
        == 0
    )
    plan = Plan.model_validate_json(plan_path.read_text(encoding="utf-8"))
    assert said[0].startswith(f"{len(plan.trials)} trials")
    with pytest.raises(SystemExit):
        trials.main(
            ["plan", "--products", str(products_path), "--seed", "4", "--output", str(plan_path)],
            say=said.append,
        )  # never overwritten
    inside = Path(trials.__file__).resolve().parent / "plan.json"
    with pytest.raises(SystemExit):
        trials.main(
            ["plan", "--products", str(products_path), "--seed", "4", "--output", str(inside)],
            say=said.append,
        )
    assert not inside.exists()
    run = _run_for(plan)
    run_path = tmp_path / "run.json"
    run_path.write_text(run.model_dump_json(by_alias=True), encoding="utf-8")
    take, take_at = _cue(plan, run, "P1")
    readings_path = tmp_path / "readings.json"
    item = next(p.inventory_item_id for p in plan.products if p.key == take.product)
    readings_path.write_text(
        json.dumps([_counted(take_at, item=item, before=take.actions[0].before)]), encoding="utf-8"
    )
    score_path = tmp_path / "score.json"
    said.clear()
    assert (
        trials.main(
            [
                "score",
                "--plan",
                str(plan_path),
                "--run",
                str(run_path),
                "--readings",
                str(readings_path),
                "--output",
                str(score_path),
            ],
            say=said.append,
        )
        == 0
    )
    result = json.loads(score_path.read_text(encoding="utf-8"))
    assert result["automatic"] == 1 and result["schema"] == trials.SCORE_SCHEMA
    # Two actions cannot prove a clean run: the gates say so instead of passing.
    assert any(line.startswith("gate no_phantom_movement: insufficient") for line in said)
    said.clear()
    assert (
        trials.main(
            [
                "export-sql",
                "--camera-id",
                CAMERA,
                "--since",
                "2026-10-23T15:00:00Z",
                "--until",
                "2026-10-23T16:00:00Z",
            ],
            say=said.append,
        )
        == 0
    )
    assert said[0].startswith("-- S11.")


def _script(**changes: Any) -> dict[str, Any]:
    script: dict[str, Any] = {
        "camera_id": CAMERA,
        "every_s": 30,
        "first_at_s": 30,
        "products": [
            {"key": "a", "inventory_item_id": LISTERINE, "on_shelf": 4},
            {"key": "x", "inventory_item_id": None, "on_shelf": 0, "off_list": True},
        ],
        "trials": [
            {
                "number": 1,
                "code": "P1",
                "category": "positive",
                "instruction": "Take 1 A",
                "product": "a",
                "actions": [{"product": "a", "direction": "removed"}],
            },
            {
                "number": 2,
                "code": "P10",
                "category": "positive",
                "instruction": "Put X on",
                "product": "x",
                "actions": [{"product": "x", "direction": "added"}],
            },
            {
                "number": 3,
                "code": "P10",
                "category": "positive",
                "instruction": "Take X off",
                "product": "x",
                "actions": [{"product": "x", "direction": "removed"}],
            },
            {"number": 4, "code": "N7", "category": "reach_negative", "instruction": "Empty"},
            {
                "number": 5,
                "code": "FP",
                "category": "positive",
                "instruction": "A then A back",
                "actions": [
                    {"product": "a", "direction": "added"},
                    {"product": "a", "direction": "removed", "offset_s": 4},
                ],
            },
        ],
    }
    script.update(changes)
    return script


def test_a_fixed_script_runs_on_a_stopwatch_and_an_off_list_product_has_no_target() -> None:
    plan = trials.plan_from_script(trials.Script.model_validate(_script()))
    assert [t.start_s for t in plan.trials] == [30, 60, 90, 120, 150]
    assert [a.before for t in plan.trials for a in t.actions] == [4, 0, 1, 3, 4]
    run = trials.clock_run(plan, T0)
    assert [c.at for c in run.cues] == [T0 + timedelta(seconds=30 * n) for n in range(1, 6)]
    rows = [
        _counted(T0 + timedelta(seconds=32), before=4),
        # The off-list product offered as an add: no listed item, so a pick.
        _counted(
            T0 + timedelta(seconds=62), item=None, reason="not_matched", direction="added", before=0
        ),
        # Matched to a listed item: wrong, whatever the count.
        _counted(T0 + timedelta(seconds=92), before=1),
    ]
    result = _score(plan, run, rows)
    assert [a["bucket"] for a in result["per_action"]] == [
        "one_tap_correct",
        "needs_a_pick",
        "one_tap_wrong",
        "silent_miss",
        "silent_miss",
    ]
    assert result["per_action"][2]["wrong"] == ["item"]
    with pytest.raises(ValueError, match="offset"):
        trials.clock_run(plan, T0.replace(tzinfo=None))


@pytest.mark.parametrize(
    ("change", "message"),
    [
        (
            {
                "trials": [
                    {
                        "number": 1,
                        "code": "P1",
                        "category": "positive",
                        "instruction": "x",
                        "actions": [{"product": "zz", "direction": "removed"}],
                    }
                ]
            },
            "unknown product",
        ),
        (
            {
                "trials": [
                    {
                        "number": 1,
                        "code": "Q3",
                        "category": "quantity",
                        "instruction": "x",
                        "actions": [{"product": "a", "direction": "removed", "quantity": 5}],
                    }
                ]
            },
            "more a than is shelved",
        ),
        (
            {
                "trials": [
                    {"number": 2, "code": "N7", "category": "reach_negative", "instruction": "x"},
                    {"number": 1, "code": "N7", "category": "reach_negative", "instruction": "x"},
                ]
            },
            "distinct numbers",
        ),
    ],
)
def test_a_script_refuses_trials_it_cannot_score(change: dict[str, Any], message: str) -> None:
    with pytest.raises(ValueError, match=message):
        trials.plan_from_script(trials.Script.model_validate(_script(**change)))


def test_an_off_list_product_never_carries_a_room_item() -> None:
    with pytest.raises(ValueError, match="off-list"):
        Products.model_validate(
            {
                "camera_id": CAMERA,
                "products": [
                    {"key": "a", "inventory_item_id": LISTERINE, "on_shelf": 4},
                    {"key": "x", "inventory_item_id": KLEENEX, "on_shelf": 0, "off_list": True},
                ],
            }
        )
    plan = trials.build_plan(
        Products.model_validate(
            {
                "camera_id": CAMERA,
                "products": [
                    {"key": "a", "inventory_item_id": LISTERINE, "on_shelf": 4},
                    {"key": "x", "inventory_item_id": None, "on_shelf": 0, "off_list": True},
                ],
            }
        ),
        seed=1,
    )
    assert all(t.product != "x" for t in plan.trials)  # the seeded plan leaves it alone


def test_the_command_line_turns_a_script_and_a_start_time_into_a_plan_and_run(
    tmp_path: Path,
) -> None:
    script = tmp_path / "script.json"
    script.write_text(json.dumps(_script()), encoding="utf-8")
    plan_path, run_path = tmp_path / "plan.json", tmp_path / "run.json"
    said: list[str] = []
    assert (
        trials.main(
            ["from-script", "--script", str(script), "--output", str(plan_path)], say=said.append
        )
        == 0
    )
    assert said[0].startswith("5 trials")
    assert (
        trials.main(
            [
                "clock-run",
                "--plan",
                str(plan_path),
                "--start",
                "2026-10-23T00:40:00-04:00",
                "--output",
                str(run_path),
            ]
        )
        == 0
    )
    run = RunLog.model_validate_json(run_path.read_text(encoding="utf-8"))
    assert run.cues[0].at == datetime(2026, 10, 23, 4, 40, 30, tzinfo=UTC)


# --- Review fixes: real export rows, two-reach trials, automatic writes, empty runs ----


def test_postgres_timestamp_text_reads_as_iso() -> None:
    row = _counted(T0)
    row["captured_at"] = "2026-10-23 15:00:00.123456+00"
    row["created_at"] = "2026-10-23 11:00:14-04"
    [reading] = trials.read_readings(json.dumps([row]))
    assert reading.captured_at == T0 + timedelta(microseconds=123456)
    assert reading.created_at == T0 + timedelta(seconds=14)
    with pytest.raises(ValueError, match="offset"):
        trials.read_readings(json.dumps([{**row, "captured_at": "2026-10-23 15:00:00"}]))


def test_s11_returns_iso_times_and_automatic_receipts_only() -> None:
    sql = trials.EXPORT_SQL_TEMPLATE
    assert "to_json(captured_at) #>> '{}' as captured_at" in sql
    assert "to_json(created_at) #>> '{}' as created_at" in sql
    assert sql.endswith("order by r.captured_at;")
    # The acceptance column itself, then the applied item and the applied quantity.
    assert sql.count("acceptance in ('autonomous', 'autonomous_drift', 'policy')") == 3


@pytest.mark.parametrize(
    "field, value",
    [
        ("status", "approved_by_person"),
        ("contract", "semantic-v2"),
        ("event_type", "something_else"),
        ("review_reason", "a reason S11 never returns"),
        ("evidence_kind", "case"),
        ("suggestion_reason", "Listerine"),
        ("acceptance", "reviewed"),
        ("id", "r-1"),
        ("suggested_item_id", "ABCDEF12-1111-4111-8111-111111111111"),
        ("applied_item_id", "not-a-uuid"),
        ("agent_request_id", "x" * 101),
    ],
)
def test_a_row_s11_could_not_return_is_refused(field: str, value: str) -> None:
    with pytest.raises(ValueError, match=field):
        trials.read_readings(json.dumps([{**_counted(T0), field: value}]))


def test_two_reaches_seconds_apart_are_matched_by_direction_then_order() -> None:
    plan = trials.plan_from_script(trials.Script.model_validate(_script()))
    run = trials.clock_run(plan, T0)
    two = next(t for t in plan.trials if len(t.actions) == 2)
    cue = next(c.at for c in run.cues if c.number == two.number)
    first, second = two.actions
    # Both readings are stamped after the second reach's own time, as exits are.
    late = [
        cue + timedelta(seconds=second.offset_s + 1.5),
        cue + timedelta(seconds=second.offset_s + 2.5),
    ]

    def reading(action: trials.Action, at: datetime) -> dict[str, Any]:
        product = next(p for p in plan.products if p.key == action.product)
        return _counted(
            at,
            item=product.inventory_item_id,
            direction="taken" if action.direction == "removed" else "added",
            quantity=action.quantity,
            before=action.before,
        )

    rows = [reading(first, late[0]), reading(second, late[1])]
    result = trials.score(plan, run, trials.read_readings(json.dumps(rows)))
    mine = [a for a in result["per_action"] if a["trial"] == two.number]
    assert [a["bucket"] for a in mine] == ["one_tap_correct", "one_tap_correct"]


def test_two_takes_seconds_apart_take_their_readings_in_time_order() -> None:
    script = _script(
        products=[
            {"key": "a", "inventory_item_id": LISTERINE, "on_shelf": 4},
            {"key": "b", "inventory_item_id": KLEENEX, "on_shelf": 3},
        ],
        trials=[
            {
                "number": 1,
                "code": "Q9",
                "category": "positive",
                "instruction": "Take 1 A, then 1 B",
                "actions": [
                    {"product": "a", "direction": "removed"},
                    {"product": "b", "direction": "removed", "offset_s": 4},
                ],
            }
        ],
    )
    plan = trials.plan_from_script(trials.Script.model_validate(script))
    run = trials.clock_run(plan, T0)
    [trial] = plan.trials
    cue = run.cues[0].at
    take_a, take_b = trial.actions
    # Both stamped nearest B's own time: by time alone, A would look missed.
    rows = [
        _counted(cue + timedelta(seconds=5), item=LISTERINE, before=take_a.before),
        _counted(cue + timedelta(seconds=6.5), item=KLEENEX, before=take_b.before),
    ]
    result = _score(plan, run, rows)
    assert [(a["product"], a["bucket"]) for a in result["per_action"]] == [
        ("a", "one_tap_correct"),
        ("b", "one_tap_correct"),
    ]


def test_a_take_and_return_goes_by_direction_even_when_its_times_cross() -> None:
    plan = _small_plan(takes=1, take_and_return=1)
    run = _run_for(plan)
    p5, p5_at = _cue(plan, run, "P5")
    first, second = p5.actions
    # The return's reading is stamped nearer the take's time than its own.
    rows = [
        _counted(p5_at + timedelta(seconds=1), before=first.before),
        _counted(p5_at + timedelta(seconds=4), direction="added", before=second.before),
    ]
    result = _score(plan, run, rows)
    p5_actions = [a for a in result["per_action"] if a["code"] == "P5"]
    assert [a["bucket"] for a in p5_actions] == ["one_tap_correct", "one_tap_correct"]


def test_a_persons_approval_is_never_an_automatic_write() -> None:
    plan = _small_plan(takes=1, negatives=1)
    run = _run_for(plan)
    take, take_at = _cue(plan, run, "P1")
    _, n5_at = _cue(plan, run, "N5")
    rows = [
        # Approved in Review with the wrong count: a tap, not an automatic write.
        _counted(take_at, status="approved", before=take.actions[0].before, quantity=2),
        _counted(n5_at, status="approved", review_reason=None),
    ]
    result = _score(plan, run, rows)
    assert (result["applied_right"], result["applied_wrong"]) == (0, 0)
    assert result["approved_by_person"] == 2
    assert result["gates"]["no_wrong_automatic_write"] != "fail"


def test_nothing_read_is_insufficient_and_fails_the_read_share() -> None:
    plan = _small_plan(takes=1, negatives=1)
    result = trials.score(plan, _run_for(plan), [])
    assert result["evidence"] == "insufficient"
    assert result["insufficient_because"][0] == "no readings"
    assert result["gates"] == {
        "no_wrong_one_tap": "insufficient",
        "no_phantom_movement": "insufficient",
        "no_wrong_automatic_write": "insufficient",
        "no_sealed_case_one_tap_wrong": "not_run",
        "read_share": "fail",
    }
    assert result["verdict"] == "fail"
    assert "gate read_share: FAIL" in trials.score_lines(result)


def test_enough_right_one_taps_pass_and_the_bar_is_adjustable() -> None:
    plan = _small_plan(takes=6)
    run = _run_for(plan)
    rows = []
    for trial in plan.trials:
        cue = next(c.at for c in run.cues if c.number == trial.number)
        action = trial.actions[0]
        rows.append(
            _counted(
                cue + timedelta(seconds=3),
                direction="taken" if action.direction == "removed" else "added",
                before=action.before,
            )
        )
    readings = trials.read_readings(json.dumps(rows))
    result = trials.score(plan, run, readings)
    assert result["movement_actions"] == 12
    assert (result["evidence"], result["read_share"]) == ("sufficient", 1.0)
    assert result["gates"]["no_wrong_one_tap"] == "pass"
    assert result["gates"]["no_phantom_movement"] == "not_run"
    assert result["verdict"] == "pass"
    missing = trials.score(plan, run, readings[:9])
    assert missing["read_share"] == 0.75
    assert missing["gates"]["read_share"] == "fail"
    lenient = trials.score(plan, run, readings[:9], min_read_share=0.7)
    assert lenient["gates"]["read_share"] == "pass"
    # Nine actions reached a movement card, under MIN_MOVEMENT_ACTIONS: not yet proof.
    assert (lenient["movement_actions"], lenient["verdict"]) == (9, "insufficient")


def test_cost_lines_say_they_are_estimates() -> None:
    plan = _small_plan(takes=1)
    assert "estimated cost" in trials.plan_lines(plan)[1]
    assert "an estimate, not a bill" in trials.plan_lines(plan)[1]
    result = trials.score(plan, _run_for(plan), [])
    assert any("an estimate, not a bill" in line for line in trials.score_lines(result))

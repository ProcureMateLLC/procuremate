"""The reach judge's trainer and its go/no-go gates (plan section 3).

Synthetic only: tables of made-up numbers, and data roots of a few bytes per
"recording". Nothing here reads footage, the committed labels or the private data root.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import replace
from datetime import date
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from scripts import dataset_registry as registry
from scripts import reach_features
from scripts import reach_judge as judge
from scripts.event_labels import Detected, LabelledEvent
from scripts.reach_judge import Candidate, ClipActions, SessionInfo, Table
from scripts.reviewer_scorecard import OUTCOMES_SCHEMA
from scripts.source_pins import file_sha
from scripts.trigger_taxonomy import CAUSES

INSTALLS = ("install-a", "install-b", "install-c", "install-d")
SIX = (*INSTALLS, "install-e", "install-f")
GATES = ("G1", "G2", "G3", "G4", "G5", "G6", "G7")
TODAY = date(2026, 10, 10)
HAND = (0.4, 0.4, 0.1, 0.1)
REPO = Path(__file__).resolve().parents[2]
PREREGISTRATION = REPO / "fixtures" / "camera" / "reach-judge-preregistration.md"
TRAINING = ("local_eval", "numeric_features", "training")
INPUTS: dict[str, Any] = {
    "feature_logs": [
        {"candidates_sha256": "1" * 64, "meta_sha256": "2" * 64, "labels_sha256": "3" * 64}
    ],
    "labels": ["3" * 64],
    "truth": [{"sha256": "4" * 64, "labels_v2_sha256": None}],
}


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def _x(score: float, *, depth: float = 0.5) -> tuple[float, ...]:
    """COMPACT_8 values: everything ordinary but the palm score, which carries the label."""
    values = {
        "peak_depth": depth,
        "dur": 1.0,
        "lens_frac": 0.0,
        "depth_auc": depth * 0.5,
        "palm_len_ratio_mean": 0.8,
        "box_h_rel_zone": 0.2,
        "score_mean": score,
        "x_range_rel": 0.3,
    }
    return tuple(values[name] for name in judge.FEATURES)


def _table(
    installs: tuple[str, ...] = INSTALLS,
    *,
    clips: int = 25,
    informative: bool = True,
    decoy: bool = False,
    placement: str = "close_shelf",
    seed: int = 7,
) -> Table:
    """Per clip: two reaches for stock (one each) and two empty windows. The hand rule
    keeps both reaches and the first empty window, a false candidate. Informative: the
    palm score tells a reach from an empty window; otherwise nothing does. Decoy: the
    rule's false window looks like a reach, so no judge of these numbers can drop it."""
    rng = np.random.default_rng(seed)
    candidates: list[Candidate] = []
    actions: list[ClipActions] = []
    sessions: list[SessionInfo] = []
    setup = "close_cabinet_wall" if placement == "close_shelf" else "far_kitchen"
    for install in installs:
        session = f"session-{install.removeprefix('install-')}"
        sessions.append(SessionInfo(session, install, "site-a", placement, ("reviewer_a",)))
        for index in range(clips):
            clip = f"{install}-{index:03d}"
            actions.append(ClipActions(session, install, clip, setup, 2))
            for window, covers in enumerate([(0,), (1,), (), ()]):
                looks_like_reach = bool(covers) or (decoy and window == 2)
                score = (0.85 if looks_like_reach else 0.45) if informative else 0.65
                noisy = np.array(_x(score)) + rng.normal(0.0, 0.05, len(judge.FEATURES))
                x = tuple(float(value) for value in noisy)
                kept = bool(covers) or window == 2
                candidates.append(Candidate(session, install, clip, setup, window, x, kept, covers))
    return Table(tuple(candidates), tuple(actions), tuple(sessions))


def _merge(*tables: Table) -> Table:
    return Table(
        tuple(c for t in tables for c in t.candidates),
        tuple(c for t in tables for c in t.clips),
        tuple(s for t in tables for s in t.sessions),
    )


def _dataset(table: Table, inputs: dict[str, Any] = INPUTS) -> judge.Dataset:
    return judge.Dataset(
        table=table,
        inputs=inputs,
        registry_sha256="0" * 64,
        evaluated_on=TODAY.isoformat(),
        refused=(),
    )


def _write_dataset(path: Path, table: Table) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(judge.dataset_document(_dataset(table))), encoding="utf-8")
    return path


def _consent(**changes: Any) -> dict[str, Any]:
    consent: dict[str, Any] = {
        "consent_ref": "consent-ref-1",
        "allowed_uses": list(TRAINING),
        "people_in_frame_confirmed": True,
        "retention_until": "2099-12-31",
        "excluded_sources": [],
    }
    consent.update(changes)
    return consent


def _registered(root: Path, table: Table) -> Path:
    """A registry holding a synthetic table's sessions and clips, with consent to train."""
    root.mkdir(parents=True, exist_ok=True)
    lines: list[str] = []
    for session in table.sessions:
        sources = [
            {
                "name": f"{clip.clip}.mp4",
                "clip": clip.clip,
                "sha256": _sha(clip.clip),
                "bytes": 10,
                "split": "dev",
            }
            for clip in table.clips
            if clip.session == session.session
        ]
        entry = registry.SessionEntry.model_validate(
            {
                "record": "session",
                "session": session.session,
                "session_sha256": "9" * 64,
                "registered_at": "2026-10-09T12:00:00Z",
                "group": session.session,
                "split": "dev",
                "labels_sha256": None,
                "sources": sources,
                "consent": _consent(),
                "origin": "synthetic",
            }
        )
        lines.append(json.dumps(entry.model_dump(mode="json")))
    path = root / "registry.jsonl"
    path.write_text("".join(line + "\n" for line in lines), encoding="utf-8")
    return path


def _refused(capsys: pytest.CaptureFixture[str], argv: list[str]) -> str:
    capsys.readouterr()
    with pytest.raises(SystemExit) as stopped:
        judge.main(argv)
    assert stopped.value.code == 2
    return " ".join(capsys.readouterr().err.split())


# --- Labels: a window and the stock actions it covers ------------------------------------


def _event(kind: str, contact: float) -> LabelledEvent:
    return LabelledEvent(kind, contact - 0.5, contact, contact + 0.5, "", HAND, None, None)


def test_a_window_is_positive_when_a_stock_contact_lies_within_one_second_of_it() -> None:
    assert judge.LABEL_SLACK_S == reach_features.LABEL_SLACK_S == 1.0
    events = [_event("touch_no_change", 3.5), _event("take", 8.5)]
    windows = [
        Detected(9.5, 10.0),  # the contact is exactly 1.0 s before entry: positive
        Detected(9.6, 10.0),  # 1.1 s before: negative
        Detected(7.0, 7.5),  # exactly 1.0 s after exit: positive
        Detected(6.9, 7.4),  # 1.1 s after: negative
        Detected(3.0, 4.0),  # a touch moves no stock: negative
    ]
    covers = judge.stock_covers(windows, events)
    # Indices count stock actions only: the take is the clip's first.
    assert covers == [(0,), (), (0,), (), ()]
    # One definition of a positive: the preregistered one.
    assert [bool(found) for found in covers] == reach_features.label_windows(windows, events)


# --- Fitting and leave-one-installation-out ----------------------------------------------


def test_standardizing_uses_the_training_folds_rows_only() -> None:
    table = _table()
    rows = [c for c in table.candidates if c.installation in ("install-a", "install-b")]
    model = judge.fit_model(rows)
    seen = np.array([c.x for c in rows if c.x is not None])
    assert np.allclose(model.means, seen.mean(axis=0))
    assert np.allclose(model.scales, seen.std(axis=0))
    assert model.trained_on == frozenset({"install-a", "install-b"})


def test_leave_one_installation_out_never_scores_an_installation_its_model_saw(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    table = _table()
    scored: list[tuple[frozenset[str], frozenset[str]]] = []
    real = judge.score_out_of_fold

    def spy(model: judge.Model, candidates: list[Candidate]) -> Any:
        scored.append((model.trained_on, frozenset(c.installation for c in candidates)))
        return real(model, candidates)

    monkeypatch.setattr(judge, "score_out_of_fold", spy)
    nested = judge.nested_evaluation(table)
    assert [fold.installation for fold in nested.folds] == list(INSTALLS)
    assert scored and all(not trained & held for trained, held in scored)
    # Each outer fold scores its installation with a model of all the others; each
    # inner fold, inside it, holds one more out.
    outer = sorted(next(iter(held)) for trained, held in scored if len(trained) == 3)
    assert outer == list(INSTALLS)
    assert all(len(trained) in (2, 3) and len(held) == 1 for trained, held in scored)
    # And the guard itself: a model never scores an installation it was trained on.
    model = judge.fit_model([c for c in table.candidates if c.installation != "install-a"])
    with pytest.raises(ValueError, match="trained on"):
        real(model, [c for c in table.candidates if c.installation == "install-b"])


def test_a_fold_with_only_one_kind_of_window_is_refused() -> None:
    reaches = [c for c in _table().candidates if c.positive]
    with pytest.raises(ValueError, match="both positive and negative"):
        judge.fit_model(reaches)


def test_nested_evaluation_needs_three_installations() -> None:
    with pytest.raises(ValueError, match="at least 3 installations"):
        judge.nested_evaluation(_table(INSTALLS[:2]))


def test_a_judge_that_can_tell_reaches_from_empty_windows_removes_the_false_candidates() -> None:
    nested = judge.nested_evaluation(_table())
    close = nested.close_shelf
    assert close is not None and nested.elsewhere is None
    assert close.installations == INSTALLS
    assert close.rule.false == 100 and close.rule.hits == 200
    assert close.judge.false == 0 and close.judge.hits == 200
    assert close.false_drop == 1.0 and (close.lost, close.gained) == (0, 0)
    assert close.delta_false == -100 and close.p_value == 1 / 16
    # Four installations cannot carry a 95% claim, however clear: 1 in 16 is over 2.5%.
    assert close.delta_false_ci95 is None
    assert nested.pooled == close
    six = judge.nested_evaluation(_table(SIX, clips=10)).close_shelf
    assert six is not None and six.p_value == 1 / 64
    assert six.delta_false_ci95 is not None
    low, high = six.delta_false_ci95
    assert low <= high < 0


def test_a_judge_with_nothing_to_learn_does_not_beat_the_rule() -> None:
    nested = judge.nested_evaluation(_table(SIX, clips=10, informative=False))
    assert judge.gate_g3(nested, _gain()).status == "FAIL"


def _scored(
    reaches: list[float], empty: list[float]
) -> tuple[list[Candidate], np.ndarray[Any, Any]]:
    found = [
        Candidate("s", "install-a", f"c{i:03d}", "close", 0, _x(0.5), True, (0,))
        for i in range(len(reaches))
    ]
    found += [
        Candidate("s", "install-a", f"c{i:03d}", "close", 1, _x(0.5), True, ())
        for i in range(len(empty))
    ]
    return found, np.array(reaches + empty)


def test_the_threshold_keeps_stock_hit_loss_within_half_of_g3s_bar() -> None:
    # Chosen with a margin, so that the held-out loss G3 tests is not a coin flip.
    assert judge.SELECTION_MAX_LOSS_PER_100 == 0.5 < judge.MAX_HIT_LOSS_PER_100 == 1.0
    # 98 reaches score high and 2 low; 10 empty windows sit between them, 5 below.
    candidates, scores = _scored([2.0] * 98 + [0.2] * 2, [1.0] * 10 + [0.1] * 5)
    # Over 200 actions, dropping the 10 would lose 2 hits: 1 per 100, over 0.5.
    threshold = judge.choose_threshold(candidates, scores, stock_actions=200)
    assert threshold == pytest.approx(0.15)
    kept = judge.counts(candidates, scores >= threshold, 200)
    assert (kept.false, kept.hits) == (10, 100)
    # Over 400 actions those 2 are 0.5 per 100: allowed, and all 15 go.
    threshold = judge.choose_threshold(candidates, scores, stock_actions=400)
    assert threshold == pytest.approx(1.5)
    kept = judge.counts(candidates, scores >= threshold, 400)
    assert (kept.false, kept.hits) == (0, 98)


def test_the_threshold_counts_every_hit_it_loses_never_the_net_change() -> None:
    # c098 is a reach the rule keeps that scores low; c099 one the rule misses that
    # scores high; ten empty windows the rule keeps sit between.
    candidates = [
        Candidate("s", "install-a", f"c{i:03d}", "close", 0, _x(0.5), i != 99, (0,))
        for i in range(100)
    ]
    candidates += [
        Candidate("s", "install-a", f"e{i:03d}", "close", 0, _x(0.5), True, ()) for i in range(10)
    ]
    scores = np.array([2.0] * 98 + [0.2, 2.0] + [1.0] * 10)
    # At 1.5 the judge gains c099 and loses c098: nothing net, yet a reviewer loses an
    # action the rule gave them. Over 100 actions that is 1 per 100: not allowed.
    threshold = judge.choose_threshold(candidates, scores, stock_actions=100)
    kept = scores >= threshold
    assert kept[98] and judge.counts(candidates, kept, 100).false == 10
    # Over 200 actions it is 0.5 per 100: allowed.
    threshold = judge.choose_threshold(candidates, scores, stock_actions=200)
    kept = scores >= threshold
    assert not kept[98] and judge.counts(candidates, kept, 200).false == 0


def test_a_fold_counts_the_stock_actions_lost_and_gained_apart() -> None:
    rows = [
        Candidate("s", "install-a", "c1", "close", window, _x(0.5), rule, covers)
        for window, (rule, covers) in enumerate([(True, (0,)), (False, (1,)), (True, ())])
    ]
    fold = judge.fold_of("install-a", 0.0, rows, [False, True, False], stock_actions=2)
    # One hit each, but not the same one: a swap, never "no loss".
    assert (fold.rule.hits, fold.judge.hits) == (1, 1)
    assert (fold.lost, fold.gained) == (1, 1)
    assert (fold.rule.false, fold.judge.false) == (1, 0)


# --- The exact test over installations -------------------------------------------------


def test_the_sign_flip_test_is_exact_and_needs_six_installations_for_95_percent() -> None:
    # Two installations: totals 4, 2, -2 and -4 under the flips; -2 or less is half.
    assert judge.sign_flip_p([-3, 1]) == 0.5
    assert judge.sign_flip_p([0, 0]) == 1.0
    # Three installations that all fell: 1 in 8 by chance, so never a 95% claim.
    assert judge.sign_flip_p([-1, -1, -1]) == 0.125
    assert judge.sign_flip_interval([-1, -1, -1]) is None
    assert judge.MIN_SIGN_FLIP_UNITS == 6
    clear = [-10, -12, -9, -11, -10, -8]
    assert judge.sign_flip_p(clear) == 1 / 64
    # Hartigan: at six installations the 95% interval for the change per installation
    # runs from the lowest subset mean to the highest; times six for the total.
    assert judge.sign_flip_interval(clear) == (6 * -12.0, 6 * -8.0)
    mixed = [5, -5, 4, -4, 0, 3]
    interval = judge.sign_flip_interval(mixed)
    assert interval is not None and interval[0] < 0 < interval[1]
    assert judge.sign_flip_p(mixed) > judge.ALPHA_ONE_SIDED


def test_the_interval_excludes_zero_exactly_when_the_test_rejects_and_never_too_often() -> None:
    rng = np.random.default_rng(20261010)
    trials = 2000
    for k in (6, 7, 8):
        rejected = 0
        for _ in range(trials):
            deltas = [int(value) for value in rng.integers(-4, 5, size=k)]
            p = judge.sign_flip_p(deltas)
            interval = judge.sign_flip_interval(deltas)
            assert interval is not None
            assert (interval[1] < 0) == (p <= judge.ALPHA_ONE_SIDED), deltas
            rejected += p <= judge.ALPHA_ONE_SIDED
        # Symmetric noise: at most the nominal 2.5%, with room for the simulation.
        assert rejected / trials <= 0.035, (k, rejected)


# --- The artifact --------------------------------------------------------------------------


def _artifact(table: Table) -> bytes:
    fitted = judge.fit_judge(table, judge.installations(table))
    return judge.artifact_bytes(judge.build_artifact(fitted, _dataset(table)))


def test_training_twice_on_the_same_inputs_gives_a_byte_identical_artifact() -> None:
    table = _table()
    first, second = _artifact(table), _artifact(_table())
    assert first == second
    assert judge.nested_evaluation(table) == judge.nested_evaluation(_table())
    artifact = json.loads(first)
    assert artifact["schema"] == "reach-judge-v1"
    assert artifact["features"] == list(reach_features.COMPACT_8)
    assert len(artifact["means"]) == len(artifact["scales"]) == len(artifact["weights"]) == 8
    # The body's own hash describes it; the artifact's sha256 is its file's bytes'.
    body = {key: value for key, value in artifact.items() if key != "body_sha256"}
    assert artifact["body_sha256"] == judge.body_sha256(body)
    assert "artifact_sha256" not in artifact
    assert judge.artifact_file_sha256(artifact) == hashlib.sha256(first).hexdigest()
    assert artifact["code"] == {
        "reach_judge_sha256": file_sha(Path(judge.__file__)),
        "reach_features_sha256": file_sha(Path(reach_features.__file__)),
    }
    assert artifact["training"]["inputs"] == INPUTS
    assert artifact["training"]["rows_sha256"] == judge.table_sha256(table)
    # The decision it records keeps the reaches and drops the empty windows.
    x = np.array([c.x for c in table.candidates if c.x is not None])
    z = artifact["bias"] + ((x - artifact["means"]) / artifact["scales"]) @ artifact["weights"]
    positive = np.array([c.positive for c in table.candidates if c.x is not None])
    assert ((z >= artifact["threshold"]) == positive).all()


def test_a_changed_table_changes_the_artifact() -> None:
    table = _table()
    first = table.candidates[0]
    assert first.x is not None
    moved = replace(first, x=(first.x[0] + 0.01, *first.x[1:]))
    changed = replace(table, candidates=(moved, *table.candidates[1:]))
    assert judge.table_sha256(changed) != judge.table_sha256(table)
    assert _artifact(changed) != _artifact(table)


def test_the_artifact_does_not_depend_on_the_order_rows_or_inputs_arrive_in() -> None:
    table = _table()
    reversed_table = Table(
        tuple(reversed(table.candidates)),
        tuple(reversed(table.clips)),
        tuple(reversed(table.sessions)),
    )
    assert judge.canonical_table(reversed_table) == judge.canonical_table(table)
    assert judge.table_sha256(reversed_table) == judge.table_sha256(table)
    logs = [
        {"candidates_sha256": c * 64, "meta_sha256": "2" * 64, "labels_sha256": c * 64}
        for c in ("a", "b")
    ]
    inputs = {"feature_logs": logs, "labels": ["a" * 64, "b" * 64], "truth": INPUTS["truth"]}
    flipped = {key: list(reversed(value)) for key, value in inputs.items()}
    built = [
        judge.artifact_bytes(
            judge.build_artifact(judge.fit_judge(t, judge.installations(t)), _dataset(t, i))
        )
        for t, i in ((table, inputs), (reversed_table, flipped))
    ]
    assert built[0] == built[1]


# --- The command line: dataset round trip, train, emit ------------------------------------


def test_a_dataset_file_reads_back_as_the_same_table(tmp_path: Path) -> None:
    table = _table(clips=3)
    path = _write_dataset(tmp_path / "data-root" / "runs" / "dataset.json", table)
    dataset = judge.read_dataset(path)
    assert dataset.table == judge.canonical_table(table) and dataset.inputs == INPUTS


def test_a_dataset_file_whose_rows_do_not_fit_their_clips_is_refused(tmp_path: Path) -> None:
    document = judge.dataset_document(_dataset(_table(clips=2)))
    path = tmp_path / "dataset.json"
    # Its clip holds two stock actions, 0 and 1: there is no third.
    document["candidates"][0]["covers"] = [2]
    path.write_text(json.dumps(document), encoding="utf-8")
    with pytest.raises(ValueError, match="does not fit"):
        judge.read_dataset(path)
    document["candidates"][0]["covers"] = [0]
    document["candidates"].append(document["candidates"][0])
    path.write_text(json.dumps(document), encoding="utf-8")
    with pytest.raises(ValueError, match="twice"):
        judge.read_dataset(path)


def test_train_writes_the_same_report_twice_inside_the_data_root_only(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = tmp_path / "data-root"
    table = _table()
    registered = _registered(root, table)
    dataset = _write_dataset(root / "runs" / "rj" / "dataset.json", table)
    base = ["train", "--dataset", str(dataset), "--registry", str(registered)]
    for name in ("first", "second"):
        assert judge.main([*base, "--out", str(root / "runs" / "rj" / name)]) == 0
    first = (root / "runs" / "rj" / "first" / "train-report.json").read_bytes()
    assert first == (root / "runs" / "rj" / "second" / "train-report.json").read_bytes()
    report = json.loads(first)
    assert report["artifact_sha256"] == hashlib.sha256(_artifact(_table())).hexdigest()
    assert report["nested"]["close_shelf"]["judge"]["false"] == 0
    assert (root / "runs" / "rj" / "first" / "train-report.txt").read_text("utf-8").strip()
    # A report is never overwritten, never written inside a git checkout, and never
    # outside the data root's folders (where forget would not look).
    assert "already" in _refused(capsys, [*base, "--out", str(root / "runs" / "rj" / "first")])
    checkout = tmp_path / "repo"
    (checkout / ".git").mkdir(parents=True)
    assert "inside the git checkout" in _refused(capsys, [*base, "--out", str(checkout / "o")])
    for place in (tmp_path / "elsewhere", root / "sources" / "out"):
        assert "forget" in _refused(capsys, [*base, "--out", str(place)])
        assert not place.exists()
    # Without the registry it cannot recheck consent, so it trains nothing.
    said = _refused(capsys, ["train", "--dataset", str(dataset), "--out", str(root / "x")])
    assert "--registry" in said


def test_train_on_too_few_installations_reports_why_and_makes_no_artifact(
    tmp_path: Path,
) -> None:
    root = tmp_path / "data-root"
    table = _table(INSTALLS[:1])
    registered = _registered(root, table)
    dataset = _write_dataset(root / "runs" / "dataset.json", table)
    out = root / "runs" / "out"
    argv = ["train", "--dataset", str(dataset), "--registry", str(registered), "--out", str(out)]
    assert judge.main(argv) == 0
    report = json.loads((out / "train-report.json").read_text(encoding="utf-8"))
    assert report["nested"] is None and "at least 3 installations" in report["nested_unavailable"]
    assert report["artifact_sha256"] is None
    assert "at least 2 installations" in report["artifact_unavailable"]


def test_emit_refuses_an_artifact_that_does_not_reproduce_the_committed_hash(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = tmp_path / "data-root"
    table = _table()
    registered = _registered(root, table)
    dataset = _write_dataset(root / "runs" / "dataset.json", table)
    artifact = root / "runs" / "reach-judge.json"
    base = ["train", "--dataset", str(dataset), "--registry", str(registered)]
    said = _refused(capsys, [*base, "--out", str(root / "runs" / "a"), "--emit", str(artifact)])
    assert "--expect-sha" in said
    flags = ["--out", str(root / "runs" / "b"), "--emit", str(artifact), "--expect-sha", "0" * 64]
    said = _refused(capsys, [*base, *flags])
    assert "does not reproduce" in said
    # And it is refused for every gate that has not passed, all named.
    assert "G4" in said and "G6" in said
    assert not artifact.exists() and not (root / "runs" / "b").exists()
    # Never outside the data root's folders either.
    flags = ["--out", str(root / "runs" / "c"), "--emit", str(tmp_path / "a.json")]
    said = _refused(capsys, [*base, *flags, "--expect-sha", "0" * 64])
    assert "forget" in said


def test_emit_writes_the_artifact_whose_file_sha256_was_committed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    root = tmp_path / "data-root"
    table = _table()
    registered = _registered(root, table)
    dataset = _write_dataset(root / "runs" / "dataset.json", table)
    passed = [judge.Gate(name, "PASS", "synthetic", {}) for name in GATES]

    def every_gate_passes(*_: Any) -> Any:
        derived = {"training": judge.table_clips(table)}
        return judge.Evaluated(passed, registry.load_registry(registered), root, None, derived)

    # G4 needs the judge's one sealed run, which only M24 can make: stand in for it.
    monkeypatch.setattr(judge, "_evaluate", every_gate_passes)
    built = judge.build_artifact(
        judge.fit_judge(table, judge.installations(table)), judge.read_dataset(dataset)
    )
    pin = hashlib.sha256(judge.artifact_bytes(built)).hexdigest()
    assert pin != built["body_sha256"]
    target = root / "runs" / "reach-judge.json"
    base = ["train", "--dataset", str(dataset), "--registry", str(registered)]
    base += ["--emit", str(target)]
    # The body hash only describes the artifact; the pin is its file's bytes.
    flags = ["--out", str(root / "runs" / "a"), "--expect-sha", str(built["body_sha256"])]
    assert "does not reproduce" in _refused(capsys, [*base, *flags])
    assert not target.exists()
    assert judge.main([*base, "--out", str(root / "runs" / "b"), "--expect-sha", pin]) == 0
    assert hashlib.sha256(target.read_bytes()).hexdigest() == pin
    assert (root / "runs" / "b" / "gates-report.json").exists()
    assert f"sha256 {pin}" in capsys.readouterr().out


def _forgotten(root: Path, registered: Path, session: str) -> list[str]:
    loaded = registry.load_registry(registered)
    targets = registry.forget_targets(root, loaded, loaded.sessions[session])
    return sorted(path.relative_to(root).as_posix() for path in targets)


def test_forgetting_a_trained_session_finds_its_reports_and_its_artifact(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Every number fitted or judged on a session's recordings names its clips, so a
    # withdrawn session takes its thresholds, counts and weights with it.
    root = tmp_path / "data-root"
    table = _table()
    registered = _registered(root, table)
    dataset = _write_dataset(root / "runs" / "rj" / "dataset.json", table)
    base = ["--registry", str(registered), "--dataset", str(dataset)]
    assert judge.main(["train", *base, "--out", str(root / "runs" / "rj" / "train")]) == 0
    assert judge.main(["gates", *base, "--out", str(root / "runs" / "rj" / "gates")]) == 0
    train = json.loads((root / "runs" / "rj" / "train" / "train-report.json").read_bytes())
    assert train["clips"] == judge.table_clips(table) and "install-b-000" in train["clips"]
    gates = json.loads((root / "runs" / "rj" / "gates" / "gates-report.json").read_bytes())
    assert gates["derived_from"]["training"] == judge.table_clips(table)
    # And the artifact, with every gate standing in as passed (as above).
    passed = [judge.Gate(name, "PASS", "synthetic", {}) for name in GATES]
    derived = {"training": judge.table_clips(table)}
    evaluated = judge.Evaluated(passed, registry.load_registry(registered), root, None, derived)
    monkeypatch.setattr(judge, "_evaluate", lambda *_: evaluated)
    built = judge.build_artifact(
        judge.fit_judge(table, judge.installations(table)), judge.read_dataset(dataset)
    )
    assert built["training"]["clips"] == judge.table_clips(table)
    pin = hashlib.sha256(judge.artifact_bytes(built)).hexdigest()
    emit = ["--emit", str(root / "runs" / "rj" / "judge.json"), "--expect-sha", pin]
    assert judge.main(["train", *base, *emit, "--out", str(root / "runs" / "rj" / "emit")]) == 0
    reports = [
        "runs/rj/dataset.json",
        *(f"runs/rj/emit/{name}" for name in judge.GATES_FILES + judge.TRAIN_FILES),
        *(f"runs/rj/gates/{name}" for name in judge.GATES_FILES),
        "runs/rj/judge.json",
        *(f"runs/rj/train/{name}" for name in judge.TRAIN_FILES),
    ]
    for session in ("session-a", "session-b"):
        assert _forgotten(root, registered, session) == sorted(reports)


def test_forgetting_a_sealed_holdout_or_a_receipts_session_finds_the_gates_report(
    tmp_path: Path,
) -> None:
    world = World(tmp_path)
    world.add("good-a")
    world.add("read-b", installation="install-b", truth=None)
    world.add("held-z", installation="install-z", split="holdout", sealed=True)
    world.dataset()
    [read_clip] = [clip for clip in world.clips if clip.endswith("-02-00")]
    trigger = _receipt()
    trigger["clips"] = [{**trigger["clips"][0], "clip": read_clip}]
    receipt = world.root / "receipts" / "trigger.json"
    receipt.parent.mkdir(parents=True)
    receipt.write_text(json.dumps(trigger), encoding="utf-8")
    out = world.root / "runs" / "reach-judge" / "gates"
    argv = ["gates", "--registry", str(world.registry), "--receipt", str(receipt)]
    assert judge.main([*argv, "--out", str(out)]) == 0
    report = json.loads((out / "gates-report.json").read_text(encoding="utf-8"))
    assert report["derived_from"]["receipt"] == [read_clip]
    text = (out / "gates-report.txt").read_text(encoding="utf-8")
    assert f"Derived from receipt clips (1): {read_clip}" in text
    for session in ("held-z", "read-b"):
        found = _forgotten(world.root, world.registry, session)
        assert "runs/reach-judge/gates/gates-report.json" in found, session
        assert "runs/reach-judge/gates/gates-report.txt" in found, session


# --- Gates -----------------------------------------------------------------------------------


def _holdout(**changes: Any) -> judge.SealedHoldout:
    holdout = judge.SealedHoldout(
        session="held",
        installation="install-z",
        exposed=False,
        seconds=5 * 3600.0,
        stock_actions=100,
        first_day=date(2026, 10, 9),
    )
    return replace(holdout, **changes)


def test_g1_counts_installations_events_hard_negatives_and_a_whole_installation_holdout() -> None:
    table = _table(clips=40)  # 4 installations, 320 stock actions, 320 hard negatives
    gate = judge.gate_g1(table, [_holdout()])
    assert gate.status == "PASS", gate.reason
    assert gate.numbers["close_shelf_installations"] == 4
    assert gate.numbers["stock_actions"] == 320 and gate.numbers["hard_negatives"] == 320
    # A recall-sized holdout passes too.
    assert judge.gate_g1(table, [_holdout(seconds=600.0, stock_actions=440)]).status == "PASS"
    failing = {
        "installations": judge.gate_g1(_table(INSTALLS[:2], clips=80), [_holdout()]),
        "stock actions": judge.gate_g1(_table(clips=30), [_holdout()]),
        "close-shelf": judge.gate_g1(_table(clips=40, placement="far"), [_holdout()]),
        "holdout": judge.gate_g1(table, [_holdout(installation="install-a")]),
        "exposed": judge.gate_g1(table, [_holdout(exposed=True)]),
        "4.5 h": judge.gate_g1(table, [_holdout(seconds=600.0, stock_actions=100)]),
        "no installation": judge.gate_g1(table, [_holdout(installation=None)]),
        # Footage the features were chosen on, or recorded before then, cannot test them.
        "not after the features' registration": judge.gate_g1(
            table, [_holdout(first_day=date(2026, 10, 8))]
        ),
    }
    for said, gate in failing.items():
        assert gate.status == "FAIL" and said in gate.reason, (said, gate.reason)
    empty = judge.gate_g1(Table((), (), ()), [])
    assert empty.status == "FAIL" and empty.numbers["close_shelf_installations"] == 0


def test_g1_counts_no_installation_recorded_at_two_sites_or_placements() -> None:
    table = _table(clips=40)
    for moved in (
        SessionInfo("session-a2", "install-a", "site-b", "close_shelf", ("reviewer_a",)),
        SessionInfo("session-a2", "install-a", "site-a", "far", ("reviewer_a",)),
    ):
        gate = judge.gate_g1(replace(table, sessions=(*table.sessions, moved)), [_holdout()])
        assert gate.numbers["close_shelf_installations"] == 3
        assert gate.status == "FAIL" and "more than one site or placement" in gate.reason
        assert "install-a" in gate.reason


def _need(**changes: Any) -> judge.Need:
    need = judge.Need(
        receipts=1, stock_actions=75, addressable=2, false_reaches=6, idle_seconds=1800.0
    )
    return replace(need, **changes)


def test_g2_passes_on_addressable_misses_and_otherwise_waits_for_a_reader_run() -> None:
    assert judge.gate_g2(None).status == "PENDING"
    assert judge.gate_g2(_need(addressable=4)).status == "PASS"  # 5.3% of stock actions
    # A trigger receipt alone never fails G2: a reach can become no card, or more than
    # one, and only a reader run counts cards.
    quiet = judge.gate_g2(_need(false_reaches=0, idle_seconds=36000.0))
    assert quiet.status == "PENDING" and "reader run" in quiet.reason
    busy = judge.gate_g2(_need())
    assert busy.status == "PENDING" and "cards" in busy.reason
    assert busy.numbers["false_reaches_per_idle_hour"] == pytest.approx(12.0)


def _receipt_event(kind: str, start: float, *, detected: bool = True) -> dict[str, Any]:
    return {"kind": kind, "start_s": start, "end_s": start + 2.0, "detected": detected}


def _receipt(**changes: Any) -> dict[str, Any]:
    causes = dict.fromkeys(CAUSES, 0)
    receipt: dict[str, Any] = {
        "evaluation_only": True,
        "trigger": "hands",
        "labels_sha256": "5" * 64,
        "by_setup": {
            "close_cabinet_wall": {
                "minutes": 10.0,
                "miss_causes": {
                    "take_putback": {**causes, "emitted": 17, "depth": 2, "held_to_lens": 1}
                },
            },
            "far_kitchen": {
                "minutes": 5.0,
                "miss_causes": {"take_putback": {**causes, "emitted": 3, "not_opened": 4}},
            },
        },
        "clips": [
            {
                "clip": "close-1",
                "setup": "close_cabinet_wall",
                "events": [
                    _receipt_event("take", 1.0),
                    _receipt_event("putback", 2.0),
                    {"kind": "touch_no_change", "start_s": 5.0, "end_s": 6.0, "detected": True},
                ],
                # The take, the put-back, the touch, and two reaches at nothing.
                "detections": [{"entry_s": t, "exit_s": t + 1.0} for t in (1, 2, 5, 7, 9)],
                "false_alarms": [{"entry_s": 7.0}, {"entry_s": 9.0}],
            },
            {
                "clip": "far-1",
                "setup": "far_kitchen",
                "events": [],
                "detections": [{"entry_s": 1.0, "exit_s": 2.0}],
                "false_alarms": [{"entry_s": 1.0}],
            },
        ],
    }
    receipt.update(changes)
    return receipt


def test_need_counts_every_close_shelf_reach_matched_to_no_take_or_put_back() -> None:
    need = judge.need_from_receipts({"trigger.json": _receipt()})
    assert need.stock_actions == 20 and need.addressable == 3
    # The far placement's reach is not counted. At the close shelf: the two false
    # alarms and the reach on the touch, which moves no stock (plan section 1.4 counts
    # a card on it as false). Idle time leaves out the stock actions.
    assert need.false_reaches == 3 and need.idle_seconds == pytest.approx(600.0 - 3.0)
    # Twenty reaches, each on a touch: no false alarm in the receipt, yet twenty false.
    touches = _receipt(
        clips=[
            {
                "clip": "close-2",
                "setup": "close_cabinet_wall",
                "events": [
                    {"kind": "touch_no_change", "start_s": 10.0 * i, "end_s": 10.0 * i + 1.0}
                    | {"detected": True}
                    for i in range(20)
                ],
                "detections": [{"entry_s": 10.0 * i, "exit_s": 10.0 * i + 1.0} for i in range(20)],
                "false_alarms": [],
            }
        ]
    )
    assert judge.need_from_receipts({"touches.json": touches}).false_reaches == 20
    # With no addressable miss, that is a reason to wait for a reader run, never to fail.
    touches["by_setup"]["close_cabinet_wall"]["miss_causes"]["take_putback"].update(
        emitted=20, depth=0, held_to_lens=0
    )
    gate = judge.gate_g2(judge.need_from_receipts({"touches.json": touches}))
    assert gate.status == "PENDING"


def test_need_refuses_a_receipt_it_cannot_read_naming_it() -> None:
    public = {key: value for key, value in _receipt().items() if key != "clips"}
    with pytest.raises(ValueError, match="per-clip"):
        judge.need_from_receipts({"public.json": public})
    with pytest.raises(ValueError, match="twice"):
        judge.need_from_receipts({"a.json": _receipt(), "b.json": _receipt()})
    with pytest.raises(ValueError, match="hands"):
        judge.need_from_receipts({"pose.json": _receipt(trigger="pose")})
    broken = {key: value for key, value in _receipt().items() if key != "by_setup"}
    with pytest.raises(ValueError, match=r"broken\.json.*by_setup"):
        judge.need_from_receipts({"broken.json": broken})


def _gain(**changes: Any) -> judge.Replay:
    replay = judge.Replay(
        rule_false_cards=12,
        judge_false_cards=2,
        clips_fewer=8,
        clips_more=0,
        false_cards_p=1 / 256,
        improved=0,
        worsened=0,
        unranked=0,
        into_dangerous=(),
        actions_p=1.0,
    )
    return replace(replay, **changes)


def test_g3_is_decided_at_the_close_shelf_with_an_exact_interval_and_a_paid_replay_gain() -> None:
    nested = judge.nested_evaluation(_table(SIX, clips=10))
    passed = judge.gate_g3(nested, _gain())
    assert passed.status == "PASS", passed.reason
    pending = judge.gate_g3(nested, None)
    assert pending.status == "PENDING" and "paired paid replay" in pending.reason
    close = nested.close_shelf
    assert close is not None

    def at_close(**changes: Any) -> judge.Nested:
        assert close is not None
        return replace(nested, close_shelf=replace(close, **changes))

    lossy = judge.gate_g3(at_close(lost=2, lost_per_100=2 / 1.2), _gain())
    assert lossy.status == "FAIL" and "lost" in lossy.reason
    # Gross, never net: two lost and two gained is two lost.
    swap = judge.gate_g3(at_close(lost=2, gained=2, lost_per_100=2 / 1.2), _gain())
    assert swap.status == "FAIL" and "lost" in swap.reason
    unsure = judge.gate_g3(at_close(delta_false_ci95=(-60.0, 4.0), p_value=0.2), _gain())
    assert unsure.status == "FAIL" and "includes 0" in unsure.reason
    small = judge.gate_g3(at_close(false_drop=0.3), _gain())
    assert small.status == "FAIL" and "30%" in small.reason
    missing = judge.gate_g3(None, None, unavailable="1 installation")
    assert missing.status == "PENDING" and "1 installation" in missing.reason
    far = judge.gate_g3(judge.nested_evaluation(_table(clips=10, placement="far")), _gain())
    assert far.status == "PENDING" and "close-shelf" in far.reason


def test_g3_reads_inconclusive_until_six_close_shelf_installations_are_held_out() -> None:
    three = judge.nested_evaluation(_table(INSTALLS[:3], clips=10))
    close = three.close_shelf
    # All three fell, by the same amount: still 1 in 8 by chance.
    assert close is not None and close.delta_false == -30 and close.p_value == 1 / 8
    assert close.delta_false_ci95 is None
    gate = judge.gate_g3(three, _gain())
    assert gate.status == "PENDING" and "at least 6" in gate.reason
    assert judge.gate_g3(judge.nested_evaluation(_table(clips=10)), _gain()).status == "PENDING"


def test_g3_never_passes_on_far_footage_while_the_close_shelf_gains_nothing() -> None:
    close = _table(INSTALLS[:3], clips=10, decoy=True)
    far = _table(("install-x", "install-y", "install-z"), clips=10, placement="far", seed=8)
    nested = judge.nested_evaluation(_merge(close, far))
    assert nested.pooled.false_drop is not None
    assert nested.pooled.false_drop >= judge.MIN_FALSE_DROP
    far_drop = None if nested.elsewhere is None else nested.elsewhere.false_drop
    assert far_drop is not None and far_drop >= 0.9
    assert nested.close_shelf is not None and nested.close_shelf.false_drop == 0.0
    gate = judge.gate_g3(nested, _gain())
    assert gate.status == "FAIL" and "close shelf" in gate.reason
    # Far placements are reported, as information.
    assert gate.numbers["pooled"]["false_drop"] >= judge.MIN_FALSE_DROP


def test_g3_needs_the_paid_replay_to_cut_false_cards_beyond_noise_and_hurt_no_action() -> None:
    nested = judge.nested_evaluation(_table(SIX, clips=10))
    flat = judge.gate_g3(nested, _gain(judge_false_cards=12, clips_fewer=0, false_cards_p=1.0))
    assert flat.status == "FAIL"
    noisy = judge.gate_g3(nested, _gain(judge_false_cards=10, clips_fewer=2, false_cards_p=0.25))
    assert noisy.status == "PENDING" and "inconclusive" in noisy.reason
    lost = judge.gate_g3(nested, _gain(into_dangerous=("needs_a_pick -> silent_miss: 1",)))
    assert lost.status == "FAIL" and "silent_miss" in lost.reason
    assert judge.gate_g3(nested, _gain(improved=1, worsened=2)).status == "FAIL"
    # A change no rank can judge is never counted as a gain.
    assert judge.gate_g3(nested, _gain(improved=1, unranked=2)).status == "FAIL"


def test_g4_waits_for_the_one_sealed_run_and_then_judges_it() -> None:
    assert judge.gate_g4([], None).status == "PENDING"
    waiting = judge.gate_g4([_holdout()], None)
    assert waiting.status == "PENDING" and "M24" in waiting.reason
    run = judge.HoldoutRun(
        stock_actions=440, rule_hits=400, judge_hits=400, rule_false=9, judge_false=4
    )
    assert judge.gate_g4([_holdout()], run).status == "PASS"
    assert judge.gate_g4([_holdout()], replace(run, judge_hits=399)).status == "FAIL"
    assert judge.gate_g4([_holdout()], replace(run, judge_false=9)).status == "FAIL"


def test_g5_g6_and_g7() -> None:
    assert judge.gate_g5().status == "PASS"
    assert judge.gate_g6(None).status == "PENDING"
    assert judge.gate_g6("installed journey receipt 2026-11-01").status == "PASS"
    table = _table(clips=2)
    assert judge.gate_g7(table, [], "PM-396 sign-off 2026-11-02").status == "PASS"
    assert judge.gate_g7(table, [], None).status == "PENDING"
    refused = judge.gate_g7(table, ["session-a's consent does not allow training"], "PM-396")
    assert refused.status == "FAIL" and "training" in refused.reason
    assert judge.gate_g7(Table((), (), ()), [], "PM-396").status == "PENDING"


def _gates(**status: str) -> list[judge.Gate]:
    return [judge.Gate(name, status.get(name, "PASS"), "synthetic", {}) for name in GATES]


def test_the_verdict_is_go_only_when_every_gate_passes() -> None:
    assert judge.verdict(_gates()) == "GO"
    assert judge.verdict(_gates(G4="PENDING")) == "NO-GO"
    assert judge.verdict(_gates(G1="FAIL")) == "NO-GO"


def test_emit_is_refused_unless_every_gate_passes_and_the_hash_reproduces() -> None:
    sha = "a" * 64
    assert judge.emit_refusals(_gates(), sha, sha) == []
    [refused] = judge.emit_refusals(_gates(G6="PENDING"), sha, sha)
    assert "G6" in refused
    [refused] = judge.emit_refusals(_gates(), sha, "b" * 64)
    assert "does not reproduce" in refused
    assert len(judge.emit_refusals(_gates(G2="FAIL", G7="PENDING"), sha, "b" * 64)) == 2


# --- Assembling the training table from a private data root -------------------------------


def _features(score: float, *, depth: float = 0.5, dur: float = 0.5) -> dict[str, float]:
    features = dict.fromkeys(reach_features.FEATURES, 0.0)
    features.update(peak_depth=depth, dur=dur, score_mean=score, arm_resolved=1.0, x_range_rel=0.2)
    return features


EVENTS = (("take", 2.0), ("putback", 8.0), ("touch_no_change", 12.0))


def _label_events(events: tuple[tuple[str, float], ...]) -> list[dict[str, Any]]:
    return [
        {
            "kind": kind,
            "start_s": start,
            "contact_s": start + 0.5,
            "end_s": start + 1.0,
            "product": "",
            "hand_box": list(HAND),
        }
        for kind, start in events
    ]


class World:
    """A private data root: synthetic registered sessions with one clip each, the labels,
    one candidate feature log over every clip, and truth for the adjudicated ones."""

    def __init__(self, tmp_path: Path) -> None:
        self.tmp = tmp_path
        self.root = tmp_path / "data-root"
        self.root.mkdir(parents=True)
        self.registry = self.root / "registry.jsonl"
        self.labels: list[dict[str, Any]] = []
        self.entries: list[str] = []
        self.rows: list[dict[str, Any]] = []
        #: Every clip the feature log replayed, with candidate windows or not.
        self.clips: list[str] = []
        self.truth: dict[str, dict[str, str]] = {"v1": {}, "v2": {}}
        #: Adjudicated corrections, by clip: written to labels.v2.jsonl beside truth v2.
        self.corrections: dict[str, tuple[tuple[str, float], ...]] = {}
        #: What labels.v2.jsonl says it supersedes (default: the labels it corrects).
        self.supersedes: str | None = None

    def add(
        self,
        session: str,
        *,
        installation: str | None = "install-a",
        recorded_from: str = "2026-10-09",
        site: str = "site-a",
        uses: tuple[str, ...] = TRAINING,
        consent_ref: str | None = "consent-ref-1",
        split: str = "dev",
        exposed: bool = False,
        sealed: bool = False,
        excluded_as: str | None = None,
        truth: str | None = "v2",
        truth_sha: str | None = None,
        windows: bool = True,
    ) -> str:
        """One registered session of one clip. ``sealed``: sealed on its own labels and a
        truth that adjudicates the clip, or excludes it for ``excluded_as``."""
        clip = f"2026-10-09.10-{len(self.labels) + 1:02d}-00"
        sha = _sha(clip)
        consent = _consent(consent_ref=consent_ref, allowed_uses=list(uses))
        spec: dict[str, Any] = {
            "session": session,
            "group": session,
            "split": split,
            "exposed": [clip] if exposed else [],
            "site": site,
            "camera": "camera-a",
            "actors": ["actor-a"],
            "capture": {"path": "native_export", "timing_source": "decoded_pts"},
            "placement": {"setup": "close_shelf", "attested_by": None},
            "zone_source": "labels",
            "protocol": {"name": "unscripted", "script_sha256": None},
            "consent": consent,
        }
        if installation is not None:
            spec["installation"] = {
                "name": installation,
                "kind": "internal_mount",
                "recorded_from": recorded_from,
                "attested_by": "reviewer_a",
            }
        source_split = "regression-exposed" if exposed else split
        source = {
            "name": f"{clip}.mp4",
            "clip": clip,
            "sha256": sha,
            "bytes": 10,
            "split": source_split,
        }
        record = {
            "format": "cv-session-v1",
            "registered_at": "2026-10-09T12:00:00Z",
            "spec": spec,
            "labels": None,
            "sources": [source],
        }
        text = json.dumps(record, indent=1) + "\n"
        folder = self.root / "sessions" / session
        folder.mkdir(parents=True)
        # Bytes, not text: the registered sha256 is of exactly these (no CRLF on Windows).
        (folder / "session.json").write_bytes(text.encode("utf-8"))
        entry = registry.SessionEntry.model_validate(
            {
                "record": "session",
                "session": session,
                "session_sha256": _sha(text),
                "registered_at": "2026-10-09T12:00:00Z",
                "group": session,
                "split": split,
                "labels_sha256": None,
                "sources": [source],
                "consent": consent,
                "origin": "synthetic",
            }
        )
        self.entries.append(json.dumps(entry.model_dump(mode="json")))
        held = source_split != "dev"
        self.labels.append(
            {
                "clip": clip,
                "split": "holdout" if held else "dev",
                **({"session": session} if split == "holdout" else {}),
                "setup": "close_cabinet_wall",
                "body_visibility": "arm_or_hand_only",
                "zone": [0.1, 0.1, 0.8, 0.8],
                "duration_s": 20.0,
                "events": _label_events(EVENTS),
                "distractors": [],
            }
        )
        if sealed:
            self._seal(session, excluded_as)
        self.clips.append(clip)
        found = [
            (2.0, 3.0, _features(0.9)),  # the take
            (9.5, 10.0, _features(0.9)),  # the put-back's contact is exactly 1.0 s before
            (12.0, 12.5, _features(0.4)),  # over the touch: no stock moved
            (16.0, 16.5, None),  # no hand seen
        ]
        for index, (entry_s, exit_s, features) in enumerate(found if windows else []):
            self.rows.append(
                {
                    "clip": clip,
                    "setup": "close_cabinet_wall",
                    "split": "holdout" if held else "dev",
                    "window": index,
                    "entry_s": entry_s,
                    "exit_s": exit_s,
                    "arm": 0,
                    # What the log's own labels said: the trainer labels again from truth.
                    "positive": False,
                    "hand_rule": reach_features.hand_rule(features),
                    "features": features,
                }
            )
        if truth is not None:
            self.truth[truth][clip] = truth_sha or sha
        return clip

    def _seal(self, session: str, excluded_as: str | None = None) -> None:
        """Seal the session on labels of its own, the one line just added, and truth v2
        bound to them that adjudicates its clip (or excludes it for ``excluded_as``)."""
        sealed = self.root / "labels" / f"{session}.jsonl"
        sealed.parent.mkdir(parents=True, exist_ok=True)
        sealed.write_bytes((json.dumps(self.labels[-1]) + "\n").encode("utf-8"))
        bound = hashlib.sha256(sealed.read_bytes()).hexdigest()
        clip = self.labels[-1]["clip"]
        manifest: dict[str, Any] = {"version": 2, "labels_sha256": bound}
        if excluded_as is None:
            manifest.update(clips=[_truth_clip(clip, _sha(clip), "v2")], excluded=[])
        else:
            manifest.update(clips=[], excluded=[{"clip": clip, "reason": excluded_as}])
        truth = self.root / "truth" / f"sealed-{session}" / "truth.json"
        truth.parent.mkdir(parents=True, exist_ok=True)
        truth.write_bytes(json.dumps(manifest).encode("utf-8"))
        path = truth.relative_to(self.root).as_posix()
        ref = {"path": path, "sha256": hashlib.sha256(truth.read_bytes()).hexdigest()}
        steps: list[dict[str, Any]] = [
            {
                "record": "labels",
                "session": session,
                "bound_at": "2026-10-09T12:00:00Z",
                "labels_sha256": bound,
            },
            {
                "record": "sealed",
                "session": session,
                "sealed_at": "2026-10-09T12:00:00Z",
                "labels": {"path": f"labels/{session}.jsonl", "sha256": bound},
                "truth": ref,
                "room_catalog": ref,
                "room_catalog_contents_sha256": "8" * 64,
            },
        ]
        self.entries += [json.dumps(step) for step in steps]

    def close_ledger(self, session: str) -> None:
        """Open the sealed session's one ledger entry and close it: it is exposed."""
        for event, reason in (("open", None), ("closed", "viewed_outputs")):
            step = {"record": "ledger", "session": session, "run": "R6", "event": event}
            self.entries.append(
                json.dumps({**step, "at": "2026-10-10T12:00:00Z", "reason": reason})
            )

    def narrow(self, session: str, **consent: Any) -> None:
        """Consent recorded later, replacing the session's."""
        step = {"record": "consent", "session": session, "recorded_at": "2026-10-10T12:00:00Z"}
        self.entries.append(json.dumps({**step, "consent": _consent(**consent)}))
        self.registry.write_text("".join(line + "\n" for line in self.entries), encoding="utf-8")

    def write(
        self, *, registration: dict[str, Any] | None = None, second_log: bool = False
    ) -> list[str]:
        """Every file, and the dataset command's input flags."""
        self.registry.write_text("".join(line + "\n" for line in self.entries), encoding="utf-8")
        labels = self.root / "labels" / "labels.jsonl"
        labels.parent.mkdir(parents=True, exist_ok=True)
        labels.write_text("".join(json.dumps(line) + "\n" for line in self.labels), "utf-8")
        labels_sha = hashlib.sha256(labels.read_bytes()).hexdigest()
        flags = ["--registry", str(self.registry), "--labels", str(labels)]
        for name in ("features", "features-2") if second_log else ("features",):
            log = self.root / "runs" / name
            log.mkdir(parents=True, exist_ok=True)
            (log / reach_features.CANDIDATES_FILE).write_text(
                "".join(json.dumps(row) + "\n" for row in self.rows), encoding="utf-8"
            )
            meta = registration or {
                **reach_features.registration(),
                "labels_sha256": labels_sha,
                "git_head": None,
                "git_dirty": None,
                "clips": self.clips,
            }
            (log / reach_features.REGISTRATION_FILE).write_text(json.dumps(meta), "utf-8")
            flags += ["--features", str(log)]
        for version, clips in self.truth.items():
            if not clips:
                continue
            path = self.root / "truth" / version / "truth.json"
            path.parent.mkdir(parents=True, exist_ok=True)
            manifest: dict[str, Any] = {
                "version": int(version[1]),
                "labels_sha256": labels_sha,
                "clips": [_truth_clip(clip, sha, version) for clip, sha in clips.items()],
            }
            if version == "v2":
                manifest["excluded"] = []
                corrected = [
                    {
                        **line,
                        "events": _label_events(self.corrections[line["clip"]]),
                        "supersedes": self.supersedes or labels_sha,
                    }
                    for line in self.labels
                    if line["clip"] in self.corrections
                ]
                v2 = path.parent / "labels.v2.jsonl"
                v2.unlink(missing_ok=True)
                if corrected:
                    v2.write_text("".join(json.dumps(line) + "\n" for line in corrected), "utf-8")
            path.write_text(json.dumps(manifest), encoding="utf-8")
            flags += ["--truth", str(path)]
        return flags

    def dataset(self, **write: Any) -> dict[str, Any]:
        out = self.root / "runs" / "reach-judge" / "dataset.json"
        out.unlink(missing_ok=True)
        assert judge.main(["dataset", *self.write(**write), "--out", str(out)]) == 0
        loaded: dict[str, Any] = json.loads(out.read_text(encoding="utf-8"))
        return loaded

    @property
    def out(self) -> str:
        return str(self.root / "runs" / "reach-judge" / "dataset.json")


def _truth_clip(clip: str, sha: str, version: str) -> dict[str, Any]:
    action = {
        "sku": "synthetic-1",
        "quantity": 1,
        "unit": "each",
        "identities": [{"name": "Synthetic item", "brand": "", "variant": "", "size": ""}],
    }
    truth: dict[str, Any] = {
        "clip": clip,
        "source_sha256": sha,
        "adjudicated_by": "reviewer_a" if version == "v2" else "a labelling model",
        "adjudicated_at": "2026-10-09T12:00:00Z",
        "complete": True,
        "actions": [{"event_index": index, **action} for index in (0, 1)],
    }
    if version == "v2":
        truth.update(
            room_catalog_sha256=None,
            blind_to_model_outputs=True,
            watched_original_video=True,
            shelf_count="not_recorded",
        )
    return truth


def test_a_consented_adjudicated_installation_becomes_training_rows_labelled_from_truth(
    tmp_path: Path,
) -> None:
    world = World(tmp_path)
    clip = world.add("good-a")
    dataset = world.dataset()
    assert dataset["schema"] == judge.DATASET_SCHEMA and dataset["refused"] == []
    [session] = dataset["sessions"]
    assert session["session"] == "good-a" and session["installation"] == "install-a"
    assert session["placement"] == "close_shelf" and session["adjudicators"] == ["reviewer_a"]
    assert dataset["clips"] == [
        {
            "session": "good-a",
            "installation": "install-a",
            "clip": clip,
            "setup": "close_cabinet_wall",
            "stock_actions": 2,
        }
    ]
    rows = dataset["candidates"]
    # Labelled again from adjudicated contacts, not taken from the log.
    assert [row["covers"] for row in rows] == [[0], [1], [], []]
    assert rows[3]["x"] is None and len(rows[0]["x"]) == 8
    assert rows[0]["x"][judge.FEATURES.index("score_mean")] == 0.9


def test_corrected_times_from_labels_v2_relabel_the_windows(tmp_path: Path) -> None:
    world = World(tmp_path)
    clip = world.add("good-a")
    # The adjudication moved the put-back's contact to 5.5 s: no window lies within
    # 1.0 s of it any more.
    world.corrections[clip] = (("take", 2.0), ("putback", 5.0), ("touch_no_change", 12.0))
    dataset = world.dataset()
    assert [row["covers"] for row in dataset["candidates"]] == [[0], [], [], []]
    [clips] = dataset["clips"]
    assert clips["stock_actions"] == 2
    assert dataset["inputs"]["truth"][0]["labels_v2_sha256"] is not None


def test_labels_v2_that_supersede_other_labels_or_disagree_with_truth_are_refused(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    world = World(tmp_path)
    clip = world.add("good-a")
    world.corrections[clip] = EVENTS
    world.supersedes = "0" * 64
    said = _refused(capsys, ["dataset", *world.write(), "--out", world.out])
    assert "supersedes other labels" in said
    # An extra take the truth does not hold: the two disagree, and the clip is refused.
    world.supersedes = None
    world.corrections[clip] = (("take", 2.0), ("take", 5.0), *EVENTS[1:])
    dataset = world.dataset()
    [refusal] = dataset["refused"]
    assert any("disagree" in reason for reason in refusal["reasons"]), refusal["reasons"]
    assert dataset["candidates"] == []


def test_labels_v2_lines_of_clips_the_truth_leaves_out_are_never_read_as_labels(
    tmp_path: Path,
) -> None:
    # dataset_registry truth writes a left-out clip into labels.v2 with the action the
    # labels missed and no hand box yet: that line waits for a labeller, not for training.
    world = World(tmp_path)
    clip = world.add("good-a")
    world.corrections[clip] = (("take", 2.0), ("putback", 5.0), ("touch_no_change", 12.0))
    world.write()
    labels = world.root / "labels" / "labels.jsonl"
    labels_sha = hashlib.sha256(labels.read_bytes()).hexdigest()
    v2 = world.root / "truth" / "v2" / "labels.v2.jsonl"
    missed = {"kind": "take", "start_s": 4.0, "contact_s": 4.0, "end_s": 4.0, "hand_box": None}
    left_out = {
        **world.labels[0],
        "clip": "2026-10-09.11-00-00",
        "events": [missed],
        "supersedes": labels_sha,
    }
    v2.write_text(v2.read_text(encoding="utf-8") + json.dumps(left_out) + "\n", encoding="utf-8")
    bound = {labels_sha: judge.parse_labels(labels.read_text(encoding="utf-8"))}
    loaded = judge.load_truth(world.root / "truth" / "v2" / "truth.json", bound)
    assert set(loaded.corrected) == {clip}
    assert [event.contact_s for event in loaded.corrected[clip].events] == [2.5, 5.5, 12.5]


def test_a_clip_without_a_candidate_window_still_counts_its_stock_actions(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    world = World(tmp_path)
    world.add("good-a")
    quiet = world.add("good-b", installation="install-b", windows=False)
    dataset = world.dataset()
    # Both actions of the quiet clip are misses for the rule and the judge alike.
    assert {"session": "good-b", "installation": "install-b", "clip": quiet} | {
        "setup": "close_cabinet_wall",
        "stock_actions": 2,
    } in dataset["clips"]
    assert quiet not in {row["clip"] for row in dataset["candidates"]}
    # A log that does not list the clips it replayed cannot say which ones had no window.
    out = str(world.root / "runs" / "reach-judge" / "unlisted.json")
    unlisted = {**reach_features.registration(), "labels_sha256": "0" * 64}
    said = _refused(capsys, ["dataset", *world.write(registration=unlisted), "--out", out])
    assert "clips" in said


@pytest.mark.parametrize(
    "changes,said",
    [
        ({"uses": ("local_eval", "numeric_features")}, "does not allow training"),
        ({"uses": ("local_eval", "training")}, "does not allow numeric_features"),
        ({"consent_ref": None}, "consent_ref"),
        ({"truth": None}, "no human-adjudicated truth v2"),
        ({"truth": "v1"}, "truth version 1"),
        ({"truth_sha": "f" * 64}, "another recording"),
        ({"split": "holdout"}, "holdout"),
        ({"split": "holdout", "sealed": True}, "sealed"),
        ({"exposed": True}, "regression-exposed"),
        ({"installation": None}, "names no installation"),
        # The features were registered on 2026-10-08: footage from then or before (the
        # footage they were chosen on among it) can never train or test them.
        ({"recorded_from": "2026-10-08"}, "not after the features' registration"),
        # Recorded after the day it was registered: the attestation is wrong.
        ({"recorded_from": "2026-10-10"}, "after it was registered"),
    ],
)
def test_a_session_is_refused_for_training_with_its_reason(
    tmp_path: Path, changes: dict[str, Any], said: str
) -> None:
    world = World(tmp_path)
    world.add("good-a")
    refused_clip = world.add("other-b", **{"installation": "install-b", **changes})
    dataset = world.dataset()
    assert [session["session"] for session in dataset["sessions"]] == ["good-a"]
    assert refused_clip not in {row["clip"] for row in dataset["candidates"]}
    [refusal] = dataset["refused"]
    assert refusal["session"] == "other-b" and refusal["clips"] == 1
    assert any(said in reason for reason in refusal["reasons"]), refusal["reasons"]
    # Reasons name sessions, never clips.
    assert not any(refused_clip in reason for reason in refusal["reasons"])


def test_a_feature_log_from_another_registration_or_rule_is_refused(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    world = World(tmp_path)
    world.add("good-a")
    other = {**reach_features.registration(), "reach_features_sha256": "0" * 64}
    said = _refused(capsys, ["dataset", *world.write(registration=other), "--out", world.out])
    # Logging again fixes the module, never when the footage was recorded.
    assert "registration" in said and "fixes only" in said
    world.rows[0]["hand_rule"] = not world.rows[0]["hand_rule"]
    said = _refused(capsys, ["dataset", *world.write(), "--out", world.out])
    assert "hand rule" in said


def test_a_clip_in_two_feature_logs_is_refused(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    world = World(tmp_path)
    world.add("good-a")
    said = _refused(capsys, ["dataset", *world.write(second_log=True), "--out", world.out])
    assert "more than one feature log" in said


def test_malformed_inputs_are_refused_naming_the_file_and_the_field(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    world = World(tmp_path)
    world.add("good-a")
    world.write()
    receipt = world.root / "runs" / "trigger" / "receipt.json"
    receipt.parent.mkdir(parents=True)
    receipt.write_text(
        json.dumps({"evaluation_only": True, "trigger": "hands", "clips": []}), encoding="utf-8"
    )
    out = str(world.root / "runs" / "gates")
    argv = ["gates", "--registry", str(world.registry), "--receipt", str(receipt), "--out", out]
    said = _refused(capsys, argv)
    assert "receipt.json" in said and "by_setup" in said
    # A feature-log row without its numbers.
    del world.rows[0]["features"]
    said = _refused(capsys, ["dataset", *world.write(), "--out", world.out])
    assert "candidate-features.jsonl line 1" in said and "features" in said


def test_the_dataset_is_never_written_where_forget_cannot_find_it_or_over_another(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    world = World(tmp_path)
    world.add("good-a")
    world.dataset()
    # Forget finds it: every window's numbers, by clip, are retained numeric hand data.
    loaded = registry.load_registry(world.registry)
    targets = registry.forget_targets(world.root, loaded, loaded.sessions["good-a"])
    assert Path(world.out).resolve() in [path.resolve() for path in targets]
    assert "already" in _refused(capsys, ["dataset", *world.write(), "--out", world.out])
    checkout = tmp_path / "repo"
    (checkout / ".git").mkdir(parents=True)
    argv = ["dataset", *world.write(), "--out", str(checkout / "dataset.json")]
    assert "inside the git checkout" in _refused(capsys, argv)
    for place in (tmp_path / "elsewhere" / "dataset.json", world.root / "dataset.json"):
        said = _refused(capsys, ["dataset", *world.write(), "--out", str(place)])
        assert "forget" in said and not place.exists()


def test_sealed_holdouts_are_sized_from_their_sealed_truth_alone(tmp_path: Path) -> None:
    world = World(tmp_path)
    world.add("good-a")
    world.add("held-z", installation="install-z", split="holdout", sealed=True)
    world.write()
    loaded = registry.load_registry(world.registry)
    [held] = judge.sealed_holdouts(world.root, loaded)
    assert (held.session, held.installation, held.exposed, held.problem) == (
        "held-z",
        "install-z",
        False,
        None,
    )
    # The adjudicated clip: its sealed labels' 20 s and its take and put-back.
    assert (held.seconds, held.stock_actions, held.first_day) == (20.0, 2, date(2026, 10, 9))
    assert held.clips == (world.clips[1],)
    # Too small for either claim: G1 says so, by name.
    assert (
        "held-z holds 0.0 h and 2 stock actions" in judge.gate_g1(Table((), (), ()), [held]).reason
    )
    # Truth that is not the sealed one sizes nothing.
    truth = world.root / "truth" / "sealed-held-z" / "truth.json"
    truth.write_bytes(truth.read_bytes() + b" ")
    [held] = judge.sealed_holdouts(world.root, loaded)
    assert held.problem is not None and "truth is not the one sealed" in held.problem
    # Nor labels that are not the sealed ones.
    (world.root / "labels" / "held-z.jsonl").write_bytes(b"changed")
    [held] = judge.sealed_holdouts(world.root, loaded)
    assert held.problem is not None and "not the ones sealed" in held.problem


@pytest.mark.parametrize("reason", ["unclear_event", "label_disputed", "unlabelled_action"])
def test_a_recording_the_sealed_truth_excludes_counts_for_nothing_toward_g1(
    tmp_path: Path, reason: str
) -> None:
    # Its labels hold a take and a put-back, but the truth never scores it, so the one
    # sealed run would measure none of them.
    world = World(tmp_path)
    world.add("held-z", installation="install-z", split="holdout", sealed=True, excluded_as=reason)
    world.write()
    [held] = judge.sealed_holdouts(world.root, _loaded(world))
    assert held.problem is None
    assert (held.seconds, held.stock_actions) == (0.0, 0)
    reason = judge.gate_g1(Table((), (), ()), [held]).reason
    assert "held-z holds 0.0 h and 0 stock actions adjudicated in its sealed truth" in reason


def _loaded(world: World) -> registry.Registry:
    return registry.load_registry(world.registry)


def test_a_sealed_holdout_is_exposed_once_its_ledger_entry_closes(tmp_path: Path) -> None:
    world = World(tmp_path)
    world.add("held-z", installation="install-z", split="holdout", sealed=True)
    world.add("held-y", installation="install-y", split="holdout", sealed=True)
    world.close_ledger("held-z")
    world.write()
    found = {held.session: held for held in judge.sealed_holdouts(world.root, _loaded(world))}
    assert found["held-z"].exposed and not found["held-y"].exposed
    gate = judge.gate_g1(Table((), (), ()), [replace(found["held-z"], seconds=5 * 3600.0)])
    assert "held-z is exposed" in gate.reason


def test_a_sealed_holdout_recorded_before_the_registration_cannot_test_the_judge(
    tmp_path: Path,
) -> None:
    world = World(tmp_path)
    world.add("held-z", installation="install-z", split="holdout", sealed=True)
    world.write()
    [held] = judge.sealed_holdouts(world.root, _loaded(world))
    early = replace(held, seconds=5 * 3600.0, first_day=date(2026, 10, 1))
    reason = judge.gate_g1(Table((), (), ()), [early]).reason
    assert "held-z was recorded from 2026-10-01" in reason
    assert "not after the features' registration" in reason


#: The row a one-tap action in these outcome files would write to.
ONE_TAP_ROW = "7d1e5c2a-3b4f-4a6d-9e8f-1a2b3c4d5e6f"


def _outcomes(
    path: Path,
    buckets: list[str],
    cards: dict[str, int],
    clips: list[str],
    *,
    truth: str | None = None,
    listed: bool = True,
    extra: list[dict[str, Any]] | None = None,
    rows: list[str] | None = None,
) -> Path:
    run: dict[str, Any] = {
        "every_s": 0.2,
        "actions": [
            {
                "clip": clips[0],
                "event_index": index,
                "bucket": bucket,
                "suggested_inventory_item_id": (rows[index] if rows else ONE_TAP_ROW)
                if bucket.startswith("one_tap")
                else None,
            }
            for index, bucket in enumerate(buckets)
        ],
        "false_cards": [
            {"clip": clip, "t": float(at)} for clip, n in cards.items() for at in range(n)
        ]
        + (extra or []),
    }
    if listed:
        run["clips"] = clips
    document = {
        "schema": OUTCOMES_SCHEMA,
        "labels_sha256": "5" * 64,
        "exact_truth_sha256": truth,
        "runs": [run],
    }
    path.write_text(json.dumps(document), encoding="utf-8")
    return path


def test_a_paired_replay_pairs_false_cards_clip_by_clip_over_the_same_clips(
    tmp_path: Path,
) -> None:
    clips = [f"c{index}" for index in range(8)]
    two = ["needs_a_pick", "one_tap_correct"]
    rule = _outcomes(tmp_path / "rule.json", two, dict.fromkeys(clips, 2), clips)
    judged = _outcomes(tmp_path / "judge.json", ["one_tap_correct"] * 2, {"c0": 1}, clips)
    replay = judge.read_paired_replay(rule, judged)
    assert (replay.rule_false_cards, replay.judge_false_cards) == (16, 1)
    # Eight clips, every one with fewer: 1 in 256 by chance.
    assert (replay.clips_fewer, replay.clips_more) == (8, 0)
    assert replay.false_cards_p == 1 / 256
    assert (replay.improved, replay.worsened, replay.unranked) == (1, 0, 0)
    assert replay.into_dangerous == ()
    # An action that moves into silent_miss or one_tap_wrong is named.
    lost = _outcomes(tmp_path / "lost.json", ["silent_miss", "one_tap_correct"], {}, clips)
    assert judge.read_paired_replay(rule, lost).into_dangerous == (
        "needs_a_pick -> silent_miss: 1",
    )
    # The same bucket on another row is a change no one can rank without truth: it
    # never passes for agreement.
    taps = ["one_tap_unverified"] * 2
    same_rows = _outcomes(tmp_path / "taps.json", taps, {"c0": 1}, clips)
    other_row = _outcomes(
        tmp_path / "row.json",
        taps,
        {"c0": 1},
        clips,
        rows=[ONE_TAP_ROW, "6c5b4a39-2817-4f06-9e5d-4c3b2a190807"],
    )
    flipped = judge.read_paired_replay(same_rows, other_row)
    assert (flipped.improved, flipped.worsened, flipped.unranked) == (0, 0, 1)


def test_a_paired_replay_never_pairs_other_labels_other_clips_or_unreadable_files(
    tmp_path: Path,
) -> None:
    clips = [f"c{index}" for index in range(8)]
    two = ["needs_a_pick", "one_tap_correct"]
    rule = _outcomes(tmp_path / "rule.json", two, dict.fromkeys(clips, 2), clips)
    cases = {
        "different exact_truth_sha256": _outcomes(
            tmp_path / "truth.json", two, {}, clips, truth="6" * 64
        ),
        # Fewer clips read means fewer chances of a false card: never compared.
        "different clips": _outcomes(tmp_path / "fewer.json", two, {}, clips[:6]),
        "does not list the clips": _outcomes(
            tmp_path / "unlisted.json", two, {}, clips, listed=False
        ),
        "not among the clips": _outcomes(
            tmp_path / "stray.json", two, {}, clips, extra=[{"clip": "c99", "t": 1.0}]
        ),
    }
    for said, judged in cases.items():
        with pytest.raises(ValueError, match=said):
            judge.read_paired_replay(rule, judged)
    broken = json.loads(rule.read_text(encoding="utf-8"))
    del broken["runs"][0]["false_cards"]
    path = tmp_path / "broken.json"
    path.write_text(json.dumps(broken), encoding="utf-8")
    with pytest.raises(ValueError, match=r"broken\.json.*false_cards"):
        judge.read_paired_replay(rule, path)


def test_train_and_gates_recheck_consent_as_it_stands_and_refuse_what_it_no_longer_allows(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    for narrowed, said in (
        ({"allowed_uses": ["local_eval"]}, "does not allow training"),
        ({"retention_until": "2026-01-01"}, "past its retention date"),
    ):
        world = World(tmp_path / said.replace(" ", "-"))
        for name, install in (("good-a", "install-a"), ("good-b", "install-b")):
            world.add(name, installation=install)
        world.add("good-c", installation="install-c")
        world.dataset()
        # Consent changes after the table was made: its numbers are already in it.
        world.narrow("good-b", **narrowed)
        out = world.root / "runs" / "reach-judge" / "train"
        argv = ["train", "--dataset", world.out, "--registry", str(world.registry)]
        refused = _refused(capsys, [*argv, "--out", str(out)])
        assert said in refused and "good-b" in refused and "nothing trained" in refused
        assert not out.exists()
        gates = world.root / "runs" / "reach-judge" / "gates"
        argv = ["gates", "--registry", str(world.registry), "--dataset", world.out]
        assert judge.main([*argv, "--out", str(gates)]) == 0
        report = json.loads((gates / "gates-report.json").read_text(encoding="utf-8"))
        [g7] = [gate for gate in report["gates"] if gate["name"] == "G7"]
        assert g7["status"] == "FAIL" and said in g7["reason"]


def test_gates_on_one_installation_say_no_go_and_why(tmp_path: Path) -> None:
    world = World(tmp_path)
    world.add("good-a")
    world.add("ai-labels", installation="install-b", truth=None)
    dataset = world.dataset()
    assert [refusal["session"] for refusal in dataset["refused"]] == ["ai-labels"]
    # Close-shelf misses no judge could recover, and false reaches enough to matter.
    trigger = _receipt()
    trigger["by_setup"]["close_cabinet_wall"]["miss_causes"]["take_putback"].update(
        emitted=20, depth=0, held_to_lens=0
    )
    receipt = world.root / "runs" / "trigger" / "receipt.json"
    receipt.parent.mkdir(parents=True)
    receipt.write_text(json.dumps(trigger), encoding="utf-8")
    out = world.root / "runs" / "reach-judge" / "gates"
    argv = ["gates", "--registry", str(world.registry), "--dataset", world.out]
    assert judge.main([*argv, "--receipt", str(receipt), "--out", str(out)]) == 0
    report = json.loads((out / "gates-report.json").read_text(encoding="utf-8"))
    assert report["verdict"] == "NO-GO"
    status = {gate["name"]: gate["status"] for gate in report["gates"]}
    assert status == {
        "G1": "FAIL",
        "G2": "PENDING",
        "G3": "PENDING",
        "G4": "PENDING",
        "G5": "PASS",
        "G6": "PENDING",
        "G7": "PENDING",
    }
    assert [refusal["session"] for refusal in report["refused"]] == ["ai-labels"]
    text = (out / "gates-report.txt").read_text(encoding="utf-8")
    assert "NO-GO" in text and "G1 FAIL" in text
    # Outside the data root's folders: refused.
    with pytest.raises(SystemExit):
        judge.main([*argv, "--out", str(tmp_path / "elsewhere")])

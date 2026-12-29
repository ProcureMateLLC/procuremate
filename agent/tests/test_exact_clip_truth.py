"""Exact SKU/action scoring must not promote approximate labels or cached inference."""

from __future__ import annotations

import hashlib
import json
from dataclasses import replace
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest

from scripts import evaluate_gemini_clip as harness
from scripts.clip_contract import FrozenRoomCatalog, ProviderAttempt, load_contract
from scripts.clip_measurement import ReadMeasurement, RecordedRead, TokenPrices
from scripts.evaluate_gemini_clip import ClipReads, Movement, Outcome, Run, receipt, score_reads
from scripts.event_labels import ClipLabels, LabelledEvent
from scripts.exact_clip_truth import ExactClipTruth, load_exact_truth, validate_truth


def _labels(*kinds: str) -> ClipLabels:
    return ClipLabels(
        "synthetic",
        "test",
        "arms",
        (0.1, 0.1, 0.8, 0.8),
        10,
        tuple(
            LabelledEvent(
                kind,
                1 + i * 3,
                1.2 + i * 3,
                1.5 + i * 3,
                "Listerine Total Care 500 ml",
                (0.1, 0.1, 0.1, 0.1),
                None,
                None,
            )
            for i, kind in enumerate(kinds)
        ),
    )


def _raw_truth(kinds: tuple[str, ...] = ("take",), *, paired: bool = False) -> dict[str, Any]:
    return {
        "clip": "synthetic",
        "source_sha256": "a" * 64,
        "adjudicated_by": "synthetic test fixture",
        "adjudicated_at": "2026-10-05T12:00:00Z",
        "complete": True,
        "actions": [
            {
                "event_index": i,
                "sku": "listerine-totalcare-mint-500ml",
                "quantity": 2,
                "unit": "bottle",
                "identities": [
                    {
                        "name": "Total Care",
                        "brand": "Listerine",
                        "variant": "Fresh Mint",
                        "size": "500 ml",
                    }
                ],
                "pair_id": "return-1" if paired else None,
            }
            for i, kind in enumerate(kinds)
            if kind in ("take", "putback")
        ],
    }


def _movement(**changes: Any) -> Movement:
    return replace(
        Movement(1.2, "removed", 2, "Total Care", "Listerine", "Fresh Mint", "500 ml", "bottle"),
        **changes,
    )


def _reads(*movements: Movement) -> ClipReads:
    return ClipReads(
        tuple(Outcome((m.t - 0.2, m.t + 0.3), "change", m) for m in movements),
        1,
        2,
        (0.25,),
        0,
        0,
        ("synthetic",),
    )


@pytest.mark.parametrize(
    ("changed", "verdict"),
    [
        ({"name": "Listerine", "variant": "Zero", "size": "1 L"}, "wrong product"),
        ({"variant": "Zero"}, "wrong product"),
        ({"size": "1 L"}, "wrong product"),
        ({"brand": "Leader"}, "wrong product"),
        ({"quantity": 1}, "wrong quantity"),
        ({"quantity": 3}, "wrong quantity"),
        ({"unit": "each"}, "wrong unit"),
        ({"direction": "added"}, "wrong direction"),
    ],
)
def test_exact_score_rejects_wrong_identity_quantity_unit_or_direction(
    changed: dict[str, Any],
    verdict: str,
) -> None:
    truth = ExactClipTruth.model_validate(_raw_truth())
    [action] = score_reads(_labels("take"), _reads(_movement(**changed)), truth=truth).actions
    assert action.verdict == verdict


def test_quantity_two_and_explicit_identity_match_without_fuzzy_words() -> None:
    truth = ExactClipTruth.model_validate(_raw_truth())
    [action] = score_reads(
        _labels("take"), _reads(_movement(name=" TOTAL  CARE ", brand="listerine")), truth=truth
    ).actions
    assert action.verdict == "right"
    raw = _raw_truth()
    raw["actions"][0]["identities"] = [
        {"name": "Nitrile gloves", "brand": "", "variant": "small", "size": "100 count"}
    ]
    raw["actions"][0]["unit"] = "box"
    gloves = _movement(name="Vinyl gloves", brand="", variant="small", size="100 count", unit="box")
    assert harness.product_matches("Nitrile gloves small", gloves)  # old diagnostic false positive
    [action] = score_reads(
        _labels("take"), _reads(gloves), truth=ExactClipTruth.model_validate(raw)
    ).actions
    assert action.verdict == "wrong product"


def _receipt(
    labels: ClipLabels,
    reads: ClipReads,
    truth: ExactClipTruth | None,
    *,
    catalog: FrozenRoomCatalog | None = None,
) -> str:
    contract = load_contract()
    return receipt(
        contract,
        contract.model,
        [Run(0.2, ((labels, "test", reads),))],
        header=["SYNTHETIC SCORING TEST, NOT MODEL MEASUREMENT"],
        exact_truth={labels.clip: truth} if truth else None,
        room_catalog=catalog,
    )


def _value(text: str, name: str) -> str:
    [line] = [line for line in text.splitlines() if line.startswith(name)]
    return line[len(name) :].strip()


def test_old_labels_are_diagnostic_and_missing_truth_never_passes_acceptance() -> None:
    text = _receipt(_labels("take"), _reads(_movement()), None)
    assert "Acceptance: NOT_ACCEPTED" in text
    assert "DIAGNOSTIC ONLY" in text
    assert _value(text, "exact sample result") == "INSUFFICIENT_TRUTH"
    assert _value(text, "clips without exact truth") == "1"


@pytest.mark.parametrize(
    "quantities,expected",
    [((2, 2), "$0.000500"), ((1, 2), "$0.001000"), ((1, 1), "UNKNOWN")],
)
def test_cost_per_correct_uses_exact_actions_and_all_call_cost(
    quantities: tuple[int, int], expected: str
) -> None:
    labels = _labels("take", "putback")
    truth = ExactClipTruth.model_validate(_raw_truth(("take", "putback"), paired=True))
    measured = ReadMeasurement(
        "synthetic",
        1.0,
        (ProviderAttempt("synthetic", 200, 0.5, 1000, 0, "success"),),
        TokenPrices(Decimal(1), Decimal(2), "test rates"),
    )
    reads = replace(
        _reads(
            _movement(quantity=quantities[0]),
            _movement(t=4.2, direction="added", quantity=quantities[1]),
        ),
        fresh_reads=1,
        provider_reads=(RecordedRead(measured, False),),
    )
    text = _receipt(labels, reads, truth)
    assert _value(text, "original estimate USD per exact correct action") == expected


def test_complete_pair_requires_both_exact_actions_once_and_exposes_silent_misses() -> None:
    labels = _labels("take", "putback")
    truth = ExactClipTruth.model_validate(_raw_truth(("take", "putback"), paired=True))
    take, putback = _movement(), _movement(t=4.2, direction="added")
    text = _receipt(labels, _reads(take, putback), truth)
    assert _value(text, "complete exact take/return pairs") == "1"
    assert _value(text, "exact sample result") == "PASS"
    for movements, missing, duplicate in [((take,), "1", "0"), ((take, take, putback), "0", "1")]:
        text = _receipt(labels, _reads(*movements), truth)
        assert _value(text, "complete exact take/return pairs") == "0"
        assert _value(text, "silent missed actions") == missing
        assert _value(text, "duplicate actions") == duplicate
        assert _value(text, "exact sample result") == "FAIL"


def test_negative_clip_counts_false_changes_without_claiming_action_or_pair_accuracy() -> None:
    labels = _labels("touch_no_change")
    truth = ExactClipTruth.model_validate(_raw_truth(("touch_no_change",)))
    text = _receipt(labels, _reads(_movement()), truth)
    assert _value(text, "changes without a stock action") == "1"
    assert _value(text, "adjudicated stock actions") == "0"
    assert _value(text, "explicit take/return pairs") == "0"
    assert _value(text, "exact sample result") == "FAIL"


@pytest.mark.parametrize(
    "change",
    [
        lambda raw: raw["actions"][0].update(quantity=True),
        lambda raw: raw["actions"][0].update(quantity=0),
        lambda raw: raw["actions"][0].update(quantity=float("nan")),
        lambda raw: raw["actions"][0].update(quantity=float("inf")),
        lambda raw: raw["actions"][0].update(event_index=True),
        lambda raw: raw["actions"][0].update(unit="case"),
        lambda raw: raw["actions"][0]["identities"][0].pop("size"),
        lambda raw: raw.update(adjudicated_by=" "),
        lambda raw: raw.update(adjudicated_at="2026-10-05T12:00:00"),
        lambda raw: raw.update(complete=False),
        lambda raw: raw.update(complete=1),
        lambda raw: raw.update(extra_field="silently ignored"),
    ],
)
def test_malformed_truth_is_rejected(change: Any) -> None:
    raw = _raw_truth()
    change(raw)
    with pytest.raises(ValueError):
        ExactClipTruth.model_validate(raw)


@pytest.mark.parametrize("case", ["partial", "duplicate", "unpaired", "wrong_quantity", "unclear"])
def test_truth_must_completely_cover_labels_and_define_valid_pairs(case: str) -> None:
    kinds = ("take", "putback", "unclear") if case == "unclear" else ("take", "putback")
    raw = _raw_truth(kinds, paired=True)
    if case == "partial":
        raw["actions"].pop()
    if case == "unpaired":
        raw["actions"][1].pop("pair_id")
    if case == "duplicate":
        raw["actions"].append(raw["actions"][0])
    if case == "wrong_quantity":
        raw["actions"][1]["quantity"] = 1
    with pytest.raises(ValueError):
        validate_truth(ExactClipTruth.model_validate(raw), _labels(*kinds))


def test_manifest_is_bound_to_labels_and_rejects_ambiguous_skus(tmp_path: Path) -> None:
    labels = tmp_path / "labels.jsonl"
    labels.write_text("fixture labels", encoding="utf-8")
    raw: dict[str, Any] = {
        "version": 1,
        "labels_sha256": hashlib.sha256(labels.read_bytes()).hexdigest(),
        "clips": [_raw_truth(("take", "putback"))],
    }
    path = tmp_path / "truth.json"
    path.write_text(json.dumps(raw), encoding="utf-8")
    assert set(load_exact_truth(path, labels, [_labels("take", "putback")])) == {"synthetic"}
    raw["clips"][0]["actions"][1]["sku"] = "different-sku-same-identity"
    path.write_text(json.dumps(raw), encoding="utf-8")
    with pytest.raises(ValueError, match="more than one SKU"):
        load_exact_truth(path, labels, [_labels("take", "putback")])
    labels.write_text("changed labels", encoding="utf-8")
    with pytest.raises(ValueError, match="labels_sha256"):
        load_exact_truth(path, labels, [_labels("take", "putback")])


@pytest.mark.parametrize("value", [True, 1.0, float("nan"), float("inf")])
def test_json_manifest_rejects_invalid_version_numbers(tmp_path: Path, value: object) -> None:
    labels = tmp_path / "labels.jsonl"
    labels.write_text("fixture labels", encoding="utf-8")
    path = tmp_path / "truth.json"
    path.write_text(
        json.dumps(
            {
                "version": value,
                "labels_sha256": hashlib.sha256(labels.read_bytes()).hexdigest(),
                "clips": [_raw_truth()],
            }
        ),
        encoding="utf-8",
    )
    with pytest.raises(ValueError):
        load_exact_truth(path, labels, [_labels("take")])


def test_truth_for_another_video_is_refused_before_any_inference(tmp_path: Path) -> None:
    video = tmp_path / "synthetic.mp4"
    video.write_bytes(b"not real footage; hashing only")
    task = harness._Task(_labels("take"), video, 0.2, tmp_path, "synthetic", True, "a" * 64)
    with pytest.raises(ValueError, match="source_sha256"):
        harness._run(task)


def test_fresh_cli_refuses_saved_replies_before_touching_models(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    (tmp_path / "prior-reply.json").write_text("{}", encoding="utf-8")
    monkeypatch.setattr(
        "sys.argv",
        [
            "evaluate_gemini_clip",
            "--fresh",
            "--footage",
            str(tmp_path),
            "--replies",
            str(tmp_path),
            "--output",
            str(tmp_path / "new.txt"),
            "--baseline-prompt",
        ],
    )
    with pytest.raises(SystemExit) as error:
        harness.main()
    assert error.value.code == 2


def _catalog() -> FrozenRoomCatalog:
    return FrozenRoomCatalog.model_validate(
        {
            "contract": "room-catalog-v1",
            "snapshot_id": "sha256:" + "b" * 64,
            "room_id": "11111111-1111-4111-8111-111111111111",
            "truncated": False,
            "items": [
                {
                    "inventory_item_id": "22222222-2222-4222-8222-222222222222",
                    "canonical_item_id": None,
                    "display_name": "Listerine Total Care Fresh Mint 500 ml",
                    "canonical_name": "",
                    "brand": "Listerine",
                    "unit_name": "bottle",
                }
            ],
        }
    )


def _catalog_truth(*kinds: str, absent: bool = False, paired: bool = False) -> ExactClipTruth:
    catalog = _catalog()
    raw = _raw_truth(kinds or ("take",), paired=paired)
    raw["room_catalog_sha256"] = catalog.sha256
    for action in raw["actions"]:
        action["catalog_target"] = {
            "inventory_item_id": None if absent else catalog.items[0].inventory_item_id
        }
    return ExactClipTruth.model_validate(raw)


def _selected(**changes: Any) -> Movement:
    return replace(
        _movement(
            catalog_status="matched", inventory_item_id=_catalog().items[0].inventory_item_id
        ),
        **changes,
    )


@pytest.mark.parametrize(
    "changes,expected",
    [
        ({}, "right"),
        ({"inventory_item_id": "33333333-3333-4333-8333-333333333333"}, "wrong target"),
        ({"catalog_status": "not_on_list", "inventory_item_id": None}, "wrong target"),
        ({"catalog_status": "uncertain", "inventory_item_id": None}, "abstained"),
        ({"catalog_status": None, "inventory_item_id": None}, "missing selection"),
    ],
)
def test_catalog_selection_is_scored_separately_from_observed_product(
    changes: dict[str, Any], expected: str
) -> None:
    truth = _catalog_truth()
    [action] = score_reads(_labels("take"), _reads(_selected(**changes)), truth=truth).actions
    assert action.verdict == "right"
    assert action.catalog_verdict == expected
    text = _receipt(_labels("take"), _reads(_selected(**changes)), truth, catalog=_catalog())
    assert _value(text, "exact observed-label sample result") == "PASS"
    assert _value(text, "exact catalog sample result") == (
        "PASS" if expected == "right" else "FAIL"
    )
    assert "Acceptance: NOT_ACCEPTED" in text


def test_catalog_match_cannot_hide_wrong_quantity_or_observed_identity() -> None:
    for changes in ({"quantity": 1}, {"name": "Another product"}, {"direction": "added"}):
        reads = _reads(_selected(**changes))
        text = _receipt(_labels("take"), reads, _catalog_truth(), catalog=_catalog())
        assert _value(text, "selected catalog target correct once") == "1"
        assert _value(text, "observed tuple and catalog target correct once") == "0"
        assert _value(text, "exact catalog sample result") == "FAIL"


@pytest.mark.parametrize("status", ["not_on_list", "uncertain", "matched"])
def test_explicit_absent_product_requires_not_on_list_without_an_id(status: str) -> None:
    movement = _selected(
        catalog_status=status,
        inventory_item_id=_catalog().items[0].inventory_item_id if status == "matched" else None,
    )
    text = _receipt(
        _labels("take"), _reads(movement), _catalog_truth(absent=True), catalog=_catalog()
    )
    assert _value(text, "exact catalog sample result") == (
        "PASS" if status == "not_on_list" else "FAIL"
    )


def test_catalog_target_missing_from_truth_is_not_an_absent_product() -> None:
    raw = _catalog_truth().model_dump()
    raw["actions"][0].pop("catalog_target")
    truth = ExactClipTruth.model_validate(raw)
    text = _receipt(_labels("take"), _reads(_selected()), truth, catalog=_catalog())
    assert _value(text, "actions without adjudicated catalog targets") == "1"
    assert _value(text, "exact catalog sample result") == "INSUFFICIENT_TRUTH"


def test_catalog_pairs_require_both_full_tuples_once_and_report_duplicates() -> None:
    labels = _labels("take", "putback")
    truth = _catalog_truth("take", "putback", paired=True)
    take, putback = _selected(), _selected(t=4.2, direction="added")
    for moves, expected in [
        ((take, putback), "PASS"),
        ((take,), "FAIL"),
        ((take, take, putback), "FAIL"),
        (
            (take, replace(putback, inventory_item_id="33333333-3333-4333-8333-333333333333")),
            "FAIL",
        ),
    ]:
        text = _receipt(labels, _reads(*moves), truth, catalog=_catalog())
        assert _value(text, "complete exact catalog take/return pairs") == (
            "1" if expected == "PASS" else "0"
        )
        assert _value(text, "exact catalog sample result") == expected


def test_catalog_negative_clip_cannot_pass_with_a_false_change() -> None:
    labels = _labels("touch_no_change")
    truth = _catalog_truth("touch_no_change")
    for reads, result in [(_reads(), "PASS"), (_reads(_selected()), "FAIL")]:
        text = _receipt(labels, reads, truth, catalog=_catalog())
        assert _value(text, "exact catalog sample result") == result
        assert _value(text, "selected catalog target correct once") == "0"
        assert "Zero adjudicated actions or pairs gives no evidence for that category" in text


def test_receipt_refuses_wrong_catalog_binding_even_when_called_without_cli() -> None:
    raw = _catalog().wire()
    raw["items"][0]["display_name"] = "Changed product with same claimed snapshot"
    with pytest.raises(ValueError, match="catalog"):
        _receipt(
            _labels("take"),
            _reads(_selected()),
            _catalog_truth(),
            catalog=FrozenRoomCatalog.model_validate(raw),
        )


def test_same_annotated_truth_still_scores_the_unchanged_baseline() -> None:
    text = _receipt(_labels("take"), _reads(_movement()), _catalog_truth())
    assert _value(text, "exact sample result") == "PASS"
    assert "exact catalog sample result" not in text


@pytest.mark.parametrize("correct_id,expected", [(True, "$0.001000"), (False, "UNKNOWN")])
def test_cost_per_catalog_action_requires_correct_target_and_observed_tuple(
    correct_id: bool, expected: str
) -> None:
    measured = ReadMeasurement(
        "synthetic",
        1.0,
        (ProviderAttempt("synthetic", 200, 0.5, 1000, 0, "success"),),
        TokenPrices(Decimal(1), Decimal(2), "test rates"),
    )
    movement = (
        _selected() if correct_id else _selected(catalog_status="uncertain", inventory_item_id=None)
    )
    reads = replace(
        _reads(movement), fresh_reads=1, provider_reads=(RecordedRead(measured, False),)
    )
    text = _receipt(_labels("take"), reads, _catalog_truth(), catalog=_catalog())
    assert _value(text, "original estimate USD per exact catalog action") == expected
    assert _value(text, "original estimate USD per exact observed action") == "$0.001000"


def test_catalog_truth_preflight_checks_all_selected_clips_before_any_work(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    catalog_path = tmp_path / "catalog.json"
    catalog_path.write_text(json.dumps(_catalog().wire()), encoding="utf-8")
    first = _labels("take")
    second = replace(first, clip="synthetic-second")
    raw = _catalog_truth().model_dump()
    raw.update(clip=second.clip, room_catalog_sha256="c" * 64)
    monkeypatch.setattr(harness, "load_labels", lambda _path: [first, second])
    monkeypatch.setattr(
        harness,
        "load_exact_truth",
        lambda *_args: {
            first.clip: _catalog_truth(),
            second.clip: ExactClipTruth.model_validate(raw),
        },
    )

    def unexpected_work(*_args: Any, **_kwargs: Any) -> Any:
        pytest.fail("truth binding must be checked for every clip before footage or provider work")

    monkeypatch.setattr(harness, "find_video", unexpected_work)
    monkeypatch.setattr(harness, "_run", unexpected_work)
    monkeypatch.setattr(
        "sys.argv",
        [
            "evaluation",
            "--footage",
            str(tmp_path),
            "--replies",
            str(tmp_path / "replies"),
            "--output",
            str(tmp_path / "receipt.txt"),
            "--room-catalog",
            str(catalog_path),
            "--clip-contract",
            "room-catalog-v1",
            "--exact-truth",
            str(tmp_path / "truth.json"),
            "--clips",
            "synthetic",
            "--cadences",
            "0.2",
        ],
    )
    with pytest.raises(SystemExit) as error:
        harness.main()
    assert error.value.code == 2
    assert "room_catalog_sha256 does not match the frozen room catalog" in capsys.readouterr().err
    assert not (tmp_path / "receipt.txt").exists()
    assert not (tmp_path / "replies").exists()


@pytest.mark.parametrize("workers", [1, 2])
def test_source_truth_preflight_rejects_later_video_before_any_paid_task(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    workers: int,
) -> None:
    first = _labels("take")
    second = replace(first, clip="synthetic-second")
    video = tmp_path / "synthetic.mp4"
    video.write_bytes(b"synthetic source binding, no images or inference")
    truth = _raw_truth()
    truth["source_sha256"] = hashlib.sha256(video.read_bytes()).hexdigest()
    wrong = _raw_truth()
    wrong["clip"] = second.clip
    monkeypatch.setattr(harness, "load_labels", lambda _path: [first, second])
    monkeypatch.setattr(
        harness,
        "load_exact_truth",
        lambda *_args: {
            first.clip: ExactClipTruth.model_validate(truth),
            second.clip: ExactClipTruth.model_validate(wrong),
        },
    )
    monkeypatch.setattr(harness, "find_video", lambda *_args: video)

    def unexpected_run(_task: harness._Task) -> harness._Done:
        pytest.fail("all source bindings must be checked before a paid task can start")

    monkeypatch.setattr(harness, "_run", unexpected_run)
    monkeypatch.setattr(
        "sys.argv",
        [
            "evaluation",
            "--footage",
            str(tmp_path),
            "--replies",
            str(tmp_path / "replies"),
            "--output",
            str(tmp_path / "receipt.txt"),
            "--exact-truth",
            str(tmp_path / "truth.json"),
            "--clips",
            "synthetic",
            "--workers",
            str(workers),
            "--baseline-prompt",
        ],
    )
    with pytest.raises(SystemExit) as error:
        harness.main()
    assert error.value.code == 2
    assert (
        "synthetic-second: exact truth source_sha256 does not match the video"
        in capsys.readouterr().err
    )
    assert not (tmp_path / "receipt.txt").exists()


def test_partial_catalog_truth_cannot_produce_a_cost_per_correct_action() -> None:
    raw = _catalog_truth("take", "putback", paired=True).model_dump()
    raw["actions"][1].pop("catalog_target")
    truth = ExactClipTruth.model_validate(raw)
    measured = ReadMeasurement(
        "synthetic",
        1.0,
        (ProviderAttempt("synthetic", 200, 0.5, 1000, 0, "success"),),
        TokenPrices(Decimal(1), Decimal(2), "test rates"),
    )
    reads = replace(
        _reads(_selected(), _selected(t=4.2, direction="added")),
        fresh_reads=1,
        provider_reads=(RecordedRead(measured, False),),
    )
    text = _receipt(_labels("take", "putback"), reads, truth, catalog=_catalog())
    assert _value(text, "exact catalog sample result") == "INSUFFICIENT_TRUTH"
    assert _value(text, "actions with adjudicated catalog targets") == "1"
    assert _value(text, "actions without adjudicated catalog targets") == "1"
    assert _value(text, "original estimate USD per exact catalog action") == "UNKNOWN"


def test_truncated_catalog_cannot_pass_even_without_labelled_stock_actions() -> None:
    raw_catalog = _catalog().wire()
    raw_catalog.update(truncated=True, items=[])
    catalog = FrozenRoomCatalog.model_validate(raw_catalog)
    raw_truth = _raw_truth(("touch_no_change",))
    raw_truth["room_catalog_sha256"] = catalog.sha256
    text = _receipt(
        _labels("touch_no_change"),
        _reads(),
        ExactClipTruth.model_validate(raw_truth),
        catalog=catalog,
    )
    assert _value(text, "exact catalog sample result") == "INSUFFICIENT_TRUTH"


def test_catalog_questions_and_misses_never_become_correct_null_targets() -> None:
    reads = ClipReads((Outcome((1, 1.5), "label unreadable", _selected()),), 1, 2, (), 0, 0, ())
    text = _receipt(_labels("take"), reads, _catalog_truth(absent=True), catalog=_catalog())
    assert _value(text, "catalog-labelled actions only asked about") == "1"
    assert _value(text, "selected catalog target correct once") == "0"
    assert _value(text, "exact catalog sample result") == "FAIL"


# --- Truth v2: allowlisted adjudicators, attestations, unresolved fields, exclusions ----


def _v2_clip(kinds: tuple[str, ...] = ("take",), **changes: Any) -> dict[str, Any]:
    """A truth v2 clip: an allowlisted adjudicator and the three recorded caveats."""
    raw = _raw_truth(kinds)
    raw.update(
        adjudicated_by="reviewer_a",
        blind_to_model_outputs=True,
        watched_original_video=True,
        shelf_count="not_recorded",
    )
    for action in raw["actions"]:
        action.update(quantity_status="certain", identity_status="certain")
    raw.update(changes)
    return raw


def _unresolved_quantity(raw: dict[str, Any], index: int = 0) -> dict[str, Any]:
    raw["actions"][index].update(
        quantity=None, quantity_status="unresolved", unresolved_reason="physical_count_pending"
    )
    return raw


def _unresolved_identity(raw: dict[str, Any], index: int = 0) -> dict[str, Any]:
    raw["actions"][index].update(
        sku=None,
        unit=None,
        identities=[],
        pair_id=None,
        identity_status="unresolved",
        unresolved_reason="not_visible",
    )
    return raw


def _write_manifest(
    tmp_path: Path, version: int, clips: list[dict[str, Any]], **extra: Any
) -> tuple[Path, Path]:
    tmp_path.mkdir(parents=True, exist_ok=True)
    labels = tmp_path / "labels.jsonl"
    labels.write_text("fixture labels", encoding="utf-8")
    path = tmp_path / "truth.json"
    raw = {
        "version": version,
        "labels_sha256": hashlib.sha256(labels.read_bytes()).hexdigest(),
        "clips": clips,
        **extra,
    }
    path.write_text(json.dumps(raw), encoding="utf-8")
    return path, labels


def test_a_v2_manifest_loads_beside_v1_with_its_attestations(tmp_path: Path) -> None:
    path, labels = _write_manifest(tmp_path, 2, [_v2_clip(("take", "putback"))])
    truth = load_exact_truth(path, labels, [_labels("take", "putback")])
    assert truth.version == 2 and truth.excluded == ()
    clip = truth["synthetic"]
    assert (clip.blind_to_model_outputs, clip.watched_original_video) == (True, True)
    assert clip.shelf_count == "not_recorded"
    v1_path, v1_labels = _write_manifest(tmp_path / "v1", 1, [_raw_truth(("take", "putback"))])
    old = load_exact_truth(v1_path, v1_labels, [_labels("take", "putback")])
    assert old.version == 1 and old["synthetic"].blind_to_model_outputs is None


@pytest.mark.parametrize("adjudicator", ["synthetic test fixture", "Reviewer_A", "claude", ""])
def test_truth_v2_names_only_an_allowlisted_adjudicator(tmp_path: Path, adjudicator: str) -> None:
    path, labels = _write_manifest(tmp_path, 2, [_v2_clip(adjudicated_by=adjudicator)])
    with pytest.raises(ValueError):
        load_exact_truth(path, labels, [_labels("take")])


@pytest.mark.parametrize(
    "field", ["blind_to_model_outputs", "watched_original_video", "shelf_count"]
)
def test_truth_v2_records_every_caveat(tmp_path: Path, field: str) -> None:
    raw = _v2_clip()
    raw.pop(field)
    path, labels = _write_manifest(tmp_path, 2, [raw])
    with pytest.raises(ValueError, match=field):
        load_exact_truth(path, labels, [_labels("take")])


@pytest.mark.parametrize(
    "change",
    [
        lambda raw: raw.update(
            adjudicated_by="reviewer_a",
            blind_to_model_outputs=False,
            watched_original_video=True,
            shelf_count="not_recorded",
        ),
        lambda raw: _unresolved_quantity(raw),
        lambda raw: _unresolved_identity(raw),
    ],
    ids=["attestations", "unresolved-quantity", "unresolved-identity"],
)
def test_truth_v1_carries_none_of_v2s_fields(tmp_path: Path, change: Any) -> None:
    raw = _raw_truth()
    change(raw)
    path, labels = _write_manifest(tmp_path, 1, [raw])
    with pytest.raises(ValueError, match="version 1"):
        load_exact_truth(path, labels, [_labels("take")])


@pytest.mark.parametrize(
    "change",
    [
        # A null quantity is only ever an explicitly unresolved one, with its reason.
        lambda raw: raw["actions"][0].update(quantity=None),
        lambda raw: _unresolved_quantity(raw)["actions"][0].update(unresolved_reason=None),
        lambda raw: _unresolved_quantity(raw)["actions"][0].update(quantity=2),
        lambda raw: raw["actions"][0].update(unresolved_reason="physical_count_pending"),
        lambda raw: raw["actions"][0].update(unresolved_reason="a free-text note"),
        # An unresolved identity names no SKU, unit, identity, target or pair.
        lambda raw: _unresolved_identity(raw)["actions"][0].update(sku="some-sku"),
        lambda raw: _unresolved_identity(raw)["actions"][0].update(unit="bottle"),
        lambda raw: _unresolved_identity(raw)["actions"][0].update(pair_id="return-1"),
        lambda raw: _unresolved_identity(raw)["actions"][0].update(
            catalog_target={"inventory_item_id": None}
        ),
        # A resolved identity still needs one.
        lambda raw: raw["actions"][0].update(identities=[]),
        lambda raw: raw["actions"][0].update(sku=None),
    ],
)
def test_unresolved_fields_are_explicit_and_consistent(change: Any) -> None:
    raw = _v2_clip()
    change(raw)
    with pytest.raises(ValueError):
        ExactClipTruth.model_validate(raw)


def test_an_unresolved_quantity_is_never_scored_right_and_never_fails() -> None:
    truth = ExactClipTruth.model_validate(_unresolved_quantity(_v2_clip()))
    [action] = score_reads(_labels("take"), _reads(_movement()), truth=truth).actions
    assert action.verdict == "quantity unresolved"
    # A wrong direction is still wrong: it does not need the quantity.
    [action] = score_reads(
        _labels("take"), _reads(_movement(direction="added")), truth=truth
    ).actions
    assert action.verdict == "wrong direction"
    text = _receipt(_labels("take"), _reads(_movement()), truth)
    assert _value(text, "quantity unresolved (not scored)") == "1"
    assert _value(text, "exact SKU/identity/unit/direction/quantity once") == "0"
    assert _value(text, "exact sample result") == "INSUFFICIENT_TRUTH"
    # An actual error beside it still fails the sample.
    both = ExactClipTruth.model_validate(_unresolved_quantity(_v2_clip(("take", "putback"))))
    wrong = _reads(_movement(), _movement(t=4.2, direction="added", quantity=5))
    text = _receipt(_labels("take", "putback"), wrong, both)
    assert _value(text, "exact sample result") == "FAIL"


def test_an_unresolved_identity_is_never_scored_right() -> None:
    truth = ExactClipTruth.model_validate(_unresolved_identity(_v2_clip()))
    [action] = score_reads(_labels("take"), _reads(_movement()), truth=truth).actions
    assert action.verdict == "identity unresolved"
    text = _receipt(_labels("take"), _reads(_movement()), truth)
    assert _value(text, "identity unresolved (not scored)") == "1"
    assert _value(text, "exact sample result") == "INSUFFICIENT_TRUTH"
    assert "SKU unresolved" in text


def test_an_unresolved_quantity_leaves_one_tap_unverified() -> None:
    raw = _unresolved_quantity(_v2_clip())
    raw["room_catalog_sha256"] = _catalog().sha256
    raw["actions"][0]["catalog_target"] = {
        "inventory_item_id": _catalog().items[0].inventory_item_id
    }
    truth = ExactClipTruth.model_validate(raw)
    [action] = score_reads(_labels("take"), _reads(_selected()), truth=truth).actions
    assert action.catalog_verdict == "right"
    reviewed = harness._reviewed(action.event, action.truth)
    assert reviewed is not None and reviewed.quantity is None


@pytest.mark.parametrize(
    ("changed", "verdict"),
    [
        ({"name": "A Completely Different Product"}, "wrong product"),
        ({"unit": "box"}, "wrong unit"),
    ],
)
def test_an_unresolved_quantity_still_scores_the_identity_it_settled(
    changed: dict[str, Any], verdict: str
) -> None:
    truth = ExactClipTruth.model_validate(_unresolved_quantity(_v2_clip()))
    reads = _reads(_movement(**changed))
    [action] = score_reads(_labels("take"), reads, truth=truth).actions
    assert action.verdict == verdict
    text = _receipt(_labels("take"), reads, truth)
    assert _value(text, "quantity unresolved (not scored)") == "0"
    assert _value(text, "exact sample result") == "FAIL"


def _unresolved_catalog_truth() -> ExactClipTruth:
    raw = _unresolved_quantity(_v2_clip())
    raw["room_catalog_sha256"] = _catalog().sha256
    raw["actions"][0]["catalog_target"] = {
        "inventory_item_id": _catalog().items[0].inventory_item_id
    }
    return ExactClipTruth.model_validate(raw)


def test_an_unresolved_quantity_leaves_the_catalog_sample_insufficient_never_failed() -> None:
    truth = _unresolved_catalog_truth()
    text = _receipt(_labels("take"), _reads(_selected()), truth, catalog=_catalog())
    assert _value(text, "exact observed-label sample result") == "INSUFFICIENT_TRUTH"
    assert _value(text, "selected catalog target correct once") == "1"
    assert _value(text, "observed tuple and catalog target correct once") == "0"
    assert _value(text, "catalog target correct once, observed tuple unresolved") == "1"
    assert _value(text, "exact catalog sample result") == "INSUFFICIENT_TRUTH"
    # A wrong target, or a wrong settled identity, is still an error.
    other = "33333333-3333-4333-8333-333333333333"
    for reads in (_reads(_selected(inventory_item_id=other)), _reads(_selected(unit="box"))):
        text = _receipt(_labels("take"), reads, truth, catalog=_catalog())
        assert _value(text, "exact catalog sample result") == "FAIL"


def test_excluded_clips_are_listed_and_never_scored(tmp_path: Path) -> None:
    two = [_labels("take"), replace(_labels("take"), clip="synthetic-excluded")]
    excluded = [{"clip": "synthetic-excluded", "reason": "label_disputed"}]
    path, labels = _write_manifest(tmp_path, 2, [_v2_clip()], excluded=excluded)
    truth = load_exact_truth(path, labels, two)
    assert set(truth) == {"synthetic"}
    assert [(item.clip, item.reason) for item in truth.excluded] == [
        ("synthetic-excluded", "label_disputed")
    ]
    contract = load_contract()
    text = receipt(
        contract,
        contract.model,
        [Run(0.2, tuple((clip, "test", _reads(_movement())) for clip in two))],
        header=["SYNTHETIC SCORING TEST, NOT MODEL MEASUREMENT"],
        exact_truth=truth,
    )
    assert "Excluded from exact truth: synthetic-excluded (label_disputed)" in text
    assert _value(text, "clips without exact truth") == "1"
    assert _value(text, "exact sample result") == "INSUFFICIENT_TRUTH"


@pytest.mark.parametrize(
    "excluded",
    [
        [{"clip": "synthetic", "reason": "label_disputed"}],
        [{"clip": "elsewhere", "reason": "label_disputed"}],
        [{"clip": "synthetic-excluded", "reason": "a free-text reason"}],
        [{"clip": "synthetic-excluded", "reason": "label_disputed"}] * 2,
    ],
    ids=["adjudicated", "unlabelled", "free-text", "repeated"],
)
def test_an_exclusion_is_one_labelled_unadjudicated_clip_with_a_coded_reason(
    tmp_path: Path, excluded: list[dict[str, str]]
) -> None:
    two = [_labels("take"), replace(_labels("take"), clip="synthetic-excluded")]
    path, labels = _write_manifest(tmp_path, 2, [_v2_clip()], excluded=excluded)
    with pytest.raises(ValueError):
        load_exact_truth(path, labels, two)


def test_truth_v1_lists_no_exclusions(tmp_path: Path) -> None:
    excluded = [{"clip": "synthetic-excluded", "reason": "label_disputed"}]
    path, labels = _write_manifest(tmp_path, 1, [_raw_truth()], excluded=excluded)
    with pytest.raises(ValueError, match="version 1"):
        load_exact_truth(path, labels, [_labels("take")])


def test_the_receipt_names_truth_v2_and_its_caveats() -> None:
    truth = ExactClipTruth.model_validate(
        _v2_clip(blind_to_model_outputs=False, shelf_count="mismatch")
    )
    text = _receipt(_labels("take"), _reads(_movement()), truth)
    assert (
        "human-adjudicated (blind: no; watched original video: yes); "
        "shelf-count reconciled: no (1 clip)" in text
    )
    v1 = _receipt(_labels("take"), _reads(_movement()), ExactClipTruth.model_validate(_raw_truth()))
    assert "exact truth v1 (adjudicated_by recorded, not attested)" in v1

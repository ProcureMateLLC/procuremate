"""The Gemini evaluation: the helper's own clips, its own mapping, and the scoring."""

from __future__ import annotations

import base64
import functools
import hashlib
import inspect
import json
import shutil
import sys
import warnings
from collections.abc import Callable, Sequence
from dataclasses import replace
from datetime import datetime
from decimal import Decimal
from pathlib import Path
from typing import Any

import cv2
import numpy as np
import pytest

from procuremate_agent.cameras.jpeg import encode_jpeg
from procuremate_agent.cloud.transport import CloudTransport
from procuremate_agent.inference import clip, pipeline
from procuremate_agent.inference.clip import ClipConfig
from procuremate_agent.inference.reach import PoseSample, ReachConfig
from procuremate_agent.inference.rolling_buffer import RollingFrameBuffer
from procuremate_agent.inference.semantic_observation import QuantityEvidence
from scripts import clip_contract, dataset_registry, room_catalog
from scripts import evaluate_event_detection as event_detection
from scripts import evaluate_gemini_clip as harness
from scripts.clip_contract import (
    ROOM_CATALOG_CONTRACT,
    FrozenRoomCatalog,
    GeminiClient,
    GeminiError,
    ProviderAttempt,
    ReadingMalformedError,
    Reply,
    VariantClipContract,
    frame_label,
    load_catalog_contract,
    load_contract,
    load_variant,
)
from scripts.clip_measurement import ReadMeasurement, RecordedRead, TokenPrices
from scripts.evaluate_event_detection import EPOCH, live_frames
from scripts.evaluate_gemini_clip import (
    ClipReads,
    ContractRecognizer,
    Movement,
    Outcome,
    ReplyBook,
    Run,
    read_frames,
    receipt,
    score_reads,
)
from scripts.event_labels import ClipLabels, LabelledEvent
from scripts.exact_clip_truth import ExactClipTruth
from scripts.reviewer_scorecard import DEPLOYED_UNIT_RULE, ReviewerOutcome, card_type
from scripts.room_catalog import FactRow, GateFacts, bind_gate_facts, gate_state
from scripts.source_pins import INPUT_FILES, READ_FILES
from scripts.spend_guard import BudgetExhausted, SpendLedger, estimated_usd_per_read

CONTRACT = load_contract()
ZONE = (0.2, 0.2, 0.6, 0.6)
INSIDE = (0.5, 0.5)
OUTSIDE = (0.95, 0.95)
EVERY_S = 0.2  # the 5 fps live cadence
SIZE = (720, 1280)


class ScriptedArm:
    """One arm whose wrist is in the watched area during the given spans."""

    def __init__(self, *inside: tuple[float, float]) -> None:
        self._inside = inside

    def sample(self, _frame: np.ndarray, t: float) -> list[PoseSample]:
        within = any(start - 1e-6 <= t <= end + 1e-6 for start, end in self._inside)
        return [
            PoseSample(t=t, person=2, wrist=INSIDE if within else OUTSIDE, wrist_visibility=0.95)
        ]


def _frames(seconds: float) -> list[tuple[float, np.ndarray]]:
    picture = np.full((*SIZE, 3), 110, dtype=np.uint8)
    return [(round(i * EVERY_S, 3), picture) for i in range(round(seconds / EVERY_S))]


def _event(kind: str, start: float, contact: float, end: float, product: str) -> LabelledEvent:
    return LabelledEvent(kind, start, contact, end, product, (0.4, 0.4, 0.1, 0.1), None, None)


def _labels(
    *events: LabelledEvent, distractors: tuple[tuple[float, float, str], ...] = ()
) -> ClipLabels:
    return ClipLabels("2026-10-01.10-00-00", "test_shelf", "arms", ZONE, 14.0, events, distractors)


def _product(name: str, brand: str, quantity: int = 1) -> dict[str, object]:
    return {
        "name": name,
        "brand": brand,
        "variant": "",
        "size": "",
        "package_type": "bottle",
        "visible_text": f"{brand} {name}".upper(),
        "identity_readable": True,
        "quantity": quantity,
    }


Script = Callable[[float], list[tuple[float, str, dict[str, object] | None]]]


class ScriptedGemini:
    """Answers each clip with the movements a script places in recording time.

    A clip carries times relative to its first frame; the reach's exit in recording
    time is its capture instant, so the script's times can be put on the clip.
    """

    def __init__(self, script: Script, *, fail_first: int = 0, text: str | None = None) -> None:
        self._script = script
        self._fail_first = fail_first
        self._text = text
        self.payloads: list[dict[str, Any]] = []
        self.bodies: list[dict[str, Any]] = []
        self.images_uploaded = 0
        self.attempts: list[ProviderAttempt] = []

    def complete(self, body: dict[str, Any]) -> Reply:
        self.bodies.append(body)
        if len(self.bodies) <= self._fail_first:
            raise GeminiError("gemini answered 503")
        if self._text is not None:
            return Reply(model="gemini-3.8-flash-001", text=self._text)
        payload = self.payloads[-1]
        exit_s = (datetime.fromisoformat(payload["captured_at"]) - EPOCH).total_seconds()
        clip_t0 = exit_s - payload["reach"]["exit_s"]
        movements = [
            {"seconds": round(t - clip_t0, 3), "direction": direction, "product": product}
            for t, direction, product in self._script(clip_t0)
            if t >= clip_t0
        ]
        return Reply(model="gemini-3.8-flash-001", text=json.dumps({"movements": movements}))


class Watching(ContractRecognizer):
    """The recognizer, handing each payload to the scripted model before it reads."""

    def __init__(self, gemini: ScriptedGemini | None, book: ReplyBook) -> None:
        super().__init__(CONTRACT, model=CONTRACT.model, book=book, client=gemini)  # type: ignore[arg-type]
        self._gemini = gemini
        self.payloads: list[dict[str, Any]] = []

    def recognize(self, payload: dict[str, Any]) -> dict[str, Any]:
        self.payloads.append(payload)
        if self._gemini is not None:
            self._gemini.payloads.append(payload)
        return super().recognize(payload)


def _read(
    arm: ScriptedArm, gemini: ScriptedGemini | None, book: ReplyBook, seconds: float = 14.0
) -> tuple[ClipReads, Watching]:
    recognizer = Watching(gemini, book)
    reads = read_frames(
        _frames(seconds), _labels(), arm, ReachConfig(), every_s=EVERY_S, recognizer=recognizer
    )
    return reads, recognizer


def _luma_dc_quantizer(jpeg: bytes) -> int:
    """The first value of a JPEG's first quantization table: it moves with the quality."""
    at = jpeg.index(b"\xff\xdb")
    assert jpeg[at + 4] == 0, "an 8-bit luma table"
    return jpeg[at + 5]


def test_clips_are_cut_with_the_production_clip_config(tmp_path: Path) -> None:
    config = ClipConfig()
    gemini = ScriptedGemini(lambda _t0: [])
    # A 14 s browse: more frames than one clip may carry.
    reads, recognizer = _read(
        ScriptedArm((2.0, 16.0)), gemini, ReplyBook(tmp_path / "r.json", source_sha256="v"), 20.0
    )
    [payload] = recognizer.payloads
    assert payload["sampling"] == {
        "every_s": config.every_s,
        "max_edge": config.max_edge,
        "jpeg_quality": config.jpeg_quality,
    }
    stamps = [frame["t"] for frame in payload["frames"]]
    assert stamps[0] == 0.0
    assert len(stamps) == config.max_frames
    assert all(b > a for a, b in zip(stamps, stamps[1:], strict=False))
    assert all(t / EVERY_S == pytest.approx(round(t / EVERY_S)) for t in stamps)
    # The lead-up before the hand went in, and the trail after it came out.
    assert payload["reach"]["entry_s"] == pytest.approx(config.lead_s)
    assert stamps[-1] >= payload["reach"]["exit_s"] + config.trail_s - 2 * EVERY_S
    jpeg = base64.b64decode(payload["frames"][0]["jpeg_b64"])
    picture = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_COLOR)
    assert picture is not None and max(picture.shape[:2]) == config.max_edge
    expected = encode_jpeg(np.full((64, 64, 3), 110, np.uint8), quality=config.jpeg_quality)
    assert _luma_dc_quantizer(jpeg) == _luma_dc_quantizer(expected)
    assert _luma_dc_quantizer(expected) != _luma_dc_quantizer(
        encode_jpeg(np.full((64, 64, 3), 110, np.uint8), quality=85)
    )
    # Sent as the route sends it: the production prompt, then each frame.
    [body] = gemini.bodies
    assert body == CONTRACT.request(payload["frames"], model=CONTRACT.model)
    assert reads.clips_read == 1 and reads.frames_read == config.max_frames


def test_movements_are_put_on_reaches_by_the_helpers_own_rules(tmp_path: Path) -> None:
    assert vars(harness)["movement_candidate"] is clip.movement_candidate
    listerine = _product("Total Care", "Listerine")
    gemini = ScriptedGemini(lambda _t0: [(3.2, "removed", listerine), (6.0, "added", listerine)])
    reads, _ = _read(
        ScriptedArm((3.0, 3.4)), gemini, ReplyBook(tmp_path / "r.json", source_sha256="v")
    )
    # The put-back is after the hand's window but inside its transmitted trail.
    assert [(o.kind, o.t, o.reach) for o in reads.outcomes] == [
        ("change", 3.2, (3.0, 3.4)),
        ("change", 6.0, (3.0, 3.4)),
    ]
    assert reads.outside_window == 0


def test_clip_timing_diagnostic_counts_the_helpers_actual_refusals(tmp_path: Path) -> None:
    gemini = ScriptedGemini(lambda _t0: [(9.0, "removed", _product("Total Care", "Listerine"))])
    reads, _ = _read(
        ScriptedArm((3.0, 3.4)), gemini, ReplyBook(tmp_path / "r.json", source_sha256="v")
    )
    assert reads.outcomes == ()
    assert reads.outside_window == 1


TAKE = _event("take", 3.0, 3.2, 3.5, "Listerine Total Care mouthwash (small purple bottle)")
PUTBACK = _event("putback", 4.6, 4.8, 5.1, "Listerine Total Care mouthwash (small purple bottle)")
SHOWN = (8.8, 9.6, "holds a bottle up to the camera")


def _take_then_put_back(_t0: float) -> list[tuple[float, str, dict[str, object] | None]]:
    listerine = _product("Total Care", "Listerine")
    # Every clip sees the whole sequence; ownership keeps overlapping clips from
    # publishing the same movement twice (PM-588).
    return [
        (3.8, "removed", listerine),
        (4.9, "added", listerine),
        (9.1, "uncertain", None),
        (9.3, "removed", _product("Classic Splash-On", "Brut")),
    ]


def _run(reads: ClipReads) -> str:
    labels = _labels(TAKE, PUTBACK, distractors=(SHOWN,))
    runs = [Run(EVERY_S, ((labels, "test", reads),))]
    return receipt(CONTRACT, CONTRACT.model, runs, header=["Labels: synthetic"])


def _row(text: str, name: str) -> list[str]:
    """One summary row's values, one per cadence."""
    [line] = [line for line in text.splitlines() if line.strip().startswith(name)]
    return line.strip()[len(name) :].split()


def _assert_replayed(paid: ClipReads, replayed: ClipReads) -> None:
    assert replayed == replace(
        paid,
        fresh_reads=0,
        saved_reads=paid.fresh_reads + paid.saved_reads,
        provider_reads=tuple(replace(read, replayed=True) for read in paid.provider_reads),
    )
    assert _row(_run(paid), "fresh provider requests (including failures)") == [
        str(paid.fresh_reads)
    ]
    assert _row(_run(replayed), "fresh provider requests (including failures)") == ["0"]
    assert _row(_run(replayed), "saved replies/failures replayed") == [str(replayed.saved_reads)]


def test_saved_replies_score_the_pipeline_take_put_back_without_duplicate_publication(
    tmp_path: Path,
) -> None:
    arm = ScriptedArm((3.0, 3.4), (4.6, 5.0), (9.0, 9.4))
    path = tmp_path / "replies.json"
    paid, _ = _read(arm, ScriptedGemini(_take_then_put_back), ReplyBook(path, source_sha256="v"))
    saved = path.read_text(encoding="utf-8")
    assert "jpeg_b64" not in saved and "base64" not in saved
    assert len(json.loads(saved)["reads"]) == 3

    replayed, _ = _read(arm, None, ReplyBook(path, source_sha256="v"))
    _assert_replayed(paid, replayed)

    assert [(o.kind, o.t, o.reach) for o in paid.outcomes] == [
        ("change", 3.8, (3.0, 3.4)),
        ("change", 4.9, (4.6, 5.0)),
        ("uncertain direction", 9.1, (9.0, 9.4)),
        ("change", 9.3, (9.0, 9.4)),
    ]
    text = _run(paid)
    assert "  take 3.00-3.50: right\n" in text
    assert "  putback 4.60-5.10: right\n" in text
    assert (
        '    at 4.90 s (reach 4.60-5.00): added 1 "Total Care" (Listerine); '
        "product matches (approximate)\n"
    ) in text
    assert '  change with no action, at 9.30 s (reach 9.00-9.40): removed 1 "Classic' in text
    assert "    on: holds a bottle up to the camera\n" in text
    assert "  question with no action, at 9.10 s (reach 9.00-9.40): uncertain direction" in text
    assert _row(text, "labelled takes and put-backs") == ["2"]
    assert _row(text, "read once, direction and quantity right") == ["2"]
    assert _row(text, "and the product name matches the label (approximate)") == ["2"]
    assert _row(text, "read twice or more (PM-588)") == ["0"]
    assert _row(text, "changes where no take or put-back was labelled") == ["1"]
    assert _row(text, "on a labelled distractor") == ["1"]
    assert _row(text, "questions for a person (unidentified grab)") == ["1"]
    assert _row(text, "uncertain direction") == ["1"]
    assert _row(text, "clips read") == ["3"]
    assert _row(text, "sent again after a failed read") == ["0"]
    # The deadline sampler uses 0.2/0.4 s gaps to approximate 4 Hz on a 5 Hz source.
    assert _row(text, "seconds between their frames, min/median/max") == ["0.2/0.2/0.4"]
    assert "2026-10-01.10-00-00  test_shelf  dev  test  frames 0.2/0.2/0.4 s apart\n" in text


def test_a_clip_with_no_saved_reply_is_not_guessed(tmp_path: Path) -> None:
    recognizer = Watching(None, ReplyBook(tmp_path / "none.json", source_sha256="v"))
    read_frames(
        _frames(8.0),
        _labels(),
        ScriptedArm((3.0, 3.4)),
        ReachConfig(),
        every_s=EVERY_S,
        recognizer=recognizer,
    )
    assert recognizer.missing == 1


def _one_take(_t0: float) -> list[tuple[float, str, dict[str, object] | None]]:
    return [(3.2, "removed", _product("Total Care", "Listerine"))]


def test_a_failed_read_is_sent_again_as_the_helper_sends_it_and_rescored_offline(
    tmp_path: Path,
) -> None:
    arm = ScriptedArm((3.0, 3.4))
    path = tmp_path / "replies.json"
    gemini = ScriptedGemini(_one_take, fail_first=1)
    paid, _ = _read(arm, gemini, ReplyBook(path, source_sha256="v"))
    # The route answered 502, the helper's transport sent the clip again: a fresh read.
    assert len(gemini.bodies) == 2
    assert [(o.kind, o.t) for o in paid.outcomes] == [("change", 3.2)]
    assert (paid.clips_read, paid.resent) == (1, 1)
    reads = json.loads(path.read_text(encoding="utf-8"))["reads"]
    assert [sorted(entry) for entry in reads] == [
        ["clip", "failure", "failure_code", "measurement"],
        ["clip", "measurement", "reply"],
    ]
    assert reads[0]["failure"] == "gemini answered 503"

    replayed, recognizer = _read(arm, None, ReplyBook(path, source_sha256="v"))
    assert recognizer.missing == 0
    _assert_replayed(paid, replayed)
    assert _row(_run(paid), "sent again after a failed read") == ["1"]


def test_a_read_that_fails_every_send_asks_a_person_and_rescores_offline(tmp_path: Path) -> None:
    arm = ScriptedArm((3.0, 3.4))
    path = tmp_path / "replies.json"
    gemini = ScriptedGemini(_one_take, fail_first=3)
    paid, _ = _read(arm, gemini, ReplyBook(path, source_sha256="v"))
    assert len(gemini.bodies) == 3  # the transport's production max_attempts
    assert [(o.kind, o.note) for o in paid.outcomes] == [
        ("read failed", "gemini answered 503 (sent 3 times)")
    ]
    assert paid.resent == 2

    replayed, recognizer = _read(arm, None, ReplyBook(path, source_sha256="v"))
    assert recognizer.missing == 0
    _assert_replayed(paid, replayed)


def test_a_reading_outside_the_contract_is_not_sent_again(tmp_path: Path) -> None:
    gemini = ScriptedGemini(_one_take, text='{"movements": {}}')
    reads, _ = _read(
        ScriptedArm((3.0, 3.4)), gemini, ReplyBook(tmp_path / "r.json", source_sha256="v")
    )
    # The route answers 422, which the helper never sends again.
    assert len(gemini.bodies) == 1
    assert [(o.kind, o.note) for o in reads.outcomes] == [
        ("read failed", "the clip reading broke the contract at movements")
    ]
    assert reads.resent == 0


def test_saved_replies_belong_to_one_recording(tmp_path: Path) -> None:
    path = tmp_path / "replies.json"
    _read(
        ScriptedArm((3.0, 3.4)), ScriptedGemini(lambda _t0: []), ReplyBook(path, source_sha256="a")
    )
    with pytest.raises(ValueError, match="another recording"):
        ReplyBook(path, source_sha256="b")


def test_outcome_passed_back_by_later_empty_read_keeps_its_original_frame_clock(
    tmp_path: Path,
) -> None:
    # The first clip sees an action nearer the second reach; the second says
    # nothing. Production passes the first sighting back rather than losing it.
    gemini = ScriptedGemini(
        lambda t0: [(4.3, "removed", _product("Total Care", "Listerine"))] if t0 < 2 else []
    )
    reads, _ = _read(
        ScriptedArm((3.0, 3.4), (4.6, 5.0)),
        gemini,
        ReplyBook(tmp_path / "r.json", source_sha256="v"),
    )
    assert [(o.kind, o.t, o.reach) for o in reads.outcomes] == [
        ("change", 4.3, (3.0, 3.4)),
    ]
    assert reads.clips_read == 2


def test_two_tracks_ending_on_the_same_frame_keep_their_clip_clocks(tmp_path: Path) -> None:
    class TwoTracks:
        def sample(self, frame: np.ndarray, t: float) -> list[PoseSample]:
            return [
                replace(sample, person=person)
                for person, start in ((2, 2.0), (4, 3.0))
                for sample in ScriptedArm((start, 3.4)).sample(frame, t)
            ]

    gemini = ScriptedGemini(
        lambda _t0: [
            (2.2, "removed", _product("Total Care", "Listerine")),
            (3.2, "added", _product("Alcohol", "Leader")),
        ]
    )
    recognizer = Watching(gemini, ReplyBook(tmp_path / "r.json", source_sha256="v"))
    reads = read_frames(
        _frames(10.0),
        _labels(),
        TwoTracks(),
        ReachConfig(),
        every_s=EVERY_S,
        recognizer=recognizer,
    )
    assert reads.clips_read == 2
    assert len(reads.outcomes) == 2
    assert sorted(outcome.t for outcome in reads.outcomes) == pytest.approx([2.2, 3.2])
    assert {outcome.movement.direction for outcome in reads.outcomes if outcome.movement} == {
        "added",
        "removed",
    }


@pytest.mark.parametrize("zone", [(0.4, 0.4, 0.1, 0.1), ZONE])
def test_cloud_evaluation_uses_palms_for_every_placement(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, zone: tuple[float, float, float, float]
) -> None:
    class EmptyPalms:
        model_id = "synthetic-palm-model"

        def detect(self, frame: np.ndarray, region: object = None) -> list[Any]:
            return []

    video = tmp_path / "synthetic.mp4"
    video.write_bytes(b"synthetic; frames supplied by test")
    monkeypatch.setattr(harness, "load_bundled_hand_model", EmptyPalms)
    monkeypatch.setattr(harness, "Footage", lambda _path: _frames(1))
    done = harness._run(
        harness._Task(replace(_labels(), zone=zone), video, EVERY_S, tmp_path, "synthetic", True)
    )
    assert done.route == "hands"
    assert done.reads.fresh_reads == 0 and done.images_uploaded == 0


def test_saved_input_fingerprint_changes_when_watched_crop_changes() -> None:
    assert harness._trigger_fingerprint(ZONE) != harness._trigger_fingerprint((0.4, 0.4, 0.1, 0.1))


def test_cloud_input_keeps_five_hz_on_fractional_frame_rate() -> None:
    picture = np.zeros((1, 1, 3), dtype=np.uint8)
    frames = [(5.1 + i / 20.02, picture) for i in range(1202)]
    selected = list(harness.cloud_frames(frames, 0.2))
    times = [t for t, _frame in selected]
    assert len(times) == 300  # 60 seconds: historical minimum-gap sampling gave ~4 Hz.
    assert times[0] == 5.1
    assert len(set(times)) == len(times)
    for deadline, t in enumerate(times):
        assert 5.1 + deadline * 0.2 - 1e-9 <= t < 5.1 + deadline * 0.2 + 1 / 20.02


def test_cloud_input_skips_missed_deadlines_without_catch_up_or_duplicates() -> None:
    picture = np.zeros((1, 1, 3), dtype=np.uint8)
    frames = [(t, picture) for t in (0.0, 0.01, 2.0, 2.0, 2.001, 2.2)]
    assert [t for t, _frame in harness.cloud_frames(frames, 0.2)] == [0.0, 2.0, 2.2]


@pytest.mark.parametrize("every_s", [0.0, -0.2, float("nan"), float("inf")])
def test_cloud_input_rejects_invalid_cadence(every_s: float) -> None:
    with pytest.raises(ValueError, match="cadence"):
        list(harness.cloud_frames([], every_s))


@pytest.mark.parametrize("times", [(0.2, 0.1), (float("nan"),), (float("inf"),)])
def test_cloud_input_rejects_invalid_frame_clock(times: tuple[float, ...]) -> None:
    picture = np.zeros((1, 1, 3), dtype=np.uint8)
    with pytest.raises(ValueError, match="timestamps"):
        list(harness.cloud_frames(((t, picture) for t in times), 0.2))


def _change(t: float, direction: str, name: str, quantity: int = 1) -> Outcome:
    return Outcome((t - 0.3, t), "change", Movement(t, direction, quantity, name, "Listerine"))


def _score(*outcomes: Outcome, events: tuple[LabelledEvent, ...]) -> list[str]:
    reads = ClipReads(tuple(outcomes), 0, 0, (), 0, 0, ())
    return [action.verdict for action in score_reads(_labels(*events), reads).actions]


def test_each_action_is_judged_on_direction_and_quantity() -> None:
    take = _event("take", 1.0, 1.2, 1.5, "Listerine")
    assert _score(_change(1.3, "removed", "Total Care"), events=(take,)) == ["right"]
    assert _score(_change(1.3, "added", "Total Care"), events=(take,)) == ["wrong direction"]
    assert _score(_change(1.3, "removed", "Total Care", 2), events=(take,)) == ["wrong quantity"]
    asked = Outcome((1.0, 1.5), "label unreadable", Movement(1.3, "removed", 1, "bottle"))
    assert _score(asked, events=(take,)) == ["asked"]
    assert _score(events=(take,)) == ["missed"]


def test_a_change_on_a_touch_is_a_change_where_no_stock_moved() -> None:
    touch = _event("touch_no_change", 1.0, 1.2, 1.5, "tins")
    reads = ClipReads((_change(1.2, "removed", "Vaseline"),), 0, 0, (), 0, 0, ())
    score = score_reads(_labels(touch), reads)
    assert [cause for _, cause in score.stray_changes] == ["a touch that moved nothing"]


def test_the_product_match_is_approximate_and_keeps_both_strings() -> None:
    label = "Leader Rubbing Alcohol 91% (isopropyl, white bottle, red/orange label)"
    read = Movement(1.0, "removed", 1, "Rubbing Alcohol", "Leader", "91%")
    assert harness.product_matches(label, read)
    assert not harness.product_matches(label, Movement(1.0, "removed", 1, "Listerine"))


@pytest.mark.parametrize("status", [200, 401])
def test_paid_malformed_or_failed_reads_keep_retry_metrics_and_prices_on_replay(
    tmp_path: Path, status: int
) -> None:
    clock = [0.0]
    requests = []

    def post(
        _url: str, _headers: dict[str, str], _body: bytes, _timeout: float
    ) -> tuple[int, bytes]:
        clock[0] += 0.25
        requests.append(1)
        response = {
            "model": "served-model",
            "choices": [{"finish_reason": "stop", "message": {"content": "not valid JSON"}}],
            "usage": {"prompt_tokens": 100, "completion_tokens": 20},
        }
        return (503 if len(requests) == 1 else status), json.dumps(response).encode()

    def sleep(seconds: float) -> None:
        clock[0] += seconds

    prices = TokenPrices(Decimal(1), Decimal(2), "test rates")
    client = GeminiClient(
        CONTRACT, api_key="test-only", post=post, sleep=sleep, monotonic=lambda: clock[0]
    )
    path = tmp_path / "metered.json"
    reader = ContractRecognizer(
        CONTRACT,
        model=CONTRACT.model,
        book=ReplyBook(path, source_sha256="video"),
        client=client,
        prices=prices,
        monotonic=lambda: clock[0],
    )
    payload = {
        "frames": CONTRACT.example["frames"],
        "sampling": CONTRACT.example["sampling"],
        "reach": {"entry_s": 0, "exit_s": 1},
    }
    error = ReadingMalformedError if status == 200 else GeminiError
    with pytest.raises(error):
        reader._answer(payload)
    [recorded] = reader.provider_reads
    assert recorded.measurement is not None and not recorded.replayed
    assert recorded.measurement.elapsed_s == 2.5  # two HTTP calls plus retry wait
    assert sum(attempt.elapsed_s for attempt in recorded.measurement.attempts) == 0.5
    assert recorded.measurement.cost_usd == Decimal("0.000280")

    # A different rate on the rescoring machine cannot rewrite the original cost.
    replay = ContractRecognizer(
        CONTRACT,
        model=CONTRACT.model,
        book=ReplyBook(path, source_sha256="video"),
        client=None,
        prices=TokenPrices(Decimal(9), Decimal(9), "new rates"),
    )
    with pytest.raises(error):
        replay._answer(payload)
    assert replay.provider_reads == [replace(recorded, replayed=True)]
    assert len(requests) == 2


def test_matching_reply_book_without_metrics_replays_without_fabricating_them(
    tmp_path: Path,
) -> None:
    path = tmp_path / "legacy.json"
    arm = ScriptedArm((3.0, 3.4))
    _read(arm, ScriptedGemini(_one_take), ReplyBook(path, source_sha256="v"))
    saved = json.loads(path.read_text())
    for entry in saved["reads"]:
        del entry["measurement"]
    path.write_text(json.dumps(saved))
    replayed, _ = _read(arm, None, ReplyBook(path, source_sha256="v"))
    text = _run(replayed)
    assert _row(text, "new inference estimate USD") == ["$0.000000"]
    assert _row(text, "original estimate USD for replayed calls") == ["UNKNOWN"]
    assert _row(text, "original provider call seconds replayed, p50/p95/max") == ["UNKNOWN"]
    assert replayed.outcomes[0].kind == "change"


@pytest.mark.parametrize("field", ["policy_id", "trigger_fingerprint"])
def test_changed_reply_binding_refuses_silent_paid_rereads(tmp_path: Path, field: str) -> None:
    path = tmp_path / "old-runner.json"
    arm = ScriptedArm((3.0, 3.4))
    _read(arm, ScriptedGemini(_one_take), ReplyBook(path, source_sha256="v"))
    saved = json.loads(path.read_text())
    saved["reads"][0]["clip"][field] = "an-earlier-implementation"
    path.write_text(json.dumps(saved))
    client = ScriptedGemini(_one_take)
    with pytest.raises(ValueError, match="original runner"):
        _read(arm, client, ReplyBook(path, source_sha256="v"))
    assert not client.bodies
    assert json.loads(path.read_text()) == saved


def _room_catalog() -> FrozenRoomCatalog:
    fixture = json.loads(ROOM_CATALOG_CONTRACT.read_text(encoding="utf-8"))
    return FrozenRoomCatalog.model_validate(fixture["examples"][0]["catalog"])


def test_catalog_readings_keep_selection_observation_and_original_replay_accounting(
    tmp_path: Path,
) -> None:
    catalog = _room_catalog()
    path = tmp_path / "catalog-run.json"
    text = json.dumps(
        {
            "movements": [
                {
                    "seconds": 1,
                    "direction": "removed",
                    "product": _product("Total Care", "Listerine", 2),
                    "selection": {
                        "status": "matched",
                        "inventory_item_id": catalog.items[0].inventory_item_id,
                    },
                }
            ]
        }
    )
    client = ScriptedGemini(lambda _t: [], text=text)
    reader = ContractRecognizer(
        CONTRACT,
        model=CONTRACT.model,
        book=ReplyBook(path, source_sha256="video", room_catalog_sha256=catalog.sha256),
        client=client,  # type: ignore[arg-type]
        room_catalog=catalog,
    )
    payload = {
        "frames": CONTRACT.example["frames"],
        "sampling": CONTRACT.example["sampling"],
        "reach": {"entry_s": 0, "exit_s": 1},
    }
    answer = reader._answer(payload)
    [movement] = answer["movements"]
    assert movement["product"] == _product("Total Care", "Listerine", 2)
    assert movement["catalog_selection"] == {
        "contract": catalog.contract,
        "snapshot_id": catalog.snapshot_id,
        "status": "matched",
        "inventory_item_id": catalog.items[0].inventory_item_id,
    }
    [body] = client.bodies
    assert "ROOM PRODUCT LIST" in body["messages"][0]["content"][0]["text"]
    saved = json.loads(path.read_text())
    assert saved["room_catalog_sha256"] == catalog.sha256
    assert saved["reads"][0]["clip"]["room_catalog_sha256"] == catalog.sha256
    replay = ContractRecognizer(
        CONTRACT,
        model=CONTRACT.model,
        book=ReplyBook(path, source_sha256="video", room_catalog_sha256=catalog.sha256),
        client=None,
        room_catalog=catalog,
    )
    assert replay._answer(payload) == answer
    assert replay.saved_reads == 1 and replay.fresh_reads == 0
    assert replay.provider_reads == [replace(reader.provider_reads[0], replayed=True)]
    parsed = clip.read_movement(movement)[1]
    assert parsed is not None
    observed = harness._movement(parsed, 0)
    assert observed.inventory_item_id == catalog.items[0].inventory_item_id
    assert observed.catalog_snapshot_id == catalog.snapshot_id
    assert "catalog matched" in observed.describe()
    assert (
        "Total Care" in observed.describe()
    )  # never replace the observation with the catalog name


@pytest.mark.parametrize("change", ["contents", "snapshot", "remove"])
def test_changing_catalog_binding_stops_before_any_new_provider_call(
    tmp_path: Path, change: str
) -> None:
    catalog = _room_catalog()
    path = tmp_path / "earlier.json"
    path.write_text(
        json.dumps(
            {
                "source_sha256": "video",
                "room_catalog_sha256": catalog.sha256,
                "reads": [],
            }
        )
    )
    raw = catalog.wire()
    if change == "contents":
        raw["items"][0]["display_name"] = "changed item, same claimed snapshot"
    elif change == "snapshot":
        raw["snapshot_id"] = "sha256:" + "d" * 64
    changed = None if change == "remove" else FrozenRoomCatalog.model_validate(raw)
    client = ScriptedGemini(lambda _t: [])
    with pytest.raises(ValueError, match="catalog"):
        ContractRecognizer(
            CONTRACT,
            model=CONTRACT.model,
            book=ReplyBook(
                path, source_sha256="video", room_catalog_sha256=changed.sha256 if changed else None
            ),
            client=client,  # type: ignore[arg-type]
            room_catalog=changed,
        )
    assert not client.bodies


def test_catalog_reader_cannot_use_an_unbound_baseline_reply_book(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="catalog"):
        ContractRecognizer(
            CONTRACT,
            model=CONTRACT.model,
            book=ReplyBook(tmp_path / "r.json", source_sha256="video"),
            client=None,
            room_catalog=_room_catalog(),
        )


def test_catalog_cli_requires_an_explicit_selected_cohort_before_reading_inputs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "evaluation",
            "--footage",
            str(tmp_path),
            "--replies",
            str(tmp_path / "replies"),
            "--output",
            str(tmp_path / "receipt.txt"),
            "--room-catalog",
            str(tmp_path / "absent.json"),
            "--clip-contract",
            clip_contract.ROOM_CATALOG_V1,
            "--offline",
        ],
    )
    with pytest.raises(SystemExit) as error:
        harness.main()
    assert error.value.code == 2
    assert "--room-catalog requires --clips selecting one room cohort" in capsys.readouterr().err
    assert not (tmp_path / "replies").exists()


def test_catalog_cli_checks_every_selected_reply_book_before_running_any_task(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    catalog = _room_catalog()
    path = tmp_path / "catalog.json"
    path.write_text(json.dumps(catalog.wire()), encoding="utf-8")
    labels = [_labels(), replace(_labels(), clip="2026-10-01.11-00-00")]
    replies = tmp_path / "replies"
    replies.mkdir()
    # An absent book for the first clip must not start a paid run before the
    # second clip's stale snapshot is discovered.
    (replies / f"{labels[1].clip}.every-0.2s.json").write_text(
        json.dumps(
            {
                "source_sha256": "video",
                "reads": [],
                "room_catalog_sha256": "earlier-catalog",
            }
        )
    )
    monkeypatch.setattr(harness, "load_labels", lambda _path: labels)
    monkeypatch.setattr(harness, "find_video", lambda _root, name: tmp_path / f"{name}.mp4")

    def unexpected_run(_task: harness._Task) -> harness._Done:
        pytest.fail("catalog preflight must finish before footage or provider work")

    monkeypatch.setattr(harness, "_run", unexpected_run)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "evaluation",
            "--footage",
            str(tmp_path),
            "--replies",
            str(replies),
            "--output",
            str(tmp_path / "receipt.txt"),
            "--room-catalog",
            str(path),
            "--clip-contract",
            clip_contract.ROOM_CATALOG_V1,
            "--clips",
            "2026-10-01",
            "--cadences",
            "0.2",
            "--offline",
        ],
    )
    with pytest.raises(SystemExit) as error:
        harness.main()
    assert error.value.code == 2
    assert "different room catalog" in capsys.readouterr().err
    assert not (tmp_path / "receipt.txt").exists()


def test_passing_observation_truth_does_not_accept_an_unscored_catalog_target() -> None:
    catalog = _room_catalog()
    labels = _labels(_event("take", 1, 2, 3, "Listerine Total Care"))
    truth = ExactClipTruth.model_validate(
        {
            "clip": labels.clip,
            "source_sha256": "a" * 64,
            "adjudicated_by": "test fixture",
            "adjudicated_at": "2026-10-01T12:00:00Z",
            "complete": True,
            "actions": [
                {
                    "event_index": 0,
                    "sku": "independently-labelled-sku",
                    "quantity": 2,
                    "unit": "bottle",
                    "identities": [
                        {"name": "Total Care", "brand": "Listerine", "variant": "", "size": ""}
                    ],
                }
            ],
        }
    )
    observed = Movement(
        2,
        "removed",
        2,
        "Total Care",
        "Listerine",
        unit="bottle",
        catalog_status="matched",
        inventory_item_id=catalog.items[0].inventory_item_id,
    )
    reads = ClipReads((Outcome((1, 3), "change", observed),), 1, 2, (0.25,), 0, 0, ())
    text = receipt(
        CONTRACT,
        CONTRACT.model,
        [Run(EVERY_S, ((labels, "hands", reads),))],
        header=[],
        exact_truth={labels.clip: truth},
        room_catalog=catalog,
    )
    assert _row(text, "exact observed-label sample result") == ["PASS"]
    assert "Acceptance: NOT_ACCEPTED" in text
    assert "Catalog target correctness: UNVERIFIED" in text
    assert "Observed-label PASS does not accept the selected catalog target or SKU." in text
    assert "exact SKU/identity/unit/direction/quantity once" not in text
    assert catalog.items[0].inventory_item_id in text


def test_receipt_separates_fresh_and_original_cost_and_refuses_approximate_denominator() -> None:
    attempt = ProviderAttempt("model", 200, 1.0, 1000, 200, "success")
    measured = ReadMeasurement(
        "model", 3.0, (attempt,), TokenPrices(Decimal(1), Decimal(2), "test rates")
    )
    reads = ClipReads(
        (),
        1,
        1,
        (),
        0,
        0,
        (),
        fresh_reads=1,
        saved_reads=1,
        provider_reads=(RecordedRead(measured, False), RecordedRead(measured, True)),
    )
    text = _run(reads)
    assert _row(text, "HTTP attempts made this run (retries included)") == ["1"]
    assert _row(text, "new inference estimate USD") == ["$0.001400"]
    assert _row(text, "combined original estimate USD") == ["$0.002800"]
    assert _row(text, "original estimate USD per exact correct action") == ["UNKNOWN"]
    assert "NOT camera-to-review latency" in text


@pytest.mark.parametrize(
    "flags",
    [
        ["--input-usd-per-million", "1"],
        ["--input-usd-per-million", "NaN", "--output-usd-per-million", "1", "--price-source", "x"],
        [
            "--input-usd-per-million",
            "1",
            "--output-usd-per-million",
            "1",
            "--price-source",
            "x",
            "--offline",
        ],
    ],
)
def test_bad_price_flags_stop_before_any_footage_or_provider_work(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, flags: list[str]
) -> None:
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "evaluation",
            "--footage",
            str(tmp_path),
            "--replies",
            str(tmp_path / "replies"),
            "--output",
            str(tmp_path / "receipt.txt"),
            "--baseline-prompt",
            *flags,
        ],
    )
    with pytest.raises(SystemExit) as error:
        harness.main()
    assert error.value.code == 2
    assert not (tmp_path / "replies").exists()


# --- Saved replies: scoring edits keep them, input edits void them -----------


def _edited(*_args: object, **_kwargs: object) -> None:
    """Stands in for any edit to the function it replaces."""


def _package_copy(root: Path, newline: bytes = b"\n") -> Path:
    """The pinned helper modules, and those the receipt records, with the given line endings."""
    for name in (*INPUT_FILES, *READ_FILES):
        copy = root / name
        copy.parent.mkdir(parents=True, exist_ok=True)
        source = (harness.PACKAGE / name).read_bytes().replace(b"\r\n", b"\n")
        copy.write_bytes(source.replace(b"\n", newline))
    return root


def test_scoring_parsing_and_publishing_edits_keep_saved_replies(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    before = harness._trigger_fingerprint(ZONE)
    for owner, name in (
        (harness.ReadingPipeline, "_sink"),
        (harness.ReadingPipeline, "_submit_clip"),
        (harness.ReadingPipeline, "_publish_clip_movement"),
        (harness.ReadingPipeline, "_ask_unread"),
        # The helper's own publishing, which runs only once a reply came back.
        (pipeline.CameraReachPipeline, "_publish_passed_on"),
        (pipeline.CameraReachPipeline, "_publish_clip_movement"),
        (pipeline.CameraReachPipeline, "_publish_result"),
        (pipeline.CameraReachPipeline, "_emit_unidentified"),
        (harness.ReplyBook, "take"),
        (harness, "score_reads"),
        (harness, "receipt"),
        (harness, "_movement"),
        (harness, "_run"),
        (clip_contract, "parse_reading"),
        (clip_contract.ClipContract, "parse_reading"),
        (clip_contract.CatalogClipContract, "parse_reading"),
        # Event detection's own replay, which no saved reply runs.
        (event_detection, "ObservedPipeline"),
        (event_detection, "at_cadence"),
        (event_detection, "live_frames"),
    ):
        monkeypatch.setattr(owner, name, _edited)
    assert harness._trigger_fingerprint(ZONE) == before


def test_editing_the_evaluator_scripts_outside_the_pins_keeps_saved_replies(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The key once hashed both evaluator scripts whole, so any scoring or
    # accounting edit to either file voided every paid reply.
    agent = tmp_path / "agent"
    (agent / "scripts").mkdir(parents=True)
    scripts = [
        agent / "scripts" / name
        for name in ("evaluate_gemini_clip.py", "evaluate_event_detection.py")
    ]
    for script in scripts:
        shutil.copyfile(harness.AGENT / "scripts" / script.name, script)
    monkeypatch.setattr(harness, "AGENT", agent)
    monkeypatch.setattr(harness, "PACKAGE", _package_copy(agent / "procuremate_agent"))
    before = harness._trigger_fingerprint(ZONE)
    for script in scripts:
        with script.open("ab") as source:
            source.write(b"# a scoring edit\n")
    assert harness._trigger_fingerprint(ZONE) == before


#: Code whose edit changes which reaches are cut, what a clip sends, or how often it
#: is sent.
INPUT_EDITS: dict[str, tuple[object, str]] = {
    "read_frames": (harness, "read_frames"),
    "_read_recording": (harness, "_read_recording"),
    "ContractRecognizer.__init__": (ContractRecognizer, "__init__"),
    "ContractRecognizer.recognize": (ContractRecognizer, "recognize"),
    "CameraReachPipeline.__init__": (pipeline.CameraReachPipeline, "__init__"),
    "CameraReachPipeline._cut_clip": (pipeline.CameraReachPipeline, "_cut_clip"),
    "CameraReachPipeline._read_clip": (pipeline.CameraReachPipeline, "_read_clip"),
    "CameraReachPipeline._set_aside": (pipeline.CameraReachPipeline, "_set_aside"),
    "CloudTransport._send": (CloudTransport, "_send"),
    "CloudTransport.recognize_clip": (CloudTransport, "recognize_clip"),
}

#: Edits to the clip module's cutting half, the copy's text before and after: each
#: changes which frames are kept or the bytes sent.
CLIP_EDITS: dict[str, tuple[str, str]] = {
    "ReachClipRecorder.offer": (
        "if len(self._frames) > 2 * self.config.max_frames:",
        "if len(self._frames) > 3 * self.config.max_frames:",
    ),
    "encode_clip": ("quality = max(20, config.jpeg_quality + step)", "quality = 50"),
    "_QUALITY_LADDER": ("_QUALITY_LADDER = (0, -15, -30)", "_QUALITY_LADDER = (0, -10, -30)"),
    "_prepare": ("cv2.INTER_AREA", "cv2.INTER_LINEAR"),
}


@pytest.mark.parametrize(
    "edit",
    [
        *INPUT_EDITS,
        *CLIP_EDITS,
        "TAIL_FRAMES",
        "cloud_frames",
        "ReadingPipeline.sending",
        "transport max_attempts",
        "transport retries as built",
        "_evaluation_transport",
        "clip sampling setting",
        "geometry.py",
    ],
)
def test_editing_what_is_sent_or_which_reaches_are_cut_voids_saved_replies(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, edit: str
) -> None:
    before = harness._trigger_fingerprint(ZONE)
    if edit in INPUT_EDITS:
        owner, name = INPUT_EDITS[edit]
        monkeypatch.setattr(owner, name, _edited)
    elif edit == "TAIL_FRAMES":
        # Fewer blank frames at the end: a reach still open there is never cut.
        monkeypatch.setattr(harness, "TAIL_FRAMES", 2)
    elif edit == "cloud_frames":
        monkeypatch.setattr(harness, "cloud_frames", live_frames)
    elif edit == "ReadingPipeline.sending":
        monkeypatch.setattr(harness.ReadingPipeline, "sending", property(_edited))
    elif edit == "transport max_attempts":
        defaults = CloudTransport.__init__.__kwdefaults__ or {}
        monkeypatch.setattr(
            CloudTransport.__init__, "__kwdefaults__", {**defaults, "max_attempts": 4}
        )
    elif edit == "_evaluation_transport":

        def elsewhere(route: Any) -> CloudTransport:
            return CloudTransport("https://elsewhere.invalid", "evaluation", sender=route)

        monkeypatch.setattr(harness, "_evaluation_transport", elsewhere)
    elif edit == "transport retries as built":
        # The transport keeping fewer attempts than it is given, default unchanged.
        init = CloudTransport.__init__

        @functools.wraps(init)
        def one_attempt(self: CloudTransport, *args: Any, **kwargs: Any) -> None:
            init(self, *args, **{**kwargs, "max_attempts": 1})

        monkeypatch.setattr(CloudTransport, "__init__", one_attempt)
    elif edit == "clip sampling setting":
        monkeypatch.setattr(harness, "ClipConfig", functools.partial(ClipConfig, every_s=0.3))
    elif edit in CLIP_EDITS:
        package = _package_copy(tmp_path)
        clip = package / "inference" / "clip.py"
        old, new = CLIP_EDITS[edit]
        text = clip.read_text(encoding="utf-8")
        assert text.count(old) == 1, edit
        clip.write_text(text.replace(old, new), encoding="utf-8")
        monkeypatch.setattr(harness, "PACKAGE", package)
    else:
        package = _package_copy(tmp_path)
        with (package / "inference" / edit).open("ab") as source:
            source.write(b"# edited\n")
        monkeypatch.setattr(harness, "PACKAGE", package)
    assert harness._trigger_fingerprint(ZONE) != before


#: Edits that only change how a reply is read, attributed or published, each as the
#: file it touches and the copy's text before and after (``None``: appended).
READ_EDITS: dict[str, tuple[str, str | None, str]] = {
    "movement_attribution.py": ("inference/movement_attribution.py", None, "# edited\n"),
    "semantic_observation.py": ("inference/semantic_observation.py", None, "# edited\n"),
    "semantic_results.py": ("cloud/semantic_results.py", None, "# edited\n"),
    # The fix for an attribution rule bumps this tag (CLAUDE.md, the camera rules).
    "clip_policy_id window tag": (
        "inference/clip.py",
        '"window": "sent-clip-bounds-nearest-reach-ownership-v7"',
        '"window": "sent-clip-bounds-nearest-reach-ownership-v8"',
    ),
    "movement_candidate": (
        "inference/clip.py",
        'if movement.direction == "uncertain":',
        'if movement.direction in ("uncertain",):',
    ),
    "ClipRecognition": (
        "inference/clip.py",
        "a clip reading carries at most 50 movements",
        "a clip reading carries at most fifty movements",
    ),
    "ClipConfig attribution default": (
        "inference/clip.py",
        "same_movement_s: float = 0.5",
        "same_movement_s: float = 0.6",
    ),
}


@pytest.mark.parametrize("edit", [*READ_EDITS, "attribution settings"])
def test_editing_what_reads_and_publishes_a_reply_keeps_saved_replies(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, edit: str
) -> None:
    # Attribution and publishing run only once the reply is back: they never change
    # what is cut or sent. The receipt still records the change.
    package = _package_copy(tmp_path)
    monkeypatch.setattr(harness, "PACKAGE", package)
    before, recorded = harness._trigger_fingerprint(ZONE), harness._read_fingerprint()
    if edit == "attribution settings":
        monkeypatch.setattr(
            harness,
            "ClipConfig",
            functools.partial(ClipConfig, window_slack_s=1.5, same_movement_s=0.75),
        )
    else:
        name, old, new = READ_EDITS[edit]
        path = package / name
        text = path.read_text(encoding="utf-8")
        if old is None:
            text += new
        else:
            assert text.count(old) == 1, edit
            text = text.replace(old, new)
        path.write_text(text, encoding="utf-8")
    assert harness._trigger_fingerprint(ZONE) == before
    assert harness._read_fingerprint() != recorded


def test_a_crlf_checkout_keeps_saved_replies(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    before = harness._trigger_fingerprint(ZONE)
    monkeypatch.setattr(harness, "PACKAGE", _package_copy(tmp_path, b"\r\n"))
    assert harness._trigger_fingerprint(ZONE) == before


def test_a_saved_reply_is_raw_text_parsed_again_on_replay(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "replies.json"
    arm = ScriptedArm((3.0, 3.4))
    paid, _ = _read(arm, ScriptedGemini(_one_take), ReplyBook(path, source_sha256="v"))
    [entry] = json.loads(path.read_text(encoding="utf-8"))["reads"]
    assert json.loads(entry["reply"]["text"])["movements"][0]["direction"] == "removed"
    assert [outcome.kind for outcome in paid.outcomes] == ["change"]
    # A parsing edit needs no new paid read: the same saved text is read again.
    monkeypatch.setattr(clip_contract, "parse_reading", lambda _text: [])
    replayed, recognizer = _read(arm, None, ReplyBook(path, source_sha256="v"))
    assert recognizer.missing == 0 and replayed.saved_reads == 1
    assert replayed.outcomes == ()


def test_saved_reads_record_each_frame_and_a_different_encoding_only_warns(
    tmp_path: Path,
) -> None:
    path = tmp_path / "replies.json"
    arm = ScriptedArm((3.0, 3.4))
    paid, recognizer = _read(arm, ScriptedGemini(_one_take), ReplyBook(path, source_sha256="v"))
    [payload] = recognizer.payloads
    saved = json.loads(path.read_text(encoding="utf-8"))
    [entry] = saved["reads"]
    assert entry["clip"]["frames_sha256"] == [
        hashlib.sha256(frame["jpeg_b64"].encode()).hexdigest() for frame in payload["frames"]
    ]
    with warnings.catch_warnings():
        warnings.simplefilter("error")
        same, _ = _read(arm, None, ReplyBook(path, source_sha256="v"))
    _assert_replayed(paid, same)

    # Another OpenCV build may encode the same frames differently: still a hit.
    entry["clip"]["frames_sha256"][0] = "0" * 64
    path.write_text(json.dumps(saved), encoding="utf-8")
    with pytest.warns(UserWarning, match=r"frame bytes differ \(OpenCV build\?\)"):
        replayed, recognizer = _read(arm, None, ReplyBook(path, source_sha256="v"))
    assert recognizer.missing == 0
    _assert_replayed(paid, replayed)


# --- Faults in the evaluation itself, never scored as questions ----------------


@pytest.mark.parametrize(
    ("note", "expected"),
    [
        (None, "A shelf action could not be identified reliably. Inventory was not changed."),
        (
            "The camera saw a shelf action while this computer was offline, "
            "so it could not name the product. Inventory was not changed.",
            "The camera saw a shelf action while this computer was offline, "
            "so it could not name the product. Inventory was not changed.",
        ),
    ],
)
def test_evaluator_forwards_optional_question_notes_without_reading(
    tmp_path: Path, note: str | None, expected: str
) -> None:
    recognizer = Watching(None, ReplyBook(tmp_path / "replies.json", source_sha256="synthetic"))
    runner = harness.ReadingPipeline(
        recognizer=recognizer,
        camera_id="evaluation",
        room_id="evaluation",
        config_revision="evaluation",
        monitoring_box=pipeline.NormalizedBox(*ZONE),
        pose_sampler=ScriptedArm(),
        wall_clock=lambda: EPOCH,
    )
    pending = pipeline._PendingClip(  # noqa: SLF001 — exercise the inherited question path
        recorder=clip.ReachClipRecorder(entry_t=0.0, config=ClipConfig()),
        person=2,
        event_t=1.0,
        entry_t=0.0,
        exit_t=1.0,
        captured_at=EPOCH.isoformat(),
    )

    runner._ask_unread(pending, cause="read_failed_network", note=note)  # noqa: SLF001

    assert len(runner.published) == 1
    assert runner.published[0]["outcome"] == "unidentified_grab"
    assert runner.published[0]["note"] == expected
    assert [outcome.kind for outcome in runner.outcomes] == ["no clip"]
    assert recognizer.fault is None
    assert recognizer.provider_reads == [] and recognizer.payloads == []
    assert not (tmp_path / "replies.json").exists()


#: The helper's own refusals to send a clip, the same on every replay.
REFUSALS = (
    "a clip needs at least two frames",
    "two frames alone exceed the clip byte budget",
    "the clip starts after its reach ended",
)


def test_the_refusals_are_the_helpers_own_words() -> None:
    # A reworded refusal stops every run that meets it until this list follows.
    helper = inspect.getsource(clip) + inspect.getsource(pipeline)
    assert harness.HELPER_REFUSALS == REFUSALS
    for refusal in REFUSALS:
        assert f'"{refusal}"' in helper, refusal


@pytest.mark.parametrize("refusal", REFUSALS)
def test_a_clip_the_helper_refuses_to_send_is_a_question(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, refusal: str
) -> None:
    def refused(*_args: object, **_kwargs: object) -> None:
        raise ValueError(refusal)

    monkeypatch.setattr(pipeline, "encode_clip", refused)
    reads, recognizer = _read(
        ScriptedArm((3.0, 3.4)), None, ReplyBook(tmp_path / "r.json", source_sha256="v")
    )
    assert [(o.kind, o.note) for o in reads.outcomes] == [("not sent", "clip could not be encoded")]
    assert reads.clips_read == 0 and recognizer.missing == 0


@pytest.mark.parametrize(
    "fault",
    [
        cv2.error("Unknown C++ exception from OpenCV code"),
        RuntimeError("could not encode frame as JPEG"),
        # The helper's own frames failing to decode is the machine, not a refusal.
        ValueError("a clip frame could not be decoded"),
    ],
    ids=["opencv", "jpeg", "decode"],
)
def test_a_fault_while_encoding_a_clip_stops_the_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fault: Exception
) -> None:
    # The helper asks a person about a clip it could not encode. In an
    # evaluation that is the machine failing: scored as a question it would
    # shrink the missing count and let a run that sent nothing write a receipt.
    def failing(*_args: object, **_kwargs: object) -> None:
        raise fault

    monkeypatch.setattr(pipeline, "encode_clip", failing)
    with pytest.raises(type(fault)) as raised:
        _read(ScriptedArm((3.0, 3.4)), None, ReplyBook(tmp_path / "r.json", source_sha256="v"))
    assert raised.value is fault


def test_a_frame_the_look_back_could_not_keep_stops_the_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The helper drops a frame it cannot encode and carries on; a replay missing
    # one cuts other clips than the recording's, so it is not scored.
    encoded = 0

    def flaky(frame: np.ndarray, **kwargs: Any) -> bytes:
        nonlocal encoded
        encoded += 1
        if encoded == 5:
            raise cv2.error("Unknown C++ exception from OpenCV code")
        return encode_jpeg(frame, **kwargs)

    monkeypatch.setattr(
        harness, "RollingFrameBuffer", functools.partial(RollingFrameBuffer, encoder=flaky)
    )
    with pytest.raises(RuntimeError, match=r"could not keep the frame at 0\.800 s"):
        _read(
            ScriptedArm((3.0, 3.4)),
            ScriptedGemini(_one_take),
            ReplyBook(tmp_path / "r.json", source_sha256="v"),
        )


# --- Spending: only a capped, explicit paid mode buys a read ------------------

#: Three reaches, so a recording reads three clips.
THREE_REACHES = ((3.0, 3.4), (4.6, 5.0), (9.0, 9.4))


def _provider_reply(usage: dict[str, Any] | None = None) -> bytes:
    payload: dict[str, Any] = {
        "model": "gemini-3.8-flash-001",
        "choices": [{"finish_reason": "stop", "message": {"content": '{"movements":[]}'}}],
        "usage": usage or {"prompt_tokens": 1000, "completion_tokens": 200},
    }
    return json.dumps(payload).encode()


class FakeProvider:
    """Gemini's endpoint: answers every request; keeps what was sent."""

    def __init__(self, reply: Callable[[dict[str, Any]], bytes] | None = None) -> None:
        self.bodies: list[dict[str, Any]] = []
        self.headers: list[dict[str, str]] = []
        self._reply = reply or (lambda _body: _provider_reply())

    def __call__(
        self, _url: str, headers: dict[str, str], body: bytes, _timeout_s: float
    ) -> tuple[int, bytes]:
        decoded = json.loads(body)
        self.bodies.append(decoded)
        self.headers.append(headers)
        return 200, self._reply(decoded)


def _no_provider(*_args: object) -> tuple[int, bytes]:
    pytest.fail("nothing may be sent to the provider")


def _paid(tmp_path: Path, max_usd: str = "1", max_attempts: str = "10") -> list[str]:
    return [
        "--max-usd",
        max_usd,
        "--max-attempts",
        max_attempts,
        "--ledger",
        str(tmp_path / "budget" / "attempts.jsonl"),
        "--input-usd-per-million",
        "1",
        "--output-usd-per-million",
        "2",
        "--price-source",
        "test rates",
    ]


#: The bytes of the one synthetic recording ``_cli`` reads.
RECORDING = b"synthetic; frames supplied by test"


def _consented(tmp_path: Path, flags: Sequence[str], clip: str, **consent: Any) -> list[str]:
    """``--registry`` and ``--run-plan`` for a paid run of ``_cli``'s synthetic recording:
    consent to paid upload (``consent`` changes it), and the plan the run's ``flags`` make."""
    root = tmp_path / "data-root"
    allowed: dict[str, Any] = {
        "consent_ref": "test-consent",
        "allowed_uses": ["local_eval", "numeric_features", "gemini_paid_upload"],
        "people_in_frame_confirmed": True,
        "retention_until": "2099-12-31",
        "excluded_sources": [],
    }
    allowed.update(consent)
    source = dataset_registry.Source(
        name=f"{clip}.mp4",
        clip=clip,
        sha256=hashlib.sha256(RECORDING).hexdigest(),
        bytes=len(RECORDING),
        split="dev",
    )
    entry = dataset_registry.SessionEntry(
        record="session",
        session="test-session",
        session_sha256="0" * 64,
        registered_at="2026-10-09T00:00:00Z",
        group="test",
        split="dev",
        labels_sha256=None,
        sources=[source],
        consent=dataset_registry.Consent(**allowed),
        origin="test",
    )
    registry = root / "registry.jsonl"
    root.mkdir(parents=True, exist_ok=True)
    registry.write_text(json.dumps(entry.model_dump(mode="json")) + "\n", encoding="utf-8")

    def value(flag: str, default: str) -> str:
        return flags[flags.index(flag) + 1] if flag in flags else default

    cadences = [0.2]
    if "--cadences" in flags:
        after = list(flags[flags.index("--cadences") + 1 :])
        ends = next((at for at, token in enumerate(after) if token.startswith("--")), len(after))
        cadences = [float(token) for token in after[:ends]]
    catalog = value("--room-catalog", "")
    variant = value("--contract-variant", "")
    reads = value("--clip-contract", "")
    contract = load_variant(variant) if variant else CONTRACT
    plan = {
        "format": "cv-run-plan-v1",
        "run_id": "test-run",
        "commit": "0" * 40,
        "hypothesis": "synthetic test run",
        "primary_metric": "reviewer outcome per action",
        "guards": ["silent_miss"],
        "clips": [clip],
        "cadences": cadences,
        "preflight_reads": 3,
        "max_usd": f"{Decimal(value('--max-usd', '1')):.2f}",
        "max_attempts": int(value("--max-attempts", "10")),
        "labels_sha256": hashlib.sha256(
            Path(value("--labels", str(harness.LABELS))).read_bytes()
        ).hexdigest(),
        "room_catalog_sha256": clip_contract.load_room_catalog(Path(catalog)).sha256
        if catalog
        else None,
        **({"contract_variant": variant} if variant else {}),
        **({"clip_contract": reads} if reads else {}),
        "model": value("--model", contract.model),
        "input_usd_per_million": value("--input-usd-per-million", "1"),
        "output_usd_per_million": value("--output-usd-per-million", "2"),
    }
    path = root / "runs" / "test-run" / "plan.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(plan), encoding="utf-8")
    return ["--registry", str(registry), "--run-plan", str(path)]


def _cli(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    *flags: str,
    provider: Callable[..., tuple[int, bytes]] = _no_provider,
    consented: bool = True,
) -> Path:
    """``main`` over one synthetic recording whose scripted arm makes ``THREE_REACHES``.

    It reads with the no-catalog baseline prompt unless ``flags`` name a room catalog.
    A paid run gets the consent and plan it needs (``_consented``) unless ``consented``
    is false; the checkout counts as clean at the plan's commit.
    """
    labels = _labels()
    footage = tmp_path / "footage"
    footage.mkdir(exist_ok=True)
    video = footage / f"{labels.clip}.mp4"
    video.write_bytes(RECORDING)
    monkeypatch.setattr(harness, "load_labels", lambda _path: [labels])
    monkeypatch.setattr(harness, "find_video", lambda _root, _name: video)
    monkeypatch.setattr(harness, "http_post", provider)

    def recording(task: harness._Task, recognizer: ContractRecognizer) -> ClipReads:
        return read_frames(
            _frames(14.0),
            task.labels,
            ScriptedArm(*THREE_REACHES),
            ReachConfig(),
            every_s=task.every_s,
            recognizer=recognizer,
        )

    monkeypatch.setattr(harness, "_read_recording", recording)
    monkeypatch.setattr(harness, "git_head", lambda: "0" * 40)
    monkeypatch.setattr(harness, "git_dirty", lambda: False)
    prompt = [] if "--room-catalog" in flags else ["--baseline-prompt"]
    paid = "--fresh" in flags or "--allow-paid-missing" in flags
    consent = _consented(tmp_path, flags, labels.clip) if consented and paid else []
    argv = ["evaluation", "--footage", str(footage), *prompt, *flags, *consent]
    monkeypatch.setattr(sys, "argv", argv)
    return footage


def _outputs(tmp_path: Path, name: str = "run") -> list[str]:
    return [
        "--replies",
        str(tmp_path / f"{name}-replies"),
        "--output",
        str(tmp_path / f"{name}.txt"),
    ]


def _without(flags: list[str], flag: str) -> list[str]:
    at = flags.index(flag)
    return flags[:at] + flags[at + 2 :]


def test_an_exhausted_budget_is_a_fault_no_retry_or_question_can_swallow(tmp_path: Path) -> None:
    provider = FakeProvider()
    ledger = SpendLedger(
        1, Decimal("1"), prices=TokenPrices(Decimal(1), Decimal(2), "test"), run_id="r"
    )
    client = GeminiClient(CONTRACT, api_key="test-only-key", post=provider, meter=ledger)
    path = tmp_path / "replies.json"
    recognizer = ContractRecognizer(
        CONTRACT, model=CONTRACT.model, book=ReplyBook(path, source_sha256="v"), client=client
    )
    with pytest.raises(BudgetExhausted):
        read_frames(
            _frames(14.0),
            _labels(),
            ScriptedArm(*THREE_REACHES),
            ReachConfig(),
            every_s=EVERY_S,
            recognizer=recognizer,
        )
    assert isinstance(recognizer.fault, BudgetExhausted)
    # The transport sent the refused clip again and the later clips asked too:
    # every attempt after the cap was refused before it left.
    assert len(provider.bodies) == 1 and ledger.attempts_made == 1
    [entry] = json.loads(path.read_text(encoding="utf-8"))["reads"]
    assert "reply" in entry  # the paid read is kept; no refusal is saved as a failure


def test_a_key_without_a_paid_mode_builds_no_client_and_reads_saved_replies_only(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    _cli(monkeypatch, tmp_path, *_outputs(tmp_path))
    assert harness.main() == 1
    out = capsys.readouterr().out
    assert "no paid mode" in out
    assert "3 clips have no saved reply" in out
    assert not (tmp_path / "run.txt").exists()


def test_a_paid_client_cannot_be_built_without_a_spend_ledger(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    _cli(monkeypatch, tmp_path)
    video = tmp_path / "footage" / f"{_labels().clip}.mp4"
    with pytest.raises(ValueError, match="spend ledger"):
        harness._run(harness._Task(_labels(), video, EVERY_S, tmp_path, "synthetic", False))


def test_the_paid_cap_stops_at_exactly_n_attempts_writes_no_receipt_and_resumes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    provider = FakeProvider()
    replies = tmp_path / "run-replies"
    _cli(
        monkeypatch,
        tmp_path,
        "--fresh",
        "--cadences",
        "0.2",
        *_outputs(tmp_path),
        *_paid(tmp_path, max_attempts="2"),
        provider=provider,
    )
    assert harness.main() == harness.BUDGET_EXIT
    out = capsys.readouterr().out
    assert len(provider.bodies) == 2
    assert "stopped: --max-attempts 2 reached" in out
    assert "no receipt" in out
    assert not (tmp_path / "run.txt").exists()
    # The two paid reads are saved; the refused clip is not saved as a failure.
    [book] = list(replies.iterdir())
    entries = json.loads(book.read_text(encoding="utf-8"))["reads"]
    assert [sorted(entry) for entry in entries] == [["clip", "measurement", "reply"]] * 2
    ledger = (tmp_path / "budget" / "attempts.jsonl").read_text(encoding="utf-8")
    assert [json.loads(line)["outcome"] for line in ledger.splitlines()] == [
        "success",
        "success",
        "refused",
    ]
    assert "Bearer" not in ledger and "data:image" not in ledger

    # Resumed into the same folder, only the missing read is bought.
    _cli(
        monkeypatch,
        tmp_path,
        "--allow-paid-missing",
        "--cadences",
        "0.2",
        "--replies",
        str(replies),
        "--output",
        str(tmp_path / "resumed.txt"),
        *_paid(tmp_path, max_attempts="2"),
        provider=provider,
    )
    assert harness.main() == 0
    assert len(provider.bodies) == 3
    receipt_text = (tmp_path / "resumed.txt").read_text(encoding="utf-8")
    assert "Reply mode: reuse saved; new requests for missing replies" in receipt_text
    # The consent the upload rests on, and the plan it was bought under.
    assert "Consent basis (gemini_paid_upload): registry sha256 " in receipt_text
    assert "  test-session: 1 clip; consent_ref test-consent;" in receipt_text
    plan = tmp_path / "data-root" / "runs" / "test-run" / "plan.json"
    plan_sha = hashlib.sha256(plan.read_bytes()).hexdigest()
    assert f"Run plan: test-run; sha256 {plan_sha}; commit {'0' * 40}" in receipt_text
    assert _row(receipt_text, "fresh provider requests (including failures)") == ["1"]
    assert _row(receipt_text, "saved replies/failures replayed") == ["2"]


@pytest.mark.parametrize("missing", ["--max-usd", "--max-attempts", "--ledger", "--price-source"])
def test_a_paid_run_needs_every_limit_and_the_prices(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, missing: str
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    flags = _without(_paid(tmp_path), missing)
    _cli(monkeypatch, tmp_path, "--fresh", *_outputs(tmp_path), *flags)
    with pytest.raises(SystemExit) as error:
        harness.main()
    assert error.value.code == 2
    assert not (tmp_path / "run-replies").exists()


def test_a_paid_run_refuses_more_than_one_worker(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    _cli(monkeypatch, tmp_path, "--fresh", "--workers", "2", *_outputs(tmp_path), *_paid(tmp_path))
    with pytest.raises(SystemExit) as error:
        harness.main()
    assert error.value.code == 2
    assert "one worker" in capsys.readouterr().err


@pytest.mark.parametrize("flags", [["--offline", "--max-usd", "1"], ["--ledger", "x.jsonl"]])
def test_spend_limits_without_a_paid_mode_are_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flags: list[str]
) -> None:
    _cli(monkeypatch, tmp_path, *_outputs(tmp_path), *flags)
    with pytest.raises(SystemExit) as error:
        harness.main()
    assert error.value.code == 2


def test_allow_paid_missing_needs_an_existing_reply_folder(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    _cli(monkeypatch, tmp_path, "--allow-paid-missing", *_outputs(tmp_path), *_paid(tmp_path))
    with pytest.raises(SystemExit) as error:
        harness.main()
    assert error.value.code == 2
    assert "existing --replies folder" in capsys.readouterr().err


@pytest.mark.parametrize("flag", ["--replies", "--output", "--ledger"])
def test_private_outputs_inside_a_git_checkout_are_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], flag: str
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    inside = harness.AGENT / "never-written-by-tests" / "private.out"
    flags = [*_outputs(tmp_path), *_paid(tmp_path)]
    flags[flags.index(flag) + 1] = str(inside)
    _cli(monkeypatch, tmp_path, "--fresh", *flags)
    with pytest.raises(SystemExit) as error:
        harness.main()
    assert error.value.code == 2
    assert "inside the git checkout" in capsys.readouterr().err
    assert not inside.parent.exists()


@pytest.mark.parametrize("mode", ["--fresh", "--accounting-probe"])
def test_a_ledger_that_cannot_be_appended_to_is_refused_before_anything_is_sent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], mode: str
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    folder = tmp_path / "a-folder-not-a-file"
    folder.mkdir()
    flags = _paid(tmp_path)
    flags[flags.index("--ledger") + 1] = str(folder)
    _cli(monkeypatch, tmp_path, mode, *_outputs(tmp_path), *flags)  # sends nothing
    with pytest.raises(SystemExit) as error:
        harness.main()
    assert error.value.code == 2
    assert "--ledger" in capsys.readouterr().err


@pytest.mark.parametrize("failing_line", [2, 3], ids=["mid-run", "last-read"])
def test_a_ledger_write_failure_keeps_the_paid_reply_and_writes_no_receipt(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    failing_line: int,
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    written = 0

    def disk_fills(_path: Path) -> Callable[[dict[str, Any]], None]:
        def write(_line: dict[str, Any]) -> None:
            nonlocal written
            written += 1
            if written == failing_line:
                raise OSError("no space left on device")

        return write

    monkeypatch.setattr(harness, "append_jsonl", disk_fills)
    provider = FakeProvider()
    _cli(
        monkeypatch,
        tmp_path,
        "--fresh",
        "--cadences",
        "0.2",
        *_outputs(tmp_path),
        *_paid(tmp_path),
        provider=provider,
    )
    assert harness.main() == harness.BUDGET_EXIT
    out = capsys.readouterr().out
    assert "the spend ledger could not be written (no space left on device)" in out
    assert "no receipt" in out
    assert not (tmp_path / "run.txt").exists()
    # The read whose line was lost was paid for, so it is saved; nothing is sent after it.
    assert len(provider.bodies) == failing_line
    [book] = list((tmp_path / "run-replies").iterdir())
    entries = json.loads(book.read_text(encoding="utf-8"))["reads"]
    assert [sorted(entry) for entry in entries] == [["clip", "measurement", "reply"]] * failing_line


@pytest.mark.parametrize("same_command", [False, True], ids=["plain", "paid-command"])
def test_preflight_counts_every_read_offline_and_prints_the_worst_case(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    same_command: bool,
) -> None:
    # The paid command, run first with --preflight and no key, must work as is.
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    replies = tmp_path / "run-replies"
    flags = ["--preflight", *_outputs(tmp_path)]
    if same_command:
        replies.mkdir()
        flags += ["--allow-paid-missing", *_paid(tmp_path)]
    _cli(monkeypatch, tmp_path, *flags)
    assert harness.main() == 0
    out = capsys.readouterr().out
    # One cadence by default: 5 fps.
    assert "  0.2 s: 3 reads\n" in out and "0.4 s" not in out
    assert "3 reads (clips with no saved reply in an empty folder)" in out
    assert "generation: reasoning_effort low, max_tokens 8192; reserve per attempt $" in out
    if same_command:
        # The paid command's own rates ($1/$2 per million): the reserve scales by 4/3.
        assert "worst case: 3 reads x 9 HTTP attempts x $0.0768 = $2.073600\n" in out
        assert "reserve per attempt $0.0768\n" in out
    else:
        assert (
            "worst case: 3 reads x 9 HTTP attempts x $0.0576 = $1.555200 (at 2026 rates; "
            "preflight the paid command itself to use its rates)\n"
        ) in out
        assert "reserve per attempt $0.0576\n" in out
    assert "planned at $0.04 per read: $0.120000" in out
    assert "--max-usd 0.20 --max-attempts 7" in out
    assert not (tmp_path / "run.txt").exists()
    assert not (tmp_path / "budget").exists()
    assert replies.exists() == same_command
    assert not replies.exists() or not any(replies.iterdir())


def test_a_paid_preflight_at_2027_rates_reserves_the_doubled_attempt(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    (tmp_path / "run-replies").mkdir()
    paid = _paid(tmp_path)
    paid[paid.index("--input-usd-per-million") + 1] = "1.50"
    paid[paid.index("--output-usd-per-million") + 1] = "7.50"
    flags = ["--preflight", *_outputs(tmp_path), "--allow-paid-missing", *paid]
    _cli(monkeypatch, tmp_path, *flags)
    assert harness.main() == 0
    assert "x 9 HTTP attempts x $0.1152 = $3.110400\n" in capsys.readouterr().out


def test_a_paid_preflight_prints_the_calibrated_reserve_the_ledger_will_hold(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    (tmp_path / "run-replies").mkdir()
    paid = [*_paid(tmp_path), "--calibrated-usd-per-read", "0.09"]
    flags = ["--preflight", *_outputs(tmp_path), "--allow-paid-missing", *paid]
    _cli(monkeypatch, tmp_path, *flags)
    assert harness.main() == 0
    out = capsys.readouterr().out
    # A calibrated $0.09 above the $0.0768 priced reserve: the ledger and the resume check
    # reserve $0.09 per attempt, so the preflight says $0.09 too.
    prices = TokenPrices(Decimal(1), Decimal(2), "test rates")
    held = SpendLedger(
        10,
        Decimal(1),
        harness.priced_reserve(prices),
        prices=prices,
        run_id="r",
        calibrated_usd_per_read=Decimal("0.09"),
    ).reserve_usd
    assert held == Decimal("0.09")
    assert "reserve per attempt $0.09\n" in out
    assert "x 9 HTTP attempts x $0.09 = $2.430000\n" in out


@pytest.mark.parametrize(
    ("variant", "effort", "reserve"),
    [
        ("reasoning-effort-medium", "medium", "0.14976"),
        ("reasoning-effort-high", "high", "0.14976"),
    ],
)
def test_an_effort_arms_preflight_names_its_ceiling_and_the_reserve_it_needs(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    variant: str,
    effort: str,
    reserve: str,
) -> None:
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    flags = ["--preflight", *_outputs(tmp_path), "--contract-variant", variant]
    _cli(monkeypatch, tmp_path, *flags)
    assert harness.main() == 0
    out = capsys.readouterr().out
    # At 2026 rates: $0.0576 for 8192 output tokens, plus 24576 more at $3.75 per million.
    assert (
        f"generation: reasoning_effort {effort}, max_tokens 32768; reserve per attempt ${reserve}"
    ) in out
    assert f"x 9 HTTP attempts x ${reserve} = ${3 * 9 * Decimal(reserve):.6f}" in out


def test_the_receipt_says_whether_thinking_tokens_were_observed() -> None:
    def read(attempt: ProviderAttempt) -> RecordedRead:
        measured = ReadMeasurement(
            "model", 3.0, (attempt,), TokenPrices(Decimal(1), Decimal(2), "test rates")
        )
        return RecordedRead(measured, False)

    plain = ProviderAttempt("model", 200, 1.0, 1000, 200, "success")
    for attempt, said in (
        (plain, "unknown"),
        (replace(plain, total_tokens=1200), "no"),
        (replace(plain, total_tokens=1900), "yes"),
    ):
        reads = ClipReads((), 1, 1, (), 0, 0, (), fresh_reads=1, provider_reads=(read(attempt),))
        assert _row(_run(reads), "thinking_tokens_observed") == [said]


# --- The accounting probe (R0): field presence, on three synthetic frames -------


def _probe_usage(body: dict[str, Any]) -> bytes:
    prompt = {"low": 1500}.get(body.get("media_resolution", ""), 2000)
    return _provider_reply(
        {
            "prompt_tokens": prompt,
            "completion_tokens": 10,
            "total_tokens": prompt + 60,
            "completion_tokens_details": {"reasoning_tokens": 50},
        }
    )


def test_the_probe_sends_three_grey_frames_and_answers_field_presence() -> None:
    provider = FakeProvider(_probe_usage)
    ledger = SpendLedger(
        6, Decimal("0.10"), prices=TokenPrices(Decimal(1), Decimal(2), "test"), run_id="r0"
    )
    reads = harness.accounting_probe(
        CONTRACT, model=CONTRACT.model, api_key="test-only-key", meter=ledger, post=provider
    )
    assert len(provider.bodies) == 3 and ledger.attempts_made == 3
    frame = harness.probe_frame()
    assert provider.bodies[0] == CONTRACT.request([frame], model=CONTRACT.model)
    assert [body.get("media_resolution") for body in provider.bodies] == [None, "medium", "low"]
    for body in provider.bodies:
        [image] = [part for part in body["messages"][0]["content"] if part["type"] == "image_url"]
        jpeg = base64.b64decode(image["image_url"]["url"].split(",", 1)[1])
        picture = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_COLOR)
        assert picture is not None and max(picture.shape[:2]) == ClipConfig().max_edge
        assert int(picture.std()) == 0  # one flat grey: nothing from any camera
    assert harness.probe_answers(reads) == [
        "total_tokens reported: yes",
        "completion_tokens_details.reasoning_tokens reported: yes",
        "media_resolution medium changes prompt tokens: no (2000 -> 2000)",
        "media_resolution low changes prompt tokens: yes (2000 -> 1500)",
    ]
    assert reads[0].usage == {
        "prompt_tokens": 2000,
        "completion_tokens": 10,
        "total_tokens": 2060,
        "completion_tokens_details": {"reasoning_tokens": 50},
    }


def test_the_probe_reports_absent_fields_and_failed_reads_plainly() -> None:
    calls = iter([_provider_reply(), _provider_reply()])

    def provider(_url: str, _headers: dict[str, str], _body: bytes, _t: float) -> tuple[int, bytes]:
        answer = next(calls, None)
        return (200, answer) if answer is not None else (400, b"refused")

    ledger = SpendLedger(
        9, Decimal("1"), prices=TokenPrices(Decimal(1), Decimal(2), "test"), run_id="r0"
    )
    reads = harness.accounting_probe(
        CONTRACT, model=CONTRACT.model, api_key="test-only-key", meter=ledger, post=provider
    )
    assert reads[2].failure
    assert harness.probe_answers(reads) == [
        "total_tokens reported: no",
        "completion_tokens_details.reasoning_tokens reported: no",
        "media_resolution medium changes prompt tokens: no (1000 -> 1000)",
        "media_resolution low changes prompt tokens: unknown",
    ]


def test_the_probe_cli_is_a_capped_paid_mode_that_needs_no_footage(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    provider = FakeProvider(_probe_usage)
    monkeypatch.setattr(harness, "http_post", provider)
    ledger = tmp_path / "budget" / "attempts.jsonl"
    flags = _paid(tmp_path, max_usd="0.10", max_attempts="6")
    monkeypatch.setattr(sys, "argv", ["evaluation", "--accounting-probe", *flags])
    assert harness.main() == 0
    out = capsys.readouterr().out
    assert "total_tokens reported: yes" in out
    assert "media_resolution low changes prompt tokens: yes (2000 -> 1500)" in out
    assert "3 of 6 HTTP attempts" in out
    text = ledger.read_text(encoding="utf-8")
    assert len(text.splitlines()) == 3
    assert "Bearer" not in text and "data:image" not in text and "test-only-key" not in text


def test_the_probe_stops_at_its_cap_and_still_prints_what_it_paid_to_learn(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    provider = FakeProvider(_probe_usage)
    monkeypatch.setattr(harness, "http_post", provider)
    flags = _paid(tmp_path, max_usd="0.10", max_attempts="2")
    monkeypatch.setattr(sys, "argv", ["evaluation", "--accounting-probe", *flags])
    assert harness.main() == harness.BUDGET_EXIT
    out = capsys.readouterr().out
    assert len(provider.bodies) == 2
    assert '  production request: usage {"completion_tokens": 10' in out
    assert "total_tokens reported: yes" in out
    assert "completion_tokens_details.reasoning_tokens reported: yes" in out
    assert "media_resolution medium changes prompt tokens: no (2000 -> 2000)" in out
    assert "  media_resolution low: failed (stopped by the spend cap: --max-attempts 2" in out
    assert "media_resolution low changes prompt tokens: unknown" in out
    assert "Stopped by the spend cap: --max-attempts 2 reached." in out
    assert "stopped: --max-attempts 2 reached" in out


def test_a_probe_the_cap_stops_after_a_refused_variant_keeps_the_read_it_bought() -> None:
    # The production request is read. The provider refuses media_resolution with a
    # 400 and no usage, charged at the whole $0.0576 reserve, so the R0 cap of $0.10
    # refuses the third request before it is sent.
    sent: list[object] = []

    def provider(_url: str, _headers: dict[str, str], body: bytes, _t: float) -> tuple[int, bytes]:
        sent.append(json.loads(body).get("media_resolution"))
        if sent[-1] is None:
            usage = {"prompt_tokens": 300, "completion_tokens": 10, "total_tokens": 400}
            return 200, _provider_reply(usage)
        return 400, b'{"error": {"message": "Invalid JSON payload"}}'

    ledger = SpendLedger(
        6, Decimal("0.10"), prices=TokenPrices(Decimal(1), Decimal(2), "test"), run_id="r0"
    )
    reads = harness.accounting_probe(
        CONTRACT, model=CONTRACT.model, api_key="test-only-key", meter=ledger, post=provider
    )
    assert sent == [None, "medium"]
    assert [read.variant for read in reads] == [variant for variant, _ in harness.PROBE_VARIANTS]
    assert reads[0].usage == {"prompt_tokens": 300, "completion_tokens": 10, "total_tokens": 400}
    assert "(400)" in reads[1].failure
    assert reads[2].failure.startswith("stopped by the spend cap: --max-usd $0.10 reached")
    assert ledger.refusal is not None
    assert harness.probe_answers(reads) == [
        "total_tokens reported: yes",
        "completion_tokens_details.reasoning_tokens reported: no",
        "media_resolution medium changes prompt tokens: unknown",
        "media_resolution low changes prompt tokens: unknown",
    ]


def test_a_probe_whose_ledger_cannot_record_its_last_request_exits_as_stopped(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    provider = FakeProvider(_probe_usage)
    monkeypatch.setattr(harness, "http_post", provider)
    lines: list[dict[str, Any]] = []

    def disk_fills(line: dict[str, Any]) -> None:
        if len(lines) == 2:
            raise OSError("no space left on device")
        lines.append(line)

    ledger = SpendLedger(
        6,
        Decimal("0.10"),
        prices=TokenPrices(Decimal(1), Decimal(2), "test"),
        run_id="r0",
        sink=disk_fills,
    )
    assert harness._probe(CONTRACT, CONTRACT.model, "test-only-key", ledger) == harness.BUDGET_EXIT
    out = capsys.readouterr().out
    assert len(provider.bodies) == 3
    assert "media_resolution low changes prompt tokens: yes (2000 -> 1500)" in out
    assert "the spend ledger could not be written (no space left on device)" in out


@pytest.mark.parametrize("extra", [None, "--preflight"], ids=["no-limits", "preflight"])
def test_the_probe_refuses_without_its_limits_or_beside_a_preflight(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, extra: str | None
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    monkeypatch.setattr(harness, "http_post", _no_provider)
    probe = ["--accounting-probe"]
    flags = probe if extra is None else [*probe, extra, *_paid(tmp_path)]
    monkeypatch.setattr(sys, "argv", ["evaluation", *flags])
    with pytest.raises(SystemExit) as error:
        harness.main()
    assert error.value.code == 2


# --- Reviewer outcome --------------------------------------------------------------

SYRUP = "33333333-3333-4333-8333-333333333333"
#: The example catalog's rows as the gate would read them: the 500 mL syrup joins
#: its canonical item in bottles; the 250 mL row has no canonical item.
GATE_FACTS = bind_gate_facts(
    _room_catalog(),
    (
        FactRow(
            inventory_item_id=SYRUP,
            canonical_item_id="44444444-4444-4444-8444-444444444444",
            canonical_unit="bottle",
            room_unit=None,
            quantity_on_hand=5,
        ),
        FactRow(
            inventory_item_id="22222222-2222-4222-8222-222222222222",
            canonical_item_id=None,
            canonical_unit=None,
            room_unit=None,
            quantity_on_hand=5,
        ),
    ),
    profile="clean",
)


def _catalog_change(
    t: float,
    status: str,
    item: str | None,
    *,
    direction: str = "removed",
    quantity: int = 1,
    checked: bool = False,
) -> Outcome:
    """A catalog movement card. ``checked``: a counted card whose count the database
    accepts (one tap); otherwise a room-catalog-v1 card, which asks the count."""
    movement = Movement(
        t,
        direction,
        quantity,
        "Cough Syrup",
        "A & B",
        unit="bottle",
        catalog_status=status,
        inventory_item_id=item,
        catalog_snapshot_id=_room_catalog().snapshot_id,
        evidence=QuantityEvidence(
            kind="individual",
            packages_moved=quantity,
            units_per_package=1,
            label_text="",
            before=None,
            after=None,
        )
        if checked
        else None,
        quantity_valid=True if checked else None,
    )
    return Outcome((t - 0.3, t), "change", movement)


def _syrup_truth(labels: ClipLabels, *quantities: int) -> ExactClipTruth:
    return ExactClipTruth.model_validate(
        {
            "clip": labels.clip,
            "source_sha256": "a" * 64,
            "adjudicated_by": "test fixture",
            "adjudicated_at": "2026-10-01T12:00:00Z",
            "complete": True,
            "room_catalog_sha256": _room_catalog().sha256,
            "actions": [
                {
                    "event_index": index,
                    "sku": "syrup-500",
                    "quantity": quantity,
                    "unit": "bottle",
                    "identities": [
                        {"name": "Cough Syrup", "brand": "A & B", "variant": "", "size": ""}
                    ],
                    "catalog_target": {"inventory_item_id": SYRUP},
                }
                for index, quantity in enumerate(quantities)
            ],
        }
    )


def _five_actions(*, checked: bool = False) -> tuple[ClipLabels, ClipReads]:
    labels = _labels(
        _event("take", 1.0, 1.2, 1.5, "syrup"),
        _event("putback", 3.0, 3.2, 3.5, "syrup"),
        _event("take", 5.0, 5.2, 5.5, "syrup"),
        _event("touch_no_change", 7.0, 7.2, 7.5, "tins"),
        _event("take", 11.0, 11.2, 11.5, "syrup"),
        distractors=(SHOWN,),
    )
    reads = ClipReads(
        (
            _catalog_change(1.3, "matched", SYRUP, checked=checked),
            Outcome((3.0, 3.5), "label unreadable", Movement(3.3, "added", 1, "bottle")),
            _catalog_change(5.3, "not_on_list", None, checked=checked),
            _catalog_change(7.3, "matched", SYRUP, checked=checked),
            Outcome((9.0, 9.4), "uncertain direction"),
        ),
        0,
        0,
        (),
        0,
        0,
        (),
    )
    return labels, reads


def test_score_reads_gives_each_take_and_put_back_one_reviewer_outcome() -> None:
    labels, reads = _five_actions()
    catalog = _room_catalog()
    score = score_reads(labels, reads, gate=gate_state(catalog, GATE_FACTS))
    buckets = [action.reviewer.bucket if action.reviewer else None for action in score.actions]
    # Room-catalog-v1 cards carry no count evidence: a surviving row is preselected and
    # the count asked (reviewer-outcomes-v2), never a one tap.
    assert buckets == ["count_asked_unverified", "question", "needs_a_pick", None, "silent_miss"]
    first = score.actions[0].reviewer
    assert first is not None and (first.gate, first.suggested) == ("G1", SYRUP)
    # The touch and the shown bottle: false cards, by what they were on, never label text.
    assert [(card.category, card_type(card.card)) for _, card in score.false_cards] == [
        ("touch_no_change", "count_asked"),
        ("held_up_shown", "question"),
    ]
    unknown = score_reads(labels, reads, gate=gate_state(catalog, None))
    assert [a.reviewer.bucket for a in unknown.actions if a.reviewer][:3] == [
        "gate_unknown",
        "question",
        "needs_a_pick",
    ]
    baseline = score_reads(labels, reads)
    assert [a.reviewer.bucket for a in baseline.actions if a.reviewer][:3] == [
        "gate_unknown",
        "question",
        "gate_unknown",
    ]


def test_an_adjudicated_one_tap_is_correct_or_wrong_by_item_direction_and_count() -> None:
    labels = _labels(_event("take", 1, 1.2, 1.5, "syrup"), _event("putback", 3, 3.2, 3.5, "syrup"))

    def judged(checked: bool) -> list[ReviewerOutcome | None]:
        reads = ClipReads(
            (
                _catalog_change(1.3, "matched", SYRUP, checked=checked),
                _catalog_change(
                    3.3, "matched", SYRUP, direction="added", quantity=2, checked=checked
                ),
            ),
            0,
            0,
            (),
            0,
            0,
            (),
        )
        score = score_reads(
            labels,
            reads,
            truth=_syrup_truth(labels, 1, 1),
            gate=gate_state(_room_catalog(), GATE_FACTS),
        )
        assert [action.catalog_code for action in score.actions] == ["K1", "K1"]
        return [action.reviewer for action in score.actions]

    # Checked counts are one taps, judged on item, direction and count.
    [take, putback] = judged(checked=True)
    assert take is not None and take.bucket == "one_tap_correct"
    assert putback is not None and (putback.bucket, putback.wrong) == (
        "one_tap_wrong",
        ("quantity",),
    )
    # The same cards with no count evidence ask the count, so the count is never judged.
    [take, putback] = judged(checked=False)
    assert take is not None and take.bucket == "count_asked"
    assert putback is not None and (putback.bucket, putback.wrong) == ("count_asked", ())


def _reviewer_text(**changes: Any) -> str:
    labels = _labels(_event("take", 1, 1.2, 1.5, "syrup"), _event("putback", 3, 3.2, 3.5, "syrup"))
    labels = replace(labels, **changes)
    reads = ClipReads(
        (
            _catalog_change(1.3, "matched", SYRUP, checked=True),
            _catalog_change(3.3, "matched", SYRUP, direction="added", quantity=2, checked=True),
        ),
        1,
        2,
        (0.25,),
        0,
        0,
        (),
    )
    return receipt(
        CONTRACT,
        CONTRACT.model,
        [Run(EVERY_S, ((labels, "hands", reads),))],
        header=["Labels: synthetic"],
        exact_truth={labels.clip: _syrup_truth(labels, 1, 1)},
        room_catalog=_room_catalog(),
        gate_facts=GATE_FACTS,
    )


def test_the_receipt_leads_with_the_reviewer_outcome() -> None:
    text = _reviewer_text()
    lines = text.splitlines()
    assert lines[lines.index("Labels: synthetic") + 1].startswith("Reviewer outcome")
    assert text.index("Reviewer outcome") < text.index("Exact adjudicated scoring")
    assert _row(text, "take/put-back actions") == ["2"]
    assert _row(text, "one tap, correct") == ["1/2", "(<=97.5%)"]
    assert _row(text, "one tap, WRONG (writes a wrong count)") == ["1/2", "(<=97.5%)"]
    assert _row(text, "silent miss: no card") == ["0/2", "(<=77.6%)"]
    assert _row(text, "one-tap wrong among verified one-tap cards") == ["1/2", "(<=97.5%)"]
    assert _row(text, "K1 correct") == ["2"]
    assert _row(text, "WRONG matches that survive the gate") == ["0/0", "(no", "evidence)"]
    # Truth v1 takes any adjudicator string and attests nothing: never "human-adjudicated".
    assert "Truth basis: exact truth v1 (adjudicated_by recorded, not attested) (1 clip)" in text
    assert "human-adjudicated" not in text
    assert "far placements are unsupported and informational" in text
    assert "no close-shelf actions" in text
    assert "Labels are AI-authored until a person adjudicates them." in text
    assert "    reviewer: one_tap_wrong (G1 survives); one tap would write a wrong quantity" in text


def _syrup_facts(canonical_unit: str, room_unit: str | None = None) -> GateFacts:
    """The same rows with the 500 mL syrup's canonical and room units typed as given."""
    return bind_gate_facts(
        _room_catalog(),
        (
            FactRow(
                inventory_item_id=SYRUP,
                canonical_item_id="44444444-4444-4444-8444-444444444444",
                canonical_unit=canonical_unit,
                room_unit=room_unit,
                quantity_on_hand=5,
            ),
            FactRow(
                inventory_item_id="22222222-2222-4222-8222-222222222222",
                canonical_item_id=None,
                canonical_unit=None,
                room_unit=None,
                quantity_on_hand=5,
            ),
        ),
        profile="clean",
    )


#: A plural canonical unit: rule 155026 strips the suggestion (G2); the synonym
#: rules fold it back (D2).
PLURAL_FACTS = _syrup_facts("bottles")
#: A jar item read as a bottle: synonyms-v2 and room-unit-v1 key the two alike (D3d).
JAR_FACTS = _syrup_facts("jar")
#: A shared product counted each, whose room counts it in bottles: only room-unit-v1
#: reads the room unit (CAT-1).
ROOM_BOTTLE_FACTS = _syrup_facts("each", "bottle")


def test_the_receipt_scores_and_names_the_unit_rule_it_is_given() -> None:
    labels = _labels(_event("take", 1, 1.2, 1.5, "syrup"), _event("putback", 3, 3.2, 3.5, "syrup"))
    reads = ClipReads(
        (
            _catalog_change(1.3, "matched", SYRUP, checked=True),
            _catalog_change(3.3, "matched", SYRUP, direction="added", checked=True),
        ),
        1,
        2,
        (0.25,),
        0,
        0,
        (),
    )

    def scored(facts: GateFacts = PLURAL_FACTS, **rule: Any) -> str:
        return receipt(
            CONTRACT,
            CONTRACT.model,
            [Run(EVERY_S, ((labels, "hands", reads),))],
            header=[],
            exact_truth={labels.clip: _syrup_truth(labels, 1, 1)},
            room_catalog=_room_catalog(),
            gate_facts=facts,
            **rule,
        )

    deployed = scored()
    assert DEPLOYED_UNIT_RULE == "room-unit-v1"
    assert (
        "Gate: the Python replica of migration 20261012180000, unit rule room-unit-v1 (deployed)."
        in deployed
    )
    assert _row(deployed, "needs a pick: no surviving suggestion")[0] == "0/2"
    assert _row(deployed, "one tap, correct")[0] == "2/2"
    before = scored(rule="155026")
    assert "unit rule 155026 (not deployed: what the gate would do under it)." in before
    assert _row(before, "needs a pick: no surviving suggestion")[0] == "2/2"
    assert _row(before, "one tap, correct")[0] == "0/2"
    # A jar item read as a bottle survives only the container fold (D3d); replies read
    # before it rescore under synonyms-v1, the rule production ran then.
    jar = scored(JAR_FACTS)
    assert _row(jar, "one tap, correct")[0] == "2/2"
    jar_before = scored(JAR_FACTS, rule="synonyms-v1")
    assert "unit rule synonyms-v1 (not deployed: what the gate would do under it)." in jar_before
    assert _row(jar_before, "needs a pick: no surviving suggestion")[0] == "2/2"
    assert _row(jar_before, "one tap, correct")[0] == "0/2"
    # A room that counts the shared each product in bottles gets the one tap only
    # under room-unit-v1; replies read before it rescore under synonyms-v2.
    room = scored(ROOM_BOTTLE_FACTS)
    assert _row(room, "one tap, correct")[0] == "2/2"
    room_before = scored(ROOM_BOTTLE_FACTS, rule="synonyms-v2")
    assert "unit rule synonyms-v2 (not deployed: what the gate would do under it)." in room_before
    assert _row(room_before, "needs a pick: no surviving suggestion")[0] == "2/2"


def test_a_duplicate_still_has_its_one_catalog_choice_judged_by_the_gate() -> None:
    # A change plus a question is a duplicate, yet the gate judges that change's choice.
    labels = _labels(_event("take", 1, 1.2, 1.5, "syrup"), _event("putback", 3, 3.2, 3.5, "syrup"))
    reads = ClipReads(
        (
            _catalog_change(1.3, "matched", SYRUP),
            Outcome((1.0, 1.4), "uncertain direction"),
            _catalog_change(3.3, "matched", SYRUP, direction="added"),
        ),
        1,
        2,
        (0.25,),
        0,
        0,
        (),
    )
    truth = _syrup_truth(labels, 1, 1)
    gate = gate_state(_room_catalog(), GATE_FACTS)
    take, putback = score_reads(labels, reads, truth=truth, gate=gate).actions
    assert take.reviewer is not None and take.reviewer.bucket == "duplicate"
    assert (take.catalog_code, take.catalog_gate) == ("K1", "G1")
    assert (putback.catalog_code, putback.catalog_gate) == ("K1", "G1")
    runs = [Run(EVERY_S, ((labels, "hands", reads),))]
    text = receipt(
        CONTRACT,
        CONTRACT.model,
        runs,
        header=[],
        exact_truth={labels.clip: truth},
        room_catalog=_room_catalog(),
        gate_facts=GATE_FACTS,
    )
    assert _row(text, "duplicate: two or more cards") == ["1/2", "(<=97.5%)"]
    assert _row(text, "correct matches that survive the gate") == ["2/2", "(<=100.0%)"]
    assert _row(text, "WRONG matches that survive the gate") == ["0/0", "(no", "evidence)"]
    # Without the rows the gate cannot judge either match.
    unknown = receipt(
        CONTRACT,
        CONTRACT.model,
        runs,
        header=[],
        exact_truth={labels.clip: truth},
        room_catalog=_room_catalog(),
    )
    assert _row(unknown, "correct matches that survive the gate") == ["UNKNOWN"]


def test_the_close_shelf_is_held_to_the_bars_with_their_power() -> None:
    text = _reviewer_text(setup="close_cabinet_wall")
    assert "5 fps close shelf" in text
    assert (
        "  5 fps: silent_miss at most 2 of at least 61: inconclusive: n=2 is below the minimum "
        "61; a system at 5% passes this bar 100% of the time"
    ) in text
    assert "  5 fps: one_tap_wrong at most 0 of at least 29: inconclusive: n=2" in text


def test_missing_gate_facts_or_truth_are_never_a_one_tap_rate() -> None:
    labels, reads = _five_actions(checked=True)
    runs = [Run(EVERY_S, ((labels, "hands", reads),))]
    text = receipt(CONTRACT, CONTRACT.model, runs, header=[], room_catalog=_room_catalog())
    assert "Gate facts: not supplied" in text
    assert _row(text, "one-tap wrong among verified one-tap cards") == ["UNKNOWN"]
    assert _row(text, "movement card, survival unknown (no gate facts)") == ["1/4", "(<=75.1%)"]
    supplied = receipt(
        CONTRACT,
        CONTRACT.model,
        runs,
        header=[],
        room_catalog=_room_catalog(),
        gate_facts=GATE_FACTS,
    )
    assert _row(supplied, "one-tap wrong among verified one-tap cards") == ["INSUFFICIENT_TRUTH"]
    assert _row(supplied, "false cards (no take or put-back behind them)") == ["2"]
    assert _row(supplied, "on touch_no_change") == ["1"]
    assert _row(supplied, "on held_up_shown") == ["1"]
    # Each kind per labelled hour (14 s), with its exact Poisson upper bound.
    assert _row(supplied, "false one-tap cards per labelled hour") == ["257.1", "(<=1219.9)"]
    assert _row(supplied, "false questions per labelled hour") == ["257.1", "(<=1219.9)"]
    assert _row(supplied, "false cards needing a pick per labelled hour") == ["0.0", "(<=770.3)"]
    assert _row(supplied, "false movement cards, survival unknown per labelled hour") == [
        "0.0",
        "(<=770.3)",
    ]
    assert "tins" not in "\n".join(
        line for line in supplied.splitlines() if line.strip().startswith("on ")
    )


def test_a_run_writes_its_reviewer_outcomes_beside_its_replies(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    _cli(
        monkeypatch,
        tmp_path,
        "--fresh",
        "--cadences",
        "0.2",
        *_outputs(tmp_path),
        *_paid(tmp_path),
        provider=FakeProvider(),
    )
    monkeypatch.setattr(harness, "load_labels", lambda _path: [_labels(TAKE, PUTBACK)])
    assert harness.main() == 0
    path = tmp_path / "run.outcomes.json"
    assert f"Reviewer outcomes: {path}" in capsys.readouterr().out
    saved = json.loads(path.read_text(encoding="utf-8"))
    assert saved["schema"] == "reviewer-outcomes-v2"
    assert saved["labels_sha256"] == hashlib.sha256(harness.LABELS.read_bytes()).hexdigest()
    assert saved["gate_rule"] == "room-unit-v1" and saved["gate_facts_sha256"] is None
    assert saved["room_catalog_sha256"] is None and saved["gate_facts_profile"] is None
    [run] = saved["runs"]
    assert [(a["kind"], a["bucket"]) for a in run["actions"]] == [
        ("take", "silent_miss"),
        ("putback", "silent_miss"),
    ]
    # The clips it read, so two runs' false cards are compared over the same ones.
    assert run["clips"] == ["2026-10-01.10-00-00"]
    assert "Listerine" not in path.read_text(encoding="utf-8")


@pytest.mark.parametrize("rule", ["155026", "synonyms-v1"])
def test_a_run_scores_under_the_unit_rule_it_names(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, rule: str
) -> None:
    # Scoring only: the rule never changes what is cut, sent or published.
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    _cli(
        monkeypatch,
        tmp_path,
        "--fresh",
        "--cadences",
        "0.2",
        "--unit-rule",
        rule,
        *_outputs(tmp_path),
        *_paid(tmp_path),
        provider=FakeProvider(),
    )
    monkeypatch.setattr(harness, "load_labels", lambda _path: [_labels(TAKE, PUTBACK)])
    assert harness.main() == 0
    saved = json.loads((tmp_path / "run.outcomes.json").read_text(encoding="utf-8"))
    assert saved["gate_rule"] == rule
    text = (tmp_path / "run.txt").read_text(encoding="utf-8")
    assert f"unit rule {rule} (not deployed: what the gate would do under it)." in text


def test_existing_reviewer_outcomes_are_refused_before_anything_is_sent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    (tmp_path / "run.outcomes.json").write_text("{}", encoding="utf-8")
    provider = FakeProvider()
    _cli(monkeypatch, tmp_path, "--fresh", *_outputs(tmp_path), *_paid(tmp_path), provider=provider)
    with pytest.raises(SystemExit) as error:
        harness.main()
    assert error.value.code == 2
    assert "outcomes" in capsys.readouterr().err
    assert not provider.bodies


def test_reviewer_outcomes_are_refused_inside_a_git_checkout() -> None:
    inside = harness.AGENT / "never-written-by-tests" / "replies"
    with pytest.raises(ValueError, match="inside the git checkout"):
        harness.outcomes_path(inside, Path("receipt.txt"))
    assert not inside.parent.exists()


# --- Catalog first: what production sends ---------------------------------------------


def _footage_argv(tmp_path: Path, *flags: str) -> list[str]:
    return [
        "evaluation",
        "--footage",
        str(tmp_path),
        "--replies",
        str(tmp_path / "replies"),
        "--output",
        str(tmp_path / "receipt.txt"),
        *flags,
    ]


@pytest.mark.parametrize("flags", [[], ["--preflight"]])
def test_a_footage_run_reads_with_the_room_catalog_unless_it_names_the_baseline(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    flags: list[str],
) -> None:
    monkeypatch.setattr(sys, "argv", _footage_argv(tmp_path, *flags))
    with pytest.raises(SystemExit) as error:
        harness.main()
    assert error.value.code == 2
    said = capsys.readouterr().err
    assert "room-catalog-v1" in said and "--room-catalog" in said and "--baseline-prompt" in said
    assert not (tmp_path / "replies").exists()


def test_the_baseline_prompt_and_a_room_catalog_exclude_each_other(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    flags = [
        "--room-catalog",
        str(tmp_path / "room.json"),
        "--clip-contract",
        clip_contract.ROOM_CATALOG_V1,
        "--baseline-prompt",
        "--clips",
        "x",
    ]
    monkeypatch.setattr(sys, "argv", _footage_argv(tmp_path, *flags))
    with pytest.raises(SystemExit) as error:
        harness.main()
    assert error.value.code == 2
    assert "not allowed with" in capsys.readouterr().err


def test_gate_facts_describe_the_rows_behind_a_room_catalog(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    flags = ["--baseline-prompt", "--gate-facts", str(tmp_path / "room.gate.json")]
    monkeypatch.setattr(sys, "argv", _footage_argv(tmp_path, *flags))
    with pytest.raises(SystemExit) as error:
        harness.main()
    assert error.value.code == 2
    # The refusal's own words: argparse's usage line names --gate-facts on every error.
    assert "--gate-facts describes the rows behind a --room-catalog: pass both" in (
        capsys.readouterr().err
    )


def _frozen_room(tmp_path: Path, name: str) -> tuple[Path, Path]:
    """A room frozen by scripts/room_catalog.py: its catalog and its clean gate facts."""
    source = tmp_path / f"{name}.csv"
    source.write_text(
        ",".join(room_catalog.COLUMNS)
        + "\nsyrup,Cough Syrup 500 ml,A & B,Cough Syrup,bottle,,,4\n",
        encoding="utf-8",
    )
    assert room_catalog.main(["freeze", str(source)]) == 0
    return tmp_path / f"{name}.json", tmp_path / f"{name}.gate.json"


def test_gate_facts_of_another_room_are_refused_before_any_footage_is_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    catalog, _ = _frozen_room(tmp_path, "cabinet")
    _, other = _frozen_room(tmp_path, "other")
    capsys.readouterr()

    def unexpected_run(_task: harness._Task) -> harness._Done:
        pytest.fail("gate facts are checked before any footage or provider work")

    monkeypatch.setattr(harness, "_run", unexpected_run)
    flags = [
        "--room-catalog",
        str(catalog),
        "--clip-contract",
        clip_contract.ROOM_CATALOG_V1,
        "--gate-facts",
        str(other),
        "--clips",
        "2026",
    ]
    monkeypatch.setattr(sys, "argv", _footage_argv(tmp_path, *flags, "--offline"))
    with pytest.raises(SystemExit) as error:
        harness.main()
    assert error.value.code == 2
    said = capsys.readouterr().err
    assert "invalid --gate-facts" in said and "another room catalog" in said
    assert not (tmp_path / "receipt.txt").exists()


def _sampling() -> dict[str, Any]:
    config = ClipConfig()
    return {
        "every_s": config.every_s,
        "max_edge": config.max_edge,
        "jpeg_quality": config.jpeg_quality,
    }


def test_the_receipt_names_the_contract_the_helper_sends_and_its_hashes() -> None:
    labels, reads = _five_actions()
    runs = [Run(EVERY_S, ((labels, "hands", reads),))]
    catalog = _room_catalog()
    extension = load_catalog_contract(catalog, baseline=CONTRACT)
    text = receipt(
        CONTRACT, CONTRACT.model, runs, header=[], room_catalog=catalog, gate_facts=GATE_FACTS
    )
    assert (
        f"Contract sent: room-catalog-v1 (legacy review evaluation), extending {CONTRACT.contract}"
    ) in text
    assert f"Prompt sha256: {CONTRACT.prompt_sha256}" in text
    assert f"catalog prompt suffix sha256: {extension.prompt_suffix_sha256}" in text
    policy = extension.policy_id(CONTRACT.model, _sampling())
    assert f"Catalog policy for {CONTRACT.model}: {policy}" in text
    assert "Gate facts: profile clean (every canonical unit is the row's package" in text
    baseline = receipt(CONTRACT, CONTRACT.model, runs, header=[])
    assert f"Contract sent: {CONTRACT.contract}" in baseline
    assert "BASELINE" in baseline and "the shipped Helper never sends it" in baseline
    assert "Catalog policy" not in baseline and "catalog prompt suffix" not in baseline
    cloud = CONTRACT.policy_id(CONTRACT.model, _sampling())
    assert f"Cloud policy for {CONTRACT.model}: {cloud}" in baseline
    assert "Gate facts: none" in baseline


def test_as_typed_gate_facts_are_an_illustration_and_more_cameras_hold_the_cards() -> None:
    labels, reads = _five_actions()
    runs = [Run(EVERY_S, ((labels, "hands", reads),))]
    typed = bind_gate_facts(_room_catalog(), GATE_FACTS.rows, profile="as_typed", cameras_in_room=2)
    text = receipt(
        CONTRACT, CONTRACT.model, runs, header=[], room_catalog=_room_catalog(), gate_facts=typed
    )
    assert "Gate facts: profile as_typed (units as typed, a sensitivity illustration only" in text
    assert "2 cameras in the room" in text
    # Each action with a card is held, never one tap: the one-tap rows and the
    # one_tap_wrong bar see none of them.
    assert _row(text, "held: the room has more than one camera, so no one tap")[0] == "3/4"
    for key, name in harness.REVIEWER_ROWS:
        if key == "evidence_refused":
            # Printed only when a column holds one.
            assert name not in text
        elif key not in ("held", "silent_miss"):
            assert _row(text, name)[0] == "0/4", name
    assert _row(text, "silent miss: no card")[0] == "1/4"
    # The one_tap_wrong bar reads this same rate (``_one_tap_wrong``).
    assert _row(text, "one-tap wrong among verified one-tap cards")[0] == "0/0"
    # One camera: no held row at all, so a one-camera receipt reads as it always did.
    facts = {"room_catalog": _room_catalog(), "gate_facts": GATE_FACTS}
    one = receipt(CONTRACT, CONTRACT.model, runs, header=[], **facts)
    assert "held: the room" not in one


def test_a_catalog_run_binds_its_gate_facts_in_the_receipt_and_the_outcomes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    catalog = tmp_path / "room.json"
    catalog.write_text(json.dumps(_room_catalog().wire()), encoding="utf-8")
    facts = tmp_path / "room.gate.json"
    facts.write_text(json.dumps(GATE_FACTS.wire()), encoding="utf-8")
    provider = FakeProvider()
    _cli(
        monkeypatch,
        tmp_path,
        "--fresh",
        "--room-catalog",
        str(catalog),
        "--clip-contract",
        clip_contract.ROOM_CATALOG_V1,
        "--gate-facts",
        str(facts),
        "--clips",
        _labels().clip,
        *_outputs(tmp_path),
        *_paid(tmp_path),
        provider=provider,
    )
    assert harness.main() == 0
    facts_sha = hashlib.sha256(facts.read_bytes()).hexdigest()
    text = (tmp_path / "run.txt").read_text(encoding="utf-8")
    assert f"Gate facts: sha256 {facts_sha}; profile clean" in text
    assert "Contract sent: room-catalog-v1" in text
    assert provider.bodies and all(
        "ROOM PRODUCT LIST" in body["messages"][0]["content"][0]["text"] for body in provider.bodies
    )
    saved = json.loads((tmp_path / "run.outcomes.json").read_text(encoding="utf-8"))
    assert saved["room_catalog_sha256"] == _room_catalog().sha256
    assert (saved["gate_facts_sha256"], saved["gate_facts_profile"]) == (facts_sha, "clean")


# --- Consent, run plans and the split (M11a) ------------------------------------------


def _stopped(capsys: pytest.CaptureFixture[str]) -> str:
    with pytest.raises(SystemExit) as error:
        harness.main()
    assert error.value.code == 2
    return capsys.readouterr().err


def test_a_paid_footage_run_needs_consent_and_its_plan(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    provider = FakeProvider()
    flags = ["--fresh", *_outputs(tmp_path), *_paid(tmp_path)]
    _cli(monkeypatch, tmp_path, *flags, provider=provider, consented=False)
    assert "a paid footage run needs --registry and --run-plan" in _stopped(capsys)
    assert not provider.bodies and not (tmp_path / "run-replies").exists()


def test_registry_and_run_plan_belong_to_a_paid_footage_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _cli(monkeypatch, tmp_path, *_outputs(tmp_path), "--registry", str(tmp_path / "r.jsonl"))
    assert "are for a paid footage run" in _stopped(capsys)


@pytest.mark.parametrize(
    "consent,said",
    [
        ({"allowed_uses": ["local_eval", "numeric_features"]}, "does not allow gemini_paid_upload"),
        ({"consent_ref": None}, "has no consent_ref"),
        ({"people_in_frame_confirmed": False}, "people in frame"),
        ({"excluded_sources": ["2026-10-01.10-00-00.mp4"]}, "leaves it out"),
        ({"retention_until": "2020-01-01"}, "retention"),
    ],
)
def test_paid_upload_without_consent_is_refused_before_anything_is_sent(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    consent: dict[str, Any],
    said: str,
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    provider = FakeProvider()
    flags = ["--fresh", *_outputs(tmp_path), *_paid(tmp_path)]
    _cli(monkeypatch, tmp_path, *flags, provider=provider, consented=False)
    granted = _consented(tmp_path, flags, _labels().clip, **consent)
    monkeypatch.setattr(sys, "argv", [*sys.argv, *granted])
    assert said in _stopped(capsys)
    assert not provider.bodies and not (tmp_path / "run-replies").exists()
    assert not (tmp_path / "budget").exists()


def test_a_recording_in_no_registered_session_is_never_uploaded(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    provider = FakeProvider()
    _cli(monkeypatch, tmp_path, "--fresh", *_outputs(tmp_path), *_paid(tmp_path), provider=provider)
    (tmp_path / "footage" / f"{_labels().clip}.mp4").write_bytes(b"another recording")
    assert "no registered session" in _stopped(capsys)
    assert not provider.bodies


def test_a_clip_whose_labels_mention_a_face_is_never_uploaded_for_pay(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    labels = tmp_path / "labels.jsonl"
    line = {"clip": _labels().clip, "distractors": [{"start_s": 1, "end_s": 2, "what": "Face"}]}
    labels.write_text(json.dumps(line) + "\n", encoding="utf-8")
    provider = FakeProvider()
    flags = ["--fresh", "--labels", str(labels), *_outputs(tmp_path), *_paid(tmp_path)]
    _cli(monkeypatch, tmp_path, *flags, provider=provider)
    assert "mention a face" in _stopped(capsys)
    assert not provider.bodies


@pytest.mark.parametrize(
    "change,said",
    [
        ({"max_attempts": "9"}, "--max-attempts 10"),
        ({"dirty": True}, "clean checkout"),
        ({"head": "1" * 40}, "commit"),
    ],
)
def test_a_paid_run_is_the_run_its_plan_describes(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    change: dict[str, Any],
    said: str,
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    provider = FakeProvider()
    flags = ["--fresh", *_outputs(tmp_path), *_paid(tmp_path, max_attempts="10")]
    _cli(monkeypatch, tmp_path, *flags, provider=provider, consented=False)
    planned = _paid(tmp_path, max_attempts=change.get("max_attempts", "10"))
    monkeypatch.setattr(sys, "argv", [*sys.argv, *_consented(tmp_path, planned, _labels().clip)])
    monkeypatch.setattr(harness, "git_dirty", lambda: change.get("dirty", False))
    monkeypatch.setattr(harness, "git_head", lambda: change.get("head", "0" * 40))
    assert said in _stopped(capsys)
    assert not provider.bodies


def test_the_paid_command_preflights_with_its_consent_and_plan_and_no_key(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    (tmp_path / "run-replies").mkdir()
    flags = ["--preflight", "--allow-paid-missing", *_outputs(tmp_path), *_paid(tmp_path)]
    _cli(monkeypatch, tmp_path, *flags)
    assert harness.main() == 0
    assert "3 reads" in capsys.readouterr().out
    # Consent is checked at the preflight too.
    _cli(monkeypatch, tmp_path, *flags, consented=False)
    granted = _consented(tmp_path, flags, _labels().clip, allowed_uses=["local_eval"])
    monkeypatch.setattr(sys, "argv", [*sys.argv, *granted])
    assert "does not allow gemini_paid_upload" in _stopped(capsys)


def _with(flags: list[str], **values: str) -> list[str]:
    """``flags`` with each ``--flag-name`` given its value, replaced or added."""
    changed = list(flags)
    for name, value in values.items():
        flag = "--" + name.replace("_", "-")
        if flag in changed:
            changed[changed.index(flag) + 1] = value
        else:
            changed += [flag, value]
    return changed


@pytest.mark.parametrize(
    "run,planned,said",
    [
        ({}, {"model": "gemini-3.8-pro"}, "reads with model gemini-3.8-pro, not gemini-3.8-flash"),
        ({"model": "gemini-3.8-pro"}, {}, "reads with model gemini-3.8-flash, not gemini-3.8-pro"),
        ({}, {"input_usd_per_million": "0.75"}, "not --input-usd-per-million 1"),
        ({}, {"output_usd_per_million": "3.75"}, "not --output-usd-per-million 2"),
    ],
)
def test_a_paid_run_reads_with_the_model_and_token_rates_its_plan_names(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    run: dict[str, str],
    planned: dict[str, str],
    said: str,
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    provider = FakeProvider()
    flags = ["--fresh", *_outputs(tmp_path), *_with(_paid(tmp_path), **run)]
    _cli(monkeypatch, tmp_path, *flags, provider=provider, consented=False)
    plan = _consented(tmp_path, _with(_paid(tmp_path), **planned), _labels().clip)
    monkeypatch.setattr(sys, "argv", [*sys.argv, *plan])
    assert said in _stopped(capsys)
    assert not provider.bodies and not (tmp_path / "budget").exists()


@pytest.mark.parametrize("mode", ["--fresh", "--accounting-probe"])
@pytest.mark.parametrize("flag", ["--input-usd-per-million", "--output-usd-per-million"])
def test_a_paid_run_refuses_a_zero_token_rate(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    mode: str,
    flag: str,
) -> None:
    # At a zero rate an attempt costs nothing, so the dollar cap would never stop the run.
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    provider = FakeProvider()
    flags = _paid(tmp_path)
    flags[flags.index(flag) + 1] = "0.0"
    _cli(monkeypatch, tmp_path, mode, *_outputs(tmp_path), *flags, provider=provider)
    assert "token rates must be positive" in _stopped(capsys)
    assert not provider.bodies and not (tmp_path / "budget").exists()


def test_a_paid_run_under_a_plan_that_names_no_model_or_rates_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    # A plan written before plans named them still loads, but never buys a read.
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    provider = FakeProvider()
    _cli(monkeypatch, tmp_path, "--fresh", *_outputs(tmp_path), *_paid(tmp_path), provider=provider)
    path = tmp_path / "data-root" / "runs" / "test-run" / "plan.json"
    older = json.loads(path.read_text(encoding="utf-8"))
    for name in ("model", "input_usd_per_million", "output_usd_per_million"):
        del older[name]
    path.write_text(json.dumps(older), encoding="utf-8")
    said = _stopped(capsys)
    assert "add model, input_usd_per_million and output_usd_per_million" in said
    assert not provider.bodies


def test_a_resume_after_the_plans_dollar_cap_is_spent_is_refused_until_more_is_acknowledged(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    provider = FakeProvider()
    replies = tmp_path / "run-replies"
    ledger = tmp_path / "budget" / "attempts.jsonl"
    plan = tmp_path / "data-root" / "runs" / "test-run" / "plan.json"
    # At the 2026 rates the reserve was sized at ($0.75/$3.75 per million), it is $0.0576:
    # $0.06 holds one beside up to $0.0024 charged, so two $0.0015 reads.
    paid = _paid(tmp_path, max_usd="0.06")
    paid[paid.index("--input-usd-per-million") + 1] = "0.75"
    paid[paid.index("--output-usd-per-million") + 1] = "3.75"
    first = ["--fresh", "--cadences", "0.2", *_outputs(tmp_path), *paid]
    _cli(monkeypatch, tmp_path, *first, provider=provider)
    assert harness.main() == harness.BUDGET_EXIT
    out = capsys.readouterr().out
    assert len(provider.bodies) == 2
    assert "Run plan test-run: its earlier invocations made 0 HTTP attempts" in out
    assert "This run plan's $0.06 cap is spent ($0.003000 charged under it" in out
    assert "Resume with" not in out
    plan_sha = hashlib.sha256(plan.read_bytes()).hexdigest()
    lines = [json.loads(line) for line in ledger.read_text(encoding="utf-8").splitlines()]
    assert {line["plan_sha256"] for line in lines} == {plan_sha}

    # Resuming the same plan would spend the cap again: refused before anything is sent.
    resume = ["--allow-paid-missing", "--cadences", "0.2", "--replies", str(replies)]
    resume += ["--output", str(tmp_path / "resumed.txt"), *paid]
    _cli(monkeypatch, tmp_path, *resume, provider=provider)
    refused = _stopped(capsys)
    assert "this run plan's $0.06 cap is spent" in refused
    assert "charged $0.003000 in 2 HTTP attempts" in refused
    assert "--acknowledge-extra-usd" in refused
    assert len(provider.bodies) == 2 and not (tmp_path / "resumed.txt").exists()

    # With an amount beyond the cap acknowledged, the resume buys only what is missing.
    _cli(monkeypatch, tmp_path, *resume, "--acknowledge-extra-usd", "0.10", provider=provider)
    assert harness.main() == 0
    assert len(provider.bodies) == 3
    text = (tmp_path / "resumed.txt").read_text(encoding="utf-8")
    assert "run plan total 3 attempts, $0.004500" in text
    assert (
        "Spend past the plan's cap acknowledged (--acknowledge-extra-usd): up to $0.10 beyond "
        "$0.06, in all" in text
    )
    lines = [json.loads(line) for line in ledger.read_text(encoding="utf-8").splitlines()]
    [acknowledged] = [line for line in lines if line["outcome"] == "acknowledged"]
    assert acknowledged["acknowledged_extra_usd"] == "0.100000"
    assert acknowledged["plan_sha256"] == plan_sha


def test_acknowledging_spend_past_a_cap_is_refused_where_nothing_needs_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    provider = FakeProvider()
    acknowledged = ["--acknowledge-extra-usd", "1"]
    # A plan with its cap still unspent.
    _cli(monkeypatch, tmp_path, "--fresh", *_outputs(tmp_path), *_paid(tmp_path), *acknowledged)
    assert "only for a run plan whose cap is spent" in _stopped(capsys)
    # A run that buys nothing, and the probe, which has no plan.
    _cli(monkeypatch, tmp_path, *_outputs(tmp_path), *acknowledged)
    assert "is for a paid footage run" in _stopped(capsys)
    probe = ["evaluation", "--accounting-probe", *_paid(tmp_path), *acknowledged]
    monkeypatch.setattr(sys, "argv", probe)
    assert "is for a paid footage run" in _stopped(capsys)
    assert not provider.bodies


def test_a_ledger_whose_spend_cannot_be_read_refuses_the_paid_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    provider = FakeProvider()
    ledger = tmp_path / "budget" / "attempts.jsonl"
    ledger.parent.mkdir()
    ledger.write_text('{"run_id": "half a line', encoding="utf-8")
    _cli(monkeypatch, tmp_path, "--fresh", *_outputs(tmp_path), *_paid(tmp_path), provider=provider)
    said = _stopped(capsys)
    assert "--ledger: ledger line 1 is not JSON" in said and "cannot be read" in said
    assert not provider.bodies


# --- Prompt variants (PR-7): their own policy, their own replies ------------------------

HINTED = load_variant("reach-window-hint")
MIRROR = load_variant("mirror-rule")


class WatchingVariant(harness.VariantRecognizer):
    """The variant recognizer, handing each payload to the scripted model before it reads."""

    def __init__(
        self, gemini: ScriptedGemini | None, book: ReplyBook, variant: VariantClipContract = HINTED
    ) -> None:
        super().__init__(variant, model=variant.model, book=book, client=gemini)
        self._gemini = gemini

    def recognize(self, payload: dict[str, Any]) -> dict[str, Any]:
        if self._gemini is not None:
            self._gemini.payloads.append(payload)
        return super().recognize(payload)


def _read_variant(
    gemini: ScriptedGemini | None, book: ReplyBook, variant: VariantClipContract = HINTED
) -> tuple[ClipReads, WatchingVariant]:
    recognizer = WatchingVariant(gemini, book, variant)
    reads = read_frames(
        _frames(14.0),
        _labels(),
        ScriptedArm((3.0, 3.4)),
        ReachConfig(),
        every_s=EVERY_S,
        recognizer=recognizer,
    )
    return reads, recognizer


def test_a_variant_reads_each_clip_with_its_own_prompt_and_reach_window(tmp_path: Path) -> None:
    path = tmp_path / "variant.json"
    gemini = ScriptedGemini(_one_take)
    paid, _ = _read_variant(
        gemini, ReplyBook(path, source_sha256="v", contract_variant=HINTED.binding)
    )
    [body] = gemini.bodies
    [payload] = gemini.payloads
    reach = payload["reach"]
    text = body["messages"][0]["content"][0]["text"]
    said = f"from {frame_label(reach['entry_s'])} to {frame_label(reach['exit_s'])}."
    assert f"A hand reached into the storage area {said}" in text
    assert [outcome.kind for outcome in paid.outcomes] == ["change"]
    saved = json.loads(path.read_text(encoding="utf-8"))
    assert saved["contract_variant"] == HINTED.binding
    [entry] = saved["reads"]
    assert entry["clip"]["policy_id"] == HINTED.policy_id(HINTED.model, payload["sampling"])
    assert entry["clip"]["policy_id"] != CONTRACT.policy_id(CONTRACT.model, payload["sampling"])
    # Rescored under the same variant: no new request, the same publications.
    replayed, again = _read_variant(
        None, ReplyBook(path, source_sha256="v", contract_variant=HINTED.binding)
    )
    assert again.missing == 0
    _assert_replayed(paid, replayed)


def test_variant_and_production_replies_never_open_each_other(tmp_path: Path) -> None:
    production = tmp_path / "production.json"
    _read(
        ScriptedArm((3.0, 3.4)), ScriptedGemini(_one_take), ReplyBook(production, source_sha256="v")
    )
    # Production's reply book is as it always was.
    assert "contract_variant" not in json.loads(production.read_text(encoding="utf-8"))
    with pytest.raises(ValueError, match="production replies.*own --replies folder"):
        ReplyBook(production, source_sha256="v", contract_variant=HINTED.binding)
    variant = tmp_path / "variant.json"
    _read_variant(
        ScriptedGemini(_one_take),
        ReplyBook(variant, source_sha256="v", contract_variant=HINTED.binding),
    )
    with pytest.raises(ValueError, match="prompt variant reach-window-hint"):
        ReplyBook(variant, source_sha256="v")
    with pytest.raises(ValueError, match="prompt variant reach-window-hint"):
        ReplyBook(variant, source_sha256="v", contract_variant=MIRROR.binding)
    # Another version of the same variant is another variant.
    newer = {**HINTED.binding, "fixture_sha256": "0" * 64}
    with pytest.raises(ValueError, match="prompt variant reach-window-hint"):
        ReplyBook(variant, source_sha256="v", contract_variant=newer)
    # A recognizer reads only its own variant's book, and only with a variant.
    other = ReplyBook(tmp_path / "other.json", source_sha256="v", contract_variant=MIRROR.binding)
    with pytest.raises(ValueError, match="not bound to this prompt variant"):
        WatchingVariant(None, other)
    with pytest.raises(TypeError, match="committed variant"):
        harness.VariantRecognizer(
            CONTRACT,
            model=CONTRACT.model,
            book=ReplyBook(tmp_path / "p.json", source_sha256="v"),
            client=None,
        )
    # With its binding edited away, a variant's book still answers no production read.
    saved = json.loads(variant.read_text(encoding="utf-8"))
    del saved["contract_variant"]
    variant.write_text(json.dumps(saved), encoding="utf-8")
    client = ScriptedGemini(_one_take)
    with pytest.raises(ValueError, match="original runner"):
        _read(ScriptedArm((3.0, 3.4)), client, ReplyBook(variant, source_sha256="v"))
    assert not client.bodies


def test_a_variant_read_is_keyed_apart_and_production_keeps_its_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    production = harness._trigger_fingerprint(ZONE)
    assert harness._variant_fingerprint(production, None) == production
    hinted = harness._variant_fingerprint(production, HINTED)
    mirror = harness._variant_fingerprint(production, MIRROR)
    assert len({production, hinted, mirror}) == 3
    assert harness._variant_fingerprint(production, replace(HINTED, fixture_sha256="0" * 64)) != (
        hinted
    )
    # The code that applies a variant binds variant reads only.
    for owner, name in (
        (clip_contract.VariantClipContract, "request"),
        (clip_contract.VariantClipContract, "with_reach"),
        (harness.VariantRecognizer, "recognize"),
    ):
        with monkeypatch.context() as patch:
            patch.setattr(owner, name, _edited)
            assert harness._trigger_fingerprint(ZONE) == production
            assert harness._variant_fingerprint(production, HINTED) != hinted


def test_only_a_committed_variant_is_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _cli(monkeypatch, tmp_path, *_outputs(tmp_path), "--contract-variant", "media-resolution")
    said = _stopped(capsys)
    assert "not a committed prompt variant" in said and "reasoning-effort-medium" in said
    assert not (tmp_path / "run-replies").exists()


def test_the_accounting_probe_sends_production_s_request_only(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    monkeypatch.setattr(harness, "http_post", _no_provider)
    argv = ["evaluation", "--accounting-probe", "--contract-variant", "mirror-rule"]
    monkeypatch.setattr(sys, "argv", [*argv, *_paid(tmp_path)])
    assert "--contract-variant" in _stopped(capsys)
    assert not (tmp_path / "budget").exists()


def test_a_variant_run_names_its_variant_and_keeps_its_replies_apart(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    provider = FakeProvider()
    replies = tmp_path / "run-replies"
    flags = ["--fresh", "--contract-variant", "reach-window-hint"]
    _cli(monkeypatch, tmp_path, *flags, *_outputs(tmp_path), *_paid(tmp_path), provider=provider)
    monkeypatch.setattr(harness, "load_labels", lambda _path: [_labels(TAKE, PUTBACK)])
    assert harness.main() == 0
    assert len(provider.bodies) == 3
    for body in provider.bodies:
        text = body["messages"][0]["content"][0]["text"]
        assert "A hand reached into the storage area from t=" in text and "{reach_" not in text
    receipt_text = (tmp_path / "run.txt").read_text(encoding="utf-8")
    sha = HINTED.fixture_sha256
    # The production fingerprint it extends, as a production receipt prints its own,
    # so a variant receipt and its paired production receipt match line for line.
    production = harness._trigger_fingerprint()
    assert (
        "Contract variant: reach-window-hint (eval-only; production never sends it); "
        f"fixtures/camera/variants/reach-window-hint.json sha256 {sha}; extends "
        f"production's trigger/input implementation fingerprint {production}; {HINTED.change}"
    ) in receipt_text
    fingerprint = harness._variant_fingerprint(harness._trigger_fingerprint(), HINTED)
    assert f"Trigger/input implementation fingerprint: {fingerprint}" in receipt_text
    assert f"Prompt sha256: {HINTED.prompt_sha256}" in receipt_text
    assert (
        "fixtures/camera/variants/reach-window-hint.json"
        in receipt_text.split("Contract sent:", 1)[1].splitlines()[0]
    )
    outcomes = json.loads((tmp_path / "run.outcomes.json").read_text(encoding="utf-8"))
    assert outcomes["contract_variant"] == "reach-window-hint"
    assert outcomes["contract_variant_sha256"] == sha
    [book] = replies.iterdir()
    saved = json.loads(book.read_text(encoding="utf-8"))
    assert saved["contract_variant"] == HINTED.binding
    # Every read is keyed on the variant's input fingerprint, not production's.
    keyed = harness._variant_fingerprint(harness._trigger_fingerprint(ZONE), HINTED)
    assert keyed != harness._trigger_fingerprint(ZONE)
    assert {entry["clip"]["trigger_fingerprint"] for entry in saved["reads"]} == {keyed}

    # Production cannot rescore the variant's replies; the variant can, for free.
    rescore = ["--replies", str(replies), "--output", str(tmp_path / "production.txt")]
    _cli(monkeypatch, tmp_path, *rescore)
    said = _stopped(capsys)
    assert "prompt variant reach-window-hint" in said and "--contract-variant" in said
    rescore = ["--replies", str(replies), "--output", str(tmp_path / "rescored.txt")]
    _cli(monkeypatch, tmp_path, "--contract-variant", "reach-window-hint", *rescore)
    monkeypatch.setattr(harness, "load_labels", lambda _path: [_labels(TAKE, PUTBACK)])
    assert harness.main() == 0
    assert len(provider.bodies) == 3
    rescored = (tmp_path / "rescored.txt").read_text(encoding="utf-8")
    assert _row(rescored, "saved replies/failures replayed") == ["3"]

    # Once the code that applies the variant is edited, its saved replies no longer open.
    monkeypatch.setattr(clip_contract.VariantClipContract, "request", _edited)
    rescore = ["--replies", str(replies), "--output", str(tmp_path / "edited.txt")]
    _cli(monkeypatch, tmp_path, "--contract-variant", "reach-window-hint", *rescore)
    monkeypatch.setattr(harness, "load_labels", lambda _path: [_labels(TAKE, PUTBACK)])
    with pytest.raises(ValueError, match="trigger/input implementation"):
        harness.main()
    assert len(provider.bodies) == 3
    assert not (tmp_path / "edited.txt").exists()


def test_a_variant_reads_with_the_room_catalog_as_the_shipped_helper_asks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    catalog = tmp_path / "room.json"
    catalog.write_text(json.dumps(_room_catalog().wire()), encoding="utf-8")
    facts = tmp_path / "room.gate.json"
    facts.write_text(json.dumps(GATE_FACTS.wire()), encoding="utf-8")
    provider = FakeProvider()
    flags = [
        "--fresh",
        "--contract-variant",
        "reach-window-hint",
        "--room-catalog",
        str(catalog),
        "--clip-contract",
        clip_contract.ROOM_CATALOG_V1,
    ]
    flags += ["--gate-facts", str(facts), "--clips", _labels().clip]
    _cli(monkeypatch, tmp_path, *flags, *_outputs(tmp_path), *_paid(tmp_path), provider=provider)
    assert harness.main() == 0
    assert len(provider.bodies) == 3
    for body in provider.bodies:
        hinted, listed, _ = body["messages"][0]["content"][0]["text"].partition("ROOM PRODUCT LIST")
        assert "A hand reached into the storage area from t=" in hinted and listed
    extension = load_catalog_contract(_room_catalog(), baseline=HINTED)
    production = load_catalog_contract(_room_catalog(), baseline=CONTRACT)
    policy = extension.policy_id(HINTED.model, _sampling())
    assert policy != production.policy_id(CONTRACT.model, _sampling())
    [book] = (tmp_path / "run-replies").iterdir()
    saved = json.loads(book.read_text(encoding="utf-8"))
    assert {entry["clip"]["policy_id"] for entry in saved["reads"]} == {policy}
    assert saved["contract_variant"] == HINTED.binding
    assert saved["room_catalog_sha256"] == _room_catalog().sha256
    text = (tmp_path / "run.txt").read_text(encoding="utf-8")
    assert "over fixtures/camera/variants/reach-window-hint.json (eval-only variant)" in text


def test_a_variant_run_refuses_production_replies_before_anything_is_sent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    provider = FakeProvider()
    _cli(monkeypatch, tmp_path, "--fresh", *_outputs(tmp_path), *_paid(tmp_path), provider=provider)
    assert harness.main() == 0
    bought = len(provider.bodies)
    flags = [
        "--allow-paid-missing",
        "--contract-variant",
        "mirror-rule",
        "--replies",
        str(tmp_path / "run-replies"),
        "--output",
        str(tmp_path / "variant.txt"),
        *_paid(tmp_path),
    ]
    _cli(monkeypatch, tmp_path, *flags, provider=provider)
    assert "own --replies folder" in _stopped(capsys)
    assert len(provider.bodies) == bought


def test_a_paid_variant_run_must_be_the_variant_its_plan_names(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    provider = FakeProvider()
    flags = ["--fresh", "--contract-variant", "mirror-rule", *_outputs(tmp_path), *_paid(tmp_path)]
    _cli(monkeypatch, tmp_path, *flags, provider=provider, consented=False)
    # The plan written for a production run does not cover a variant run.
    planned = _consented(tmp_path, _paid(tmp_path), _labels().clip)
    monkeypatch.setattr(sys, "argv", [*sys.argv, *planned])
    assert "prompt variant" in _stopped(capsys)
    assert not provider.bodies


def test_without_a_variant_a_run_is_what_it_was(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    provider = FakeProvider()
    _cli(monkeypatch, tmp_path, "--fresh", *_outputs(tmp_path), *_paid(tmp_path), provider=provider)
    assert harness.main() == 0
    assert all(body == {**body, "reasoning_effort": "low"} for body in provider.bodies)
    prompt = CONTRACT.prompt
    assert all(body["messages"][0]["content"][0]["text"] == prompt for body in provider.bodies)
    receipt_text = (tmp_path / "run.txt").read_text(encoding="utf-8")
    assert "Contract variant" not in receipt_text
    fingerprint = harness._trigger_fingerprint()
    assert f"Trigger/input implementation fingerprint: {fingerprint}" in receipt_text
    # What read and published the replies is recorded too, never as their key.
    assert (
        "Read-and-publish implementation (receipt only, never a reply key): "
        f"{harness._read_fingerprint()}"
    ) in receipt_text
    assert f"fixtures/camera/{clip_contract.CONTRACT.name}" in receipt_text
    outcomes = json.loads((tmp_path / "run.outcomes.json").read_text(encoding="utf-8"))
    assert not {"contract_variant", "contract_variant_sha256"} & set(outcomes)
    [book] = (tmp_path / "run-replies").iterdir()
    assert set(json.loads(book.read_text(encoding="utf-8"))) == {"source_sha256", "reads"}


def test_the_split_defaults_to_dev_and_the_former_holdout_must_be_asked_for(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    held = replace(_labels(), split="holdout")
    for flags, said in [
        ([], "no clips match"),
        (["--split", "holdout"], "--allow-exposed-holdout"),
        (["--split", "all"], "regression-exposed"),
    ]:
        _cli(monkeypatch, tmp_path, *_outputs(tmp_path), *flags)
        monkeypatch.setattr(harness, "load_labels", lambda _path: [held])
        assert said in _stopped(capsys)
    _cli(monkeypatch, tmp_path, *_outputs(tmp_path), "--split", "all", "--allow-exposed-holdout")
    monkeypatch.setattr(harness, "load_labels", lambda _path: [held])
    assert harness.main() == 1  # selected, read offline, and no reply is saved
    assert "3 clips have no saved reply" in capsys.readouterr().out


# --- The counted reader (room-catalog-v2): Helpers 0.3.16+ ----------------------------

V2 = clip_contract.ROOM_CATALOG_V2
GATORADE_ROW = "11111111-1111-4111-a111-111111111111"


def _counted_catalog() -> FrozenRoomCatalog:
    fixture = json.loads(clip_contract.COUNTED_CONTRACT.read_text(encoding="utf-8"))
    return FrozenRoomCatalog.model_validate(fixture["examples"][0]["catalog"])


#: The counted fixture's rows as the gate reads them: five Gatorade bottles, each
#: counted in bottles; the Listerine row joins no canonical item.
COUNTED_FACTS = bind_gate_facts(
    _counted_catalog(),
    (
        FactRow(
            inventory_item_id=GATORADE_ROW,
            canonical_item_id=GATORADE_ROW,
            canonical_unit="bottle",
            room_unit=None,
            quantity_on_hand=5,
        ),
        FactRow(
            inventory_item_id="22222222-2222-4222-a222-222222222222",
            canonical_item_id=None,
            canonical_unit=None,
            room_unit=None,
            quantity_on_hand=3,
        ),
        FactRow(
            inventory_item_id="33333333-3333-4333-a333-333333333333",
            canonical_item_id="33333333-3333-4333-a333-333333333333",
            canonical_unit="bottle",
            room_unit=None,
            quantity_on_hand=2,
        ),
    ),
    profile="clean",
)
GATORADE: dict[str, object] = {
    "name": "Lemon Lime",
    "brand": "Gatorade",
    "variant": "",
    "size": "20 FL OZ",
    "package_type": "bottle",
    "visible_text": "GATORADE LEMON LIME 20 FL OZ",
    "identity_readable": True,
    "quantity": 1,
}


def _counted_movement(
    seconds: float, direction: str, before: int | None, *, quantity: int = 1
) -> dict[str, object]:
    after = None if before is None else before + (quantity if direction == "added" else -quantity)
    return {
        "seconds": seconds,
        "direction": direction,
        "product": {**GATORADE, "quantity": quantity},
        "selection": {"status": "matched", "inventory_item_id": GATORADE_ROW},
        "quantity_evidence": {
            "kind": "individual",
            "packages_moved": quantity,
            "units_per_package": 1,
            "label_text": "",
            "before": before,
            "after": after,
        },
    }


class CountedGemini(ScriptedGemini):
    """Answers each clip with counted movements a script places in recording time."""

    def __init__(self, script: Callable[[], list[tuple[float, str, int | None]]]) -> None:
        super().__init__(lambda _t0: [])
        self._counted = script

    def complete(self, body: dict[str, Any]) -> Reply:
        self.bodies.append(body)
        payload = self.payloads[-1]
        exit_s = (datetime.fromisoformat(payload["captured_at"]) - EPOCH).total_seconds()
        clip_t0 = exit_s - payload["reach"]["exit_s"]
        movements = [
            _counted_movement(round(t - clip_t0, 3), direction, before)
            for t, direction, before in self._counted()
            if t >= clip_t0
        ]
        return Reply(model="gemini-3.8-flash-001", text=json.dumps({"movements": movements}))


class WatchingCounted(ContractRecognizer):
    """The counted recognizer over the fixture's room, handing payloads to the script."""

    def __init__(self, gemini: ScriptedGemini | None, book: ReplyBook, clip: str = V2) -> None:
        super().__init__(
            CONTRACT,
            model=CONTRACT.model,
            book=book,
            client=gemini,  # type: ignore[arg-type]
            room_catalog=_counted_catalog(),
            clip_contract=clip,
        )
        self._gemini = gemini
        self.headers: list[str | None] = []

    def recognize(self, payload: dict[str, Any]) -> dict[str, Any]:
        if self._gemini is not None:
            self._gemini.payloads.append(payload)
        return super().recognize(payload)

    def _route(
        self, url: str, payload: dict[str, Any], headers: dict[str, str]
    ) -> tuple[int, dict[str, Any]]:
        self.headers.append(headers.get(clip_contract.CLIP_CONTRACT_HEADER))
        return super()._route(url, payload, headers)


def _counted_book(path: Path, clip: str | None = V2) -> ReplyBook:
    return ReplyBook(
        path,
        source_sha256="v",
        room_catalog_sha256=_counted_catalog().sha256,
        clip_contract=clip,
    )


def _read_counted(
    gemini: ScriptedGemini | None, book: ReplyBook, *reaches: tuple[float, float], clip: str = V2
) -> tuple[ClipReads, WatchingCounted]:
    recognizer = WatchingCounted(gemini, book, clip)
    reads = read_frames(
        _frames(14.0),
        _labels(),
        ScriptedArm(*reaches),
        ReachConfig(),
        every_s=EVERY_S,
        recognizer=recognizer,
    )
    # As _run does: the pinned read path leaves the unchecked count on the recognizer.
    return replace(reads, quantity_unchecked=recognizer.quantity_unchecked), recognizer


def _take_and_return() -> list[tuple[float, str, int | None]]:
    return [(3.8, "removed", 5), (4.9, "added", 4)]


def test_a_counted_run_reads_each_clip_in_room_catalog_v2_as_the_route_does(
    tmp_path: Path,
) -> None:
    path = tmp_path / "counted.json"
    gemini = CountedGemini(_take_and_return)
    paid, recognizer = _read_counted(gemini, _counted_book(path), (3.0, 3.4), (4.6, 5.0))
    counted = clip_contract.load_counted_contract(_counted_catalog(), baseline=CONTRACT)
    # One send per clip, under the counted header, as Helpers 0.3.16+ send it.
    assert recognizer.headers == [V2, V2]
    assert [body for body in gemini.bodies] == [
        counted.request(payload["frames"], model=CONTRACT.model) for payload in gemini.payloads
    ]
    assert [(o.kind, o.t) for o in paid.outcomes] == [("change", 3.8), ("change", 4.9)]
    take, putback = (outcome.movement for outcome in paid.outcomes)
    assert take is not None and putback is not None
    assert take.evidence is not None and (take.evidence.before, take.evidence.after) == (5, 4)
    # The database accepts the evidence the Helper published (valid_stock_quantity).
    assert take.quantity_valid is True and putback.quantity_valid is True
    assert "counted individual 1 x 1, before 5 after 4" in take.describe()
    saved = json.loads(path.read_text(encoding="utf-8"))
    assert saved["clip_contract"] == V2
    sampling = gemini.payloads[0]["sampling"]
    assert saved["reads"][0]["clip"]["policy_id"] == counted.policy_id(CONTRACT.model, sampling)
    # Rescored offline: no new request, the same publications.
    replayed, again = _read_counted(None, _counted_book(path), (3.0, 3.4), (4.6, 5.0))
    assert again.missing == 0
    assert replayed.outcomes == paid.outcomes


def test_a_legacy_run_answers_the_counted_header_as_a_route_from_before_it(
    tmp_path: Path,
) -> None:
    # A v1 run plays a route that refuses room-catalog-v2 (422 before any model work):
    # the Helper reads the clip again in v1, and the read is sent once.
    gemini = ScriptedGemini(lambda _t0: [])
    book = _counted_book(tmp_path / "legacy.json", clip=None)
    reads, recognizer = _read_counted(gemini, book, (3.0, 3.4), clip=clip_contract.ROOM_CATALOG_V1)
    assert recognizer.headers == [V2, clip_contract.ROOM_CATALOG_V1]
    assert reads.clips_read == 1 and reads.resent == 0 and len(gemini.bodies) == 1
    legacy = load_catalog_contract(_counted_catalog(), baseline=CONTRACT)
    assert gemini.bodies[0] == legacy.request(gemini.payloads[0]["frames"], model=CONTRACT.model)
    assert "clip_contract" not in json.loads((tmp_path / "legacy.json").read_text())


def test_counted_and_legacy_replies_never_open_each_other(tmp_path: Path) -> None:
    counted = tmp_path / "counted.json"
    _read_counted(CountedGemini(_take_and_return), _counted_book(counted), (3.0, 3.4))
    with pytest.raises(ValueError, match="--clip-contract room-catalog-v2"):
        _counted_book(counted, clip=None)
    legacy = tmp_path / "legacy.json"
    _read_counted(
        ScriptedGemini(lambda _t0: []),
        _counted_book(legacy, clip=None),
        (3.0, 3.4),
        clip=clip_contract.ROOM_CATALOG_V1,
    )
    with pytest.raises(ValueError, match="room-catalog-v1 replies"):
        _counted_book(legacy)
    # A recognizer never reads a book bound to the other contract.
    with pytest.raises(ValueError, match="bound"):
        WatchingCounted(
            None,
            ReplyBook(
                tmp_path / "new.json",
                source_sha256="v",
                room_catalog_sha256=_counted_catalog().sha256,
            ),
        )
    with pytest.raises(ValueError, match="product list"):
        ContractRecognizer(
            CONTRACT,
            model=CONTRACT.model,
            book=ReplyBook(tmp_path / "none.json", source_sha256="v", clip_contract=V2),
            client=None,
            clip_contract=V2,
        )


def _counted_change(
    t: float,
    direction: str,
    before: int | None,
    *,
    quantity: int = 1,
    valid: bool = True,
    item: str = GATORADE_ROW,
) -> Outcome:
    after = None if before is None else before + (quantity if direction == "added" else -quantity)
    evidence = QuantityEvidence(
        kind="individual",
        packages_moved=quantity,
        units_per_package=1,
        label_text="",
        before=before,
        after=after,
    )
    movement = Movement(
        t,
        direction,
        quantity,
        "Lemon Lime",
        "Gatorade",
        unit="bottle",
        catalog_status="matched",
        inventory_item_id=item,
        catalog_snapshot_id=_counted_catalog().snapshot_id,
        evidence=evidence,
        quantity_valid=valid,
    )
    return Outcome((t - 0.3, t), "change", movement)


def _counted_reads(*outcomes: Outcome) -> ClipReads:
    return ClipReads(tuple(outcomes), len(outcomes), 2 * len(outcomes), (0.25,), 0, 0, ())


def _counted_run(*returned: Outcome) -> Run:
    """Two recordings of one shelf: a take, then in the next recording what ``returned``
    says. Listed out of order: a run's clips are scored in the order of their names."""
    first = replace(_labels(TAKE), clip="2026-10-01.10-00-00")
    second = replace(_labels(PUTBACK), clip="2026-10-01.10-05-00")
    return Run(
        EVERY_S,
        (
            (second, "hands", _counted_reads(*returned)),
            (first, "hands", _counted_reads(_counted_change(3.2, "removed", 5))),
        ),
    )


def _counted_actions(run: Run) -> dict[str, dict[str, Any]]:
    document = harness.reviewer_outcomes(
        [run],
        {},
        _counted_catalog(),
        provenance={"labels_sha256": "1" * 64, "exact_truth_sha256": None},
        gate_facts=COUNTED_FACTS,
    )
    return {action["clip"]: action for action in document["runs"][0]["actions"]}


def test_the_record_follows_each_confirmed_one_tap_across_the_runs_clips() -> None:
    actions = _counted_actions(_counted_run(_counted_change(4.8, "added", 4)))
    take, putback = actions["2026-10-01.10-00-00"], actions["2026-10-01.10-05-00"]
    assert (take["bucket"], take["quantity"], take["before"]) == (
        "one_tap_unverified",
        "quantity_correct",
        "before_agrees",
    )
    # The return was counted from four, which the record holds after the earlier
    # recording's take: it agrees, though the gate facts' own count is five.
    assert (putback["bucket"], putback["quantity"], putback["before"]) == (
        "one_tap_unverified",
        "quantity_correct",
        "before_agrees",
    )
    # A different shelf count is diagnostic; a person can confirm it.
    differing = _counted_actions(_counted_run(_counted_change(4.8, "added", 5)))
    assert differing["2026-10-01.10-05-00"]["before"] == "before_differs"
    repeated = _counted_actions(
        _counted_run(_counted_change(4.8, "added", 4), _counted_change(5.0, "added", 4))
    )["2026-10-01.10-05-00"]
    assert (repeated["bucket"], repeated["quantity"], repeated["before"]) == (
        "duplicate",
        "quantity_repeated",
        None,
    )


def test_a_counted_receipt_counts_quantities_and_starting_counts() -> None:
    labels = _labels(TAKE, PUTBACK, _event("take", 8.0, 8.2, 8.5, "Gatorade"))
    reads = _counted_reads(
        _counted_change(3.2, "removed", 5),
        _counted_change(4.8, "added", 5),
        _counted_change(8.2, "removed", None, quantity=2),
    )
    text = receipt(
        CONTRACT,
        CONTRACT.model,
        [Run(EVERY_S, ((labels, "hands", reads),))],
        header=["Labels: synthetic"],
        room_catalog=_counted_catalog(),
        gate_facts=COUNTED_FACTS,
        clip_contract=V2,
    )
    counted = clip_contract.load_counted_contract(_counted_catalog(), baseline=CONTRACT)
    assert "Contract sent: room-catalog-v2 (counted), as Helpers 0.3.16+ send it" in text
    assert f"counted prompt suffix sha256: {counted.prompt_suffix_sha256}" in text
    policy = counted.policy_id(CONTRACT.model, _sampling())
    assert f"Counted policy for {CONTRACT.model}: {policy}" in text
    assert "Python replica of migration 20261024062000 (counted branch" in text
    assert "check of the evidence, migration 20261013033052" in text
    assert "20261024010000:882-900" in text
    assert _row(text, "quantity correct")[0] == "2/3"
    assert _row(text, "quantity OFF")[0] == "1/3"
    assert _row(text, "counted cards on takes and put-backs") == ["3"]
    assert _row(text, "before count not read: the trigger checks nothing")[0] == "1/3"
    assert _row(text, "before count agrees with the record")[0] == "1/3"
    # The return was counted from five: after the take the record holds four.
    assert (
        _row(
            text,
            "before count DIFFERS from the record: automatic apply would wait; "
            "a person can confirm if the other approval guards pass",
        )[0]
        == "1/3"
    )
    assert "    count: quantity_off; before: before_unobserved" in text
    legacy = receipt(
        CONTRACT,
        CONTRACT.model,
        [Run(EVERY_S, ((labels, "hands", reads),))],
        header=[],
        room_catalog=_counted_catalog(),
        gate_facts=COUNTED_FACTS,
    )
    assert "counted cards on takes and put-backs" not in legacy
    assert _row(legacy, "quantity correct")[0] == "2/3"


def test_a_counted_individual_reading_suggests_any_package_on_an_each_row() -> None:
    facts = bind_gate_facts(
        _counted_catalog(),
        tuple(
            row.model_copy(update={"room_unit": "each"})
            if row.inventory_item_id == GATORADE_ROW
            else row
            for row in COUNTED_FACTS.rows
        ),
        profile="clean",
    )
    labels = _labels(TAKE)
    gate = gate_state(_counted_catalog(), facts)
    valid = score_reads(labels, _counted_reads(_counted_change(3.2, "removed", 5)), gate=gate)
    refused = score_reads(
        labels, _counted_reads(_counted_change(3.2, "removed", 5, valid=False)), gate=gate
    )
    [one] = [action.reviewer for action in valid.actions]
    [pick] = [action.reviewer for action in refused.actions]
    assert one is not None and (one.bucket, one.gate) == ("one_tap_unverified", "G1")
    assert pick is not None and (pick.bucket, pick.gate) == ("needs_a_pick", "G2")


def test_the_counted_contract_reads_with_a_room_catalog_and_a_plan_naming_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _cli(monkeypatch, tmp_path, *_outputs(tmp_path), "--clip-contract", V2)
    assert "--clip-contract room-catalog-v2 reads with the room's product list" in (
        _stopped(capsys)
    )
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    catalog = tmp_path / "room.json"
    catalog.write_text(json.dumps(_counted_catalog().wire()), encoding="utf-8")
    facts = tmp_path / "room.gate.json"
    facts.write_text(json.dumps(COUNTED_FACTS.wire()), encoding="utf-8")
    flags = [
        "--fresh",
        "--room-catalog",
        str(catalog),
        "--gate-facts",
        str(facts),
        "--clips",
        _labels().clip,
        *_outputs(tmp_path),
        *_paid(tmp_path),
    ]
    provider = FakeProvider()
    # A plan written for room-catalog-v1 never buys a counted run.
    _cli(
        monkeypatch,
        tmp_path,
        *flags,
        "--clip-contract",
        clip_contract.ROOM_CATALOG_V1,
        provider=provider,
        consented=False,
    )
    granted = _consented(
        tmp_path, [*flags, "--clip-contract", clip_contract.ROOM_CATALOG_V1], _labels().clip
    )
    monkeypatch.setattr(sys, "argv", [*sys.argv, "--clip-contract", V2, *granted])
    assert "the plan reads room-catalog-v1, not --clip-contract room-catalog-v2" in (
        _stopped(capsys)
    )
    assert not provider.bodies
    # Its own plan does.
    _cli(monkeypatch, tmp_path, *flags, "--clip-contract", V2, provider=provider)
    assert harness.main() == 0
    assert provider.bodies and all(
        clip_contract.load_counted_contract(_counted_catalog()).quantity_prompt
        in body["messages"][0]["content"][0]["text"]
        for body in provider.bodies
    )
    text = (tmp_path / "run.txt").read_text(encoding="utf-8")
    assert "Contract sent: room-catalog-v2 (counted)" in text
    counted_sha = hashlib.sha256(clip_contract.COUNTED_CONTRACT.read_bytes()).hexdigest()
    assert f"Counted extension contract: sha256 {counted_sha}" in text
    saved = json.loads((tmp_path / "run.outcomes.json").read_text(encoding="utf-8"))
    assert saved["clip_contract"] == V2


def test_a_counted_preflight_counts_requests_and_estimates_from_a_reference_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    catalog = tmp_path / "room.json"
    catalog.write_text(json.dumps(_counted_catalog().wire()), encoding="utf-8")
    # A reference run in v1 over the same room: two reads, $0.02 each, one movement each.
    prices = TokenPrices(Decimal("0.75"), Decimal("3.75"), "test rates")
    reference = tmp_path / "reference"
    reference.mkdir()
    attempt = ProviderAttempt("gemini-3.8-flash", 200, 1.0, 20_000, 1333, "success")
    measured = ReadMeasurement("gemini-3.8-flash", 1.0, (attempt,), prices).to_dict()
    one = json.dumps({"movements": [_counted_movement(1.0, "removed", None)]})
    (reference / "a.every-0.2s.json").write_text(
        json.dumps(
            {
                "source_sha256": "v",
                "room_catalog_sha256": _counted_catalog().sha256,
                "reads": [
                    {"clip": {}, "reply": {"model": "m", "text": one}, "measurement": measured}
                ]
                * 2,
            }
        ),
        encoding="utf-8",
    )
    flags = ["--room-catalog", str(catalog), "--clips", _labels().clip, "--preflight"]
    _cli(monkeypatch, tmp_path, *flags, "--clip-contract", V2, "--estimate-from", str(reference))
    assert harness.main() == 0
    out = capsys.readouterr().out
    assert "3 reads (clips with no saved reply in an empty folder)" in out
    assert "requests: 3 in room-catalog-v2" in out
    counted = clip_contract.load_counted_contract(_counted_catalog(), baseline=CONTRACT)
    legacy = load_catalog_contract(_counted_catalog(), baseline=CONTRACT)
    extra = harness.request_characters(counted) - harness.request_characters(legacy)
    assert extra > len(counted.quantity_prompt) - 200
    assert f"carry {extra} characters more each" in out
    per_read = Decimal(20_000 * 0.75 + 1333 * 3.75) / 1_000_000
    assert f"2 reads in room-catalog-v1 cost ${2 * per_read:.6f} (${per_read:.6f} per read)" in out
    estimated = estimated_usd_per_read(
        per_read, extra, Decimal(len(harness.COUNTED_REPLY_FIELD)), prices
    )
    assert f"estimated ${estimated:.6f} per read; planned: 3 reads x" in out
    assert estimated > per_read
    # Without a reference, the planning rate as before.
    _cli(monkeypatch, tmp_path, *flags, "--clip-contract", V2)
    assert harness.main() == 0
    assert "planned at $0.04 per read: $0.120000" in capsys.readouterr().out


@pytest.mark.parametrize("mode", ["--fresh", "--preflight", "--offline"])
@pytest.mark.parametrize("selected", [False, True], ids=["no-clips", "selected-clips"])
def test_catalog_cli_requires_a_named_contract_before_reading_inputs(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    mode: str,
    selected: bool,
) -> None:
    monkeypatch.setattr(harness, "http_post", _no_provider)
    monkeypatch.setattr(
        harness, "load_room_catalog", lambda _path: pytest.fail("catalog was read too early")
    )
    argv = [
        "evaluation",
        "--footage",
        str(tmp_path / "footage"),
        *_outputs(tmp_path),
        "--room-catalog",
        str(tmp_path / "room.json"),
        mode,
        *(["--clips", "synthetic"] if selected else []),
    ]
    monkeypatch.setattr(sys, "argv", argv)
    with pytest.raises(SystemExit) as stopped:
        harness.main()
    assert stopped.value.code == 2
    assert "--clip-contract is required with --room-catalog" in capsys.readouterr().err


def test_explicit_counted_contract_passes_argument_checks(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    class ReachedCatalog(Exception):
        pass

    def catalog(_path: Path) -> FrozenRoomCatalog:
        raise ReachedCatalog

    monkeypatch.setattr(harness, "load_room_catalog", catalog)
    monkeypatch.setattr(harness, "http_post", _no_provider)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "evaluation",
            "--footage",
            str(tmp_path / "footage"),
            *_outputs(tmp_path),
            "--room-catalog",
            str(tmp_path / "room.json"),
            "--clip-contract",
            V2,
            "--clips",
            "synthetic",
            "--offline",
        ],
    )
    with pytest.raises(ReachedCatalog):
        harness.main()


def test_baseline_preflight_has_no_required_contract_and_keeps_its_receipt(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    assert harness._arguments().parse_args(["--baseline-prompt"]).clip_contract is None
    _cli(monkeypatch, tmp_path, "--preflight")
    assert harness.main() == 0
    original = capsys.readouterr().out
    _cli(monkeypatch, tmp_path, "--preflight", "--clip-contract", clip_contract.ROOM_CATALOG_V1)
    assert harness.main() == 0
    assert capsys.readouterr().out == original


@pytest.mark.parametrize(
    ("message", "code"),
    [
        ("gemini stopped early (length)", "reading_unusable"),
        ("gemini answered with no single choice", "reading_unusable"),
        ("gemini reply carried no text content", "reading_unusable"),
        ("gemini response exceeded its limit", "reading_unusable"),
        ("gemini answered with an unreadable body", "reading_unusable"),
        ("gemini reply arrived after the deadline", "reading_unusable"),
        ("gemini reply was cut off before it was read", "reading_unusable"),
        ("gemini request did not complete", "recognizer_unavailable"),
        *[
            (f"gemini refused the request ({status})", "recognizer_refused")
            for status in range(400, 405)
        ],
        ("gemini refused the request (405)", "recognizer_unavailable"),
        ("gemini refused the request (403) extra", "recognizer_unavailable"),
        ("gemini request timed out", "recognizer_unavailable"),
        ("gemini answered 503", "recognizer_unavailable"),
        ("another failure", "recognizer_unavailable"),
    ],
)
def test_saved_failure_message_classification(message: str, code: str) -> None:
    assert harness.failure_code(message) == code


@pytest.mark.parametrize(
    "prefix",
    [
        "gemini stopped early",
        "gemini answered with no single choice",
        "gemini reply carried no text content",
        "gemini response exceeded its limit",
        "gemini answered with an unreadable body",
        "gemini reply arrived after the deadline",
        "gemini reply was cut off before it was read",
    ],
)
def test_saved_unusable_failure_prefixes_keep_their_category(prefix: str) -> None:
    assert harness.failure_code(prefix + " (synthetic detail)") == "reading_unusable"


@pytest.mark.parametrize("legacy_book", [False, True], ids=["typed-book", "old-book"])
def test_a_200_cut_off_mid_body_is_one_question_never_sent_again_and_replays(
    tmp_path: Path, legacy_book: bool
) -> None:
    sends: list[bytes] = []

    def cut_off(_url: str, _headers: dict[str, str], body: bytes, _timeout_s: float) -> Any:
        sends.append(body)
        raise clip_contract.ReplyCutOff(200, timed_out=False)

    path = tmp_path / "cut.json"
    client = GeminiClient(CONTRACT, api_key="test-key", post=cut_off, sleep=lambda _s: None)
    reader = ContractRecognizer(
        CONTRACT, model=CONTRACT.model, book=ReplyBook(path, source_sha256="v"), client=client
    )
    paid = read_frames(
        _frames(14.0),
        _labels(),
        ScriptedArm((3.0, 3.4)),
        ReachConfig(),
        every_s=EVERY_S,
        recognizer=reader,
    )
    # As production since #976: Google answered and billed it, so it is not bought again.
    assert len(sends) == 1
    message = "gemini reply was cut off before it was read"
    assert [(outcome.kind, outcome.note) for outcome in paid.outcomes] == [("read failed", message)]
    assert (paid.resent, paid.unusable_reads, paid.refused_reads) == (0, 1, 0)
    assert reader.read is not None and reader.read.failure_code == "reading_unusable"
    [attempt] = client.attempts
    assert (attempt.status, attempt.input_tokens, attempt.output_tokens) == (200, None, None)
    saved = json.loads(path.read_text(encoding="utf-8"))
    assert [(entry["failure"], entry["failure_code"]) for entry in saved["reads"]] == [
        (message, "reading_unusable")
    ]
    if legacy_book:
        del saved["reads"][0]["failure_code"]
        path.write_text(json.dumps(saved), encoding="utf-8")
    key = {
        field: value
        for field, value in saved["reads"][0]["clip"].items()
        if field != harness.FRAMES_SHA256
    }
    taken = ReplyBook(path, source_sha256="v").take(key)
    assert taken is not None
    failure, _ = taken
    assert isinstance(failure, clip_contract.GeminiUnusableReplyError)
    assert failure.reason == "body_cut_off"
    replayed, _ = _read(ScriptedArm((3.0, 3.4)), None, ReplyBook(path, source_sha256="v"))
    _assert_replayed(paid, replayed)
    assert _row(_run(replayed), "read unusable, not sent again (422)") == ["1"]
    assert _row(_run(replayed), "sent again after a failed read") == ["0"]


def test_another_status_cut_off_mid_body_is_still_sent_again(tmp_path: Path) -> None:
    sends: list[bytes] = []

    def cut_then_answer(
        _url: str, _headers: dict[str, str], body: bytes, _timeout_s: float
    ) -> tuple[int, bytes]:
        sends.append(body)
        if len(sends) == 1:
            raise clip_contract.ReplyCutOff(503, timed_out=False)
        return 200, _provider_reply()

    client = GeminiClient(CONTRACT, api_key="test-key", post=cut_then_answer, sleep=lambda _s: None)
    reader = ContractRecognizer(
        CONTRACT,
        model=CONTRACT.model,
        book=ReplyBook(tmp_path / "retried.json", source_sha256="v"),
        client=client,
    )
    reads = read_frames(
        _frames(14.0),
        _labels(),
        ScriptedArm((3.0, 3.4)),
        ReachConfig(),
        every_s=EVERY_S,
        recognizer=reader,
    )
    # The client's own retry within one read, as client.ts retries a network failure.
    assert len(sends) == 2
    assert (reads.resent, reads.unusable_reads) == (0, 0)
    assert [attempt.status for attempt in client.attempts] == [503, 200]


@pytest.mark.parametrize("kind", ["unusable", "refused"])
@pytest.mark.parametrize("legacy_book", [False, True], ids=["typed-book", "old-book"])
def test_nonretryable_reads_keep_one_question_and_provider_usage_on_replay(
    tmp_path: Path, kind: str, legacy_book: bool
) -> None:
    unusable = kind == "unusable"
    error = (
        clip_contract.GeminiUnusableReplyError("gemini stopped early (length)", "stopped_early")
        if unusable
        else clip_contract.GeminiRefusedError(403)
    )

    class FailingGemini(ScriptedGemini):
        def complete(self, body: dict[str, Any]) -> Reply:
            self.bodies.append(body)
            self.attempts.append(
                ProviderAttempt(
                    model="synthetic-provider",
                    status=200 if unusable else 403,
                    elapsed_s=0.25,
                    input_tokens=1200,
                    output_tokens=40,
                    total_tokens=1280,
                    reasoning_tokens=40,
                    outcome="invalid_response" if unusable else "http_error",
                )
            )
            raise error

    provider = FailingGemini(_one_take)
    path = tmp_path / "failed.json"
    reader = Watching(provider, ReplyBook(path, source_sha256="v"))
    reader._monotonic = lambda: 0.25 * len(provider.bodies)
    paid = read_frames(
        _frames(14.0),
        _labels(),
        ScriptedArm((3.0, 3.4)),
        ReachConfig(),
        every_s=EVERY_S,
        recognizer=reader,
    )
    assert len(provider.bodies) == 1
    assert [(outcome.kind, outcome.note) for outcome in paid.outcomes] == [
        ("read failed", str(error))
    ]
    assert paid.resent == 0
    assert (paid.unusable_reads, paid.refused_reads) == ((1, 0) if unusable else (0, 1))
    assert reader.read is not None and reader.read.sent == 1
    code = "reading_unusable" if unusable else "recognizer_refused"
    assert reader.read.failure_code == code
    measured = paid.provider_reads[0].measurement
    assert measured is not None and measured.attempts == tuple(provider.attempts)
    assert measured.attempts[0].total_tokens == 1280
    assert measured.attempts[0].reasoning_tokens == 40
    saved = json.loads(path.read_text(encoding="utf-8"))
    assert len(saved["reads"]) == 1 and saved["reads"][0]["failure_code"] == code
    if legacy_book:
        del saved["reads"][0]["failure_code"]
        path.write_text(json.dumps(saved), encoding="utf-8")
    replayed, replay = _read(ScriptedArm((3.0, 3.4)), None, ReplyBook(path, source_sha256="v"))
    _assert_replayed(paid, replayed)
    assert replay.read is not None and replay.read.sent == 1
    assert _row(_run(replayed), "read unusable, not sent again (422)") == [str(int(unusable))]
    assert _row(_run(replayed), "refused by the provider, not sent again (424)") == [
        str(int(not unusable))
    ]
    assert _row(_run(replayed), "sent again after a failed read") == ["0"]


@pytest.mark.parametrize("failures", [1, 3], ids=["recovers", "exhausts-three-sends"])
def test_retryable_reads_do_not_inflate_terminal_failure_counters(
    tmp_path: Path, failures: int
) -> None:
    provider = ScriptedGemini(_one_take, fail_first=failures)
    reads, reader = _read(
        ScriptedArm((3.0, 3.4)), provider, ReplyBook(tmp_path / "retry.json", source_sha256="v")
    )
    assert len(provider.bodies) == min(failures + 1, 3)
    assert reads.resent == min(failures, 2)
    assert (reads.unusable_reads, reads.refused_reads) == (0, 0)
    assert reader.read is not None
    assert reader.read.failure_code == ("" if failures == 1 else "recognizer_unavailable")
    text = _run(reads)
    assert "read unusable, not sent again (422)" not in text
    assert "refused by the provider, not sent again (424)" not in text


def test_saved_failure_code_takes_precedence_over_legacy_message(tmp_path: Path) -> None:
    path = tmp_path / "typed.json"
    book = ReplyBook(path, source_sha256="v")
    measurement = ReadMeasurement(CONTRACT.model, 0.5, (), None)
    book.add({}, GeminiError("gemini stopped early (length)"), measurement)
    saved = json.loads(path.read_text(encoding="utf-8"))
    saved["reads"][0]["failure_code"] = "recognizer_unavailable"
    path.write_text(json.dumps(saved), encoding="utf-8")
    taken = ReplyBook(path, source_sha256="v").take({})
    assert taken is not None
    failure, replayed_measurement = taken
    assert type(failure) is GeminiError
    assert replayed_measurement == measurement


@pytest.mark.parametrize(
    "message", ["gemini stopped early (length)", "gemini refused the request (403)"]
)
def test_new_generic_failures_keep_the_live_route_category_on_replay(
    tmp_path: Path, message: str
) -> None:
    path = tmp_path / "generic.json"
    measurement = ReadMeasurement(CONTRACT.model, 0.5, (), None)
    ReplyBook(path, source_sha256="v").add({}, GeminiError(message), measurement)
    saved = json.loads(path.read_text(encoding="utf-8"))
    assert saved["reads"][0]["failure_code"] == "recognizer_unavailable"
    taken = ReplyBook(path, source_sha256="v").take({})
    assert taken is not None
    failure, replayed_measurement = taken
    assert type(failure) is GeminiError and str(failure) == message
    assert replayed_measurement == measurement


UNCHECKED_ROW = (
    "movements read with an unchecked count (the card asks how many; "
    "an uncertain direction is asked without its product)"
)
ASKED_MATCH_ROW = (
    "cards that ask the count whose model number matched truth (the reviewer never sees it)"
)


def _counted_receipt(runs: list[Run], contract: str = V2) -> str:
    return receipt(
        CONTRACT,
        CONTRACT.model,
        runs,
        header=["Labels: synthetic"],
        room_catalog=_counted_catalog(),
        gate_facts=COUNTED_FACTS,
        clip_contract=contract,
    )


@pytest.mark.parametrize("rejected", [False, True], ids=["no-evidence", "rejected-evidence"])
def test_a_counted_read_with_an_unchecked_count_keeps_its_name_and_asks_the_count(
    tmp_path: Path, rejected: bool
) -> None:
    # keeps-identity-v2 (WS4-T2): a count the route cannot check costs the movement its
    # evidence, never its product; the card names it and asks how many (WS4-T3).
    class UncheckedGemini(CountedGemini):
        def complete(self, body: dict[str, Any]) -> Reply:
            reply = super().complete(body)
            decoded = json.loads(reply.text)
            for movement in decoded["movements"]:
                if rejected:
                    movement["quantity_evidence"]["after"] = 5
                else:
                    movement["quantity_evidence"] = None
            return replace(reply, text=json.dumps(decoded))

    path = tmp_path / "unchecked.json"
    provider = UncheckedGemini(lambda: [(3.3, "removed", 5)])
    reads, _ = _read_counted(provider, _counted_book(path), (3.0, 3.4))
    assert len(provider.bodies) == 1
    assert (reads.quantity_unchecked, reads.movements_read) == (1, 1)
    # WS13-T3's dropped-name fields stay empty: no name is dropped any more.
    assert (reads.dropped_name_times, reads.dropped_no_evidence) == ((), 0)
    [change] = [outcome for outcome in reads.outcomes if outcome.kind == "change"]
    assert change.movement is not None
    assert (change.movement.name, change.movement.evidence) == ("Lemon Lime", None)
    assert change.movement.inventory_item_id == GATORADE_ROW
    labels = _labels(_event("take", 3.0, 3.3, 4.2, "synthetic product"))
    run = Run(EVERY_S, ((labels, "hands", reads),))
    text = _counted_receipt([run])
    assert _row(text, UNCHECKED_ROW) == ["1", "of", "1", "movements", "read"]
    score = score_reads(
        labels, reads, gate=gate_state(_counted_catalog(), COUNTED_FACTS), counted=True
    )
    assert score.actions[0].reviewer is not None
    assert score.actions[0].reviewer.bucket == "count_asked_unverified"
    assert score.actions[0].quantity == "quantity_asked"
    # Rescored offline from the saved reply, exactly the same.
    replayed, _ = _read_counted(None, _counted_book(path), (3.0, 3.4))
    _assert_replayed(reads, replayed)
    # A v1 receipt has no counted rows.
    assert UNCHECKED_ROW not in _counted_receipt([run], clip_contract.ROOM_CATALOG_V1)


def test_a_counted_card_the_database_refuses_is_blocked_in_the_receipt() -> None:
    labels = replace(_labels(TAKE), setup="close_shelf")
    reads = _counted_reads(_counted_change(3.2, "removed", 5, valid=False))
    score = score_reads(
        labels, reads, gate=gate_state(_counted_catalog(), COUNTED_FACTS), counted=True
    )
    [action] = score.actions
    assert action.reviewer is not None and action.reviewer.bucket == "evidence_refused"
    assert action.quantity == "quantity_refused"
    text = _counted_receipt([Run(EVERY_S, ((labels, "hands", reads),))])
    refused = "evidence refused: the database rejects the count, so the card cannot be approved"
    assert _row(text, refused)[0] == "1/1"
    assert _row(text, "one tap, correct")[0] == "0/1"
    assert _row(text, "quantity refused (the database rejects the count evidence)")[0] == "1/1"


def test_the_unchecked_count_stays_with_its_recording_placement_and_cadence() -> None:
    event = _event("putback", 3.0, 3.2, 3.5, "synthetic product")
    close = replace(_labels(event), setup="close_shelf", clip="close-one")
    other = replace(close, clip="close-two")
    far = replace(close, setup="far_shelf", clip="far-one")
    empty = ClipReads((), 0, 0, (), 0, 0, ())
    unchecked = replace(empty, quantity_unchecked=1, movements_read=2)
    first = Run(
        EVERY_S, ((close, "hands", unchecked), (other, "hands", empty), (far, "hands", empty))
    )
    second = Run(1.0, ((close, "hands", empty), (other, "hands", empty), (far, "hands", empty)))
    text = _counted_receipt([first, second])
    assert _row(text, UNCHECKED_ROW) == [
        *("1", "of", "2", "movements", "read"),
        *("0", "of", "0", "movements", "read"),
        *("0", "of", "0", "movements", "read"),
        *("0", "of", "0", "movements", "read"),
    ]


def test_cards_that_ask_the_count_report_whether_the_model_number_matched() -> None:
    labels = _labels(_event("take", 1, 1.2, 1.5, "syrup"), _event("putback", 3, 3.2, 3.5, "syrup"))
    reads = ClipReads(
        (
            _catalog_change(1.3, "matched", SYRUP),
            _catalog_change(3.3, "matched", SYRUP, direction="added", quantity=2),
        ),
        1,
        2,
        (0.25,),
        0,
        0,
        (),
    )
    text = receipt(
        CONTRACT,
        CONTRACT.model,
        [Run(EVERY_S, ((labels, "hands", reads),))],
        header=[],
        exact_truth={labels.clip: _syrup_truth(labels, 1, 1)},
        room_catalog=_room_catalog(),
        gate_facts=GATE_FACTS,
    )
    # Both v1 cards ask the count; one carried the right number, the other did not.
    assert _row(text, "count asked: row preselected, the person types how many")[0] == "2/2"
    assert _row(text, "one tap, correct")[0] == "0/2"
    assert _row(text, ASKED_MATCH_ROW)[0] == "1/2"
    assert _row(text, "quantity asked (no count evidence: the person types it)")[0] == "2/2"


def test_receipt_prints_all_six_bars_and_separates_mirrors() -> None:
    labels = replace(
        _labels(_event("touch_no_change", 2, 3, 4, "private product")), setup="close_shelf"
    )
    reads = _counted_reads(Outcome((2, 3), "label unreadable"))
    raw = {
        "clip": labels.clip,
        "session": "s",
        "duration_s": 14,
        "events": [{"kind": "touch_no_change", "code": "N6", "trial": 1, "start_s": 2, "end_s": 4}],
    }
    text = receipt(
        CONTRACT,
        CONTRACT.model,
        [Run(EVERY_S, ((labels, "hands", reads),))],
        header=[],
        raw_labels=[raw],
    )
    for measure in (
        "silent_miss",
        "one_tap_wrong",
        "duplicate",
        "no_change_false_card",
        "idle",
        "two_package",
    ):
        assert measure in text
    assert "no_change_false_card: inconclusive: 1/1" in text
    assert "mirror reflections (N4): 0 of 0" in text
    assert "Q5 mirror two-package: 0/0" in text
    assert "no new single-package error" in text
    historical = receipt(
        CONTRACT, CONTRACT.model, [Run(EVERY_S, ((labels, "hands", reads),))], header=[]
    )
    for why in (
        "no scripted no-change trials",
        "no idle time",
        "no adjudicated two-package controls",
    ):
        assert "inconclusive: " + why in historical


def test_counted_truth_converts_a_drink_pack_but_legacy_truth_keeps_packages() -> None:
    labels = _labels(TAKE)
    reviewed = _syrup_truth(labels, 1)
    action = reviewed.actions[0]
    identity = action.identities[0].model_copy(update={"size": "12 pack 16.9 fl oz"})
    reviewed = reviewed.model_copy(
        update={"actions": [action.model_copy(update={"unit": "carton", "identities": [identity]})]}
    )
    reads = _counted_reads(_counted_change(3.2, "removed", None, quantity=12))
    assert (
        score_reads(labels, reads, truth=reviewed, counted=True).actions[0].quantity
        == "quantity_correct"
    )
    assert score_reads(labels, reads, truth=reviewed).actions[0].quantity == "quantity_off"


def _public_place(tmp_path: Path) -> Path:
    checkout = tmp_path / "checkout"
    (checkout / ".git").mkdir(parents=True)
    folder = checkout / "fixtures" / "camera" / "receipts"
    folder.mkdir(parents=True)
    return folder / "synthetic.json"


@pytest.mark.parametrize("variant", [None, "reasoning-effort-medium"])
def test_reader_public_receipt_is_aggregate_only_and_names_actual_generation(
    variant: str | None,
) -> None:
    from scripts.reader_receipt import COLUMN_KEYS, PUBLIC_KEYS

    labels, reads = _five_actions()
    runs = [Run(EVERY_S, ((labels, "hands", reads),))]
    contract = CONTRACT if variant is None else load_variant(variant)
    public = harness.reader_public_receipt(
        contract,
        contract.model,
        runs,
        provenance={"commit": "a" * 40, "private_path": "SECRET"},
        room_catalog=_room_catalog(),
        gate_facts=GATE_FACTS,
    )
    assert set(public) <= PUBLIC_KEYS
    assert set(public["columns"][0]) <= COLUMN_KEYS
    # The medium arm reads with the effort arms' 32768 ceiling (WS4-T7).
    assert public["generation"] == {
        "max_tokens": 8192 if variant is None else 32768,
        "reasoning_effort": "low" if variant is None else "medium",
    }
    assert public["columns"][0]["n_actions"] == 4
    assert sum(public["columns"][0]["reviewer"].values()) == 4
    assert public["provider"]["thinking_tokens_observed"] == "unknown"
    assert "total - input" in public["cost_basis"]
    assert public["inventory_writes"] == 0
    encoded = json.dumps(public, sort_keys=True)
    for private in (labels.clip, "Cough Syrup", "SECRET", SYRUP, _room_catalog().room_id):
        assert private not in encoded
    assert public == harness.reader_public_receipt(
        contract,
        contract.model,
        runs,
        provenance={"commit": "a" * 40, "private_path": "SECRET"},
        room_catalog=_room_catalog(),
        gate_facts=GATE_FACTS,
    )


def test_public_counted_receipt_carries_the_unchecked_count_and_all_bars() -> None:
    labels = replace(_labels(TAKE), setup="close_shelf")
    reads = replace(_counted_reads(), movements_read=2, quantity_unchecked=1)
    public = harness.reader_public_receipt(
        CONTRACT,
        CONTRACT.model,
        [Run(EVERY_S, ((labels, "hands", reads),))],
        provenance={},
        room_catalog=_counted_catalog(),
        clip_contract=V2,
    )
    column = public["columns"][0]
    assert column["quantity_unchecked"] == {"movements": 1, "of_movements": 2}
    assert column["count_asked_model_count"] == {"matched": 0, "of": 0}
    assert "quantity_dropped" not in column
    for measure in (
        "silent_miss",
        "one_tap_wrong",
        "duplicate",
        "no_change_false_card",
        "idle",
        "two_package",
    ):
        assert any(measure in bar for bar in public["bars"])


def test_public_receipt_keeps_acceptance_qualifiers_and_names_the_production_billing_basis() -> (
    None
):
    labels = replace(_labels(TAKE), setup="close_shelf")
    runs = [Run(EVERY_S, ((labels, "hands", _counted_reads()),))]
    public = harness.reader_public_receipt(CONTRACT, CONTRACT.model, runs, provenance={})
    qualifiers = " ".join(public["bar_qualifiers"])
    for qualifier in (
        "proposed, D14",
        "minimum n",
        "sealed close-shelf holdout decides",
        "no new single-package error",
        "compare against the paired run",
    ):
        assert qualifier in qualifiers
    private = receipt(CONTRACT, CONTRACT.model, runs, header=[])
    assert all(qualifier in private for qualifier in public["bar_qualifiers"])
    assert "evaluation estimate" in public["cost_basis"]
    assert (
        "X-5 is decided: bill evidenced thinking prospectively, with no rebilling"
        in public["cost_basis"]
    )
    assert (
        "production meters output the same way for reads after WS9-T4's deploy"
        in public["cost_basis"]
    )
    assert "not implemented" not in public["cost_basis"]


@pytest.mark.parametrize("mode", ["--preflight", "--accounting-probe"])
def test_public_receipt_rejects_non_evaluation_modes_before_work(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], mode: str
) -> None:
    public = _public_place(tmp_path)
    monkeypatch.setattr(sys, "argv", ["evaluation", "--public-receipt", str(public), mode])
    with pytest.raises(SystemExit):
        harness.main()
    assert "public receipt requires a completed footage evaluation" in capsys.readouterr().err
    assert not public.exists()


def test_offline_cli_writes_a_new_public_receipt_after_private_outputs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    _cli(
        monkeypatch,
        tmp_path,
        "--fresh",
        *_outputs(tmp_path),
        *_paid(tmp_path),
        provider=FakeProvider(),
    )
    assert harness.main() == 0
    public = _public_place(tmp_path)
    _cli(
        monkeypatch,
        tmp_path,
        "--offline",
        "--replies",
        str(tmp_path / "run-replies"),
        "--output",
        str(tmp_path / "replay.txt"),
        "--public-receipt",
        str(public),
    )
    assert harness.main() == 0
    parsed = json.loads(public.read_text())
    assert parsed["format"] == "cv-reader-public-receipt-v1"
    assert parsed["provider"]["fresh_reads"] == 0
    assert parsed["provider"]["replayed_reads"] > 0
    assert parsed["images_uploaded"] == 0
    assert "2026-10-01.10-00-00" not in public.read_text()
    assert public.read_text() == json.dumps(parsed, indent=2, sort_keys=True) + "\n"


def test_public_receipt_rejects_private_or_existing_paths_before_work(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    public = _public_place(tmp_path)
    for path in (tmp_path / "outside.json", public):
        if path == public:
            path.write_text("preserve")
        monkeypatch.setattr(sys, "argv", ["evaluation", "--public-receipt", str(path)])
        with pytest.raises(SystemExit):
            harness.main()
        assert "public receipt" in capsys.readouterr().err
    assert public.read_text() == "preserve"


def test_missing_replies_never_write_a_public_receipt(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    public = _public_place(tmp_path)
    (tmp_path / "run-replies").mkdir()
    _cli(monkeypatch, tmp_path, "--offline", *_outputs(tmp_path), "--public-receipt", str(public))
    assert harness.main() == 1
    assert not public.exists()
    assert not (tmp_path / "run.txt").exists()


def test_public_receipt_preserves_unknown_measurements_and_explicit_calibration() -> None:
    labels = _labels()
    reads = replace(_counted_reads(), fresh_reads=1, saved_reads=1)
    public = harness.reader_public_receipt(
        CONTRACT,
        CONTRACT.model,
        [Run(EVERY_S, ((labels, "hands", reads),))],
        provenance={},
        calibrated_usd_per_read=Decimal("0.0123"),
    )
    provider = public["provider"]
    assert provider["fresh_reads"] == provider["replayed_reads"] == 1
    assert provider["usd_new"] is None and provider["usd_replayed_original"] is None
    assert provider["unknown_cost_calls"] == 2
    assert provider["http_attempts"] is None
    assert provider["call_seconds"] == {"p50": None, "p95": None, "max": None}
    assert provider["calibrated_usd_per_read"] == 0.0123


def test_public_builder_drops_extra_private_fields_at_each_aggregate_boundary() -> None:
    from scripts.reader_receipt import build_public_receipt

    labels, reads = _five_actions()
    original = harness.reader_public_receipt(
        CONTRACT, CONTRACT.model, [Run(EVERY_S, ((labels, "hands", reads),))], provenance={}
    )
    column = original["columns"][0]
    column["clip"] = "PRIVATE_MARKER"
    column["reviewer"]["PRIVATE_MARKER"] = 1
    column["false_cards"]["by_category"]["PRIVATE_MARKER"] = 1
    column["one_tap_wrong"] = {"k": 0, "n": 1, "upper_95": 0.95, "item_id": "PRIVATE_MARKER"}
    provider = original["provider"]
    provider["reply"] = "PRIVATE_MARKER"
    provider["call_seconds"]["path"] = "PRIVATE_MARKER"
    clean = build_public_receipt(
        provenance={"path": "PRIVATE_MARKER"},
        generation={**original["generation"], "prompt": "PRIVATE_MARKER"},
        columns=[column],
        bars=[],
        provider=provider,
    )
    assert "PRIVATE_MARKER" not in json.dumps(clean)


# --- Two people at one shelf and back-to-back actions (WS13-T17) ---------------------


def _matched(*outcomes: Outcome) -> ClipReads:
    return ClipReads(tuple(outcomes), 0, 0, (), 0, 0, ())


def test_two_right_cards_for_two_simultaneous_takes_are_two_found_actions() -> None:
    labels = _labels(_event("take", 3.0, 3.2, 3.5, "syrup"), _event("take", 3.0, 3.2, 3.5, "syrup"))
    reads = _matched(
        _catalog_change(3.3, "matched", SYRUP, checked=True),
        _catalog_change(3.3, "matched", SYRUP, checked=True),
    )
    score = score_reads(labels, reads, gate=gate_state(_room_catalog(), GATE_FACTS))
    # Before WS13-T17 both cards went to the first take: a duplicate and a silent miss.
    assert [action.reviewer.bucket for action in score.actions if action.reviewer] == [
        "one_tap_unverified",
        "one_tap_unverified",
    ]
    assert [len(action.changes) for action in score.actions] == [1, 1]


def test_a_put_back_and_a_take_at_one_moment_are_attributed_by_direction() -> None:
    putback = _event("putback", 3.0, 3.2, 3.5, "Listerine")
    take = _event("take", 3.0, 3.25, 3.5, "Listerine")
    # Published in capture order, the take's card first.
    removed, added = _change(3.3, "removed", "Total Care"), _change(3.3, "added", "Total Care")
    assert _score(removed, added, events=(putback, take)) == ["right", "right"]
    assert _score(added, removed, events=(putback, take)) == ["right", "right"]
    labels = _labels(putback, take)
    assert harness.attribute(labels, removed) == 1
    assert harness.attribute(labels, added) == 0


def test_contacts_further_apart_than_simultaneous_keep_the_nearest_event() -> None:
    first = _event("putback", 3.0, 3.0, 4.0, "Listerine")
    second = _event("take", 3.0, 3.6, 4.0, "Listerine")
    assert 3.6 - 3.0 > harness.SIMULTANEOUS_S
    # Nearest contact wins, direction or not, exactly as before.
    assert harness.attribute(_labels(first, second), _change(3.1, "removed", "x")) == 0
    # A second card is never moved on to a non-simultaneous neighbour.
    taken = {0: 1}
    assert harness.attribute(_labels(first, second), _change(3.1, "added", "x"), taken=taken) == 0


def _two_hands_receipt(reads: ClipReads, *codes: str | None) -> tuple[str, dict[str, Any]]:
    """A close-shelf clip with a single-person take at 1 s and two takes at 5 s coded
    ``codes``: the text receipt and the public receipt, over its raw labels line."""
    labels = replace(
        _labels(
            _event("take", 1.0, 1.2, 1.5, "syrup"),
            _event("take", 5.0, 5.2, 5.5, "syrup"),
            _event("take", 5.0, 5.2, 5.5, "syrup"),
        ),
        setup="close_shelf",
    )
    raw = {
        "clip": labels.clip,
        "session": "s",
        "duration_s": 14,
        "events": [
            {"kind": "take", "code": "P1", "trial": 1, "start_s": 1.0, "end_s": 1.5},
            *(
                {"kind": "take", "code": code, "trial": 2, "start_s": 5.0, "end_s": 5.5}
                for code in codes
            ),
        ],
    }
    runs = [Run(EVERY_S, ((labels, "hands", reads),))]
    catalog = {"room_catalog": _room_catalog(), "gate_facts": GATE_FACTS, "raw_labels": [raw]}
    text = receipt(CONTRACT, CONTRACT.model, runs, header=[], **catalog)
    public = harness.reader_public_receipt(
        CONTRACT, CONTRACT.model, runs, provenance={"commit": "a" * 40}, **catalog
    )
    return text, public


def test_a_two_person_pair_is_scored_on_its_own_line_and_kept_out_of_the_bars() -> None:
    reads = _matched(
        _catalog_change(1.3, "matched", SYRUP, checked=True),
        _catalog_change(5.3, "matched", SYRUP, checked=True),
    )
    text, public = _two_hands_receipt(reads, "M1", "M1")
    # The reviewer table keeps every action; the bars count the single-person one only.
    assert _row(text, "take/put-back actions") == ["3"]
    assert "silent_miss at most 2 of at least 61: inconclusive: n=1 is below" in text
    assert "duplicate at most 1 of at least 61: inconclusive: n=1 is below" in text
    two = (
        "two people at one shelf (M1-M3; not in the bars): 2 actions: 1 silent miss, "
        "0 duplicate, 0 question, 0 needs a pick, 0 count asked, 0 count asked on a wrong row, "
        "0 evidence refused, 0 one tap right, 0 one tap wrong "
        "(0/0; INSUFFICIENT_TRUTH), 1 unverified, 0 held, 0 unknown gate"
    )
    assert f"  5 fps: {two}" in text
    assert "  5 fps: back-to-back without withdrawal (B1-B2): none in these labels" in text
    assert f"  5 fps: {two}" in public["bars"]
    # Uncoded, as every historical label is, the same actions all stay in the bars.
    historical, _ = _two_hands_receipt(reads, None, None)
    assert "silent_miss at most 2 of at least 61: inconclusive: n=3 is below" in historical
    assert "two people at one shelf (M1-M3): none in these labels" in historical


def test_back_to_back_actions_have_their_own_line() -> None:
    reads = _matched(
        _catalog_change(1.3, "matched", SYRUP),
        _catalog_change(5.3, "matched", SYRUP),
        _catalog_change(5.3, "matched", SYRUP),
    )
    text, _ = _two_hands_receipt(reads, "B1", "B1")
    assert "silent_miss at most 2 of at least 61: inconclusive: n=1 is below" in text
    assert (
        "back-to-back without withdrawal (B1-B2; not in the bars): 2 actions: 0 silent miss, "
        "0 duplicate"
    ) in text
    assert "two people at one shelf (M1-M3): none in these labels" in text


def test_a_labels_line_that_disagrees_with_the_scored_events_is_refused() -> None:
    reads = _matched(_catalog_change(1.3, "matched", SYRUP))
    with pytest.raises(ValueError, match="its labels line has 2 events, but 3 were scored"):
        _two_hands_receipt(reads, "M1")


def test_no_close_shelf_clip_in_the_committed_labels_has_simultaneous_contacts() -> None:
    # So the direction-aware tie-break cannot change any historical close-shelf score.
    close = [
        labels
        for labels in harness.load_labels(harness.LABELS)
        if labels.setup.startswith("close_")
    ]
    assert close
    for labels in close:
        contacts = sorted(event.contact_s for event in labels.events)
        gaps = [b - a for a, b in zip(contacts, contacts[1:], strict=False)]
        assert all(gap > harness.SIMULTANEOUS_S for gap in gaps), labels.clip


#: The example room's other syrup (250 mL), given a canonical item here so a card
#: naming it can be a one-tap suggestion too.
OTHER_SYRUP = "22222222-2222-4222-8222-222222222222"


def _two_product_room() -> tuple[FrozenRoomCatalog, GateFacts]:
    raw = _room_catalog().model_dump(mode="json")
    raw["items"][0]["canonical_item_id"] = "55555555-5555-4555-8555-555555555555"
    catalog = FrozenRoomCatalog.model_validate(raw)
    rows = (
        FactRow(
            inventory_item_id=OTHER_SYRUP,
            canonical_item_id="55555555-5555-4555-8555-555555555555",
            canonical_unit="bottle",
            room_unit=None,
            quantity_on_hand=5,
        ),
        FactRow(
            inventory_item_id=SYRUP,
            canonical_item_id="44444444-4444-4444-8444-444444444444",
            canonical_unit="bottle",
            room_unit=None,
            quantity_on_hand=5,
        ),
    )
    return catalog, bind_gate_facts(catalog, rows, profile="clean")


def _two_product_truth(
    labels: ClipLabels,
    catalog: FrozenRoomCatalog,
    targets: tuple[str | None, str | None] = (SYRUP, OTHER_SYRUP),
) -> ExactClipTruth:
    """Event 0 is the 500 mL syrup and event 1 the 250 mL one, adjudicated to ``targets``
    (``None``: a product not on the room's list)."""

    def action(index: int, size: str, target: str | None) -> dict[str, Any]:
        return {
            "event_index": index,
            "sku": f"syrup-{size}",
            "quantity": 1,
            "unit": "bottle",
            "identities": [{"name": "Cough Syrup", "brand": "A & B", "variant": "", "size": size}],
            "catalog_target": {"inventory_item_id": target},
        }

    return ExactClipTruth.model_validate(
        {
            "clip": labels.clip,
            "source_sha256": "a" * 64,
            "adjudicated_by": "test fixture",
            "adjudicated_at": "2026-10-01T12:00:00Z",
            "complete": True,
            "room_catalog_sha256": catalog.sha256,
            "actions": [action(0, "500", targets[0]), action(1, "250", targets[1])],
        }
    )


@pytest.mark.parametrize("other_first", [False, True], ids=["syrup-first", "other-first"])
def test_simultaneous_takes_of_different_products_are_matched_by_product(
    other_first: bool,
) -> None:
    # M1: two people each take a different product at one moment. Gemini's movement
    # order is arbitrary; each right card must go to its own action either way.
    labels = _labels(
        _event("take", 3.0, 3.2, 3.5, "syrup 500"), _event("take", 3.0, 3.2, 3.5, "syrup 250")
    )
    catalog, facts = _two_product_room()
    cards = [
        _catalog_change(3.3, "matched", SYRUP, checked=True),
        _catalog_change(3.3, "matched", OTHER_SYRUP, checked=True),
    ]
    if other_first:
        cards.reverse()
    score = score_reads(
        labels,
        _matched(*cards),
        truth=_two_product_truth(labels, catalog),
        gate=gate_state(catalog, facts),
    )
    assert [action.reviewer.bucket for action in score.actions if action.reviewer] == [
        "one_tap_correct",
        "one_tap_correct",
    ]
    assert [action.changes[0].movement.inventory_item_id for action in score.actions] == [
        SYRUP,
        OTHER_SYRUP,
    ]


@pytest.mark.parametrize(
    "uncertain_first", [False, True], ids=["off-list-first", "uncertain-first"]
)
def test_an_uncertain_choice_names_no_item_so_it_never_claims_an_off_list_action(
    uncertain_first: bool,
) -> None:
    # M1 with one product on the list and one off it. An uncertain choice (K5) names
    # no item: it must not "match" the off-list target and pull both cards onto it.
    labels = _labels(
        _event("take", 3.0, 3.2, 3.5, "syrup 500"), _event("take", 3.0, 3.2, 3.5, "syrup 250")
    )
    catalog, facts = _two_product_room()
    cards = [
        _catalog_change(3.3, "not_on_list", None),
        _catalog_change(3.3, "uncertain", None),
    ]
    if uncertain_first:
        cards.reverse()
    score = score_reads(
        labels,
        _matched(*cards),
        truth=_two_product_truth(labels, catalog, (SYRUP, None)),
        gate=gate_state(catalog, facts),
    )
    assert [len(action.changes) for action in score.actions] == [1, 1]
    assert [action.reviewer.bucket for action in score.actions if action.reviewer] == [
        "needs_a_pick",
        "needs_a_pick",
    ]
    # The on-list action got the abstention (K5), the off-list one "not on the list" (K1).
    assert [action.catalog_code for action in score.actions] == ["K5", "K1"]
    assert [action.catalog_verdict for action in score.actions] == ["abstained", "right"]


def test_without_truth_the_labels_product_text_matches_simultaneous_cards() -> None:
    labels = _labels(
        _event("take", 3.0, 3.2, 3.5, "Brut Classic Splash-On"),
        _event("take", 3.0, 3.2, 3.5, "Listerine Total Care"),
    )
    listerine = _change(3.3, "removed", "Total Care")  # brand Listerine
    brut = Outcome((3.0, 3.3), "change", Movement(3.3, "removed", 1, "Classic Splash-On", "Brut"))
    for first, second in ((listerine, brut), (brut, listerine)):
        score = score_reads(labels, _matched(first, second))
        assert [action.changes[0].movement for action in score.actions] == [
            brut.movement,
            listerine.movement,
        ]
    assert harness.product_fit(labels.events[1], None, listerine.movement) == 0
    assert harness.product_fit(labels.events[0], None, listerine.movement) == 2
    unnamed = _event("take", 3.0, 3.2, 3.5, "")
    assert harness.product_fit(unnamed, None, listerine.movement) == 1


# --- The reasoning comparison's tooling (WS4-T7) ---------------------------------------


def _reasoning_provider(body: dict[str, Any]) -> tuple[int, bytes]:
    """Canned answers to the reasoning probe: thinking runs past a ceiling of 16, the
    endpoint refuses minimal and none, and accepts 32768."""
    if body.get("reasoning_effort") in ("minimal", "none"):
        return 400, b'{"error": {"message": "Invalid value"}}'
    usage = {"prompt_tokens": 300, "completion_tokens": 4, "total_tokens": 304}
    finish = "stop"
    if body.get("max_tokens") == 16:
        usage = {"prompt_tokens": 300, "completion_tokens": 0, "total_tokens": 350}
        finish = "length"
    payload = {
        "model": "gemini-3.8-flash-001",
        "choices": [{"finish_reason": finish, "message": {"content": '{"movements":[]}'}}],
        "usage": usage,
    }
    return 200, json.dumps(payload).encode()


def test_the_reasoning_probe_sends_integer_overrides_and_records_how_each_reply_ended() -> None:
    sent: list[dict[str, Any]] = []

    def post(_url: str, _headers: dict[str, str], body: bytes, _t: float) -> tuple[int, bytes]:
        sent.append(json.loads(body))
        return _reasoning_provider(sent[-1])

    ledger = SpendLedger(
        8, Decimal("1"), prices=TokenPrices(Decimal(1), Decimal(2), "test"), run_id="re"
    )
    reads = harness.accounting_probe(
        CONTRACT,
        model=CONTRACT.model,
        api_key="test-only-key",
        meter=ledger,
        post=post,
        variants=harness.REASONING_PROBE_VARIANTS,
    )
    assert [read.variant for read in reads] == [
        "effort high, max_tokens 16",
        "effort minimal",
        "effort none",
        "max_tokens 32768",
    ]
    # Each override replaces one top-level generation key; integers stay integers.
    assert [(body["reasoning_effort"], body["max_tokens"]) for body in sent] == [
        ("high", 16),
        ("minimal", 8192),
        ("none", 8192),
        ("low", 32768),
    ]
    assert all(type(body["max_tokens"]) is int for body in sent)
    capped = reads[0]
    assert (capped.status, capped.finish_reason, capped.thinking_tokens) == (200, "length", 50)
    assert capped.failure.startswith("gemini stopped early (length)")
    assert [read.status for read in reads[1:]] == [400, 400, 200]
    assert reads[3].finish_reason == "stop" and reads[3].failure == ""
    assert harness.reasoning_probe_answers(reads) == [
        "max_tokens bounds thinking: no: thinking ran to 50 past a ceiling of 16 (thinking 50, "
        "completion 0, finish_reason length)",
        "reasoning_effort minimal: refused with a 400",
        "reasoning_effort none: refused with a 400",
        "max_tokens 32768: accepted",
    ]


def test_a_reasoning_probe_reply_within_its_ceiling_says_max_tokens_bounds_thinking() -> None:
    reads = [
        harness.ProbeRead(
            "effort high, max_tokens 16",
            None,
            None,
            "gemini stopped early (length)",
            status=200,
            finish_reason="length",
            completion_tokens=2,
            total_tokens=316,
            thinking_tokens=14,
        ),
        harness.ProbeRead(
            "max_tokens 32768", None, None, "gemini refused the request (400)", status=400
        ),
    ]
    answers = harness.reasoning_probe_answers(reads)
    assert answers[0].startswith("max_tokens bounds thinking: yes: thinking and completion")
    assert answers[1:3] == [
        "reasoning_effort minimal: unknown (not sent)",
        "reasoning_effort none: unknown (not sent)",
    ]
    assert answers[3].startswith("max_tokens 32768: refused with a 400; EFFORT_ARM_MAX_TOKENS")


def test_the_reasoning_probe_cli_reserves_for_its_largest_ceiling(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "test-only-key")
    bodies: list[dict[str, Any]] = []

    def provider(_url: str, _headers: dict[str, str], body: bytes, _t: float) -> tuple[int, bytes]:
        bodies.append(json.loads(body))
        return _reasoning_provider(bodies[-1])

    monkeypatch.setattr(harness, "http_post", provider)
    # Each 400 carries no usage and stays charged at its whole reserve: four reserves fit.
    flags = _paid(tmp_path, max_usd="0.60", max_attempts="8")
    argv = ["evaluation", "--accounting-probe", "--probe-set", "reasoning", *flags]
    monkeypatch.setattr(sys, "argv", argv)
    assert harness.main() == 0
    out = capsys.readouterr().out
    # $0.0768 at this test's $1/$2 rates, plus 24576 more output tokens at $2 per million.
    assert "every attempt reserved $0.125952 for the largest ceiling sent" in out
    assert "  effort high, max_tokens 16: failed (gemini stopped early (length)); usage " in out
    assert (
        "status 200, finish_reason length, tokens prompt 300 / completion 0 / total 350 / "
        "thinking 50"
    ) in out
    assert "reasoning_effort minimal: refused with a 400" in out
    assert "max_tokens 32768: accepted" in out
    assert len(bodies) == 4


def test_the_probe_set_belongs_to_the_accounting_probe(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    flags = ["--probe-set", "reasoning", "--preflight", *_outputs(tmp_path)]
    _cli(monkeypatch, tmp_path, *flags)
    with pytest.raises(SystemExit) as error:
        harness.main()
    assert error.value.code == 2
    assert "--probe-set chooses the requests of an --accounting-probe" in capsys.readouterr().err


def test_a_reply_cut_off_by_its_ceiling_is_one_question_and_shows_in_the_receipt(
    tmp_path: Path,
) -> None:
    def length(_url: str, _headers: dict[str, str], _body: bytes, _t: float) -> tuple[int, bytes]:
        payload = json.loads(_provider_reply({"prompt_tokens": 1000, "completion_tokens": 8192}))
        payload["choices"][0]["finish_reason"] = "length"
        payload["usage"]["total_tokens"] = 1000 + 8192 + 400
        return 200, json.dumps(payload).encode()

    client = GeminiClient(CONTRACT, api_key="test-key", post=length, sleep=lambda _s: None)
    reader = ContractRecognizer(
        CONTRACT,
        model=CONTRACT.model,
        book=ReplyBook(tmp_path / "length.json", source_sha256="v"),
        client=client,
        prices=TokenPrices(Decimal(1), Decimal(2), "test rates"),
    )
    reads = read_frames(
        _frames(14.0),
        _labels(),
        ScriptedArm((3.0, 3.4)),
        ReachConfig(),
        every_s=EVERY_S,
        recognizer=reader,
    )
    # As production answers it since WS13-T2: a 422 question, read once, never resent.
    assert [outcome.kind for outcome in reads.outcomes] == ["read failed"]
    assert (reads.resent, reads.unusable_reads) == (0, 1)
    [attempt] = client.attempts
    assert attempt.finish_reason == "length"
    text = _run(reads)
    assert _row(text, "replies not stopped normally, by finish_reason") == ["length", "1"]
    assert _row(text, "HTTP attempts by outcome") == ["invalid_response", "1"]
    assert _row(text, "thinking tokens per read, p50/p95/max (n known)") == [
        "400/400/400",
        "(1",
        "of",
        "1",
        "known)",
    ]
    assert _row(text, "thinking share of output tokens") == ["4.7%"]
    assert _row(text, "largest output per read (completion + thinking); reads over 8192") == [
        "8592;",
        "1",
    ]

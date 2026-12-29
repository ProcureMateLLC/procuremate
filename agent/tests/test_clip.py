"""Reach clips for cloud identification: recording, encoding and reading back."""

from __future__ import annotations

import base64
import json
from dataclasses import asdict, replace
from pathlib import Path

import cv2
import numpy as np
import pytest
from pydantic import ValidationError

from procuremate_agent.cameras.jpeg import encode_jpeg
from procuremate_agent.inference.clip import (
    ClipConfig,
    ClipRecognition,
    ReachClipRecorder,
    clip_policy_id,
    encode_clip,
    movement_candidate,
    read_movement,
    read_movement_with_fault,
)
from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.lens_fallback import LensFallbackConfig
from procuremate_agent.inference.pipeline import PipelineConfig
from procuremate_agent.inference.rolling_buffer import BufferedFrame, RollingFrameBuffer
from procuremate_agent.inference.semantic_observation import ObservedProduct
from procuremate_agent.inference.trigger import HANDS

AREA = NormalizedBox(x=0.2, y=0.2, width=0.6, height=0.6)
MODEL = "sha256:" + "a" * 64
POLICY = "sha256:" + "b" * 64


def test_counted_stock_replies_match_the_production_route() -> None:
    fixture = Path(__file__).resolve().parents[2] / "fixtures/camera/counted-stock-contract.json"
    for case in json.loads(fixture.read_text())["cases"]:
        response = {
            "movements": case["answer"]["movements"],
            "model_id": MODEL,
            "policy_id": POLICY,
        }
        reading = ClipRecognition.model_validate(response)
        for raw in reading.movements:
            _, parsed = read_movement(raw)
            assert parsed is not None
            if raw["product"] is None:
                assert parsed.product is None
            else:
                assert parsed.product is not None
                assert parsed.product.quantity == raw["product"]["quantity"]
            evidence = raw["quantity_evidence"]
            if evidence is None:
                assert parsed.quantity_evidence is None
            else:
                assert parsed.quantity_evidence is not None
                assert parsed.quantity_evidence.model_dump() == evidence


def _unchecked_listerine() -> dict[str, object]:
    """A counted movement the route kept without evidence: its count could not be checked."""
    return {
        "seconds": 1.0,
        "direction": "removed",
        "product": {
            "name": "Total Care",
            "brand": "Listerine",
            "variant": "",
            "size": "",
            "package_type": "bottle",
            "visible_text": "LISTERINE TOTAL CARE",
            "identity_readable": True,
            "quantity": 1,
        },
        "catalog_selection": {
            "contract": "room-catalog-v1",
            "snapshot_id": "sha256:" + "c" * 64,
            "status": "matched",
            "inventory_item_id": "44444444-4444-4444-8444-444444444444",
        },
        "quantity_evidence": None,
    }


def test_an_unchecked_count_reaches_the_installed_parser_as_a_named_change() -> None:
    # keeps-identity-v2 (WS4-T2): the route keeps the product and its matched choice when
    # only the count cannot be checked. An installed Helper reads that as an observed
    # movement carrying no quantity evidence, so the review card asks how many.
    reading = ClipRecognition.model_validate(
        {"movements": [_unchecked_listerine()], "model_id": MODEL, "policy_id": POLICY}
    )
    [raw] = reading.movements
    _, movement = read_movement(raw)
    assert movement is not None
    candidate = movement_candidate(movement)
    assert candidate.reason == "observed_movement"
    assert candidate.quantity == 1 and candidate.direction == "taken"
    assert candidate.quantity_evidence is None
    assert candidate.catalog_selection is not None
    assert candidate.catalog_selection.status == "matched"


def _frame(shade: int = 90, size: tuple[int, int] = (240, 320)) -> np.ndarray:
    return np.full((*size, 3), shade, dtype=np.uint8)


def _buffered(t: float, shade: int = 90) -> BufferedFrame:
    return BufferedFrame(t=t, jpeg=encode_jpeg(_frame(shade), quality=80))


def _product(**overrides: object) -> dict[str, object]:
    return {
        "name": "Rubbing Alcohol",
        "brand": "Leader",
        "variant": "91%",
        "size": "",
        "package_type": "bottle",
        "visible_text": "LEADER Rubbing Alcohol 91%",
        "identity_readable": True,
        "quantity": 1,
        **overrides,
    }


def _recognition(*movements: dict[str, object]) -> dict[str, object]:
    return {"movements": list(movements), "model_id": MODEL, "policy_id": POLICY}


class TestConfig:
    def test_refuses_nonsense_bounds(self) -> None:
        with pytest.raises(ValueError):
            ClipConfig(every_s=0)
        with pytest.raises(ValueError):
            ClipConfig(max_frames=1)
        with pytest.raises(ValueError):
            ClipConfig(lead_s=-1)
        with pytest.raises(ValueError):
            ClipConfig(jpeg_quality=0)
        with pytest.raises(ValueError):
            ClipConfig(same_movement_s=float("nan"))


class TestRecorder:
    def test_opens_with_the_lead_up_and_all_since_from_the_look_back(self) -> None:
        now = [0.0]
        buffer = RollingFrameBuffer(clock=lambda: now[0])
        for index in range(40):  # 4 s at 10 fps
            now[0] = index / 10
            assert buffer.append(_frame())
        recorder = ReachClipRecorder.open(entry_t=3.0, buffer=buffer, config=ClipConfig(lead_s=1.0))
        stamps = [frame.t for frame in recorder.frames()]
        # From the lead (2.0), at each 0.25 s deadline on a 10 fps stream, through
        # the frames after entry: the reach was reported late (3.9 here), and the
        # hand going in must still be in the clip.
        assert stamps == pytest.approx([2.0, 2.3, 2.5, 2.8, 3.0, 3.3, 3.5, 3.8])

    @pytest.mark.parametrize(
        ("spacing", "offsets"),
        [(0.2, (0.0, 0.4, 0.6, 0.8)), (0.25, (0.0, 0.25, 0.5, 0.75)), (0.1, (0.0, 0.3, 0.5, 0.8))],
    )
    def test_four_fps_uses_deadlines_instead_of_drifting_from_the_last_frame(
        self, spacing: float, offsets: tuple[float, ...]
    ) -> None:
        recorder = ReachClipRecorder(entry_t=7321.4, config=ClipConfig())
        jpeg = _buffered(0.0).jpeg
        for index in range(round(6 / spacing) + 1):
            recorder.offer(BufferedFrame(t=7321.4 + index * spacing, jpeg=jpeg))
        expected = [7321.4 + second + offset for second in range(6) for offset in offsets]
        expected.append(7327.4)
        assert [frame.t for frame in recorder.frames()] == pytest.approx(expected)
        assert len(recorder.frames()) == 25

    def test_a_capture_gap_does_not_cause_duplicate_or_catch_up_frames(self) -> None:
        recorder = ReachClipRecorder(entry_t=0.0, config=ClipConfig())
        for t in (0.0, 1.0, 1.0, 0.9, 1.1, 1.2, 1.3, 1.4, 1.5):
            recorder.offer(_buffered(t))
        assert [frame.t for frame in recorder.frames()] == pytest.approx([0.0, 1.0, 1.3, 1.5])

    @pytest.mark.parametrize("read_every", [1, 2, 3])
    def test_a_slow_detector_keeps_all_available_sampling_deadlines(self, read_every: int) -> None:
        now = [100.0]
        buffer = RollingFrameBuffer(clock=lambda: now[0])
        recorder = ReachClipRecorder(entry_t=102.0, config=ClipConfig())
        for index in range(31):
            now[0] = 100.0 + index * 0.2
            assert buffer.append(_frame())
            if index % read_every == 0:
                recorder.catch_up(buffer.window())
        recorder.catch_up(buffer.window())
        expected = [100.0 + second + offset for second in range(6) for offset in (0, 0.4, 0.6, 0.8)]
        expected.append(106.0)
        assert [frame.t for frame in recorder.frames()] == pytest.approx(expected)
        # Re-reading an unchanged snapshot cannot add duplicate frames.
        recorder.catch_up(buffer.window())
        assert len(recorder.frames()) == 25

    def test_catch_up_stops_at_the_configured_trail_after_exit(self) -> None:
        recorder = ReachClipRecorder(entry_t=1.0, config=ClipConfig(trail_s=1.0))
        recorder.catch_up([_buffered(index / 4) for index in range(9)])
        recorder.close(exit_t=2.0)
        recorder.catch_up([_buffered(index / 4) for index in range(21)])
        recorder.finish()
        assert recorder.frames()[-1].t == 3.0

    def test_a_reach_that_ended_keeps_only_its_own_trail_before_it_is_closed(self) -> None:
        # Audit helper-3: a reach whose decision waited (its partner hand still in
        # the shelf) took every newer frame and thinned its own away.
        def recorded(seconds: float) -> ReachClipRecorder:
            recorder = ReachClipRecorder(entry_t=5.0, config=ClipConfig())
            recorder.observed_exit_t = 6.2
            for index in range(round(seconds * 5) + 1):  # 5 fps from the lead-up
                recorder.offer(_buffered(3.0 + index / 5))
            return recorder

        own, waited = recorded(6.2), recorded(80.0)  # through its trail, and a minute on
        assert waited.retained_frames == own.retained_frames
        for recorder in (own, waited):
            recorder.close(exit_t=6.2)
            recorder.finish()
        kept = [frame.t for frame in waited.frames()]
        assert kept == [frame.t for frame in own.frames()]
        assert kept[0] == 3.0
        assert kept[-1] == pytest.approx(6.2 + ClipConfig().trail_s)
        assert len(kept) == 26

    def test_a_reach_still_in_the_shelf_keeps_recording(self) -> None:
        config = ClipConfig(every_s=1.0)
        recorder = ReachClipRecorder(entry_t=0.0, config=config)
        for second in range(20):
            recorder.observed_exit_t = float(second)  # the hand is still in
            recorder.offer(_buffered(float(second)))
        assert [frame.t for frame in recorder.frames()] == [float(s) for s in range(20)]

    def test_finish_keeps_the_last_available_trail_frame(self) -> None:
        recorder = ReachClipRecorder(entry_t=0.0, config=ClipConfig())
        for t in (0.0, 0.25, 0.4):
            recorder.offer(_buffered(t))
        recorder.finish()
        assert [frame.t for frame in recorder.frames()] == [0.0, 0.25, 0.4]

    def test_offer_keeps_one_frame_per_interval_and_ignores_the_past(self) -> None:
        recorder = ReachClipRecorder.open(
            entry_t=1.0, buffer=RollingFrameBuffer(), config=ClipConfig(every_s=0.5)
        )
        for t in (1.0, 1.1, 1.2, 1.5, 1.6, 2.0, 0.5, 2.49, 2.5):
            recorder.offer(_buffered(t))
        assert [frame.t for frame in recorder.frames()] == pytest.approx([1.0, 1.5, 2.0, 2.5])

    def test_due_only_after_the_trail_past_exit(self) -> None:
        recorder = ReachClipRecorder.open(
            entry_t=1.0, buffer=RollingFrameBuffer(), config=ClipConfig(trail_s=2.0)
        )
        assert not recorder.due(10.0)  # still open
        recorder.close(exit_t=4.0)
        assert not recorder.due(5.9)
        assert recorder.due(6.0)
        assert not recorder.done
        recorder.finish()
        assert recorder.done

    def test_a_long_browse_is_thinned_evenly_and_keeps_both_ends(self) -> None:
        config = ClipConfig(every_s=0.25, max_frames=8)
        recorder = ReachClipRecorder.open(entry_t=0.0, buffer=RollingFrameBuffer(), config=config)
        for index in range(200):  # 50 s of reach at 4 fps
            recorder.offer(_buffered(index / 4))
        recorder.close(exit_t=49.75)
        frames = recorder.frames()
        assert len(frames) == 8
        assert frames[0].t == 0.0
        assert frames[-1].t == pytest.approx(49.75)
        gaps = np.diff([frame.t for frame in frames])
        assert gaps.max() <= 2 * gaps.min() + 1e-6
        # The recorder never holds more than a small multiple of the budget.
        assert recorder.retained_frames <= 2 * config.max_frames

    def test_retained_bytes_counts_what_is_held(self) -> None:
        recorder = ReachClipRecorder.open(
            entry_t=0.0, buffer=RollingFrameBuffer(), config=ClipConfig()
        )
        recorder.offer(_buffered(0.0))
        recorder.offer(_buffered(1.0))
        assert recorder.retained_bytes == sum(len(frame.jpeg) for frame in recorder.frames())

    def test_refuses_to_be_pickled(self) -> None:
        import pickle

        recorder = ReachClipRecorder.open(
            entry_t=0.0, buffer=RollingFrameBuffer(), config=ClipConfig()
        )
        with pytest.raises(TypeError):
            pickle.dumps(recorder)


class TestEncode:
    @pytest.mark.parametrize(
        ("area", "shape", "outline_xy"),
        [
            (NormalizedBox(0.4, 0.3, 0.2, 0.25), (400, 400), (100, 100)),
            (NormalizedBox(0.02, 0.025, 0.2, 0.25), (320, 320), (20, 20)),
        ],
    )
    def test_crops_fixed_area_with_context_and_remaps_the_outline(
        self, area: NormalizedBox, shape: tuple[int, int], outline_xy: tuple[int, int]
    ) -> None:
        source = _frame(size=(800, 1000))
        frames = [BufferedFrame(t=t, jpeg=encode_jpeg(source)) for t in (1.0, 1.25)]
        encoded = encode_clip(frames, area=area, config=ClipConfig())
        image = cv2.imdecode(
            np.frombuffer(base64.b64decode(encoded[0]["jpeg_b64"]), dtype=np.uint8),
            cv2.IMREAD_COLOR,
        )
        assert image.shape[:2] == shape
        x, y = outline_xy
        assert image[y, x + 10, 1] > image[y, x + 10, 0] + 100
        # Context remains around the watched area; the image was not a tight ROI crop.
        assert image[y // 2, x // 2] == pytest.approx([90, 90, 90], abs=5)

    def test_encoding_itself_enforces_the_frame_cap(self) -> None:
        encoded = encode_clip(
            [_buffered(index / 4) for index in range(40)], area=None, config=ClipConfig()
        )
        assert len(encoded) == 32
        assert encoded[0]["t"] == 0.0
        assert encoded[-1]["t"] == 9.75

    def test_frames_are_outlined_resized_and_timed_from_the_first(self) -> None:
        config = ClipConfig(max_edge=160, jpeg_quality=80)
        frames = [_buffered(10.0), _buffered(10.25), _buffered(10.5)]
        encoded = encode_clip(frames, area=AREA, config=config)
        assert [part["t"] for part in encoded] == pytest.approx([0.0, 0.25, 0.5])
        image = cv2.imdecode(
            np.frombuffer(base64.b64decode(encoded[0]["jpeg_b64"]), dtype=np.uint8),
            cv2.IMREAD_COLOR,
        )
        assert max(image.shape[:2]) == 160
        # The watched area is drawn in green (BGR) so the model can see it.
        height, width = image.shape[:2]
        x = int(AREA.x * width) + 1
        y = int(AREA.y * height)
        assert image[y, x, 1] > image[y, x, 0] + 100

    def test_stays_within_the_byte_budget_by_thinning_frames(self) -> None:
        noise = np.random.default_rng(1).integers(0, 255, (480, 640, 3), dtype=np.uint8)
        frames = [
            BufferedFrame(t=index / 4, jpeg=encode_jpeg(noise, quality=95)) for index in range(32)
        ]
        config = ClipConfig(max_edge=256, jpeg_quality=80, max_bytes=400_000)
        encoded = encode_clip(frames, area=None, config=config)
        assert sum(len(part["jpeg_b64"]) for part in encoded) <= config.max_bytes
        assert 2 <= len(encoded) < 32
        assert encoded[0]["t"] == 0.0 and encoded[-1]["t"] == pytest.approx(31 / 4)

    def test_refuses_an_undecodable_frame_rather_than_sending_garbage(self) -> None:
        with pytest.raises(ValueError):
            encode_clip([BufferedFrame(t=0.0, jpeg=b"not a jpeg")], area=None, config=ClipConfig())

    def test_needs_at_least_two_frames(self) -> None:
        with pytest.raises(ValueError):
            encode_clip([_buffered(0.0)], area=None, config=ClipConfig())


class TestRecognition:
    def test_parses_a_strict_reading_with_identities(self) -> None:
        reading = ClipRecognition.model_validate(
            _recognition({"seconds": 2.5, "direction": "removed", "product": _product()})
        )
        assert reading.model_id == MODEL
        seconds, movement = read_movement(reading.movements[0])
        assert seconds == 2.5
        assert movement is not None and movement.product is not None
        assert movement.product.brand == "Leader"

    @pytest.mark.parametrize(
        "broken",
        [
            {"movements": [], "model_id": "gemini-3.8-flash", "policy_id": POLICY},
            {"movements": [], "model_id": MODEL, "policy_id": POLICY, "extra": 1},
        ],
    )
    def test_refuses_shapes_outside_the_contract(self, broken: dict[str, object]) -> None:
        with pytest.raises(ValidationError):
            ClipRecognition.model_validate(broken)

    def test_placeholders_and_ungrounded_identities_are_handled_like_local_reads(self) -> None:
        reading = ClipRecognition.model_validate(
            _recognition(
                {"seconds": 1.0, "direction": "added", "product": _product(size="unknown")}
            )
        )
        _, movement = read_movement(reading.movements[0])
        assert movement is not None and movement.product is not None
        assert movement.product.size == ""
        assert read_movement(
            {
                "seconds": 1.0,
                "direction": "added",
                "product": _product(name="Mouthwash", visible_text="LEADER 91%"),
            }
        ) == (1.0, None)

    def test_one_invalid_product_does_not_discard_a_valid_movement(self) -> None:
        reading = ClipRecognition.model_validate(
            _recognition(
                {"seconds": 1.0, "direction": "removed", "product": _product()},
                {
                    "seconds": 2.0,
                    "direction": "added",
                    "product": _product(name="Mouthwash", visible_text="LEADER 91%"),
                },
            )
        )
        assert read_movement(reading.movements[0])[1] is not None
        assert read_movement(reading.movements[1]) == (2.0, None)

    @pytest.mark.parametrize("seconds", [-1.0, 28_801.0, float("nan"), float("inf"), "1"])
    def test_invalid_timestamps_cannot_be_attributed_to_a_reach(self, seconds: object) -> None:
        assert read_movement({"seconds": seconds, "direction": "removed", "product": None}) == (
            None,
            None,
        )

    def test_invalid_direction_keeps_its_time_for_a_review_question(self) -> None:
        assert read_movement({"seconds": 1.0, "direction": "moved", "product": None}) == (1.0, None)

    @pytest.mark.parametrize(
        ("raw", "fault"),
        [
            ({"seconds": 1.0, "direction": "removed", "product": _product()}, None),
            (
                {
                    "seconds": 1.0,
                    "direction": "added",
                    "product": _product(name="Mouthwash", visible_text="LEADER 91%"),
                },
                "grounding_invalid",
            ),
            (
                {"seconds": 1.0, "direction": "added", "product": _product(name="unknown")},
                "grounding_invalid",
            ),
            ({"seconds": 1.0, "direction": "moved", "product": None}, "schema_invalid"),
            (
                {"seconds": 1.0, "direction": "removed", "product": _product(quantity=0)},
                "schema_invalid",
            ),
            ({"seconds": "1", "direction": "removed", "product": None}, "schema_invalid"),
            (
                {
                    "seconds": 1.0,
                    "direction": "moved",
                    "product": _product(name="Mouthwash", visible_text="LEADER 91%"),
                },
                "schema_invalid",
            ),
            ("not a movement", "schema_invalid"),
        ],
    )
    def test_a_broken_movement_says_whether_its_shape_or_its_label_grounding_failed(
        self, raw: object, fault: str | None
    ) -> None:
        seconds, movement, reason = read_movement_with_fault(raw)
        assert reason == fault
        # Only the loss counter learns the reason; what is published is unchanged.
        assert (seconds, movement) == read_movement(raw)

    def test_the_wire_never_carries_more_than_fifty_movements(self) -> None:
        with pytest.raises(ValidationError):
            ClipRecognition.model_validate(
                _recognition(
                    *({"seconds": 1.0, "direction": "removed", "product": None} for _ in range(51))
                )
            )


class TestMovementCandidate:
    def test_candidates_mirror_the_local_reducer_vocabulary(self) -> None:
        readable = ClipRecognition.model_validate(
            _recognition(
                {"seconds": 1.0, "direction": "removed", "product": _product(quantity=2)},
                {"seconds": 2.0, "direction": "added", "product": _product()},
                {"seconds": 3.0, "direction": "uncertain", "product": _product()},
                {"seconds": 4.0, "direction": "removed", "product": None},
                {
                    "seconds": 5.0,
                    "direction": "removed",
                    "product": _product(
                        identity_readable=False, brand="", variant="", visible_text=""
                    ),
                },
                {
                    "seconds": 6.0,
                    "direction": "removed",
                    "product": _product(name="Leader", variant="", visible_text="LEADER"),
                },
            )
        ).movements
        readable = [read_movement(raw)[1] for raw in readable]
        assert all(movement is not None for movement in readable)
        candidates = [movement_candidate(movement) for movement in readable if movement is not None]
        assert candidates[0].reason == "observed_movement"
        assert candidates[0].direction == "taken"
        assert candidates[0].quantity == 2
        assert candidates[1].direction == "added"
        assert candidates[2].reason == "movement_unresolved"
        assert candidates[3].reason == "identity_unreadable"
        assert candidates[4].reason == "identity_unreadable"
        assert candidates[5].reason == "identity_incomplete"


def _catalog_selection(**changes: object) -> dict[str, object]:
    return {
        "contract": "room-catalog-v1",
        "snapshot_id": "sha256:" + "c" * 64,
        "status": "matched",
        "inventory_item_id": "12345678-1234-4234-8234-123456789abc",
        **changes,
    }


@pytest.mark.parametrize("status", ["matched", "not_on_list", "uncertain"])
def test_catalog_selection_survives_strict_reading_without_rewriting_the_label(status: str) -> None:
    selection = _catalog_selection(status=status)
    if status != "matched":
        selection["inventory_item_id"] = None
    _, movement = read_movement(
        {
            "seconds": 1.0,
            "direction": "removed",
            "product": _product(),
            "catalog_selection": selection,
        }
    )
    assert movement is not None
    candidate = movement_candidate(movement)
    assert candidate.catalog_selection is not None
    assert candidate.catalog_selection.model_dump(mode="json") == selection
    assert candidate.product is not None
    assert candidate.product.model_dump() == _product()
    assert candidate.direction == "taken"


@pytest.mark.parametrize(
    "changes",
    [
        {"contract": "unknown"},
        {"snapshot_id": "sha256:" + "g" * 64},
        {"snapshot_id": "sha256:" + "c" * 65},
        {"status": "match"},
        {"inventory_item_id": "not-a-uuid"},
        {"inventory_item_id": "12345678-1234-0234-8234-123456789abc"},
        {"inventory_item_id": "12345678-1234-4234-7234-123456789abc"},
        {"inventory_item_id": None},
        {"status": "uncertain"},
        {"status": "not_on_list"},
        {"inventory_item_id": True},
        {"extra": "ignored would be unsafe"},
    ],
)
def test_invalid_catalog_selection_becomes_a_timed_review_question(
    changes: dict[str, object],
) -> None:
    assert read_movement(
        {
            "seconds": 1.0,
            "direction": "removed",
            "product": _product(),
            "catalog_selection": _catalog_selection(**changes),
        }
    ) == (1.0, None)


@pytest.mark.parametrize(
    ("product", "reason"),
    [
        (_product(identity_readable=False, visible_text=""), "identity_unreadable"),
        (_product(name="Leader", variant="", visible_text="LEADER"), "identity_incomplete"),
    ],
)
def test_a_catalog_match_does_not_make_an_unreadable_identity_publishable(
    product: dict[str, object], reason: str
) -> None:
    _, movement = read_movement(
        {
            "seconds": 1.0,
            "direction": "removed",
            "product": product,
            "catalog_selection": _catalog_selection(),
        }
    )
    assert movement is not None
    candidate = movement_candidate(movement)
    assert candidate.reason == reason
    assert candidate.catalog_selection is not None
    assert candidate.catalog_selection.model_dump(mode="json") == _catalog_selection()


# R2 19-51-23, as Gemini read it: the brand written into the name field, the
# product's words in name and variant, and the room's Total Care row matched.
_BRAND_AS_NAME = _product(
    name="LISTERINE",
    brand="LISTERINE",
    variant="TOTAL CARE",
    visible_text="LISTERINE TOTAL CARE",
)
_TOTAL_CARE = "5f910126-f90e-5737-b724-e7c6ea06ff52"


def test_a_brand_written_as_the_name_keeps_a_matched_reading_with_its_variant() -> None:
    selection = _catalog_selection(inventory_item_id=_TOTAL_CARE)
    _, movement = read_movement(
        {
            "seconds": 3.0,
            "direction": "removed",
            "product": _BRAND_AS_NAME,
            "catalog_selection": selection,
        }
    )
    assert movement is not None
    candidate = movement_candidate(movement)
    assert candidate.reason == "observed_movement"
    assert candidate.direction == "taken"
    assert candidate.quantity == 1
    # The repeated brand is dropped, never the reading; every observed word stays.
    assert candidate.product == ObservedProduct.model_validate({**_BRAND_AS_NAME, "brand": ""})
    assert candidate.catalog_selection is not None
    assert candidate.catalog_selection.model_dump(mode="json") == selection


@pytest.mark.parametrize(
    ("product", "selection"),
    [
        # A brand alone names no product, matched or not.
        (_product(name="LISTERINE", brand="LISTERINE", variant="", visible_text="LISTERINE"), None),
        (
            _product(name="LISTERINE", brand="LISTERINE", variant="", visible_text="LISTERINE"),
            _catalog_selection(inventory_item_id=_TOTAL_CARE),
        ),
        # Without a matched row nothing vouches for reading the name as the brand.
        (_BRAND_AS_NAME, None),
        (_BRAND_AS_NAME, _catalog_selection(status="uncertain", inventory_item_id=None)),
        (_BRAND_AS_NAME, _catalog_selection(status="not_on_list", inventory_item_id=None)),
    ],
)
def test_a_brand_written_as_the_name_stays_a_question_without_a_variant_and_a_match(
    product: dict[str, object], selection: dict[str, object] | None
) -> None:
    raw: dict[str, object] = {"seconds": 3.0, "direction": "removed", "product": product}
    if selection is not None:
        raw["catalog_selection"] = selection
    _, movement = read_movement(raw)
    assert movement is not None
    candidate = movement_candidate(movement)
    assert candidate.reason == "identity_incomplete"
    assert candidate.product is None


def test_a_catalog_match_never_bypasses_label_grounding() -> None:
    assert read_movement(
        {
            "seconds": 1.0,
            "direction": "removed",
            "product": _product(name="Mouthwash", visible_text="LEADER 91%"),
            "catalog_selection": _catalog_selection(),
        }
    ) == (1.0, None)


def test_policy_id_binds_the_cloud_policy_to_every_local_rule(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    config = ClipConfig()
    first = clip_policy_id(
        cloud_policy_id=POLICY, pose_model_id="pose", clip=config, pipeline={"reach": 1}
    )
    same = clip_policy_id(
        cloud_policy_id=POLICY, pose_model_id="pose", clip=config, pipeline={"reach": 1}
    )
    assert first == same
    assert first.startswith("sha256:") and len(first) == 71
    assert first != clip_policy_id(
        cloud_policy_id=POLICY,
        pose_model_id="pose",
        clip=ClipConfig(trail_s=4.0),
        pipeline={"reach": 1},
    )
    assert first != clip_policy_id(
        cloud_policy_id="sha256:" + "c" * 64,
        pose_model_id="pose",
        clip=config,
        pipeline={"reach": 1},
    )
    # Deterministic serialisation: the id survives a round trip through JSON.
    assert json.loads(json.dumps(first)) == first
    monkeypatch.setattr("procuremate_agent.inference.clip.FRAME_INTERVAL_S", 0.1)
    assert first != clip_policy_id(
        cloud_policy_id=POLICY, pose_model_id="pose", clip=config, pipeline={"reach": 1}
    )


def test_the_policy_id_changes_only_on_purpose() -> None:
    # Acceptance is keyed on this id. If this fails, the policy's fields or the
    # clip defaults changed: make sure that was meant, then update the id. A rule
    # changed only in pipeline code does not show here; bump its tag by hand.
    policy = clip_policy_id(
        cloud_policy_id=POLICY, pose_model_id="pose", clip=ClipConfig(), pipeline={"reach": 1}
    )
    assert policy == "sha256:8876006580b42adf42f351c56feebb8429401d0cfedee6d00ad6c9ebbd42887a"


def test_palm_opening_dropout_changes_the_accepted_policy_identity() -> None:
    def policy(gap_s: float) -> str:
        return clip_policy_id(
            cloud_policy_id=POLICY,
            pose_model_id="palms",
            clip=ClipConfig(),
            pipeline={"reach": asdict(replace(HANDS.reach, open_gap_s=gap_s))},
        )

    assert policy(0.0) != policy(HANDS.reach.open_gap_s)


def test_the_lens_fallback_settings_change_the_accepted_policy_identity() -> None:
    def policy(config: PipelineConfig) -> str:
        return clip_policy_id(
            cloud_policy_id=POLICY,
            pose_model_id="palms",
            clip=ClipConfig(),
            pipeline=asdict(config),
        )

    shipped = PipelineConfig()
    assert asdict(shipped)["lens_fallback"] == asdict(LensFallbackConfig())
    cheaper = replace(shipped, lens_fallback=LensFallbackConfig(hourly_reads=10))
    assert policy(shipped) != policy(cheaper)


def test_the_cloud_reply_example_parses_and_an_extra_key_does_not() -> None:
    # The recognize route's test checks its answer against this same file.
    example = Path(__file__).resolve().parents[2] / (
        "apps/web/lib/vision/__fixtures__/clip-recognition-reply.json"
    )
    reply = json.loads(example.read_text(encoding="utf-8"))
    reading = ClipRecognition.model_validate(reply)
    parsed = [read_movement(raw)[1] for raw in reading.movements]
    assert all(movement is not None for movement in parsed)
    assert [movement.direction for movement in parsed if movement is not None] == [
        "removed",
        "uncertain",
    ]
    # Strict on purpose: the route sent an extra "model" key from #839 until it
    # was removed, and every reading was refused.
    with pytest.raises(ValidationError):
        ClipRecognition.model_validate({**reply, "model": "gemini-3.8-flash-001"})


def test_the_counted_cloud_reply_example_parses_each_strict_movement() -> None:
    example = Path(__file__).resolve().parents[2] / (
        "apps/web/lib/vision/__fixtures__/clip-recognition-reply-counted.json"
    )
    reply = json.loads(example.read_text(encoding="utf-8"))
    reading = ClipRecognition.model_validate(reply)
    assert reading.movements
    for raw in reading.movements:
        _, movement = read_movement(raw)
        assert movement is not None
        assert movement.catalog_selection is not None
        assert movement.catalog_selection.status == "matched"
        assert movement.quantity_evidence is not None
    with pytest.raises(ValidationError):
        ClipRecognition.model_validate({**reply, "extra_field": True})


@pytest.mark.parametrize("count", range(1, 81))
def test_finish_releases_unsent_frames_without_changing_the_clip(count):
    recorder = ReachClipRecorder(entry_t=0, config=ClipConfig())
    for i in range(count):
        recorder.offer(BufferedFrame(t=i / 4, jpeg=bytes([i]) * (i + 1)))
    recorder.close(exit_t=count / 4)
    expected = recorder.frames()
    recorder.finish()
    assert recorder.frames() == expected
    assert recorder.retained_frames <= 32
    assert recorder.retained_bytes <= 32 * count


def test_static_palm_settings_change_the_accepted_policy_identity() -> None:
    from procuremate_agent.inference.hands import StaticPalmConfig
    from procuremate_agent.inference.pipeline import PipelineConfig

    def policy(still_s: float) -> str:
        return clip_policy_id(
            cloud_policy_id=POLICY,
            pose_model_id="palms",
            clip=ClipConfig(),
            pipeline=asdict(PipelineConfig(static_palm=StaticPalmConfig(still_s=still_s))),
        )

    assert policy(20) != policy(25)

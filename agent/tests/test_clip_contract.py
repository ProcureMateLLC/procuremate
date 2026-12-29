"""The production clip-reading contract as the Gemini evaluation reads it."""

from __future__ import annotations

import http.client
import http.server
import json
import shutil
import threading
import time
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

from procuremate_agent.inference.clip import (
    ClipRecognition,
    movement_candidate,
    read_movement,
    read_movement_with_fault,
)
from scripts import clip_contract
from scripts.clip_contract import (
    REACH_ENTRY,
    ROOM_CATALOG_CONTRACT,
    VARIANT_INDEX,
    ClipContract,
    FrozenRoomCatalog,
    GeminiClient,
    GeminiError,
    ProviderAttempt,
    ReadingMalformedError,
    SendRefused,
    VariantClipContract,
    committed_variants,
    frame_label,
    load_catalog_contract,
    load_contract,
    load_room_catalog,
    load_variant,
    parse_reading,
)

CONTRACT = load_contract()
# The prompt the evaluation was last run with. A change to the production prompt
# regenerates fixtures/camera/clip-recognition-contract.json and fails here:
# re-run the evaluation (fixtures/camera/README.md) before re-pinning, so no
# receipt describes a prompt that no longer ships.
PROMPT_SHA256 = "72b0cc1feabb481a319f5018722acd11bc9e971181a56d94309d7bf3b75489a5"
# The room-catalog prompt suffix the shipped Helper's reads add to it (room-catalog-v1,
# fixtures/camera/room-product-recognition-contract.json), pinned the same way: the
# catalog-first evaluation measures this exact text.
CATALOG_PROMPT_SHA256 = "77c27e524723cf940c7d42e8122f1951f1c0bbf9925907e2e59638d31605f28e"


def test_the_prompt_is_the_one_the_evaluation_was_run_with() -> None:
    assert CONTRACT.prompt_sha256 == PROMPT_SHA256, (
        "the production clip prompt changed: re-run scripts/evaluate_gemini_clip.py, "
        "then re-pin PROMPT_SHA256"
    )


def test_the_catalog_prompt_suffix_is_the_one_the_evaluation_measures() -> None:
    fixture = json.loads(ROOM_CATALOG_CONTRACT.read_text(encoding="utf-8"))
    extension = load_catalog_contract(
        FrozenRoomCatalog.model_validate(fixture["examples"][0]["catalog"]), baseline=CONTRACT
    )
    assert extension.prompt_suffix_sha256 == CATALOG_PROMPT_SHA256, (
        "the production room-catalog prompt suffix changed: re-run "
        "scripts/evaluate_gemini_clip.py with --room-catalog, then re-pin CATALOG_PROMPT_SHA256"
    )
    # The request carries the suffix after the baseline prompt, and the catalog after it.
    body = extension.request(fixture["examples"][0]["frames"], model=fixture["model"])
    sent = body["messages"][0]["content"][0]["text"]
    assert sent.startswith(CONTRACT.prompt + extension.prompt_suffix)


def test_a_request_is_built_exactly_as_the_route_builds_it() -> None:
    example = CONTRACT.example
    assert CONTRACT.request(example["frames"], model=CONTRACT.model) == example["request"]
    # The watched area is outlined on every clip, and the prompt says so.
    assert "The storage area is outlined in green." in CONTRACT.prompt


# --- Eval-only variants (PR-7): production plus one change, never sent by production ---

VARIANTS = list(committed_variants())
# Any reach window: the hint names it in the frames' clock.
WINDOW = {"entry_s": 2.0, "exit_s": 4.25}


def test_the_committed_variants_are_the_plans_in_its_order() -> None:
    # D22: the mirror rule, the reach-window hint, then medium and high reasoning effort
    # (WS4-D6). No media_resolution: the R0 probe (2026-10-10) got HTTP 400 for it.
    assert VARIANTS == [
        "mirror-rule",
        "reach-window-hint",
        "reasoning-effort-medium",
        "reasoning-effort-high",
    ]
    for order, name in enumerate(VARIANTS, start=1):
        fixture = json.loads((VARIANT_INDEX.parent / f"{name}.json").read_text(encoding="utf-8"))
        assert fixture["variant"]["name"] == name and fixture["variant"]["order"] == order


@pytest.mark.parametrize("name", VARIANTS)
def test_a_variant_request_is_built_exactly_as_the_web_builds_it(name: str) -> None:
    variant = load_variant(name)
    example = variant.example
    assert isinstance(variant, VariantClipContract) and variant.variant == name
    bound = variant.with_reach(example["reach"])
    assert bound.request(example["frames"], model=variant.model) == example["request"]
    # The policy hashes the variant's wording, never the window one clip was read with.
    assert variant.policy_id(variant.model, example["sampling"]) == example["policy_id"]
    assert bound.policy_id(variant.model, example["sampling"]) == example["policy_id"]
    assert variant.model_id(variant.model) == CONTRACT.example["model_id"]
    assert example["policy_id"] != CONTRACT.example["policy_id"]
    for same in (
        "contract",
        "endpoint",
        "model",
        "timeout_s",
        "schema_name",
        "response_schema",
        "max_frames",
        "max_frame_b64_chars",
    ):
        assert getattr(variant, same) == getattr(CONTRACT, same), same
    assert set(variant.generation) == set(CONTRACT.generation)
    assert "media_resolution" not in json.dumps(example["request"])


def test_each_variant_changes_production_in_its_one_named_way() -> None:
    mirror, hinted, medium, high = (load_variant(name) for name in VARIANTS)
    assert mirror.generation == CONTRACT.generation and "reflection" in mirror.prompt
    assert hinted.generation == CONTRACT.generation and REACH_ENTRY in hinted.prompt
    # Both effort arms read with max_tokens 32768, so thinking is never cut off at 8192.
    for effort, said in ((medium, "medium"), (high, "high")):
        assert effort.prompt == CONTRACT.prompt
        assert effort.generation == {
            **CONTRACT.generation,
            "reasoning_effort": said,
            "max_tokens": 32768,
        }
        assert effort.max_tokens == 32768
    assert CONTRACT.generation["max_tokens"] == CONTRACT.max_tokens == 8192
    for ceiling in (None, 0, True, "8192"):
        with pytest.raises(ValueError, match="max_tokens is not a whole number"):
            _ = replace(
                CONTRACT, generation={**CONTRACT.generation, "max_tokens": ceiling}
            ).max_tokens
    # A prompt variant is production's prompt with lines added and none taken away.
    production = CONTRACT.prompt.splitlines()
    for variant in (mirror, hinted):
        lines = variant.prompt.splitlines()
        added = [line for line in lines if line not in production]
        assert added and [line for line in lines if line not in added] == production


def test_the_reach_window_hint_names_each_clips_window_and_needs_one() -> None:
    hinted = load_variant("reach-window-hint")
    frames = hinted.example["frames"]
    with pytest.raises(ValueError, match="reach window"):
        hinted.request(frames, model=hinted.model)
    body = hinted.with_reach(WINDOW).request(frames, model=hinted.model)
    text = body["messages"][0]["content"][0]["text"]
    assert "from t=2.0s to t=4.3s." in text and "{reach_" not in text
    sampling = hinted.example["sampling"]
    assert (
        hinted.with_reach(WINDOW).policy_id(hinted.model, sampling) == (hinted.example["policy_id"])
    )
    for name in ("mirror-rule", "reasoning-effort-medium", "reasoning-effort-high"):
        variant = load_variant(name)
        assert variant.with_reach(WINDOW).request(frames, model=variant.model) == (
            variant.request(frames, model=variant.model)
        )


def test_a_variant_extends_the_room_catalog_request_as_production_does() -> None:
    fixture = _catalog_fixture()
    example = fixture["examples"][0]
    catalog = FrozenRoomCatalog.model_validate(example["catalog"])
    hinted = load_variant("reach-window-hint").with_reach(WINDOW)
    extension = load_catalog_contract(catalog, baseline=hinted)
    sent = extension.request(example["frames"], model=fixture["model"])
    baseline = hinted.request(example["frames"], model=fixture["model"])
    text = sent["messages"][0]["content"][0]["text"]
    assert text.startswith(baseline["messages"][0]["content"][0]["text"] + extension.prompt_suffix)
    production = load_catalog_contract(catalog, baseline=CONTRACT)
    assert production.policy_id(fixture["model"], example["sampling"]) == example["policy_id"]
    assert extension.policy_id(fixture["model"], example["sampling"]) != example["policy_id"]


def test_only_a_committed_variant_loads(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="not a committed prompt variant.*mirror-rule"):
        load_variant("media-resolution-medium")
    with pytest.raises(ValueError, match="not a committed prompt variant"):
        load_variant("../clip-recognition-contract")
    folder = tmp_path / "variants"
    shutil.copytree(VARIANT_INDEX.parent, folder)
    index = folder / "index.json"
    # A fixture edited by hand is not the one the index commits.
    edited = folder / "mirror-rule.json"
    edited.write_text(
        edited.read_text(encoding="utf-8").replace("shiny", "polished"), encoding="utf-8"
    )
    with pytest.raises(ValueError, match="not the committed mirror-rule"):
        load_variant("mirror-rule", index=index)
    # A file dropped beside them is not committed at all.
    shutil.copyfile(folder / "reasoning-effort-medium.json", folder / "stray.json")
    with pytest.raises(ValueError, match="not a committed prompt variant"):
        load_variant("stray", index=index)
    # A CRLF checkout of a committed fixture is still that fixture.
    medium = folder / "reasoning-effort-medium.json"
    medium.write_bytes(medium.read_bytes().replace(b"\n", b"\r\n"))
    assert load_variant("reasoning-effort-medium", index=index).fixture_sha256 == (
        load_variant("reasoning-effort-medium").fixture_sha256
    )


def test_a_variant_is_read_from_the_file_its_index_entry_records(tmp_path: Path) -> None:
    folder = tmp_path / "variants"
    shutil.copytree(VARIANT_INDEX.parent, folder)
    index = folder / "index.json"
    raw = json.loads(index.read_text(encoding="utf-8"))
    assert [entry["fixture"] for entry in raw["variants"]] == [f"{name}.json" for name in VARIANTS]
    # An entry that records another file, a path out of the folder, or none at all is
    # refused for every variant: the index is wrong, so nothing it lists is read.
    for fixture in ("reach-window-hint.json", "../clip-recognition-contract.json", None):
        entry = {key: value for key, value in raw["variants"][0].items() if key != "fixture"}
        if fixture is not None:
            entry["fixture"] = fixture
        index.write_text(
            json.dumps({**raw, "variants": [entry, *raw["variants"][1:]]}), encoding="utf-8"
        )
        for name in ("mirror-rule", "reasoning-effort-medium"):
            with pytest.raises(ValueError, match="for mirror-rule: .* own file, mirror-rule.json"):
                load_variant(name, index=index)


def test_production_still_loads_as_the_plain_contract() -> None:
    assert type(load_contract()) is ClipContract


def test_the_answer_carries_the_identities_the_route_stamps() -> None:
    example = CONTRACT.example
    assert CONTRACT.model_id(CONTRACT.model) == example["model_id"]
    assert CONTRACT.policy_id(CONTRACT.model, example["sampling"]) == example["policy_id"]
    # An integral float is written as JavaScript writes it, so 1.0 s is 1 s.
    integral = {**example["sampling"], "every_s": 1}
    assert CONTRACT.policy_id(CONTRACT.model, {**integral, "every_s": 1.0}) == (
        CONTRACT.policy_id(CONTRACT.model, integral)
    )
    assert CONTRACT.policy_id("another-model", example["sampling"]) != example["policy_id"]


def _catalog_fixture() -> dict[str, Any]:
    value: dict[str, Any] = json.loads(ROOM_CATALOG_CONTRACT.read_text(encoding="utf-8"))
    return value


@pytest.mark.parametrize("example_index", [0, 1])
def test_frozen_catalog_request_and_policy_match_the_production_extension(
    example_index: int,
) -> None:
    fixture = _catalog_fixture()
    example = fixture["examples"][example_index]
    # User JSON key order must not change what Zod's ordered output sends or hashes.
    raw = dict(reversed(list(example["catalog"].items())))
    raw["items"] = [dict(reversed(list(item.items()))) for item in raw["items"]]
    catalog = FrozenRoomCatalog.model_validate(raw)
    extension = load_catalog_contract(catalog, baseline=CONTRACT)
    assert extension.request(example["frames"], model=fixture["model"]) == example["request"]
    assert extension.policy_id(fixture["model"], example["sampling"]) == example["policy_id"]
    assert extension.model_id(fixture["model"]) == example["model_id"]
    assert list(catalog.wire()) == list(example["catalog"])
    assert catalog.sha256 == FrozenRoomCatalog.model_validate(example["catalog"]).sha256
    # The original production request remains untouched.
    assert (
        CONTRACT.request(CONTRACT.example["frames"], model=CONTRACT.model)
        == (CONTRACT.example["request"])
    )


def test_catalog_parsing_matches_production_without_rewriting_observations() -> None:
    fixture = _catalog_fixture()
    catalog = FrozenRoomCatalog.model_validate(fixture["examples"][0]["catalog"])
    contract = load_catalog_contract(catalog)
    for case in fixture["replies"]:
        assert contract.parse_reading(case["text"]) == case["answer"]["movements"]
    observed = json.loads(fixture["replies"][0]["text"])
    observed["movements"][0]["product"]["visible_text"] = "unreadable image"
    # Structural route validation precedes the Helper's separate label-grounding check.
    [reading] = contract.parse_reading(json.dumps(observed))
    assert reading["product"]["visible_text"] == "unreadable image"
    assert reading["product"]["name"] == "Cough Syrup"
    assert read_movement(reading)[1] is None


def _contract_fixture() -> dict[str, Any]:
    value: dict[str, Any] = json.loads(
        (ROOM_CATALOG_CONTRACT.with_name("clip-recognition-contract.json")).read_text(
            encoding="utf-8"
        )
    )
    return value


def _salvaged(answer: dict[str, Any]) -> list[int]:
    return [entry["index"] for entry in answer["salvaged"]]


def test_both_contracts_record_replies_with_broken_movements_the_route_keeps() -> None:
    # Production, 2026-10-12: a name Gemini left empty voided a whole reading and
    # the valid take beside it. The generated fixtures must hold that shape.
    for fixture in (_contract_fixture(), _catalog_fixture()):
        kept = [_salvaged(case["answer"]) for case in fixture["replies"]]
        assert [1] in kept and [0] in kept
        assert fixture["refusals"]


def test_parsing_matches_production_and_keeps_movements_beside_a_broken_one() -> None:
    fixture = _contract_fixture()
    for case in fixture["replies"]:
        assert parse_reading(case["text"]) == case["answer"]["movements"]
        assert CONTRACT.parse_reading(case["text"]) == case["answer"]["movements"]
    for text in fixture["refusals"]:
        with pytest.raises(ReadingMalformedError):
            parse_reading(text)


def test_catalog_refusals_match_production() -> None:
    fixture = _catalog_fixture()
    contract = load_catalog_contract(
        FrozenRoomCatalog.model_validate(fixture["examples"][0]["catalog"])
    )
    for text in fixture["refusals"]:
        with pytest.raises(ReadingMalformedError):
            contract.parse_reading(text)


def test_a_kept_broken_movement_is_a_question_to_the_installed_helper() -> None:
    # What the shipped Helper (0.3.x) does with the route's answer: each movement
    # validates on its own, a kept broken one reads as an unreadable label (a
    # question for a person, cause movement_unreadable), never a change.
    example = CONTRACT.example
    for fixture in (_contract_fixture(), _catalog_fixture()):
        for case in fixture["replies"]:
            answer = case["answer"]
            reading = ClipRecognition.model_validate(
                {
                    "movements": answer["movements"],
                    "model_id": example["model_id"],
                    "policy_id": example["policy_id"],
                }
            )
            for index, raw in enumerate(reading.movements):
                seconds, movement, fault = read_movement_with_fault(raw)
                assert fault is None and movement is not None and seconds == raw["seconds"]
                if index in _salvaged(answer):
                    assert movement.product is None
                    assert movement_candidate(movement).reason == "identity_unreadable"
                    selection = movement.catalog_selection
                    assert selection is None or selection.status == "uncertain"


def test_catalog_choices_are_grounded_exactly_as_the_route_grounds_them() -> None:
    # Near-twin rows (Total Care and Total Care Alcohol Free, 91% and 70%, a size
    # pair): the route turns a choice its reading's own words do not support into
    # uncertain, and the replica must give the generated answers, demotions included.
    fixture = _catalog_fixture()
    assert fixture["selection_rule"] == "grounded-v1"
    grounding = fixture["grounding"]
    contract = load_catalog_contract(FrozenRoomCatalog.model_validate(grounding["catalog"]))
    statuses = []
    for case in grounding["replies"]:
        movements = contract.parse_reading(case["text"])
        assert movements == case["answer"]["movements"]
        statuses.append(movements[0]["catalog_selection"]["status"])
    # Both outcomes are exercised, so neither side can pass by never demoting.
    assert "matched" in statuses and "uncertain" in statuses
    assert statuses.count("uncertain") == sum(
        case["answer"]["demoted"] for case in grounding["replies"]
    )


def test_the_selection_rule_is_part_of_the_catalog_policy() -> None:
    fixture = _catalog_fixture()
    catalog = FrozenRoomCatalog.model_validate(fixture["examples"][0]["catalog"])
    contract = load_catalog_contract(catalog)
    assert contract.selection_rule == fixture["selection_rule"]
    with pytest.raises(ValueError, match="selection rule"):
        replace(contract, selection_rule="grounded-v0")


@pytest.mark.parametrize("status", ["matched", "not_on_list", "uncertain"])
def test_truncated_catalog_always_stamps_uncertain_selection(status: str) -> None:
    fixture = _catalog_fixture()
    raw = {**fixture["examples"][0]["catalog"], "truncated": True, "items": []}
    contract = load_catalog_contract(FrozenRoomCatalog.model_validate(raw))
    observed = json.loads(fixture["replies"][0]["text"])
    observed["movements"][0]["selection"] = {
        "status": status,
        "inventory_item_id": (
            fixture["examples"][0]["catalog"]["items"][0]["inventory_item_id"]
            if status == "matched"
            else None
        ),
    }
    [reading] = contract.parse_reading(json.dumps(observed))
    assert reading["catalog_selection"]["status"] == "uncertain"
    assert reading["catalog_selection"]["inventory_item_id"] is None


@pytest.mark.parametrize(
    "change",
    [
        {"contract": "unversioned"},
        {"snapshot_id": "hash"},
        {"room_id": "not-a-uuid"},
        {"truncated": 1},
        {"items": None},
        {"extra": "field"},
        {"truncated": True},
    ],
)
def test_frozen_catalog_refuses_invalid_snapshot_fields(change: dict[str, Any]) -> None:
    raw = {**_catalog_fixture()["examples"][0]["catalog"], **change}
    with pytest.raises(ValueError):
        FrozenRoomCatalog.model_validate(raw)


def test_frozen_catalog_refuses_duplicate_ids_oversized_values_and_mutation() -> None:
    raw = _catalog_fixture()["examples"][0]["catalog"]
    item = raw["items"][0]
    for items in (
        [item, item],
        [item] * 101,
        [{**item, "display_name": "x" * 501}],
        [{**item, "brand": "😀" * 101}],
        [{**item, "canonical_item_id": False}],
    ):
        with pytest.raises(ValueError):
            FrozenRoomCatalog.model_validate({**raw, "items": items})
    frozen = FrozenRoomCatalog.model_validate(raw)
    with pytest.raises(ValueError):
        frozen.truncated = True
    raw["items"][0]["display_name"] = "later mutable input"
    assert frozen.wire()["items"][0]["display_name"] != "later mutable input"


@pytest.mark.parametrize(
    "text", ['{"truncated":NaN}', '{"items":Infinity}', '{"items":[],"items":[]}']
)
def test_frozen_catalog_file_rejects_nonfinite_or_duplicate_json_keys(
    tmp_path: Path, text: str
) -> None:
    path = tmp_path / "catalog.json"
    path.write_text(text, encoding="utf-8")
    with pytest.raises(ValueError):
        load_room_catalog(path)


@pytest.mark.parametrize(
    "selection",
    [
        {"status": "matched", "inventory_item_id": None},
        {"status": "uncertain", "inventory_item_id": "22222222-2222-4222-8222-222222222222"},
        {"status": "not_on_list", "inventory_item_id": None, "extra": True},
        {"status": "guessed", "inventory_item_id": None},
        {"status": "matched", "inventory_item_id": "not-a-uuid"},
    ],
)
def test_an_invalid_selection_is_kept_only_as_a_question(selection: dict[str, Any]) -> None:
    # The route keeps the movement's moment and nothing else it said: no product,
    # no choice. The helper asks a person; clip-reading-v3 refused the reply whole.
    fixture = _catalog_fixture()
    contract = load_catalog_contract(
        FrozenRoomCatalog.model_validate(fixture["examples"][0]["catalog"])
    )
    observed = json.loads(fixture["replies"][0]["text"])
    observed["movements"][0]["selection"] = selection
    [reading] = contract.parse_reading(json.dumps(observed))
    assert reading["product"] is None
    assert reading["catalog_selection"]["status"] == "uncertain"
    assert reading["catalog_selection"]["inventory_item_id"] is None
    assert (reading["seconds"], reading["direction"]) == (
        observed["movements"][0]["seconds"],
        observed["movements"][0]["direction"],
    )
    # Without a direction as well, nothing can be asked about: the reply is refused.
    observed["movements"][0]["direction"] = "sideways"
    with pytest.raises(ReadingMalformedError):
        contract.parse_reading(json.dumps(observed))


@pytest.mark.parametrize(
    ("t", "label"),
    [
        (0, "t=0.0s"),
        # Exact ties: toFixed rounds half up where Python's format rounds to even.
        (0.25, "t=0.3s"),
        (0.75, "t=0.8s"),
        (1.25, "t=1.3s"),
        # Just below a tie as a binary double.
        (0.35, "t=0.3s"),
        (2.45, "t=2.5s"),
        (28_800, "t=28800.0s"),
    ],
)
def test_frame_times_are_written_as_javascript_writes_them(t: float, label: str) -> None:
    assert frame_label(t) == label


@pytest.mark.parametrize(
    "text",
    [
        "not json",
        "NaN",
        json.dumps([]),
        json.dumps({"movements": [], "model": "extra"}),
        json.dumps({"movements": {}}),
        '{"movements": [{"seconds": NaN}]}',
    ],
)
def test_a_reply_outside_the_reading_contract_is_refused(text: str) -> None:
    with pytest.raises(ReadingMalformedError):
        parse_reading(text)


def test_an_integral_float_reaches_the_helper_as_the_route_writes_it() -> None:
    # JSON.parse then JSON.stringify: 1.0 arrives at the helper as 1.
    product = {
        "name": "Total Care",
        "brand": "Listerine",
        "variant": "",
        "size": "",
        "package_type": "bottle",
        "visible_text": "LISTERINE TOTAL CARE",
        "identity_readable": True,
        "quantity": 1.0,
    }
    text = json.dumps({"movements": [{"seconds": 3.0, "direction": "removed", "product": product}]})
    [movement] = parse_reading(text)
    assert movement["seconds"] == 3 and type(movement["seconds"]) is int
    assert movement["product"]["quantity"] == 1 and type(movement["product"]["quantity"]) is int
    example = CONTRACT.example
    reading = ClipRecognition.model_validate(
        {
            "movements": [movement, {"seconds": 0.5, "direction": "uncertain", "product": None}],
            "model_id": example["model_id"],
            "policy_id": example["policy_id"],
        }
    )
    seconds, parsed = read_movement(reading.movements[0])
    assert seconds == 3.0
    assert parsed is not None and parsed.product is not None
    assert parsed.product.quantity == 1
    assert read_movement(reading.movements[1])[0] == 0.5


def _answer(
    content: str,
    finish: str = "stop",
    model: str = "gemini-3.8-flash-001",
    **message: object,
) -> bytes:
    return json.dumps(
        {
            "model": model,
            "choices": [{"finish_reason": finish, "message": {"content": content, **message}}],
            "usage": {"prompt_tokens": 1200, "completion_tokens": 40},
        }
    ).encode()


class _Post:
    def __init__(
        self, *answers: tuple[int, bytes] | Exception, clock: list[float] | None = None
    ) -> None:
        self.answers = list(answers)
        self.calls: list[tuple[str, dict[str, str], bytes]] = []
        #: Seconds each send takes, on a fake clock the client reads.
        self.clock = clock
        self.takes_s = 0.0

    def __call__(
        self, url: str, headers: dict[str, str], body: bytes, timeout_s: float
    ) -> tuple[int, bytes]:
        self.calls.append((url, headers, body))
        if self.clock is not None:
            self.clock[0] += self.takes_s
        answer = self.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return answer


def _client(post: _Post) -> GeminiClient:
    clock = post.clock
    if clock is None:
        return GeminiClient(CONTRACT, api_key="test-key", post=post, sleep=lambda _s: None)
    return GeminiClient(
        CONTRACT, api_key="test-key", post=post, sleep=lambda _s: None, monotonic=lambda: clock[0]
    )


def test_the_client_retries_a_transient_answer_and_counts_every_upload() -> None:
    post = _Post((503, b"busy"), (200, _answer('{"movements":[]}')))
    client = _client(post)
    body = CONTRACT.request(CONTRACT.example["frames"], model=CONTRACT.model)
    reply = client.complete(body)
    assert reply.text == '{"movements":[]}'
    assert reply.model == "gemini-3.8-flash-001"
    assert (reply.input_tokens, reply.output_tokens) == (1200, 40)
    assert len(post.calls) == 2
    url, headers, sent = post.calls[0]
    assert url == CONTRACT.endpoint
    assert headers["Authorization"] == "Bearer test-key"
    assert json.loads(sent) == body
    # Four frames, sent twice: both attempts left the machine.
    assert client.images_uploaded == 8
    assert [attempt.outcome for attempt in client.attempts] == ["retryable_http_error", "success"]
    assert [attempt.status for attempt in client.attempts] == [503, 200]
    assert client.attempts[0].input_tokens is None
    assert client.attempts[1].input_tokens == 1200


@pytest.mark.parametrize(
    "answer",
    [
        (400, b'{"error":{"message":"bad"}}'),
        (200, _answer('{"movements":[]}', finish="length")),
        (200, b"[]"),
        # JavaScript reads an empty list as true: client.ts refuses this reply.
        (200, _answer('{"movements":[]}', tool_calls=[])),
    ],
)
def test_a_refusal_or_a_reply_cut_short_is_not_a_reading(answer: tuple[int, bytes]) -> None:
    post = _Post(answer)
    with pytest.raises(GeminiError):
        _client(post).complete(CONTRACT.request(CONTRACT.example["frames"], model="m"))
    assert len(post.calls) == 1


def test_an_empty_tool_calls_field_javascript_reads_as_false_is_still_a_reading() -> None:
    post = _Post((200, _answer('{"movements":[]}', tool_calls=None)))
    reply = _client(post).complete(CONTRACT.request(CONTRACT.example["frames"], model="m"))
    assert reply.text == '{"movements":[]}'


def test_a_request_broken_off_before_any_answer_is_sent_again() -> None:
    post = _Post(http.client.IncompleteRead(b"{"), (200, _answer('{"movements":[]}')))
    reply = _client(post).complete(CONTRACT.request(CONTRACT.example["frames"], model="m"))
    assert reply.text == '{"movements":[]}'
    assert len(post.calls) == 2


@pytest.mark.parametrize("timed_out", [False, True], ids=["dropped", "socket_timeout"])
@pytest.mark.parametrize("late", [False, True], ids=["in_time", "past_deadline"])
def test_a_200_cut_off_mid_body_is_unusable_and_never_sent_again(
    timed_out: bool, late: bool
) -> None:
    # client.ts: a 200 whose body read fails is final (422 body_cut_off), deadline or not.
    post = _Post(
        clip_contract.ReplyCutOff(200, timed_out=timed_out),
        (200, _answer('{"movements":[]}')),
        clock=[0.0],
    )
    post.takes_s = CONTRACT.timeout_s + 1 if late else 0.5
    client = _client(post)
    with pytest.raises(GeminiError, match="^gemini reply was cut off before it was read$") as cut:
        client.complete(CONTRACT.request(CONTRACT.example["frames"], model="m"))
    assert isinstance(cut.value, clip_contract.GeminiUnusableReplyError)
    assert cut.value.reason == "body_cut_off"
    assert len(post.calls) == 1
    [attempt] = client.attempts
    assert attempt.status == 200
    assert attempt.outcome == ("timeout" if timed_out else "transport_error")
    # Billed, but no usage arrived: a spend ledger keeps it charged at its reserve.
    assert (attempt.input_tokens, attempt.output_tokens, attempt.model) == (None, None, None)


@pytest.mark.parametrize("status", [403, 503])
@pytest.mark.parametrize("timed_out", [False, True], ids=["dropped", "socket_timeout"])
def test_another_status_cut_off_mid_body_is_a_network_failure_sent_again(
    status: int, timed_out: bool
) -> None:
    post = _Post(
        clip_contract.ReplyCutOff(status, timed_out=timed_out),
        (200, _answer('{"movements":[]}')),
    )
    client = _client(post)
    reply = client.complete(CONTRACT.request(CONTRACT.example["frames"], model="m"))
    assert reply.text == '{"movements":[]}'
    assert len(post.calls) == 2
    assert [attempt.status for attempt in client.attempts] == [status, 200]
    assert client.attempts[0].outcome == ("timeout" if timed_out else "transport_error")


def test_another_status_cut_off_every_send_stays_unavailable() -> None:
    post = _Post(*[clip_contract.ReplyCutOff(503, timed_out=False)] * 3)
    with pytest.raises(GeminiError, match="^gemini request did not complete$") as caught:
        _client(post).complete(CONTRACT.request(CONTRACT.example["frames"], model="m"))
    assert type(caught.value) is GeminiError
    assert len(post.calls) == 3


class _Answering(http.server.BaseHTTPRequestHandler):
    """Answers ``status`` with ``body``, declaring ``length`` bytes (``None``: chunked).

    A body shorter than it declares, or a chunked one that stops, is a cut-off reply.
    """

    protocol_version = "HTTP/1.1"
    status = 200
    body = b'{"choices":'
    length: int | None = 100
    #: Seconds to hold the connection open after the body, before closing it.
    stall_s = 0.0

    def do_POST(self) -> None:
        self.rfile.read(int(self.headers["Content-Length"]))
        self.send_response(self.status)
        self.send_header("Content-Type", "application/json")
        if self.length is None:
            self.send_header("Transfer-Encoding", "chunked")
        else:
            self.send_header("Content-Length", str(self.length))
        self.send_header("Connection", "close")
        self.end_headers()
        if self.length is None:
            self.wfile.write(b"%x\r\n%s" % (len(self.body) + 50, self.body))
        else:
            self.wfile.write(self.body)
        self.wfile.flush()
        time.sleep(self.stall_s)
        self.close_connection = True

    def log_message(self, format: str, *args: object) -> None:
        pass


def _http_post(**answer: object) -> tuple[int, bytes]:
    """``http_post`` against a loopback server answering as ``answer`` sets."""
    handler = type("Handler", (_Answering,), answer)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
    thread.start()
    try:
        url = f"http://127.0.0.1:{server.server_address[1]}/"
        return clip_contract.http_post(url, {"Content-Type": "application/json"}, b"{}", 0.25)
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


@pytest.mark.parametrize(
    ("answer", "timed_out"),
    [
        ({}, False),
        ({"stall_s": 1.0}, True),
        ({"length": None}, False),
        ({"status": 503}, False),
    ],
    ids=["200_dropped", "200_stalled", "200_chunked_dropped", "503_dropped"],
)
def test_http_post_raises_reply_cut_off_with_the_status_that_arrived(
    answer: dict[str, object], timed_out: bool
) -> None:
    with pytest.raises(clip_contract.ReplyCutOff) as caught:
        _http_post(**answer)
    assert (caught.value.status, caught.value.timed_out) == (answer.get("status", 200), timed_out)


def test_http_post_returns_a_whole_body_and_an_oversize_one_for_the_client_to_judge() -> None:
    whole = _answer('{"movements":[]}')
    assert _http_post(body=whole, length=len(whole)) == (200, whole)
    assert _http_post(status=403, body=b"refused", length=7) == (403, b"refused")
    # Past the limit the client stops reading: too large, never cut off.
    oversize = b"x" * (1024 * 1024 + 10)
    status, raw = _http_post(body=oversize, length=len(oversize))
    assert (status, len(raw)) == (200, 1024 * 1024 + 1)


def test_a_reply_after_the_whole_call_deadline_is_unusable_late() -> None:
    # Each socket operation stayed within urllib's timeout, the call did not.
    post = _Post((200, _answer('{"movements":[]}')), clock=[0.0])
    post.takes_s = CONTRACT.timeout_s + 1
    client = _client(post)
    with pytest.raises(GeminiError, match="arrived after the deadline") as caught:
        client.complete(CONTRACT.request(CONTRACT.example["frames"], model="m"))
    assert isinstance(caught.value, clip_contract.GeminiUnusableReplyError)
    assert caught.value.reason == "late"
    assert len(post.calls) == 1
    [attempt] = client.attempts
    assert attempt.outcome == "deadline_exceeded"
    assert attempt.status == 200
    assert attempt.elapsed_s == CONTRACT.timeout_s + 1
    assert (attempt.input_tokens, attempt.output_tokens) == (1200, 40)


@pytest.mark.parametrize(
    ("raw", "late", "reason", "outcome", "tokens"),
    [
        (_answer("{}", finish="length"), False, "stopped_early", "invalid_response", (1200, 40)),
        (_answer("{}", finish="length"), True, "stopped_early", "invalid_response", (1200, 40)),
        (b"x" * (1024 * 1024 + 1), True, "too_large", "response_too_large", (None, None)),
        (b"not json", True, "unreadable", "invalid_response", (None, None)),
        (b"{}", True, "no_text", "invalid_response", (None, None)),
        (_answer("{}", tool_calls=[]), True, "no_text", "invalid_response", (1200, 40)),
    ],
    ids=["stopped", "late_stopped", "late_oversize", "late_unreadable", "no_choice", "no_text"],
)
def test_unusable_200_replies_are_classified_before_the_deadline_without_retry(
    raw: bytes, late: bool, reason: str, outcome: str, tokens: tuple[int | None, int | None]
) -> None:
    post = _Post((200, raw), clock=[0.0])
    post.takes_s = CONTRACT.timeout_s + 1 if late else 0.5
    client = _client(post)
    with pytest.raises(GeminiError) as caught:
        client.complete(CONTRACT.request(CONTRACT.example["frames"], model="m"))
    assert isinstance(caught.value, clip_contract.GeminiUnusableReplyError)
    assert caught.value.reason == reason
    assert len(post.calls) == 1
    [attempt] = client.attempts
    assert attempt.outcome == outcome
    assert attempt.status == 200
    assert (attempt.input_tokens, attempt.output_tokens) == tokens


@pytest.mark.parametrize("status", range(400, 405))
def test_provider_refusals_are_not_retried(status: int) -> None:
    post = _Post((status, _answer("{}")))
    client = _client(post)
    with pytest.raises(GeminiError, match=rf"^gemini refused the request \({status}\)$") as caught:
        client.complete(CONTRACT.request(CONTRACT.example["frames"], model="m"))
    assert isinstance(caught.value, clip_contract.GeminiRefusedError)
    assert caught.value.status == status
    assert len(post.calls) == 1
    [attempt] = client.attempts
    assert attempt.outcome == "http_error"
    assert attempt.status == status
    assert (attempt.input_tokens, attempt.output_tokens) == (1200, 40)


def test_a_405_is_unavailable_rather_than_a_provider_refusal() -> None:
    post = _Post((405, b"method not allowed"))
    client = _client(post)
    with pytest.raises(GeminiError, match="^gemini answered 405$") as caught:
        client.complete(CONTRACT.request(CONTRACT.example["frames"], model="m"))
    assert not isinstance(caught.value, clip_contract.GeminiRefusedError)
    assert len(post.calls) == 1
    assert client.attempts[0].outcome == "http_error"


def test_retryable_statuses_stop_after_three_attempts() -> None:
    post = _Post(*[(503, b"busy")] * 3)
    client = _client(post)
    with pytest.raises(GeminiError, match="^gemini answered 503$"):
        client.complete(CONTRACT.request(CONTRACT.example["frames"], model="m"))
    assert len(post.calls) == 3
    assert [attempt.outcome for attempt in client.attempts] == ["retryable_http_error"] * 3


def test_an_oversize_non_200_reply_is_judged_only_by_status() -> None:
    post = _Post((503, b"x" * (1024 * 1024 + 1)), (200, _answer("{}")))
    client = _client(post)
    assert client.complete(CONTRACT.request(CONTRACT.example["frames"], model="m")).text == "{}"
    assert len(post.calls) == 2
    assert [attempt.outcome for attempt in client.attempts] == ["retryable_http_error", "success"]
    assert client.attempts[0].input_tokens is None


@pytest.mark.parametrize("status", [403, 503])
def test_a_non_200_after_the_deadline_stays_unavailable(status: int) -> None:
    post = _Post((status, _answer("{}")), clock=[0.0])
    post.takes_s = CONTRACT.timeout_s + 1
    client = _client(post)
    with pytest.raises(GeminiError, match="^gemini request timed out$") as caught:
        client.complete(CONTRACT.request(CONTRACT.example["frames"], model="m"))
    assert type(caught.value) is GeminiError
    assert len(post.calls) == 1
    [attempt] = client.attempts
    assert attempt.outcome == "deadline_exceeded"
    assert attempt.status == status
    assert (attempt.input_tokens, attempt.output_tokens) == (1200, 40)


@pytest.mark.parametrize("status", [200, 403, 503])
def test_a_reply_at_the_exact_deadline_is_late_as_in_production(status: int) -> None:
    post = _Post((status, _answer("{}")), clock=[0.0])
    post.takes_s = CONTRACT.timeout_s
    client = _client(post)
    message = "arrived after the deadline" if status == 200 else "timed out"
    with pytest.raises(GeminiError, match=message) as caught:
        client.complete(CONTRACT.request(CONTRACT.example["frames"], model="m"))
    if status == 200:
        assert isinstance(caught.value, clip_contract.GeminiUnusableReplyError)
        assert caught.value.reason == "late"
    else:
        assert type(caught.value) is GeminiError
    assert len(post.calls) == 1
    [attempt] = client.attempts
    assert attempt.outcome == "deadline_exceeded"
    assert attempt.status == status
    assert attempt.elapsed_s == CONTRACT.timeout_s
    assert (attempt.input_tokens, attempt.output_tokens) == (1200, 40)


@pytest.mark.parametrize(
    ("status", "raw", "recorded"),
    [
        (200, _answer('{"movements":[]}'), "stop"),
        (200, _answer('{"movements":[]}', finish="length"), "length"),
        (200, _answer('{"movements":[]}', finish="MAX TOKENS! private"), "other"),
        (200, _answer('{"movements":[]}', finish=None), None),
        (200, b"not json", None),
        (400, _answer("{}", finish="length"), None),  # a refusal generated nothing
    ],
)
def test_each_attempt_records_how_its_200_ended_as_a_short_code(
    status: int, raw: bytes, recorded: str | None
) -> None:
    client = _client(_Post((status, raw)))
    try:
        client.complete(CONTRACT.request(CONTRACT.example["frames"], model="m"))
    except GeminiError:
        pass
    [attempt] = client.attempts
    assert attempt.finish_reason == recorded
    assert "private" not in repr(attempt)


@pytest.mark.parametrize(
    ("status", "raw", "outcome", "tokens"),
    [
        (200, _answer("private-content", finish="length"), "invalid_response", (1200, 40)),
        (200, _answer("private-content", tool_calls=[]), "invalid_response", (1200, 40)),
        (400, _answer("private-content"), "http_error", (1200, 40)),
        (200, b"private-content", "invalid_response", (None, None)),
        (200, b"x" * (1024 * 1024 + 1), "response_too_large", (None, None)),
    ],
    ids=["cut_short", "tool_calls", "http_error", "unreadable", "too_large"],
)
def test_failed_response_metrics_retain_billed_usage_without_private_content(
    status: int, raw: bytes, outcome: str, tokens: tuple[int | None, int | None]
) -> None:
    post = _Post((status, raw), clock=[0.0])
    post.takes_s = 0.5
    client = _client(post)
    with pytest.raises(GeminiError):
        client.complete(CONTRACT.request(CONTRACT.example["frames"], model="m"))
    [attempt] = client.attempts
    assert attempt.status == status
    assert attempt.outcome == outcome
    assert attempt.elapsed_s == 0.5
    assert (attempt.input_tokens, attempt.output_tokens) == tokens
    assert "private-content" not in repr(attempt)
    assert "test-key" not in repr(attempt)
    assert "jpeg" not in repr(attempt)


@pytest.mark.parametrize(
    ("error", "outcome"),
    [
        (TimeoutError(), "timeout"),
        (OSError(), "transport_error"),
        (http.client.IncompleteRead(b"{"), "transport_error"),
    ],
)
def test_each_failed_transport_attempt_has_metrics(error: Exception, outcome: str) -> None:
    post = _Post(error, error, error, clock=[0.0])
    post.takes_s = 0.25
    client = _client(post)
    with pytest.raises(GeminiError):
        client.complete(CONTRACT.request(CONTRACT.example["frames"], model="m"))
    assert len(client.attempts) == 3
    assert client.images_uploaded == 12
    assert all(attempt.outcome == outcome for attempt in client.attempts)
    assert all(attempt.status is None and attempt.model is None for attempt in client.attempts)
    assert all(attempt.elapsed_s == 0.25 for attempt in client.attempts)
    assert all(
        attempt.input_tokens is None and attempt.output_tokens is None
        for attempt in client.attempts
    )


@pytest.mark.parametrize("value", [None, True, False, -1, 1.5, "12", 0, 12])
def test_token_metrics_accept_only_known_nonnegative_integer_counts(value: object) -> None:
    payload = json.loads(_answer('{"movements":[]}'))
    payload["usage"] = {"prompt_tokens": value, "completion_tokens": value}
    client = _client(_Post((200, json.dumps(payload).encode())))
    reply = client.complete(CONTRACT.request(CONTRACT.example["frames"], model="m"))
    expected = value if type(value) is int and value >= 0 else None
    assert (reply.input_tokens, reply.output_tokens) == (expected, expected)
    [attempt] = client.attempts
    assert (attempt.input_tokens, attempt.output_tokens) == (expected, expected)


def test_attempts_accumulate_across_calls_and_missing_usage_stays_unknown() -> None:
    payload = json.loads(_answer('{"movements":[]}'))
    del payload["usage"], payload["model"]
    client = _client(_Post((200, json.dumps(payload).encode()), (400, b"refused")))
    body = CONTRACT.request(CONTRACT.example["frames"], model="requested-model")
    reply = client.complete(body)
    with pytest.raises(GeminiError):
        client.complete(body)
    assert reply.model == "requested-model"
    assert reply.input_tokens is None and reply.output_tokens is None
    assert [attempt.outcome for attempt in client.attempts] == ["success", "http_error"]
    assert all(attempt.model is None for attempt in client.attempts)


def test_total_and_reasoning_tokens_are_read_when_the_provider_reports_them() -> None:
    payload = json.loads(_answer('{"movements":[]}'))
    payload["usage"] = {
        "prompt_tokens": 1200,
        "completion_tokens": 40,
        "total_tokens": 1500,
        "completion_tokens_details": {"reasoning_tokens": 260},
    }
    client = _client(_Post((200, json.dumps(payload).encode())))
    client.complete(CONTRACT.request(CONTRACT.example["frames"], model="m"))
    [attempt] = client.attempts
    assert (attempt.input_tokens, attempt.output_tokens) == (1200, 40)
    assert (attempt.total_tokens, attempt.reasoning_tokens) == (1500, 260)


@pytest.mark.parametrize(
    "extra",
    [
        {},
        {"total_tokens": True, "completion_tokens_details": []},
        {"total_tokens": -1, "completion_tokens_details": {"reasoning_tokens": 1.5}},
        {"total_tokens": "1500", "completion_tokens_details": {"reasoning_tokens": None}},
    ],
)
def test_absent_or_invalid_total_and_reasoning_tokens_stay_unknown(extra: dict[str, Any]) -> None:
    payload = json.loads(_answer('{"movements":[]}'))
    payload["usage"] = {"prompt_tokens": 1200, "completion_tokens": 40, **extra}
    client = _client(_Post((200, json.dumps(payload).encode())))
    client.complete(CONTRACT.request(CONTRACT.example["frames"], model="m"))
    [attempt] = client.attempts
    assert (attempt.total_tokens, attempt.reasoning_tokens) == (None, None)


class _Meter:
    """Allows a fixed number of sends, then refuses; keeps every attempt it is told of."""

    def __init__(self, allow: int) -> None:
        self.allow = allow
        self.reserved = 0
        self.reconciled: list[ProviderAttempt] = []

    def reserve(self) -> None:
        if self.reserved == self.allow:
            raise SendRefused("the test cap")
        self.reserved += 1

    def reconcile(self, attempt: ProviderAttempt) -> None:
        self.reconciled.append(attempt)


def test_a_meter_reserves_before_every_attempt_and_a_refused_send_leaves_nothing() -> None:
    post = _Post((503, _answer("busy")), (200, _answer('{"movements":[]}')))
    meter = _Meter(allow=1)
    client = GeminiClient(
        CONTRACT, api_key="test-key", post=post, sleep=lambda _s: None, meter=meter
    )
    with pytest.raises(SendRefused, match="the test cap"):
        client.complete(CONTRACT.request(CONTRACT.example["frames"], model="m"))
    # The retry was refused before it left: one request, one attempt, one upload.
    assert len(post.calls) == 1
    assert meter.reconciled == client.attempts
    assert [attempt.outcome for attempt in client.attempts] == ["retryable_http_error"]
    assert client.images_uploaded == 4


def test_a_meter_is_told_of_every_attempt_including_failed_transport() -> None:
    post = _Post(TimeoutError(), (200, _answer('{"movements":[]}')))
    meter = _Meter(allow=5)
    client = GeminiClient(
        CONTRACT, api_key="test-key", post=post, sleep=lambda _s: None, meter=meter
    )
    client.complete(CONTRACT.request(CONTRACT.example["frames"], model="m"))
    assert meter.reserved == 2
    assert [attempt.outcome for attempt in meter.reconciled] == ["timeout", "success"]


def test_unparseable_retry_usage_does_not_change_the_retry_policy() -> None:
    raw = b"[" * 10000 + b"0" + b"]" * 10000
    client = _client(_Post((503, raw), (200, _answer('{"movements":[]}'))))
    reply = client.complete(CONTRACT.request(CONTRACT.example["frames"], model="m"))
    assert reply.text == '{"movements":[]}'
    assert [attempt.outcome for attempt in client.attempts] == ["retryable_http_error", "success"]
    assert client.attempts[0].input_tokens is None


def test_an_exhausted_deadline_does_not_invent_a_provider_attempt() -> None:
    post = _Post()
    client = GeminiClient(replace(CONTRACT, timeout_s=0.0), api_key="test-key", post=post)
    with pytest.raises(GeminiError):
        client.complete(CONTRACT.request(CONTRACT.example["frames"], model="m"))
    assert post.calls == []
    assert client.attempts == []
    assert client.images_uploaded == 0


def test_retry_sleep_that_exhausts_the_deadline_does_not_invent_an_attempt() -> None:
    clock = [0.0]
    post = _Post((503, _answer("busy")), clock=clock)
    post.takes_s = CONTRACT.timeout_s - 1

    def sleep(seconds: float) -> None:
        clock[0] += seconds

    client = GeminiClient(
        CONTRACT, api_key="test-key", post=post, sleep=sleep, monotonic=lambda: clock[0]
    )
    with pytest.raises(GeminiError):
        client.complete(CONTRACT.request(CONTRACT.example["frames"], model="m"))
    [attempt] = client.attempts
    assert attempt.outcome == "retryable_http_error"
    assert attempt.elapsed_s == CONTRACT.timeout_s - 1
    assert (attempt.input_tokens, attempt.output_tokens) == (1200, 40)
    assert len(post.calls) == 1
    assert client.images_uploaded == 4

"""The reviewer-outcome scorecard and its replica of the room-catalog suggestion gate.

The gate cases are table-driven from ``fixtures/camera/catalog-gate-cases.json``,
the same file PR-4 turns into pgTAP, so the Python replica and the SQL are held
to one list of answers.
"""

from __future__ import annotations

import json
import math
import re
from pathlib import Path
from typing import Any

import pytest

from scripts import reviewer_scorecard as scorecard
from scripts.reviewer_scorecard import (
    BUCKET_RANK,
    BUCKETS,
    GATE_CODES,
    GATE_UNKNOWN,
    KEY_RULE,
    KEY_RULES,
    ONE_TAP_BUCKETS,
    UNIT_RULES,
    Bar,
    Card,
    CatalogCall,
    FalseCard,
    GateResult,
    GateRow,
    GateState,
    PairedAction,
    Rate,
    ReviewerOutcome,
    Truth,
    bar_verdict,
    camera_product_text,
    camera_unit_key,
    catalog_code,
    catalog_metrics,
    clopper_pearson_upper,
    compare,
    false_cards,
    load_gate_cases,
    mcnemar_exact,
    outcome,
    placement,
    poisson_upper,
    power,
    replay_gate_case,
    suggestion_survives,
    truth_basis,
)

ROOT = Path(__file__).resolve().parents[2]
MIGRATIONS = ROOT / "supabase" / "migrations"
#: PR-4's migration: the gate under rule synonyms-v1, before the container fold.
SYNONYMS_V1_GATE = MIGRATIONS / "20261009141116_camera_unit_synonyms.sql"
#: The container fold (D3d): the gate under rule synonyms-v2, and camera_unit_key.
SYNONYMS_V2_GATE = MIGRATIONS / "20261011160123_camera_container_fold.sql"
CASES = load_gate_cases()
ITEM = "7d1e5c2a-3b4f-4a6d-9e8f-1a2b3c4d5e6f"
CANONICAL = "0f9e8d7c-6b5a-4c3d-8e2f-1a0b9c8d7e6f"
SNAPSHOT = "sha256:" + "a" * 64


def _selection(**changes: Any) -> dict[str, Any]:
    return {
        "contract": "room-catalog-v1",
        "snapshot_id": SNAPSHOT,
        "status": "matched",
        "inventory_item_id": ITEM,
        **changes,
    }


def _state(*rows: GateRow, **changes: Any) -> GateState:
    values: dict[str, Any] = {
        "snapshot_id": SNAPSHOT,
        "truncated": False,
        "catalog_item_ids": frozenset(row.inventory_item_id for row in rows),
        "rows": rows,
    }
    return GateState(**{**values, **changes})


def _row(**changes: Any) -> GateRow:
    values: dict[str, Any] = {
        "inventory_item_id": ITEM,
        "canonical_item_id": CANONICAL,
        "canonical_unit": "bottle",
        "room_unit": None,
        "quantity_on_hand": 5,
    }
    return GateRow(**{**values, **changes})


# --- The shared case file ------------------------------------------------------


@pytest.mark.parametrize("case", CASES.text_cases, ids=lambda case: case.id)
def test_text_cases_from_the_shared_file(case: scorecard.TextCase) -> None:
    assert camera_product_text(case.input) == case.expect["155026"]
    assert set(case.expect) == set(KEY_RULES)
    for rule in UNIT_RULES:
        assert camera_unit_key(case.input, rule) == case.expect[KEY_RULE[rule]]


@pytest.mark.parametrize("rule", UNIT_RULES)
@pytest.mark.parametrize("case", CASES.gate_cases, ids=lambda case: case.id)
def test_gate_cases_from_the_shared_file(case: scorecard.GateCase, rule: str) -> None:
    result = replay_gate_case(case, CASES.defaults, rule)  # type: ignore[arg-type]
    assert result.code == case.expect[rule]
    assert (result.item_id is not None) == (result.code in scorecard.ONE_TAP_CODES)


def test_every_sql_condition_has_a_failing_case_and_the_file_a_surviving_one() -> None:
    expected = {case.expect["155026"] for case in CASES.gate_cases}
    # G11 is the route's demotion, not a database condition, and a taught name
    # (G13, 20261024062000) fills a suggestion only under room-unit-v1.
    assert expected == set(GATE_CODES) - {"G11", "G13"}
    assert {case.expect["synonyms-v1"] for case in CASES.gate_cases} == expected
    assert {case.expect["synonyms-v2"] for case in CASES.gate_cases} == expected
    # room-unit-v1 has no separate room-unit check (G3): the room unit is the unit.
    assert {case.expect["room-unit-v1"] for case in CASES.gate_cases} == expected - {"G3"} | {"G13"}
    replica_only = {case.id for case in CASES.gate_cases if case.replica_only}
    assert replica_only == {"catalog-omits-row"}
    special = {case.id for case in CASES.gate_cases if case.database_setup}
    assert special == {"duplicate-active-row", "taught-name-duplicate-row"}


def test_the_case_file_carries_the_cases_the_plan_names() -> None:
    ids = {case.id for case in CASES.gate_cases}
    assert {
        "unit-ea-observed-each",
        "unit-plural-bottles",
        "unit-case-observed-bottle",
        "unit-pack-observed-packet",
        "unit-each-observed-bottle",
        "unit-trailing-tab",
        "room-unit-double-space",
        "unit-trailing-nbsp",
        "room-unit-nbsp-only",
        "unit-fullwidth",
        "row-removed",
        "row-other-room",
    } <= ids
    folded = {
        case.id for case in CASES.gate_cases if case.expect["155026"] != case.expect["synonyms-v1"]
    }
    assert folded == {
        "unit-ea-observed-each",
        "unit-plural-bottles",
        "unit-plural-jars-observed-jar",
        "room-unit-ea-canonical-each",
        "room-unit-plural",
    }
    # D3d: only a jar against a bottle, on either side, changes between the synonym rules.
    contained = {
        case.id
        for case in CASES.gate_cases
        if case.expect["synonyms-v1"] != case.expect["synonyms-v2"]
    }
    assert contained == {
        "unit-jar-observed-bottle",
        "unit-plural-jars-observed-bottle",
        "unit-bottle-observed-jar",
        "room-unit-jar-canonical-bottle",
    }
    # Both sides go through the key, so a jar still meets a jar, and nothing else folds.
    for case_id, code in (
        ("unit-jar-observed-jar", "G1"),
        ("unit-box-observed-carton", "G2"),
        ("unit-jar-observed-can", "G2"),
    ):
        [case] = [case for case in CASES.gate_cases if case.id == case_id]
        assert set(case.expect.values()) == {code}


def test_room_unit_v1_differs_from_synonyms_v2_only_where_a_room_unit_is_set() -> None:
    # CAT-1: the room unit, when set, is the unit the row is counted in. Every case
    # where that changes the answer has a room unit; the rest answer as before.
    differs = {
        case.id: (case.expect["synonyms-v2"], case.expect["room-unit-v1"])
        for case in CASES.gate_cases
        if case.expect["synonyms-v2"] != case.expect["room-unit-v1"]
        and not case.given.get("taught")
    }
    # A taught name (20261024062000) is a room-unit-v1 branch of its own: where it
    # fills a suggestion, the earlier rules leave the model's G0.
    assert {
        case.id: (case.expect["synonyms-v2"], case.expect["room-unit-v1"])
        for case in CASES.gate_cases
        if case.expect["synonyms-v2"] != case.expect["room-unit-v1"] and case.given.get("taught")
    } == {
        "taught-name-fills-not-on-list": ("G0", "G13"),
        "taught-name-with-hand-entered-agreeing": ("G0", "G13"),
    }
    assert differs == {
        "room-unit-tab-only": ("G3", "G2"),
        "room-unit-nbsp-only": ("G3", "G2"),
        "room-unit-case": ("G3", "G2"),
        "precedence-unit-before-room-unit": ("G2", "G1"),
        "precedence-room-unit-before-range": ("G3", "G2"),
        "room-unit-bottle-canonical-each": ("G2", "G1"),
        "room-unit-each-canonical-bottle": ("G3", "G2"),
        "room-unit-jar-canonical-each": ("G2", "G1"),
    }
    by_id = {case.id: case for case in CASES.gate_cases}
    # The cases the plan names: a room blank over each stays each (D3(b)), and a
    # room unit over no canonical item is still no canonical item.
    assert by_id["room-unit-empty-canonical-each"].expect["room-unit-v1"] == "G2"
    assert set(by_id["room-unit-bottle-no-canonical"].expect.values()) == {"G7"}


def test_the_case_file_names_the_replicas_authority_codes_and_folds() -> None:
    assert CASES.authority["gate"].startswith(scorecard.AUTHORITY + ":")
    assert CASES.authority["text"].startswith(scorecard.TEXT_AUTHORITY + ":")
    assert CASES.codes == GATE_CODES
    assert set(CASES.profiles) == set(UNIT_RULES)
    assert CASES.profiles["155026"].folds == {}
    assert CASES.profiles["synonyms-v1"].folds == {
        canonical: list(sources) for canonical, sources in scorecard.SYNONYMS_V1.items()
    }
    assert CASES.profiles["synonyms-v2"].folds == {
        canonical: list(sources) for canonical, sources in scorecard.SYNONYMS_V2.items()
    }
    # room-unit-v1 keys units exactly as synonyms-v2 does.
    assert CASES.profiles["room-unit-v1"].folds == CASES.profiles["synonyms-v2"].folds


def test_synonyms_v2_is_synonyms_v1_with_a_jar_keyed_as_a_bottle() -> None:
    v1, v2 = scorecard.SYNONYMS_V1, scorecard.SYNONYMS_V2
    assert list(v2) == [key for key in v1 if key != "jar"]
    assert v2["bottle"] == (*v1["bottle"], "jar", *v1["jar"])
    assert all(v2[key] == v1[key] for key in v2 if key != "bottle")
    assert KEY_RULES == ("155026", "synonyms-v1", "synonyms-v2")
    assert UNIT_RULES == ("155026", "synonyms-v1", "synonyms-v2", "room-unit-v1")
    assert KEY_RULE == {rule: rule for rule in KEY_RULES} | {"room-unit-v1": "synonyms-v2"}
    assert scorecard.DEPLOYED_UNIT_RULE == "room-unit-v1"


def test_the_case_file_refuses_an_unknown_field(tmp_path: Path) -> None:
    raw = json.loads(scorecard.CASES.read_text(encoding="utf-8"))
    raw["gate_cases"][0]["given"]["selected_row"] = {"on_hand": 3}
    path = tmp_path / "cases.json"
    path.write_text(json.dumps(raw), encoding="utf-8")
    cases = load_gate_cases(path)
    with pytest.raises(ValueError):
        replay_gate_case(cases.gate_cases[0], cases.defaults, "155026")


# --- The replica against the SQL text -------------------------------------------


def _newest_definition(pattern: str) -> str:
    found = [
        path.name
        for path in sorted(MIGRATIONS.glob("*.sql"))
        if re.search(pattern, path.read_text(encoding="utf-8"))
    ]
    return found[-1]


def test_the_replica_follows_the_newest_sql_definitions() -> None:
    # A newer migration redefining a mirrored function needs the replica reviewed
    # against it (K3): update AUTHORITY, the case file and this test together.
    assert (
        _newest_definition(r"function public\.apply_semantic_camera_result\(")
        == Path(scorecard.CURRENT_GATE_AUTHORITY).name
    )
    assert (
        _newest_definition(r"function public\.guard_camera_stock_review_epoch\(")
        == Path(scorecard.STOCK_TRIGGER_AUTHORITY).name
    )
    assert (
        _newest_definition(r"function camera_attribution\.valid_stock_quantity\(")
        == Path(scorecard.QUANTITY_AUTHORITY).name
    )
    assert (
        _newest_definition(r"function public\.camera_product_text\(")
        == Path(scorecard.TEXT_AUTHORITY).name
    )
    assert _newest_definition(r"function camera_attribution\.room_product_catalog\(") == (
        "20261006130613_camera_room_catalog_review.sql"
    )
    assert (
        _newest_definition(r"function camera_attribution\.camera_unit_key\(")
        == Path(scorecard.UNIT_KEY_AUTHORITY).name
        == "20261011160123_camera_container_fold.sql"
    )


def test_the_replica_authority_is_the_room_unit_gate_migration() -> None:
    assert scorecard.AUTHORITY == (
        "supabase/migrations/20261012180000_camera_room_unit_gate_add_from_reading.sql"
    )
    # The new conditional branch requires explicit quantity evidence. The
    # generated legacy cases still run through the current SQL in pgTAP.
    current = (ROOT / scorecard.CURRENT_GATE_AUTHORITY).read_text()
    assert (
        "v_quantity_valid := camera_attribution.valid_stock_quantity(v_result.summary)" in current
    )
    assert (
        "if v_result.summary ? 'quantity_evidence' and v_item is not null and not v_taught then"
        in current
    )


def _function(lines: list[str], name: str) -> range:
    """The 0-based lines of one function's ``create`` statement, through its ``$$;``."""
    start = next(n for n, line in enumerate(lines) if f"function {name}(" in line)
    end = next(n for n in range(start + 2, len(lines)) if lines[n] == "$$;")
    return range(start, end + 1)


def test_rule_synonyms_v1_is_the_pr4_gate_at_the_same_lines() -> None:
    lines = SYNONYMS_V1_GATE.read_text(encoding="utf-8").splitlines()
    current = SYNONYMS_V2_GATE.read_text(encoding="utf-8").splitlines()
    span = _function(lines, "public.apply_semantic_camera_result")
    assert _function(current, "public.apply_semantic_camera_result") == span
    # D3d: only the two comparisons with the reading's own unit differ. The accepted
    # branch and the suggestion stamp are byte-identical (D3c).
    assert [n + 1 for n in span if lines[n] != current[n]] == [96, 223]
    assert "and camera_attribution.camera_unit_key(ci.unit_of_measure)=v_unit" in lines[95]
    assert "and camera_attribution.camera_unit_key(unit_of_measure) = v_unit) then" in lines[222]
    assert (
        "and camera_attribution.camera_unit_key(unit_of_measure) = "
        "camera_attribution.camera_unit_key(v_unit)) then"
    ) in current[222]
    assert "and public.camera_product_text(unit_of_measure) = v_unit) then" in current[248]


def test_rule_155026_is_the_previous_gate_at_the_same_lines() -> None:
    previous = MIGRATIONS / "20261006155026_camera_new_product_identity_review.sql"
    lines = previous.read_text(encoding="utf-8").splitlines()
    current = SYNONYMS_V2_GATE.read_text(encoding="utf-8").splitlines()
    assert "and public.camera_product_text(ci.unit_of_measure)=v_unit" in lines[95]
    assert "or public.camera_product_text(ii.unit)=public.camera_product_text(" in lines[97]
    # Only the two unit comparisons differ inside the gate's conditions.
    assert [n + 1 for n in range(71, 107) if lines[n] != current[n]] == [96, 98]


@pytest.mark.parametrize(
    ("line", "text"),
    [
        (133, "if v_result.summary ? 'catalog_selection' then"),
        (139, "if pg_catalog.jsonb_typeof(v_selection) = 'object' then"),
        (140, "(select count(*) from pg_catalog.jsonb_object_keys(v_selection)) = 4"),
        (141, "v_selection ?& array['contract','snapshot_id','status','inventory_item_id']"),
        (142, "v_selection->>'contract' = 'room-catalog-v1'"),
        (143, "v_selection->>'status' = 'matched'"),
        (144, "pg_catalog.jsonb_typeof(v_selection->'snapshot_id') = 'string'"),
        (145, "v_selection->>'snapshot_id' ~ '^sha256:[a-f0-9]{64}$'"),
        (146, "pg_catalog.jsonb_typeof(v_selection->'inventory_item_id') = 'string'"),
        (147, "~* '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'"),
        (
            149,
            "v_catalog->>'snapshot_id' = v_selection->>'snapshot_id' "
            "and v_catalog->'truncated' = 'false'::jsonb",
        ),
        (155, "select ii.id, ii.canonical_item_id, ii.unit, ii.quantity_on_hand"),
        (158, "where ii.id=(v_selection->>'inventory_item_id')::uuid"),
        (159, "ii.organization_id=v_result.organization_id and ii.room_id=v_result.source_room_id"),
        (160, "and ii.removed_at is null;"),
        (162, "v_reason := 'row_removed_or_other_room';"),
        (164, "select ci.unit_of_measure into v_canonical_unit"),
        (165, "from public.canonical_items ci where ci.id=v_row_canonical;"),
        (167, "v_reason := 'no_canonical';"),
        (170, "elsif camera_attribution.camera_unit_key("),
        (171, "coalesce(nullif(pg_catalog.btrim(v_row_unit),''), v_canonical_unit))"),
        (172, "is distinct from camera_attribution.camera_unit_key(v_unit) then"),
        (173, "v_reason := 'unit_mismatch';"),
        (
            174,
            "elsif (v_on_hand::bigint+v_delta::bigint between 0 and 2147483647) is not true then",
        ),
        (175, "v_reason := 'out_of_range';"),
        (176, "elsif not exists(select 1 from pg_catalog.jsonb_array_elements(v_catalog->'items')"),
        (177, "where entry->>'inventory_item_id'=v_row_id::text) then"),
        (178, "v_reason := 'not_in_catalog';"),
        (179, "elsif exists(select 1 from public.inventory_items other"),
        (182, "and other.canonical_item_id=v_row_canonical and other.removed_at is null"),
        (183, "and other.id<>v_row_id) then"),
        (184, "v_reason := 'duplicate_active_row';"),
        (187, "v_reason := 'survived';"),
        (191, "v_reason := 'snapshot_changed_or_truncated';"),
        (208, "'suggested_inventory_item_id',v_item,'reason',v_reason))"),
    ],
)
def test_the_cited_sql_lines_are_the_ones_the_replica_mirrors(line: int, text: str) -> None:
    lines = (ROOT / scorecard.AUTHORITY).read_text(encoding="utf-8").splitlines()
    assert text in lines[line - 1]


def _function_text(path: Path, name: str) -> list[str]:
    lines = path.read_text(encoding="utf-8").splitlines()
    return [lines[n] for n in _function(lines, name)]


def test_the_accepted_branch_is_byte_identical_to_the_container_fold() -> None:
    # D3c: everything from the policy locks to the end of the function is the
    # 20261011160123 text, and so is everything before the catalog branch but the
    # five variables the split stamp declares.
    name = "public.apply_semantic_camera_result"
    before = _function_text(SYNONYMS_V2_GATE, name)
    after = _function_text(ROOT / scorecard.AUTHORITY, name)

    def tail(lines: list[str]) -> list[str]:
        return lines[next(n for n, line in enumerate(lines) if "-- Lock policy rows" in line) :]

    def head(lines: list[str]) -> list[str]:
        marker = "if v_result.summary ? 'catalog_selection' then"
        return lines[: next(n for n, line in enumerate(lines) if marker in line)]

    assert tail(after) == tail(before)
    assert len(tail(after)) > 90
    added = [line for line in head(after) if line not in head(before)]
    assert added == [
        "  v_reason text := 'not_matched';",
        "  v_row_id uuid;",
        "  v_row_canonical uuid;",
        "  v_row_unit text;",
        "  v_canonical_unit text;",
    ]
    assert [line for line in head(after) if line not in added] == head(before)


def test_the_stamp_names_each_row_check_in_the_sql() -> None:
    body = "\n".join(
        _function_text(ROOT / scorecard.AUTHORITY, "public.apply_semantic_camera_result")
    )
    for reason in set(scorecard.SPLIT_STAMP_REASONS.values()) - {"alias_matched"}:
        assert f"'{reason}'" in body, reason
    assert "'row_gate_failed'" not in body
    # Since 20261024062000 the row checks are camera_attribution.catalog_row_reason,
    # and a taught name stamps its own reason. (The same file's camera_scorecard
    # still counts the older row_gate_failed stamp, so only the gate is read.)
    gate = ROOT / scorecard.CURRENT_GATE_AUTHORITY
    current = "\n".join(
        _function_text(gate, "public.apply_semantic_camera_result")
        + _function_text(gate, "camera_attribution.catalog_row_reason")
    )
    for reason in set(scorecard.SPLIT_STAMP_REASONS.values()):
        assert f"'{reason}'" in current, reason
    assert "'row_gate_failed'" not in current


def test_camera_product_text_is_the_cited_sql() -> None:
    lines = (ROOT / scorecard.TEXT_AUTHORITY).read_text(encoding="utf-8").splitlines()
    assert "select pg_catalog.lower(pg_catalog.btrim(pg_catalog.regexp_replace(" in lines[9]
    assert "pg_catalog.normalize(p_text, 'NFKC'), '[[:space:]]+', ' ', 'g'" in lines[10]


def test_a_snapshot_room_lists_every_active_row_and_truncates_past_one_hundred() -> None:
    sql = (MIGRATIONS / "20261006130613_camera_room_catalog_review.sql").read_text(encoding="utf-8")
    assert "ii.room_id=p_room_id and ii.removed_at is null" in sql
    assert "'truncated',v_count>100,'items',case when v_count>100 then '[]'::jsonb" in sql


# --- The replica's own rules -----------------------------------------------------


def test_package_types_are_their_own_unit_keys_but_a_jar_under_synonyms_v2() -> None:
    for package in scorecard.PACKAGE_TYPES:
        for rule in ("155026", "synonyms-v1"):
            assert camera_unit_key(package, rule) == package
        container = "bottle" if package == "jar" else package
        assert camera_unit_key(package, "synonyms-v2") == container


def test_the_reading_and_the_row_are_keyed_alike_under_synonyms_v2() -> None:
    def codes(canonical: str, room: str | None, package: str) -> list[str]:
        state = _state(_row(canonical_unit=canonical, room_unit=room))
        return [
            suggestion_survives(
                _selection(), state=state, package_type=package, delta=-1, rule=rule
            ).code
            for rule in UNIT_RULES
        ]

    assert codes("jar", None, "bottle") == ["G2", "G2", "G1", "G1"]
    assert codes("bottle", None, "jar") == ["G2", "G2", "G1", "G1"]
    assert codes("jar", None, "jar") == ["G1", "G1", "G1", "G1"]
    assert codes("Jars", None, "jar") == ["G2", "G1", "G1", "G1"]
    assert codes("bottle", "jar", "bottle") == ["G3", "G3", "G1", "G1"]
    assert codes("box", None, "carton") == ["G2", "G2", "G2", "G2"]
    assert codes("jar", None, "can") == ["G2", "G2", "G2", "G2"]
    assert codes("each", None, "jar") == ["G2", "G2", "G2", "G2"]


def test_room_unit_v1_reads_the_unit_the_row_is_counted_in() -> None:
    def code(rule: str = "room-unit-v1", **row: Any) -> str:
        return suggestion_survives(
            _selection(),
            state=_state(_row(**row)),
            package_type="bottle",
            delta=-1,
            rule=rule,  # type: ignore[arg-type]
        ).code

    # A room bottle over a canonical each is counted in bottles (CAT-1).
    assert code(canonical_unit="each", room_unit="bottle") == "G1"
    assert code("synonyms-v2", canonical_unit="each", room_unit="bottle") == "G2"
    # A blank room unit leaves the canonical each, which is no bottle (D3(b)).
    assert code(canonical_unit="each", room_unit="") == "G2"
    assert code(canonical_unit="each", room_unit="  ") == "G2"
    # btrim keeps a tab, so a tab is the room unit, and it keys to nothing.
    assert code(room_unit="\t") == "G2"
    # A canonical id whose unit is unknown: under room-unit-v1 only the room unit
    # matters; the older rules need the canonical unit (G7). No database row can
    # be this (unit_of_measure is not null), so only the replica pins it.
    assert code(canonical_unit=None, room_unit="bottle") == "G1"
    for rule in ("155026", "synonyms-v1", "synonyms-v2"):
        assert code(rule, canonical_unit=None, room_unit="bottle") == "G7"
    # No unit at all is a mismatch, and no canonical item is G7 under every rule.
    assert code(canonical_unit=None, room_unit=None) == "G2"
    assert code(canonical_item_id=None, canonical_unit=None, room_unit="bottle") == "G7"
    # Range, catalog membership and duplicates are checked after the unit, as before.
    assert code(room_unit="case", quantity_on_hand=0) == "G2"
    assert code(room_unit="bottle", quantity_on_hand=0) == "G8"


def test_patterns_anchor_at_the_end_of_the_text_as_postgres_does() -> None:
    # Python's $ also matches before a final newline; Postgres's does not.
    state = _state(_row())
    for selection in (
        _selection(inventory_item_id=ITEM + "\n"),
        _selection(snapshot_id=SNAPSHOT + "\n"),
    ):
        assert suggestion_survives(
            selection, state=state, package_type="bottle", delta=-1
        ) == GateResult(None, "G10")


def test_an_uppercase_choice_suggests_the_rows_own_id() -> None:
    result = suggestion_survives(
        _selection(inventory_item_id=ITEM.upper()),
        state=_state(_row()),
        package_type="bottle",
        delta=-1,
    )
    assert result == GateResult(ITEM, "G1")
    assert result.name == "survives"


def test_a_choice_the_route_demoted_is_g11_only_when_the_model_matched() -> None:
    demoted = _selection(status="uncertain", inventory_item_id=None)
    state = _state(_row())
    assert suggestion_survives(
        demoted, state=state, package_type="bottle", delta=-1, model_status="matched"
    ) == GateResult(None, "G11")
    assert suggestion_survives(
        demoted, state=state, package_type="bottle", delta=-1, model_status="uncertain"
    ) == GateResult(None, "G0")


def test_without_row_facts_a_matched_choice_is_unknown_and_the_rest_still_decided() -> None:
    state = _state(rows=None, catalog_item_ids=frozenset({ITEM}))
    assert suggestion_survives(
        _selection(), state=state, package_type="bottle", delta=-1
    ) == GateResult(None, GATE_UNKNOWN)
    assert (
        suggestion_survives(
            _selection(status="not_on_list", inventory_item_id=None),
            state=state,
            package_type="bottle",
            delta=-1,
        ).code
        == "G0"
    )
    assert (
        suggestion_survives(
            _selection(snapshot_id="sha256:" + "b" * 64),
            state=state,
            package_type="bottle",
            delta=-1,
        ).code
        == "G6"
    )


def test_inconsistent_gate_facts_and_unknown_inputs_are_refused() -> None:
    with pytest.raises(ValueError, match="truncated"):
        _state(_row(), truncated=True)
    with pytest.raises(ValueError, match="repeat"):
        _state(_row(), _row(canonical_item_id=None))
    with pytest.raises(ValueError, match="package"):
        suggestion_survives(_selection(), state=_state(_row()), package_type="case", delta=-1)
    with pytest.raises(ValueError, match="rule"):
        camera_unit_key("ea", "synonyms-v3")  # type: ignore[arg-type]


def test_every_code_has_a_suggestion_stamp_reason() -> None:
    assert set(scorecard.STAMP_REASONS) == set(GATE_CODES)
    assert scorecard.STAMP_REASONS["G1"] == "survived"
    assert {scorecard.STAMP_REASONS[code] for code in ("G0", "G10", "G11")} == {"not_matched"}
    assert {scorecard.STAMP_REASONS[code] for code in ("G5", "G6")} == {
        "snapshot_changed_or_truncated"
    }
    assert {
        scorecard.STAMP_REASONS[code] for code in ("G2", "G3", "G4", "G7", "G8", "G9", "G12")
    } == {"row_gate_failed"}


def test_since_the_room_unit_gate_the_stamp_names_the_failing_check() -> None:
    split = scorecard.SPLIT_STAMP_REASONS
    assert set(split) == set(GATE_CODES) - {"G3"}
    assert {code: split[code] for code in ("G2", "G4", "G7", "G8", "G9", "G12")} == {
        "G2": "unit_mismatch",
        "G4": "duplicate_active_row",
        "G7": "no_canonical",
        "G8": "out_of_range",
        "G9": "not_in_catalog",
        "G12": "row_removed_or_other_room",
    }
    for code in ("G0", "G1", "G5", "G6", "G10", "G11"):
        assert split[code] == scorecard.STAMP_REASONS[code]
    assert scorecard.stamp_reasons("room-unit-v1") is split
    for rule in ("155026", "synonyms-v1", "synonyms-v2"):
        assert scorecard.stamp_reasons(rule) is scorecard.STAMP_REASONS  # type: ignore[arg-type]


# --- Reviewer outcome -------------------------------------------------------------

SURVIVES = GateResult(ITEM, "G1")
TRUTH = Truth(target=ITEM, direction="removed", quantity=1)


def _movement(
    gate: GateResult | None = SURVIVES,
    direction: str = "removed",
    quantity: int = 1,
    evidence: str | None = "individual",
) -> Card:
    """A movement card; by default a counted one whose count is checked (one tap): its
    evidence is one the database accepts."""
    return Card(
        "movement",
        gate,
        direction,
        quantity,
        evidence,
        quantity_valid=True if evidence is not None else None,
    )


def _refused(valid: bool | None = False) -> Card:
    """A surviving counted card whose evidence the database refuses (or never judged)."""
    return Card("movement", SURVIVES, "removed", 1, "individual", quantity_valid=valid)


def _asked(
    gate: GateResult | None = SURVIVES, direction: str = "removed", quantity: int = 1
) -> Card:
    """A movement card with no count evidence: a v1 card, or a counted card whose count
    the route could not check. It preselects the row and asks how many (WS4-T1)."""
    return _movement(gate, direction, quantity, evidence=None)


QUESTION = Card("question")


@pytest.mark.parametrize(
    ("cards", "truth", "bucket"),
    [
        ((_movement(), QUESTION), TRUTH, "duplicate"),
        ((_movement(), _movement()), TRUTH, "duplicate"),
        ((), TRUTH, "silent_miss"),
        ((QUESTION,), TRUTH, "question"),
        ((_movement(GateResult(None, "G2")),), TRUTH, "needs_a_pick"),
        ((_movement(GateResult(None, "G0")),), TRUTH, "needs_a_pick"),
        ((_movement(),), TRUTH, "one_tap_correct"),
        ((_movement(),), Truth(target=None, direction="removed", quantity=1), "one_tap_wrong"),
        ((_movement(direction="added"),), TRUTH, "one_tap_wrong"),
        ((_movement(quantity=2),), TRUTH, "one_tap_wrong"),
        ((_movement(),), None, "one_tap_unverified"),
        (
            (_movement(),),
            Truth(target=ITEM, direction="removed", quantity=None),
            "one_tap_unverified",
        ),
        ((_movement(GateResult(None, GATE_UNKNOWN)),), TRUTH, "gate_unknown"),
        ((_movement(None),), TRUTH, "gate_unknown"),
        # No count evidence: the row is preselected and the count asked, never one tap.
        ((_asked(),), TRUTH, "count_asked"),
        ((_asked(quantity=7),), TRUTH, "count_asked"),  # the model's count is not judged
        ((_asked(),), Truth(target=None, direction="removed", quantity=1), "count_asked_wrong"),
        ((_asked(direction="added"),), TRUTH, "count_asked_wrong"),
        ((_asked(),), None, "count_asked_unverified"),
        ((_asked(),), Truth(target=ITEM, direction="removed", quantity=None), "count_asked"),
        ((_asked(GateResult(None, "G2")),), TRUTH, "needs_a_pick"),
        ((_asked(GateResult(None, GATE_UNKNOWN)),), TRUTH, "gate_unknown"),
        ((_asked(), QUESTION), TRUTH, "duplicate"),
        # Evidence the database refuses: semantic_evidence_invalid blocks the approval.
        ((_refused(),), TRUTH, "evidence_refused"),
        ((_refused(None),), TRUTH, "evidence_refused"),
        ((_refused(),), None, "evidence_refused"),
        ((_refused(), QUESTION), TRUTH, "duplicate"),
    ],
)
def test_each_action_gets_exactly_one_bucket_in_order(
    cards: tuple[Card, ...], truth: Truth | None, bucket: str
) -> None:
    assert outcome(cards, truth).bucket == bucket
    assert bucket in BUCKETS


def test_a_wrong_one_tap_names_what_it_would_write_wrong() -> None:
    result = outcome((_movement(direction="added", quantity=3),), TRUTH)
    assert result.bucket == "one_tap_wrong"
    assert result.wrong == ("direction", "quantity")
    assert result.suggested == ITEM and result.gate == "G1"
    assert outcome((_movement(GateResult(ITEM.upper(), "G1")),), TRUTH).bucket == "one_tap_correct"


def test_a_count_asked_card_names_a_wrong_row_or_direction_never_a_count() -> None:
    result = outcome((_asked(direction="added", quantity=3),), TRUTH)
    assert result == ReviewerOutcome("count_asked_wrong", "G1", ITEM, ("direction",))
    wrong_row = outcome((_asked(),), Truth(target=None, direction="removed", quantity=1))
    assert wrong_row.wrong == ("item",)
    assert scorecard.card_type(_asked()) == "count_asked"
    assert scorecard.card_type(_movement()) == "one_tap"
    # A room with more than one camera still holds it.
    assert outcome((_asked(),), TRUTH, cameras_in_room=2) == ReviewerOutcome("held", held=True)


def test_a_card_whose_evidence_the_database_refuses_is_blocked_never_a_one_tap() -> None:
    # 20261024062000:295-298: a surviving counted card with invalid evidence is
    # semantic_evidence_invalid, and that guidance blocks approval in production.
    assert scorecard.card_type(_refused()) == "evidence_refused"
    result = outcome((_refused(),), TRUTH)
    assert result == ReviewerOutcome("evidence_refused", "G1", ITEM)
    assert "evidence_refused" not in scorecard.BUCKET_RANK
    assert "evidence_refused" not in scorecard.ONE_TAP_BUCKETS
    assert "evidence_refused" in scorecard.FALSE_CARD_TYPES
    assert scorecard.quantity_bucket([_refused()], 1) == "quantity_refused"
    # Without a surviving row the gate never reached the evidence check: a pick.
    refused_pick = Card("movement", GateResult(None, "G2"), "removed", 1, "individual")
    assert outcome((refused_pick,), TRUTH).bucket == "needs_a_pick"
    key = (0.2, "clip", 0)
    for before, after in (
        ("one_tap_correct", "evidence_refused"),
        ("evidence_refused", "count_asked"),
    ):
        result_pair = compare({key: _paired(before)}, {key: _paired(after)})
        assert (result_pair.improved, result_pair.worsened, result_pair.unranked) == (0, 0, 1)


def test_count_asked_ranks_between_a_right_one_tap_and_a_pick() -> None:
    rank = scorecard.BUCKET_RANK
    assert rank["one_tap_correct"] < rank["count_asked"] < rank["needs_a_pick"]
    assert rank["silent_miss"] < rank["count_asked_wrong"] < rank["one_tap_wrong"]
    assert "count_asked_unverified" not in rank and "count_asked_unverified" in BUCKETS
    assert "count_asked" in scorecard.FALSE_CARD_TYPES
    assert not {"count_asked", "count_asked_wrong"} & scorecard.ONE_TAP_BUCKETS
    key = (0.2, "clip", 0)
    for before, after, better in (
        ("needs_a_pick", "count_asked", True),
        ("count_asked", "one_tap_correct", True),
        ("count_asked_wrong", "silent_miss", True),
        ("count_asked_wrong", "one_tap_wrong", False),
    ):
        result = compare({key: _paired(before)}, {key: _paired(after)})
        assert (result.improved, result.worsened) == ((1, 0) if better else (0, 1))


def test_a_room_with_more_than_one_camera_holds_every_card() -> None:
    assert outcome((_movement(),), TRUTH, cameras_in_room=2).held
    assert outcome((QUESTION,), TRUTH, cameras_in_room=2).held
    assert not outcome((), TRUTH, cameras_in_room=2).held
    assert not outcome((_movement(),), TRUTH).held


@pytest.mark.parametrize(
    ("cards", "truth", "alone"),
    [
        ((_movement(),), TRUTH, "one_tap_correct"),
        ((_movement(),), Truth(target=None, direction="removed", quantity=1), "one_tap_wrong"),
        ((_movement(),), None, "one_tap_unverified"),
        ((_movement(GateResult(None, "G2")),), TRUTH, "needs_a_pick"),
        ((_movement(GateResult(None, GATE_UNKNOWN)),), TRUTH, "gate_unknown"),
        ((QUESTION,), TRUTH, "question"),
    ],
)
def test_a_held_card_is_its_own_bucket_never_a_one_tap(
    cards: tuple[Card, ...], truth: Truth | None, alone: str
) -> None:
    # Production never judges a multi-camera room's suggestion (multiple_camera_coverage),
    # so its one card is neither right nor wrong as one tap: it waits for manual review.
    assert outcome(cards, truth).bucket == alone
    held = outcome(cards, truth, cameras_in_room=2)
    assert held == ReviewerOutcome("held", held=True)
    assert "held" in BUCKETS and "held" not in BUCKET_RANK
    # Two cards are a duplicate still, held; no card is a silent miss, never held.
    assert outcome((*cards, QUESTION), truth, cameras_in_room=2) == ReviewerOutcome(
        "duplicate", held=True
    )
    assert outcome((), truth, cameras_in_room=3) == ReviewerOutcome("silent_miss")


def test_a_held_bucket_is_unranked_in_a_paired_comparison() -> None:
    key = (0.2, "clip", 0)
    for before, after in (("one_tap_wrong", "held"), ("held", "one_tap_correct")):
        result = compare({key: _paired(before)}, {key: _paired(after)})
        assert (result.improved, result.worsened, result.unranked) == (0, 0, 1)


def test_a_held_catalog_choice_counts_for_its_code_but_never_for_survival() -> None:
    gated = CatalogCall("matched", "K1", on_list=True, survives=True)
    wrong = CatalogCall("matched", "K2", on_list=True, survives=True)
    held = CatalogCall("matched", "K1", on_list=True, survives=None, held=True)
    held_wrong = CatalogCall("matched", "K2", on_list=True, survives=None, held=True)
    metrics = catalog_metrics([gated, wrong, held, held_wrong])
    assert (metrics.counts["K1"], metrics.counts["K2"]) == (2, 2)
    assert metrics.precision == Rate(2, 4)
    assert metrics.survival == Rate(1, 1) and metrics.dangerous_survival == Rate(1, 1)
    # Never judged, so never "unknown" either: the gate was not asked.
    assert metrics.survival_unknown == 0


def test_false_cards_count_by_kind_and_category() -> None:
    counted = false_cards(
        [
            FalseCard("touch_no_change", _movement()),
            FalseCard("touch_no_change", QUESTION),
            FalseCard("held_up_shown", _movement(GateResult(None, "G2"))),
            FalseCard("unattributed", _movement(GateResult(None, GATE_UNKNOWN))),
        ]
    )
    assert counted.total == 4
    assert counted.by_type == {"one_tap": 1, "needs_a_pick": 1, "gate_unknown": 1, "question": 1}
    asked = false_cards([FalseCard("touch_no_change", _asked())])
    assert asked.by_type == {"count_asked": 1}
    assert counted.by_category == {"touch_no_change": 2, "held_up_shown": 1, "unattributed": 1}


# --- Catalog choice ---------------------------------------------------------------

OTHER = "6c5b4a39-2817-4f06-9e5d-4c3b2a190807"


@pytest.mark.parametrize(
    ("status", "item", "target", "code"),
    [
        ("matched", ITEM, ITEM, "K1"),
        ("matched", ITEM.upper(), ITEM, "K1"),
        ("not_on_list", None, None, "K1"),
        ("matched", OTHER, ITEM, "K2"),
        ("not_on_list", None, ITEM, "K3"),
        ("matched", ITEM, None, "K4"),
        ("uncertain", None, ITEM, "K5"),
        ("uncertain", None, None, "K5"),
    ],
)
def test_each_catalog_choice_gets_one_code(
    status: str, item: str | None, target: str | None, code: str
) -> None:
    assert catalog_code(status, item, target) == code


def test_catalog_metrics_report_precision_coverage_abstention_and_survival() -> None:
    metrics = catalog_metrics(
        [
            CatalogCall("matched", "K1", on_list=True, survives=True),
            CatalogCall("matched", "K1", on_list=True, survives=False),
            CatalogCall("matched", "K2", on_list=True, survives=True),
            CatalogCall("matched", "K4", on_list=False, survives=False),
            CatalogCall("not_on_list", "K1", on_list=False, survives=None),
            CatalogCall("not_on_list", "K3", on_list=True, survives=None),
            CatalogCall("uncertain", "K5", on_list=True, survives=None),
        ]
    )
    assert metrics.counts == {"K1": 3, "K2": 1, "K3": 1, "K4": 1, "K5": 1}
    assert (metrics.precision.k, metrics.precision.n) == (2, 4)
    assert (metrics.coverage.k, metrics.coverage.n) == (3, 5)
    assert (metrics.abstention.k, metrics.abstention.n) == (1, 2)
    assert (metrics.survival.k, metrics.survival.n) == (1, 2)
    assert (metrics.dangerous_survival.k, metrics.dangerous_survival.n) == (1, 2)
    assert metrics.survival_unknown == 0
    unknown = catalog_metrics([CatalogCall("matched", "K1", on_list=True, survives=None)])
    assert unknown.survival_unknown == 1 and unknown.survival.n == 0


# --- Bounds, power and tests -----------------------------------------------------


@pytest.mark.parametrize(
    ("k", "n", "bound"),
    [
        (0, 20, "13.9%"),
        (0, 29, "9.8%"),
        (0, 30, "9.5%"),
        (0, 60, "4.9%"),
        (2, 61, "10.0%"),
        (1, 46, "9.9%"),
    ],
)
def test_clopper_pearson_upper_bounds_match_the_plans_reference_values(
    k: int, n: int, bound: str
) -> None:
    assert f"{clopper_pearson_upper(k, n):.1%}" == bound
    assert str(Rate(k, n)) == f"{k}/{n} (<={bound})"


def test_bounds_at_the_edges() -> None:
    assert clopper_pearson_upper(5, 5) == 1.0
    assert str(Rate(0, 0)) == "0/0 (no evidence)"
    assert math.isclose(clopper_pearson_upper(0, 1), 0.95, abs_tol=1e-9)
    assert math.isclose(poisson_upper(0), -math.log(0.05), rel_tol=1e-9)
    assert f"{poisson_upper(1):.3f}" == "4.744"
    assert f"{poisson_upper(2):.3f}" == "6.296"


@pytest.mark.parametrize(
    ("failures", "n", "rate", "chance"),
    [
        (2, 61, 0.05, "41%"),
        (2, 61, 0.03, "72%"),
        (0, 29, 0.02, "56%"),
        (0, 29, 0.01, "75%"),
        (1, 61, 0.01, "88%"),
        # The plan's table rounds this one to 66%; exactly it is 65.46%.
        (1, 61, 0.02, "65%"),
    ],
)
def test_power_matches_the_plans_bar_table(failures: int, n: int, rate: float, chance: str) -> None:
    assert f"{power(failures, n, rate):.0%}" == chance


def test_mcnemar_needs_six_discordant_actions_one_way_at_this_n() -> None:
    assert math.isclose(mcnemar_exact(6, 0), 0.03125)
    assert math.isclose(mcnemar_exact(0, 6), 0.03125)
    assert math.isclose(mcnemar_exact(5, 0), 0.0625)
    assert mcnemar_exact(3, 3) == 1.0
    assert mcnemar_exact(0, 0) == 1.0


def test_a_bar_is_met_only_at_its_minimum_n_and_a_low_power_failure_is_inconclusive() -> None:
    bar = Bar("silent_miss", 2, 61, 0.05)
    assert bar_verdict(bar, 0, 32).startswith("inconclusive: n=32 is below the minimum 61")
    assert bar_verdict(bar, 2, 61).startswith("met: 2/61")
    assert bar_verdict(bar, 3, 61).startswith("inconclusive (low power): 3/61")
    assert bar_verdict(Bar("silent_miss", 2, 61, 0.005), 3, 61).startswith("not met: 3/61")
    assert "passes this bar 41% of the time" in bar_verdict(bar, 2, 61)


def test_every_shipped_bar_fails_on_more_failures_than_its_stated_rate_plausibly_gives() -> None:
    # A pass's power only falls as n grows, and the silent-miss and one-tap-wrong bars
    # start below the floor at their minimum n: without this, they could never fail.
    silent, wrong, duplicate = scorecard.BARS
    assert [bar.measure for bar in scorecard.BARS] == ["silent_miss", "one_tap_wrong", "duplicate"]
    # A system at the stated rate plausibly gives these: inconclusive.
    assert bar_verdict(silent, 3, 61).startswith("inconclusive (low power): 3/61")
    assert bar_verdict(wrong, 1, 29).startswith("inconclusive (low power): 1/29")
    assert bar_verdict(wrong, 2, 29).startswith("inconclusive (low power): 2/29")
    # Below the minimum n nothing is decided, however many failures.
    assert bar_verdict(silent, 30, 40).startswith("inconclusive: n=40 is below the minimum 61")
    # Less than a 5% chance at the stated rate: not met.
    assert bar_verdict(silent, 30, 61) == (
        "not met: 30/61, more than a system at 5% plausibly gives (p<0.001); "
        "a system at 5% passes this bar 41% of the time"
    )
    assert bar_verdict(wrong, 3, 29).startswith("not met: 3/29, more than a system at 2% ")
    assert "(p=0.020)" in bar_verdict(wrong, 3, 29)
    assert bar_verdict(wrong, 5, 40).startswith("not met: 5/40, more than")
    # At full power any failure fails, plausible or not.
    assert bar_verdict(duplicate, 2, 61) == (
        "not met: 2/61; a system at 1% passes this bar 88% of the time"
    )


# --- Labels and comparisons -------------------------------------------------------


def test_truth_basis_labels() -> None:
    assert truth_basis(source="ai_labels") == "AI labels"
    assert truth_basis(source="ai_labels", exposure="regression-exposed") == (
        "AI labels; regression-exposed"
    )
    # Truth v1 accepts any adjudicator string and attests nothing: never "human".
    assert truth_basis(source="truth_v1") == (
        "exact truth v1 (adjudicated_by recorded, not attested)"
    )
    assert truth_basis(source="truth_v1", exposure="regression-exposed").endswith(
        "not attested); regression-exposed"
    )
    assert truth_basis(source="truth_v2") == (
        "human-adjudicated (blind: not recorded; watched original video: not recorded); "
        "shelf-count reconciled: not recorded"
    )
    assert (
        truth_basis(
            source="truth_v2",
            blind_to_model_outputs=True,
            watched_original_video=False,
            shelf_count_reconciled=False,
        )
        == "human-adjudicated (blind: yes; watched original video: no); "
        "shelf-count reconciled: no"
    )
    assert truth_basis(source="truth_v2", exposure="sealed holdout").startswith(
        "sealed holdout; human-adjudicated"
    )
    with pytest.raises(ValueError, match="truth v2"):
        truth_basis(source="truth_v1", blind_to_model_outputs=True)
    with pytest.raises(ValueError, match="truth v2"):
        truth_basis(source="truth_v1", watched_original_video=True)
    with pytest.raises(ValueError, match="truth v2"):
        truth_basis(source="ai_labels", shelf_count_reconciled=False)


def test_the_close_shelf_is_its_own_placement() -> None:
    assert placement("close_cabinet_wall") == "close shelf"
    assert placement("far_bathroom_cabinet") == "far"
    assert placement("test_shelf") == "far"


def _paired(bucket: str, row: str = ITEM) -> PairedAction:
    """An action as a paired comparison reads it: a one-tap bucket names its row."""
    return PairedAction(bucket, row if bucket in ONE_TAP_BUCKETS else None)


def _buckets(*buckets: str) -> dict[tuple[float, str, int], PairedAction]:
    return {(0.2, "clip", index): _paired(bucket) for index, bucket in enumerate(buckets)}


def test_compare_counts_agreement_and_one_way_changes() -> None:
    before = _buckets(*["needs_a_pick"] * 6, "silent_miss", "one_tap_unverified", "question")
    after = _buckets(*["one_tap_correct"] * 6, "silent_miss", "one_tap_correct", "question")
    result = compare(before, after)
    assert (result.paired, result.agree, result.improved, result.worsened) == (9, 2, 6, 0)
    assert result.unranked == 1
    assert math.isclose(result.p_value, 0.03125)
    assert result.transitions[("needs_a_pick", "one_tap_correct")] == 6
    text = "\n".join(scorecard.comparison_lines(result))
    assert "improved" in text and "p=0.031" in text
    # The plan's risk K5, never the catalog code K5 ("uncertain") the receipt prints.
    assert "More than 10% of outcomes differ (plan risk K5, Gemini noise)" in text
    assert "(K5)" not in text
    same = compare(before, before)
    assert same.agree == 9 and same.p_value == 1.0
    assert "inconclusive at this n" in "\n".join(scorecard.comparison_lines(same))


def test_compare_refuses_unpaired_actions() -> None:
    with pytest.raises(ValueError, match="same actions"):
        compare(_buckets("question"), _buckets("question", "question"))


def test_both_runs_one_tapping_different_rows_is_a_provable_conflict_never_agreement() -> None:
    # 19-52-05: R2 one-taps one row and V1 and V3 another, on byte-identical frames
    # against one catalog. The bucket is one_tap_unverified in all three, so a
    # bucket-only comparison called it agreement; at least one of the two writes the
    # wrong row.
    key = (0.2, "clip", 0)
    before = {key: PairedAction("one_tap_unverified", ITEM)}
    after = {key: PairedAction("one_tap_unverified", OTHER)}
    result = compare(before, after)
    assert (result.paired, result.agree, result.improved, result.worsened) == (1, 0, 0, 0)
    # Which row was right needs truth: changed without a rank, never a McNemar change.
    assert result.unranked == 1 and result.p_value == 1.0
    assert result.one_tap_conflicts == 1
    assert result.disagreement == Rate(1, 1)
    text = "\n".join(scorecard.comparison_lines(result))
    assert "same bucket in both: 1" in text
    assert "different bucket or one-tap row: 1/1" in text
    assert (
        "provable one-tap conflicts (same frames and catalog): 1, a lower bound on "
        "one_tap_wrong (A and B together)"
    ) in text
    assert "  one_tap_unverified -> one_tap_unverified, another row: 1" in text
    # The same row, in either case, is the same row.
    same = compare(before, {key: PairedAction("one_tap_unverified", ITEM.upper())})
    assert (same.agree, same.unranked, same.one_tap_conflicts) == (1, 0, 0)
    assert "provable one-tap conflicts (same frames and catalog): 0" in "\n".join(
        scorecard.comparison_lines(same)
    )


def test_truth_ranks_a_row_flip_and_it_still_counts_as_a_conflict() -> None:
    key = (0.2, "clip", 0)
    right = {key: PairedAction("one_tap_correct", ITEM)}
    wrong = {key: PairedAction("one_tap_wrong", OTHER)}
    worse = compare(right, wrong)
    assert (worse.improved, worse.worsened, worse.unranked) == (0, 1, 0)
    assert worse.one_tap_conflicts == 1
    # Two wrong rows: no rank between them, and still at least one wrong (both are).
    both = compare(wrong, {key: PairedAction("one_tap_wrong", ITEM)})
    assert (both.agree, both.unranked, both.one_tap_conflicts) == (0, 1, 1)


def test_a_paired_one_tap_must_name_its_row() -> None:
    key = (0.2, "clip", 0)
    with pytest.raises(ValueError, match="one-tap action names no row"):
        compare({key: PairedAction("one_tap_unverified")}, {key: _paired("question")})


def test_runs_against_different_catalogs_bound_nothing() -> None:
    key = (0.2, "clip", 0)
    result = compare(
        {key: PairedAction("one_tap_unverified", ITEM)},
        {key: PairedAction("one_tap_unverified", OTHER)},
    )
    text = "\n".join(scorecard.comparison_lines(result, same_catalog=False))
    assert "one-tap on different rows: 1 (different room catalogs: not a bound" in text
    assert "provable one-tap conflicts" not in text


def _outcome_file(
    path: Path,
    buckets: list[str],
    labels_sha256: str = "1" * 64,
    *,
    rows: list[str] | None = None,
    room_catalog_sha256: str | None = None,
) -> Path:
    records = [
        scorecard.ActionRecord(
            clip="clip",
            event_index=index,
            kind="take",
            placement="close shelf",
            truth_basis="AI labels",
            outcome=scorecard.ReviewerOutcome(
                bucket,
                suggested=(rows[index] if rows else ITEM) if bucket in ONE_TAP_BUCKETS else None,
            ),
            catalog=None,
        )
        for index, bucket in enumerate(buckets)
    ]
    document = scorecard.outcomes_document(
        provenance={
            "labels_sha256": labels_sha256,
            "exact_truth_sha256": None,
            "room_catalog_sha256": room_catalog_sha256,
            "gate_rule": "155026",
            "gate_facts_sha256": None,
        },
        runs=[(0.2, ["clip"], records, [])],
    )
    path.write_text(json.dumps(document), encoding="utf-8")
    return path


def test_outcome_files_round_trip(tmp_path: Path) -> None:
    path = _outcome_file(
        tmp_path / "a.outcomes.json", ["question", "silent_miss", "one_tap_unverified"]
    )
    provenance, actions = scorecard.read_outcomes(path)
    assert provenance["labels_sha256"] == "1" * 64
    # The row one tap would write to is kept: a comparison must see two runs
    # one-tapping different rows.
    assert actions == {
        (0.2, "clip", 0): PairedAction("question"),
        (0.2, "clip", 1): PairedAction("silent_miss"),
        (0.2, "clip", 2): PairedAction("one_tap_unverified", ITEM),
    }
    # Every clip the run read, those with no action or false card too: two runs'
    # false cards compare only over the same clips.
    [run] = json.loads(path.read_text(encoding="utf-8"))["runs"]
    assert run["clips"] == ["clip"]


def test_an_outcome_file_with_a_one_tap_naming_no_row_is_refused(tmp_path: Path) -> None:
    path = _outcome_file(tmp_path / "a.outcomes.json", ["one_tap_unverified"])
    document = json.loads(path.read_text(encoding="utf-8"))
    document["runs"][0]["actions"][0]["suggested_inventory_item_id"] = None
    path.write_text(json.dumps(document), encoding="utf-8")
    with pytest.raises(ValueError, match="a one-tap action names no row"):
        scorecard.read_outcomes(path)


def test_the_compare_cli_counts_one_taps_on_different_rows(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    taps = ["one_tap_unverified", "one_tap_unverified", "question"]
    a = _outcome_file(tmp_path / "a.outcomes.json", taps, rows=[ITEM, ITEM, ITEM])
    b = _outcome_file(tmp_path / "b.outcomes.json", taps, rows=[ITEM, OTHER, ITEM])
    assert scorecard.main(["compare", str(a), str(b)]) == 0
    out = capsys.readouterr().out
    assert "3 paired actions; same bucket in both: 3" in out
    assert "different bucket or one-tap row: 1/3" in out
    assert "provable one-tap conflicts (same frames and catalog): 1," in out
    # Another room catalog: the same flip proves nothing about either run.
    c = _outcome_file(
        tmp_path / "c.outcomes.json", taps, rows=[ITEM, OTHER, ITEM], room_catalog_sha256="9" * 64
    )
    assert scorecard.main(["compare", str(a), str(c)]) == 0
    out = capsys.readouterr().out
    assert "one-tap on different rows: 1 (different room catalogs: not a bound" in out


def test_the_compare_cli_prints_a_paired_comparison(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    a = _outcome_file(tmp_path / "a.outcomes.json", ["needs_a_pick"] * 3)
    b = _outcome_file(tmp_path / "b.outcomes.json", ["one_tap_correct"] * 3)
    assert scorecard.main(["compare", str(a), str(b)]) == 0
    out = capsys.readouterr().out
    assert "3 paired actions" in out
    assert "inconclusive at this n" in out


def test_the_compare_cli_pairs_a_prompt_variant_with_production_and_says_so(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    # A variant run (PR-7) is judged against the production run on its cohort: its
    # outcome file names the variant, and the comparison prints that difference.
    a = _outcome_file(tmp_path / "a.outcomes.json", ["needs_a_pick"])
    b = _outcome_file(tmp_path / "b.outcomes.json", ["one_tap_correct"])
    document = json.loads(b.read_text(encoding="utf-8"))
    document.update(contract_variant="mirror-rule", contract_variant_sha256="3" * 64)
    b.write_text(json.dumps(document), encoding="utf-8")
    assert scorecard.main(["compare", str(a), str(b)]) == 0
    out = capsys.readouterr().out
    assert "contract_variant: A None; B mirror-rule" in out
    assert "1 paired actions" in out


def test_the_compare_cli_refuses_runs_scored_against_other_labels(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    a = _outcome_file(tmp_path / "a.outcomes.json", ["question"])
    b = _outcome_file(tmp_path / "b.outcomes.json", ["question"], labels_sha256="2" * 64)
    with pytest.raises(SystemExit) as error:
        scorecard.main(["compare", str(a), str(b)])
    assert error.value.code == 2
    assert "labels_sha256" in capsys.readouterr().err


# --- The counted branch (room-catalog-v2: evidence 20261013033052, gate 20261024062000) ---

COUNTED_GATE = ROOT / scorecard.CURRENT_GATE_AUTHORITY
QUANTITY_SQL = ROOT / scorecard.QUANTITY_AUTHORITY
_DROP = object()


def _counted_summary(**changes: Any) -> dict[str, Any]:
    """A counted reading's summary as /api/agent/results stores it: one bottle taken.

    Each change names a path with ``__`` between keys; ``_DROP`` removes the key.
    """
    summary: dict[str, Any] = {
        "semantic": {
            "product": {
                "name": "Total Care",
                "brand": "Listerine",
                "variant": "",
                "size": "",
                "package_type": "bottle",
            },
            "quantity": 1,
            "quantity_basis": "package_count",
            "direction": "taken",
            "model_id": "sha256:" + "1" * 64,
            "policy_id": "sha256:" + "2" * 64,
        },
        "quantity_evidence": {
            "kind": "individual",
            "packages_moved": 1,
            "units_per_package": 1,
            "label_text": "",
            "before": 4,
            "after": 3,
        },
        "catalog_selection": _selection(),
        "observed_label": {"visible_text": "LISTERINE TOTAL CARE", "identity_readable": True},
    }
    for path, value in changes.items():
        *parents, leaf = path.split("__")
        target = summary
        for parent in parents:
            target = target[parent]
        if value is _DROP:
            del target[leaf]
        else:
            target[leaf] = value
    return summary


_PACK: dict[str, Any] = {
    "quantity_evidence__kind": "beverage_pack",
    "quantity_evidence__units_per_package": 6,
    "quantity_evidence__label_text": "6 PACK",
    "quantity_evidence__before": 0,
    "quantity_evidence__after": 6,
    "semantic__quantity": 6,
    "semantic__direction": "added",
    "semantic__product__name": "Lemon Lime",
    "semantic__product__brand": "Gatorade",
    "observed_label__visible_text": "GATORADE LEMON LIME 6 PACK 20 FL OZ",
}


@pytest.mark.parametrize(
    "changes",
    [
        {},
        {"quantity_evidence__before": None, "quantity_evidence__after": None},
        {"semantic__direction": "added", "quantity_evidence__before": 2},
        {"semantic__product__brand": ""},
        # A field of spaces normalizes to nothing, which every label holds (strpos 1).
        {"semantic__product__variant": "  "},
        _PACK,
        {
            **_PACK,
            "quantity_evidence__label_text": "pack of 6",
            "observed_label__visible_text": "Gatorade Lemon Lime PACK OF 6",
        },
        {**_PACK, "semantic__product__package_type": "can"},
    ],
    ids=lambda changes: ",".join(changes) or "individual",
)
def test_counted_evidence_the_database_accepts(changes: dict[str, Any]) -> None:
    assert scorecard.valid_stock_quantity(_counted_summary(**changes)) is True


@pytest.mark.parametrize(
    "changes",
    [
        {"quantity_evidence": None},
        {"quantity_evidence": "1"},
        {"quantity_evidence__note": "x"},
        {"quantity_evidence__after": _DROP},
        {"quantity_evidence__kind": "guess"},
        {"quantity_evidence__label_text": 0},
        {"quantity_evidence__label_text": "x" * 1201},
        {"semantic__quantity": "1"},
        {"semantic__quantity": 1.5},
        {"semantic__quantity": 0},
        {"semantic__quantity": True},
        {"semantic__direction": "removed"},
        {"observed_label__identity_readable": 1},
        {"observed_label__visible_text": None},
        {"observed_label__visible_text": " "},
        {"semantic__product__name": "Cool Mint"},
        {"semantic__product__size": None},
        {"semantic__product__variant": _DROP},
        {"quantity_evidence__packages_moved": "1"},
        {"quantity_evidence__packages_moved": -1},
        {"quantity_evidence__packages_moved": 1.5},
        {"quantity_evidence__before": 100000},
        {"quantity_evidence__before": 10001},
        {"quantity_evidence__packages_moved": 0},
        {"quantity_evidence__packages_moved": 2},
        {"quantity_evidence__units_per_package": 2, "semantic__quantity": 2},
        {"quantity_evidence__label_text": "6 PACK"},
        {**_PACK, "semantic__product__package_type": "box"},
        {**_PACK, "quantity_evidence__units_per_package": 1, "semantic__quantity": 1},
        {**_PACK, "quantity_evidence__label_text": ""},
        {**_PACK, "quantity_evidence__label_text": "12 PACK"},
        {**_PACK, "quantity_evidence__label_text": "20 FL OZ"},
        {**_PACK, "quantity_evidence__before": None},
        {**_PACK, "quantity_evidence__after": 5},
        {"quantity_evidence__after": 4},
    ],
    ids=lambda changes: ",".join(f"{key}={value!r}"[:40] for key, value in changes.items()),
)
def test_counted_evidence_the_database_refuses(changes: dict[str, Any]) -> None:
    assert scorecard.valid_stock_quantity(_counted_summary(**changes)) is False


def test_a_missing_package_type_is_not_refused_by_the_drink_pack_check() -> None:
    # SQL's three-valued logic: NULL not in (...) or false ... is NULL, so the elsif
    # is not taken and the before/after check alone decides.
    summary = _counted_summary(**_PACK)
    del summary["semantic"]["product"]["package_type"]
    assert scorecard.valid_stock_quantity(summary) is True
    summary["quantity_evidence"]["after"] = 5
    assert scorecard.valid_stock_quantity(summary) is False


@pytest.mark.parametrize(
    ("label", "count"),
    [
        ("6 PACK", 6),
        ("6-pack", 6),
        ("12 bottles", 12),
        ("pack of 6", 6),
        ("12 x 20 fl oz", 12),
        ("6×16.9 FL. OZ", 6),
        ("6 PACK 6 BOTTLES", 6),
        ("6 PACK 12 BOTTLES", None),
        ("20 FL OZ", None),
        ("123456 bottles", None),
        ("12345 bottles", 12345),
        ("06 PACK", None),
        ("", None),
    ],
)
def test_the_printed_drink_pack_count_is_the_cited_sql(label: str, count: int | None) -> None:
    assert scorecard.printed_drink_pack_count(label) == count


@pytest.mark.parametrize(
    ("line", "text"),
    [
        (11, "create function camera_attribution.printed_drink_pack_count(p_label text)"),
        (13, "select case when count(distinct count_text)=1 then min(count_text)::integer end"),
        (16, r"'\m([1-9][0-9]{0,4})\s*-?\s*(?:packs?|pk|bottles?|cans?|cartons?)\M','g') m"),
        (19, r"'\mpack\s+of\s+([1-9][0-9]{0,4})\M','g') m"),
        (22, r"'\m([1-9][0-9]{0,4})\s*[x×]\s*[0-9]+(?:\.[0-9]+)?\s*(?:fl\.?\s*oz|oz|ml|l)\M'"),
        (29, "create function camera_attribution.valid_stock_quantity(p_summary jsonb)"),
        (34, "if pg_catalog.jsonb_typeof(q) is distinct from 'object' then return false;"),
        (35, "if (select count(*) from pg_catalog.jsonb_object_keys(q))<>6"),
        (41, "or coalesce(e->>'quantity','') !~ '^[1-9][0-9]{0,4}$'"),
        (43, "or p_summary->'observed_label'->'identity_readable' is distinct from 'true'::jsonb"),
        (47, "if v_label='' or pg_catalog.length(v_label)>1200 then return false; end if;"),
        (48, "foreach v_field in array array['name','brand','variant','size'] loop"),
        (50, "pg_catalog.strpos(v_label,public.camera_product_text(p->>v_field))=0)"),
        (55, "or coalesce(q->>v_field,'') !~ '^[0-9]{1,5}$'"),
        (61, "if v_units<>v_qty or v_units>10000 then return false; end if;"),
        (64, "elsif p->>'package_type' not in ('bottle','can','carton')"),
        (67, "or camera_attribution.printed_drink_pack_count(q->>'label_text') is distinct from"),
        (70, "if q->'before'='null'::jsonb or q->'after'='null'::jsonb then"),
        (74, "case when e->>'direction'='taken' then -v_qty else v_qty end;"),
    ],
)
def test_the_cited_counted_sql_lines_are_the_ones_the_replica_mirrors(line: int, text: str) -> None:
    lines = QUANTITY_SQL.read_text(encoding="utf-8").splitlines()
    assert text in lines[line - 1]


@pytest.mark.parametrize(
    ("line", "text"),
    [
        # catalog_row_reason: the row checks a model choice and a taught name share,
        # with the counted individual exception (20261023060000:221-225 before it).
        (77, "create function camera_attribution.catalog_row_reason(p_organization_id uuid"),
        (99, "v_unit_key := camera_attribution.camera_unit_key("),
        (100, "coalesce(nullif(pg_catalog.btrim(v_row_unit),''), v_canonical_unit));"),
        (101, "if v_unit_key is distinct from camera_attribution.camera_unit_key(p_package)"),
        (102, "and not (p_counted_individual and v_unit_key='each') then"),
        (103, "return 'unit_mismatch';"),
        (105, "return 'out_of_range';"),
        (108, "return 'not_in_catalog';"),
        (114, "return 'duplicate_active_row';"),
        # taught_room_row: one product, at least one name a review taught, one live row.
        (133, "select pg_catalog.array_agg(distinct coalesce(rd.to_canonical_item_id"),
        (134, "coalesce(pg_catalog.bool_or(a.source='camera_review'), false)"),
        (140, "and public.camera_product_text(a.alias)=public.camera_product_text(p_label);"),
        (141, "if coalesce(pg_catalog.cardinality(v_canonicals),0)<>1 or not v_reviewed then"),
        (146, "return case when v_count=1 then v_row end;"),
        # apply_semantic_camera_result's branch.
        (228, "v_quantity_valid := camera_attribution.valid_stock_quantity(v_result.summary);"),
        (246, "elsif v_selection->>'status' = 'not_on_list'"),
        (247, "and v_selection->'inventory_item_id' = 'null'::jsonb"),
        (248, "and v_result.summary->>'event_type' is distinct from 'unresolved_activity'"),
        (249, "and not camera_attribution.is_placeholder_label(v_product->>'name')"),
        (250, "and not (v_result.summary ? 'quantity_evidence' and v_quantity_valid is not true)"),
        (
            260,
            "coalesce(v_quantity_valid and v_result.summary->'quantity_evidence'->>'kind'="
            "'individual', false),",
        ),
        (274, "v_reason := case when v_item is null then 'not_matched' else 'alias_matched' end;"),
        # The automatic write and its refusal of counted evidence the database refuses.
        (303, "if v_result.summary ? 'quantity_evidence' and v_item is not null and not v_taught"),
        (305, '\'{"review_reason":"semantic_evidence_invalid"}\'::jsonb where id=p_result;'),
    ],
)
def test_the_cited_gate_lines_are_the_ones_the_replica_mirrors(line: int, text: str) -> None:
    lines = COUNTED_GATE.read_text(encoding="utf-8").splitlines()
    assert text in lines[line - 1]


def test_the_placeholder_list_is_the_sql_list() -> None:
    sql = COUNTED_GATE.read_text(encoding="utf-8")
    body = sql[sql.index("create function camera_attribution.is_placeholder_label") :]
    body = body[body.index(" in (") + 5 : body.index(")\n$$;")]
    assert set(re.findall(r"'([^']*)'", body)) == scorecard.PLACEHOLDER_LABELS
    assert "pg_catalog.replace(public.camera_product_text(p_label),'_',' ')" in sql


@pytest.mark.parametrize(
    ("room_unit", "package", "rule", "code"),
    [
        ("each", "box", "room-unit-v1", "G1"),
        ("ea", "packet", "room-unit-v1", "G1"),
        ("bottle", "box", "room-unit-v1", "G2"),
        ("each", "box", "synonyms-v2", "G2"),
    ],
)
def test_valid_individual_counted_evidence_suggests_any_package_on_an_each_row(
    room_unit: str, package: str, rule: scorecard.UnitRule, code: str
) -> None:
    # 20261024062000:99-102 (catalog_row_reason): a counted individual reading the
    # database accepts is no unit mismatch on a row counted each. Never before
    # 20261013033052 (room-unit-v1 only).
    state = _state(_row(canonical_unit="bottle", room_unit=room_unit))
    plain = suggestion_survives(
        _selection(), state=state, package_type=package, delta=-1, rule=rule
    )
    assert plain.code == "G2"
    counted = suggestion_survives(
        _selection(),
        state=state,
        package_type=package,
        delta=-1,
        rule=rule,
        counted_individual=True,
    )
    assert counted.code == code


# --- Taught names (PM-514, migration 20261024062000) -------------------------------

NOT_ON_LIST = _selection(status="not_on_list", inventory_item_id=None)
DAWN = {"brand": "Dawn", "name": "Ultra Dish Soap", "variant": "", "size": "19.4 fl oz"}
TAUGHT = (scorecard.TaughtName(CANONICAL),)


def _taught(selection: Any = NOT_ON_LIST, **changes: Any) -> GateResult:
    state = changes.pop("state", None) or _state(_row(), taught=TAUGHT)
    values: dict[str, Any] = {
        "state": state,
        "package_type": "bottle",
        "delta": -1,
        "observed": DAWN,
        **changes,
    }
    return suggestion_survives(selection, **values)


def test_a_taught_name_fills_a_not_on_list_answer_with_its_one_room_row() -> None:
    assert _taught() == GateResult(ITEM, "G13")
    assert scorecard.ONE_TAP_CODES == {"G1", "G13"}
    assert GATE_CODES["G13"] == "alias_matched"
    assert scorecard.SPLIT_STAMP_REASONS["G13"] == "alias_matched"


def test_evaluation_inputs_carry_no_taught_names_so_their_scores_do_not_change() -> None:
    plain = _state(_row())
    assert plain.taught == ()
    assert _taught(state=plain) == GateResult(None, "G0")
    assert _taught(observed=None) == GateResult(None, "G0")


@pytest.mark.parametrize("rule", ["155026", "synonyms-v1", "synonyms-v2"])
def test_a_taught_name_fills_nothing_under_the_rules_before_it(rule: scorecard.UnitRule) -> None:
    assert _taught(rule=rule) == GateResult(None, "G0")


def test_a_taught_name_never_fills_doubt_a_demotion_or_a_match() -> None:
    uncertain = _selection(status="uncertain", inventory_item_id=None)
    assert _taught(uncertain) == GateResult(None, "G0")
    # The route's demotion of a matched choice reads as uncertain: never filled.
    assert _taught(uncertain, model_status="matched") == GateResult(None, "G11")
    assert _taught(NOT_ON_LIST, model_status="matched") == GateResult(None, "G11")
    # A matched choice keeps its own answer, surviving or not.
    other = "11111111-2222-4333-8444-555555555555"
    assert _taught(_selection(inventory_item_id=other)).code == "G12"
    assert _taught(_selection()) == GateResult(ITEM, "G1")


def test_a_not_on_list_answer_must_be_well_formed_to_be_filled() -> None:
    assert _taught(_selection(status="not_on_list")) == GateResult(None, "G0")
    assert _taught({**NOT_ON_LIST, "snapshot_id": "sha256:" + "A" * 64}).code == "G0"
    assert _taught({**NOT_ON_LIST, "snapshot_id": "sha256:" + "b" * 64}).code == "G0"
    truncated = _state(_row(), taught=TAUGHT, truncated=True, catalog_item_ids=frozenset())
    assert _taught(state=truncated).code == "G0"


def test_every_name_must_lead_to_one_product_one_of_them_taught_by_a_review() -> None:
    elsewhere = scorecard.TaughtName("99999999-8888-4777-8666-555555555555")
    by_hand = scorecard.TaughtName(CANONICAL, reviewed=False)
    assert _taught(state=_state(_row(), taught=(TAUGHT[0], elsewhere))).code == "G0"
    assert _taught(state=_state(_row(), taught=(by_hand,))).code == "G0"
    assert _taught(state=_state(_row(), taught=(by_hand, TAUGHT[0]))).code == "G13"
    assert _taught(state=_state(_row(), taught=(elsewhere,))).code == "G0"
    upper = scorecard.TaughtName(CANONICAL.upper())
    assert _taught(state=_state(_row(), taught=(upper,))).code == "G13"


def test_the_room_must_hold_exactly_one_live_row_of_the_taught_product() -> None:
    twin = _row(inventory_item_id="22222222-3333-4444-8555-666666666666")
    assert _taught(state=_state(_row(), twin, taught=TAUGHT)).code == "G0"
    assert _taught(state=_state(_row(removed=True), taught=TAUGHT)).code == "G0"
    assert _taught(state=_state(_row(same_room=False), taught=TAUGHT)).code == "G0"
    assert _taught(state=_state(_row(same_organization=False), taught=TAUGHT)).code == "G0"
    assert _taught(state=_state(_row(), twin, taught=TAUGHT, rows=None)).code == "G0"


def test_the_taught_row_meets_every_row_check_a_model_choice_meets() -> None:
    assert _taught(package_type="box").code == "G0"
    assert _taught(state=_state(_row(quantity_on_hand=0), taught=TAUGHT)).code == "G0"
    unlisted = _state(_row(), taught=TAUGHT, catalog_item_ids=frozenset())
    assert _taught(state=unlisted).code == "G0"
    each = _state(_row(room_unit="each"), taught=TAUGHT)
    assert _taught(state=each, package_type="box").code == "G0"
    assert _taught(state=each, package_type="box", counted_individual=True).code == "G13"


def test_a_placeholder_or_refused_evidence_is_never_filled() -> None:
    assert _taught(observed={**DAWN, "name": "Unknown item"}).code == "G0"
    assert _taught(observed={"brand": "", "name": "Product", "variant": "", "size": ""}).code == (
        "G0"
    )
    assert _taught(evidence_refused=True).code == "G0"


@pytest.mark.parametrize(
    ("label", "placeholder"),
    [
        (None, True),
        ("", True),
        ("   ", True),
        ("Unidentified grab", True),
        ("Unidentified shelf activity", True),
        ("UNKNOWN  ITEM", True),
        ("unresolved_activity", True),
        ("action_unknown", True),
        (" Product ", True),
        ("n/a", True),
        ("Dawn Ultra Dish Soap", False),
        ("Itemized receipts", False),
        ("Product 19", False),
    ],
)
def test_placeholder_labels_are_the_sql_s(label: str | None, placeholder: bool) -> None:
    # The same inputs as camera_review_teaches_room_catalog.test.sql.
    assert scorecard.is_placeholder_label(label) is placeholder


def test_the_observed_label_is_built_as_the_gate_builds_it() -> None:
    assert scorecard.observed_label(DAWN) == "Dawn Ultra Dish Soap 19.4 fl oz"
    assert scorecard.observed_label(
        {"brand": " ", "name": " Rice ", "variant": "", "size": ""}
    ) == ("Rice")
    # concat_ws keeps a blank name (it is never nullif'd), as the SQL does.
    assert (
        scorecard.observed_label({"brand": "A", "name": "", "variant": "B", "size": ""}) == "A  B"
    )


@pytest.mark.parametrize(
    ("line", "text"),
    [
        (882, "if new.reviewed_by is null"),
        (884, "and lower(new.summary->'catalog_selection'->>'inventory_item_id')=v_item::text"),
        (885, "and camera_attribution.valid_stock_quantity(new.summary)"),
        (886, "and new.summary->'quantity_evidence'->'before'<>'null'::jsonb"),
        (
            890,
            "and not (coalesce(new.summary->'receipt'->>'acceptance','')='autonomous_drift'",
        ),
        (891, "and new.summary->'semantic'->>'direction'='taken'"),
        (892, "and camera_attribution.autonomous_drift_on(new.organization_id)) then"),
        (
            898,
            "if v_before is distinct from "
            "(new.summary->'quantity_evidence'->>'before')::integer then",
        ),
        (899, "raise exception 'conflict: camera starting count differs from stock';"),
    ],
)
def test_the_stock_trigger_only_requires_matching_before_counts_for_automatic_writes(
    line: int, text: str
) -> None:
    lines = (ROOT / scorecard.STOCK_TRIGGER_AUTHORITY).read_text(encoding="utf-8").splitlines()
    assert text in lines[line - 1]


def _counted_card(
    *,
    gate: GateResult | None = SURVIVES,
    direction: str = "removed",
    quantity: int = 1,
    before: int | None = 5,
    valid: bool = True,
    kind: str = "individual",
) -> Card:
    return Card(
        "movement",
        gate,
        direction,
        quantity,
        evidence_kind=kind,
        before=before,
        quantity_valid=valid,
    )


@pytest.mark.parametrize("before", [0, 4])
def test_a_refused_removal_leaves_the_record_for_the_next_confirmation(before: int) -> None:
    record = scorecard.StockRecord([_row(quantity_on_hand=1)])
    assert record.confirm(_counted_card(before=1)) == "before_agrees"
    assert record.on_hand(ITEM) == 0
    bucket = "before_agrees" if before == 0 else "before_differs"
    assert record.confirm(_counted_card(before=before)) == bucket
    assert record.on_hand(ITEM) == 0
    assert record.confirm(_counted_card(direction="added", before=0)) == "before_agrees"
    assert record.on_hand(ITEM) == 1


def test_a_refused_legacy_removal_also_leaves_the_record_unchanged() -> None:
    record = scorecard.StockRecord([_row(quantity_on_hand=0)])
    assert record.confirm(_asked()) is None  # a legacy card carries no evidence
    assert record.on_hand(ITEM) == 0


def test_a_confirmation_cannot_overflow_the_database_stock_count() -> None:
    record = scorecard.StockRecord([_row(quantity_on_hand=2_147_483_646)])
    assert record.confirm(_counted_card(direction="added", before=2_147_483_646)) == "before_agrees"
    assert record.on_hand(ITEM) == 2_147_483_647
    assert record.confirm(_counted_card(direction="added", before=2_147_483_647)) == "before_agrees"
    assert record.on_hand(ITEM) == 2_147_483_647


def test_human_confirmations_move_the_record_even_when_shelf_before_differs() -> None:
    record = scorecard.StockRecord([_row(quantity_on_hand=5)])
    # One taken: the record had five, as the camera saw, so the one tap is confirmed.
    assert record.confirm(_counted_card()) == "before_agrees"
    assert record.on_hand(ITEM) == 4
    # The next card still says five; a person can confirm it against the current four.
    assert record.confirm(_counted_card()) == "before_differs"
    assert record.on_hand(ITEM) == 3
    # That confirmed delta also changes what the next card compares against.
    assert record.confirm(_counted_card(direction="added", before=3)) == "before_agrees"
    assert record.on_hand(ITEM) == 4
    # The record is the room's own: a row's id in either case.
    assert record.on_hand(ITEM.upper()) == 4


@pytest.mark.parametrize(
    ("card", "bucket", "moved"),
    [
        (_counted_card(before=7), "before_differs", True),
        (_counted_card(before=None), "before_unobserved", True),
        (_counted_card(valid=False), "before_unchecked", False),
        (_counted_card(gate=GateResult(None, "G2")), "before_unknown", False),
        (_counted_card(gate=GateResult(None, GATE_UNKNOWN)), "before_unknown", False),
        (Card("movement", SURVIVES, "removed", 1), None, True),
        (Card("question"), None, False),
    ],
)
def test_what_the_trigger_cannot_check(card: Card, bucket: str | None, moved: bool) -> None:
    record = scorecard.StockRecord([_row(quantity_on_hand=5)])
    assert record.confirm(card) == bucket
    assert record.on_hand(ITEM) == (4 if moved else 5)
    assert bucket is None or bucket in scorecard.BEFORE_BUCKETS


@pytest.mark.parametrize("valid", [False, None])
def test_a_card_whose_evidence_the_database_refuses_leaves_the_record(
    valid: bool | None,
) -> None:
    # semantic_evidence_invalid blocks the approval (20261024062000:295-298), so no
    # person can confirm the card and the room's record keeps its count.
    record = scorecard.StockRecord([_row(quantity_on_hand=5)])
    card = Card(
        "movement",
        SURVIVES,
        "removed",
        1,
        evidence_kind="individual",
        before=5,
        quantity_valid=valid,
    )
    assert record.confirm(card) == "before_unchecked"
    assert record.on_hand(ITEM) == 5
    # The next checked card is compared against the unmoved record.
    assert record.confirm(_counted_card()) == "before_agrees"
    assert record.on_hand(ITEM) == 4


def test_a_one_tap_on_a_row_the_record_does_not_hold_is_unknown() -> None:
    record = scorecard.StockRecord([])
    assert record.confirm(_counted_card()) == "before_unknown"
    assert record.on_hand(ITEM) is None


@pytest.mark.parametrize(
    ("cards", "quantity", "bucket"),
    [
        ((), 1, "quantity_missing"),
        ((QUESTION,), 1, "quantity_missing"),
        ((_movement(), _movement()), 1, "quantity_repeated"),
        ((_movement(), QUESTION), 1, "quantity_correct"),
        ((_movement(quantity=6),), 6, "quantity_correct"),
        ((_movement(quantity=6),), 1, "quantity_off"),
        ((_movement(),), None, "quantity_unverified"),
        # A card with no count evidence asks the person: it proposes no count.
        ((_asked(),), 1, "quantity_asked"),
        ((_asked(quantity=6),), 1, "quantity_asked"),
        ((_asked(),), None, "quantity_asked"),
        ((_asked(), _movement()), 1, "quantity_repeated"),
    ],
)
def test_each_action_gets_one_count_bucket(
    cards: tuple[Card, ...], quantity: int | None, bucket: str
) -> None:
    assert scorecard.quantity_bucket(cards, quantity) == bucket
    assert bucket in scorecard.QUANTITY_BUCKETS


def test_outcome_files_keep_each_actions_count_and_before_buckets(tmp_path: Path) -> None:
    record = scorecard.ActionRecord(
        clip="clip",
        event_index=0,
        kind="take",
        placement="close shelf",
        truth_basis="AI labels",
        outcome=scorecard.ReviewerOutcome("one_tap_unverified", "G1", ITEM),
        catalog=None,
        quantity="quantity_correct",
        before="before_differs",
    )
    document = scorecard.outcomes_document(
        provenance={"labels_sha256": "1" * 64, "exact_truth_sha256": None},
        runs=[(0.2, ["clip"], [record], [])],
    )
    [action] = document["runs"][0]["actions"]
    assert (action["quantity"], action["before"]) == ("quantity_correct", "before_differs")
    path = tmp_path / "a.outcomes.json"
    path.write_text(json.dumps(document), encoding="utf-8")
    assert scorecard.read_outcomes(path)[1] == {
        (0.2, "clip", 0): PairedAction("one_tap_unverified", ITEM)
    }


def test_outcome_files_are_v2_and_a_v1_file_is_never_paired_with_one(tmp_path: Path) -> None:
    asked = scorecard.ActionRecord(
        clip="clip",
        event_index=0,
        kind="take",
        placement="close shelf",
        truth_basis="AI labels",
        outcome=scorecard.ReviewerOutcome("count_asked", "G1", ITEM),
        catalog="K1",
        quantity="quantity_asked",
    )
    document = scorecard.outcomes_document(
        provenance={"labels_sha256": "1" * 64, "exact_truth_sha256": None},
        runs=[(0.2, ["clip"], [asked], [])],
    )
    assert document["schema"] == "reviewer-outcomes-v2"
    path = tmp_path / "v2.outcomes.json"
    path.write_text(json.dumps(document), encoding="utf-8")
    # A count asked never writes the model's count, so it pairs with no one-tap row.
    assert scorecard.read_outcomes(path)[1] == {(0.2, "clip", 0): PairedAction("count_asked")}
    old = tmp_path / "v1.outcomes.json"
    old.write_text(json.dumps({**document, "schema": "reviewer-outcomes-v1"}), encoding="utf-8")
    with pytest.raises(ValueError, match="reviewer-outcomes-v2"):
        scorecard.read_outcomes(old)


def test_an_unchecked_counted_card_on_an_each_row_loses_its_suggestion() -> None:
    # 20261024062000:99-102 (catalog_row_reason): the each-row exception needs
    # individual evidence the database accepts. A counted card the route kept without
    # evidence (keeps-identity-v2) read 'bottle' against a row counted 'each': G2, so
    # the person picks and types.
    state = _state(_row(canonical_unit="bottle", room_unit="each"))
    result = suggestion_survives(
        _selection(),
        state=state,
        package_type="bottle",
        delta=-1,
        rule="room-unit-v1",
        counted_individual=False,
    )
    assert result.code == "G2" and result.item_id is None
    assert outcome((_asked(result),), TRUTH).bucket == "needs_a_pick"


# Scripted acceptance bars use human-labelled trials, never model guesses.
def _scripted_lines(protocol: str) -> list[dict[str, Any]]:
    from scripts import dataset_registry as registry

    plan = registry.build_trial_plan("bars-test", protocol, seed=0)
    logs = {
        block.block: registry.BlockLog(
            0.0,
            {trial.trial: registry.TrialLog("done", 0.0) for trial in block.trials},
        )
        for block in plan.blocks
    }
    return registry.template_lines(
        plan,
        logs,
        split="dev",
        setup="close_shelf",
        zone=(0.1, 0.1, 0.8, 0.8),
        durations={block.clip: 3600.0 for block in plan.blocks},
    )


@pytest.mark.parametrize("protocol,n,mirrors", [("controls-p3", 25, 2), ("holdout-p4", 35, 0)])
def test_scripted_bars_use_the_protocols_actual_trials(protocol: str, n: int, mirrors: int) -> None:
    lines = _scripted_lines(protocol)
    assert sum(len(scorecard.scripted_no_change_trials(line)[0]) for line in lines) == n
    assert (
        sum(
            len(scorecard.scripted_no_change_trials(line, scorecard.MIRROR_NO_CHANGE_CODES)[0])
            for line in lines
        )
        == mirrors
    )
    events = [event for line in lines for event in line["events"]]
    assert sum(event["code"] in scorecard.TWO_PACKAGE_CODES for event in events) == 20
    assert sum(event["code"] in scorecard.MIRROR_TWO_PACKAGE_CODES for event in events) == (
        5 if mirrors else 0
    )


def test_scripted_code_sets_match_the_recording_protocol() -> None:
    from scripts.dataset_registry import TRIAL_TYPES

    assert scorecard.NO_CHANGE_CODES == {
        code
        for code, trial in TRIAL_TYPES.items()
        if trial.category in {"reach_negative", "gesture_negative"}
    }
    assert scorecard.MIRROR_NO_CHANGE_CODES == {"N4"}
    assert scorecard.TWO_PACKAGE_CODES == {"Q3", "Q4"}
    assert scorecard.MIRROR_TWO_PACKAGE_CODES == {"Q5"}


def test_the_separate_action_codes_are_block_set_m() -> None:
    from scripts.dataset_registry import TRIAL_TYPES

    def codes(category: str) -> set[str]:
        return {code for code, trial in TRIAL_TYPES.items() if trial.category == category}

    assert scorecard.TWO_PERSON_CODES == codes("two_person") == {"M1", "M2", "M3"}
    assert scorecard.NO_WITHDRAWAL_CODES == codes("no_withdrawal") == {"B1", "B2"}
    assert scorecard.SEPARATE_ACTION_CODES == {"M1", "M2", "M3", "B1", "B2"}
    # None of them is a no-change or two-package control the other bars read.
    assert not scorecard.SEPARATE_ACTION_CODES & (
        scorecard.NO_CHANGE_CODES | scorecard.TWO_PACKAGE_CODES
    )


def test_action_codes_follow_the_label_parsers_order() -> None:
    from scripts.event_labels import parse_labels

    hand = [0.4, 0.4, 0.1, 0.1]
    raw = {
        "clip": "synthetic",
        "zone": [0.1, 0.1, 0.8, 0.8],
        "duration_s": 60.0,
        "events": [
            {"kind": "take", "start_s": 20, "contact_s": 21, "end_s": 22, "code": "B1"},
            # M1: two people, one window; the parser keeps them in this order.
            {"kind": "take", "start_s": 4, "contact_s": 5, "end_s": 6, "code": "M1"},
            {"kind": "take", "start_s": 4, "contact_s": 5, "end_s": 6, "code": "M1"},
            {"kind": "putback", "start_s": 10, "contact_s": 11, "end_s": 12},
        ],
    }
    for event in raw["events"]:
        event.update(product="", hand_box=hand)
    [labels] = parse_labels(json.dumps(raw))
    assert [event.start_s for event in labels.events] == [4, 4, 10, 20]
    assert scorecard.action_codes(raw) == ["M1", "M1", None, "B1"]
    assert scorecard.action_codes({"clip": "historical"}) == []


def test_separate_group_lines_name_their_codes_and_say_they_are_not_in_the_bars() -> None:
    none = scorecard.separate_group_line("two people at one shelf", "M1-M3", [], in_bars=False)
    assert none == "two people at one shelf (M1-M3): none in these labels"
    outcomes = [scorecard.ReviewerOutcome(bucket) for bucket in ("silent_miss",) * 2] + [
        scorecard.ReviewerOutcome(bucket)
        for bucket in ("one_tap_correct", "one_tap_correct", "needs_a_pick", "duplicate")
    ]
    line = scorecard.separate_group_line("two people at one shelf", "M1-M3", outcomes, False)
    upper = scorecard.clopper_pearson_upper(0, 2)
    assert line == (
        "two people at one shelf (M1-M3; not in the bars): 6 actions: 2 silent miss, "
        "1 duplicate, 0 question, 1 needs a pick, 0 count asked, 0 count asked on a wrong "
        "row, 0 evidence refused, 2 one tap right, 0 one tap wrong "
        f"(0/2, upper 95% {upper:.1%}), 0 unverified, 0 held, 0 unknown gate"
    )
    asked = [scorecard.ReviewerOutcome("question")]
    assert "0 one tap wrong (0/0, no evidence)" in scorecard.separate_group_line(
        "back-to-back without withdrawal", "B1-B2", asked, in_bars=True
    )
    assert "(B1-B2; in the bars)" in scorecard.separate_group_line(
        "back-to-back without withdrawal", "B1-B2", asked, in_bars=True
    )


@pytest.mark.parametrize(
    ("other", "said"),
    [("one_tap_unverified", "INSUFFICIENT_TRUTH"), ("gate_unknown", "UNKNOWN")],
)
def test_separate_group_lines_print_no_bound_where_the_bars_print_none(
    other: str, said: str
) -> None:
    from collections import Counter

    from scripts.evaluate_gemini_clip import _one_tap_wrong

    buckets = ["one_tap_correct", "one_tap_correct", other, other, other]
    line = scorecard.separate_group_line(
        "two people at one shelf",
        "M1-M3",
        [scorecard.ReviewerOutcome(bucket) for bucket in buckets],
        in_bars=False,
    )
    # The action bars refuse a rate for these counts; so does the separate line.
    assert _one_tap_wrong(Counter(buckets))[0] == said
    assert f"0 one tap wrong (0/2; {said})" in line
    assert "upper 95%" not in line


def test_a_relabelled_negative_is_excluded_and_false_cards_match_only_its_window() -> None:
    line = {
        "clip": "private",
        "session": "s",
        "events": [
            {"kind": "touch_no_change", "code": "N6", "trial": 1, "start_s": 2, "end_s": 4},
            {"kind": "take", "code": "N6", "trial": 2, "start_s": 20, "end_s": 22},
            {"kind": "rearrange", "code": "N8", "trial": 3, "start_s": 30, "end_s": 32},
        ],
    }
    trials, excluded = scorecard.scripted_no_change_trials(line)
    assert excluded == 1
    assert scorecard.trial_false_cards(trials, [4.5, 21], 0.5) == [True, False]
    assert scorecard.scripted_no_change_trials({**line, "session": None}) == ([], 0)


def test_idle_time_subtracts_merged_person_windows_but_keeps_environment() -> None:
    line = {
        "duration_s": 500,
        "events": [{"start_s": 100, "end_s": 120}],
        "distractors": [{"start_s": 160, "end_s": 170}],
        "environment": [{"t": 300, "code": "ir_switch"}],
    }
    assert scorecard.idle_intervals(line) == [(0.0, 40.0), (230.0, 500.0)]
    assert scorecard.false_cards_in_idle(line, [20, 100, 220, 320]) == 2
    assert scorecard.false_cards_near_environment(line, [20, 100, 220, 320]) == 1
    assert scorecard.idle_intervals({"duration_s": 100}) == [(0.0, 100.0)]
    assert (
        scorecard.idle_intervals({"duration_s": 20, "events": [{"start_s": 2, "end_s": 3}]}) == []
    )


@pytest.mark.parametrize(
    "failures,n,prefix", [(2, 20, "met:"), (3, 20, "not met:"), (2, 19, "inconclusive:")]
)
def test_no_change_rate_bar_requires_enough_trials(failures: int, n: int, prefix: str) -> None:
    verdict = scorecard.rate_bar_verdict(scorecard.RATE_BARS[0], failures, n)
    assert verdict.startswith(prefix)
    assert f"{failures}/{n}" in verdict
    assert "upper 95%" in verdict


@pytest.mark.parametrize(
    "cards,hours,prefix", [(0, 7.9, "inconclusive:"), (0, 8, "met:"), (1, 8, "not met:")]
)
def test_idle_bar_includes_environmental_false_cards(cards: int, hours: float, prefix: str) -> None:
    verdict = scorecard.idle_bar_verdict(cards, hours, cards)
    assert verdict.startswith(prefix)
    assert "upper 95%" in verdict
    assert f"IR switch or light change: {cards}" in verdict


@pytest.mark.parametrize(
    "correct,n,prefix", [(18, 20, "met:"), (17, 20, "not met:"), (18, 19, "inconclusive:")]
)
def test_two_package_bar_requires_twenty_controls(correct: int, n: int, prefix: str) -> None:
    verdict = scorecard.two_package_verdict(scorecard.TwoPackage(n, correct, 2, 5, 4, 1))
    assert verdict.startswith(prefix)
    assert f"{correct}/{n}" in verdict
    assert "excluded 2" in verdict
    assert "upper 95%" in verdict


def test_two_package_join_sorts_raw_events_like_the_label_parser() -> None:
    from types import SimpleNamespace

    line = {
        "clip": "private",
        "session": "s",
        "events": [
            {"kind": "take", "code": "Q3", "start_s": 20},
            {"kind": "putback", "code": "Q5", "start_s": 10},
            {"kind": "take", "code": "Q4", "start_s": 30},
            {"kind": "take", "code": "Q3", "start_s": 40},
        ],
    }
    actions = [
        SimpleNamespace(event_index=i, quantity=q, quantity_status=status)
        for i, q, status in [
            (0, 2, "certain"),
            (1, 2, "certain"),
            (2, 1, "certain"),
            (3, None, "unresolved"),
        ]
    ]
    truth = {"private": SimpleNamespace(actions=actions)}
    scored = {
        ("private", 0): "quantity_off",
        ("private", 1): "quantity_correct",
        ("private", 2): "quantity_off",
        ("private", 3): "quantity_unverified",
    }
    assert scorecard.two_package_controls([line], scored, truth) == scorecard.TwoPackage(
        1, 1, 2, 1, 0, 1
    )


@pytest.mark.parametrize("code", ["Q3", "Q4", "Q5"])
def test_a_two_package_trial_relabelled_unclear_is_counted_as_an_exclusion(code: str) -> None:
    result = scorecard.two_package_controls(
        [{"clip": "synthetic", "events": [{"kind": "unclear", "code": code, "start_s": 5}]}],
        {},
        {},
    )
    assert result.excluded == (0 if code == "Q5" else 1)
    assert result.mirror_excluded == (1 if code == "Q5" else 0)
    assert result.n == result.mirror_n == 0


def test_two_package_exclusions_keep_mirrors_and_relabelled_trials_visible() -> None:
    from types import SimpleNamespace

    line = {
        "clip": "synthetic",
        "session": "s",
        "events": [
            {"kind": "unclear", "code": "Q3", "start_s": 5},
            {"kind": "take", "code": "Q4", "start_s": 10},
            {"kind": "putback", "code": "Q5", "start_s": 15},
            {"kind": "unclear", "code": "Q5", "start_s": 20},
            {"kind": "take", "code": "Q3", "start_s": 25},
        ],
    }
    actions = [
        SimpleNamespace(event_index=1, quantity=None, quantity_status="unresolved"),
        SimpleNamespace(event_index=2, quantity=1, quantity_status="certain"),
        SimpleNamespace(event_index=4, quantity=2, quantity_status="certain"),
    ]
    result = scorecard.two_package_controls(
        [line],
        {("synthetic", 2): "quantity_off", ("synthetic", 4): "quantity_correct"},
        {"synthetic": SimpleNamespace(actions=actions)},
    )
    assert result.n == result.correct == 1
    assert result.excluded == 2
    assert result.mirror_n == result.mirror_correct == 0
    assert result.mirror_excluded == 2
    assert result.single_package_off == 1
    assert "Q3/Q4 excluded 2; Q5 mirror two-package: 0/0 correct; excluded 2" in (
        scorecard.two_package_verdict(result)
    )


@pytest.mark.parametrize(
    "quantity,unit,name,variant,size,expected",
    [
        (1, "carton", "Poland Spring", "", "12 pack 16.9 fl oz", 12),
        (1, "bottle", "Vitamins", "", "60 ct", 1),
        (2, "box", "Soap", "", "", 2),
    ],
)
def test_adjudicated_packages_become_counted_stock_units(
    quantity: int, unit: str, name: str, variant: str, size: str, expected: int
) -> None:
    assert scorecard.truth_stock_units(quantity, unit, name, variant, size) == expected


def test_thinking_caveat_names_the_estimate_without_claiming_invoice_reconciliation() -> None:
    assert "Whether thinking tokens are billed is unverified." not in scorecard.STANDING_CAVEATS
    assert any(
        "output = max(output, total - input)" in text and "not yet reconciled" in text
        for text in scorecard.STANDING_CAVEATS
    )
    caveat = " ".join(scorecard.STANDING_CAVEATS)
    assert "Thinking is charged" not in caveat
    assert "evaluation estimate" in caveat
    assert "X-5 is decided: bill evidenced thinking prospectively, with no rebilling" in caveat
    assert (
        "production bills thinking tokens to customer AI credit the same way for reads after "
        "WS9-T4's deploy"
    ) in caveat
    assert "not implemented" not in caveat
    assert "production does not bill thinking tokens" not in caveat


def test_idle_intervals_never_extend_beyond_the_recording() -> None:
    raw = {
        "duration_s": 100,
        "events": [{"start_s": 300, "end_s": 400}, {"start_s": -300, "end_s": -200}],
    }
    assert scorecard.idle_intervals(raw) == [(0.0, 100.0)]

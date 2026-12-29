"""The room-catalog tool: a hand-written room list drafted, linted and frozen for evaluation.

Synthetic rooms only. Nothing here reads a database or production.
"""

from __future__ import annotations

import errno
import hashlib
import json
import os
import re
import stat
import uuid
from pathlib import Path
from typing import Any

import pytest

from scripts import evaluate_gemini_clip as harness
from scripts import room_catalog as tool
from scripts.clip_contract import FrozenRoomCatalog, load_room_catalog
from scripts.reviewer_scorecard import UnitRule, suggestion_survives

HEADER = (
    "item,display_name,brand,canonical_name,package_type,canonical_unit,room_unit,quantity_on_hand"
)
#: Canonical unit left blank: the database's default, each, applies as typed (D3).
SYRUP = "syrup,Cough Syrup 500 ml,A & B,Cough Syrup,bottle,,,4"
#: A plural canonical unit and a room unit that disagrees with it.
SOAP = "soap,Hand Soap,,Hand Soap,bottle,Bottles,ea,2"
#: A canonical unit no camera reading can name.
GLOVES = "gloves,Nitrile Gloves,,Gloves,box,case,,1"
#: No canonical item at all.
LOOSE = "loose,Loose Item,,,each,,,0"
README = harness.AGENT.parent / "fixtures" / "camera" / "README.md"


def _csv(*lines: str) -> str:
    return "\n".join((HEADER, *lines)) + "\n"


def _draft(*lines: str, room: str = "test-room") -> tool.Draft:
    return tool.draft(tool.parse_rows(_csv(*lines)), room)


def _write(tmp_path: Path, *lines: str, name: str = "test-room.csv") -> Path:
    path = tmp_path / name
    path.write_text(_csv(*lines), encoding="utf-8")
    return path


def _findings(out: str) -> list[str]:
    return [line for line in out.splitlines() if line.startswith(("error ", "warning "))]


# --- Drafting --------------------------------------------------------------------


def test_ids_are_uuid5_names_under_the_tools_own_namespace() -> None:
    made = _draft(SYRUP, LOOSE)
    catalog = made.catalog
    assert catalog.room_id == str(uuid.uuid5(tool.NAMESPACE, '["room", "test-room"]'))
    syrup = made.ids["syrup"]
    assert syrup == str(uuid.uuid5(tool.NAMESPACE, '["inventory_item", "test-room", "syrup"]'))
    # Version 5 ids: never a production row's id, which the database makes as version 4.
    assert all(uuid.UUID(item.inventory_item_id).version == 5 for item in catalog.items)
    # The same draft twice gives the same ids; another room gives other row ids,
    # while the canonical product, global like canonical_items, keeps its id.
    assert _draft(SYRUP, LOOSE).catalog == catalog
    other = _draft(SYRUP, room="other-room")
    assert other.ids["syrup"] != syrup
    assert other.catalog.items[0].canonical_item_id == next(
        item.canonical_item_id for item in catalog.items if item.inventory_item_id == syrup
    )


def test_the_draft_is_the_room_catalog_the_route_would_send() -> None:
    made = _draft(SYRUP, SOAP, GLOVES, LOOSE)
    catalog = made.catalog
    assert isinstance(catalog, FrozenRoomCatalog)
    assert (catalog.contract, catalog.truncated, len(catalog.items)) == (
        "room-catalog-v1",
        False,
        4,
    )
    # Ordered by id, as room_product_catalog aggregates its rows.
    ids = [item.inventory_item_id for item in catalog.items]
    assert ids == sorted(ids)
    by_id = {item.inventory_item_id: item for item in catalog.items}
    syrup = by_id[made.ids["syrup"]]
    assert (syrup.display_name, syrup.canonical_name, syrup.brand) == (
        "Cough Syrup 500 ml",
        "Cough Syrup",
        "A & B",
    )
    # The list shows the clean units: the package one counted unit is.
    assert [by_id[made.ids[key]].unit_name for key in ("syrup", "soap", "gloves")] == [
        "bottle",
        "bottle",
        "box",
    ]
    loose = by_id[made.ids["loose"]]
    assert (loose.canonical_item_id, loose.canonical_name, loose.unit_name, loose.brand) == (
        None,
        "",
        "",
        "",
    )


def test_an_empty_room_is_an_empty_list() -> None:
    catalog = _draft().catalog
    assert (catalog.truncated, catalog.items) == (False, ())


def test_more_than_a_hundred_rows_is_the_empty_truncated_list_production_sends() -> None:
    rows = [f"item-{n},Item {n},,Item {n},bottle,,,1" for n in range(101)]
    made = _draft(*rows)
    assert (made.catalog.truncated, made.catalog.items) == (True, ())
    assert [finding.code for finding in tool.lint_draft(made) if finding.level == "error"] == [
        "too_many_rows"
    ]


# --- The synthetic snapshot ------------------------------------------------------


def test_jsonb_text_orders_keys_by_length_then_bytes_and_spaces_like_postgres() -> None:
    value: dict[str, object] = {
        "unit_name": "",
        "room_unit": "x",
        "brand": None,
        "a": [True, False, 1, []],
        "b": {},
    }
    assert tool.jsonb_text(value) == (
        '{"a": [true, false, 1, []], "b": {}, "brand": null, "room_unit": "x", "unit_name": ""}'
    )
    # escape_json: quote, backslash, the named controls, other controls as lowercase
    # \u00XX; everything else, non-ASCII included, as written.
    assert (
        tool.jsonb_text('a"b\\c\n\t\x01\x1f\x7f\u00e9')
        == '"a\\"b\\\\c\\n\\t\\u0001\\u001f\x7f\u00e9"'
    )


def test_the_snapshot_is_the_sql_formula_over_a_synthetic_organization() -> None:
    made = _draft("syrup,Cough Syrup 500 ml,B,Cough Syrup,bottle,,,4", room="r")
    [item] = made.catalog.items
    assert item.canonical_item_id is not None
    text = (
        '{"items": [{"brand": "B", "room_unit": "", "unit_name": "bottle", '
        '"display_name": "Cough Syrup 500 ml", "canonical_name": "Cough Syrup", '
        f'"canonical_unit": "bottle", "canonical_item_id": "{item.canonical_item_id}", '
        f'"inventory_item_id": "{item.inventory_item_id}"}}], '
        f'"room_id": "{made.catalog.room_id}", "contract": "room-catalog-v1", '
        f'"organization_id": "{tool.SYNTHETIC_ORGANIZATION_ID}"}}'
    )
    assert made.catalog.snapshot_id == "sha256:" + hashlib.sha256(text.encode()).hexdigest()


def test_the_snapshot_moves_with_identity_and_units_never_with_counts() -> None:
    base = _draft(SYRUP).catalog.snapshot_id
    assert _draft(SYRUP.replace(",4", ",9")).catalog.snapshot_id == base
    assert _draft(SYRUP.replace("bottle", "jar")).catalog.snapshot_id != base
    assert _draft(SYRUP.replace("A & B", "A&B")).catalog.snapshot_id != base


# --- Gate-facts profiles -----------------------------------------------------------


def test_the_clean_profile_is_a_correctly_configured_room() -> None:
    made = _draft(SYRUP, SOAP, GLOVES, LOOSE)
    facts = made.facts("clean")
    assert (facts.profile, facts.room_catalog_sha256, facts.cameras_in_room) == (
        "clean",
        made.catalog.sha256,
        1,
    )
    rows = {row.inventory_item_id: row for row in facts.rows}
    assert [
        (rows[made.ids[key]].canonical_unit, rows[made.ids[key]].room_unit)
        for key in ("syrup", "soap", "gloves", "loose")
    ] == [("bottle", None), ("bottle", None), ("box", None), (None, None)]
    assert rows[made.ids["syrup"]].quantity_on_hand == 4
    assert [row.inventory_item_id for row in facts.rows] == [
        item.inventory_item_id for item in made.catalog.items
    ]


def test_the_as_typed_profile_keeps_units_as_typed_and_the_database_default() -> None:
    made = _draft(SYRUP, SOAP, GLOVES, LOOSE)
    facts = made.facts("as_typed", cameras_in_room=2)
    assert (facts.profile, facts.room_catalog_sha256, facts.cameras_in_room) == (
        "as_typed",
        made.catalog.sha256,
        2,
    )
    rows = {row.inventory_item_id: row for row in facts.rows}
    assert [
        (rows[made.ids[key]].canonical_unit, rows[made.ids[key]].room_unit)
        for key in ("syrup", "soap", "gloves", "loose")
    ] == [("each", None), ("Bottles", "ea"), ("case", None), (None, None)]


def _survives(
    made: tool.Draft, profile: tool.Profile, key: str, package: str, rule: UnitRule = "155026"
) -> str:
    state = tool.gate_state(made.catalog, made.facts(profile))
    assert state is not None
    selection = {
        "contract": "room-catalog-v1",
        "snapshot_id": made.catalog.snapshot_id,
        "status": "matched",
        "inventory_item_id": made.ids[key],
    }
    return suggestion_survives(
        selection, state=state, package_type=package, delta=-1, rule=rule
    ).code


def test_the_replica_reads_each_profile_as_the_gate_would() -> None:
    made = _draft(SYRUP, SOAP, GLOVES, LOOSE)
    assert [
        _survives(made, "clean", key, package)
        for key, package in (("syrup", "bottle"), ("soap", "bottle"), ("gloves", "box"))
    ] == ["G1", "G1", "G1"]
    assert _survives(made, "clean", "loose", "each") == "G7"
    # As typed, the default canonical each survives only a reading of each (D3) ...
    assert _survives(made, "as_typed", "syrup", "bottle") == "G2"
    assert _survives(made, "as_typed", "syrup", "each") == "G1"
    # ... a plural unit folds only under the proposed synonyms, and the room unit
    # still disagrees; a case is never a camera package.
    assert _survives(made, "as_typed", "soap", "bottle") == "G2"
    assert _survives(made, "as_typed", "soap", "bottle", "synonyms-v1") == "G3"
    assert _survives(made, "as_typed", "gloves", "box", "synonyms-v1") == "G2"
    # Under room-unit-v1 the room unit is the unit: soap is counted 'ea', which is no
    # bottle; the other rows are judged on their canonical unit, as before.
    assert _survives(made, "as_typed", "soap", "bottle", "room-unit-v1") == "G2"
    assert _survives(made, "as_typed", "syrup", "bottle", "room-unit-v1") == "G2"
    assert _survives(made, "as_typed", "syrup", "each", "room-unit-v1") == "G1"
    assert _survives(made, "as_typed", "gloves", "box", "room-unit-v1") == "G2"
    assert [
        _survives(made, "clean", key, package, "room-unit-v1")
        for key, package in (("syrup", "bottle"), ("soap", "bottle"), ("gloves", "box"))
    ] == ["G1", "G1", "G1"]
    assert tool.gate_state(None, None) is None


# --- Refusals and lints ----------------------------------------------------------


@pytest.mark.parametrize(
    ("text", "said"),
    [
        (HEADER.replace(",room_unit", "") + "\n", "missing column room_unit"),
        (HEADER + ",notes\n", "unknown column notes"),
        (_csv(SYRUP, SYRUP.replace("Cough Syrup 500 ml", "Other")), "line 3: item syrup repeats"),
        (_csv(" ,Unnamed,,,bottle,,,1"), "line 2: item is empty"),
        (_csv("x, ,,,bottle,,,1"), "line 2: display_name is empty"),
        (_csv("x,X,,X,case,,,1"), "line 2: package_type must be one of"),
        (_csv("x,X,,X,Bottle,,,1"), "line 2: package_type must be one of"),
        (_csv("x,X,,X,bottle,,,-1"), "line 2: quantity_on_hand"),
        (_csv("x,X,,X,bottle,,,1.5"), "line 2: quantity_on_hand"),
        (_csv("x,X,,X,bottle,,,2147483648"), "line 2: quantity_on_hand"),
        (_csv("x,X,,,bottle,each,,1"), "line 2: canonical_unit needs a canonical_name"),
        (_csv("x,X\x00,,X,bottle,,,1"), "line 2: display_name holds a NUL"),
        (_csv("x,X,,X,bottle,,,1,extra"), "line 2: 9 cells"),
        ("", "missing column"),
    ],
)
def test_a_malformed_csv_is_refused_with_its_line(text: str, said: str) -> None:
    with pytest.raises(ValueError, match=re.escape(said)):
        tool.parse_rows(text)


def test_text_over_the_routes_limits_is_refused() -> None:
    with pytest.raises(ValueError, match="display_name"):
        _draft(f"x,{'d' * 501},,X,bottle,,,1")


def test_lints_name_what_the_gate_would_refuse_as_typed() -> None:
    made = _draft(SYRUP, SOAP, GLOVES, LOOSE)
    # Under the deployed rule soap is counted in its room unit, 'ea', which is no
    # bottle; nothing is judged against the plural canonical unit any more.
    findings = tool.lint_draft(made)
    said = {(finding.level, finding.code, finding.label) for finding in findings}
    assert said == {
        ("warning", "package_differs", "syrup"),
        ("warning", "package_differs", "soap"),
        ("warning", "unit_outside_enum", "gloves"),
    }
    messages = {(finding.code, finding.label): finding.message for finding in findings}
    differs = messages["package_differs", "syrup"]
    assert "G2" in differs and "D3" in differs
    assert differs.startswith("canonical unit 'each' ")
    soap = messages["package_differs", "soap"]
    assert soap.startswith("room unit 'ea' ") and "G2" in soap and "D3" in soap
    assert "no true synonym" in messages["unit_outside_enum", "gloves"]
    assert not any(finding.code == "room_unit_mismatch" for finding in findings)
    assert not any("proposed" in finding.message for finding in findings)
    assert not any("reconcile" in finding.message for finding in findings)
    # The clean profile is clean by construction, under either rule.
    assert tool.lint_facts(made.catalog, made.facts("clean")) == []
    assert tool.lint_facts(made.catalog, made.facts("clean"), rule="155026") == []


def test_lints_under_the_rule_before_the_fold_name_what_the_fold_changes() -> None:
    made = _draft(SYRUP, SOAP, GLOVES, LOOSE)
    findings = tool.lint_draft(made, rule="155026")
    said = {(finding.level, finding.code, finding.label) for finding in findings}
    assert said == {
        ("warning", "package_differs", "syrup"),
        ("warning", "unit_outside_enum", "soap"),
        ("warning", "room_unit_mismatch", "soap"),
        ("warning", "unit_outside_enum", "gloves"),
    }
    messages = {(finding.code, finding.label): finding.message for finding in findings}
    assert all("room-unit-v1" in finding.message for finding in findings)
    assert "room-unit-v1 does not change this" in messages["package_differs", "syrup"]
    assert "room-unit-v1 folds it to 'bottle'" in messages["unit_outside_enum", "soap"]
    assert "room-unit-v1 does not fold it" in messages["unit_outside_enum", "gloves"]
    assert (
        "room-unit-v1 judges the row by its room unit 'ea' instead"
        in messages["room_unit_mismatch", "soap"]
    )


def test_a_camera_word_that_is_not_the_rows_package_is_a_warning() -> None:
    [finding] = tool.lint_draft(_draft("jam,Jam,,Jam,jar,can,,1"))
    assert (finding.code, finding.label) == ("package_differs", "jam")
    assert "('jar')" in finding.message and "G2" in finding.message
    assert "room-unit-v1 folds only true unit synonyms (D2) and a jar as a bottle (D3d)" in (
        finding.message
    )
    # Only canonical each is decision D3's rule.
    assert "canonical each" not in finding.message


def test_a_jar_and_a_bottle_are_one_container_under_the_deployed_rule() -> None:
    # D3d: the gate keys a jar as a bottle on the reading's side and the room's alike.
    made = _draft("jam,Jam,,Jam,jar,bottle,,1", "tabs,Tablets,,Tablets,jar,jar,Bottle,1")
    assert tool.lint_draft(made) == []
    assert tool.lint_catalog(made.catalog, made.facts("clean")) == []
    assert tool.lint_catalog(made.catalog, made.facts("as_typed")) == []
    # The rule before the fold names what it changed.
    findings = tool.lint_draft(made, rule="synonyms-v1")
    messages = {(finding.code, finding.label): finding.message for finding in findings}
    assert set(messages) == {("package_differs", "jam"), ("room_unit_mismatch", "tabs")}
    differs = messages["package_differs", "jam"]
    assert "room-unit-v1 changes this: it keys 'bottle' and 'jar' alike" in differs
    assert "room-unit-v1 reconciles them" in messages["room_unit_mismatch", "tabs"]
    # A jar is no can, under any rule.
    [finding] = tool.lint_draft(_draft("jam,Jam,,Jam,jar,can,,1"), rule="synonyms-v1")
    assert "room-unit-v1 does not change this" in finding.message
    # synonyms-v2 already keyed a jar as a bottle; only its room-unit check differs.
    assert tool.lint_draft(made, rule="synonyms-v2") == []


def test_a_frozen_list_names_a_listed_camera_word_as_itself() -> None:
    # The deployed rule keys a jar as a bottle (D3d), yet a frozen list that shows
    # 'jar' warns about the jar, word for word as the CSV it came from does.
    made = _draft("jam,Jam,,Jam,jar,can,,1")
    [from_csv] = tool.lint_draft(made)
    [frozen] = tool.lint_catalog(made.catalog, made.facts("as_typed"))
    assert (frozen.code, frozen.label) == ("package_differs", "Jam")
    assert frozen.message == from_csv.message
    assert "('jar')" in frozen.message and "('bottle')" not in frozen.message
    # A listed camera word is itself; any other unit falls back to its deployed key.
    units = ("jar", "JAR", "Jars", "ea", "case")
    assert [tool._package_word(unit) for unit in units] == ["jar", "jar", "bottle", "each", None]


def test_a_room_unit_synonym_matches_and_the_old_rule_names_the_fold() -> None:
    made = _draft("x,X,,X,each,each,ea,1")
    assert not [f for f in tool.lint_draft(made) if f.code == "room_unit_mismatch"]
    [finding] = [f for f in tool.lint_draft(made, rule="155026") if f.code == "room_unit_mismatch"]
    assert "room-unit-v1 reconciles them" in finding.message


def test_under_the_deployed_rule_a_room_unit_is_the_unit_it_is_judged_in() -> None:
    # A shared product counted each, whose room counts it in bottles, is clean now;
    # the rule before it named the disagreement and lost the one tap.
    made = _draft("rinse,Rinse,,Rinse,bottle,each,bottle,3")
    assert tool.lint_draft(made) == []
    old = {(finding.code, finding.label) for finding in tool.lint_draft(made, rule="synonyms-v2")}
    assert old == {("package_differs", "rinse"), ("room_unit_mismatch", "rinse")}
    # A room unit that is no camera word is named as the room unit.
    [finding] = tool.lint_draft(_draft("gauze,Gauze,,Gauze,box,box,case,3"))
    assert (finding.code, finding.label) == ("unit_outside_enum", "gauze")
    assert finding.message.startswith("room unit 'case' ")


def test_two_rows_of_one_canonical_product_are_an_error() -> None:
    made = _draft(SYRUP, "syrup-2,Cough Syrup again,,cough  SYRUP,bottle,,,1")
    [error] = [finding for finding in tool.lint_draft(made) if finding.level == "error"]
    assert (error.code, error.label) == ("duplicate_canonical", "syrup, syrup-2")
    assert "one active row per product" in error.message


# --- Gate facts on disk ---------------------------------------------------------------


def _facts_file(tmp_path: Path, made: tool.Draft, **changes: Any) -> Path:
    raw = made.facts("clean").wire()
    raw.update(changes)
    path = tmp_path / "facts.json"
    path.write_text(json.dumps(raw), encoding="utf-8")
    return path


def test_gate_facts_round_trip_and_bind_their_catalog(tmp_path: Path) -> None:
    made = _draft(SYRUP, LOOSE)
    loaded = tool.load_gate_facts(_facts_file(tmp_path, made), made.catalog)
    assert loaded == made.facts("clean")
    assert [row.canonical_unit for row in loaded.gate_rows()] == [
        row.canonical_unit for row in loaded.rows
    ]


@pytest.mark.parametrize(
    ("change", "said"),
    [
        ({"room_catalog_sha256": "0" * 64}, "another room catalog"),
        ({"cameras_in_room": 0}, "cameras_in_room"),
        ({"profile": "tidy"}, "profile"),
        ({"note": "x"}, "note"),
        ({"rows": []}, "exactly the catalog's rows"),
    ],
)
def test_gate_facts_that_do_not_describe_the_catalog_are_refused(
    tmp_path: Path, change: dict[str, Any], said: str
) -> None:
    made = _draft(SYRUP, LOOSE)
    with pytest.raises(ValueError, match=said):
        tool.load_gate_facts(_facts_file(tmp_path, made, **change), made.catalog)


def test_a_gate_row_must_join_the_catalogs_canonical_item(tmp_path: Path) -> None:
    made = _draft(SYRUP, LOOSE)
    raw = made.facts("clean").wire()
    for row in raw["rows"]:
        if row["canonical_item_id"] is None:
            row["canonical_item_id"] = "55555555-5555-4555-8555-555555555555"
            row["canonical_unit"] = "each"
    path = tmp_path / "facts.json"
    path.write_text(json.dumps(raw), encoding="utf-8")
    with pytest.raises(ValueError, match="canonical item"):
        tool.load_gate_facts(path, made.catalog)


def _spliced_sidecar(tmp_path: Path, made: tool.Draft, old: str, new: str) -> Path:
    """The clean sidecar's own JSON text with ``old`` (found exactly once) made ``new``."""
    text = json.dumps(made.facts("clean").wire())
    assert text.count(old) == 1
    path = tmp_path / "facts.json"
    path.write_text(text.replace(old, new), encoding="utf-8")
    return path


@pytest.mark.parametrize(
    ("old", "new", "key"),
    [
        ('{"schema"', '{"profile": "as_typed", "schema"', "profile"),
        ('[{"', '[{"quantity_on_hand": 9, "', "quantity_on_hand"),
    ],
    ids=["top-level", "in-a-row"],
)
def test_a_repeated_key_in_gate_facts_is_refused_not_read_as_its_last_value(
    tmp_path: Path, old: str, new: str, key: str
) -> None:
    made = _draft(SYRUP)
    path = _spliced_sidecar(tmp_path, made, old, new)
    # Read as plain JSON, the last value wins and the sidecar is a valid clean one.
    plain = json.loads(path.read_text(encoding="utf-8"))
    assert tool.GateFacts.model_validate(plain) == made.facts("clean")
    with pytest.raises(ValueError, match=f"duplicate JSON key: {key}"):
        tool.load_gate_facts(path, made.catalog)


@pytest.mark.parametrize(
    ("old", "new", "said"),
    [
        ('"quantity_on_hand": 4', '"quantity_on_hand": NaN', "not JSON: NaN"),
        ('"cameras_in_room": 1', '"cameras_in_room": Infinity', "not JSON: Infinity"),
    ],
    ids=["NaN", "Infinity"],
)
def test_gate_facts_files_are_strict_json(tmp_path: Path, old: str, new: str, said: str) -> None:
    made = _draft(SYRUP)
    with pytest.raises(ValueError, match=said):
        tool.load_gate_facts(_spliced_sidecar(tmp_path, made, old, new), made.catalog)
    path = tmp_path / "not-json.json"
    path.write_text("not json", encoding="utf-8")
    with pytest.raises(ValueError, match="Expecting value"):
        tool.load_gate_facts(path, made.catalog)


def test_a_canonical_unit_needs_a_canonical_item() -> None:
    with pytest.raises(ValueError, match="canonical"):
        tool.FactRow.model_validate(
            {
                "inventory_item_id": "22222222-2222-4222-8222-222222222222",
                "canonical_item_id": None,
                "canonical_unit": "each",
                "room_unit": None,
                "quantity_on_hand": 0,
            }
        )


# --- The command line ------------------------------------------------------------


def test_draft_writes_the_room_list_beside_the_csv(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    source = _write(tmp_path, SYRUP, SOAP, GLOVES, LOOSE)
    assert tool.main(["draft", str(source)]) == 0
    written = load_room_catalog(tmp_path / "test-room.draft.json")
    rows = tool.parse_rows(source.read_text(encoding="utf-8"))
    assert written == tool.draft(rows, "test-room").catalog
    out = capsys.readouterr().out
    assert f"contents sha256 {written.sha256}" in out
    assert "warning unit_outside_enum: gloves" in out
    # A draft is a preview: drafting again replaces it.
    assert tool.main(["draft", str(source)]) == 0


def test_draft_and_freeze_write_nothing_while_a_lint_error_stands(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    source = _write(tmp_path, SYRUP, "again,Again,,Cough Syrup,bottle,,,1")
    assert tool.main(["draft", str(source)]) == 1
    assert tool.main(["freeze", str(source)]) == 1
    assert "error duplicate_canonical" in capsys.readouterr().out
    assert sorted(path.name for path in tmp_path.iterdir()) == ["test-room.csv"]


def test_freeze_writes_a_read_only_catalog_its_gate_facts_and_provenance(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    source = _write(tmp_path, SYRUP, SOAP, GLOVES, LOOSE, name="cabinet.csv")
    out = tmp_path / "frozen" / "cabinet.json"
    assert tool.main(["freeze", str(source), "--out", str(out), "--cameras-in-room", "2"]) == 0
    printed = capsys.readouterr().out
    catalog = load_room_catalog(out)
    rows = tool.parse_rows(source.read_text(encoding="utf-8"))
    assert catalog == tool.draft(rows, "cabinet").catalog
    assert f"contents sha256 {catalog.sha256}" in printed
    clean = tool.load_gate_facts(out.with_name("cabinet.gate.json"), catalog)
    typed = tool.load_gate_facts(out.with_name("cabinet.as_typed.gate.json"), catalog)
    assert (clean.profile, typed.profile, clean.cameras_in_room) == ("clean", "as_typed", 2)
    provenance_path = out.with_name("cabinet.provenance.json")
    provenance = json.loads(provenance_path.read_text(encoding="utf-8"))
    assert provenance["schema"] == "room-catalog-provenance-v1"
    assert provenance["room"] == "cabinet"
    assert provenance["source"] == {
        "name": "cabinet.csv",
        "sha256": hashlib.sha256(source.read_bytes()).hexdigest(),
    }
    assert provenance["room_catalog"]["contents_sha256"] == catalog.sha256
    assert provenance["snapshot_id"] == catalog.snapshot_id
    assert "unverified" in provenance["snapshot_basis"]
    assert [entry["profile"] for entry in provenance["gate_facts"]] == ["clean", "as_typed"]
    assert provenance["tool_sha256"] == tool.TOOL_SHA256
    # No local path is recorded, only names and hashes.
    text = provenance_path.read_text(encoding="utf-8")
    assert str(tmp_path) not in text and tmp_path.as_posix() not in text
    for path in out.parent.iterdir():
        assert not stat.S_IMODE(path.stat().st_mode) & stat.S_IWRITE, path.name
    # Frozen means never overwritten: a second freeze is refused before writing.
    with pytest.raises(SystemExit) as error:
        tool.main(["freeze", str(source), "--out", str(out)])
    assert error.value.code == 2
    assert "already frozen" in capsys.readouterr().err


def test_freeze_defaults_its_outputs_beside_the_csv(tmp_path: Path) -> None:
    source = _write(tmp_path, SYRUP)
    assert tool.main(["freeze", str(source)]) == 0
    assert sorted(path.name for path in tmp_path.iterdir()) == [
        "test-room.as_typed.gate.json",
        "test-room.csv",
        "test-room.gate.json",
        "test-room.json",
        "test-room.provenance.json",
    ]


def test_a_freeze_that_fails_part_way_removes_what_it_wrote(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    source = _write(tmp_path, SYRUP)
    real_chmod = os.chmod

    def refused(path: str | os.PathLike[str], mode: int, **kwargs: Any) -> None:
        # The third file is made and written, and then cannot be made read-only.
        if Path(path).name == "test-room.as_typed.gate.json" and not mode & stat.S_IWRITE:
            raise PermissionError(errno.EACCES, "Access is denied", str(path))
        real_chmod(path, mode, **kwargs)

    monkeypatch.setattr(os, "chmod", refused)
    with pytest.raises(SystemExit) as error:
        tool.main(["freeze", str(source)])
    assert error.value.code == 2
    said = capsys.readouterr().err
    assert "test-room.as_typed.gate.json cannot be written" in said and "nothing frozen" in said
    assert sorted(path.name for path in tmp_path.iterdir()) == ["test-room.csv"]
    # Nothing is left to refuse a second freeze as already frozen.
    monkeypatch.undo()
    assert tool.main(["freeze", str(source)]) == 0


def test_a_file_a_failed_freeze_cannot_remove_is_named(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    source = _write(tmp_path, SYRUP)
    real_write = tool._write_read_only
    real_unlink = Path.unlink

    def full(path: Path, text: str, created: list[Path]) -> None:
        real_write(path, text, created)
        if path.name == "test-room.gate.json":
            raise OSError(errno.ENOSPC, "No space left on device")

    def held(self: Path, missing_ok: bool = False) -> None:
        if self.name == "test-room.json":
            raise PermissionError(errno.EACCES, "The file is in use")
        real_unlink(self, missing_ok)

    monkeypatch.setattr(tool, "_write_read_only", full)
    monkeypatch.setattr(Path, "unlink", held)
    with pytest.raises(SystemExit) as error:
        tool.main(["freeze", str(source)])
    assert error.value.code == 2
    said = capsys.readouterr().err
    assert "test-room.gate.json cannot be written" in said
    assert "remove test-room.json by hand" in said
    monkeypatch.undo()
    assert sorted(path.name for path in tmp_path.iterdir()) == ["test-room.csv", "test-room.json"]


def test_a_failed_freeze_never_removes_a_file_it_did_not_write(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    source = _write(tmp_path, SYRUP)
    real_write = tool._write_read_only

    def raced(path: Path, text: str, created: list[Path]) -> None:
        if path.name == "test-room.provenance.json":
            path.write_text("made by someone else after the check", encoding="utf-8")
        real_write(path, text, created)

    monkeypatch.setattr(tool, "_write_read_only", raced)
    with pytest.raises(SystemExit) as error:
        tool.main(["freeze", str(source)])
    assert error.value.code == 2
    assert "nothing frozen" in capsys.readouterr().err
    assert sorted(path.name for path in tmp_path.iterdir()) == [
        "test-room.csv",
        "test-room.provenance.json",
    ]
    provenance = tmp_path / "test-room.provenance.json"
    assert provenance.read_text(encoding="utf-8") == "made by someone else after the check"


@pytest.mark.parametrize("command", ["draft", "freeze"])
def test_an_output_folder_that_cannot_be_made_is_a_usage_error(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], command: str
) -> None:
    source = _write(tmp_path, SYRUP)
    blocker = tmp_path / "blocker"
    blocker.write_text("a file, not a folder", encoding="utf-8")
    with pytest.raises(SystemExit) as error:
        tool.main([command, str(source), "--out", str(blocker / "room.json")])
    assert error.value.code == 2
    assert "cannot be written" in capsys.readouterr().err
    assert sorted(path.name for path in tmp_path.iterdir()) == ["blocker", "test-room.csv"]


@pytest.mark.parametrize("command", ["draft", "freeze"])
def test_every_writer_is_refused_inside_a_git_checkout(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], command: str
) -> None:
    source = _write(tmp_path, SYRUP)
    inside = harness.AGENT / "never-written-by-tests" / "room.json"
    with pytest.raises(SystemExit) as error:
        tool.main([command, str(source), "--out", str(inside)])
    assert error.value.code == 2
    assert "inside the git checkout" in capsys.readouterr().err
    assert not inside.parent.exists()


@pytest.mark.parametrize("command", ["draft", "freeze"])
def test_outputs_must_be_json_files(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], command: str
) -> None:
    source = _write(tmp_path, SYRUP)
    with pytest.raises(SystemExit):
        tool.main([command, str(source), "--out", str(tmp_path / "room.txt")])
    assert ".json" in capsys.readouterr().err
    assert sorted(path.name for path in tmp_path.iterdir()) == ["test-room.csv"]


def test_validate_a_csv_reports_lints_and_fails_only_on_errors(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    assert tool.main(["validate", str(_write(tmp_path, SYRUP, GLOVES))]) == 0
    out = capsys.readouterr().out
    assert "warning package_differs: syrup" in _findings(out)[0]
    assert "as_typed" in out
    duplicate = _write(tmp_path, SYRUP, "again,Again,,Cough Syrup,bottle,,,1", name="dup.csv")
    assert tool.main(["validate", str(duplicate)]) == 1


def test_validate_a_frozen_catalog_with_its_gate_facts(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    source = _write(tmp_path, SYRUP, SOAP, GLOVES, LOOSE)
    assert tool.main(["freeze", str(source)]) == 0
    capsys.readouterr()
    catalog = tmp_path / "test-room.json"
    typed = tmp_path / "test-room.as_typed.gate.json"
    assert tool.main(["validate", str(catalog), "--gate-facts", str(typed)]) == 0
    out = capsys.readouterr().out
    assert f"contents sha256 {load_room_catalog(catalog).sha256}" in out
    assert any(line.startswith("warning package_differs: Hand Soap") for line in _findings(out))
    clean = tmp_path / "test-room.gate.json"
    assert tool.main(["validate", str(catalog), "--gate-facts", str(clean)]) == 0
    assert _findings(capsys.readouterr().out) == []
    # Gate facts of another room never validate against this one.
    assert tool.main(["freeze", str(_write(tmp_path, LOOSE, name="other.csv"))]) == 0
    capsys.readouterr()
    other = tmp_path / "other.gate.json"
    assert tool.main(["validate", str(catalog), "--gate-facts", str(other)]) == 1
    assert "another room catalog" in capsys.readouterr().out


def _label_and_message(line: str) -> tuple[str, str, str]:
    """A printed finding as (level and code, label, message)."""
    code, label, message = line.split(": ", 2)
    return code, label, message


def test_a_frozen_catalog_with_its_as_typed_facts_lints_as_its_csv_does(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    source = _write(tmp_path, SYRUP, SOAP, GLOVES, LOOSE)
    assert tool.main(["validate", str(source)]) == 0
    from_csv = [_label_and_message(line) for line in _findings(capsys.readouterr().out)]
    assert ("warning package_differs", "syrup") in [(code, label) for code, label, _ in from_csv]
    assert tool.main(["freeze", str(source)]) == 0
    catalog = tmp_path / "test-room.json"
    typed = tmp_path / "test-room.as_typed.gate.json"
    capsys.readouterr()
    assert tool.main(["validate", str(catalog), "--gate-facts", str(typed)]) == 0
    frozen = [_label_and_message(line) for line in _findings(capsys.readouterr().out)]
    # The same warnings, D3's included: the CSV names a row by its item key, the
    # list by its display name, and a frozen list shows each row's package.
    names = {"syrup": "Cough Syrup 500 ml", "soap": "Hand Soap", "gloves": "Nitrile Gloves"}
    expected = sorted((code, names[label], message) for code, label, message in from_csv)
    assert sorted(frozen) == expected
    # Ids are compared as the binding compares them, whatever their case.
    raw = json.loads(typed.read_text(encoding="utf-8"))
    for row in raw["rows"]:
        row["inventory_item_id"] = row["inventory_item_id"].upper()
    upper = tmp_path / "upper.as_typed.gate.json"
    upper.write_text(json.dumps(raw), encoding="utf-8")
    assert tool.main(["validate", str(catalog), "--gate-facts", str(upper)]) == 0
    assert sorted(_label_and_message(line) for line in _findings(capsys.readouterr().out)) == (
        expected
    )


def _hand_made(tmp_path: Path, items: list[dict[str, Any]]) -> Path:
    raw = {
        "contract": "room-catalog-v1",
        "snapshot_id": "sha256:" + "a" * 64,
        "room_id": "11111111-1111-4111-8111-111111111111",
        "truncated": False,
        "items": items,
    }
    path = tmp_path / "hand-made.json"
    path.write_text(json.dumps(raw), encoding="utf-8")
    return path


def _item(n: int, canonical: str | None, unit: str = "bottle") -> dict[str, Any]:
    return {
        "inventory_item_id": f"22222222-2222-4222-8222-{n:012d}",
        "canonical_item_id": canonical,
        "display_name": f"Item {n}",
        "canonical_name": "",
        "brand": "",
        "unit_name": unit,
    }


def test_validate_a_hand_made_json_catalog(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    shared = "44444444-4444-4444-8444-444444444444"
    path = _hand_made(tmp_path, [_item(1, shared), _item(2, shared.upper(), "case")])
    assert tool.main(["validate", str(path)]) == 1
    found = _findings(capsys.readouterr().out)
    assert any(line.startswith("error duplicate_canonical: Item 1, Item 2") for line in found)
    assert any(line.startswith("warning unit_outside_enum: Item 2") for line in found)
    many = _hand_made(tmp_path, [_item(n, None) for n in range(101)])
    assert tool.main(["validate", str(many)]) == 1
    assert "error too_many_rows" in capsys.readouterr().out
    broken = _hand_made(tmp_path, [{**_item(1, None), "unit_name": 3}])
    assert tool.main(["validate", str(broken)]) == 1
    assert "error invalid_catalog" in capsys.readouterr().out


# --- The README -------------------------------------------------------------------


def _readme_commands() -> list[str]:
    text = README.read_text(encoding="utf-8")
    commands: list[str] = []
    for block in re.findall(r"^```[a-z]*\n(.*?)^```", text, flags=re.MULTILINE | re.DOTALL):
        for line in block.replace("\\\n", " ").splitlines():
            if "scripts.room_catalog" in line:
                commands.append(line.split("scripts.room_catalog", 1)[1].strip())
    return commands

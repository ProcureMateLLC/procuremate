"""What a facility reviewer is left to do with each real shelf action: the scorecard.

It scores room-catalog-v1 review readings and, since migration ``20261013033052``,
counted ones (room-catalog-v2): a counted reading meets the same suggestion gate
with one exception. Its before count is diagnostic for a person confirming the
card; since ``20261018190000`` only automatic writes require that count to match
the room record. Automatic stock transitions stay outside this replica: an accepted
exact policy, or autonomous mode (``20261022200000``, PM-497, with its drift writes
and sealed-package backstop since ``20261023193000`` and new-product intake since
``20261024010000``), applies a reading without a person. These paths preserve the
suggestion stamp the replica answers for, which the gate writes before them.
New-product creation is tested by camera_new_product and its concurrency pgTAP
suite; this replica scores the review path, every workspace's default. The counted
pieces, line by line:

- ``20261013033052:29-75`` ``valid_stock_quantity``: whether the database accepts
  a counted reading's evidence (the stored summary's shape, every observed name word
  in the label, the counts' digits and range, packs times units equal to the
  quantity, a sealed drink pack's printed count, and before/after moving by the
  quantity), with ``20261013033052:11-24`` ``printed_drink_pack_count``
  (``QUANTITY_AUTHORITY``).
- ``20261024062000:99-102`` (``catalog_row_reason``, with the flag computed at
  ``:260``; ``20261023060000:221-225``, ``20261022200000:154-158`` and
  ``20261013033052:264-268`` before it) a
  counted ``individual`` reading the database accepts is no G2 ``unit_mismatch`` on a
  row counted ``each`` (``suggestion_survives``'s ``counted_individual``), under
  ``room-unit-v1`` only (``CURRENT_GATE_AUTHORITY``).
- ``20261024010000:882-900`` (``20261018190000:131-143`` before it) the approval
  trigger compares accepted ``before`` evidence with the record only when
  ``reviewed_by`` is null (automatic writes), and not for a drift write.
  A person can confirm a differing shelf count if the other approval guards pass.
  ``StockRecord`` starts at the gate facts' on-hand and moves by one taps the database
  can accept, in capture order: a model
  of the room's records, not the shelf. The stock-order holds in ``20261018190000``
  are outside the replica; its synthetic run confirms in capture order and models
  no independent counts or undos.

Every take or put-back also gets a count bucket (``QUANTITY_BUCKETS``) and, for a
counted card, a starting-count bucket (``BEFORE_BUCKETS``), beside its one
reviewer bucket. The counted branch is also checked by the camera_stock_quantity and
camera_semantic_concurrency pgTAP tests.

The authority for the suggestion gate is migration ``20261012180000``
(``supabase/migrations/20261012180000_camera_room_unit_gate_add_from_reading.sql``,
the room-catalog branch of ``public.apply_semantic_camera_result``, lines
133-211), with ``public.camera_product_text`` from migration ``20260903032843``
(lines 8-13) and ``camera_attribution.camera_unit_key`` from ``20261011160123``
(which keys the observed package as well as the room's units). The selection
checks are those of the ``20261006155026`` branch; ``20261009141116`` added the
``summary.catalog_suggestion`` stamp, and ``20261012180000`` evaluates the row
checks one at a time so the stamp names the first that fails, and compares the
package with the row's own unit (rule ``room-unit-v1``). The SQL is the only
runtime implementation. This module is the evaluator's replica of it, and
``fixtures/camera/catalog-gate-cases.json`` holds the cases both must answer
alike (``scripts/gate_cases_sql.py`` turns them into pgTAP). Nothing here can
change a count. Pure: it reads only that case file and the outcome files
``compare`` is given.

The replica, line by line (lines of 20261012180000). A catalog choice survives
only if every condition holds; when several fail, the code is the first that
fails, in this order:

- ``:139-142`` the selection is a JSON object with exactly the four contract keys
  and contract ``room-catalog-v1``; else G10 ``malformed_selection``.
- ``:143`` its status is ``matched``. ``not_on_list`` or ``uncertain`` is G0
  ``not_matched`` (G11 ``demoted_by_route`` when the caller knows the model had
  matched and the route turned that into ``uncertain``,
  ``scripts/clip_contract.py`` ``CatalogClipContract.parse_reading``); a status
  the contract does not know is G10.
- ``:144-147`` ``snapshot_id`` is a string, ``sha256:`` and 64 lowercase hex
  digits, and ``inventory_item_id`` a hyphenated UUID string in either case; else
  G10. Patterns anchor at the very end, as Postgres's ``$`` does.
- ``:149`` the room's catalog snapshot is the selection's (G6 ``snapshot_changed``)
  and is not truncated (G5 ``truncated``).
- ``:155-162`` the row exists in the reading's organization and room and is
  active; else G12 ``row_removed_or_other_room``.
- ``:164-167`` the row has a canonical item; else G7 ``no_canonical``.
- ``:170-173`` the key of the unit the row is counted in, its room unit when that
  is not blank after ``btrim`` (which trims spaces only, not tabs or no-break
  spaces), else its canonical unit, equals the observed package's key; else G2
  ``unit_mismatch``.
- ``:174-175`` on hand plus the change stays within 0..2147483647; else G8
  ``out_of_range``.
- ``:176-178`` the row is in the room's catalog; else G9 ``not_in_catalog``.
- ``:179-184`` no other active row of the room shares its canonical item; else G4
  ``duplicate_active_row``.

Otherwise G1 ``survives`` and the card preselects that row. Production then offers
one tap, writing the model's count, only for a card whose count is checked: counted
evidence (``evidence_kind``) the database accepts (``quantity_valid``). A card without
evidence, every room-catalog-v1 card and a counted card whose count the route could
not check, asks the person how many (``count_asked``, reviewer-outcomes-v2,
WS4-T1/T3). A surviving card whose evidence the database refuses is
``semantic_evidence_invalid`` (20261024062000:303-305), whose guidance blocks the
approval: ``evidence_refused``, never a one tap.

Since ``20261024062000`` (PM-514, ``CURRENT_GATE_AUTHORITY``) the row checks
above live in ``camera_attribution.catalog_row_reason`` and a second source may
fill the suggestion, under ``room-unit-v1`` only: a name a person taught. A
``not_on_list`` answer (never ``uncertain``, which may be the route's G11
demotion, and never a ``matched`` choice, surviving or not) whose selection is
otherwise well formed (four keys, ``room-catalog-v1``, a ``sha256:`` snapshot, a
JSON null item) is looked up in ``GateState.taught``: the organization's names
whose camera text equals the reading's label, each through its merge redirect
(``camera_attribution.taught_room_row``). The label and the product name must
not be placeholders (``is_placeholder_label``), counted evidence the database
refuses never fills, every name must lead to one product, at least one of them
taught by a review, and the room must hold exactly one live row of it, which then
meets the same snapshot (G6/G5) and row checks as a model choice. If all hold the
code is G13 ``alias_matched`` (stamp ``alias_matched``): the card preselects that
row and is scored as a G1 card is (one tap only with a checked count), and it never
writes on its own, under an accepted policy or autonomous mode alike.
Anything else leaves the model's G0. The reading's event type is taken as a
product change, as the Helper publishes it. Evaluation inputs carry no taught
names, so their scores are unchanged. Under the
three rules before ``room-unit-v1`` (the gate from 20261006155026 to
20261011160123) the row must instead have a canonical unit (G7), the canonical
unit's key must equal the package's (G2), and a room unit that is not blank must
key equal to the canonical unit (G3 ``room_unit_mismatch``); G3 exists only under
those rules. A unit's key is ``camera_product_text`` under rule ``155026`` (the
20261006155026 gate); rule ``synonyms-v1`` (``camera_unit_key``, deployed by
20261009141116, D2/D3) also folds the true unit synonyms in ``SYNONYMS_V1``; rule
``synonyms-v2`` (deployed by 20261011160123, D3d) folds ``SYNONYMS_V2``, which
also keys a jar as a bottle; rule ``room-unit-v1`` keys as ``synonyms-v2``
(``KEY_RULE``). Every package word is its own key under the first two rules, so
keying the observed package, as the replica does under every rule, changes only
the later rules, as their migrations do. The checks before the branch (:106-128,
the reading's own evidence) are taken as passed: the Helper publishes only
readings that pass them. A room with more than one camera never reaches the
branch at all (``multiple_camera_coverage``, 20260908180519:880-886); ``outcome``
puts such an action's one card in the ``held`` bucket, never a one-tap one.

The scorecard: each labelled take or put-back gets exactly one bucket
(``BUCKETS``, decided in that order), false cards are counted by kind and by what
they were on, catalog choices get a K code, and every rate is printed with its
exact one-sided 95% Clopper-Pearson upper bound. ``compare`` pairs two runs'
outcome files action by action, with an exact McNemar test, and counts the actions
both runs one-tap on different rows (at least one of the two writes the wrong row)::

    python -B -m scripts.reviewer_scorecard compare A.outcomes.json B.outcomes.json
"""

from __future__ import annotations

import argparse
import json
import math
import re
import sys
import unicodedata
from collections import Counter
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, NamedTuple

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

AUTHORITY = "supabase/migrations/20261012180000_camera_room_unit_gate_add_from_reading.sql"
#: The gate's newest definition (``public.apply_semantic_camera_result``): PM-514's
#: taught names on 20261024010000's gate (drift, intake and halt).
CURRENT_GATE_AUTHORITY = "supabase/migrations/20261024062000_camera_review_teaches_room_catalog.sql"
#: Where ``valid_stock_quantity`` and ``printed_drink_pack_count`` are defined.
QUANTITY_AUTHORITY = "supabase/migrations/20261013033052_camera_stock_quantity_guard.sql"
STOCK_TRIGGER_AUTHORITY = "supabase/migrations/20261024010000_camera_new_product_intake.sql"
TEXT_AUTHORITY = "supabase/migrations/20260903032843_camera_semantic_product_gate.sql"
#: Where ``camera_attribution.camera_unit_key`` was last defined (D3d).
UNIT_KEY_AUTHORITY = "supabase/migrations/20261011160123_camera_container_fold.sql"
CASES = Path(__file__).resolve().parents[2] / "fixtures" / "camera" / "catalog-gate-cases.json"

#: How a unit is keyed: plain text (155026), or folded through camera_unit_key.
KeyRule = Literal["155026", "synonyms-v1", "synonyms-v2"]
KEY_RULES: tuple[KeyRule, ...] = ("155026", "synonyms-v1", "synonyms-v2")
#: A whole gate: how units are keyed and which unit a row is compared in.
UnitRule = Literal["155026", "synonyms-v1", "synonyms-v2", "room-unit-v1"]
UNIT_RULES: tuple[UnitRule, ...] = ("155026", "synonyms-v1", "synonyms-v2", "room-unit-v1")
#: The key rule each gate rule uses: room-unit-v1 keys units as synonyms-v2 does.
KEY_RULE: dict[UnitRule, KeyRule] = {
    "155026": "155026",
    "synonyms-v1": "synonyms-v1",
    "synonyms-v2": "synonyms-v2",
    "room-unit-v1": "synonyms-v2",
}
#: The rule production's gate applies: room-unit-v1, deployed by migration
#: 20261012180000 (CAT-1): the package is compared with the unit the row is
#: counted in, its room unit when set, else its canonical unit. 155026 (before
#: 20261009141116), synonyms-v1 (20261009141116 until 20261011160123) and
#: synonyms-v2 (20261011160123 until 20261012180000) stay scorable with
#: --unit-rule, for replies read while production ran them.
DEPLOYED_UNIT_RULE: UnitRule = "room-unit-v1"
#: The camera's package enum (155026:58; ``apps/web/lib/vision/clip-recognition.ts``).
PACKAGE_TYPES = ("bag", "bottle", "box", "can", "carton", "jar", "packet", "each")
#: More active rows than this and room_product_catalog sends an empty, truncated
#: list (20261006130613:36), which the gate refuses (G5).
CATALOG_ROW_LIMIT = 100
#: Rule synonyms-v1: only true unit synonyms (D2). case and pack are not folded,
#: and canonical each still matches no other package type (D3).
SYNONYMS_V1: dict[str, tuple[str, ...]] = {
    "each": ("ea", "unit", "units", "pc", "pcs", "piece", "pieces"),
    "bottle": ("bottles", "btl", "btls"),
    "box": ("boxes", "bx"),
    "can": ("cans",),
    "carton": ("cartons", "ctn"),
    "jar": ("jars",),
    "bag": ("bags",),
    "packet": ("packets", "pkt", "pkts"),
}
#: Rule synonyms-v2 (D3d): synonyms-v1, and a bottle and a jar are one rigid
#: container, so a jar and its synonyms key as a bottle. Every other package word,
#: case, pack and canonical each are as in synonyms-v1.
SYNONYMS_V2: dict[str, tuple[str, ...]] = {
    **{canonical: sources for canonical, sources in SYNONYMS_V1.items() if canonical != "jar"},
    "bottle": (*SYNONYMS_V1["bottle"], "jar", *SYNONYMS_V1["jar"]),
}


def _by_source(folds: Mapping[str, tuple[str, ...]]) -> dict[str, str]:
    return {source: canonical for canonical, sources in folds.items() for source in sources}


_FOLDS: dict[KeyRule, dict[str, str]] = {
    "155026": {},
    "synonyms-v1": _by_source(SYNONYMS_V1),
    "synonyms-v2": _by_source(SYNONYMS_V2),
}

GATE_CODES: dict[str, str] = {
    "G0": "not_matched",
    "G1": "survives",
    "G2": "unit_mismatch",
    "G3": "room_unit_mismatch",
    "G4": "duplicate_active_row",
    "G5": "truncated",
    "G6": "snapshot_changed",
    "G7": "no_canonical",
    "G8": "out_of_range",
    "G9": "not_in_catalog",
    "G10": "malformed_selection",
    "G11": "demoted_by_route",
    "G12": "row_removed_or_other_room",
    "G13": "alias_matched",
}
#: The codes that leave a one-tap suggestion: the model's surviving choice, or a
#: name a person taught (G13, 20261024062000).
ONE_TAP_CODES = frozenset({"G1", "G13"})
#: A matched choice whose row facts were not supplied: its survival is unknown.
GATE_UNKNOWN = "unknown"
#: The reason the PR-4 suggestion stamp (M13b) records for each code: what
#: 20261009141116 to 20261011160123 write, every row check folded into one reason.
STAMP_REASONS: dict[str, str] = {
    code: "survived"
    if code == "G1"
    else "alias_matched"
    if code == "G13"
    else "not_matched"
    if code in ("G0", "G10", "G11")
    else "snapshot_changed_or_truncated"
    if code in ("G5", "G6")
    else "row_gate_failed"
    for code in GATE_CODES
}
#: The reason the stamp records since 20261012180000 (rule room-unit-v1): each row
#: check by name. G3 has none: that check is gone.
SPLIT_STAMP_REASONS: dict[str, str] = {
    "G0": "not_matched",
    "G1": "survived",
    "G2": "unit_mismatch",
    "G4": "duplicate_active_row",
    "G5": "snapshot_changed_or_truncated",
    "G6": "snapshot_changed_or_truncated",
    "G7": "no_canonical",
    "G8": "out_of_range",
    "G9": "not_in_catalog",
    "G10": "not_matched",
    "G11": "not_matched",
    "G12": "row_removed_or_other_room",
    "G13": "alias_matched",
}


def stamp_reasons(rule: UnitRule) -> dict[str, str]:
    """The stamp reason each gate code leaves under ``rule``."""
    return SPLIT_STAMP_REASONS if rule == "room-unit-v1" else STAMP_REASONS


_INT4_MAX = 2_147_483_647
_SNAPSHOT = re.compile(r"sha256:[a-f0-9]{64}")
_UUID = re.compile(r"[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}", re.I | re.A)
_SELECTION_KEYS = frozenset({"contract", "snapshot_id", "status", "inventory_item_id"})
#: POSIX [[:space:]] as glibc's C.UTF-8 locale defines it: ASCII tab, newline,
#: vertical tab, form feed, carriage return and space, and the Unicode separators
#: that are not no-break. NFKC has already made most of the Unicode ones a space.
_SPACE_RUN = re.compile(
    "[\t\n\x0b\x0c\r \u1680\u2000-\u2006\u2008-\u200a\u2028\u2029\u205f\u3000]+"
)
#: Simple lowercase mappings where Python's lower() gives more than one character.
_SIMPLE_LOWER = {"\u0130": "i"}


def _lower(char: str) -> str:
    low = char.lower()
    return low if len(low) == 1 else _SIMPLE_LOWER.get(char, char)


def camera_product_text(text: str) -> str:
    """``public.camera_product_text``: NFKC, [[:space:]] runs to one space, btrim, lower.

    ``lower()`` goes a character at a time with simple case mappings, as Postgres
    does: a capital sigma is never final, and U+0130 becomes ``i``. Which space
    class and case mapping the production database really applies to non-ASCII
    text is unverified; the case file's ``locale_sensitive`` cases pin this choice.
    """
    spaced = _SPACE_RUN.sub(" ", unicodedata.normalize("NFKC", text))
    return "".join(_lower(char) for char in spaced.strip(" "))


def camera_unit_key(text: str, rule: UnitRule) -> str:
    """A unit as the gate compares it under ``rule``."""
    if rule not in KEY_RULE:
        raise ValueError(f"unknown unit rule {rule!r}")
    key = camera_product_text(text)
    return _FOLDS[KEY_RULE[rule]].get(key, key)


def _same_id(a: str | None, b: str | None) -> bool:
    return a is not None and b is not None and a.lower() == b.lower()


# --- The gate ------------------------------------------------------------------


@dataclass(frozen=True)
class GateRow:
    """One ``inventory_items`` row as the gate reads it, with its canonical item's unit.

    ``canonical_unit`` is ``canonical_items.unit_of_measure``; a row with no
    canonical item (or none that joins) has ``None`` for both canonical fields.
    """

    inventory_item_id: str
    canonical_item_id: str | None
    canonical_unit: str | None
    room_unit: str | None
    quantity_on_hand: int
    same_organization: bool = True
    same_room: bool = True
    removed: bool = False


@dataclass(frozen=True)
class TaughtName:
    """One ``org_item_aliases`` row whose camera text equals the reading's label.

    ``canonical_item_id`` is the product it leads to after its merge redirect;
    ``reviewed`` is false for a hand-entered (``manual``) name.
    """

    canonical_item_id: str
    reviewed: bool = True


@dataclass(frozen=True)
class GateState:
    """What the gate reads when it applies one reading: the room's catalog and its rows.

    ``snapshot_id``, ``truncated`` and ``catalog_item_ids`` are what
    ``camera_attribution.room_product_catalog`` returns at that moment (no items
    when truncated). ``rows`` are the rows the selection could name, or ``None``
    when those facts were not supplied. ``taught`` are the organization's names for
    the reading's label (20261024062000); evaluation inputs have none.
    """

    snapshot_id: str
    truncated: bool
    catalog_item_ids: frozenset[str]
    rows: tuple[GateRow, ...] | None
    cameras_in_room: int = 1
    taught: tuple[TaughtName, ...] = ()

    def __post_init__(self) -> None:
        if self.truncated and self.catalog_item_ids:
            raise ValueError("a truncated catalog lists no items")
        if self.rows is not None:
            ids = [row.inventory_item_id.lower() for row in self.rows]
            if len(set(ids)) != len(ids):
                raise ValueError("gate rows must not repeat an inventory item id")


class GateResult(NamedTuple):
    """The suggested row (G1 and G13 only) and the gate code."""

    item_id: str | None
    code: str

    @property
    def name(self) -> str:
        return GATE_CODES.get(self.code, self.code)


#: ``camera_attribution.is_placeholder_label``'s list (20261024062000), compared
#: after ``camera_product_text`` and with underscores read as spaces.
PLACEHOLDER_LABELS = frozenset(
    {
        "",
        "unidentified",
        "unidentified grab",
        "unidentified item",
        "unidentified items",
        "unidentified product",
        "unidentified shelf activity",
        "unresolved activity",
        "action unknown",
        "unknown",
        "unknown item",
        "unknown items",
        "unknown product",
        "unknown products",
        "item",
        "items",
        "product",
        "products",
        "thing",
        "things",
        "object",
        "objects",
        "something",
        "stuff",
        "unlabeled",
        "unlabelled",
        "no label",
        "unreadable",
        "none",
        "n/a",
        "null",
    }
)


def is_placeholder_label(label: str | None) -> bool:
    """``camera_attribution.is_placeholder_label``: a label that names nothing."""
    return camera_product_text(label or "").replace("_", " ") in PLACEHOLDER_LABELS


def observed_label(product: Mapping[str, str]) -> str:
    """The label the gate builds from an observed product: brand, name, variant, size.

    ``concat_ws(' ', nullif(btrim(brand), ''), btrim(name), ...)``: ``btrim`` trims
    spaces only, and a blank part is left out.
    """
    parts = [product.get(key, "").strip(" ") for key in ("brand", "name", "variant", "size")]
    return " ".join(part for index, part in enumerate(parts) if part or index == 1)


def _taught_row(
    selection: Mapping[str, Any],
    state: GateState,
    observed: Mapping[str, str] | None,
    evidence_refused: bool,
) -> GateRow | None:
    """The room row a taught name leads a ``not_on_list`` answer to, or None.

    The branch's own conditions and ``camera_attribution.taught_room_row``
    (20261024062000); the snapshot and row checks follow in the caller.
    """
    snapshot = selection["snapshot_id"]
    if (
        selection["inventory_item_id"] is not None
        or not isinstance(snapshot, str)
        or not _SNAPSHOT.fullmatch(snapshot)
        or observed is None
        or is_placeholder_label(observed.get("name"))
        or evidence_refused
        or is_placeholder_label(observed_label(observed))
        or state.rows is None
    ):
        return None
    products = {name.canonical_item_id.lower() for name in state.taught}
    if len(products) != 1 or not any(name.reviewed for name in state.taught):
        return None
    [product] = products
    rows = [
        row
        for row in state.rows
        if row.same_organization
        and row.same_room
        and not row.removed
        and _same_id(row.canonical_item_id, product)
    ]
    return rows[0] if len(rows) == 1 else None


def suggestion_survives(
    selection: object,
    *,
    state: GateState,
    package_type: str,
    delta: int,
    rule: UnitRule = DEPLOYED_UNIT_RULE,
    model_status: str | None = None,
    counted_individual: bool = False,
    observed: Mapping[str, str] | None = None,
    evidence_refused: bool = False,
) -> GateResult:
    """Whether a reading's catalog choice becomes a one-tap suggestion (see the module).

    ``selection`` is ``summary.catalog_selection`` as written (any JSON value);
    ``package_type`` and ``delta`` are the reading's package and signed count.
    ``counted_individual``: the reading carries ``individual`` quantity evidence the
    database accepts (``valid_stock_quantity``), so under ``room-unit-v1`` a row
    counted ``each`` takes any package (``catalog_row_reason``, 20261024062000:99-102).
    ``observed`` is the reading's product (name, brand, variant, size) and
    ``evidence_refused`` that it carries counted evidence the database refuses;
    both matter only to a taught name (``state.taught``).
    """
    if package_type not in PACKAGE_TYPES:
        raise ValueError(f"package {package_type!r} is outside the camera's enum")
    if (
        not isinstance(selection, dict)
        or set(selection) != _SELECTION_KEYS
        or selection["contract"] != "room-catalog-v1"
    ):
        return GateResult(None, "G10")
    status = selection["status"]
    if status != "matched":
        if model_status == "matched":
            return GateResult(None, "G11")
        if status == "not_on_list" and rule == "room-unit-v1" and state.taught:
            taught = _taught_row(selection, state, observed, evidence_refused)
            if (
                taught is not None
                and state.snapshot_id == selection["snapshot_id"]
                and not state.truncated
                and _row_code(taught, state, package_type, delta, rule, counted_individual) == "G1"
            ):
                return GateResult(taught.inventory_item_id.lower(), "G13")
        return GateResult(None, "G0" if status in ("not_on_list", "uncertain") else "G10")
    snapshot, chosen = selection["snapshot_id"], selection["inventory_item_id"]
    if not (
        isinstance(snapshot, str)
        and _SNAPSHOT.fullmatch(snapshot)
        and isinstance(chosen, str)
        and _UUID.fullmatch(chosen)
    ):
        return GateResult(None, "G10")
    if state.snapshot_id != snapshot:
        return GateResult(None, "G6")
    if state.truncated:
        return GateResult(None, "G5")
    if state.rows is None:
        return GateResult(None, GATE_UNKNOWN)
    row = next((row for row in state.rows if _same_id(row.inventory_item_id, chosen)), None)
    code = _row_code(row, state, package_type, delta, rule, counted_individual)
    return GateResult(row.inventory_item_id.lower() if row and code == "G1" else None, code)


def _row_code(
    row: GateRow | None,
    state: GateState,
    package_type: str,
    delta: int,
    rule: UnitRule,
    counted_individual: bool,
) -> str:
    """The row checks (``camera_attribution.catalog_row_reason`` since 20261024062000)."""
    assert state.rows is not None
    if row is None or not row.same_organization or not row.same_room or row.removed:
        return "G12"
    if rule == "room-unit-v1":
        # The unit the row is counted in: its room unit when set, else the
        # canonical one. Only a missing canonical item is G7 here; a canonical
        # item without a unit cannot exist in the database (unit_of_measure is not
        # null), and a row with no unit at all is a mismatch.
        if row.canonical_item_id is None:
            return "G7"
        room_set = row.room_unit is not None and row.room_unit.strip(" ") != ""
        effective = row.room_unit if room_set else row.canonical_unit
        if effective is None or (
            camera_unit_key(effective, rule) != camera_unit_key(package_type, rule)
            and not (counted_individual and camera_unit_key(effective, rule) == "each")
        ):
            return "G2"
    else:
        if row.canonical_item_id is None or row.canonical_unit is None:
            return "G7"
        canonical = camera_unit_key(row.canonical_unit, rule)
        if canonical != camera_unit_key(package_type, rule):
            return "G2"
        if row.room_unit is not None and row.room_unit.strip(" ") != "":
            if camera_unit_key(row.room_unit, rule) != canonical:
                return "G3"
    if not 0 <= row.quantity_on_hand + delta <= _INT4_MAX:
        return "G8"
    if not any(_same_id(item, row.inventory_item_id) for item in state.catalog_item_ids):
        return "G9"
    if any(
        not _same_id(other.inventory_item_id, row.inventory_item_id)
        and other.same_organization
        and other.same_room
        and not other.removed
        and _same_id(other.canonical_item_id, row.canonical_item_id)
        for other in state.rows
    ):
        return "G4"
    return "G1"


# --- The counted evidence (20261013033052) ------------------------------------------

#: An absent JSON key: SQL NULL, as JSON null reads through ``->>``.
_ABSENT = object()
_EVIDENCE_KEYS = ("kind", "packages_moved", "units_per_package", "label_text", "before", "after")
_PG_QUANTITY = re.compile(r"[1-9][0-9]{0,4}")
_PG_COUNT = re.compile(r"[0-9]{1,5}")
_DRINK_PACKAGES = ("bottle", "can", "carton")
# Postgres \m and \M: the start and end of a word ([[:alnum:]_]). camera_product_text
# has made every [[:space:]] run one space, so \s meets only spaces.
_PG_WORD_START = r"(?<!\w)(?=\w)"
_PG_WORD_END = r"(?<=\w)(?!\w)"
_PG_PACK_COUNTS = tuple(
    re.compile(pattern)
    for pattern in (
        rf"{_PG_WORD_START}([1-9][0-9]{{0,4}}) *-? *(?:packs?|pk|bottles?|cans?|cartons?)"
        rf"{_PG_WORD_END}",
        rf"{_PG_WORD_START}pack +of +([1-9][0-9]{{0,4}}){_PG_WORD_END}",
        rf"{_PG_WORD_START}([1-9][0-9]{{0,4}}) *[x×] *[0-9]+(?:\.[0-9]+)? *"
        rf"(?:fl\.? *oz|oz|ml|l){_PG_WORD_END}",
    )
)


def _field(value: object, key: str) -> object:
    """``value->key``: the member, or ``_ABSENT`` when ``value`` is no object or lacks it."""
    return value.get(key, _ABSENT) if isinstance(value, dict) else _ABSENT


def _json_type(value: object) -> str | None:
    """``jsonb_typeof``; None for SQL NULL (an absent key)."""
    if value is _ABSENT:
        return None
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, int | float):
        return "number"
    if isinstance(value, str):
        return "string"
    return "array" if isinstance(value, list) else "object"


def _json_text(value: object) -> str | None:
    """``->>``: a member's text; None for JSON null or an absent key."""
    if value is _ABSENT or value is None:
        return None
    if isinstance(value, str):
        return value
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int | float):
        return repr(value)
    return json.dumps(value)


def _sql_or(terms: Iterable[bool | None]) -> bool | None:
    """SQL's three-valued OR: true if any term is, else NULL if any is NULL."""
    listed = list(terms)
    if any(term is True for term in listed):
        return True
    return None if any(term is None for term in listed) else False


def printed_drink_pack_count(label: str) -> int | None:
    """``camera_attribution.printed_drink_pack_count`` (20261013033052:11-24): the one
    count the label's pack phrases print, at most five digits, else NULL."""
    text = camera_product_text(label)
    counts = {match.group(1) for pattern in _PG_PACK_COUNTS for match in pattern.finditer(text)}
    return int(next(iter(counts))) if len(counts) == 1 else None


def valid_stock_quantity(summary: object) -> bool:
    """``camera_attribution.valid_stock_quantity`` (20261013033052:29-75), line for line.

    ``summary`` is ``inference_results.summary`` as ``/api/agent/results`` stores it
    (``semantic``, ``quantity_evidence``, ``observed_label``; ``semantic_summary``
    builds it from what the Helper published).
    """
    q = _field(summary, "quantity_evidence")
    e = _field(summary, "semantic")
    p = _field(e, "product")
    if not isinstance(q, dict):
        return False
    quantity = _field(e, "quantity")
    observed = _field(summary, "observed_label")
    if (
        len(q) != len(_EVIDENCE_KEYS)
        or any(key not in q for key in _EVIDENCE_KEYS)
        or _json_text(q["kind"]) not in ("individual", "beverage_pack")
        or _json_type(q["label_text"]) != "string"
        or len(q["label_text"]) > 1200
        or _json_type(quantity) != "number"
        or not _PG_QUANTITY.fullmatch(_json_text(quantity) or "")
        or _json_text(_field(e, "direction")) not in ("added", "taken")
        or _field(observed, "identity_readable") is not True
        or _json_type(_field(observed, "visible_text")) != "string"
    ):
        return False
    label = camera_product_text(str(_field(observed, "visible_text")))
    if label == "" or len(label) > 1200:
        return False
    for name in ("name", "brand", "variant", "size"):
        text = _json_text(_field(p, name))
        if text is None or (text != "" and camera_product_text(text) not in label):
            return False
    for name in ("packages_moved", "units_per_package", "before", "after"):
        if name in ("before", "after") and q[name] is None:
            continue
        digits = _json_text(q[name]) or ""
        if (
            _json_type(q[name]) != "number"
            or not _PG_COUNT.fullmatch(digits)
            or int(digits) > _MAX_COUNT
        ):
            return False
    packages, units = int(q["packages_moved"]), int(q["units_per_package"])
    if packages < 1 or units < 1:
        return False
    moved = int(_json_text(quantity) or "0")
    if packages * units != moved or packages * units > _MAX_COUNT:
        return False
    text = str(q["label_text"])
    if q["kind"] == "individual":
        if units != 1 or text != "":
            return False
    else:
        package = _json_text(_field(p, "package_type"))
        if _sql_or(
            (
                None if package is None else package not in _DRINK_PACKAGES,
                units < 2,
                text == "",
                camera_product_text(text) not in label,
                printed_drink_pack_count(text) != units,
            )
        ):
            return False
    before, after = q["before"], q["after"]
    if before is None or after is None:
        return before is None and after is None
    return int(after) - int(before) == (
        -moved if _json_text(_field(e, "direction")) == "taken" else moved
    )


#: The most stock units one counted reading may move or count (``10000`` in the SQL).
_MAX_COUNT = 10_000


def semantic_summary(payload: Mapping[str, Any]) -> dict[str, Any]:
    """The summary fields the gate reads, as ``buildSemanticResult`` stores a Helper's
    published semantic-v1 payload (``apps/web/lib/agent/semantic-result.ts``)."""
    summary: dict[str, Any] = {"semantic": payload["observation"]}
    if "quantity_evidence" in payload:
        summary["quantity_evidence"] = payload["quantity_evidence"]
    if "catalog_selection" in payload:
        summary["catalog_selection"] = payload["catalog_selection"]
        summary["observed_label"] = payload["observed_label"]
    return summary


# --- The shared case file ----------------------------------------------------------


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)


def _every_rule(value: dict[str, str], rules: Sequence[str] = UNIT_RULES) -> dict[str, str]:
    if set(value) != set(rules):
        raise ValueError(f"expect names exactly the rules {', '.join(rules)}")
    return value


class TextCase(_Strict):
    """One input's text and unit keys: under each key rule, not each gate rule."""

    id: str = Field(min_length=1)
    input: str
    locale_sensitive: bool = False
    expect: dict[str, str]

    @field_validator("expect")
    @classmethod
    def every_rule(cls, value: dict[str, str]) -> dict[str, str]:
        return _every_rule(value, KEY_RULES)


class _CaseRow(_Strict):
    organization: Literal["same", "other"]
    room: Literal["same", "other"]
    removed: bool
    canonical_unit: str | None
    room_unit: str | None
    quantity_on_hand: int = Field(ge=0, le=_INT4_MAX)


class _Given(_Strict):
    """One gate case with the defaults filled in."""

    selection: Any
    selected_row: _CaseRow | None
    observed_package_type: Literal["bag", "bottle", "box", "can", "carton", "jar", "packet", "each"]
    direction: Literal["taken", "added"]
    quantity: int = Field(ge=1, le=1_000_000)
    extra_active_items: int = Field(ge=0, le=1000)
    duplicate_active_row: bool
    catalog_lists_selected_row: bool
    #: The organization's names for the reading's label (20261024062000): each leads
    #: to the selected row's product, taught by a review (``selected``) or entered by
    #: hand (``selected_by_hand``), or to a product no room row of the case stocks
    #: (``elsewhere``).
    taught: list[Literal["selected", "selected_by_hand", "elsewhere"]] = Field(max_length=3)
    #: The observed product name (the label is ``Visible brand <name> Brown``).
    observed_name: str = Field(min_length=1, max_length=120)

    @model_validator(mode="after")
    def duplicate_needs_a_canonical(self) -> _Given:
        if self.duplicate_active_row and (
            self.selected_row is None or self.selected_row.canonical_unit is None
        ):
            raise ValueError("a duplicate active row shares the selected row's canonical item")
        if any(name != "elsewhere" for name in self.taught) and (
            self.selected_row is None or self.selected_row.canonical_unit is None
        ):
            raise ValueError("a name for the selected row needs its canonical item")
        return self


class GateCase(_Strict):
    id: str = Field(min_length=1)
    condition: str = Field(min_length=1)
    sql: str = Field(min_length=1)
    #: Why the database cannot build this case (the replica alone answers it).
    replica_only: str | None = None
    #: A step the database needs before it can build this case.
    database_setup: str | None = None
    locale_sensitive: bool = False
    given: dict[str, Any]
    expect: dict[str, str]

    @field_validator("expect")
    @classmethod
    def known_codes(cls, value: dict[str, str]) -> dict[str, str]:
        _every_rule(value)
        if not set(value.values()) <= set(GATE_CODES):
            raise ValueError("expect names an unknown gate code")
        return value

    def resolved(self, defaults: Mapping[str, Any]) -> _Given:
        """This case's room: each given field over its default, the row merged field by field."""
        merged = dict(defaults)
        for key, value in self.given.items():
            if key == "selected_row" and isinstance(value, dict):
                merged[key] = {**defaults["selected_row"], **value}
            else:
                merged[key] = value
        return _Given.model_validate(merged)


class _Profile(_Strict):
    status: str
    unit_key: str
    folds: dict[str, list[str]]


class GateCases(_Strict):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True, populate_by_name=True)

    schema_name: Literal["catalog-gate-cases-v1"] = Field(alias="schema")
    about: list[str]
    authority: dict[str, str]
    profiles: dict[str, _Profile]
    codes: dict[str, str]
    placeholders: dict[str, str]
    defaults: dict[str, Any]
    text_cases: tuple[TextCase, ...]
    gate_cases: tuple[GateCase, ...]

    @model_validator(mode="after")
    def unique_ids(self) -> GateCases:
        for cases in (self.text_cases, self.gate_cases):
            ids = [case.id for case in cases]
            if len(set(ids)) != len(ids):
                raise ValueError("case ids must not repeat")
        return self


def load_gate_cases(path: Path = CASES) -> GateCases:
    return GateCases.model_validate_json(path.read_text(encoding="utf-8"))


#: The replica's own synthetic room for a case; the database builds its own ids.
_CASE_ROW = "3f2c8a10-5b6d-4e7f-8a9b-0c1d2e3f4a5b"
_CASE_CANONICAL = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d"
_CASE_DUPLICATE = "4e3d2c1b-0a9f-4e8d-9c7b-6a5f4e3d2c1b"
_CASE_SNAPSHOT = "sha256:" + "1" * 64
_CASE_STALE_SNAPSHOT = "sha256:" + "2" * 64
#: A product no row of the case's room stocks.
_CASE_ELSEWHERE = "5d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a"
#: The observed product of every case but its name (``gate_cases_sql``'s fixture).
CASE_PRODUCT: dict[str, str] = {"brand": "Visible brand", "variant": "Brown", "size": ""}


def _fill(value: Any, placeholders: Mapping[str, str]) -> Any:
    if isinstance(value, str):
        return placeholders.get(value, value)
    if isinstance(value, list):
        return [_fill(item, placeholders) for item in value]
    if isinstance(value, dict):
        return {key: _fill(item, placeholders) for key, item in value.items()}
    return value


def replay_gate_case(case: GateCase, defaults: Mapping[str, Any], rule: UnitRule) -> GateResult:
    """The replica's answer to one case: its room built as the case file describes."""
    given = case.resolved(defaults)
    rows: list[GateRow] = []
    selected = given.selected_row
    if selected is not None:
        rows.append(
            GateRow(
                _CASE_ROW,
                None if selected.canonical_unit is None else _CASE_CANONICAL,
                selected.canonical_unit,
                selected.room_unit,
                selected.quantity_on_hand,
                same_organization=selected.organization == "same",
                same_room=selected.room == "same",
                removed=selected.removed,
            )
        )
        if given.duplicate_active_row:
            rows.append(GateRow(_CASE_DUPLICATE, _CASE_CANONICAL, selected.canonical_unit, None, 0))
    rows += [
        GateRow(
            f"00000000-0000-4000-8000-{index:012d}",
            f"c0000000-0000-4000-8000-{index:012d}",
            "each",
            None,
            0,
        )
        for index in range(given.extra_active_items)
    ]
    active = [row for row in rows if row.same_organization and row.same_room and not row.removed]
    truncated = len(active) > CATALOG_ROW_LIMIT
    listed = frozenset(
        row.inventory_item_id
        for row in active
        if given.catalog_lists_selected_row or row.inventory_item_id != _CASE_ROW
    )
    taught = tuple(
        TaughtName(_CASE_ELSEWHERE if name == "elsewhere" else _CASE_CANONICAL)
        if name != "selected_by_hand"
        else TaughtName(_CASE_CANONICAL, reviewed=False)
        for name in given.taught
    )
    state = GateState(
        _CASE_SNAPSHOT,
        truncated,
        frozenset() if truncated else listed,
        tuple(rows),
        taught=taught,
    )
    selection = _fill(
        given.selection,
        {
            "{{snapshot}}": _CASE_SNAPSHOT,
            "{{stale_snapshot}}": _CASE_STALE_SNAPSHOT,
            "{{item}}": _CASE_ROW,
            "{{ITEM}}": _CASE_ROW.upper(),
        },
    )
    delta = -given.quantity if given.direction == "taken" else given.quantity
    return suggestion_survives(
        selection,
        state=state,
        package_type=given.observed_package_type,
        delta=delta,
        rule=rule,
        observed=CASE_PRODUCT | {"name": given.observed_name},
    )


# --- Reviewer outcome --------------------------------------------------------------

#: One per labelled take or put-back, decided in this order. ``held`` is the one card
#: of an action in a room with more than one camera: the reading never reaches the
#: suggestion gate (``multiple_camera_coverage``), so the card waits for manual review
#: and cannot be approved, neither one tap nor a pick. ``gate_unknown`` is a movement
#: card whose suggestion could not be judged (no gate facts, or no catalog choice to
#: judge). Neither is ever counted as one-tap or as needs-a-pick. ``count_asked`` is a
#: card whose row survives but whose count is not checked: the room item is preselected
#: and the person types how many (WS4-T1), so the model's count is never written and
#: never judged; ``count_asked_wrong`` preselects a wrong row or direction, and
#: ``count_asked_unverified`` has no adjudicated target. ``evidence_refused`` is a
#: surviving card whose count evidence the database refuses: its approval is blocked
#: (``semantic_evidence_invalid``), so it is neither one tap nor a count asked.
BUCKETS = (
    "duplicate",
    "silent_miss",
    "held",
    "question",
    "needs_a_pick",
    "count_asked",
    "count_asked_wrong",
    "count_asked_unverified",
    "evidence_refused",
    "one_tap_correct",
    "one_tap_wrong",
    "one_tap_unverified",
    "gate_unknown",
)
#: For paired comparisons, best first. held, one_tap_unverified, count_asked_unverified,
#: evidence_refused and gate_unknown have no rank: a change into or out of them is
#: neither better nor worse (whether a card is held depends on the room's cameras, never
#: on the reading).
#: A count asked of a person is one typed number more than a right one tap; a wrong row
#: preselected for a count is worse than a miss, short of a wrong one tap.
BUCKET_RANK = {
    "one_tap_correct": 0,
    "count_asked": 1,
    "needs_a_pick": 2,
    "question": 3,
    "duplicate": 4,
    "silent_miss": 5,
    "count_asked_wrong": 6,
    "one_tap_wrong": 7,
}
FALSE_CARD_TYPES = (
    "one_tap",
    "count_asked",
    "evidence_refused",
    "needs_a_pick",
    "gate_unknown",
    "question",
)


@dataclass(frozen=True)
class Card:
    """One card a reviewer would see: a stock movement (with its gate result) or a question.

    A counted movement (room-catalog-v2) also carries its evidence's ``kind``, the
    ``before`` count it read and whether the database accepts that evidence
    (``valid_stock_quantity``); a v1 movement carries none of them.
    """

    kind: Literal["movement", "question"]
    gate: GateResult | None = None
    direction: str | None = None
    quantity: int | None = None
    evidence_kind: str | None = None
    before: int | None = None
    quantity_valid: bool | None = None


@dataclass(frozen=True)
class Truth:
    """The adjudicated action: catalog target (``None`` = not on the list), direction, count.

    ``quantity`` is ``None`` while it is unresolved.
    """

    target: str | None
    direction: str
    quantity: int | None


@dataclass(frozen=True)
class ReviewerOutcome:
    bucket: str
    #: The gate code of the one movement card, if there was exactly one.
    gate: str | None = None
    #: The row one tap would write to.
    suggested: str | None = None
    #: What one tap would write wrong: item, direction, quantity.
    wrong: tuple[str, ...] = ()
    #: The room has more than one camera: no card about the action can be approved (the
    #: ``held`` bucket, or a held ``duplicate``).
    held: bool = False


def card_type(card: Card) -> str:
    """What a reviewer sees. A surviving row with a checked count (counted evidence the
    database accepts) is one tap; with no evidence the row is preselected and the count
    asked (WS4-T1); with evidence the database refuses the approval is blocked."""
    if card.kind == "question":
        return "question"
    gate = card.gate or GateResult(None, GATE_UNKNOWN)
    if gate.code == GATE_UNKNOWN:
        return "gate_unknown"
    if gate.item_id is None:
        return "needs_a_pick"
    if card.evidence_kind is None:
        return "count_asked"
    return "one_tap" if card.quantity_valid is True else "evidence_refused"


def outcome(
    cards: Sequence[Card], truth: Truth | None, *, cameras_in_room: int = 1
) -> ReviewerOutcome:
    """The one bucket a take or put-back falls in, given every card published about it.

    ``truth`` is ``None`` when the action has no adjudicated catalog target. In a room
    with more than one camera the action's one card is ``held``: production never
    judges its suggestion, so it is never one tap, right or wrong.
    """
    held = cameras_in_room > 1 and bool(cards)
    if len(cards) >= 2:
        return ReviewerOutcome("duplicate", held=held)
    if not cards:
        return ReviewerOutcome("silent_miss")
    [card] = cards
    if held:
        return ReviewerOutcome("held", held=True)
    kind = card_type(card)
    if kind == "question":
        return ReviewerOutcome("question")
    gate = card.gate or GateResult(None, GATE_UNKNOWN)
    if kind == "gate_unknown":
        return ReviewerOutcome("gate_unknown", gate.code)
    if kind == "needs_a_pick":
        return ReviewerOutcome("needs_a_pick", gate.code)
    if kind == "evidence_refused":
        return ReviewerOutcome("evidence_refused", gate.code, gate.item_id)
    if kind == "count_asked":
        # The person types the count, so only the row and the direction are judged.
        if truth is None:
            return ReviewerOutcome("count_asked_unverified", gate.code, gate.item_id)
        wrong = tuple(
            name
            for name, right in (
                ("item", _same_id(gate.item_id, truth.target)),
                ("direction", card.direction == truth.direction),
            )
            if not right
        )
        return ReviewerOutcome(
            "count_asked_wrong" if wrong else "count_asked", gate.code, gate.item_id, wrong
        )
    if truth is None or truth.quantity is None:
        return ReviewerOutcome("one_tap_unverified", gate.code, gate.item_id)
    wrong = tuple(
        name
        for name, right in (
            ("item", _same_id(gate.item_id, truth.target)),
            ("direction", card.direction == truth.direction),
            ("quantity", card.quantity == truth.quantity),
        )
        if not right
    )
    return ReviewerOutcome(
        "one_tap_wrong" if wrong else "one_tap_correct", gate.code, gate.item_id, wrong
    )


# --- Counts ----------------------------------------------------------------------------

#: The count an action's cards propose, one bucket each, decided in this order:
#: no movement card (a miss or only a question), two or more, one card with no count
#: evidence (it asks the person how many, so it proposes no count), one whose evidence
#: the database refuses (its count cannot be approved), then the one card's count
#: against the adjudicated one (unverified while truth leaves it unresolved).
QUANTITY_BUCKETS = (
    "quantity_missing",
    "quantity_repeated",
    "quantity_asked",
    "quantity_refused",
    "quantity_correct",
    "quantity_off",
    "quantity_unverified",
)
#: Diagnostic comparison of a counted card with the room record (``StockRecord``):
#: no before count read (nothing to check), evidence the database refuses (it checks
#: nothing either), a card that names no recorded row (no one tap, or no gate facts),
#: then the camera's count against the record: agreeing or differing (both confirmable).
BEFORE_BUCKETS = (
    "before_unobserved",
    "before_unchecked",
    "before_unknown",
    "before_agrees",
    "before_differs",
)


def quantity_bucket(cards: Sequence[Card], quantity: int | None) -> str:
    """The count bucket of one take or put-back: ``quantity`` is its true stock units."""
    moved = [card for card in cards if card.kind == "movement"]
    if not moved:
        return "quantity_missing"
    if len(moved) >= 2:
        return "quantity_repeated"
    if moved[0].evidence_kind is None:
        return "quantity_asked"
    if moved[0].quantity_valid is not True:
        return "quantity_refused"
    if quantity is None:
        return "quantity_unverified"
    return "quantity_correct" if moved[0].quantity == quantity else "quantity_off"


class StockRecord:
    """The room record under human confirmation (20261024010000:882-900).

    It starts at the gate facts' ``quantity_on_hand`` and moves by each confirmed
    one tap the database can accept, in capture order. A removal exceeding the
    record is refused (20261009141116:489-500), as is integer overflow, and a card
    whose count evidence the database refuses never moves it: its approval is
    blocked (``semantic_evidence_invalid``, 20261024062000:303-305). A differing
    shelf ``before`` count stays a diagnostic bucket: only automatic writes must
    match it. This models the room's books, never the shelf.
    """

    def __init__(self, rows: Iterable[GateRow]) -> None:
        self._on_hand = {
            row.inventory_item_id.lower(): row.quantity_on_hand
            for row in rows
            if row.same_organization and row.same_room and not row.removed
        }

    def on_hand(self, item_id: str) -> int | None:
        return self._on_hand.get(item_id.lower())

    def confirm(self, card: Card) -> str | None:
        """Confirm ``card``'s one tap, if it has one: its ``BEFORE_BUCKETS`` entry, or None
        for a card with no counted evidence (a question, a v1 reading)."""
        if card.kind != "movement":
            return None
        item = card.gate.item_id.lower() if card.gate and card.gate.item_id else None
        recorded = item is not None and item in self._on_hand
        result: str | None = None
        if card.evidence_kind is not None:
            if card.before is None:
                result = "before_unobserved"
            elif card.quantity_valid is not True:
                result = "before_unchecked"
            elif not recorded:
                result = "before_unknown"
            else:
                assert item is not None
                same = self._on_hand[item] == card.before
                result = "before_agrees" if same else "before_differs"
        refused = card.evidence_kind is not None and card.quantity_valid is not True
        if recorded and not refused:
            assert item is not None
            moved = card.quantity or 0
            after = self._on_hand[item] + (-moved if card.direction == "removed" else moved)
            if 0 <= after <= _INT4_MAX:
                self._on_hand[item] = after
        return result


@dataclass(frozen=True)
class FalseCard:
    """A card with no take or put-back behind it, and what it was on (never label text)."""

    category: str
    card: Card


@dataclass(frozen=True)
class FalseCards:
    total: int
    by_type: dict[str, int]
    by_category: dict[str, int]


def false_cards(cards: Iterable[FalseCard]) -> FalseCards:
    listed = list(cards)
    return FalseCards(
        len(listed),
        dict(Counter(card_type(card.card) for card in listed)),
        dict(Counter(card.category for card in listed)),
    )


# --- Catalog choice ------------------------------------------------------------------

CATALOG_CODES = {
    "K1": "correct",
    "K2": "wrong_item",
    "K3": "wrong_abstention",
    "K4": "false_match",
    "K5": "uncertain",
}


def catalog_code(status: str, item_id: str | None, target: str | None) -> str:
    """The K code of one catalog choice against its adjudicated target (``None``: not on list)."""
    if status == "uncertain":
        return "K5"
    if status == "not_on_list":
        return "K1" if target is None else "K3"
    if status == "matched":
        if target is None:
            return "K4"
        return "K1" if _same_id(item_id, target) else "K2"
    raise ValueError(f"unknown catalog status {status!r}")


@dataclass(frozen=True)
class CatalogCall:
    """One action's single catalog choice: status, K code, and whether its suggestion survives.

    ``survives`` is ``None`` when the gate could not judge it, or it was no match.
    ``held``: the room has more than one camera, so the gate never judges it at all;
    the choice still counts for its K code, never for survival.
    """

    status: str
    code: str
    on_list: bool
    survives: bool | None
    held: bool = False


@dataclass(frozen=True)
class Rate:
    """A share with its exact one-sided 95% Clopper-Pearson upper bound."""

    k: int
    n: int

    @property
    def upper(self) -> float:
        return clopper_pearson_upper(self.k, self.n)

    def __str__(self) -> str:
        if not self.n:
            return "0/0 (no evidence)"
        return f"{self.k}/{self.n} (<={self.upper:.1%})"


@dataclass(frozen=True)
class CatalogMetrics:
    counts: dict[str, int]
    #: Matches that named the adjudicated item.
    precision: Rate
    #: On-list targets the model matched at all.
    coverage: Rate
    #: Off-list targets the model called not on the list.
    abstention: Rate
    #: Correct matches whose suggestion survives the gate.
    survival: Rate
    #: Wrong matches (K2, K4) whose suggestion survives: one tap writes the wrong item.
    dangerous_survival: Rate
    #: Matches whose survival the gate could not judge.
    survival_unknown: int = 0


def catalog_metrics(calls: Iterable[CatalogCall]) -> CatalogMetrics:
    listed = list(calls)
    counts = {code: sum(call.code == code for call in listed) for code in CATALOG_CODES}
    matched = [call for call in listed if call.status == "matched"]
    on_list = [call for call in listed if call.on_list]
    off_list = [call for call in listed if not call.on_list]
    right = [call for call in matched if call.code == "K1"]
    wrong = [call for call in matched if call.code in ("K2", "K4")]
    # Survival is the gate's, and a held card never meets the gate.
    gated = [call for call in matched if not call.held]
    return CatalogMetrics(
        counts,
        Rate(len(right), len(matched)),
        Rate(sum(call.status == "matched" for call in on_list), len(on_list)),
        Rate(sum(call.status == "not_on_list" for call in off_list), len(off_list)),
        Rate(
            sum(call.survives is True for call in right if not call.held),
            sum(call.survives is not None for call in right if not call.held),
        ),
        Rate(
            sum(call.survives is True for call in wrong if not call.held),
            sum(call.survives is not None for call in wrong if not call.held),
        ),
        sum(call.survives is None for call in gated),
    )


# --- Bounds, power and tests ---------------------------------------------------------


def binomial_cdf(k: int, n: int, p: float) -> float:
    """P(X <= k) for X ~ Binomial(n, p)."""
    if k < 0:
        return 0.0
    if k >= n or p <= 0.0:
        return 1.0
    if p >= 1.0:
        return 0.0
    log_p, log_q = math.log(p), math.log1p(-p)
    total = 0.0
    for i in range(k + 1):
        log_comb = math.lgamma(n + 1) - math.lgamma(i + 1) - math.lgamma(n - i + 1)
        total += math.exp(log_comb + i * log_p + (n - i) * log_q)
    return min(1.0, total)


def _bisect_down(cdf: Callable[[float], float], low: float, high: float, alpha: float) -> float:
    """The point in [low, high] where a decreasing CDF falls to ``alpha``."""
    for _ in range(200):
        middle = (low + high) / 2
        if cdf(middle) > alpha:
            low = middle
        else:
            high = middle
    return (low + high) / 2


def clopper_pearson_upper(k: int, n: int, confidence: float = 0.95) -> float:
    """Exact one-sided upper bound on a rate seen k times in n."""
    if n <= 0 or k >= n:
        return 1.0
    return _bisect_down(lambda p: binomial_cdf(k, n, p), k / n, 1.0, 1 - confidence)


def poisson_upper(k: int, confidence: float = 0.95) -> float:
    """Exact one-sided upper bound on a Poisson mean seen as k events."""
    alpha = 1 - confidence

    def cdf(mean: float) -> float:
        return sum(math.exp(i * math.log(mean) - mean - math.lgamma(i + 1)) for i in range(k + 1))

    high = k + 10.0
    while cdf(high) > alpha:
        high *= 2
    return _bisect_down(cdf, max(float(k), 1e-12), high, alpha)


def power(max_failures: int, n: int, true_rate: float) -> float:
    """The chance a system failing at ``true_rate`` passes "at most max_failures of n"."""
    return binomial_cdf(max_failures, n, true_rate)


def mcnemar_exact(improved: int, worsened: int) -> float:
    """Two-sided exact McNemar p-value over the discordant pairs."""
    discordant = improved + worsened
    if not discordant:
        return 1.0
    return min(1.0, 2 * binomial_cdf(min(improved, worsened), discordant, 0.5))


@dataclass(frozen=True)
class Bar:
    """A proposed pass/fail bar (D14): at most ``max_failures`` of at least ``min_n``."""

    measure: str
    max_failures: int
    min_n: int
    stated_rate: float


#: The action-count D14 bars; the scripted-trial, idle and two-package bars follow.
#: The sealed close-shelf holdout decides them; every other run only estimates.
BARS = (
    Bar("silent_miss", 2, 61, 0.05),
    Bar("one_tap_wrong", 0, 29, 0.02),
    Bar("duplicate", 1, 61, 0.01),
)
BAR_QUALIFIERS = (
    "Bars (proposed, D14; met only at the minimum n; the sealed close-shelf holdout decides):",
    "The bar condition 'no new single-package error' is judged with reviewer_scorecard "
    "compare against the paired run.",
)
#: Below this power a failed bar is inconclusive, not failed, unless no system at
#: the stated rate plausibly fails that often (``SIGNIFICANCE``).
POWER_FLOOR = 0.8
#: Failures at least this unlikely for a system at the stated rate fail a bar at
#: its minimum n whatever its power.
SIGNIFICANCE = 0.05


def excess_p(failures: int, n: int, rate: float) -> float:
    """P(X >= failures) for X ~ Binomial(n, rate): how plausibly ``rate`` fails this often."""
    return 1.0 - binomial_cdf(failures - 1, n, rate)


def bar_verdict(bar: Bar, failures: int, n: int) -> str:
    """Met, not met or inconclusive, with the bar's power at its stated rate.

    Below the minimum n a bar is never decided. At it, a failure at low power is
    inconclusive only while a system at the stated rate could plausibly have
    produced it: power only falls as n grows, and the silent-miss and
    one-tap-wrong bars start below the floor, so without that limit they could
    never fail however bad the result.
    """
    chance = power(bar.max_failures, n, bar.stated_rate)
    said = f"a system at {bar.stated_rate:.0%} passes this bar {chance:.0%} of the time"
    if n < bar.min_n:
        return f"inconclusive: n={n} is below the minimum {bar.min_n}; {said}"
    if failures <= bar.max_failures:
        return f"met: {failures}/{n}; {said}"
    if chance >= POWER_FLOOR:
        return f"not met: {failures}/{n}; {said}"
    p = excess_p(failures, n, bar.stated_rate)
    if p >= SIGNIFICANCE:
        return f"inconclusive (low power): {failures}/{n}; {said}"
    shown = "p<0.001" if p < 0.001 else f"p={p:.3f}"
    return (
        f"not met: {failures}/{n}, more than a system at {bar.stated_rate:.0%} "
        f"plausibly gives ({shown}); {said}"
    )


# --- Scripted trials and the remaining D14 bars --------------------------------------

NO_CHANGE_CODES = frozenset({"N1", "N2", "N3", "N5", "N6", "N7", "N8", "N9", "N10"})
MIRROR_NO_CHANGE_CODES = frozenset({"N4"})
TWO_PACKAGE_CODES = frozenset({"Q3", "Q4"})
MIRROR_TWO_PACKAGE_CODES = frozenset({"Q5"})
#: Block set M (D-WS13-14 (a)): two people at one shelf (PM-589) and back-to-back
#: actions with no withdrawal. The trigger is known to undercount both, so their
#: actions are scored on their own lines and kept out of the D14 bars.
TWO_PERSON_CODES = frozenset({"M1", "M2", "M3"})
NO_WITHDRAWAL_CODES = frozenset({"B1", "B2"})
SEPARATE_ACTION_CODES = TWO_PERSON_CODES | NO_WITHDRAWAL_CODES


def action_codes(raw_line: Mapping[str, Any]) -> list[str | None]:
    """Each labelled event's trial code (``None`` when it has none), in the order the
    label parser keeps them (stably sorted by start): index i is ``ClipLabels.events[i]``."""
    events = sorted(raw_line.get("events", []), key=lambda event: float(event["start_s"]))
    return [event.get("code") for event in events]


def separate_group_line(
    name: str, codes: str, outcomes: Sequence[ReviewerOutcome], in_bars: bool
) -> str:
    """One line of reviewer buckets for a group of scripted actions reported on its own,
    with the one-tap-wrong rate among verified one-tap cards and its 95% upper bound.

    As the action bars do, no bound is printed while a card's gate is unknown
    (``UNKNOWN``) or a one-tap card is unverified (``INSUFFICIENT_TRUTH``)."""
    if not outcomes:
        return f"{name} ({codes}): none in these labels"
    count = Counter(outcome.bucket for outcome in outcomes)
    wrong, verified = count["one_tap_wrong"], count["one_tap_correct"] + count["one_tap_wrong"]
    if count["gate_unknown"]:
        rate = f"{wrong}/{verified}; UNKNOWN"
    elif count["one_tap_unverified"]:
        rate = f"{wrong}/{verified}; INSUFFICIENT_TRUTH"
    elif verified:
        rate = f"{wrong}/{verified}, upper 95% {clopper_pearson_upper(wrong, verified):.1%}"
    else:
        rate = "0/0, no evidence"
    return (
        f"{name} ({codes}; {'in' if in_bars else 'not in'} the bars): {len(outcomes)} actions: "
        f"{count['silent_miss']} silent miss, {count['duplicate']} duplicate, "
        f"{count['question']} question, {count['needs_a_pick']} needs a pick, "
        f"{count['count_asked']} count asked, {count['count_asked_wrong']} count asked on a "
        f"wrong row, {count['evidence_refused']} evidence refused, "
        f"{count['one_tap_correct']} one tap right, {wrong} one tap wrong ({rate}), "
        f"{count['one_tap_unverified']} unverified, {count['held']} held, "
        f"{count['gate_unknown']} unknown gate"
    )


@dataclass(frozen=True)
class ScriptedTrial:
    clip: str
    start_s: float
    end_s: float
    code: str
    trial: int


def scripted_no_change_trials(
    raw_line: Mapping[str, Any], codes: frozenset[str] = NO_CHANGE_CODES
) -> tuple[list[ScriptedTrial], int]:
    """Read operator trial codes before the label parser drops them."""
    if not raw_line.get("session"):
        return [], 0
    trials: list[ScriptedTrial] = []
    excluded = 0
    for kind in ("events", "distractors"):
        for event in raw_line.get(kind, []):
            if event.get("code") not in codes:
                continue
            if kind == "events" and event["kind"] not in {"touch_no_change", "rearrange"}:
                excluded += 1
                continue
            trials.append(
                ScriptedTrial(
                    raw_line["clip"],
                    event["start_s"],
                    event["end_s"],
                    event["code"],
                    event["trial"],
                )
            )
    return trials, excluded


def trial_false_cards(
    trials: Sequence[ScriptedTrial], false_card_times: Sequence[float], slack_s: float
) -> list[bool]:
    return [
        any(trial.start_s - slack_s <= t <= trial.end_s + slack_s for t in false_card_times)
        for trial in trials
    ]


def idle_intervals(
    raw_line: Mapping[str, Any], margin_s: float = 60.0
) -> list[tuple[float, float]]:
    """The complement of merged person-presence windows; environmental changes stay idle."""
    duration = float(raw_line.get("duration_s", 0))
    windows = sorted(
        (
            min(duration, max(0.0, event["start_s"] - margin_s)),
            max(0.0, min(duration, event["end_s"] + margin_s)),
        )
        for kind in ("events", "distractors")
        for event in raw_line.get(kind, [])
    )
    idle: list[tuple[float, float]] = []
    cursor = 0.0
    for start, end in windows:
        if start > cursor:
            idle.append((cursor, start))
        cursor = max(cursor, end)
    if cursor < duration:
        idle.append((cursor, duration))
    return idle


def _idle_times(raw_line: Mapping[str, Any], times: Sequence[float]) -> list[float]:
    intervals = idle_intervals(raw_line)
    # Presence-window boundaries are excluded, even though they are also idle endpoints.
    windows = [event for kind in ("events", "distractors") for event in raw_line.get(kind, [])]
    return [
        t
        for t in times
        if any(start <= t <= end for start, end in intervals)
        and not any(event["start_s"] - 60 <= t <= event["end_s"] + 60 for event in windows)
    ]


def false_cards_in_idle(raw_line: Mapping[str, Any], false_card_times: Sequence[float]) -> int:
    return len(_idle_times(raw_line, false_card_times))


def false_cards_near_environment(
    raw_line: Mapping[str, Any], false_card_times: Sequence[float], window_s: float = 60.0
) -> int:
    notes = [
        note["t"]
        for note in raw_line.get("environment", [])
        if note.get("code") in {"ir_switch", "light_on", "light_off"}
    ]
    return sum(
        any(abs(t - note) <= window_s for note in notes)
        for t in _idle_times(raw_line, false_card_times)
    )


@dataclass(frozen=True)
class TwoPackage:
    n: int = 0
    correct: int = 0
    excluded: int = 0
    mirror_n: int = 0
    mirror_correct: int = 0
    single_package_off: int = 0
    mirror_excluded: int = 0


def two_package_controls(
    raw_lines: Sequence[Mapping[str, Any]],
    scored: Mapping[tuple[str, int], str | None],
    truth: Mapping[str, Any],
) -> TwoPackage:
    counts: Counter[str] = Counter()
    for line in raw_lines:
        clip_truth = truth.get(line["clip"])
        actions = (
            {action.event_index: action for action in clip_truth.actions} if clip_truth else {}
        )
        # Exactly the stable start-time sort used by event_labels.parse_labels.
        for index, event in enumerate(sorted(line.get("events", []), key=lambda e: e["start_s"])):
            code = event.get("code")
            prefix = "mirror_" if code in MIRROR_TWO_PACKAGE_CODES else ""
            if event["kind"] not in {"take", "putback"}:
                if code in TWO_PACKAGE_CODES | MIRROR_TWO_PACKAGE_CODES:
                    counts[prefix + "excluded"] += 1
                continue
            action = actions.get(index)
            certain = action is not None and action.quantity_status == "certain"
            bucket = scored.get((line["clip"], index))
            if action is not None and certain and action.quantity == 1 and bucket == "quantity_off":
                counts["single_package_off"] += 1
            if code not in TWO_PACKAGE_CODES | MIRROR_TWO_PACKAGE_CODES:
                continue
            if action is None or not certain or action.quantity != 2:
                counts[prefix + "excluded"] += 1
                continue
            counts[prefix + "n"] += 1
            counts[prefix + "correct"] += bucket == "quantity_correct"
    return TwoPackage(**counts)


@dataclass(frozen=True)
class RateBar:
    measure: str
    max_rate: float
    min_n: int


RATE_BARS = (RateBar("no_change_false_card", 0.10, 20),)


def rate_bar_verdict(bar: RateBar, failures: int, n: int) -> str:
    if not n:
        return "inconclusive: no scripted no-change trials in these labels"
    verdict = (
        "inconclusive" if n < bar.min_n else "met" if failures / n <= bar.max_rate else "not met"
    )
    return (
        f"{verdict}: {failures}/{n} ({failures / n:.1%}); upper 95% "
        f"{clopper_pearson_upper(failures, n):.1%}; minimum {bar.min_n}"
    )


def idle_bar_verdict(false_cards: int, idle_hours: float, near_environment: int) -> str:
    near = f"of which within 60 s of an IR switch or light change: {near_environment}"
    if idle_hours <= 0:
        return f"inconclusive: no idle time in these labels; {near}"
    verdict = "inconclusive" if idle_hours < 8 else "met" if false_cards == 0 else "not met"
    return (
        f"{verdict}: {false_cards} false cards in {idle_hours:g} idle hours; "
        f"upper 95% {poisson_upper(false_cards) / idle_hours:.3f}/hour; minimum 8 hours; {near}"
    )


def two_package_verdict(tp: TwoPackage) -> str:
    if not tp.n:
        verdict = "inconclusive: no adjudicated two-package controls in these labels"
    else:
        status = "inconclusive" if tp.n < 20 else "met" if tp.correct / tp.n >= 0.90 else "not met"
        verdict = (
            f"{status}: {tp.correct}/{tp.n} correct; error upper 95% "
            f"{clopper_pearson_upper(tp.n - tp.correct, tp.n):.1%}; minimum 20"
        )
    return (
        f"{verdict}; Q3/Q4 excluded {tp.excluded}; Q5 mirror two-package: "
        f"{tp.mirror_correct}/{tp.mirror_n} correct; excluded {tp.mirror_excluded}; "
        f"single_package_off {tp.single_package_off}"
    )


def truth_stock_units(quantity: int, unit: str, name: str, variant: str, size: str) -> int:
    count = printed_drink_pack_count(" ".join([name, variant, size]))
    return (
        quantity * count
        if unit in _DRINK_PACKAGES and count is not None and count >= 2
        else quantity
    )


# --- Labels -----------------------------------------------------------------------------

STANDING_CAVEATS = (
    "Labels are AI-authored until a person adjudicates them.",
    "One site, and small n.",
    "Gemini's output is not deterministic: never pool runs; compare paired runs only.",
    "The evaluation estimate includes thinking from total_tokens "
    "(output = max(output, total - input)); the endpoint does not report reasoning_tokens. "
    "X-5 is decided: bill evidenced thinking prospectively, with no rebilling; "
    "production bills thinking tokens to customer AI credit the same way for reads after "
    "WS9-T4's deploy, and earlier production reads exclude them. "
    "The evaluation dollars are not yet reconciled with Google's invoice.",
    "The harness does not exercise route authentication, the database gate itself (the "
    "replica stands in), worker queues or installed hardware.",
)


def _said(value: bool | None) -> str:
    return "not recorded" if value is None else "yes" if value else "no"


#: Where an action's truth comes from. Truth v1 (``scripts/exact_clip_truth.py``)
#: accepts any ``adjudicated_by`` string and attests nothing, so only truth v2
#: (M11a: an allowlisted adjudicator, attestations recorded) is human-adjudicated.
TruthSource = Literal["ai_labels", "truth_v1", "truth_v2"]


def truth_basis(
    *,
    source: TruthSource,
    blind_to_model_outputs: bool | None = None,
    watched_original_video: bool | None = None,
    shelf_count_reconciled: bool | None = None,
    exposure: Literal["dev", "regression-exposed", "sealed holdout"] = "dev",
) -> str:
    """What a number rests on: AI labels, truth v1, or truth v2 and its attestations; exposure."""
    attested = (blind_to_model_outputs, watched_original_video, shelf_count_reconciled)
    if any(value is not None for value in attested) and source != "truth_v2":
        raise ValueError("only truth v2 records the blind, video and shelf-count attestations")
    if source == "truth_v2":
        basis = (
            f"human-adjudicated (blind: {_said(blind_to_model_outputs)}; "
            f"watched original video: {_said(watched_original_video)}); "
            f"shelf-count reconciled: {_said(shelf_count_reconciled)}"
        )
    elif source == "truth_v1":
        basis = "exact truth v1 (adjudicated_by recorded, not attested)"
    else:
        basis = "AI labels"
    if exposure == "sealed holdout":
        return f"sealed holdout; {basis}"
    if exposure == "regression-exposed":
        return f"{basis}; regression-exposed"
    return basis


def placement(setup: str) -> str:
    """The close shelf is reported on its own; every other placement is informational."""
    return "close shelf" if setup.startswith("close_") else "far"


# --- Outcome files and paired comparison -------------------------------------------

#: v2 (WS4-T3) adds the count_asked buckets and quantity_asked: a v1 file scored a card
#: with an unchecked count as one tap, so the loader refuses to pair the two.
OUTCOMES_SCHEMA = "reviewer-outcomes-v2"
#: Provenance a paired comparison requires to be equal in both files.
PAIRED_ON = ("labels_sha256", "exact_truth_sha256")


@dataclass(frozen=True)
class ActionRecord:
    """One action's outcome, as the private outcome file keeps it (numbers and ids only)."""

    clip: str
    event_index: int
    kind: str
    placement: str
    truth_basis: str
    outcome: ReviewerOutcome
    catalog: str | None
    #: Its ``QUANTITY_BUCKETS`` entry, and its counted card's ``BEFORE_BUCKETS`` one.
    quantity: str | None = None
    before: str | None = None


@dataclass(frozen=True)
class FalseCardRecord:
    clip: str
    t: float
    category: str
    type: str
    gate: str | None


def outcomes_document(
    *,
    provenance: Mapping[str, str | None],
    runs: Sequence[tuple[float, Sequence[str], Sequence[ActionRecord], Sequence[FalseCardRecord]]],
) -> dict[str, Any]:
    """Each run: its cadence, every clip it read (those with no action or false card
    too, so two runs' false cards are compared only over the same clips), each
    action's outcome and each false card."""
    return {
        "schema": OUTCOMES_SCHEMA,
        **provenance,
        "runs": [
            {
                "every_s": every_s,
                "clips": list(clips),
                "actions": [
                    {
                        "clip": record.clip,
                        "event_index": record.event_index,
                        "kind": record.kind,
                        "placement": record.placement,
                        "truth_basis": record.truth_basis,
                        "bucket": record.outcome.bucket,
                        "gate": record.outcome.gate,
                        "suggested_inventory_item_id": record.outcome.suggested,
                        "wrong": list(record.outcome.wrong),
                        "held": record.outcome.held,
                        "catalog": record.catalog,
                        "quantity": record.quantity,
                        "before": record.before,
                    }
                    for record in actions
                ],
                "false_cards": [
                    {
                        "clip": card.clip,
                        "t": card.t,
                        "category": card.category,
                        "type": card.type,
                        "gate": card.gate,
                    }
                    for card in cards
                ],
            }
            for every_s, clips, actions, cards in runs
        ],
    }


ActionKey = tuple[float, str, int]
#: The buckets in which one tap writes the model's count to a row. A count_asked card
#: never does: the person types the count.
ONE_TAP_BUCKETS = frozenset({"one_tap_correct", "one_tap_wrong", "one_tap_unverified"})


class PairedAction(NamedTuple):
    """What a paired comparison reads of one action: its bucket and, for a one-tap
    bucket, the row one tap would write to (``suggested_inventory_item_id``)."""

    bucket: str
    suggested: str | None = None


def read_outcomes(path: Path) -> tuple[dict[str, Any], dict[ActionKey, PairedAction]]:
    """An outcome file's provenance and each action's bucket and one-tap row, by cadence,
    clip and event."""
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict) or raw.get("schema") != OUTCOMES_SCHEMA:
        raise ValueError(f"{path.name} is not a {OUTCOMES_SCHEMA} file")
    actions: dict[ActionKey, PairedAction] = {}
    for run in raw["runs"]:
        for action in run["actions"]:
            key = (float(run["every_s"]), str(action["clip"]), int(action["event_index"]))
            if key in actions:
                raise ValueError(f"{path.name} repeats an action")
            bucket = action["bucket"]
            if bucket not in BUCKETS:
                raise ValueError(f"{path.name} names an unknown bucket")
            row = action.get("suggested_inventory_item_id")
            if bucket in ONE_TAP_BUCKETS and not isinstance(row, str):
                raise ValueError(f"{path.name}: a one-tap action names no row")
            actions[key] = PairedAction(str(bucket), row if bucket in ONE_TAP_BUCKETS else None)
    provenance = {key: value for key, value in raw.items() if key not in ("schema", "runs")}
    return provenance, actions


@dataclass(frozen=True)
class Comparison:
    paired: int
    #: Actions with the same bucket in both runs and, for a one tap, the same row.
    agree: int
    improved: int
    worsened: int
    #: Changed actions with no rank: a move into or out of an unranked bucket
    #: (held, one_tap_unverified, gate_unknown), or one tap on another row in the same
    #: bucket (which row is right needs truth).
    unranked: int
    #: Bucket pairs (A, B), one per action, same-bucket ones included.
    transitions: dict[tuple[str, str], int] = field(default_factory=dict)
    #: Bucket pairs of the actions both runs one-tap, on different rows.
    row_flips: dict[tuple[str, str], int] = field(default_factory=dict)

    @property
    def p_value(self) -> float:
        return mcnemar_exact(self.improved, self.worsened)

    @property
    def disagreement(self) -> Rate:
        return Rate(self.paired - self.agree, self.paired)

    @property
    def same_bucket(self) -> int:
        """Actions in the same bucket in both runs, whatever row a one tap names."""
        return sum(count for (before, after), count in self.transitions.items() if before == after)

    @property
    def one_tap_conflicts(self) -> int:
        """Actions both runs one-tap on different rows. With the same frames and room
        catalog, at least one of the two writes the wrong row: a lower bound on
        one_tap_wrong over A and B together, which holds without truth."""
        return sum(self.row_flips.values())


def _one_tap_row(action: PairedAction) -> str | None:
    if action.bucket not in ONE_TAP_BUCKETS:
        return None
    if action.suggested is None:
        raise ValueError("a one-tap action names no row: it cannot be paired")
    return action.suggested


def compare(a: Mapping[ActionKey, PairedAction], b: Mapping[ActionKey, PairedAction]) -> Comparison:
    """Pair two runs action by action: agreement, and which way each change went.

    Two one taps on different rows disagree even in the same bucket: one of them
    writes the wrong row. Without truth that change has no rank, so it counts as
    changed without a rank, never towards McNemar.
    """
    if set(a) != set(b):
        raise ValueError("a paired comparison needs the same actions in both runs")
    transitions: Counter[tuple[str, str]] = Counter()
    flips: Counter[tuple[str, str]] = Counter()
    for key in a:
        pair = (a[key].bucket, b[key].bucket)
        transitions[pair] += 1
        rows = _one_tap_row(a[key]), _one_tap_row(b[key])
        if rows[0] is not None and rows[1] is not None and not _same_id(*rows):
            flips[pair] += 1
    improved = worsened = unranked = 0
    for (before, after), count in transitions.items():
        if before == after:
            unranked += flips[(before, after)]
        elif before not in BUCKET_RANK or after not in BUCKET_RANK:
            unranked += count
        elif BUCKET_RANK[after] < BUCKET_RANK[before]:
            improved += count
        else:
            worsened += count
    agree = sum(
        count - flips[(before, after)]
        for (before, after), count in transitions.items()
        if before == after
    )
    return Comparison(len(a), agree, improved, worsened, unranked, dict(transitions), dict(flips))


def _needed_one_way(alpha: float = 0.05) -> int:
    needed = 1
    while mcnemar_exact(needed, 0) >= alpha:
        needed += 1
    return needed


def comparison_lines(result: Comparison, *, same_catalog: bool = True) -> list[str]:
    """The comparison as printed. ``same_catalog``: both runs read one room catalog, so
    two one taps on different rows bound one_tap_wrong."""
    p = result.p_value
    if p < 0.05:
        verdict = "B improved on A" if result.improved > result.worsened else "B worsened on A"
    else:
        verdict = (
            f"inconclusive at this n (significance at 0.05 needs at least "
            f"{_needed_one_way()} discordant actions, all one way)"
        )
    conflicts = (
        f"provable one-tap conflicts (same frames and catalog): {result.one_tap_conflicts}, "
        "a lower bound on one_tap_wrong (A and B together)"
        if same_catalog
        else f"one-tap on different rows: {result.one_tap_conflicts} (different room catalogs: "
        "not a bound on one_tap_wrong)"
    )
    lines = [
        f"{result.paired} paired actions; same bucket in both: {result.same_bucket}",
        f"different bucket or one-tap row: {result.disagreement}",
        f"improved {result.improved}, worsened {result.worsened}, changed without a rank "
        f"{result.unranked}; exact McNemar p={p:.3f}: {verdict}",
        conflicts,
    ]
    if result.paired and result.paired - result.agree > 0.1 * result.paired:
        lines.append(
            "More than 10% of outcomes differ (plan risk K5, Gemini noise): on this cohort a "
            "lever comparison is inconclusive unless McNemar is significant."
        )
    lines += [
        f"  {before} -> {after}: {count}"
        for (before, after), count in sorted(result.transitions.items())
        if before != after
    ]
    lines += [
        f"  {before} -> {after}, another row: {count}"
        for (before, after), count in sorted(result.row_flips.items())
        if before == after
    ]
    return lines


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Reviewer-outcome scorecard: compare two runs' outcome files, paired."
    )
    commands = parser.add_subparsers(dest="command", required=True)
    paired = commands.add_parser("compare", help="pair two runs' outcome files, action by action")
    paired.add_argument("a", type=Path, help="the earlier run's outcome file")
    paired.add_argument("b", type=Path, help="the later run's outcome file")
    args = parser.parse_args(argv)
    try:
        provenance_a, actions_a = read_outcomes(args.a)
        provenance_b, actions_b = read_outcomes(args.b)
        for key in PAIRED_ON:
            if provenance_a.get(key) != provenance_b.get(key):
                raise ValueError(f"the runs were scored against different {key}; never pool them")
        result = compare(actions_a, actions_b)
    except (OSError, ValueError, KeyError, TypeError) as error:
        parser.error(str(error))
    for key in sorted(set(provenance_a) | set(provenance_b)):
        if key not in PAIRED_ON and provenance_a.get(key) != provenance_b.get(key):
            print(f"{key}: A {provenance_a.get(key)}; B {provenance_b.get(key)}")
    same_catalog = provenance_a.get("room_catalog_sha256") == provenance_b.get(
        "room_catalog_sha256"
    )
    print("\n".join(comparison_lines(result, same_catalog=same_catalog)))
    return 0


if __name__ == "__main__":
    sys.exit(main())

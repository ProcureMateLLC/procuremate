"""Hand-made frozen room catalogs for the Gemini evaluation: draft, validate, freeze.

Helpers 0.3.16+ (Desktop 1.1.59+) ask for the counted ``room-catalog-v2`` first
and fall back to ``room-catalog-v1`` only after a 422
``unsupported_recognition_contract`` (``procuremate_agent/cloud/transport.py``);
installed 0.3.15 Helpers always ask for v1. Either way production reads every clip
against the room's product list, so the measurement that matches production does
too (``scripts/evaluate_gemini_clip.py --room-catalog``). This tool makes such a list
for a synthetic room from a hand-written CSV, one line per active inventory row.
Nothing here reads a database or production. A frozen room is three kinds of file:

- the ``room-catalog-v1`` JSON, the shape the route sends
  (``apps/web/lib/vision/room-product-catalog.ts``), built as
  ``camera_attribution.room_product_catalog`` builds it (migration
  ``20261006130613``): items ordered by id; ``unit_name`` the room unit trimmed of
  spaces, else the canonical unit; more than 100 rows an empty, truncated list;
- a gate-facts sidecar per profile, for ``--gate-facts``: what the suggestion gate
  reads about each row (canonical item and unit, room unit, count on hand) and how
  many cameras watch the room, bound to the catalog's contents hash;
- provenance: the CSV's, the tool's and every output's hash, never a local path.

Ids are UUIDv5 names under this tool's own namespace (``NAMESPACE``): the room and
its rows by the room key (the CSV's file name) and each row's ``item`` key,
canonical products by their name alone (global, like ``canonical_items``). A
version 5 id can never be a production row's id, which the database makes as
version 4. The ``snapshot_id`` is synthetic: the SQL's formula over a synthetic
organization. Whether its bytes match Postgres's ``jsonb::text`` is unverified
(plan Appendix A.7); the evaluator only compares it with itself.

Two gate-facts profiles describe the rows behind one list:

- ``clean``, the baseline: every canonical unit is the row's ``package_type`` and
  every room unit is blank, as a correctly configured room would be;
- ``as_typed``: the units as typed in the CSV, a blank canonical unit being the
  database's default ``each`` (``0001_initial_schema.sql``). A sensitivity
  illustration only: decision D3 is decided from production counts (S6).

The list itself is always built from the clean profile, so both profiles rescore
the same saved replies at no cost::

    python -B -m scripts.room_catalog draft <room>.csv
    python -B -m scripts.room_catalog validate <room>.csv
    python -B -m scripts.room_catalog freeze <room>.csv
    python -B -m scripts.room_catalog validate <room>.json --gate-facts <room>.gate.json

Every writer refuses a path inside a git checkout (``scripts/private_paths.py``):
catalogs, gate facts and provenance belong in the private data root.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
import os
import stat
import sys
import uuid
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal, NoReturn

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from scripts.clip_contract import _UUID, FrozenRoomCatalog, _unique_keys
from scripts.private_paths import refuse_inside_git
from scripts.reviewer_scorecard import (
    CATALOG_ROW_LIMIT,
    DEPLOYED_UNIT_RULE,
    PACKAGE_TYPES,
    GateRow,
    GateState,
    UnitRule,
    camera_product_text,
    camera_unit_key,
)
from scripts.source_pins import file_sha

#: This tool's UUIDv5 namespace. Its ids are version 5; production's are version 4.
NAMESPACE = uuid.UUID("16cecf8a-cc07-491b-ba8c-58ab13b6e5b0")
CONTRACT = "room-catalog-v1"
#: The CSV's columns: one line per active inventory row in the room.
COLUMNS = (
    "item",
    "display_name",
    "brand",
    "canonical_name",
    "package_type",
    "canonical_unit",
    "room_unit",
    "quantity_on_hand",
)
#: canonical_items.unit_of_measure's default (0001_initial_schema.sql).
CANONICAL_UNIT_DEFAULT = "each"
_INT4_MAX = 2_147_483_647
_DEPLOYED: UnitRule = DEPLOYED_UNIT_RULE

Profile = Literal["clean", "as_typed"]
PROFILES: tuple[Profile, ...] = ("clean", "as_typed")
PROFILE_MEANING: dict[Profile, str] = {
    "clean": "every canonical unit is the row's package and every room unit is blank, as a "
    "correctly configured room would be",
    "as_typed": "units as typed, a sensitivity illustration only: D3 is decided from production "
    "counts (S6), and the list the model saw shows the clean units",
}
GATE_FACTS_SCHEMA = "room-catalog-gate-facts-v1"
PROVENANCE_SCHEMA = "room-catalog-provenance-v1"
SNAPSHOT_BASIS = (
    "synthetic: the formula of camera_attribution.room_product_catalog (migration "
    "20261006130613) over a synthetic organization; byte parity with Postgres jsonb::text "
    "is unverified"
)
TOOL = "agent/scripts/room_catalog.py"
TOOL_SHA256 = file_sha(Path(__file__))


def synthetic_id(kind: str, *names: str) -> str:
    """The UUIDv5 this tool gives a ``kind`` of thing with these ``names``."""
    return str(uuid.uuid5(NAMESPACE, json.dumps([kind, *names], ensure_ascii=False)))


SYNTHETIC_ORGANIZATION_ID = synthetic_id("organization", "synthetic")


# --- The hand-written rows ----------------------------------------------------------


@dataclass(frozen=True)
class SourceRow:
    """One CSV line: one active inventory row of the room, its units as typed.

    ``package_type`` is the camera's word for one counted unit of the product. An
    empty optional cell is unset (``None``); every other cell is kept as typed.
    """

    line: int
    item: str
    display_name: str
    brand: str
    canonical_name: str | None
    package_type: str
    canonical_unit: str | None
    room_unit: str | None
    quantity_on_hand: int


def _row(line: int, cell: Mapping[str, str]) -> SourceRow:
    def refused(problem: str) -> ValueError:
        return ValueError(f"line {line}: {problem}")

    for column, value in cell.items():
        if "\x00" in value:
            raise refused(f"{column} holds a NUL character, which database text cannot")
    item = cell["item"].strip()
    if not item:
        raise refused("item is empty: every row needs its own key")
    if not cell["display_name"].strip():
        raise refused("display_name is empty")
    package = cell["package_type"]
    if package not in PACKAGE_TYPES:
        raise refused(
            f"package_type must be one of {', '.join(PACKAGE_TYPES)} (the camera's words for "
            f"one counted unit), not {package!r}"
        )
    canonical_name = cell["canonical_name"]
    if canonical_name and not canonical_name.strip():
        raise refused("canonical_name is blank: leave it empty for a row with no canonical item")
    canonical_unit = cell["canonical_unit"] or None
    if canonical_unit is not None and not canonical_name:
        raise refused(
            "canonical_unit needs a canonical_name: a row with no canonical item has none"
        )
    quantity = cell["quantity_on_hand"]
    if not (quantity.isascii() and quantity.isdigit()) or int(quantity) > _INT4_MAX:
        raise refused(f"quantity_on_hand must be a whole number 0..{_INT4_MAX}, not {quantity!r}")
    return SourceRow(
        line,
        item,
        cell["display_name"],
        cell["brand"],
        canonical_name or None,
        package,
        canonical_unit,
        cell["room_unit"] or None,
        int(quantity),
    )


def parse_rows(text: str) -> tuple[SourceRow, ...]:
    """The CSV's rows, or ``ValueError`` naming the line at fault."""
    reader = csv.reader(io.StringIO(text.removeprefix("\ufeff"), newline=""))
    header = next(reader, [])
    unknown = [column for column in header if column not in COLUMNS]
    if unknown:
        raise ValueError(
            f"unknown column {', '.join(unknown)}; the columns are {', '.join(COLUMNS)}"
        )
    missing = [column for column in COLUMNS if column not in header]
    if missing:
        raise ValueError(f"missing column {', '.join(missing)}")
    if len(set(header)) != len(header):
        raise ValueError("a column repeats in the header")
    rows: list[SourceRow] = []
    first: dict[str, int] = {}
    for cells in reader:
        if not cells:
            continue
        line = reader.line_num
        if len(cells) != len(header):
            raise ValueError(f"line {line}: {len(cells)} cells, expected {len(header)}")
        row = _row(line, dict(zip(header, cells, strict=True)))
        if row.item in first:
            raise ValueError(f"line {line}: item {row.item} repeats line {first[row.item]}")
        first[row.item] = line
        rows.append(row)
    return tuple(rows)


# --- The gate's facts -----------------------------------------------------------------


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)


class FactRow(_Strict):
    """One active row of the room as the gate reads it (20261006155026:91-104)."""

    inventory_item_id: str = Field(pattern=_UUID)
    canonical_item_id: str | None = Field(pattern=_UUID)
    #: canonical_items.unit_of_measure: set exactly when the row joins a canonical item.
    canonical_unit: str | None
    #: inventory_items.unit as typed; ``None`` when unset.
    room_unit: str | None
    quantity_on_hand: int = Field(ge=0, le=_INT4_MAX)

    @model_validator(mode="after")
    def unit_with_its_canonical_item(self) -> FactRow:
        if (self.canonical_item_id is None) != (self.canonical_unit is None):
            raise ValueError("a canonical unit comes with a canonical item, and only with one")
        return self

    def gate_row(self) -> GateRow:
        return GateRow(
            self.inventory_item_id,
            self.canonical_item_id,
            self.canonical_unit,
            self.room_unit,
            self.quantity_on_hand,
        )


class GateFacts(_Strict):
    """What the suggestion gate reads behind one frozen room catalog (``--gate-facts``)."""

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True, populate_by_name=True)

    schema_name: Literal["room-catalog-gate-facts-v1"] = Field(alias="schema")
    profile: Profile
    #: The catalog these rows are behind: its contents hash, ``FrozenRoomCatalog.sha256``.
    room_catalog_sha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    #: Cameras watching the room (S0). More than one holds every card.
    cameras_in_room: int = Field(ge=1)
    rows: tuple[FactRow, ...]

    @field_validator("rows", mode="before")
    @classmethod
    def freeze_json_array(cls, value: object) -> object:
        if not isinstance(value, list | tuple):
            raise ValueError("gate rows must be a JSON array")
        return tuple(value)

    def wire(self) -> dict[str, Any]:
        return self.model_dump(mode="json", by_alias=True)

    def gate_rows(self) -> tuple[GateRow, ...]:
        return tuple(row.gate_row() for row in self.rows)


def _bound(facts: GateFacts, catalog: FrozenRoomCatalog) -> GateFacts:
    """``facts``, or ``ValueError`` unless they describe exactly this catalog's rows."""
    if facts.room_catalog_sha256 != catalog.sha256:
        raise ValueError(
            "these gate facts are for another room catalog (contents sha256 "
            f"{facts.room_catalog_sha256}, not {catalog.sha256})"
        )
    ids = [row.inventory_item_id.lower() for row in facts.rows]
    if len(set(ids)) != len(ids):
        raise ValueError("a gate row repeats an inventory item")
    if catalog.truncated:
        return facts  # The gate stops at the truncated list (G5) and reads no row.
    listed = {item.inventory_item_id.lower(): item for item in catalog.items}
    if set(ids) != set(listed):
        raise ValueError(
            "gate facts must list exactly the catalog's rows: "
            f"{len(set(listed) - set(ids))} missing, {len(set(ids) - set(listed))} not listed"
        )
    for row in facts.rows:
        item = listed[row.inventory_item_id.lower()]
        if (row.canonical_item_id or "").lower() != (item.canonical_item_id or "").lower():
            raise ValueError(
                f"gate row {row.inventory_item_id} does not join the catalog's canonical item"
            )
    return facts


def bind_gate_facts(
    catalog: FrozenRoomCatalog,
    rows: Sequence[FactRow],
    *,
    profile: Profile,
    cameras_in_room: int = 1,
) -> GateFacts:
    """Gate facts for ``catalog``'s rows, checked to describe exactly those rows."""
    facts = GateFacts.model_validate(
        {
            "schema": GATE_FACTS_SCHEMA,
            "profile": profile,
            "room_catalog_sha256": catalog.sha256,
            "cameras_in_room": cameras_in_room,
            "rows": tuple(rows),
        }
    )
    return _bound(facts, catalog)


def _no_constant(name: str) -> NoReturn:
    raise ValueError(f"not JSON: {name}")


def _strict_json(path: Path) -> Any:
    return json.loads(
        path.read_text(encoding="utf-8"),
        parse_constant=_no_constant,
        object_pairs_hook=_unique_keys,
    )


def load_gate_facts(path: Path, catalog: FrozenRoomCatalog) -> GateFacts:
    """A gate-facts sidecar, or ``ValueError`` unless it describes exactly ``catalog``'s rows."""
    return _bound(GateFacts.model_validate(_strict_json(path)), catalog)


def gate_state(catalog: FrozenRoomCatalog | None, facts: GateFacts | None) -> GateState | None:
    """The gate a reading from this frozen catalog meets: its snapshot, and its rows if known.

    ``None`` without a catalog (the baseline prompt makes no choice to judge).
    """
    if catalog is None:
        return None
    if facts is not None:
        _bound(facts, catalog)
    return GateState(
        catalog.snapshot_id,
        catalog.truncated,
        frozenset(item.inventory_item_id for item in catalog.items),
        facts.gate_rows() if facts is not None else None,
        facts.cameras_in_room if facts is not None else 1,
    )


# --- The synthetic snapshot -------------------------------------------------------------

_ESCAPES = {
    '"': '\\"',
    "\\": "\\\\",
    "\b": "\\b",
    "\f": "\\f",
    "\n": "\\n",
    "\r": "\\r",
    "\t": "\\t",
}


def _jsonb_string(text: str) -> str:
    return (
        '"'
        + "".join(
            _ESCAPES.get(char, f"\\u{ord(char):04x}" if ord(char) < 0x20 else char) for char in text
        )
        + '"'
    )


def jsonb_text(value: object) -> str:
    """``value`` as Postgres prints a jsonb (``escape_json``, ``JsonbToCString``).

    Object keys go shortest first, then by their UTF-8 bytes; ``": "`` follows a key
    and ``", "`` separates entries.
    """
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, str):
        return _jsonb_string(value)
    if isinstance(value, list | tuple):
        return "[" + ", ".join(jsonb_text(item) for item in value) + "]"
    if isinstance(value, dict):
        keys = sorted(value, key=lambda key: (len(str(key).encode()), str(key).encode()))
        return (
            "{"
            + ", ".join(f"{_jsonb_string(str(key))}: {jsonb_text(value[key])}" for key in keys)
            + "}"
        )
    raise TypeError(f"no jsonb text for a {type(value).__name__}")


def snapshot_id(
    organization_id: str, room_id: str, identity: Sequence[Mapping[str, object]]
) -> str:
    """``room_product_catalog``'s snapshot: sha256 of the room's identity rows as jsonb text."""
    text = jsonb_text(
        {
            "contract": CONTRACT,
            "organization_id": organization_id,
            "room_id": room_id,
            "items": [dict(row) for row in identity],
        }
    )
    return "sha256:" + hashlib.sha256(text.encode("utf-8")).hexdigest()


# --- Drafting a room ------------------------------------------------------------------


def _canonical_id(row: SourceRow) -> str | None:
    if row.canonical_name is None:
        return None
    return synthetic_id("canonical_item", camera_product_text(row.canonical_name))


def _fact(row: SourceRow, inventory_item_id: str, profile: Profile) -> FactRow:
    canonical = _canonical_id(row)
    unit: str | None
    if canonical is None:
        unit = None
    elif profile == "clean":
        unit = row.package_type
    else:
        unit = row.canonical_unit if row.canonical_unit is not None else CANONICAL_UNIT_DEFAULT
    return FactRow(
        inventory_item_id=inventory_item_id,
        canonical_item_id=canonical,
        canonical_unit=unit,
        room_unit=None if profile == "clean" else row.room_unit,
        quantity_on_hand=row.quantity_on_hand,
    )


def _unit_name(room_unit: str | None, canonical_unit: str | None) -> str:
    """``coalesce(nullif(btrim(unit), ''), btrim(unit_of_measure), '')``: btrim trims spaces."""
    room = (room_unit or "").strip(" ")
    if room:
        return room
    return (canonical_unit or "").strip(" ")


@dataclass(frozen=True)
class Draft:
    """A room drafted from its rows: the list the route would send and the rows behind it."""

    room: str
    rows: tuple[SourceRow, ...]
    #: Each row's ``inventory_item_id``, by its ``item`` key.
    ids: dict[str, str]
    catalog: FrozenRoomCatalog

    def canonical_id(self, row: SourceRow) -> str | None:
        return _canonical_id(row)

    def facts(self, profile: Profile, *, cameras_in_room: int = 1) -> GateFacts:
        rows = sorted(self.rows, key=lambda row: self.ids[row.item])
        return bind_gate_facts(
            self.catalog,
            [_fact(row, self.ids[row.item], profile) for row in rows],
            profile=profile,
            cameras_in_room=cameras_in_room,
        )


def draft(rows: Sequence[SourceRow], room: str) -> Draft:
    """The room-catalog-v1 list ``room``'s rows make, built from their clean facts."""
    if not room.strip():
        raise ValueError("a room needs a key")
    ids = {row.item: synthetic_id("inventory_item", room, row.item) for row in rows}
    if len(ids) != len(rows):
        raise ValueError("every row needs its own item key")
    room_id = synthetic_id("room", room)
    items: list[dict[str, Any]] = []
    identity: list[dict[str, Any]] = []
    for row in sorted(rows, key=lambda row: ids[row.item]):
        fact = _fact(row, ids[row.item], "clean")
        item = {
            "inventory_item_id": fact.inventory_item_id,
            "canonical_item_id": fact.canonical_item_id,
            "display_name": row.display_name,
            "canonical_name": row.canonical_name or "",
            "brand": row.brand,
            "unit_name": _unit_name(fact.room_unit, fact.canonical_unit),
        }
        items.append(item)
        identity.append(
            {
                **item,
                "room_unit": fact.room_unit or "",
                "canonical_unit": fact.canonical_unit or "",
            }
        )
    truncated = len(rows) > CATALOG_ROW_LIMIT
    catalog = FrozenRoomCatalog.model_validate(
        {
            "contract": CONTRACT,
            "snapshot_id": snapshot_id(SYNTHETIC_ORGANIZATION_ID, room_id, identity),
            "room_id": room_id,
            "truncated": truncated,
            "items": [] if truncated else items,
        }
    )
    return Draft(room, tuple(rows), ids, catalog)


# --- Lints ----------------------------------------------------------------------------


@dataclass(frozen=True)
class Finding:
    """An error a room cannot have, or a warning about a suggestion that cannot survive."""

    level: Literal["error", "warning"]
    code: str
    #: The row or rows at fault: the CSV's item key, or the catalog's display name.
    label: str
    message: str

    def __str__(self) -> str:
        return f"{self.level} {self.code}: {self.label}: {self.message}"


def _structure(count: int, rows: Sequence[tuple[str, str | None]]) -> list[Finding]:
    """Errors: more rows than the list holds, or two rows of one canonical product."""
    found: list[Finding] = []
    if count > CATALOG_ROW_LIMIT:
        found.append(
            Finding(
                "error",
                "too_many_rows",
                f"{count} rows",
                f"production sends more than {CATALOG_ROW_LIMIT} rows as an empty, truncated "
                "list, and every choice becomes uncertain",
            )
        )
    groups: dict[str, list[str]] = {}
    for label, canonical in rows:
        if canonical is not None:
            groups.setdefault(canonical.lower(), []).append(label)
    for labels in groups.values():
        if len(labels) > 1:
            found.append(
                Finding(
                    "error",
                    "duplicate_canonical",
                    ", ".join(labels),
                    "these rows are one canonical product; production keeps one active row per "
                    "product per room (unique index, migration 20260706150000)",
                )
            )
    return found


def _fold(unit: str) -> str:
    folded = camera_unit_key(unit, _DEPLOYED)
    if folded in PACKAGE_TYPES:
        return f"{_DEPLOYED} folds it to {folded!r}"
    return f"{_DEPLOYED} does not fold it either"


def _apart(canonical: str, rule: UnitRule) -> str:
    """Why ``rule`` still keys a row's unit (its key ``canonical``) apart from the package."""
    if canonical == "each":
        return "by decision D3 each matches no other package"
    containers = camera_unit_key("jar", rule) == camera_unit_key("bottle", rule)
    return f"{rule} folds only true unit synonyms (D2)" + (
        " and a jar as a bottle (D3d)" if containers else ""
    )


def _package_word(unit: str) -> str | None:
    """The camera word a listed unit names: itself when it is one, else its deployed key."""
    for word in (camera_product_text(unit), camera_unit_key(unit, _DEPLOYED)):
        if word in PACKAGE_TYPES:
            return word
    return None


def lint_facts(
    catalog: FrozenRoomCatalog,
    facts: GateFacts,
    *,
    labels: Mapping[str, str] | None = None,
    packages: Mapping[str, str] | None = None,
    rule: UnitRule = _DEPLOYED,
) -> list[Finding]:
    """Warnings: rows whose units keep a right reading from becoming a one-tap suggestion.

    Judged under ``rule``, the deployed unit rule unless a caller names another.
    Under room-unit-v1 a row's unit is the one it is counted in: its room unit when
    that is not blank (``strip(" ")``, as ``btrim`` trims), else its canonical unit,
    and a room unit never disagrees with anything. Under any other rule (155026,
    synonyms-v1, synonyms-v2) the canonical unit is judged and a room unit that
    disagrees with it is its own warning (G3), and each also names what the
    deployed rule's key changes. ``packages`` (each row's own package, when known)
    adds a warning for a unit that is a camera word, but not the one for this
    product: the gate keys the package as well (D3d), so a jar and a bottle agree
    under synonyms-v2 and room-unit-v1.
    ``labels`` and ``packages`` are keyed by inventory item id, compared in any case
    as the gate facts' binding compares them.
    """
    given = labels or {item.inventory_item_id: item.display_name for item in catalog.items}
    names = {key.lower(): label for key, label in given.items()}
    package_of = {key.lower(): package for key, package in (packages or {}).items()}
    found: list[Finding] = []
    what_if = rule != _DEPLOYED
    room_rule = rule == "room-unit-v1"
    for row in facts.rows:
        if row.canonical_unit is None:
            continue
        label = names.get(row.inventory_item_id.lower(), row.inventory_item_id)
        room_set = row.room_unit is not None and row.room_unit.strip(" ") != ""
        if room_rule and row.room_unit is not None and room_set:
            unit, whose = row.room_unit, "room unit"
        else:
            unit, whose = row.canonical_unit, "canonical unit"
        canonical = camera_unit_key(unit, rule)
        package = package_of.get(row.inventory_item_id.lower())
        if canonical not in PACKAGE_TYPES:
            found.append(
                Finding(
                    "warning",
                    "unit_outside_enum",
                    label,
                    f"{whose} {unit!r} is not one of the camera's package "
                    f"words ({', '.join(PACKAGE_TYPES)}), so no reading matches it (G2); "
                    + (_fold(unit) if what_if else "it is no true synonym of one (D2)"),
                )
            )
        elif package is not None and canonical != camera_unit_key(package, rule):
            deployed = camera_unit_key(unit, _DEPLOYED)
            if not what_if:
                why = _apart(canonical, rule)
            elif deployed == camera_unit_key(package, _DEPLOYED):
                why = f"{_DEPLOYED} changes this: it keys {unit!r} and {package!r} alike (D3d)"
            else:
                why = f"{_DEPLOYED} does not change this: " + _apart(deployed, _DEPLOYED)
            found.append(
                Finding(
                    "warning",
                    "package_differs",
                    label,
                    f"{whose} {unit!r} is not the package one unit of this "
                    f"product is ({package!r}): a right reading of it does not survive (G2); "
                    + why,
                )
            )
        if not room_rule and row.room_unit is not None and room_set:
            if camera_unit_key(row.room_unit, rule) != canonical:
                # Every rule with this check is a what-if now: room-unit-v1 has none.
                reconciled = camera_unit_key(row.room_unit, _DEPLOYED) == camera_unit_key(
                    row.canonical_unit, _DEPLOYED
                )
                note = f"; {_DEPLOYED} " + (
                    "reconciles them"
                    if reconciled
                    else f"judges the row by its room unit {row.room_unit!r} instead"
                )
                found.append(
                    Finding(
                        "warning",
                        "room_unit_mismatch",
                        label,
                        f"room unit {row.room_unit!r} is not the canonical unit "
                        f"{row.canonical_unit!r}, so no suggestion survives for this row (G3)"
                        + note,
                    )
                )
    return found


def lint_draft(made: Draft, *, rule: UnitRule = _DEPLOYED) -> list[Finding]:
    """A drafted room: its errors, then what its rows as typed (``as_typed``) would lose."""
    labels = {made.ids[row.item]: row.item for row in made.rows}
    line = {row.item: row.line for row in made.rows}
    warnings = lint_facts(
        made.catalog,
        made.facts("as_typed"),
        labels=labels,
        packages={made.ids[row.item]: row.package_type for row in made.rows},
        rule=rule,
    )
    return [
        *_structure(len(made.rows), [(row.item, made.canonical_id(row)) for row in made.rows]),
        *sorted(warnings, key=lambda finding: line[finding.label]),
    ]


def lint_catalog(catalog: FrozenRoomCatalog, facts: GateFacts | None = None) -> list[Finding]:
    """A frozen catalog: its errors, then its rows' units (from its gate facts when given).

    With gate facts, a row's package is the unit the list shows when that is a
    camera word: ``freeze`` lists each row's ``package_type``, so a frozen room and
    its gate facts lint as its CSV does, the canonical-``each`` warning (D3) included.
    """
    found = _structure(
        len(catalog.items), [(item.display_name, item.canonical_item_id) for item in catalog.items]
    )
    if catalog.truncated:
        found.append(
            Finding(
                "error",
                "truncated",
                "the room",
                "a truncated list offers no choice: every selection becomes uncertain",
            )
        )
    if facts is not None:
        packages = {
            item.inventory_item_id: word
            for item in catalog.items
            if (word := _package_word(item.unit_name)) is not None
        }
        return found + lint_facts(catalog, facts, packages=packages)
    for item in catalog.items:
        unit = camera_unit_key(item.unit_name, _DEPLOYED)
        if unit and unit not in PACKAGE_TYPES:
            found.append(
                Finding(
                    "warning",
                    "unit_outside_enum",
                    item.display_name,
                    f"the list shows unit {item.unit_name!r}, not one of the camera's package "
                    "words: it is the unit the row is counted in, so no reading matches it (G2); "
                    + _fold(item.unit_name),
                )
            )
    return found


# --- The command line -------------------------------------------------------------------


def _json(value: object) -> str:
    return json.dumps(value, indent=1, ensure_ascii=False) + "\n"


def _output(parser: argparse.ArgumentParser, path: Path) -> Path:
    if path.suffix != ".json":
        parser.error(f"{path}: the output is a .json file")
    try:
        refuse_inside_git(path)
    except ValueError as error:
        parser.error(str(error))
    return path


def _load_draft(parser: argparse.ArgumentParser, path: Path) -> tuple[Draft, bytes]:
    try:
        data = path.read_bytes()
        return draft(parse_rows(data.decode("utf-8")), path.stem), data
    except (OSError, ValueError) as error:
        parser.error(f"{path.name}: {' '.join(str(error).split())}")


def _report(found: Sequence[Finding]) -> bool:
    """Print the findings; whether any is an error."""
    for finding in found:
        print(finding)
    return any(finding.level == "error" for finding in found)


def frozen_paths(out: Path) -> tuple[Path, Path, Path, Path]:
    """A frozen room's files: the catalog, its clean and as_typed gate facts, provenance."""
    return (
        out,
        out.with_name(f"{out.stem}.gate.json"),
        out.with_name(f"{out.stem}.as_typed.gate.json"),
        out.with_name(f"{out.stem}.provenance.json"),
    )


def _sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _write_read_only(path: Path, text: str, created: list[Path]) -> None:
    """Create ``path`` as a new, read-only file; ``created`` gains it once it exists.

    The path is added as soon as this call has made the file, so a failed write can
    be undone; a file that was there already is never added, so never removed.
    """
    with path.open("xb") as written:
        created.append(path)
        written.write(text.encode("utf-8"))
    os.chmod(path, stat.S_IREAD | stat.S_IRGRP | stat.S_IROTH)


def _unwrite(created: Sequence[Path]) -> list[str]:
    """Remove the files a failed freeze made; the names of any that would not go."""
    stuck: list[str] = []
    for path in created:
        try:
            os.chmod(path, stat.S_IREAD | stat.S_IWRITE)
            path.unlink()
        except OSError:
            stuck.append(path.name)
    return stuck


def _draft(parser: argparse.ArgumentParser, args: argparse.Namespace) -> int:
    made, _ = _load_draft(parser, args.csv)
    out = _output(parser, args.out or args.csv.with_name(f"{made.room}.draft.json"))
    if _report(lint_draft(made)):
        print("Nothing written: fix the errors above.")
        return 1
    try:
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(_json(made.catalog.wire()), encoding="utf-8")
    except OSError as error:
        parser.error(f"{out.name} cannot be written: {error}")
    print(
        f"Draft room catalog {out.name}: contents sha256 {made.catalog.sha256}; "
        f"{len(made.catalog.items)} items; snapshot {made.catalog.snapshot_id} (synthetic). "
        "Review it, then freeze the CSV."
    )
    return 0


def _freeze(parser: argparse.ArgumentParser, args: argparse.Namespace) -> int:
    made, source = _load_draft(parser, args.csv)
    if args.cameras_in_room < 1:
        parser.error("--cameras-in-room is at least 1")
    paths = frozen_paths(args.out or args.csv.with_suffix(".json"))
    for path in paths:
        _output(parser, path)
    existing = [path.name for path in paths if path.exists()]
    if existing:
        parser.error(
            f"already frozen: {', '.join(existing)} exist. Frozen files are never overwritten; "
            "freeze a changed room under a new name"
        )
    found = lint_draft(made)
    if _report(found):
        print("Nothing frozen: fix the errors above.")
        return 1
    catalog_path, clean_path, typed_path, provenance_path = paths
    catalog = made.catalog
    texts = {catalog_path: _json(catalog.wire())}
    sidecars: tuple[tuple[Path, Profile], ...] = ((clean_path, "clean"), (typed_path, "as_typed"))
    for path, profile in sidecars:
        texts[path] = _json(made.facts(profile, cameras_in_room=args.cameras_in_room).wire())
    provenance = {
        "schema": PROVENANCE_SCHEMA,
        "tool": TOOL,
        "tool_sha256": TOOL_SHA256,
        "frozen_at": datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "source": {"name": args.csv.name, "sha256": hashlib.sha256(source).hexdigest()},
        "room": made.room,
        "organization_id": SYNTHETIC_ORGANIZATION_ID,
        "room_id": catalog.room_id,
        "snapshot_id": catalog.snapshot_id,
        "snapshot_basis": SNAPSHOT_BASIS,
        "room_catalog": {
            "name": catalog_path.name,
            "contents_sha256": catalog.sha256,
            "file_sha256": _sha256(texts[catalog_path]),
            "items": len(catalog.items),
            "truncated": catalog.truncated,
        },
        "gate_facts": [
            {
                "name": path.name,
                "profile": profile,
                "meaning": PROFILE_MEANING[profile],
                "file_sha256": _sha256(texts[path]),
            }
            for path, profile in sidecars
        ],
        "cameras_in_room": args.cameras_in_room,
        "warnings": [str(finding) for finding in found],
    }
    texts[provenance_path] = _json(provenance)
    # All four files or none: a failure removes what this call made, so freezing
    # again is not refused as already frozen.
    created: list[Path] = []
    target = catalog_path.parent
    try:
        target.mkdir(parents=True, exist_ok=True)
        for target, text in texts.items():
            _write_read_only(target, text, created)
    except OSError as error:
        stuck = _unwrite(created)
        parser.error(
            f"{target.name} cannot be written ({error}); nothing frozen"
            + (f", but remove {', '.join(stuck)} by hand" if stuck else "")
        )
    print(
        f"Frozen room catalog {catalog_path.name}: contents sha256 {catalog.sha256} (exact "
        f"truth's room_catalog_sha256); {len(catalog.items)} items; snapshot "
        f"{catalog.snapshot_id} (synthetic)"
    )
    for path, profile in sidecars:
        role = "the baseline, for --gate-facts" if profile == "clean" else PROFILE_MEANING[profile]
        print(f"Gate facts {path.name}: profile {profile} ({role}); sha256 {_sha256(texts[path])}")
    print(f"Provenance {provenance_path.name}. All four files are read-only.")
    return 0


def _validate(parser: argparse.ArgumentParser, args: argparse.Namespace) -> int:
    path: Path = args.path
    if path.suffix.lower() == ".csv":
        if args.gate_facts is not None:
            parser.error("--gate-facts goes with a frozen JSON catalog; a CSV makes its own")
        made, _ = _load_draft(parser, path)
        print(
            f"{path.name}: {len(made.rows)} rows; contents sha256 {made.catalog.sha256} if frozen "
            "now. Warnings describe the rows as typed (profile as_typed, a sensitivity "
            "illustration only); the clean profile is clean by construction."
        )
        return 1 if _report(lint_draft(made)) else 0
    try:
        raw = _strict_json(path)
    except (OSError, ValueError) as error:
        _report([Finding("error", "invalid_catalog", path.name, str(error))])
        return 1
    items = raw.get("items") if isinstance(raw, dict) else None
    if isinstance(items, list) and len(items) > CATALOG_ROW_LIMIT:
        _report(_structure(len(items), []))
        return 1
    try:
        catalog = FrozenRoomCatalog.model_validate(raw)
    except ValueError as error:
        _report([Finding("error", "invalid_catalog", path.name, " ".join(str(error).split()))])
        return 1
    facts: GateFacts | None = None
    refused: list[Finding] = []
    if args.gate_facts is not None:
        try:
            facts = load_gate_facts(args.gate_facts, catalog)
        except (OSError, ValueError) as error:
            said = " ".join(str(error).split())
            refused.append(Finding("error", "gate_facts", args.gate_facts.name, said))
    print(
        f"{path.name}: contents sha256 {catalog.sha256}; {len(catalog.items)} items; "
        f"snapshot {catalog.snapshot_id}"
    )
    if facts is not None:
        meaning = PROFILE_MEANING[facts.profile]
        print(f"Gate facts {args.gate_facts.name}: profile {facts.profile}: {meaning}")
    return 1 if _report([*refused, *lint_catalog(catalog, facts)]) else 0


def _arguments() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Draft, validate and freeze a hand-made room-catalog-v1 for the Gemini "
        "evaluation. Reads no database and no production data."
    )
    commands = parser.add_subparsers(dest="command", required=True)
    drafting = commands.add_parser("draft", help="write the room list a CSV makes, to review")
    drafting.add_argument(
        "csv", type=Path, help="one line per active inventory row; its file name is the room key"
    )
    drafting.add_argument("--out", type=Path, help="default: <room>.draft.json beside the CSV")
    checking = commands.add_parser(
        "validate", help="lint a room's CSV, or a frozen catalog and its gate facts"
    )
    checking.add_argument("path", type=Path, help="a room's CSV, or a room-catalog-v1 JSON")
    checking.add_argument(
        "--gate-facts", type=Path, help="with a JSON catalog: its gate-facts sidecar"
    )
    freezing = commands.add_parser(
        "freeze", help="write the read-only catalog, its gate facts for each profile, provenance"
    )
    freezing.add_argument(
        "csv", type=Path, help="one line per active inventory row; its file name is the room key"
    )
    freezing.add_argument(
        "--out", type=Path, help="the catalog to write; default: <room>.json beside the CSV"
    )
    freezing.add_argument(
        "--cameras-in-room",
        type=int,
        default=1,
        help="cameras watching the room (S0); with more than one every card is held",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = _arguments()
    args = parser.parse_args(argv)
    if args.command == "draft":
        return _draft(parser, args)
    if args.command == "freeze":
        return _freeze(parser, args)
    return _validate(parser, args)


if __name__ == "__main__":
    sys.exit(main())

"""Strict text-only product observations and review movement candidates.

Readable descriptors must be supported by the transcribed label. Candidates
remain proposals; the existing review gate decides whether inventory changes.
"""

from __future__ import annotations

import unicodedata
from dataclasses import dataclass
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

# Same UUID forms as the cloud's z.string().uuid(), including nil and max UUIDs.
_UUID = (
    r"^(?:[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[1-8][a-fA-F0-9]{3}-[89abAB][a-fA-F0-9]{3}-"
    r"[a-fA-F0-9]{12}|00000000-0000-0000-0000-000000000000|"
    r"ffffffff-ffff-ffff-ffff-ffffffffffff)$"
)

_PLACEHOLDERS = frozenset(
    {
        "unknown",
        "uncertain",
        "unreadable",
        "illegible",
        "unclear",
        "none",
        "n/a",
        "na",
        "not visible",
        "not readable",
        "not legible",
        "?",
    }
)


def normalize_label(value: str) -> str:
    """Keep size/variant/punctuation while ignoring case and spacing."""
    return " ".join(unicodedata.normalize("NFKC", value).casefold().split())


class ObservedProduct(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True, str_strip_whitespace=True)

    name: str = Field(min_length=1, max_length=120)
    brand: str = Field(max_length=80)
    variant: str = Field(max_length=80)
    size: str = Field(max_length=40)
    package_type: Literal["bag", "bottle", "box", "can", "carton", "jar", "packet", "each"]
    # Bound transcribed label text without losing ordinary ingredient panels.
    visible_text: str = Field(max_length=1200)
    identity_readable: bool
    quantity: int = Field(ge=1, le=10_000)

    @field_validator("brand", "variant", "size", mode="before")
    @classmethod
    def unread_is_empty(cls, value: object) -> object:
        # On the test cabinet footage reads with the right name and variant were
        # rejected whole because brand or size said "unknown", which the grounding
        # rule below cannot find on any label. A placeholder means unread: empty.
        if isinstance(value, str) and normalize_label(value) in _PLACEHOLDERS:
            return ""
        return value

    @model_validator(mode="after")
    def ground_identity(self) -> ObservedProduct:
        if self.identity_readable and normalize_label(self.name) in _PLACEHOLDERS:
            raise ValueError("a placeholder is not a readable product name")
        if self.identity_readable:
            label = normalize_label(self.visible_text)
            if not label or any(
                normalize_label(part) not in label
                for part in (self.name, self.brand, self.variant, self.size)
                if part
            ):
                raise ValueError("readable identity must be supported by the transcribed label")
        return self

    def identity_key(self) -> tuple[str, ...]:
        return tuple(
            normalize_label(part)
            for part in (
                self.name,
                self.brand,
                self.variant,
                self.size,
                self.package_type,
            )
        )


class CatalogSelection(BaseModel):
    """A proposed room-catalog target, kept separate from the observed label."""

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)

    contract: Literal["room-catalog-v1"]
    snapshot_id: str = Field(min_length=71, max_length=71, pattern=r"^sha256:[a-f0-9]{64}$")
    status: Literal["matched", "not_on_list", "uncertain"]
    inventory_item_id: str | None = Field(min_length=36, max_length=36, pattern=_UUID)

    @model_validator(mode="after")
    def consistent_match(self) -> CatalogSelection:
        if (self.status == "matched") != (self.inventory_item_id is not None):
            raise ValueError("only a matched catalog selection carries an inventory item id")
        return self


class QuantityEvidence(BaseModel):
    """Counts read from the clip, not a confidence score or an automatic opt-in."""

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)

    kind: Literal["individual", "beverage_pack"]
    packages_moved: int = Field(ge=1, le=10_000)
    units_per_package: int = Field(ge=1, le=10_000)
    label_text: str = Field(max_length=1200)
    before: int | None = Field(ge=0, le=10_000)
    after: int | None = Field(ge=0, le=10_000)

    def agrees(self, product: ObservedProduct, direction: str) -> bool:
        if direction not in ("removed", "added", "taken"):
            return False
        if product.quantity != self.packages_moved * self.units_per_package:
            return False
        if self.kind == "individual":
            if self.units_per_package != 1 or self.label_text:
                return False
        elif (
            self.units_per_package < 2
            or product.package_type not in ("bottle", "can", "carton")
            or not self.label_text
            or normalize_label(self.label_text) not in normalize_label(product.visible_text)
        ):
            return False
        if self.before is None or self.after is None:
            return self.before is None and self.after is None
        delta = product.quantity if direction == "added" else -product.quantity
        return self.after - self.before == delta


@dataclass(frozen=True)
class MovementCandidate:
    reason: str
    product: ObservedProduct | None = None
    quantity: int | None = None
    direction: Literal["taken", "added"] | None = None
    quantity_basis: Literal["package_count"] = "package_count"
    catalog_selection: CatalogSelection | None = None
    quantity_evidence: QuantityEvidence | None = None

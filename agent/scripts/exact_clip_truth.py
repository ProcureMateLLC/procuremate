"""Adjudicated product/action truth for clip evaluation, never inferred from a label.

The existing event labels locate actions but do not certify SKU, package unit or
quantity. This optional sidecar binds a complete review to those labels and the
original recording. Only explicitly listed full identities may name a SKU.

Two manifest versions load. Version 1 accepts any ``adjudicated_by`` string and
attests nothing. Version 2 (``scripts/dataset_registry.py truth`` writes it)
names an allowlisted adjudicator (``ADJUDICATORS``) and records, as truth-basis
caveats it never refuses on, whether the adjudicator was blind to model outputs,
watched the original video, and whether shelf counts reconcile. A version 2
action may leave its quantity or its identity explicitly ``unresolved``, with a
coded reason: it stays in the manifest and is never scored right, though a field
it does settle can still be scored wrong.
A version 2 manifest also lists the labelled clips it leaves out, and why.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Iterable, Iterator, Mapping
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Annotated, Literal, get_args

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    field_validator,
    model_validator,
)

from procuremate_agent.inference.semantic_observation import normalize_label
from scripts.clip_contract import _UUID, FrozenRoomCatalog, _strict_constant, _unique_keys
from scripts.event_labels import ClipLabels

Unit = Literal["bag", "bottle", "box", "can", "carton", "jar", "packet", "each"]
#: Who may adjudicate truth version 2 (plan M11a).
Adjudicator = Literal["reviewer_a", "reviewer_b", "reviewer_c"]
ADJUDICATORS: tuple[str, ...] = get_args(Adjudicator)
Status = Literal["certain", "unresolved"]
#: Why a version 2 action's quantity or identity is unresolved. A code, never prose.
UnresolvedReason = Literal["physical_count_pending", "not_visible", "disputed", "other"]
#: Why a version 2 manifest leaves a labelled clip out. A code, never prose.
ExclusionReason = Literal["not_adjudicated", "label_disputed", "unlabelled_action", "unclear_event"]
#: Whether the session's shelf counts reconcile with the adjudicated actions.
ShelfCount = Literal["reconciled", "mismatch", "unresolved", "not_recorded"]
#: What only a version 2 clip carries: its truth-basis caveats.
_V2_CLIP_FIELDS = ("blind_to_model_outputs", "watched_original_video", "shelf_count")


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True, str_strip_whitespace=True)


class ExactIdentity(_Strict):
    name: str = Field(min_length=1, max_length=120)
    brand: str = Field(max_length=80)
    variant: str = Field(max_length=80)
    size: str = Field(max_length=40)

    def key(self) -> tuple[str, ...]:
        return tuple(
            normalize_label(value) for value in (self.name, self.brand, self.variant, self.size)
        )


class ExactCatalogTarget(_Strict):
    """A reviewed inventory ID, or explicit null for a product absent from the list."""

    model_config = ConfigDict(str_strip_whitespace=False)

    inventory_item_id: str | None = Field(min_length=36, max_length=36, pattern=_UUID)


class ExactAction(_Strict):
    event_index: int = Field(ge=0)
    #: Null only for an unresolved identity (version 2).
    sku: str | None = Field(min_length=1, max_length=120)
    #: Null only for an unresolved quantity (version 2).
    quantity: int | None = Field(ge=1, le=10_000)
    unit: Unit | None
    identities: list[ExactIdentity]
    pair_id: str | None = Field(default=None, min_length=1, max_length=120)
    # Missing target truth is unverified; it must never be inferred from another action.
    catalog_target: ExactCatalogTarget | None = None
    quantity_status: Status = "certain"
    identity_status: Status = "certain"
    unresolved_reason: UnresolvedReason | None = None

    @model_validator(mode="after")
    def settled_or_explicitly_unresolved(self) -> ExactAction:
        if (self.quantity is None) != (self.quantity_status == "unresolved"):
            raise ValueError("quantity is null exactly when quantity_status is unresolved")
        if self.identity_status == "unresolved":
            if self.sku is not None or self.unit is not None or self.identities:
                raise ValueError("an unresolved identity names no SKU, unit or identity")
            if self.catalog_target is not None or self.pair_id is not None:
                raise ValueError("an unresolved identity has no catalog target or pair")
        elif self.sku is None or self.unit is None or not self.identities:
            raise ValueError("a resolved identity needs its SKU, unit and at least one identity")
        if self.unresolved != (self.unresolved_reason is not None):
            raise ValueError("unresolved_reason is given exactly when a field is unresolved")
        return self

    @property
    def unresolved(self) -> bool:
        """Whether the quantity or the identity is left unresolved: never scored."""
        return "unresolved" in (self.quantity_status, self.identity_status)

    def matches(self, *, name: str, brand: str, variant: str, size: str) -> bool:
        key = tuple(normalize_label(value) for value in (name, brand, variant, size))
        return any(identity.key() == key for identity in self.identities)


class ExactClipTruth(_Strict):
    clip: str = Field(min_length=1)
    source_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    adjudicated_by: str = Field(min_length=1)
    adjudicated_at: str
    complete: Literal[True]
    actions: list[ExactAction]
    room_catalog_sha256: (
        Annotated[
            str,
            StringConstraints(
                min_length=64, max_length=64, pattern=r"^[a-f0-9]{64}$", strip_whitespace=False
            ),
        ]
        | None
    ) = None
    #: Version 2's truth-basis caveats, recorded and never refused on; absent from version 1.
    blind_to_model_outputs: bool | None = None
    watched_original_video: bool | None = None
    shelf_count: ShelfCount | None = None

    @field_validator("complete", mode="before")
    @classmethod
    def explicit_complete(cls, value: object) -> object:
        if value is not True:
            raise ValueError("complete must explicitly be true after full clip adjudication")
        return value

    @field_validator("adjudicated_at")
    @classmethod
    def dated_review(cls, value: str) -> str:
        instant = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if instant.utcoffset() is None:
            raise ValueError("adjudicated_at must be an ISO timestamp with a timezone")
        return value

    @model_validator(mode="after")
    def bind_catalog_targets(self) -> ExactClipTruth:
        if self.room_catalog_sha256 is None and any(
            action.catalog_target is not None for action in self.actions
        ):
            raise ValueError("catalog_target requires the clip's room_catalog_sha256")
        return self

    @model_validator(mode="after")
    def one_version(self) -> ExactClipTruth:
        """A version 2 clip records every caveat and an allowlisted adjudicator; version 1 none."""
        missing = [name for name in _V2_CLIP_FIELDS if getattr(self, name) is None]
        if len(missing) < len(_V2_CLIP_FIELDS):
            if missing:
                raise ValueError(f"truth version 2 records {', '.join(missing)}")
            if self.adjudicated_by not in ADJUDICATORS:
                raise ValueError(
                    "truth version 2 names its adjudicator: one of " + ", ".join(ADJUDICATORS)
                )
        elif any(action.unresolved for action in self.actions):
            raise ValueError(
                "truth version 1 leaves nothing unresolved: an unresolved quantity or identity "
                "is truth version 2"
            )
        return self

    @property
    def version(self) -> int:
        return 2 if self.blind_to_model_outputs is not None else 1

    def for_event(self, index: int) -> ExactAction | None:
        return next((action for action in self.actions if action.event_index == index), None)


class ExcludedClip(_Strict):
    """A labelled clip a version 2 manifest leaves out, and the coded reason."""

    clip: str = Field(min_length=1)
    reason: ExclusionReason


class _Manifest(_Strict):
    version: Literal[1, 2]
    labels_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    clips: list[ExactClipTruth]
    excluded: list[ExcludedClip] = Field(default_factory=list)

    @field_validator("version", mode="before")
    @classmethod
    def integer_version(cls, value: object) -> object:
        if type(value) is not int:
            raise ValueError("version must be the integer 1 or 2")
        return value

    @model_validator(mode="after")
    def one_version(self) -> _Manifest:
        if any(clip.version != self.version for clip in self.clips):
            raise ValueError(
                f"a version {self.version} manifest holds only version {self.version} clips"
            )
        if self.version == 1:
            if "excluded" in self.model_fields_set:
                raise ValueError("truth version 1 lists no exclusions")
            if not self.clips:
                raise ValueError("truth version 1 adjudicates at least one clip")
        elif not self.clips and not self.excluded:
            raise ValueError("truth version 2 adjudicates or excludes at least one clip")
        left_out = [item.clip for item in self.excluded]
        if len(set(left_out)) != len(left_out):
            raise ValueError("a clip is excluded twice")
        if set(left_out) & {clip.clip for clip in self.clips}:
            raise ValueError("a clip is both adjudicated and excluded")
        return self


@dataclass(frozen=True, eq=False)
class ExactTruth(Mapping[str, ExactClipTruth]):
    """A loaded manifest: each adjudicated clip's truth by clip, and the clips it leaves out."""

    clips: Mapping[str, ExactClipTruth]
    excluded: tuple[ExcludedClip, ...] = ()
    version: int = 1

    def __getitem__(self, clip: str) -> ExactClipTruth:
        return self.clips[clip]

    def __iter__(self) -> Iterator[str]:
        return iter(self.clips)

    def __len__(self) -> int:
        return len(self.clips)


def validate_truth(truth: ExactClipTruth, labels: ClipLabels) -> None:
    """Reject partial, ambiguous or contradictory action/pair adjudication."""
    if truth.clip != labels.clip:
        raise ValueError("exact truth belongs to another clip")
    if any(event.kind == "unclear" for event in labels.events):
        raise ValueError(f"{labels.clip}: adjudicate unclear event labels before exact scoring")
    expected = {i for i, event in enumerate(labels.events) if event.kind in ("take", "putback")}
    indices = [action.event_index for action in truth.actions]
    if len(set(indices)) != len(indices) or set(indices) != expected:
        raise ValueError(f"{labels.clip}: exact actions must cover each take/putback exactly once")
    pairs: dict[str, list[ExactAction]] = {}
    for action in truth.actions:
        keys = [identity.key() for identity in action.identities]
        if len(set(keys)) != len(keys):
            raise ValueError(f"{labels.clip}: duplicate accepted identity")
        if action.pair_id is not None:
            pairs.setdefault(action.pair_id, []).append(action)
    for pair_id, actions in pairs.items():
        actions.sort(key=lambda action: labels.events[action.event_index].contact_s)
        if (
            len(actions) != 2
            or [labels.events[action.event_index].kind for action in actions] != ["take", "putback"]
            or len({(action.sku, action.quantity, action.unit) for action in actions}) != 1
            or labels.events[actions[0].event_index].contact_s
            >= labels.events[actions[1].event_index].contact_s
        ):
            raise ValueError(
                f"{labels.clip}: pair {pair_id} must be one equal-SKU/unit/quantity "
                "take followed by its putback"
            )


def _validate_catalog_mappings(truths: Iterable[ExactClipTruth]) -> None:
    """An annotated SKU and nonnull room item must map consistently within a snapshot."""
    sku_targets: dict[tuple[str, str], str | None] = {}
    target_skus: dict[tuple[str, str], str] = {}
    for truth in truths:
        for action in truth.actions:
            if action.catalog_target is None:
                continue
            if truth.room_catalog_sha256 is None:
                raise ValueError(f"{truth.clip}: catalog_target requires room_catalog_sha256")
            # A target needs a resolved identity (ExactAction), so the SKU is named.
            assert action.sku is not None
            target = action.catalog_target.inventory_item_id
            sku_key = (truth.room_catalog_sha256, action.sku)
            if sku_targets.setdefault(sku_key, target) != target:
                raise ValueError(f"{truth.clip}: one SKU names more than one catalog target")
            if target is not None:
                target_key = (truth.room_catalog_sha256, target)
                if target_skus.setdefault(target_key, action.sku) != action.sku:
                    raise ValueError(f"{truth.clip}: one catalog target names more than one SKU")


def validate_catalog_truth(truth: ExactClipTruth, catalog: FrozenRoomCatalog) -> None:
    """Preflight optional annotations without promoting missing targets to adjudicated truth."""
    _validate_catalog_mappings((truth,))
    if truth.room_catalog_sha256 is not None and truth.room_catalog_sha256 != catalog.sha256:
        raise ValueError(
            f"{truth.clip}: room_catalog_sha256 does not match the frozen room catalog"
        )
    ids = {item.inventory_item_id for item in catalog.items}
    for action in truth.actions:
        if action.catalog_target is None:
            continue
        if catalog.truncated:
            raise ValueError(f"{truth.clip}: a truncated catalog cannot have annotated targets")
        target = action.catalog_target.inventory_item_id
        if target is not None and target not in ids:
            raise ValueError(
                f"{truth.clip}: expected catalog target {target} is not in the catalog"
            )


def _manifest(text: str) -> _Manifest:
    return _Manifest.model_validate(
        json.loads(text, parse_constant=_strict_constant, object_pairs_hook=_unique_keys)
    )


def _bind(manifest: _Manifest, labels_sha256: str, labels: list[ClipLabels]) -> ExactTruth:
    if manifest.labels_sha256 != labels_sha256:
        raise ValueError("exact truth labels_sha256 does not match --labels")
    labelled = {clip.clip: clip for clip in labels}
    result: dict[str, ExactClipTruth] = {}
    identities: dict[tuple[str | None, ...], str | None] = {}
    for truth in manifest.clips:
        if truth.clip in result:
            raise ValueError(f"{truth.clip}: exact truth is repeated")
        if truth.clip not in labelled:
            raise ValueError(f"{truth.clip}: exact truth names a clip outside --labels")
        validate_truth(truth, labelled[truth.clip])
        for action in truth.actions:
            for identity in action.identities:
                key = (*identity.key(), action.unit)
                if identities.setdefault(key, action.sku) != action.sku:
                    raise ValueError("an accepted identity/unit names more than one SKU")
        result[truth.clip] = truth
    for item in manifest.excluded:
        if item.clip not in labelled:
            raise ValueError(f"{item.clip}: an excluded clip is outside --labels")
    _validate_catalog_mappings(result.values())
    return ExactTruth(result, tuple(manifest.excluded), manifest.version)


def parse_exact_truth(text: str, labels_sha256: str, labels: list[ClipLabels]) -> ExactTruth:
    """A manifest's text, bound to labels whose sha256 is ``labels_sha256``."""
    return _bind(_manifest(text), labels_sha256, labels)


def load_exact_truth(path: Path, labels_path: Path, labels: list[ClipLabels]) -> ExactTruth:
    """Read a strict, hash-bound manifest, version 1 or 2; missing clips stay insufficient truth."""
    manifest = _manifest(path.read_text(encoding="utf-8"))
    return _bind(manifest, hashlib.sha256(labels_path.read_bytes()).hexdigest(), labels)

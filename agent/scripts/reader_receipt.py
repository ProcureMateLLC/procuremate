"""Public reader evidence: only declared provenance and aggregate scoring fields.

Private clip names, products, replies, identities and paths are never inputs to a
public column. This second allowlist also prevents future private fields on the
shared scoring dictionaries from silently entering a committed receipt.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from scripts.reviewer_scorecard import (
    BAR_QUALIFIERS,
    BEFORE_BUCKETS,
    BUCKETS,
    CATALOG_CODES,
    FALSE_CARD_TYPES,
    QUANTITY_BUCKETS,
    STANDING_CAVEATS,
)
from scripts.trigger_taxonomy import FALSE_ALARM_CATEGORIES

PROVENANCE_KEYS = frozenset(
    {
        "run_id",
        "run_plan_sha256",
        "commit",
        "git_dirty",
        "desktop_version",
        "helper_version",
        "labels_sha256",
        "room_catalog_sha256",
        "gate_facts_profile",
        "unit_rule",
        "clip_contract",
        "contract_variant",
        "model_asked",
        "models_served",
        "policy_ids",
        "reading_tags",
        "trigger_fingerprint",
        "read_fingerprint",
        "cadences",
        "truth_basis",
    }
)
COLUMN_KEYS = frozenset(
    {
        "place",
        "every_s",
        "n_actions",
        "reviewer",
        "one_tap_wrong",
        "quantity",
        "before",
        "quantity_unchecked",
        "count_asked_model_count",
        "false_cards",
        "catalog",
    }
)
PROVIDER_KEYS = frozenset(
    {
        "fresh_reads",
        "replayed_reads",
        "http_attempts",
        "resends_after_502",
        "unusable_422",
        "refused_424",
        "usd_new",
        "usd_replayed_original",
        "unknown_cost_calls",
        "thinking_tokens_observed",
        "calibrated_usd_per_read",
    }
)
PUBLIC_KEYS = PROVENANCE_KEYS | {
    "format",
    "evaluation_only",
    "generation",
    "columns",
    "bars",
    "bar_qualifiers",
    "provider",
    "cost_basis",
    "images_uploaded",
    "inventory_writes",
    "limitations",
}
COST_BASIS = (
    "evaluation estimate: output = max(output, total - input); reasoning_tokens not reported "
    "by the endpoint; not an invoice reconciliation. X-5 is decided: bill evidenced "
    "thinking prospectively, with no rebilling; production meters output the same way for "
    "reads after WS9-T4's deploy, and earlier production reads exclude thinking"
)


def _counts(values: Mapping[str, int], keys: Sequence[str] | frozenset[str]) -> dict[str, int]:
    return {key: values.get(key, 0) for key in keys}


def build_public_receipt(
    *,
    provenance: Mapping[str, Any],
    generation: Mapping[str, Any],
    columns: Sequence[Mapping[str, Any]],
    bars: Sequence[str],
    provider: Mapping[str, Any],
    images_uploaded: int = 0,
) -> dict[str, Any]:
    public_columns = []
    for column in columns:
        rate = column["one_tap_wrong"]
        false = column["false_cards"]
        clean = {
            "place": column["place"],
            "every_s": column["every_s"],
            "n_actions": column["n_actions"],
            "reviewer": _counts(column["reviewer"], BUCKETS),
            "one_tap_wrong": {key: rate[key] for key in ("k", "n", "upper_95")}
            if isinstance(rate, Mapping)
            else rate,
            "quantity": _counts(column["quantity"], QUANTITY_BUCKETS),
            "false_cards": {
                "total": false["total"],
                "labelled_hours": false["labelled_hours"],
                "by_type": _counts(false["by_type"], FALSE_CARD_TYPES),
                "by_category": _counts(
                    false["by_category"],
                    (*FALSE_ALARM_CATEGORIES, "touch_no_change", "rearrange", "unclear"),
                ),
            },
            "catalog": _counts(column["catalog"], tuple(CATALOG_CODES)),
        }
        if "before" in column:
            clean["before"] = _counts(column["before"], BEFORE_BUCKETS)
        if "quantity_unchecked" in column:
            clean["quantity_unchecked"] = _counts(
                column["quantity_unchecked"], ("movements", "of_movements")
            )
        if "count_asked_model_count" in column:
            clean["count_asked_model_count"] = _counts(
                column["count_asked_model_count"], ("matched", "of")
            )
        public_columns.append(clean)
    return {
        "format": "cv-reader-public-receipt-v1",
        "evaluation_only": True,
        **{key: provenance.get(key) for key in PROVENANCE_KEYS},
        "generation": {key: generation.get(key) for key in ("reasoning_effort", "max_tokens")},
        "columns": public_columns,
        "bars": list(bars),
        "bar_qualifiers": list(BAR_QUALIFIERS),
        "provider": {
            **{key: provider.get(key) for key in PROVIDER_KEYS},
            "call_seconds": {
                key: provider["call_seconds"].get(key) for key in ("p50", "p95", "max")
            },
        },
        "cost_basis": COST_BASIS,
        "images_uploaded": images_uploaded,
        "inventory_writes": 0,
        "limitations": list(STANDING_CAVEATS),
    }

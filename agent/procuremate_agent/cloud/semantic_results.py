"""Text transport for measured product candidates; never an acceptance policy.

The server revalidates the target and accepted model/policy inside the inventory
transaction. A candidate carries no confidence flag the server can treat as acceptance.
Catalog selections preserve the bounded observed transcript alongside product
descriptors for review and audit. Pixels never cross this result boundary.
"""

from __future__ import annotations

import re
from typing import Any

from procuremate_agent.inference.semantic_observation import MovementCandidate, normalize_label


def build_semantic_result(
    candidate: MovementCandidate,
    *,
    camera_id: str,
    room_id: str,
    request_id: str,
    captured_at: str,
    config_revision: str,
    model_id: str,
    policy_id: str,
    evidence_pairs: int = 0,
) -> dict[str, Any]:
    """Build semantic-v1 for the durable result journal (enqueue_result + flush).

    Runtime integration must supply identities from verified model/policy
    artifacts. A hash-shaped string here alone grants no inventory authority.
    """
    product = candidate.product
    if (
        candidate.reason != "observed_movement"
        or product is None
        or not product.identity_readable
        or candidate.direction not in ("added", "taken")
        or isinstance(candidate.quantity, bool)
        or not isinstance(candidate.quantity, int)
        or candidate.quantity != product.quantity
        or candidate.quantity_basis != "package_count"
        or normalize_label(product.name) == normalize_label(product.brand)
        or (
            candidate.quantity_evidence is not None
            and (
                candidate.catalog_selection is None
                or not candidate.quantity_evidence.agrees(product, candidate.direction)
            )
        )
    ):
        raise ValueError("only a measured, identified movement can use semantic-v1")
    if not all(re.fullmatch(r"sha256:[a-f0-9]{64}", value) for value in (model_id, policy_id)):
        raise ValueError("semantic model and policy identities must be content-addressed")
    if (
        isinstance(evidence_pairs, bool)
        or not isinstance(evidence_pairs, int)
        or not 0 <= evidence_pairs <= 4
    ):
        raise ValueError("local evidence pair count is out of range")
    payload: dict[str, Any] = {
        "contract": "semantic-v1",
        "camera_id": camera_id,
        "room_id": room_id,
        "agent_request_id": request_id,
        "captured_at": captured_at,
        "config_revision": config_revision,
        "observation": {
            "product": {
                "name": product.name,
                "brand": product.brand,
                "variant": product.variant,
                "size": product.size,
                "package_type": product.package_type,
            },
            "quantity": candidate.quantity,
            "quantity_basis": "package_count",
            "direction": candidate.direction,
            "model_id": model_id,
            "policy_id": policy_id,
        },
    }
    if evidence_pairs:
        payload["evidence"] = {"pairs": evidence_pairs}
    if candidate.quantity_evidence is not None:
        payload["quantity_evidence"] = candidate.quantity_evidence.model_dump(mode="json")
    if candidate.catalog_selection is not None:
        payload["catalog_selection"] = candidate.catalog_selection.model_dump(mode="json")
        payload["observed_label"] = {
            "visible_text": product.visible_text,
            "identity_readable": product.identity_readable,
        }
    return payload

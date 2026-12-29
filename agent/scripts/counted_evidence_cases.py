"""The counted stock evidence case file, answered alike by the Helper, the route and the database.

``fixtures/camera/counted-evidence-cases.json`` holds hand-written semantic-v1 results
that carry ``quantity_evidence``. Each case names three verdicts:

- ``helper``: the Helper's reply path accepts it: the case as the cloud's reply movement,
  read by ``read_movement`` (``ClipMovement``, ``ObservedProduct``), turned into a
  candidate by ``movement_candidate`` and published by ``build_semantic_result``;
- ``http``: the results route's ``semanticResultIngestSchema`` accepts it;
- ``database``: ``camera_attribution.valid_stock_quantity`` returns true on the summary
  ``buildSemanticResult`` stores for it.

``tests/test_counted_evidence_cases.py`` answers the helper column and, through the
replica in ``scripts/reviewer_scorecard.py``, the database column; a web vitest
answers the http column; ``scripts/gate_cases_sql.py`` turns the database column into
pgTAP for CI. A case whose verdicts differ must say why, so a rule that moves one
layer's answer fails that layer's test until someone edits the case on purpose.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, Literal

from pydantic import ConfigDict, Field, model_validator

from scripts.reviewer_scorecard import _Strict, semantic_summary, valid_stock_quantity

COUNTED_CASES = (
    Path(__file__).resolve().parents[2] / "fixtures" / "camera" / "counted-evidence-cases.json"
)

#: The one verdict pattern ``review_only`` explains: the Helper never sends it, the
#: route keeps it, and the database leaves it for a person (WS8-D7 option A).
REVIEW_ONLY_PATTERN = (False, True, False)


class CountedExpect(_Strict):
    helper: bool
    http: bool
    database: bool

    def verdicts(self) -> tuple[bool, bool, bool]:
        return (self.helper, self.http, self.database)


class CountedEvidenceCase(_Strict):
    id: str = Field(min_length=1)
    what: str = Field(min_length=1)
    #: The complete semantic-v1 result the Helper POSTs, in the form the route stores.
    body: dict[str, Any]
    expect: CountedExpect
    #: Why only the route keeps this reading (``REVIEW_ONLY_PATTERN``).
    review_only: str | None = None
    #: Why the layers answer differently, for any other disagreement.
    known_divergence: str | None = None

    @model_validator(mode="after")
    def disagreement_is_explained(self) -> CountedEvidenceCase:
        notes = [note for note in (self.review_only, self.known_divergence) if note is not None]
        if any(not note.strip() for note in notes):
            raise ValueError(f"{self.id}: an explanation must be a sentence, not blank")
        verdicts = self.expect.verdicts()
        if len(set(verdicts)) == 1:
            if notes:
                raise ValueError(
                    f"{self.id}: the three verdicts agree, so it carries no review_only "
                    "or known_divergence"
                )
        elif len(notes) != 1:
            raise ValueError(
                f"{self.id}: the verdicts differ, so it says why in exactly one of "
                "review_only or known_divergence"
            )
        if self.review_only is not None and verdicts != REVIEW_ONLY_PATTERN:
            raise ValueError(
                f"{self.id}: review_only explains only helper false, http true, database false"
            )
        return self

    def database_verdict(self) -> bool:
        """The Python replica's answer for the database column."""
        return valid_stock_quantity(semantic_summary(self.body))


class CountedEvidenceCases(_Strict):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True, populate_by_name=True)

    schema_name: Literal["counted-evidence-cases-v1"] = Field(alias="schema")
    about: list[str]
    authority: dict[str, str]
    cases: tuple[CountedEvidenceCase, ...]

    @model_validator(mode="after")
    def unique_ids(self) -> CountedEvidenceCases:
        ids = [case.id for case in self.cases]
        if len(set(ids)) != len(ids):
            raise ValueError("case ids must not repeat")
        return self


def load_counted_evidence_cases(path: Path = COUNTED_CASES) -> CountedEvidenceCases:
    return CountedEvidenceCases.model_validate_json(path.read_text(encoding="utf-8"))

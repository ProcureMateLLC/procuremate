"""The private dataset registry: recording sessions, consent, splits, adjudication, truth v2.

Every recording an evaluator uploads for pay, or keeps numbers from, belongs to a
registered session. A session is registered before anyone views it, so its split
is fixed first, and its consent block says what its recordings may be used for
(plan M11a, decision D12). Everything here is private: it lives in the data root,
the folder holding ``--registry`` (plan D20), outside every git checkout, and every
writer refuses a path inside one (``scripts/private_paths.py``)::

    registry.jsonl                    one line per event: a session registered, its
                                      consent recorded, its labels bound, its seal,
                                      its ledger entry's steps, a session forgotten
    protocols/<session>/              a scripted session's trial_plan.json and the
                                      checklist.csv its operator logs (read-only)
    sessions/<session>/session.json   the session as registered: immutable, read-only
    sources/<session>/<name>          hardlinks to its recordings, under their own names
    truth/<name>/                     an adjudication: sheet.csv, then truth.json,
                                      disputes.jsonl and labels.v2.jsonl
    tombstones/<session>.json         what forgetting a session deleted: hashes only
                                      (``.partial.json`` while a file would not delete)

From ``agent/``, ``python -B -m scripts.dataset_registry <command> --registry R``:

- ``register --spec S --footage F [--labels L]`` hashes and links one recording per
  labelled clip (every ``.mp4`` without labels; never a ``(1)`` copy) and writes the
  session. The spec names people, the site, the camera and (optionally) the
  installation, the camera's mount, by pseudonym only; an installation is an
  internal mount, attested by an adjudicator with the first day it was recorded.
- ``consent --session S --consent C`` appends consent recorded later.
- ``verify`` re-hashes everything and flags a lapsed ``retention_until``.
- ``forget S [--yes]`` deletes every copy in the data root, found by whole clip and
  recording names and hashes in any file's name or (media aside) its contents,
  never in another session's folders (a dry run
  without ``--yes``), and leaves a hashes-only tombstone. ``register`` refuses any
  recording a tombstone lists, under any session name.
- ``sheet --labels L --out <data root>/truth/<name>/sheet.csv`` writes the
  adjudication sheet from the labels alone, for registered clips only: a row per
  labelled event, and one per clip with no labelled events.
- ``truth --labels L --sheet <filled sheet> --adjudicator reviewer_a ...`` writes truth v2
  (``scripts/exact_clip_truth.py``) beside the sheet.

A new session follows a timed script (plan M11b, section 5.3), and a holdout session
a sealed lifecycle (section 2.6):

- ``script --session S --protocol controls-p3|holdout-p4|multi-p3 --seed N`` writes the
  seeded, timed trial plan and its printable checklist, before anyone records; the
  session spec names the plan's sha256 (``protocol.script_sha256``). A plan with
  two-person blocks is registered only under a spec naming two actors.
- ``labels-template --session S --operator-log <filled checklist> ...`` pre-fills each
  scripted event's kind, a window around its time after the block's clap, the zone
  and the decoded duration; hand boxes stay ``null`` for the labeller.
- ``labels-idle-template --session S --notes N ...`` does the same for an unscripted
  overnight session (P5, PM-488): one line per recording, named by its start time,
  with each noted positive control an event to box, each person noted (the operator
  at each positive control included) a distractor in every recording it reaches, and
  each light change or infrared switch an ``environment`` entry, never a distractor,
  so it stays in idle time. A session across a US daylight-saving change is refused.
- ``labels-validate --session S --labels L`` checks the labelled file against the
  recordings and binds it to the session, so it can be adjudicated and sealed. A
  holdout nobody has viewed is registered without ``--labels``: it is sealed only
  on labels this check bound.
- ``seal --session S --labels L --truth T --room-catalog C`` records the hashes a
  holdout is judged against: labels naming the session on every line, and truth
  bound to the catalog that decides every recording (none left not adjudicated);
  then labels and truth for it are frozen.
- ``ledger open|close|status``: the one entry a sealed session gets. Preflights and
  the trigger layer read under the open entry; the reader run records where it
  began (commit, fingerprint, replies folder, cadences, run plan), is
  ``interrupted`` by a guard stop and resumes only there, and its receipt closes
  the entry: the session is exposed. The evaluators refuse a sealed session's clips
  without ``--sealed-run`` naming that open entry, and read an exposed one only with
  ``--registry`` and ``--allow-exposed-holdout`` (``holdout_check``). Every write
  re-reads the registry under its lock (``registry.jsonl.lock``) and appends nothing
  that would stop it loading.

Uses: ``local_eval``; ``numeric_features`` (palm records and candidate features,
kept on this machine); ``gemini_paid_upload``; ``training``. The last two leave
the machine or outlive the run, so they also need a ``consent_ref`` (the owner of
the recordings confirming that everyone in frame agreed) and
``people_in_frame_confirmed``, and skip the recordings the consent leaves out.
A clip whose labels mention a face is never uploaded for pay (D12). The
evaluators enforce all of it with ``consent_refusals`` and print
``consent_basis``. A paid footage run also needs its ``runs/<id>/plan.json``
(``RunPlan``), which must match the run exactly, its model and token rates included.
"""

from __future__ import annotations

import argparse
import codecs
import csv
import hashlib
import io
import json
import math
import os
import random
import re
import sys
import time
from collections import Counter
from collections.abc import Collection, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Annotated, Any, Literal, get_args

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, field_validator, model_validator

from scripts.clip_contract import (
    ROOM_CATALOG_V1,
    FrozenRoomCatalog,
    _strict_constant,
    _unique_keys,
    load_room_catalog,
)
from scripts.event_labels import (
    EVENT_KINDS,
    SESSION_NAME,
    Box,
    ClipLabels,
    _box,
    parse_labels,
    select_clips,
)
from scripts.exact_clip_truth import (
    ADJUDICATORS,
    Adjudicator,
    ExactTruth,
    ShelfCount,
    Unit,
    UnresolvedReason,
    parse_exact_truth,
    validate_catalog_truth,
)
from scripts.private_paths import refuse_inside_git
from scripts.room_catalog import _unwrite, _write_read_only

Use = Literal["local_eval", "numeric_features", "gemini_paid_upload", "training"]
USES: tuple[str, ...] = get_args(Use)
#: Uses that leave this machine or outlive the run: they need a consent reference too.
CONSENTED_USES = frozenset({"gemini_paid_upload", "training"})
Split = Literal["dev", "holdout"]
#: A recording's split: the session's, or regression-exposed when it was already viewed.
SourceSplit = Literal["dev", "holdout", "regression-exposed"]
SESSION_FORMAT: Literal["cv-session-v1"] = "cv-session-v1"
TOMBSTONE_FORMAT = "cv-tombstone-v1"
#: What an interrupted forget deleted so far; the next forget folds it into the tombstone.
TOMBSTONE_PARTIAL_FORMAT = "cv-tombstone-partial-v1"
#: A time correction within the scoring's label slack (``evaluate_event_detection``'s
#: ``LABEL_SLACK_S``) never moves an attribution, so it excludes no clip.
TIME_TOLERANCE_S = 0.5
_SHA = r"^[0-9a-f]{64}$"
#: A USD rate per million tokens, written as the evaluator's price flags take it.
_RATE = r"^\d+(\.\d+)?$"
#: A session's (and a group's or protocol's) name: the labels name a session so too.
_ID = SESSION_NAME
_UNITS: tuple[str, ...] = get_args(Unit)
_REASONS: tuple[str, ...] = get_args(UnresolvedReason)


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)


def _now() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def _strict_json(text: str) -> Any:
    return json.loads(text, parse_constant=_strict_constant, object_pairs_hook=_unique_keys)


def _json_text(value: object) -> str:
    return json.dumps(value, indent=1, ensure_ascii=False) + "\n"


def _said(error: Exception) -> str:
    return " ".join(str(error).split())


# --- What a session is ------------------------------------------------------------


class Consent(_Strict):
    """What a session's recordings may be used for, on whose word, and until when."""

    #: Where the owner's confirmation that everyone in frame agreed is kept.
    consent_ref: str | None = Field(min_length=1, max_length=200)
    allowed_uses: list[Use] = Field(min_length=1)
    people_in_frame_confirmed: bool
    retention_until: str
    #: Recordings (by name) the consent leaves out of every consented use.
    excluded_sources: list[str] = Field(default_factory=list)

    @field_validator("allowed_uses", "excluded_sources")
    @classmethod
    def no_repeats(cls, value: list[str]) -> list[str]:
        if len(set(value)) != len(value):
            raise ValueError("lists something twice")
        return value

    @field_validator("retention_until")
    @classmethod
    def a_date(cls, value: str) -> str:
        if len(value) != 10:
            raise ValueError("is a date, YYYY-MM-DD")
        date.fromisoformat(value)
        return value

    @property
    def retention(self) -> date:
        return date.fromisoformat(self.retention_until)


class Capture(_Strict):
    path: Literal["native_export", "screen_recording", "helper_capture", "unknown"]
    timing_source: Literal["native_timestamps", "decoded_pts", "unknown"]


class Placement(_Strict):
    setup: Literal["close_shelf", "far", "mixed"]
    attested_by: Adjudicator | None


class Protocol(_Strict):
    name: str = Field(pattern=_ID)
    script_sha256: str | None = Field(pattern=_SHA)


Actor = Annotated[str, Field(pattern=r"^actor-[a-z0-9]{1,16}$")]


class Installation(_Strict):
    """A recorded camera mount: one mount at one position (plan section 3.5, G1). The
    reach judge holds data out by installation."""

    name: str = Field(pattern=r"^install-[a-z0-9]{1,16}$")
    #: Always a mount recorded internally: a customer site is never an installation, and
    #: facility footage never trains anything (plan sections 3.2 and 3.5).
    kind: Literal["internal_mount"]
    #: The first day any of the session's recordings was made (YYYY-MM-DD): features are
    #: valid only on footage recorded after their registration.
    recorded_from: str
    #: The allowlisted adjudicator who attests both.
    attested_by: Adjudicator

    @field_validator("recorded_from")
    @classmethod
    def a_date(cls, value: str) -> str:
        if len(value) != 10:
            raise ValueError("is a date, YYYY-MM-DD")
        date.fromisoformat(value)
        return value

    @property
    def first_day(self) -> date:
        return date.fromisoformat(self.recorded_from)


class SessionSpec(_Strict):
    """What a person writes before anyone views the recordings. People, the site and
    the camera are pseudonyms, never names."""

    session: str = Field(pattern=_ID)
    group: str = Field(pattern=_ID)
    split: Split
    #: Name prefixes of recordings someone already viewed: regression-exposed.
    exposed: list[str] = Field(default_factory=list)
    site: str = Field(pattern=r"^site-[a-z0-9]{1,16}$")
    camera: str = Field(pattern=r"^camera-[a-z0-9]{1,16}$")
    #: The recorded camera mount. A session that names none is never trained on and
    #: never counts toward G1.
    installation: Installation | None = None
    actors: list[Actor] = Field(min_length=1)
    capture: Capture
    placement: Placement
    zone_source: Literal["helper_saved_box", "drawn_by_person", "labels"]
    protocol: Protocol
    consent: Consent

    @model_validator(mode="after")
    def one_mount(self) -> SessionSpec:
        if self.installation is not None and self.placement.setup == "mixed":
            raise ValueError(
                "an installation is one mount at one position: its placement is close_shelf "
                "or far, never mixed"
            )
        return self


class Source(_Strict):
    """One registered recording: its file name, the clip it is, its hash and split."""

    name: str = Field(min_length=1, max_length=255)
    clip: str = Field(min_length=1, max_length=255)
    sha256: str = Field(pattern=_SHA)
    bytes: int = Field(ge=0)
    split: SourceSplit


class LabelsRef(_Strict):
    name: str = Field(min_length=1)
    sha256: str = Field(pattern=_SHA)


class Session(_Strict):
    """``sessions/<session>/session.json``: written once, read-only."""

    format: Literal["cv-session-v1"]
    registered_at: str
    spec: SessionSpec
    labels: LabelsRef | None
    sources: list[Source] = Field(min_length=1)


class SessionEntry(_Strict):
    record: Literal["session"]
    session: str = Field(pattern=_ID)
    session_sha256: str = Field(pattern=_SHA)
    registered_at: str
    group: str = Field(pattern=_ID)
    split: Split
    labels_sha256: str | None = Field(pattern=_SHA)
    sources: list[Source] = Field(min_length=1)
    consent: Consent
    #: The folder the recordings were linked from: where their other names are.
    origin: str


class ConsentEntry(_Strict):
    record: Literal["consent"]
    session: str = Field(pattern=_ID)
    recorded_at: str
    consent: Consent


class ForgottenEntry(_Strict):
    record: Literal["forgotten"]
    session: str = Field(pattern=_ID)
    forgotten_at: str
    tombstone_sha256: str = Field(pattern=_SHA)


class LabelsEntry(_Strict):
    """The labels a session is adjudicated and sealed against, bound once they pass
    ``labels-validate``. A later binding replaces it until the session is sealed."""

    record: Literal["labels"]
    session: str = Field(pattern=_ID)
    bound_at: str
    labels_sha256: str = Field(pattern=_SHA)


class FileRef(_Strict):
    """A file in the data root: its path there (POSIX, relative) and its sha256."""

    path: str = Field(min_length=1)
    sha256: str = Field(pattern=_SHA)


class SealedEntry(_Strict):
    """A holdout session sealed: the files it is judged against, by hash."""

    record: Literal["sealed"]
    session: str = Field(pattern=_ID)
    sealed_at: str
    labels: FileRef
    truth: FileRef
    room_catalog: FileRef
    #: The frozen catalog's contents hash, the one its truth and the evaluators name.
    room_catalog_contents_sha256: str = Field(pattern=_SHA)


LedgerEvent = Literal["open", "started", "interrupted", "closed"]
#: Why a sealed run stopped before its receipt: it resumes as it began.
InterruptReason = Literal["spend_cap", "missing_replies", "error"]
#: Why a sealed session's entry closed, so the session is exposed.
CloseReason = Literal["receipt_written", "viewed_outputs", "tuned_on_outputs", "other"]
INTERRUPT_REASONS: tuple[str, ...] = get_args(InterruptReason)
CLOSE_REASONS: tuple[str, ...] = get_args(CloseReason)
#: What a person records when closing an entry by hand: never a receipt.
MANUAL_CLOSE_REASONS = tuple(reason for reason in CLOSE_REASONS if reason != "receipt_written")
_RUN = r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$"


class LedgerEntry(_Strict):
    """One step of a sealed session's one ledger entry."""

    record: Literal["ledger"]
    session: str = Field(pattern=_ID)
    run: str = Field(pattern=_RUN)
    event: LedgerEvent
    at: str
    #: Where a reader run starts; it resumes only at the same five.
    commit: str | None = Field(default=None, pattern=r"^[0-9a-f]{40}$")
    fingerprint: str | None = Field(default=None, pattern=_SHA)
    replies: str | None = Field(default=None, min_length=1)
    cadences: list[float] | None = Field(default=None, min_length=1)
    run_plan_sha256: str | None = Field(default=None, pattern=_SHA)
    reason: InterruptReason | CloseReason | None = None
    receipt_sha256: str | None = Field(default=None, pattern=_SHA)

    @model_validator(mode="after")
    def fields_for_its_event(self) -> LedgerEntry:
        bound = (self.commit, self.fingerprint, self.replies, self.cadences, self.run_plan_sha256)
        if self.event == "started":
            if any(value is None for value in bound):
                raise ValueError(
                    "a started run records its commit, fingerprint, replies folder, cadences "
                    "and run plan"
                )
        elif any(value is not None for value in bound):
            raise ValueError(
                "only a started run records where it began (commit, fingerprint, replies "
                "folder, cadences, run plan)"
            )
        if self.event == "interrupted" and self.reason not in INTERRUPT_REASONS:
            raise ValueError("an interrupted run records why: " + ", ".join(INTERRUPT_REASONS))
        if self.event == "closed" and self.reason not in CLOSE_REASONS:
            raise ValueError("a closed entry records why: " + ", ".join(CLOSE_REASONS))
        if self.event in ("open", "started") and self.reason is not None:
            raise ValueError("only an interrupted run or a closed entry records a reason")
        if (self.receipt_sha256 is not None) != (self.reason == "receipt_written"):
            raise ValueError("an entry closed by its run's receipt records the receipt's sha256")
        return self


_Entry = SessionEntry | ConsentEntry | ForgottenEntry | LabelsEntry | SealedEntry | LedgerEntry
_ENTRY: TypeAdapter[_Entry] = TypeAdapter(Annotated[_Entry, Field(discriminator="record")])

LedgerState = Literal["open", "running", "interrupted", "closed"]


@dataclass(frozen=True)
class LedgerBinding:
    """Where a sealed reader run began: it resumes only there, every reading invocation
    under the same run plan (by sha256) and at the same cadences."""

    commit: str
    fingerprint: str
    replies: str
    cadences: tuple[float, ...]
    run_plan_sha256: str


@dataclass(frozen=True)
class LedgerRun:
    """A sealed session's one entry, as its steps leave it.

    ``open``: nothing has read it; ``running``: a reader run began and has not said
    how it ended (still running, or killed: it resumes as an interrupted one does);
    ``interrupted``: a guard stopped the run before its receipt; ``closed``: its
    receipt was written, or a person closed it: the session is exposed.
    """

    session: str
    run: str
    opened_at: str
    state: LedgerState
    binding: LedgerBinding | None = None
    reason: str | None = None
    receipt_sha256: str | None = None


def _ledger_step(run: LedgerRun | None, entry: LedgerEntry, *, sealed: bool) -> LedgerRun:
    """The entry after one more step, or ``ValueError`` when the step breaks the lifecycle."""
    name = entry.session
    if entry.event == "open":
        if not sealed:
            raise ValueError(f"a ledger entry for {name}, which is not sealed")
        if run is not None:
            raise ValueError(f"{name} already has its one entry ({run.run})")
        return LedgerRun(name, entry.run, entry.at, "open")
    if run is None:
        raise ValueError(f"{name}: a run starts, stops or closes only under an open entry")
    if entry.run != run.run:
        raise ValueError(f"{name}: run {entry.run} is not its entry's run {run.run}")
    if run.state == "closed":
        raise ValueError(f"{name}: its entry is closed, and nothing follows a closed entry")
    if entry.event == "started":
        assert entry.commit and entry.fingerprint and entry.replies
        assert entry.cadences and entry.run_plan_sha256
        binding = LedgerBinding(
            entry.commit,
            entry.fingerprint,
            entry.replies,
            tuple(entry.cadences),
            entry.run_plan_sha256,
        )
        if run.binding is not None and binding != run.binding:
            raise ValueError(
                f"{name}: a run may only resume at the commit, fingerprint, replies folder, "
                "cadences and run plan it began with"
            )
        return replace(run, state="running", binding=binding, reason=None)
    if entry.event == "interrupted":
        if run.state != "running":
            raise ValueError(f"{name}: only a running run is interrupted")
        return replace(run, state="interrupted", reason=entry.reason)
    if entry.reason == "receipt_written" and run.state != "running":
        raise ValueError(f"{name}: only a running run writes the receipt that closes its entry")
    return replace(run, state="closed", reason=entry.reason, receipt_sha256=entry.receipt_sha256)


@dataclass(frozen=True)
class RegisteredSession:
    """A session as registered, with the consent most recently recorded for it."""

    entry: SessionEntry
    consent: Consent
    consent_recorded_at: str

    @property
    def name(self) -> str:
        return self.entry.session


@dataclass(frozen=True)
class Registry:
    path: Path
    sha256: str
    sessions: Mapping[str, RegisteredSession]
    forgotten: Mapping[str, ForgottenEntry]
    #: Each session's labels: as registered, or as ``labels-validate`` last bound them.
    bound_labels: Mapping[str, str | None] = field(default_factory=dict)
    #: The labels ``labels-validate`` last checked and bound: the only ones a seal takes.
    validated_labels: Mapping[str, str] = field(default_factory=dict)
    seals: Mapping[str, SealedEntry] = field(default_factory=dict)
    #: Each sealed session's one ledger entry, once opened.
    ledger: Mapping[str, LedgerRun] = field(default_factory=dict)

    def source(self, sha256: str) -> tuple[RegisteredSession, Source] | None:
        """The session and recording with this hash."""
        for session in self.sessions.values():
            for source in session.entry.sources:
                if source.sha256 == sha256:
                    return session, source
        return None

    def source_for_clip(self, clip: str) -> tuple[RegisteredSession, Source] | None:
        """The session and recording registered as this clip."""
        for session in self.sessions.values():
            for source in session.entry.sources:
                if source.clip == clip:
                    return session, source
        return None


def parse_registry(data: bytes, path: Path) -> Registry:
    """A registry's lines, in order: each session once, consent and labels only for a
    listed one, a seal once and only on the labels ``labels-validate`` last bound, then
    the one ledger entry's steps in their lifecycle's order."""
    sessions: dict[str, RegisteredSession] = {}
    forgotten: dict[str, ForgottenEntry] = {}
    bound: dict[str, str | None] = {}
    validated: dict[str, str] = {}
    seals: dict[str, SealedEntry] = {}
    ledger: dict[str, LedgerRun] = {}
    owners: dict[str, str] = {}
    clips: set[str] = set()
    for number, line in enumerate(data.decode("utf-8").splitlines(), 1):
        if not line.strip():
            continue
        try:
            entry = _ENTRY.validate_python(_strict_json(line))
        except ValueError as error:
            raise ValueError(f"{path.name} line {number}: {_said(error)}") from None
        name = entry.session
        if isinstance(entry, SessionEntry):
            if name in sessions or name in forgotten:
                raise ValueError(f"{path.name} line {number}: session {name} is listed twice")
            hashes = [source.sha256 for source in entry.sources]
            if len(set(hashes)) != len(hashes) or any(sha in owners for sha in hashes):
                raise ValueError(f"{path.name} line {number}: a recording is registered twice")
            # Consent and truth find a recording by its clip name when they have no hash.
            names = [source.clip for source in entry.sources]
            if len(set(names)) != len(names) or any(clip in clips for clip in names):
                raise ValueError(f"{path.name} line {number}: a clip is registered twice")
            owners.update(dict.fromkeys(hashes, name))
            clips.update(names)
            sessions[name] = RegisteredSession(entry, entry.consent, entry.registered_at)
            bound[name] = entry.labels_sha256
        elif isinstance(entry, ConsentEntry):
            if name not in sessions:
                raise ValueError(
                    f"{path.name} line {number}: consent for {name}, which is not registered"
                )
            sessions[name] = replace(
                sessions[name], consent=entry.consent, consent_recorded_at=entry.recorded_at
            )
        elif isinstance(entry, LabelsEntry):
            if name not in sessions:
                raise ValueError(f"{path.name} line {number}: labels for {name}, not registered")
            if name in seals:
                raise ValueError(
                    f"{path.name} line {number}: {name} is sealed: its labels are fixed"
                )
            bound[name] = validated[name] = entry.labels_sha256
        elif isinstance(entry, SealedEntry):
            if name not in sessions or name in seals:
                raise ValueError(
                    f"{path.name} line {number}: {name} is not registered, or sealed twice"
                )
            if entry.labels.sha256 != validated.get(name):
                raise ValueError(
                    f"{path.name} line {number}: {name} is sealed on labels other than the ones "
                    "labels-validate last bound"
                )
            seals[name] = entry
        elif isinstance(entry, LedgerEntry):
            try:
                ledger[name] = _ledger_step(ledger.get(name), entry, sealed=name in seals)
            except ValueError as error:
                raise ValueError(f"{path.name} line {number}: {error}") from None
        else:
            if name in sessions or name in forgotten:
                raise ValueError(f"{path.name} line {number}: {name} is forgotten but still listed")
            forgotten[name] = entry
    return Registry(
        path,
        hashlib.sha256(data).hexdigest(),
        sessions,
        forgotten,
        bound_labels=bound,
        validated_labels=validated,
        seals=seals,
        ledger=ledger,
    )


def load_registry(path: Path, *, missing_ok: bool = False) -> Registry:
    """The registry at ``path``; one not written yet is empty only when ``missing_ok``."""
    if missing_ok and not path.exists():
        return parse_registry(b"", path)
    return parse_registry(path.read_bytes(), path)


def recording_for(footage: Path, clip: str) -> Path | None:
    """``clip``'s recording in ``footage``: the first ``.mp4`` named after it, never a
    browser's second download (a name with ``(``)."""
    matches = sorted(
        path
        for path in footage.glob(f"{clip}*")
        if path.suffix.lower() == ".mp4" and "(" not in path.name
    )
    return matches[0] if matches else None


# --- Consent, as the evaluators check it ---------------------------------------------


def _found(
    registry: Registry, clip: str, sha256: str | None
) -> tuple[RegisteredSession, Source] | None:
    return registry.source(sha256) if sha256 is not None else registry.source_for_clip(clip)


def consent_refusals(
    registry: Registry,
    use: Use,
    recordings: Mapping[str, str | None],
    *,
    faces: frozenset[str] = frozenset(),
    today: date,
) -> list[str]:
    """Why each clip may not be put to ``use``; empty when every one may.

    ``recordings`` maps each clip to its recording's sha256, or to ``None`` to find
    it by its registered clip name (a palm record kept before hashes were). ``faces``
    are the clips whose labels mention a face: never uploaded for pay (D12).
    """
    refusals: list[str] = []
    for clip, sha256 in recordings.items():
        found = _found(registry, clip, sha256)
        if found is None:
            refusals.append(
                f"{clip}: its recording is in no registered session (dataset_registry register)"
            )
            continue
        session, source = found
        consent = session.consent
        said = f"{clip}: session {session.name}"
        consented = use in CONSENTED_USES
        if consent.retention < today:
            refusals.append(
                f"{said} is past its retention date ({consent.retention_until}): forget it, "
                "or record consent that extends it"
            )
        elif use not in consent.allowed_uses:
            refusals.append(f"{said}'s consent does not allow {use}")
        elif consented and consent.consent_ref is None:
            refusals.append(
                f"{said} has no consent_ref: {use} waits for the confirmation that everyone "
                "in frame agreed (D12)"
            )
        elif consented and not consent.people_in_frame_confirmed:
            refusals.append(f"{said}'s consent does not confirm the people in frame (D12)")
        elif consented and source.name in consent.excluded_sources:
            refusals.append(f"{said}'s consent leaves it out ({source.name})")
        if use == "gemini_paid_upload" and clip in faces:
            refusals.append(
                f"{clip}: its labels mention a face, and a clip showing a face is never "
                "uploaded for pay (D12)"
            )
    return refusals


def consent_record(
    registry: Registry, use: Use, recordings: Mapping[str, str | None]
) -> dict[str, Any]:
    """The consent a run rests on, for a receipt: each session once, no recording names."""
    clips: Counter[str] = Counter()
    for clip, sha256 in recordings.items():
        found = _found(registry, clip, sha256)
        if found is not None:
            clips[found[0].name] += 1
    sessions = []
    for name in sorted(clips):
        session = registry.sessions[name]
        consent = session.consent
        sessions.append(
            {
                "session": name,
                "clips": clips[name],
                "consent_ref": consent.consent_ref,
                "allowed_uses": list(consent.allowed_uses),
                "people_in_frame_confirmed": consent.people_in_frame_confirmed,
                "retention_until": consent.retention_until,
                "consent_recorded_at": session.consent_recorded_at,
            }
        )
    return {"use": use, "registry_sha256": registry.sha256, "sessions": sessions}


def consent_basis(registry: Registry, use: Use, recordings: Mapping[str, str | None]) -> list[str]:
    """``consent_record`` as receipt lines."""
    record = consent_record(registry, use, recordings)
    lines = [f"Consent basis ({use}): registry sha256 {record['registry_sha256']}"]
    for session in record["sessions"]:
        count = session["clips"]
        lines.append(
            f"  {session['session']}: {count} clip{'' if count == 1 else 's'}; "
            f"consent_ref {session['consent_ref'] or 'none'}; allowed uses "
            f"{', '.join(session['allowed_uses'])}; people in frame confirmed: "
            f"{'yes' if session['people_in_frame_confirmed'] else 'no'}; retention until "
            f"{session['retention_until']}; consent recorded {session['consent_recorded_at']}"
        )
    return lines


def _exposed_refusal(count: int) -> str:
    return (
        f"{count} selected clip{'s are' if count != 1 else ' is'} the labels' former "
        "holdout (split holdout), already inspected and so regression-exposed: pass "
        "--allow-exposed-holdout to include them"
    )


def exposed_holdout_refusal(clips: Sequence[ClipLabels]) -> str | None:
    """Why the selection may not include the labels' former holdout without saying so.

    The former holdout is the committed labels' ``split: holdout``, with no session
    named. A line naming its session belongs to a registered holdout session, which
    is read only under its sealed lifecycle (``holdout_check``).
    """
    held = [labels.clip for labels in clips if labels.split == "holdout" and not labels.session]
    return _exposed_refusal(len(held)) if held else None


def _first(clips: Sequence[str]) -> str:
    """The first of ``clips``, and how many more there are."""
    return clips[0] + (f" and {len(clips) - 1} more" if len(clips) > 1 else "")


# --- The sealed holdout, as the evaluators check it -------------------------------------


@dataclass(frozen=True)
class SealedSelection:
    """The sealed session a run reads, under its open ledger entry."""

    session: str
    run: LedgerRun
    seal: SealedEntry


def holdout_check(
    clips: Sequence[ClipLabels],
    registry: Registry | None,
    *,
    sealed_run: str | None,
    allow_exposed: bool,
) -> tuple[list[str], SealedSelection | None]:
    """Why the selection may not be read, and the sealed session it reads, if any.

    With a registry, a registered clip is what its recording is registered as, never
    what its labels line says: a line giving another split or session than its
    recording is refused, so a copy that drops ``session`` or relabels a holdout
    ``dev`` is never read past its session's lifecycle. Then:

    - A regression-exposed recording, or the labels' former holdout, needs
      ``allow_exposed``.
    - A holdout session's clips are read only once it is sealed.
    - A sealed session's clips are read only with ``sealed_run`` naming its open,
      running or interrupted entry, and then all of them and nothing else: a sealed
      run is never shrunk or split. Preflights and the trigger layer read under that
      entry too; only the reader run's receipt closes it.
    - Once its entry is closed the session is exposed: it is never the holdout
      again, and is read only as regression-exposed (``allow_exposed``).

    Without a registry only the labels can say: a line naming its holdout session is
    refused, since only the registry tells whether that session is sealed, exposed
    or not sealed yet (a copy stripped of its session names is past what the labels
    alone can show).
    """
    refusals: list[str] = []
    sealed: dict[str, list[str]] = {}
    unsealed: dict[str, list[str]] = {}
    #: Holdout sessions only the labels name: no registry, or none holding the clip.
    named: dict[str, list[str]] = {}
    exposed: list[str] = []
    disagree: list[str] = []
    for labels in clips:
        found = registry.source_for_clip(labels.clip) if registry is not None else None
        if registry is not None and found is not None:
            session, source = found
            split = "dev" if source.split == "dev" else "holdout"
            elsewhere = labels.session is not None and labels.session != session.name
            unnamed = source.split == "holdout" and labels.session is None
            if labels.split != split or elsewhere or unnamed:
                disagree.append(labels.clip)
            elif source.split == "regression-exposed":
                exposed.append(labels.clip)
            elif source.split == "holdout":
                group = sealed if session.name in registry.seals else unsealed
                group.setdefault(session.name, []).append(labels.clip)
        elif labels.split == "holdout" and labels.session:
            named.setdefault(labels.session, []).append(labels.clip)
        elif labels.split == "holdout":
            exposed.append(labels.clip)
    if disagree:
        refusals.append(
            f"{_first(disagree)} disagree with the registry: their labels give another split "
            "or session than their registered recordings. Read the session's own labels "
            "(labels-validate binds them), never a copy that changes either"
        )
    if exposed and not allow_exposed:
        refusals.append(_exposed_refusal(len(exposed)))
    for name, held in named.items():
        if registry is None:
            refusals.append(
                f"{len(held)} selected clips belong to holdout session {name}, and only a "
                "registry tells whether it is sealed, exposed or not sealed yet: pass "
                "--registry, with --sealed-run <run> to read it under its open ledger entry, "
                "or --allow-exposed-holdout once that entry is closed"
            )
        else:
            refusals.append(
                f"{len(held)} selected clips name holdout session {name}, but no registered "
                "session holds them: register its recordings before anyone views them"
            )
    for name in unsealed:
        refusals.append(
            f"holdout session {name} is not sealed: adjudicate it, freeze its catalog, "
            "seal it (dataset_registry seal) and open its ledger entry before anything "
            "reads it"
        )
    selection: SealedSelection | None = None
    for name in sealed:
        assert registry is not None
        run = registry.ledger.get(name)
        if run is not None and run.state == "closed":
            if sealed_run is not None:
                refusals.append(
                    f"sealed session {name}'s ledger entry ({run.run}) is closed: the session "
                    "is exposed, and its one run is done"
                )
            elif not allow_exposed:
                refusals.append(
                    f"sealed session {name} is exposed (its ledger entry is closed): pass "
                    "--allow-exposed-holdout to read it as regression-exposed, never as a holdout"
                )
        elif sealed_run is None:
            refusals.append(
                f"clips of sealed session {name} are read only under its ledger entry: open "
                "it (dataset_registry ledger open), then pass --sealed-run <run>"
            )
        elif run is None or run.run != sealed_run:
            refusals.append(
                f"sealed session {name} has no open ledger entry {sealed_run}"
                + (f": its entry is {run.run}" if run else ": open it with dataset_registry ledger")
            )
        else:
            selection = SealedSelection(name, run, registry.seals[name])
    if sealed_run is not None:
        if registry is None:
            refusals.append("--sealed-run needs --registry, which holds the seal and the ledger")
        elif selection is None and not refusals:
            refusals.append(
                f"--sealed-run {sealed_run}: no selected clip belongs to a sealed session"
            )
        elif selection is not None:
            every = {source.clip for source in registry.sessions[selection.session].entry.sources}
            if {labels.clip for labels in clips} != every:
                refusals.append(
                    f"a sealed run reads every clip of its session and nothing else: select "
                    f"all {len(every)} clips of {selection.session} (--clips {selection.session}. "
                    "--split holdout), never a part of it"
                )
    return refusals, None if refusals else selection


def sealed_input_refusals(
    selection: SealedSelection,
    *,
    labels_sha256: str,
    truth_sha256: str | None = None,
    room_catalog_sha256: str | None = None,
    reading: bool = False,
) -> list[str]:
    """Where a sealed run's inputs are not the ones sealed. ``reading``: the reader run,
    scored once, against the sealed truth, with the sealed catalog."""
    seal = selection.seal
    name = selection.session
    refusals: list[str] = []
    if labels_sha256 != seal.labels.sha256:
        refusals.append(f"--labels is not the sealed labels of {name} ({seal.labels.path})")
    if truth_sha256 is None:
        if reading:
            refusals.append(
                f"a sealed run is scored once, against its sealed truth: pass --exact-truth "
                f"{seal.truth.path}"
            )
    elif truth_sha256 != seal.truth.sha256:
        refusals.append(f"--exact-truth is not the sealed truth of {name} ({seal.truth.path})")
    if reading and room_catalog_sha256 != seal.room_catalog_contents_sha256:
        refusals.append(
            f"--room-catalog is not the sealed room catalog of {name} ({seal.room_catalog.path})"
        )
    return refusals


def resume_refusals(
    run: LedgerRun, binding: LedgerBinding, *, missing_only: bool, replies_empty: bool
) -> list[str]:
    """Why a reader run may not start under ``run``: the first starts from no replies;
    one after an interruption resumes as the first began (its commit, fingerprint,
    replies folder, cadences and run plan), buying only what is missing."""
    if run.binding is None:
        if replies_empty:
            return []
        return [
            f"the first run under {run.session}'s entry ({run.run}) starts from a new or empty "
            "--replies folder"
        ]
    refusals: list[str] = []
    if not missing_only:
        refusals.append(
            f"run {run.run} was interrupted: it resumes with a missing-only fetch "
            "(--allow-paid-missing, or offline), never --fresh"
        )
    if binding.replies != run.binding.replies:
        refusals.append(
            f"run {run.run} resumes into its own replies folder ({run.binding.replies})"
        )
    if binding.commit != run.binding.commit:
        refusals.append(
            f"run {run.run} resumes at the commit it began at ({run.binding.commit[:12]}), not "
            f"{binding.commit[:12]}"
        )
    if binding.fingerprint != run.binding.fingerprint:
        refusals.append(
            f"run {run.run} resumes with the trigger/input fingerprint it began with: a pinned "
            "input changed since"
        )
    if binding.cadences != run.binding.cadences:
        refusals.append(
            f"run {run.run} resumes at the cadences it began with "
            f"({', '.join(map(str, run.binding.cadences))}), never a part or more of them"
        )
    if binding.run_plan_sha256 != run.binding.run_plan_sha256:
        refusals.append(
            f"run {run.run} resumes under the run plan it began with: its plan.json changed "
            "since (sha256)"
        )
    return refusals


def record_ledger(
    path: Path, selection: SealedSelection, event: LedgerEvent, **fields: Any
) -> bool:
    """Append one step of the selected session's entry to the registry at ``path``,
    under its lock and checked against the entry as it stands now: ``ValueError`` when
    the step breaks its lifecycle.

    A run's own ``interrupted`` or ``closed`` step after someone closed the entry by
    hand while it went on (its outputs viewed, say) appends nothing, so the registry
    still loads: the session is already exposed. That warns and returns False.
    """
    entry = LedgerEntry(
        record="ledger",
        session=selection.session,
        run=selection.run.run,
        event=event,
        at=_now(),
        **fields,
    )
    with _registry_lock(path):
        run = load_registry(path).ledger.get(selection.session)
        if run is not None and run.state == "closed" and event in ("interrupted", "closed"):
            print(
                f"Warning: {selection.session}'s ledger entry ({run.run}) was closed "
                f"({run.reason}) while this run went on: nothing more is recorded, and the "
                "session is exposed",
                file=sys.stderr,
            )
            return False
        _append_locked(path, entry)
    return True


# --- Run plans ------------------------------------------------------------------------


class RunPlan(_Strict):
    """``runs/<id>/plan.json``: written by hand before a paid run, checked by the evaluator.

    A paired run beside it lives at ``runs/<id>/plan-<part>.json`` as run ``<id>-<part>``.
    """

    format: Literal["cv-run-plan-v1"]
    run_id: str = Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
    commit: str = Field(pattern=r"^[0-9a-f]{40}$")
    hypothesis: str = Field(min_length=1, max_length=2000)
    primary_metric: str = Field(min_length=1, max_length=200)
    guards: list[Annotated[str, Field(min_length=1, max_length=200)]] = Field(min_length=1)
    clips: list[str] = Field(min_length=1)
    cadences: list[float] = Field(min_length=1)
    preflight_reads: int = Field(ge=0)
    max_usd: str = Field(pattern=r"^\d+\.\d{2}$")
    max_attempts: int = Field(ge=1)
    labels_sha256: str = Field(pattern=_SHA)
    room_catalog_sha256: str | None = Field(pattern=_SHA)
    #: The committed eval-only prompt variant the run reads with (``--contract-variant``);
    #: absent or null for production's own.
    contract_variant: str | None = Field(default=None, pattern=r"^[a-z0-9][a-z0-9-]{0,63}$")
    #: The room-catalog contract the run reads in (``--clip-contract``): the review-only
    #: reading installed 0.3.15 Helpers send, or the counted one 0.3.16+ ask for. Absent
    #: or null in a plan written before plans named it: room-catalog-v1 with a room
    #: catalog, as those runs read, and nothing for the baseline prompt.
    clip_contract: Literal["room-catalog-v1", "room-catalog-v2"] | None = None
    #: The model a paid run reads with (``--model``, or the contract's default), and the
    #: verified USD rates per million tokens its spend is charged at, both positive. A
    #: paid run's plan names all three; a plan written before them still loads, and its
    #: offline readings still run.
    model: str | None = Field(default=None, min_length=1, max_length=200)
    input_usd_per_million: str | None = Field(default=None, pattern=_RATE)
    output_usd_per_million: str | None = Field(default=None, pattern=_RATE)

    @model_validator(mode="after")
    def model_with_its_rates(self) -> RunPlan:
        named = (self.model, self.input_usd_per_million, self.output_usd_per_million)
        if None in named and any(value is not None for value in named):
            raise ValueError(
                "a run plan names its model and both token rates together, or none of them"
            )
        if any(
            rate is not None and Decimal(rate) <= 0
            for rate in (self.input_usd_per_million, self.output_usd_per_million)
        ):
            raise ValueError(
                "a run plan's token rates are positive: at a zero rate the dollar cap never "
                "stops the run"
            )
        if self.clip_contract is not None and self.room_catalog_sha256 is None:
            raise ValueError(
                "a run plan names a room-catalog contract only with the room catalog it reads"
            )
        return self

    @property
    def reads(self) -> str | None:
        """The contract the run reads in: room-catalog-v1 for a plan that names none but
        a room catalog; None for the baseline prompt."""
        if self.clip_contract is not None:
            return self.clip_contract
        return ROOM_CATALOG_V1 if self.room_catalog_sha256 is not None else None


@dataclass(frozen=True)
class PlannedRun:
    """What the evaluator is about to do, to hold against its plan."""

    clips: tuple[str, ...]
    cadences: tuple[float, ...]
    #: The spend caps; ``None`` for a sealed run's offline reading, which spends nothing.
    max_usd: Decimal | None
    max_attempts: int | None
    labels_sha256: str
    room_catalog_sha256: str | None
    #: The checkout's commit and whether tracked evaluation files differ; None: unknown.
    commit: str | None
    dirty: bool | None
    #: The prompt variant read with (``--contract-variant``); None for production's own.
    contract_variant: str | None = None
    #: A paid run's model and token rates; ``None`` for an offline reading.
    model: str | None = None
    input_usd_per_million: Decimal | None = None
    output_usd_per_million: Decimal | None = None
    #: The room-catalog contract read in (``--clip-contract``); None for the baseline prompt.
    clip_contract: str | None = None


def load_run_plan(path: Path) -> RunPlan:
    """A strict run plan, refused inside a git checkout."""
    refuse_inside_git(path)
    return RunPlan.model_validate(_strict_json(path.read_text(encoding="utf-8")))


_SIBLING_PLAN = re.compile(r"plan-([A-Za-z0-9][A-Za-z0-9._-]{0,30})\.json")


def _placed_run_id(path: Path) -> str | None:
    """The run a plan file's place names: ``runs/<id>/plan.json`` is run ``<id>``, and
    ``runs/<id>/plan-<part>.json`` run ``<id>-<part>``."""
    if path.parent.parent.name != "runs":
        return None
    if path.name == "plan.json":
        return path.parent.name
    sibling = _SIBLING_PLAN.fullmatch(path.name)
    return f"{path.parent.name}-{sibling.group(1)}" if sibling else None


def run_plan_refusals(plan: RunPlan, path: Path, run: PlannedRun) -> list[str]:
    """Where the run differs from its plan; empty when it is the run planned."""
    refusals: list[str] = []
    if _placed_run_id(path) != plan.run_id:
        refusals.append(
            f"run plan {plan.run_id} belongs at runs/{plan.run_id}/plan.json (or, beside run "
            "<id>, at runs/<id>/plan-<part>.json as run <id>-<part>)"
        )
    if run.commit is None:
        refusals.append("this checkout's commit is unknown: run from the planned commit")
    elif run.commit != plan.commit:
        refusals.append(
            f"the plan is for commit {plan.commit[:12]}, but this checkout is at {run.commit[:12]}"
        )
    if run.dirty is not False:
        refusals.append(
            "tracked files under agent/ or fixtures/camera/ differ from the commit (or git "
            "cannot say): run from a clean checkout"
        )
    if sorted(plan.clips) != sorted(run.clips):
        refusals.append(
            f"the plan's {len(plan.clips)} clips are not the {len(run.clips)} selected clips"
        )
    if sorted(plan.cadences) != sorted(run.cadences):
        refusals.append("the plan's cadences are not --cadences")
    if run.max_usd is not None and Decimal(plan.max_usd) != run.max_usd:
        refusals.append(f"the plan caps spend at ${plan.max_usd}, not --max-usd {run.max_usd}")
    if run.max_attempts is not None and plan.max_attempts != run.max_attempts:
        refusals.append(
            f"the plan caps attempts at {plan.max_attempts}, not --max-attempts {run.max_attempts}"
        )
    if plan.labels_sha256 != run.labels_sha256:
        refusals.append("the plan's labels_sha256 is not --labels'")
    if plan.room_catalog_sha256 != run.room_catalog_sha256:
        refusals.append(
            "the plan's room catalog is not --room-catalog's (null for the baseline prompt)"
        )
    if plan.contract_variant != run.contract_variant:
        refusals.append(
            f"the plan's prompt variant ({plan.contract_variant or 'production'}) is not "
            f"--contract-variant's ({run.contract_variant or 'production'})"
        )
    if plan.room_catalog_sha256 == run.room_catalog_sha256 and plan.reads != run.clip_contract:
        refusals.append(
            f"the plan reads {plan.reads or 'the baseline prompt'}, not --clip-contract "
            f"{run.clip_contract or 'with no room catalog'}"
        )
    if run.model is not None:
        if plan.room_catalog_sha256 is not None and plan.clip_contract is None:
            refusals.append(
                "the plan reads a room catalog but names no clip_contract: "
                'add "clip_contract": "room-catalog-v2" (or room-catalog-v1) to the plan'
            )
        refusals += _paid_reader_refusals(plan, run)
    return refusals


def _paid_reader_refusals(plan: RunPlan, run: PlannedRun) -> list[str]:
    """Where a paid run's model or token rates are not its plan's."""
    if plan.model is None or plan.input_usd_per_million is None:
        return [
            "a paid run's plan names the model it reads with and the token rates it is charged "
            "at: add model, input_usd_per_million and output_usd_per_million to it"
        ]
    assert plan.output_usd_per_million is not None
    refusals: list[str] = []
    if plan.model != run.model:
        refusals.append(
            f"the plan reads with model {plan.model}, not {run.model} (--model, or the "
            "contract's default)"
        )
    for flag, planned, given in (
        ("--input-usd-per-million", plan.input_usd_per_million, run.input_usd_per_million),
        ("--output-usd-per-million", plan.output_usd_per_million, run.output_usd_per_million),
    ):
        if given is None or Decimal(planned) != given:
            refusals.append(f"the plan's rate is ${planned} per million tokens, not {flag} {given}")
    return refusals


# --- The timed script (plan section 5.3) ---------------------------------------------------

#: New categories go at the end: ``build_trial_plan`` shuffles them in this order, so
#: an appended one leaves every plan of a protocol that does not use it unchanged.
Category = Literal[
    "positive",
    "reach_negative",
    "gesture_negative",
    "quantity",
    "mirror",
    "two_person",
    "no_withdrawal",
]
ActionKind = Literal["take", "putback", "touch_no_change", "rearrange"]
Mirror = Literal["covered", "uncovered"]
BlockSet = Literal["G", "Q", "M"]
#: Block set G (mirrors covered) and Q (quantity, PM-601): R5a reads both, R5b Q alone.
#: Block set M holds two people at one shelf (PM-589) and back-to-back actions with no
#: withdrawal between them: the trigger is known to undercount both, so they are scored
#: on their own lines, never in the D14 bars (D-WS13-14).
_BLOCK_SET: dict[str, BlockSet] = {
    "positive": "G",
    "reach_negative": "G",
    "gesture_negative": "G",
    "quantity": "Q",
    "mirror": "Q",
    "two_person": "M",
    "no_withdrawal": "M",
}
TRIAL_PLAN_FORMAT: Literal["cv-trial-plan-v1"] = "cv-trial-plan-v1"
#: Seconds from a block's clap to its first trial.
LEAD_S = 15.0
#: The template's window either side of a scripted action's time.
WINDOW_S = 2.0
#: How long a scripted gesture's distractor window runs past its cue.
GESTURE_S = 10.0
#: The fewest quiet seconds between one trial's last window and the next trial's cue.
QUIET_S = 5.0
#: A block, one recording, runs two to four minutes, clap to stop.
BLOCK_MIN_S = 120.0
BLOCK_MAX_S = 240.0


@dataclass(frozen=True)
class TrialType:
    """One scripted trial: what the operator does at its cue, what the labels expect
    (actions as kind, packages, seconds after the cue; or a gesture's distractor
    text), and how long its slot runs before the next cue."""

    code: str
    category: Category
    mirror: Mirror
    slot_s: float
    do: str
    actions: tuple[tuple[ActionKind, int, float], ...] = ()
    distractor: str | None = None


_TRIAL_TYPES = (
    TrialType(
        "P1", "positive", "covered", 40.0, "Take one package and keep it.", (("take", 1, 0.0),)
    ),
    TrialType("P2", "positive", "covered", 40.0, "Put one package back.", (("putback", 1, 0.0),)),
    TrialType(
        "P5",
        "positive",
        "covered",
        55.0,
        "Take one package; 12 seconds later, put it back.",
        (("take", 1, 0.0), ("putback", 1, 12.0)),
    ),
    TrialType(
        "P6",
        "positive",
        "covered",
        45.0,
        "Put one package back, then straight away take one.",
        (("putback", 1, 0.0), ("take", 1, 4.0)),
    ),
    TrialType(
        "P7",
        "positive",
        "covered",
        40.0,
        "Take the lookalike package, the one most like another on the shelf.",
        (("take", 1, 0.0),),
    ),
    TrialType(
        "P8",
        "positive",
        "covered",
        40.0,
        "Take one package from the very edge of the watched area.",
        (("take", 1, 0.0),),
    ),
    TrialType(
        "P9",
        "positive",
        "covered",
        40.0,
        "Take one package with the reach partly hidden from the camera.",
        (("take", 1, 0.0),),
    ),
    # PM-600: the room's list leaves this product out, so the right card names no
    # listed item; a one-tap onto a listed lookalike is wrong.
    TrialType(
        "P10",
        "positive",
        "covered",
        40.0,
        "Take one package placed on the shelf for this session that is not on the room's "
        "list, and keep it.",
        (("take", 1, 0.0),),
    ),
    TrialType(
        "N5",
        "reach_negative",
        "covered",
        35.0,
        "Touch a package without moving it; withdraw an empty hand.",
        (("touch_no_change", 0, 0.0),),
    ),
    TrialType(
        "N6",
        "reach_negative",
        "covered",
        35.0,
        "Reach in and look through the packages; take nothing.",
        (("touch_no_change", 0, 0.0),),
    ),
    TrialType(
        "N7",
        "reach_negative",
        "covered",
        35.0,
        "Reach into the shelf with an empty hand and withdraw it empty.",
        (("touch_no_change", 0, 0.0),),
    ),
    TrialType(
        "N8",
        "reach_negative",
        "covered",
        35.0,
        "Move one package to another spot on the shelf; take nothing out.",
        (("rearrange", 0, 0.0),),
    ),
    TrialType(
        "N1",
        "gesture_negative",
        "covered",
        35.0,
        "Open and close the cabinet door; do not reach in.",
        distractor="N1 scripted door open and close",
    ),
    TrialType(
        "N2",
        "gesture_negative",
        "covered",
        35.0,
        "Wave a hand in front of the camera; do not reach in.",
        distractor="N2 scripted wave",
    ),
    TrialType(
        "N3",
        "gesture_negative",
        "covered",
        35.0,
        "Hold a package up to the camera from outside the watched area; do not reach in.",
        distractor="N3 scripted package held up to the camera",
    ),
    TrialType(
        "N9",
        "gesture_negative",
        "covered",
        35.0,
        "Reach into the shelf next to the watched area, never into it.",
        distractor="N9 scripted reach into the next shelf",
    ),
    TrialType(
        "N10",
        "gesture_negative",
        "covered",
        35.0,
        "Pass an object between the camera and the shelf; do not reach in.",
        distractor="N10 scripted occluder passing in front",
    ),
    TrialType(
        "Q1",
        "mirror",
        "uncovered",
        40.0,
        "Mirror uncovered: take one package.",
        (("take", 1, 0.0),),
    ),
    TrialType(
        "Q2",
        "mirror",
        "uncovered",
        40.0,
        "Mirror uncovered: put one package back.",
        (("putback", 1, 0.0),),
    ),
    TrialType(
        "Q3",
        "quantity",
        "covered",
        40.0,
        "Take two packages together, in one reach.",
        (("take", 2, 0.0),),
    ),
    TrialType(
        "Q4",
        "quantity",
        "covered",
        40.0,
        "Put two packages back together, in one reach.",
        (("putback", 2, 0.0),),
    ),
    TrialType(
        "Q5",
        "mirror",
        "uncovered",
        40.0,
        "Mirror uncovered: take two packages together, in one reach.",
        (("take", 2, 0.0),),
    ),
    TrialType(
        "N4",
        "mirror",
        "uncovered",
        35.0,
        "Mirror uncovered: reach so that only the mirror shows it; do not reach in.",
        distractor="N4 scripted reach seen only in the mirror reflection",
    ),
    TrialType(
        "M1",
        "two_person",
        "covered",
        45.0,
        "Two people side by side: at this time, each of you takes one package.",
        (("take", 1, 0.0), ("take", 1, 0.0)),
    ),
    TrialType(
        "M2",
        "two_person",
        "covered",
        45.0,
        "Two people: at this time, one of you puts a package back while the other takes one.",
        (("putback", 1, 0.0), ("take", 1, 0.0)),
    ),
    TrialType(
        "M3",
        "two_person",
        "covered",
        45.0,
        "Two people: one of you takes a package; 3 seconds later, while that hand is still "
        "in the shelf, the other takes one.",
        (("take", 1, 0.0), ("take", 1, 3.0)),
    ),
    TrialType(
        "B1",
        "no_withdrawal",
        "covered",
        45.0,
        "Take one package, then take a second one without your hand leaving the watched "
        "area in between.",
        (("take", 1, 0.0), ("take", 1, 4.0)),
    ),
    TrialType(
        "B2",
        "no_withdrawal",
        "covered",
        45.0,
        "Put one package back on one shelf, then take one from another shelf without your "
        "hand leaving the watched area in between.",
        (("putback", 1, 0.0), ("take", 1, 4.0)),
    ),
)
TRIAL_TYPES: dict[str, TrialType] = {kind.code: kind for kind in _TRIAL_TYPES}

#: The block set M trials (``two_person`` and ``no_withdrawal``), as ``multi-p3`` and
#: ``holdout-p4`` script them.
_TWO_HANDS: dict[str, int] = {"M1": 3, "M2": 3, "M3": 3, "B1": 3, "B2": 3}

#: How many of each trial a protocol scripts. ``controls-p3`` is section 5.3's P3
#: (block sets G and Q, 92 trials). ``holdout-p4`` meets P4's minimums with mirrors
#: covered: 66 single-person takes and put-backs (10 two-package takes, 10 two-package
#: returns, 3 takes of a product off the room's list), 20 reach negatives and 15
#: gesture negatives, plus block set M's 15 trials (D-WS13-14 (a), 109 trials).
#: ``multi-p3`` is P3M: block set M alone, two consenting people at one P3 spot (15
#: trials, 30 takes and put-backs).
PROTOCOL_TRIALS: dict[str, dict[str, int]] = {
    "controls-p3": {
        **{"P1": 6, "P2": 6, "P5": 3, "P6": 3, "P7": 3, "P8": 4, "P9": 2, "P10": 3},
        **{"N5": 3, "N6": 3, "N7": 3, "N8": 3},
        **{"N1": 3, "N2": 3, "N3": 3, "N9": 2, "N10": 2},
        **{"Q1": 5, "Q2": 5, "Q3": 10, "Q4": 10, "Q5": 5, "N4": 2},
    },
    "holdout-p4": {
        **{"P1": 10, "P2": 10, "P5": 4, "P6": 3, "P7": 3, "P8": 4, "P9": 2, "P10": 3},
        **{"Q3": 10, "Q4": 10},
        **{"N5": 5, "N6": 5, "N7": 5, "N8": 5},
        **{"N1": 3, "N2": 3, "N3": 3, "N9": 3, "N10": 3},
        **_TWO_HANDS,
    },
    "multi-p3": dict(_TWO_HANDS),
}
PROTOCOLS: tuple[str, ...] = tuple(PROTOCOL_TRIALS)
ScriptProtocol = Literal["controls-p3", "holdout-p4", "multi-p3"]


class PlannedAction(_Strict):
    kind: ActionKind
    quantity: int = Field(ge=0, le=10)
    #: Seconds after the block's clap.
    at_s: float = Field(ge=0)


class PlannedTrial(_Strict):
    trial: int = Field(ge=1)
    code: str
    #: The cue: seconds after the block's clap.
    offset_s: float = Field(ge=0)
    actions: list[PlannedAction]
    distractor: str | None

    @field_validator("code")
    @classmethod
    def scripted(cls, value: str) -> str:
        if value not in TRIAL_TYPES:
            raise ValueError("is one of the scripted trial codes")
        return value


class PlannedBlock(_Strict):
    """One block: one recording, one category, one mirror state."""

    block: int = Field(ge=1, le=999)
    clip: str
    file: str
    block_set: BlockSet
    category: Category
    mirror: Mirror
    #: Seconds from the clap to the end of the last trial's slot: stop recording then.
    length_s: float = Field(gt=0)
    trials: list[PlannedTrial] = Field(min_length=1)


class TrialPlan(_Strict):
    """``protocols/<session>/trial_plan.json``: written once, before anyone records."""

    format: Literal["cv-trial-plan-v1"]
    session: str = Field(pattern=_ID)
    protocol: ScriptProtocol
    seed: int
    lead_s: float
    window_s: float
    blocks: list[PlannedBlock] = Field(min_length=1)


def _blocks(codes: Sequence[str]) -> list[list[str]]:
    """``codes`` cut, in order, into the fewest blocks of two to four minutes each."""
    slots = [TRIAL_TYPES[code].slot_s for code in codes]
    total = sum(slots)
    for count in range(max(1, math.ceil(total / (BLOCK_MAX_S - LEAD_S))), len(codes) + 1):
        target = total / count
        parts: list[list[str]] = [[] for _ in range(count)]
        done = 0.0
        for code, slot in zip(codes, slots, strict=True):
            parts[min(count - 1, int((done + slot / 2) // target))].append(code)
            done += slot
        lengths = [LEAD_S + sum(TRIAL_TYPES[code].slot_s for code in part) for part in parts]
        if all(parts) and max(lengths) <= BLOCK_MAX_S:
            if count == 1 or min(lengths) >= BLOCK_MIN_S:
                return parts
    raise ValueError("these trials do not fit blocks of two to four minutes")


def build_trial_plan(session: str, protocol: str, seed: int) -> TrialPlan:
    """The seeded, randomised, timed plan: each category's trials shuffled and cut into
    blocks, the blocks shuffled, each trial at a fixed offset from its block's clap."""
    if protocol not in PROTOCOL_TRIALS:
        raise ValueError(f"protocol is one of {', '.join(PROTOCOLS)}")
    counts = PROTOCOL_TRIALS[protocol]
    shuffle = random.Random(seed)
    cut: list[tuple[Category, list[str]]] = []
    for category in get_args(Category):
        codes = [
            code
            for code, count in counts.items()
            if TRIAL_TYPES[code].category == category
            for _ in range(count)
        ]
        if codes:
            shuffle.shuffle(codes)
            cut += [(category, part) for part in _blocks(codes)]
    shuffle.shuffle(cut)
    blocks: list[PlannedBlock] = []
    for number, (category, codes) in enumerate(cut, 1):
        trials: list[PlannedTrial] = []
        due = LEAD_S
        for at, code in enumerate(codes, 1):
            kind = TRIAL_TYPES[code]
            actions = [
                PlannedAction(kind=did, quantity=packages, at_s=due + after)
                for did, packages, after in kind.actions
            ]
            trial = PlannedTrial(
                trial=at, code=code, offset_s=due, actions=actions, distractor=kind.distractor
            )
            trials.append(trial)
            due += kind.slot_s
        clip = f"{session}.{number:03d}"
        blocks.append(
            PlannedBlock(
                block=number,
                clip=clip,
                file=f"{clip}.mp4",
                block_set=_BLOCK_SET[category],
                category=category,
                mirror=TRIAL_TYPES[codes[0]].mirror,
                length_s=due,
                trials=trials,
            )
        )
    return TrialPlan.model_validate(
        {
            "format": TRIAL_PLAN_FORMAT,
            "session": session,
            "protocol": protocol,
            "seed": seed,
            "lead_s": LEAD_S,
            "window_s": WINDOW_S,
            "blocks": [block.model_dump() for block in blocks],
        }
    )


#: The printable checklist's columns; the operator fills ``log`` only.
CHECKLIST_COLUMNS: tuple[str, ...] = ("block", "file", "mirror", "row", "at", "code", "do", "log")
_CLAP_DO = (
    "Start recording, mirror doors {mirror}. Clap once in view; every time below counts "
    "from the clap. Log: the clap's time in the recording in seconds (when labelling), "
    "or skipped if this block was never recorded."
)
_END_DO = "Wait quietly, then stop recording and name the file as shown."
#: A logged shift of a trial's time, in seconds: codes only, notes never reach the labels.
_SHIFT = re.compile(r"^[+-]\d{1,2}(?:\.\d{1,2})?$")
MAX_SHIFT_S = 30.0


def _clock(seconds: float) -> str:
    minutes, rest = divmod(round(seconds), 60)
    return f"{minutes:02d}:{rest:02d}"


def checklist_rows(plan: TrialPlan) -> list[dict[str, str]]:
    """Per block: its clap, each trial at its offset with what to do, and its end."""
    rows: list[dict[str, str]] = []
    for block in plan.blocks:
        base = {"block": str(block.block), "file": block.file, "mirror": block.mirror}
        clap = _CLAP_DO.format(mirror=block.mirror)
        rows.append({**base, "row": "clap", "at": "00:00", "code": "", "do": clap, "log": ""})
        for trial in block.trials:
            at = _clock(trial.offset_s)
            do = TRIAL_TYPES[trial.code].do
            rows.append(
                {**base, "row": str(trial.trial), "at": at, "code": trial.code, "do": do, "log": ""}
            )
        end = _clock(block.length_s)
        rows.append({**base, "row": "end", "at": end, "code": "", "do": _END_DO, "log": ""})
    return rows


@dataclass(frozen=True)
class TrialLog:
    """What the operator logged for one trial: done (shifted by ``shift_s``), skipped,
    or unclear (something else happened: the labeller decides)."""

    status: Literal["done", "skipped", "unclear"]
    shift_s: float = 0.0


@dataclass(frozen=True)
class BlockLog:
    #: The clap's time in the recording; ``None``: the block was never recorded.
    clap_s: float | None
    trials: Mapping[int, TrialLog]


def _trial_log(cell: str, line: int) -> TrialLog:
    if cell in ("", "done"):
        return TrialLog("done")
    if cell == "skipped":
        return TrialLog("skipped")
    if cell == "unclear":
        return TrialLog("unclear")
    if _SHIFT.match(cell) and abs(float(cell)) <= MAX_SHIFT_S:
        return TrialLog("done", float(cell))
    raise ValueError(
        f"line {line}: a log cell is a code: done, skipped, unclear, or a shift in seconds "
        "such as +3 or -1.5 (notes go elsewhere, never into the labels)"
    )


def parse_operator_log(
    plan: TrialPlan, rows: Sequence[Mapping[str, str | None]]
) -> dict[int, BlockLog]:
    """The filled checklist (``rows`` from line 2), or ``ValueError`` naming a line: every
    column but ``log`` exactly as the plan's checklist has it."""
    expected = checklist_rows(plan)
    if len(rows) != len(expected):
        raise ValueError(
            f"the log has {len(rows)} rows and this plan's checklist {len(expected)}: fill the "
            "log column of the plan's own checklist only"
        )
    claps: dict[int, float | None] = {}
    trials: dict[int, dict[int, TrialLog]] = {}
    logged: dict[int, list[tuple[int, str]]] = {}
    for line, (row, want) in enumerate(zip(rows, expected, strict=True), 2):
        cells = {column: (row.get(column) or "").strip() for column in CHECKLIST_COLUMNS}
        if any(cells[column] != want[column] for column in CHECKLIST_COLUMNS[:-1]):
            raise ValueError(
                f"line {line}: the columns other than log differ from this plan's checklist; "
                "fill the log column only"
            )
        block, cell = int(want["block"]), cells["log"]
        if want["row"] == "clap":
            try:
                clap = None if cell == "skipped" else float(cell)
            except ValueError:
                clap = -1.0
            if clap is not None and (not math.isfinite(clap) or clap < 0):
                raise ValueError(
                    f"line {line}: block {block}'s clap row needs the clap's time in the "
                    "recording, in seconds, or skipped"
                )
            claps[block] = clap
        elif want["row"] == "end":
            if cell not in ("", "done"):
                raise ValueError(f"line {line}: an end row's log is blank or done")
        else:
            trials.setdefault(block, {})[int(want["row"])] = _trial_log(cell, line)
            logged.setdefault(block, []).append((line, cell))
    for block, clap in claps.items():
        stray = [
            (line, cell) for line, cell in logged.get(block, []) if cell not in ("", "skipped")
        ]
        if clap is None and stray:
            raise ValueError(
                f"line {stray[0][0]}: block {block} was never recorded (skipped), so none of "
                "its trials happened"
            )
    return {block: BlockLog(clap, trials.get(block, {})) for block, clap in claps.items()}


def _t(seconds: float) -> float:
    return round(seconds, 3)


def template_lines(
    plan: TrialPlan,
    logs: Mapping[int, BlockLog],
    *,
    split: str,
    setup: str,
    zone: Box,
    durations: Mapping[str, float],
    body_visibility: str = "arm_or_hand_only",
) -> list[dict[str, Any]]:
    """One labels line per recorded block, pre-filled from the plan and its log.

    Each scripted action becomes an event of its kind, ``WINDOW_S`` either side of its
    time after the clap (moved by a logged shift; ``unclear`` when the operator says
    something else happened), with no product and a ``null`` hand box for the
    labeller to draw. Each gesture becomes a distractor. Skipped trials and
    never-recorded blocks leave nothing. Nothing here comes from a model.
    """
    lines: list[dict[str, Any]] = []
    for block in plan.blocks:
        log = logs[block.block]
        if log.clap_s is None:
            continue
        events: list[dict[str, Any]] = []
        distractors: list[dict[str, Any]] = []
        for trial in block.trials:
            said = log.trials[trial.trial]
            if said.status == "skipped":
                continue
            moved = log.clap_s + said.shift_s
            times: list[tuple[str, float]] = [
                (action.kind, action.at_s + moved) for action in trial.actions
            ]
            if trial.distractor is not None and said.status == "unclear":
                times = [("unclear", trial.offset_s + moved)]
            for kind, at in times:
                events.append(
                    {
                        "kind": "unclear" if said.status == "unclear" else kind,
                        "start_s": _t(max(0.0, at - plan.window_s)),
                        "contact_s": _t(at),
                        "end_s": _t(at + plan.window_s),
                        "product": "",
                        "hand_box": None,
                        "trial": trial.trial,
                        "code": trial.code,
                    }
                )
            if trial.distractor is not None and said.status != "unclear":
                at = trial.offset_s + moved
                distractors.append(
                    {
                        "start_s": _t(max(0.0, at - plan.window_s)),
                        "end_s": _t(at + GESTURE_S),
                        "what": trial.distractor,
                        "trial": trial.trial,
                        "code": trial.code,
                    }
                )
        lines.append(
            {
                "clip": block.clip,
                "session": plan.session,
                "split": split,
                "setup": setup,
                "body_visibility": body_visibility,
                "zone": list(zone),
                "duration_s": _t(durations[block.clip]),
                "events": events,
                "distractors": distractors,
                "category": block.category,
            }
        )
    return lines


# --- Checking a scripted session's labels -----------------------------------------------

#: How far a line's duration_s may be from its recording's decoded duration.
DURATION_TOLERANCE_S = 1.0


def decoded_duration(path: Path) -> float:
    """How long a recording runs, timed by the evaluators' own reader (``Footage``):
    from the first frame to one frame past the last. A recording it refuses (no frame
    rate, unusable presentation timestamps) is refused here too, so no labels are
    bound, or sealed, for footage the evaluators cannot read."""
    # Imported here: the evaluator imports this module, and only checking decodes.
    from scripts import evaluate_event_detection

    footage = evaluate_event_detection.Footage(path)
    last: float | None = None
    for stamp, _frame in footage:
        last = stamp
    if last is None:
        raise ValueError(f"{path.name} decodes no frames")
    return last + 1 / footage.fps


def _same_box(zone: object, box: Box) -> bool:
    if not isinstance(zone, list) or len(zone) != 4:
        return False
    return all(
        isinstance(part, (int, float)) and abs(part - want) <= 1e-6
        for part, want in zip(zone, box, strict=True)
    )


def labels_problems(
    text: str,
    *,
    session: str,
    split: str,
    registered: Collection[str],
    others: Collection[str],
    recordings: Collection[str],
    durations: Mapping[str, float],
    helper_box: Box | None,
    helper_box_required: bool,
    scripted: bool = True,
) -> list[str]:
    """Everything wrong with a session's labels, before they are bound.

    ``registered``: the session's registered clips; ``others``: every other session's;
    ``recordings``: the file names in the footage folder; ``durations``: each found
    recording's decoded duration, by clip. Each clip is ``<session>.<NNN>`` (an
    unscripted session, such as an overnight recording, may instead keep the camera's
    name carrying its start time ``YYYY-MM-DD.HH-MM-SS``), with a recording of exactly
    that name and no other file or clip beginning with it (a browser's ``(1)`` copy
    included), the session's split and name, a duration within
    ``DURATION_TOLERANCE_S`` of the decoded one, the Helper's saved box as its zone
    where one exists, and a hand box on every event; then the file must load.
    """
    problems: list[str] = []
    if helper_box_required and helper_box is None:
        problems.append(
            "the session's zone is the Helper's saved box (zone_source helper_saved_box): pass "
            "--helper-box with the box the Helper saved"
        )
    named = re.compile(rf"^{re.escape(session)}\.\d{{3}}$")
    lines: list[dict[str, Any]] = []
    for number, raw_line in enumerate(text.splitlines(), 1):
        if not raw_line.strip():
            continue
        try:
            raw = json.loads(raw_line)
        except ValueError as error:
            problems.append(f"line {number}: not JSON ({_said(error)})")
            continue
        if not isinstance(raw, dict) or not isinstance(raw.get("clip"), str):
            problems.append(f"line {number}: each line is an object naming its clip")
            continue
        lines.append(raw)
    labelled = [raw["clip"] for raw in lines]
    if len(set(labelled)) != len(labelled):
        problems.append("a clip is labelled twice")
    names = set(labelled) | set(registered) | set(others)
    for raw in lines:
        clip = raw["clip"]
        if not named.match(clip):
            if scripted:
                problems.append(f"{clip}: the name is not {session}.<NNN>, its block's clip name")
            elif _CLIP_START.search(clip) is None:
                problems.append(
                    f"{clip}: the name is not {session}.<NNN> and carries no start time "
                    "YYYY-MM-DD.HH-MM-SS"
                )
        if "(" in clip:
            problems.append(f"{clip}: a name with '(' is a browser's second download")
        if raw.get("session") != session:
            problems.append(
                f'{clip}: names no session {session} ("session", as labels-template writes it)'
            )
        if raw.get("split") != split:
            problems.append(
                f"{clip}: split {raw.get('split')!r}, but the session is registered {split}"
            )
        if clip not in registered:
            problems.append(f"{clip}: not a registered recording of session {session}")
        elif f"{clip}.mp4" not in recordings:
            problems.append(f"{clip}: its recording {clip}.mp4 is missing")
        for other in sorted(name for name in recordings if name.startswith(clip)):
            if other == f"{clip}.mp4":
                continue
            if "(" in other:
                problems.append(f"{clip}: {other} is a browser's second download (a name with '(')")
            else:
                problems.append(f"{clip}: {other} begins with its name (a prefix collision)")
        for other in sorted(name for name in names if name != clip and name.startswith(clip)):
            problems.append(f"{clip}: clip {other} begins with its name (a prefix collision)")
        duration, decoded = raw.get("duration_s"), durations.get(clip)
        if decoded is not None and (
            not isinstance(duration, (int, float)) or abs(duration - decoded) > DURATION_TOLERANCE_S
        ):
            problems.append(
                f"{clip}: duration_s {duration} is not the recording's decoded duration "
                f"({decoded:.2f} s)"
            )
        if helper_box is not None and not _same_box(raw.get("zone"), helper_box):
            problems.append(f"{clip}: zone {raw.get('zone')} is not the Helper's saved box")
        listed = raw.get("events")
        events = listed if isinstance(listed, list) else []
        unboxed = sum(not isinstance(e, dict) or e.get("hand_box") is None for e in events)
        if unboxed:
            problems.append(f"{clip}: {unboxed} events have no hand_box: draw one at each contact")
    for clip in sorted(set(registered) - set(labelled)):
        problems.append(f"{clip}: a registered recording with no labels")
    if not problems:
        try:
            parse_labels(text)
        except ValueError as error:
            problems.append(f"the labels do not load: {_said(error)}")
    return problems


# --- An unscripted overnight session's labels (P5, PM-488) --------------------------------

#: An unscripted recording's start, in its name as the camera's own export writes it
#: (local time): ``2026-10-25.22-00-00``.
_CLIP_START = re.compile(r"(\d{4}-\d{2}-\d{2})\.(\d{2})-(\d{2})-(\d{2})")
#: The overnight notes file's columns: a time and a code, never a note in words.
IDLE_NOTE_COLUMNS: tuple[str, ...] = ("local_time", "code")
#: A positive control: an event of this kind for the labeller to box.
IDLE_POSITIVE_NOTES: dict[str, ActionKind] = {
    "positive_take": "take",
    "positive_putback": "putback",
}
#: Someone was there: a distractor a minute either side, so a reach then is attributed.
IDLE_PRESENCE_NOTES: tuple[str, ...] = ("walked_past", "door")
#: Nobody was there, the room changed: kept in idle time as an ``environment`` entry and
#: never a distractor, so a false card or reach at that moment still counts against the
#: idle bar and the trigger's unattributed false alarms (WS13-T4 reads the key).
IDLE_ENVIRONMENT_NOTES: tuple[str, ...] = ("light_on", "light_off", "ir_switch")
IDLE_NOTE_CODES: tuple[str, ...] = (
    *IDLE_PRESENCE_NOTES,
    *IDLE_ENVIRONMENT_NOTES,
    *IDLE_POSITIVE_NOTES,
)
#: How far either side of a presence note, or a positive control (the operator at the
#: shelf), its distractor runs, into the next or previous recording when it crosses one.
IDLE_PRESENCE_S = 60.0


def _nth_sunday(year: int, month: int, n: int) -> date:
    first = date(year, month, 1)
    return first.replace(day=1 + (6 - first.weekday()) % 7 + 7 * (n - 1))


def us_clock_changes(year: int) -> tuple[datetime, datetime]:
    """The US daylight-saving changes of ``year``, in local clock time: 02:00 on the
    second Sunday of March and on the first Sunday of November. Around them a local
    time is skipped or happens twice, so a naive camera clock cannot place a note."""
    spring, autumn = _nth_sunday(year, 3, 2), _nth_sunday(year, 11, 1)
    return (
        datetime(spring.year, spring.month, spring.day, 2),
        datetime(autumn.year, autumn.month, autumn.day, 2),
    )


def clip_start(clip: str) -> datetime:
    """When an unscripted recording starts, from the ``YYYY-MM-DD.HH-MM-SS`` in its
    name; ``ValueError`` for a name without one."""
    found = _CLIP_START.search(clip)
    if found is None:
        raise ValueError(
            f"{clip}: the name carries no start time YYYY-MM-DD.HH-MM-SS (keep the name the "
            "camera's export gave it)"
        )
    day, hours, minutes, seconds = found.groups()
    try:
        return datetime.fromisoformat(f"{day}T{hours}:{minutes}:{seconds}")
    except ValueError:
        raise ValueError(f"{clip}: {found.group(0)} is not a real time") from None


@dataclass(frozen=True)
class IdleNote:
    """One line of the overnight notes: when (local time), and what, as a code."""

    at: datetime
    code: str
    line: int


def parse_idle_notes(rows: Sequence[Mapping[str, str | None]]) -> list[IdleNote]:
    """The notes file's rows (from line 2), in time order; ``ValueError`` naming a line.
    A blank row is skipped; anything but a time and a known code is refused, so no
    words reach the labels."""
    notes: list[IdleNote] = []
    for line, row in enumerate(rows, 2):
        when = (row.get("local_time") or "").strip()
        code = (row.get("code") or "").strip()
        if not when and not code:
            continue
        if code not in IDLE_NOTE_CODES:
            raise ValueError(
                f"line {line}: code is one of {', '.join(IDLE_NOTE_CODES)} (notes in words go "
                "elsewhere, never into the labels)"
            )
        try:
            at = datetime.strptime(when, "%Y-%m-%d %H:%M:%S")
        except ValueError:
            raise ValueError(f"line {line}: local_time is YYYY-MM-DD HH:MM:SS") from None
        notes.append(IdleNote(at, code, line))
    return sorted(notes, key=lambda note: (note.at, note.line))


def idle_clock_problem(recordings: Sequence[tuple[str, float]]) -> str | None:
    """Why the recordings' names cannot place notes on one clock, or ``None``.

    The names are the camera's naive local clock. Across a US daylight-saving change
    that clock skips or repeats an hour, so a session spanning one is refused, and so
    are two recordings whose named spans overlap by more than ``DURATION_TOLERANCE_S``
    (the sign of a clock that fell back, or of a file exported twice).
    """
    timed = sorted((clip_start(clip), clip, duration) for clip, duration in recordings)
    if not timed:
        return None
    first = timed[0][0]
    last = max(start + timedelta(seconds=duration) for start, _, duration in timed)
    for year in range(first.year, last.year + 1):
        for change in us_clock_changes(year):
            if first <= change <= last:
                return (
                    f"the recordings run across the daylight-saving change at "
                    f"{change:%Y-%m-%d %H:%M}, where local clock times skip or repeat: "
                    "label each side as its own session"
                )
    for (start, clip, duration), (after, later, _) in zip(timed, timed[1:], strict=False):
        overlap = (start + timedelta(seconds=duration) - after).total_seconds()
        if overlap > DURATION_TOLERANCE_S:
            return (
                f"{clip} and {later} overlap by {overlap:.0f} s on the camera's clock (a clock "
                "that fell back, or a recording exported twice): label each side as its own "
                "session"
            )
    return None


def idle_template_lines(
    recordings: Sequence[tuple[str, float]],
    notes: Sequence[IdleNote],
    *,
    session: str,
    split: str,
    setup: str,
    zone: Box,
    body_visibility: str = "none",
) -> list[dict[str, Any]]:
    """One labels line per recording of an unscripted overnight session, in time order.

    ``recordings`` is each registered clip with its decoded duration. Each note goes to
    the first recording whose start (from its name) and duration cover it, at its
    offset there: a positive control becomes an event of its kind, ``WINDOW_S`` either
    side, with no product and a ``null`` hand box for the labeller to draw; a light
    change or infrared switch becomes an ``environment`` entry ``{"t", "code"}`` and
    never a distractor. Someone was there for a person noted (walked past, a door) and
    for a positive control (the operator): each becomes a distractor
    ``IDLE_PRESENCE_S`` either side in every recording that window reaches, cut at
    each recording's ends, so the next segment does not count them as idle. A note no
    recording covers is refused, and so is a session ``idle_clock_problem`` finds.
    Nothing here comes from a model.
    """
    problem = idle_clock_problem(recordings)
    if problem is not None:
        raise ValueError(problem)
    timed = sorted(
        ((clip_start(clip), clip, duration) for clip, duration in recordings),
        key=lambda found: (found[0], found[1]),
    )
    lines: dict[str, dict[str, Any]] = {
        clip: {
            "clip": clip,
            "session": session,
            "split": split,
            "setup": setup,
            "body_visibility": body_visibility,
            "zone": list(zone),
            "duration_s": _t(duration),
            "events": [],
            "distractors": [],
            "environment": [],
        }
        for _, clip, duration in timed
    }
    for note in notes:
        covering = [
            (start, clip, duration)
            for start, clip, duration in timed
            if 0 <= (note.at - start).total_seconds() < duration
        ]
        if not covering:
            raise ValueError(
                f"notes line {note.line}: {note.at:%Y-%m-%d %H:%M:%S} falls in no recording of "
                f"session {session}"
            )
        start, clip, duration = covering[0]
        at = (note.at - start).total_seconds()
        line = lines[clip]
        if note.code in IDLE_ENVIRONMENT_NOTES:
            line["environment"].append({"t": _t(at), "code": note.code})
            continue
        if note.code in IDLE_POSITIVE_NOTES:
            line["events"].append(
                {
                    "kind": IDLE_POSITIVE_NOTES[note.code],
                    "start_s": _t(max(0.0, at - WINDOW_S)),
                    "contact_s": _t(at),
                    "end_s": _t(min(duration, at + WINDOW_S)),
                    "product": "",
                    "hand_box": None,
                }
            )
            what = f"{note.code}: the operator at the shelf (operator note)"
        else:
            what = f"{note.code} (operator note)"
        for other_start, other, other_duration in timed:
            begins = (note.at - other_start).total_seconds() - IDLE_PRESENCE_S
            ends = begins + 2 * IDLE_PRESENCE_S
            if begins < other_duration and ends > 0:
                lines[other]["distractors"].append(
                    {
                        "start_s": _t(max(0.0, begins)),
                        "end_s": _t(min(other_duration, ends)),
                        "what": what,
                    }
                )
    return [lines[clip] for _, clip, _ in timed]


# --- The adjudication sheet --------------------------------------------------------------

#: The sheet's columns: the label as it stands (never to be edited), then the adjudication.
SHEET_COLUMNS: tuple[str, ...] = (
    "clip",
    "event_index",
    "label_kind",
    "label_start_s",
    "label_contact_s",
    "label_end_s",
    "label_product",
    "kind",
    "start_s",
    "contact_s",
    "end_s",
    "quantity",
    "sku",
    "unit",
    "name",
    "brand",
    "variant",
    "size",
    "unresolved_reason",
    "pair_id",
    "catalog_target",
)
_LABEL_COLUMNS = SHEET_COLUMNS[2:7]
_TIMES = ("start_s", "contact_s", "end_s")
_ACTION_COLUMNS = SHEET_COLUMNS[11:]
_FILL_COLUMNS = SHEET_COLUMNS[7:]
UNRESOLVED = "unresolved"
NOT_ON_LIST = "not_on_list"
#: ``label_kind`` on the one row of a clip whose labels hold no events.
NO_EVENTS = "no_events"
#: ``kind`` on that row once the adjudicator confirms nothing moved: ``actions: []``.
NO_ACTION = "no_action"


def _label_cells(labels: ClipLabels, index: int) -> dict[str, str]:
    event = labels.events[index]
    return {
        "clip": labels.clip,
        "event_index": str(index),
        "label_kind": event.kind,
        "label_start_s": repr(event.start_s),
        "label_contact_s": repr(event.contact_s),
        "label_end_s": repr(event.end_s),
        "label_product": event.product.strip(),
    }


def _no_events_cells(labels: ClipLabels) -> dict[str, str]:
    """The label columns of the one row of a clip whose labels hold no events."""
    label = dict.fromkeys(_LABEL_COLUMNS, "")
    return {"clip": labels.clip, "event_index": "", **label, "label_kind": NO_EVENTS}


def sheet_rows(clips: Sequence[ClipLabels]) -> list[dict[str, str]]:
    """One row per labelled event, in the loader's order: the label, then blanks to fill.

    A clip with no labelled events gets one row (``label_kind`` ``no_events``, no
    ``event_index``), so it too can be confirmed: kind ``no_action``, no stock moved.
    Made from the labels alone: no model output is on it.
    """
    blank = dict.fromkeys(SHEET_COLUMNS, "")
    rows: list[dict[str, str]] = []
    for labels in clips:
        if not labels.events:
            rows.append({**blank, **_no_events_cells(labels)})
        rows += [{**blank, **_label_cells(labels, index)} for index in range(len(labels.events))]
    return rows


# --- Truth v2 from a filled sheet ---------------------------------------------------------


@dataclass(frozen=True)
class Adjudication:
    """Who adjudicated, when, and the two attestations truth v2 records (never refuses on)."""

    adjudicated_by: str
    adjudicated_at: str
    blind_to_model_outputs: bool
    watched_original_video: bool


@dataclass(frozen=True)
class TruthDraft:
    """What a filled sheet makes: the v2 manifest, its disputes and the corrected labels."""

    manifest: dict[str, Any]
    #: Every adjudicated value that differs from the label (no label text).
    disputes: tuple[dict[str, Any], ...]
    #: The sheet's label lines with corrections applied (an action the labels missed
    #: added, with no hand box yet), whenever anything was disputed.
    labels_v2: tuple[dict[str, Any], ...]
    shelf_count: ShelfCount
    #: The products whose shelf counts do not reconcile.
    mismatched: tuple[str, ...] = ()


def _int(text: str, line: int, column: str) -> int:
    if not (text.isascii() and text.isdigit()):
        raise ValueError(f"line {line}: {column} must be a whole number or {UNRESOLVED!r}")
    return int(text)


def _float(text: str, line: int, column: str) -> float:
    try:
        value = float(text)
    except ValueError:
        raise ValueError(f"line {line}: {column} must be a number of seconds") from None
    if value != value or value in (float("inf"), float("-inf")):
        raise ValueError(f"line {line}: {column} must be a number of seconds")
    return value


def _action(index: int, line: int, cells: Mapping[str, str], catalog: bool) -> dict[str, Any]:
    """One take or put-back's adjudicated tuple, as truth v2 writes it."""
    quantity_cell, sku = cells["quantity"], cells["sku"]
    if not quantity_cell or not sku:
        raise ValueError(
            f"line {line}: a take or put-back needs its quantity and its SKU, each a value or "
            f"{UNRESOLVED!r}"
        )
    quantity = None if quantity_cell == UNRESOLVED else _int(quantity_cell, line, "quantity")
    if quantity is not None and quantity < 1:
        raise ValueError(f"line {line}: quantity is at least 1")
    identity = {column: cells[column] for column in ("name", "brand", "variant", "size")}
    resolved = sku != UNRESOLVED
    if not resolved:
        named = [cells["unit"], *identity.values(), cells["pair_id"], cells["catalog_target"]]
        if any(named):
            raise ValueError(
                f"line {line}: an unresolved SKU leaves unit, name, brand, variant, size, "
                "pair_id and catalog_target blank"
            )
    elif cells["unit"] not in _UNITS:
        raise ValueError(f"line {line}: unit must be one of {', '.join(_UNITS)}")
    elif not identity["name"]:
        raise ValueError(f"line {line}: a resolved SKU needs the product's name")
    unresolved = quantity is None or not resolved
    reason = cells["unresolved_reason"]
    if unresolved and reason not in _REASONS:
        raise ValueError(
            f"line {line}: an unresolved quantity or SKU needs unresolved_reason: one of "
            + ", ".join(_REASONS)
        )
    if not unresolved and reason:
        raise ValueError(f"line {line}: unresolved_reason is for an unresolved quantity or SKU")
    action: dict[str, Any] = {
        "event_index": index,
        "sku": sku if resolved else None,
        "quantity": quantity,
        "unit": cells["unit"] if resolved else None,
        "identities": [identity] if resolved else [],
        "pair_id": cells["pair_id"] or None,
        "quantity_status": "unresolved" if quantity is None else "certain",
        "identity_status": "certain" if resolved else "unresolved",
        "unresolved_reason": reason or None,
    }
    target = cells["catalog_target"]
    if target:
        if not catalog:
            raise ValueError(
                f"line {line}: catalog_target needs --room-catalog, the frozen catalog it names"
            )
        action["catalog_target"] = {"inventory_item_id": None if target == NOT_ON_LIST else target}
    return action


def shelf_count_status(
    moves: Sequence[tuple[str, str | None, int | None]],
    counts: Mapping[str, tuple[int, int]] | None,
) -> tuple[ShelfCount, tuple[str, ...]]:
    """Whether the shelf counts (start, end per SKU) agree with the adjudicated moves.

    ``moves`` are (kind, SKU, quantity); a put-back adds, a take removes. A move
    with an unresolved SKU or quantity leaves the counts unresolved.
    """
    if counts is None:
        return "not_recorded", ()
    net: Counter[str] = Counter()
    for kind, sku, quantity in moves:
        if sku is None or quantity is None:
            return "unresolved", ()
        net[sku] += quantity if kind == "putback" else -quantity
    mismatched = tuple(
        sku
        for sku in sorted(set(net) | set(counts))
        if sku not in counts or counts[sku][1] - counts[sku][0] != net[sku]
    )
    return ("mismatch" if mismatched else "reconciled"), mismatched


def _dispute(
    clip: str, index: int | None, column: str, label: object, said: object, excludes: bool
) -> dict[str, Any]:
    return {
        "clip": clip,
        "event_index": index,
        "field": column,
        "label": label,
        "adjudicated": said,
        "excludes_clip": excludes,
    }


def _corrected(
    raw: Mapping[str, Any],
    corrections: Mapping[int, tuple[str, dict[str, float]]],
    sha: str,
    missed: Sequence[Mapping[str, Any]] = (),
) -> dict[str, Any]:
    """A raw label line with the adjudicated kinds and times, and the actions the labels
    missed added as events (``missed``), naming what it supersedes."""
    line: dict[str, Any] = json.loads(json.dumps(raw))
    events = line["events"]
    # The loader orders events by start time, stably: an event's index is its place there.
    order = sorted(range(len(events)), key=lambda at: float(events[at]["start_s"]))
    for index, (kind, times) in corrections.items():
        events[order[index]].update(kind=kind, **times)
    events += [dict(event) for event in missed]
    line["supersedes"] = sha
    return line


def _check_corrected_labels(lines: Sequence[Mapping[str, Any]]) -> None:
    """``ValueError`` unless the corrected labels load as labels do, but for the hand box
    of an action the labels missed: it has none until the labeller draws it, which
    ``labels-validate`` asks for before it binds them."""
    boxed: list[dict[str, Any]] = json.loads(json.dumps(list(lines)))
    for line in boxed:
        for event in line["events"]:
            if event.get("hand_box") is None:
                event["hand_box"] = line["zone"]
    parse_labels("".join(json.dumps(line) + "\n" for line in boxed))


def _missed_event(line: int, cells: Mapping[str, str]) -> dict[str, Any]:
    """An action the labels missed, as a label event: its kind and contact time from the
    sheet, its start and end there too or else at the contact, and no product or hand box
    (the labeller draws one before ``labels-validate`` binds the corrected labels)."""
    contact = _float(cells["contact_s"], line, "contact_s")
    start = _float(cells["start_s"], line, "start_s") if cells["start_s"] else contact
    end = _float(cells["end_s"], line, "end_s") if cells["end_s"] else contact
    if not start <= contact <= end:
        raise ValueError(f"line {line}: an action needs start_s <= contact_s <= end_s")
    return {
        "kind": cells["kind"],
        "start_s": start,
        "contact_s": contact,
        "end_s": end,
        "product": "",
        "hand_box": None,
    }


def build_truth(
    rows: Sequence[Mapping[str, str]],
    *,
    labels: Mapping[str, ClipLabels],
    raw: Mapping[str, Mapping[str, Any]],
    labels_sha256: str,
    sources: Mapping[str, str],
    adjudication: Adjudication,
    counts: Mapping[str, tuple[int, int]] | None = None,
    counted_clips: Collection[str] = (),
    catalog_sha256: str | None = None,
) -> TruthDraft:
    """Truth v2 from a filled sheet (``rows`` from line 2), or ``ValueError`` naming a line.

    A clip is adjudicated once any of its events is filled in, and then every event
    needs its kind; a clip with no labelled events, once its row says ``no_action``.
    A clip is left out, with its reason, when nothing of it is filled in, when an
    adjudicated kind or a time beyond the label slack differs from the label, when a
    row with no event index names an action the labels missed, or when an event
    stays unclear. ``sources`` maps each clip to its registered recording.

    ``counts`` (start, end per SKU) span every recording of one session,
    ``counted_clips``: they settle only when exactly those clips are adjudicated.
    """
    events: dict[str, dict[int, tuple[int, dict[str, str]]]] = {}
    missed: dict[str, list[tuple[int, dict[str, str]]]] = {}
    #: Each clip with no labelled events: its row's line, and whether it says no_action.
    quiet: dict[str, tuple[int, bool]] = {}
    for line, row in enumerate(rows, 2):
        cells = {column: (row.get(column) or "").strip() for column in SHEET_COLUMNS}
        if not any(cells.values()):
            continue
        clip = cells["clip"]
        if clip not in labels:
            raise ValueError(f"line {line}: clip {clip!r} is not in --labels")
        listed = events.setdefault(clip, {})
        extra = missed.setdefault(clip, [])
        if not cells["event_index"] and cells["label_kind"] == NO_EVENTS:
            expected = _no_events_cells(labels[clip])
            if labels[clip].events or any(cells[c] != expected[c] for c in _LABEL_COLUMNS):
                raise ValueError(
                    f"line {line}: the label columns differ from --labels; make the sheet again "
                    "from these labels"
                )
            if clip in quiet:
                raise ValueError(f"line {line}: {clip}'s row is listed twice")
            if cells["kind"] not in ("", NO_ACTION) or any(cells[c] for c in _FILL_COLUMNS[1:]):
                raise ValueError(
                    f"line {line}: {clip} has no labelled events: confirm that nothing moved "
                    f"with kind {NO_ACTION!r} and nothing else, or leave the row blank"
                )
            quiet[clip] = (line, cells["kind"] == NO_ACTION)
            continue
        if not cells["event_index"]:
            extra.append((line, cells))
            continue
        index = _int(cells["event_index"], line, "event_index")
        if index >= len(labels[clip].events):
            raise ValueError(f"line {line}: {clip} has no event {index}")
        if index in listed:
            raise ValueError(f"line {line}: {clip} event {index} is listed twice")
        expected = _label_cells(labels[clip], index)
        if any(cells[column] != expected[column] for column in _LABEL_COLUMNS):
            raise ValueError(
                f"line {line}: the label columns differ from --labels; make the sheet again "
                "from these labels"
            )
        listed[index] = (line, cells)
    clips: list[dict[str, Any]] = []
    excluded: list[dict[str, str]] = []
    disputes: list[dict[str, Any]] = []
    corrected: list[dict[str, Any]] = []
    moves: list[tuple[str, str | None, int | None]] = []
    for clip, listed in events.items():
        absent = [i for i in range(len(labels[clip].events)) if i not in listed]
        if absent:
            raise ValueError(f"{clip}: the sheet has no row for event {absent[0]}")
        extra = missed[clip]
        filled = any(cells[c] for _, cells in listed.values() for c in _FILL_COLUMNS)
        line, confirmed = quiet.get(clip, (0, False))
        if confirmed and extra:
            raise ValueError(
                f"line {line}: {clip} is confirmed with {NO_ACTION!r}, but line {extra[0][0]} "
                "adds an action the labels missed: keep one"
            )
        if not filled and not confirmed and not extra:
            excluded.append({"clip": clip, "reason": "not_adjudicated"})
            corrected.append(_corrected(raw[clip], {}, labels_sha256))
            continue
        found: list[dict[str, Any]] = []
        changes: dict[int, tuple[str, dict[str, float]]] = {}
        for index, (line, cells) in sorted(listed.items()):
            event = labels[clip].events[index]
            if cells["kind"] not in EVENT_KINDS:
                raise ValueError(
                    f"line {line}: give every event of an adjudicated clip its kind: one of "
                    + ", ".join(sorted(EVENT_KINDS))
                )
            if cells["kind"] != event.kind:
                found.append(_dispute(clip, index, "kind", event.kind, cells["kind"], True))
            times = {name: float(getattr(event, name)) for name in _TIMES}
            for name in _TIMES:
                if not cells[name]:
                    continue
                value = _float(cells[name], line, name)
                if abs(value - times[name]) > 1e-9:
                    beyond = abs(value - times[name]) > TIME_TOLERANCE_S
                    found.append(_dispute(clip, index, name, times[name], value, beyond))
                times[name] = value
            if not times["start_s"] <= times["contact_s"] <= times["end_s"]:
                raise ValueError(f"line {line}: an event needs start_s <= contact_s <= end_s")
            changes[index] = (cells["kind"], times)
        added: list[dict[str, Any]] = []
        for line, cells in extra:
            if cells["kind"] not in ("take", "putback") or not cells["contact_s"]:
                raise ValueError(
                    f"line {line}: a row with no event_index is an action the labels missed: "
                    "give its kind (take or putback) and contact_s"
                )
            added.append(_missed_event(line, cells))
            said = {"kind": cells["kind"], "contact_s": added[-1]["contact_s"]}
            found.append(_dispute(clip, None, "unlabelled_action", None, said, True))
        disputes += found
        # Every clip goes into the corrected labels, an action the labels missed included
        # as a new event, so a left-out recording can be labelled and adjudicated again.
        corrected.append(_corrected(raw[clip], changes, labels_sha256, added))
        reason = (
            "unlabelled_action"
            if extra
            else "label_disputed"
            if any(dispute["excludes_clip"] for dispute in found)
            else "unclear_event"
            if any(kind == "unclear" for kind, _ in changes.values())
            else None
        )
        if reason is not None:
            excluded.append({"clip": clip, "reason": reason})
            continue
        actions: list[dict[str, Any]] = []
        for index, (line, cells) in sorted(listed.items()):
            if cells["kind"] in ("take", "putback"):
                action = _action(index, line, cells, catalog_sha256 is not None)
                actions.append(action)
                moves.append((cells["kind"], action["sku"], action["quantity"]))
            elif any(cells[column] for column in _ACTION_COLUMNS):
                raise ValueError(
                    f"line {line}: a {cells['kind']} moves no stock: leave its action columns blank"
                )
        if clip not in sources:
            raise ValueError(f"{clip}: no registered recording")
        clips.append(
            {
                "clip": clip,
                "source_sha256": sources[clip],
                "adjudicated_by": adjudication.adjudicated_by,
                "adjudicated_at": adjudication.adjudicated_at,
                "complete": True,
                "actions": actions,
                "room_catalog_sha256": catalog_sha256,
                "blind_to_model_outputs": adjudication.blind_to_model_outputs,
                "watched_original_video": adjudication.watched_original_video,
            }
        )
    status, mismatched = shelf_count_status(moves, counts)
    if counts is not None and {clip_truth["clip"] for clip_truth in clips} != set(counted_clips):
        # A counted recording left off the sheet, blank or excluded moved stock unseen.
        status, mismatched = "unresolved", ()
    for clip_truth in clips:
        clip_truth["shelf_count"] = status
    manifest = {
        "version": 2,
        "labels_sha256": labels_sha256,
        "clips": clips,
        "excluded": excluded,
    }
    return TruthDraft(
        manifest, tuple(disputes), tuple(corrected) if disputes else (), status, mismatched
    )


class ShelfCountRow(_Strict):
    sku: str = Field(min_length=1, max_length=120)
    start: int = Field(ge=0)
    end: int = Field(ge=0)


class ShelfCounts(_Strict):
    """A session's physical counts per SKU, at the start and the end of the recordings."""

    format: Literal["cv-shelf-counts-v1"]
    counts: list[ShelfCountRow]

    @field_validator("counts")
    @classmethod
    def one_row_per_sku(cls, value: list[ShelfCountRow]) -> list[ShelfCountRow]:
        if len({row.sku for row in value}) != len(value):
            raise ValueError("lists a SKU twice")
        return value


# --- Verifying and forgetting ---------------------------------------------------------------


def file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def verify_registry(root: Path, registry: Registry, *, today: date) -> list[str]:
    """Every problem with the data root: a missing or changed file, a lapsed retention."""
    problems: list[str] = []
    for name, session in sorted(registry.sessions.items()):
        record = root / "sessions" / name / "session.json"
        if not record.is_file():
            problems.append(f"{name}: sessions/{name}/session.json is missing")
        elif file_sha256(record) != session.entry.session_sha256:
            problems.append(f"{name}: session.json's sha256 is not the registered one")
        for source in session.entry.sources:
            link = root / "sources" / name / source.name
            if not link.is_file():
                problems.append(f"{name}: sources/{name}/{source.name} is missing")
            elif file_sha256(link) != source.sha256:
                problems.append(f"{name}: {source.name}'s sha256 is not the registered one")
        if session.consent.retention < today:
            problems.append(
                f"{name}: retention_until {session.consent.retention_until} has passed: forget "
                "the session, or record consent that extends it"
            )
    for name, seal in sorted(registry.seals.items()):
        for what, ref in (
            ("labels", seal.labels),
            ("truth", seal.truth),
            ("room catalog", seal.room_catalog),
        ):
            sealed = root / ref.path
            if not sealed.is_file():
                problems.append(f"{name}: the sealed {what} {ref.path} is missing")
            elif file_sha256(sealed) != ref.sha256:
                problems.append(f"{name}: the sealed {what} {ref.path} has changed (sha256)")
    for name, entry in sorted(registry.forgotten.items()):
        tombstone = root / "tombstones" / f"{name}.json"
        if not tombstone.is_file() or file_sha256(tombstone) != entry.tombstone_sha256:
            problems.append(f"{name}: forgotten, but its tombstone is missing or changed")
    return problems


def forgotten_recordings(root: Path, registry: Registry) -> dict[str, str]:
    """Each forgotten recording's sha256, with the session it was forgotten from, read
    from the tombstones the registry vouches for. A forgotten recording is never
    registered again: under a new name, a withdrawn session would be read again, and an
    exposed holdout would start a second sealed lifecycle. ``ValueError`` when a
    tombstone is missing or changed, since only it says which recordings went."""
    forgotten: dict[str, str] = {}
    for name, entry in sorted(registry.forgotten.items()):
        tombstone = root / "tombstones" / f"{name}.json"
        record: Any = None
        if tombstone.is_file() and file_sha256(tombstone) == entry.tombstone_sha256:
            record = _strict_json(tombstone.read_text(encoding="utf-8"))
        if not isinstance(record, dict) or not isinstance(record.get("source_sha256"), list):
            raise ValueError(
                f"tombstones/{name}.json is missing or changed, so nothing can tell which "
                "recordings were forgotten: restore it (verify names it) before registering"
            )
        forgotten.update(dict.fromkeys(record["source_sha256"], name))
    return forgotten


#: Data-root folders forget never touches: the plan, the spend ledger, the tombstones,
#: and every session's own folders but the forgotten one's.
_KEPT = ("plan", "budget", "tombstones", "sources", "sessions")
#: Recordings, pictures and sound: the only files forget does not read for names, since
#: their bytes are media, not text (one named after a clip is still found by its name).
#: Every other file is read, whatever its suffix: a run log, a page, a script or a
#: receipt staged as ``.unrecorded`` can name a clip as well as a ``.json`` can.
_MEDIA = frozenset(
    {
        ".mp4",
        ".m4v",
        ".mov",
        ".mkv",
        ".avi",
        ".webm",
        ".h264",
        ".h265",
        ".jpg",
        ".jpeg",
        ".png",
        ".gif",
        ".bmp",
        ".webp",
        ".tif",
        ".tiff",
        ".heic",
        ".wav",
        ".mp3",
        ".m4a",
        ".aac",
    }
)
#: A whole word in a text file: a clip or recording name, a hash, a name in a path.
_WORD = re.compile(r"[A-Za-z0-9._-]+")


def _claims(registry: Registry) -> dict[str, frozenset[str]]:
    """Each registered clip name, recording name and stem, and recording hash, with the
    sessions that hold it."""
    claims: dict[str, set[str]] = {}
    for session in registry.sessions.values():
        for source in session.entry.sources:
            for word in (source.clip, source.name, Path(source.name).stem, source.sha256):
                claims.setdefault(word, set()).add(session.name)
    return {word: frozenset(owners) for word, owners in claims.items()}


def _claimants(name: str, claims: Mapping[str, frozenset[str]]) -> frozenset[str]:
    """The sessions holding ``name``: the longest registered word it is, or begins with
    before a dot (``<clip>.json``, ``<clip>.every-0.2s.json``). Never a word that only
    appears inside it: ``clip-1`` is not in ``clip-10``, nor ``cab.001`` in ``two-cab.001``."""
    end = len(name)
    while end > 0:
        owners = claims.get(name[:end])
        if owners is not None:
            return owners
        end = name.rfind(".", 0, end)
    return frozenset()


def _file_text(data: bytes) -> str:
    """A file's text as forget reads it: UTF-16 when it starts with that byte-order mark
    (Windows PowerShell 5.1's ``>`` and ``Tee-Object`` write it), otherwise UTF-8, with
    undecodable bytes replaced either way."""
    if data.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)):
        return data.decode("utf-16", errors="replace")
    return data.decode("utf-8", errors="replace")


def _scanned(parts: tuple[str, ...]) -> bool:
    """A path's parts below the data root: a file forget looks inside."""
    return len(parts) > 1 and parts[0] not in _KEPT


def forget_scans(root: Path, path: Path) -> bool:
    """Whether ``forget`` would find a session's clips in ``path``: a file below one of
    the data root's folders, other than the ones it never touches (``_KEPT``). Private
    outputs that name clips belong there."""
    try:
        parts = path.resolve().relative_to(root.resolve()).parts
    except ValueError:
        return False
    return _scanned(parts)


def forget_targets(root: Path, registry: Registry, session: RegisteredSession) -> list[Path]:
    """Every file in the data root that holds the session: its links and folder, and any
    file named after one of its clips or recordings, or naming one (or a recording's
    hash) as a whole word. Every file but media (``_MEDIA``) is read for them, as UTF-8
    or as UTF-16 by its byte-order mark (``_file_text``). Another session's folders are
    never touched."""
    entry = session.entry
    claims = _claims(registry)
    # A name a word can never be (a space in it) is looked for between word boundaries.
    odd = [
        re.compile(rf"(?<![A-Za-z0-9._-]){re.escape(word)}(?![A-Za-z0-9_-])")
        for word, owners in claims.items()
        if entry.session in owners and not _WORD.fullmatch(word)
    ]
    own = (root / "sources" / entry.session, root / "sessions" / entry.session)
    found = {path for folder in own if folder.is_dir() for path in folder.rglob("*")}
    for path in root.rglob("*"):
        if path in found or not _scanned(path.relative_to(root).parts) or not path.is_file():
            continue
        if entry.session in _claimants(path.name, claims):
            found.add(path)
        elif path.suffix.lower() not in _MEDIA:
            text = _file_text(path.read_bytes())
            words = set(_WORD.findall(text))
            if any(entry.session in _claimants(word, claims) for word in words) or any(
                pattern.search(text) for pattern in odd
            ):
                found.add(path)
    return sorted(path for path in found if path.is_file())


# --- The command line -----------------------------------------------------------------------


def _root(parser: argparse.ArgumentParser, registry: Path) -> Path:
    """The data root: the registry's folder, never inside a git checkout."""
    try:
        refuse_inside_git(registry)
    except ValueError as error:
        parser.error(f"--registry: {error}")
    return registry.resolve().parent


def _registry(parser: argparse.ArgumentParser, path: Path, *, missing_ok: bool = False) -> Registry:
    try:
        return load_registry(path, missing_ok=missing_ok)
    except (OSError, ValueError) as error:
        parser.error(f"--registry: {_said(error)}")


def _model[M: BaseModel](
    parser: argparse.ArgumentParser, model: type[M], path: Path, flag: str
) -> M:
    try:
        return model.model_validate(_strict_json(path.read_text(encoding="utf-8")))
    except (OSError, ValueError) as error:
        parser.error(f"{flag} {path.name}: {_said(error)}")


def _inside(parser: argparse.ArgumentParser, root: Path, path: Path, flag: str) -> Path:
    """``path`` resolved: inside the data root (where forget finds it), outside git."""
    try:
        refuse_inside_git(path)
    except ValueError as error:
        parser.error(f"{flag}: {error}")
    resolved = path.resolve()
    if not resolved.is_relative_to(root):
        parser.error(f"{flag}: {path} belongs inside the data root ({root}), where forget finds it")
    return resolved


#: How long a registry write waits for another command's write to finish.
LOCK_WAIT_S = 10.0


@contextmanager
def _registry_lock(path: Path) -> Iterator[None]:
    """Held while a command re-reads the registry and writes to it, so two writers
    never each append a step that made sense only alone (a run's close after a close
    by hand). The lock is a file beside the registry; one a killed command left is
    named in the refusal."""
    lock = path.with_name(path.name + ".lock")
    deadline = time.monotonic() + LOCK_WAIT_S
    while True:
        try:
            os.close(os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY))
            break
        except FileExistsError:
            if time.monotonic() >= deadline:
                raise OSError(
                    f"{lock.name} is held: another command is writing the registry (if none "
                    f"is, a killed one left it behind: delete {lock.name})"
                ) from None
            time.sleep(0.05)
    try:
        yield
    finally:
        lock.unlink(missing_ok=True)


def _append(path: Path, entry: _Entry) -> None:
    """Append ``entry`` under the registry's lock, once the registry with it still loads:
    a step that breaks a lifecycle (a second close, a run after its entry closed,
    labels after a seal) raises ``ValueError`` and writes nothing."""
    with _registry_lock(path):
        _append_locked(path, entry)


def _append_locked(path: Path, entry: _Entry) -> None:
    line = json.dumps(entry.model_dump(mode="json"), ensure_ascii=False) + "\n"
    data = path.read_bytes() if path.exists() else b""
    if data and not data.endswith(b"\n"):
        line = "\n" + line
    parse_registry(data + line.encode("utf-8"), path)
    with path.open("a", encoding="utf-8") as registry:
        registry.write(line)


def _labels(
    parser: argparse.ArgumentParser, path: Path
) -> tuple[str, list[ClipLabels], dict[str, Any]]:
    """A labels file's sha256, its clips, and each clip's raw line."""
    try:
        data = path.read_bytes()
        text = data.decode("utf-8")
        clips = parse_labels(text)
    except (OSError, ValueError) as error:
        parser.error(f"--labels {path.name}: {_said(error)}")
    raw = {line["clip"]: line for line in map(json.loads, filter(str.strip, text.splitlines()))}
    return hashlib.sha256(data).hexdigest(), clips, raw


def _recordings(
    parser: argparse.ArgumentParser, footage: Path, labels: list[ClipLabels] | None
) -> list[tuple[str, Path]]:
    """(clip, recording) for each labelled clip, or each recording when there are no labels."""
    if labels is None:
        videos = sorted(
            path
            for path in footage.glob("*")
            if path.suffix.lower() == ".mp4" and "(" not in path.name
        )
        if not videos:
            parser.error(f"--footage: no recordings in {footage}")
        return [(video.stem, video) for video in videos]
    found = [(clip.clip, recording_for(footage, clip.clip)) for clip in labels]
    missing = [clip for clip, video in found if video is None]
    if missing:
        more = f" and {len(missing) - 5} more" if len(missing) > 5 else ""
        parser.error(f"--footage: no recording for {', '.join(missing[:5])}{more} in {footage}")
    pairs = [(clip, video) for clip, video in found if video is not None]
    if len({video for _, video in pairs}) != len(pairs):
        parser.error("--footage: two labelled clips name the same recording")
    return pairs


def _check_exclusions(
    parser: argparse.ArgumentParser, consent: Consent, names: Collection[str]
) -> None:
    """Refuse an exclusion that names none of the session's recordings: it would leave
    out nothing, and that recording would pass the consent check."""
    unknown = [name for name in consent.excluded_sources if name not in names]
    if unknown:
        parser.error(
            f"excluded_sources names {unknown[0]!r}, which is not one of the session's "
            "recordings: give each recording's name exactly"
        )


def _check_two_person_actors(
    parser: argparse.ArgumentParser, root: Path, spec: SessionSpec
) -> None:
    """Refuse a scripted session with two-person blocks whose spec names one person.

    Checked at registration, where it can still be fixed: a registered session is
    never registered again, and both people must have agreed before recording (D12).
    """
    path = root / "protocols" / spec.session / "trial_plan.json"
    if not path.is_file():
        return
    try:
        plan = TrialPlan.model_validate_json(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        parser.error(f"protocols/{spec.session}/trial_plan.json cannot be read: {_said(error)}")
    if len(set(spec.actors)) < 2 and any(block.category == "two_person" for block in plan.blocks):
        parser.error(
            f"protocols/{spec.session}/trial_plan.json has two-person blocks, but the spec "
            "names one actor: add the second person's pseudonym to actors"
        )


def _register(parser: argparse.ArgumentParser, args: argparse.Namespace) -> int:
    root = _root(parser, args.registry)
    registry = _registry(parser, args.registry, missing_ok=True)
    spec = _model(parser, SessionSpec, args.spec, "--spec")
    name = spec.session
    if name in registry.sessions or name in registry.forgotten:
        parser.error(f"session {name} is already registered (or was forgotten): never twice")
    _check_two_person_actors(parser, root, spec)
    try:
        forgotten = forgotten_recordings(root, registry)
    except (OSError, ValueError) as error:
        parser.error(f"cannot register {name}: {_said(error)}")
    labelled: dict[str, ClipLabels] = {}
    labels_sha256 = None
    if args.labels is not None:
        labels_sha256, clips, _ = _labels(parser, args.labels)
        labelled = {clip.clip: clip for clip in clips}
    pairs = _recordings(parser, args.footage, list(labelled.values()) if args.labels else None)
    for prefix in spec.exposed:
        if not any(video.name.startswith(prefix) for _, video in pairs):
            parser.error(f"exposed prefix {prefix!r} matches no recording")
    _check_exclusions(parser, spec.consent, [video.name for _, video in pairs])
    if spec.installation is not None and spec.installation.first_day > datetime.now(UTC).date():
        parser.error(
            f"installation {spec.installation.name} says it was recorded from "
            f"{spec.installation.recorded_from}, after today: give the first day a recording "
            "was made"
        )
    sources: list[Source] = []
    for clip, video in pairs:
        sha256 = file_sha256(video)
        if (owner := registry.source(sha256)) is not None:
            parser.error(f"{video.name} is already registered in session {owner[0].name}")
        if (gone := forgotten.get(sha256)) is not None:
            parser.error(
                f"{video.name} was forgotten with session {gone} (tombstones/{gone}.json): a "
                "forgotten recording is never registered again"
            )
        if (owner := registry.source_for_clip(clip)) is not None:
            parser.error(
                f"{clip}: a clip of that name is already registered in session {owner[0].name}"
            )
        exposed = any(video.name.startswith(prefix) for prefix in spec.exposed)
        split = "regression-exposed" if exposed else spec.split
        if args.labels is not None and split == "holdout":
            parser.error(
                f"{clip}: a holdout recording nobody has viewed is registered without --labels: "
                "labels come after registration (labels-template, then labels-validate), and "
                "it is sealed only on labels that check bound"
            )
        if clip in labelled and (labelled[clip].split == "holdout") != (split != "dev"):
            parser.error(
                f"{clip}: the labels call it {labelled[clip].split}, but it would be registered "
                f"{split}. The evaluators take a clip's exposure from its labels (split "
                "holdout: already viewed), so the two must agree: list a viewed former holdout "
                "in exposed, and label every recording listed there split holdout"
            )
        sources.append(
            Source(
                name=video.name, clip=clip, sha256=sha256, bytes=video.stat().st_size, split=split
            )
        )
    if len({source.sha256 for source in sources}) != len(sources):
        parser.error("--footage: two recordings are the same file")
    if len({source.clip for source in sources}) != len(sources):
        parser.error("--footage: two recordings are the same clip")
    folders = (root / "sources" / name, root / "sessions" / name)
    if any(folder.exists() for folder in folders):
        parser.error(f"sources/{name} or sessions/{name} already exists in the data root")
    registered_at = _now()
    labels_ref = LabelsRef(name=args.labels.name, sha256=labels_sha256) if labels_sha256 else None
    session = Session(
        format=SESSION_FORMAT,
        registered_at=registered_at,
        spec=spec,
        labels=labels_ref,
        sources=sources,
    )
    # A spec that names no installation is written as given, without the key.
    unset = {"spec": {"installation"}} if spec.installation is None else None
    text = _json_text(session.model_dump(mode="json", exclude=unset))
    entry = SessionEntry(
        record="session",
        session=name,
        session_sha256=hashlib.sha256(text.encode("utf-8")).hexdigest(),
        registered_at=registered_at,
        group=spec.group,
        split=spec.split,
        labels_sha256=labels_sha256,
        sources=sources,
        consent=spec.consent,
        origin=str(args.footage.resolve()),
    )
    created: list[Path] = []
    try:
        folders[0].mkdir(parents=True)
        for source, (_, video) in zip(sources, pairs, strict=True):
            os.link(video, folders[0] / source.name)
            created.append(folders[0] / source.name)
        folders[1].mkdir(parents=True)
        _write_read_only(folders[1] / "session.json", text, created)
        _append(args.registry, entry)
    except (OSError, ValueError) as error:
        stuck = _unwrite(created)
        for folder in folders:
            if folder.is_dir() and not any(folder.iterdir()):
                folder.rmdir()
        parser.error(
            f"cannot register {name} ({error}); nothing registered"
            + (f", but remove {', '.join(stuck)} by hand" if stuck else "")
        )
    splits = Counter(source.split for source in sources)
    print(
        f"Registered {name}: {len(sources)} recordings linked into sources/{name}/ ("
        + ", ".join(f"{count} {split}" for split, count in sorted(splits.items()))
        + f"); allowed uses {', '.join(spec.consent.allowed_uses)}; consent_ref "
        f"{spec.consent.consent_ref or 'none'}"
    )
    return 0


def _consent(parser: argparse.ArgumentParser, args: argparse.Namespace) -> int:
    _root(parser, args.registry)
    registry = _registry(parser, args.registry)
    if args.session not in registry.sessions:
        parser.error(f"session {args.session} is not registered")
    consent = _model(parser, Consent, args.consent, "--consent")
    names = [source.name for source in registry.sessions[args.session].entry.sources]
    _check_exclusions(parser, consent, names)
    entry = ConsentEntry(
        record="consent", session=args.session, recorded_at=_now(), consent=consent
    )
    try:
        _append(args.registry, entry)
    except (OSError, ValueError) as error:
        parser.error(f"--registry cannot be appended to: {_said(error)}")
    print(
        f"Consent recorded for {args.session}: allowed uses {', '.join(consent.allowed_uses)}; "
        f"consent_ref {consent.consent_ref or 'none'}; people in frame confirmed: "
        f"{'yes' if consent.people_in_frame_confirmed else 'no'}; retention until "
        f"{consent.retention_until}"
    )
    return 0


def _verify(parser: argparse.ArgumentParser, args: argparse.Namespace) -> int:
    root = _root(parser, args.registry)
    registry = _registry(parser, args.registry)
    problems = verify_registry(root, registry, today=datetime.now(UTC).date())
    for problem in problems:
        print(problem)
    recordings = sum(len(session.entry.sources) for session in registry.sessions.values())
    print(
        f"{len(registry.sessions)} sessions, {recordings} recordings, {len(registry.forgotten)} "
        f"forgotten: {len(problems)} problem{'' if len(problems) == 1 else 's'}"
    )
    return 1 if problems else 0


_NOTHING_DELETED: dict[str, Any] = {
    "deleted_files": 0,
    "deleted_sha256": [],
    "other_names_remaining": 0,
}


def _deleted_before(parser: argparse.ArgumentParser, path: Path) -> dict[str, Any]:
    """What an earlier forget of the session deleted before a file would not delete."""
    if not path.exists():
        return dict(_NOTHING_DELETED)
    try:
        record = _strict_json(path.read_text(encoding="utf-8"))
        return {key: record[key] for key in _NOTHING_DELETED}
    except (OSError, ValueError, KeyError, TypeError) as error:
        parser.error(f"tombstones/{path.name}: {_said(error)}")


def _forget(parser: argparse.ArgumentParser, args: argparse.Namespace) -> int:
    root = _root(parser, args.registry)
    registry = _registry(parser, args.registry)
    session = registry.sessions.get(args.session)
    if session is None:
        parser.error(f"session {args.session} is not registered")
    name = session.name
    targets = forget_targets(root, registry, session)
    links = [root / "sources" / name / source.name for source in session.entry.sources]
    elsewhere = sum(link.is_file() and os.stat(link).st_nlink > 1 for link in links)
    tombstone_path = root / "tombstones" / f"{name}.json"
    if tombstone_path.exists():
        parser.error(f"tombstones/{name}.json already exists")
    partial_path = root / "tombstones" / f"{name}.partial.json"
    earlier = _deleted_before(parser, partial_path)
    remaining = max(elsewhere, earlier["other_names_remaining"])
    outside = (
        f"{remaining} recordings still have other names outside the data root (registered from "
        f"{session.entry.origin}): delete them there to finish forgetting the session"
    )
    if not args.yes:
        print(f"forget {name} (dry run): {len(targets)} files in the data root would be deleted:")
        for path in targets:
            print(f"  {path.relative_to(root).as_posix()}")
        if earlier["deleted_files"]:
            print(f"An earlier forget already deleted {earlier['deleted_files']} files.")
        if remaining:
            print(outside)
        print("Nothing deleted. Run again with --yes to delete them.")
        return 0
    forgotten_at = _now()
    # Hashed before anything goes, so the tombstone lists whatever is deleted.
    hashes = {path: file_sha256(path) for path in targets}
    deleted: list[Path] = []
    stuck: list[str] = []
    for path in targets:
        try:
            os.chmod(path, 0o600)
            path.unlink()
        except OSError:
            stuck.append(path.relative_to(root).as_posix())
        else:
            deleted.append(path)
    # Folders it emptied go too, but never the data root's own (sources/, runs/, ...).
    for folder in sorted(
        {path.parent for path in targets}, key=lambda p: len(p.parts), reverse=True
    ):
        while folder.parent != root and folder.is_dir() and not any(folder.iterdir()):
            folder.rmdir()
            folder = folder.parent
    went = {
        "deleted_files": earlier["deleted_files"] + len(deleted),
        "deleted_sha256": sorted([*earlier["deleted_sha256"], *(hashes[p] for p in deleted)]),
        "other_names_remaining": remaining,
    }
    if stuck:
        record = {"format": TOMBSTONE_PARTIAL_FORMAT, "session": name, **went}
        try:
            partial_path.parent.mkdir(exist_ok=True)
            partial_path.write_text(_json_text(record), encoding="utf-8")
            note = f"tombstones/{partial_path.name} keeps the hashes of what was deleted"
        except OSError as error:
            note = f"tombstones/{partial_path.name} could not be written ({error})"
        print(
            f"forget {name}: deleted {len(deleted)} of {len(targets)} files, but these would not "
            f"delete: {', '.join(stuck)}. The session stays registered, and {note}. Free those "
            "files and run forget again."
        )
        return 1
    tombstone = {
        "format": TOMBSTONE_FORMAT,
        "session": name,
        "forgotten_at": forgotten_at,
        "source_sha256": sorted(source.sha256 for source in session.entry.sources),
        **went,
    }
    text = _json_text(tombstone)
    tombstone_path.parent.mkdir(exist_ok=True)
    _write_read_only(tombstone_path, text, [])
    entry = ForgottenEntry(
        record="forgotten",
        session=name,
        forgotten_at=forgotten_at,
        tombstone_sha256=hashlib.sha256(text.encode("utf-8")).hexdigest(),
    )
    # Rewritten under the lock, so no step another command appends meanwhile is lost.
    with _registry_lock(args.registry):
        kept = [
            line
            for line in args.registry.read_text(encoding="utf-8").splitlines()
            if line.strip() and json.loads(line)["session"] != name
        ]
        kept.append(json.dumps(entry.model_dump(mode="json"), ensure_ascii=False))
        partial = args.registry.with_name(args.registry.name + ".partial")
        partial.write_text("\n".join(kept) + "\n", encoding="utf-8")
        partial.replace(args.registry)
    partial_path.unlink(missing_ok=True)
    print(
        f"Forgot {name}: deleted {went['deleted_files']} files; tombstones/{name}.json lists "
        "their hashes."
    )
    if remaining:
        print(outside)
    return 0


def _selected(
    parser: argparse.ArgumentParser, registry: Registry, labels_sha256: str, clips: list[ClipLabels]
) -> dict[str, str]:
    """Each selected clip's registered recording sha256; refused unless every clip's session
    is registered with these labels (or has them bound) and is not sealed: a sealed
    session's adjudication is done."""
    unregistered = [clip.clip for clip in clips if registry.source_for_clip(clip.clip) is None]
    if unregistered:
        parser.error(
            f"{len(unregistered)} selected clips ({unregistered[0]}, ...) belong to no registered "
            "session: register the session (dataset_registry register) before anyone "
            "adjudicates it, so its split is fixed first"
        )
    sources: dict[str, str] = {}
    for clip in clips:
        found = registry.source_for_clip(clip.clip)
        assert found is not None
        session, source = found
        if session.name in registry.seals:
            parser.error(f"{clip.clip}: session {session.name} is sealed: its truth is fixed")
        bound = registry.bound_labels.get(session.name)
        if bound != labels_sha256:
            parser.error(
                f"{clip.clip}: session {session.name} was registered with other labels "
                f"(sha256 {bound}); a scripted session's labels are bound by labels-validate"
            )
        sources[clip.clip] = source.sha256
    return sources


def _sheet(parser: argparse.ArgumentParser, args: argparse.Namespace) -> int:
    root = _root(parser, args.registry)
    registry = _registry(parser, args.registry)
    out = _inside(parser, root, args.out, "--out")
    if out.suffix != ".csv" or out.exists():
        parser.error("--out is a new .csv file; a sheet is never overwritten")
    labels_sha256, every, _ = _labels(parser, args.labels)
    clips = select_clips(every, args.clips, args.split)
    if not clips:
        parser.error("no clips match the selected labels/split/prefixes")
    refusal = exposed_holdout_refusal(clips)
    if refusal is not None and not args.allow_exposed_holdout:
        parser.error(refusal)
    _selected(parser, registry, labels_sha256, clips)
    text = io.StringIO()
    writer = csv.DictWriter(text, fieldnames=SHEET_COLUMNS, lineterminator="\n")
    writer.writeheader()
    writer.writerows(sheet_rows(clips))
    try:
        out.parent.mkdir(parents=True, exist_ok=True)
        with out.open("x", encoding="utf-8", newline="") as sheet:
            sheet.write(text.getvalue())
    except OSError as error:
        parser.error(f"--out cannot be written: {error}")
    actions = sum(e.kind in ("take", "putback") for clip in clips for e in clip.events)
    events = sum(len(clip.events) for clip in clips)
    quiet = sum(not clip.events for clip in clips)
    print(
        f"Sheet {out.name}: {len(clips)} clips, {actions} takes and put-backs, "
        f"{events - actions} other events, {quiet} clips with no labelled events; from the "
        f"labels alone (sha256 {labels_sha256}). Fill kind for every event of a clip you "
        f"adjudicate ({NO_ACTION!r} on the row of a clip with no labelled events once nothing "
        f"moved), and quantity and SKU for each take or put-back ({UNRESOLVED!r} with a reason "
        "when it cannot be settled)."
    )
    return 0


def _yes(value: str) -> bool:
    return value == "yes"


def _truth(parser: argparse.ArgumentParser, args: argparse.Namespace) -> int:
    root = _root(parser, args.registry)
    registry = _registry(parser, args.registry)
    out = _inside(parser, root, args.out or args.sheet.parent, "--out")
    paths = [out / "truth.json", out / "disputes.jsonl", out / "labels.v2.jsonl"]
    if any(path.exists() for path in paths):
        parser.error(f"{out.name} already holds truth; write a new adjudication's to a new --out")
    labels_sha256, every, raw = _labels(parser, args.labels)
    try:
        # utf-8-sig: a sheet saved from Excel as "CSV UTF-8" starts with a byte-order mark.
        with args.sheet.open(encoding="utf-8-sig", newline="") as sheet:
            reader = csv.DictReader(sheet)
            rows = list(reader)
            header = tuple(reader.fieldnames or ())
    except (OSError, UnicodeDecodeError, csv.Error) as error:
        parser.error(f"--sheet: {error}")
    if header != SHEET_COLUMNS:
        parser.error("--sheet: its columns are not the sheet's (dataset_registry sheet)")
    labelled = {clip.clip: clip for clip in every}
    named = [
        labelled[c] for c in dict.fromkeys(row.get("clip") or "" for row in rows) if c in labelled
    ]
    sources = _selected(parser, registry, labels_sha256, named)
    catalog: FrozenRoomCatalog | None = None
    if args.room_catalog is not None:
        try:
            catalog = load_room_catalog(args.room_catalog)
        except (OSError, ValueError) as error:
            parser.error(f"--room-catalog: {_said(error)}")
    counts = None
    counted: frozenset[str] = frozenset()
    if args.shelf_counts is not None:
        recorded = _model(parser, ShelfCounts, args.shelf_counts, "--shelf-counts")
        counts = {row.sku: (row.start, row.end) for row in recorded.counts}
        # The counts span every recording of one session; a sheet across two settles none.
        sessions = {
            owner[0].name
            for clip in sources
            if (owner := registry.source_for_clip(clip)) is not None
        }
        if len(sessions) == 1:
            [session] = sessions
            counted = frozenset(s.clip for s in registry.sessions[session].entry.sources)
    adjudication = Adjudication(
        args.adjudicator,
        _now(),
        _yes(args.blind_to_model_outputs),
        _yes(args.watched_original_video),
    )
    try:
        draft = build_truth(
            rows,
            labels=labelled,
            raw=raw,
            labels_sha256=labels_sha256,
            sources=sources,
            adjudication=adjudication,
            counts=counts,
            counted_clips=counted,
            catalog_sha256=catalog.sha256 if catalog else None,
        )
        text = _json_text(draft.manifest)
        # The manifest as scoring reads it: every truth v2 rule, before anything is written.
        truth = parse_exact_truth(text, labels_sha256, every)
        if catalog is not None:
            for clip_truth in truth.values():
                validate_catalog_truth(clip_truth, catalog)
        corrected = "".join(json.dumps(line, ensure_ascii=False) + "\n" for line in draft.labels_v2)
        _check_corrected_labels(draft.labels_v2)
    except ValueError as error:
        parser.error(f"--sheet: {_said(error)}")
    texts = {
        paths[0]: text,
        paths[1]: "".join(json.dumps(item) + "\n" for item in draft.disputes),
    }
    if draft.labels_v2:
        texts[paths[2]] = corrected
    created: list[Path] = []
    try:
        out.mkdir(parents=True, exist_ok=True)
        for path, body in texts.items():
            _write_read_only(path, body, created)
    except OSError as error:
        stuck = _unwrite(created)
        parser.error(
            f"cannot write truth ({error}); nothing written"
            + (f", but remove {', '.join(stuck)} by hand" if stuck else "")
        )
    reasons = Counter(item.reason for item in truth.excluded)
    actions = [action for clip_truth in truth.values() for action in clip_truth.actions]
    print(
        f"Truth v2 {paths[0].name}: sha256 {hashlib.sha256(text.encode('utf-8')).hexdigest()}; "
        f"{len(truth)} clips adjudicated by {args.adjudicator}, {len(actions)} takes and "
        f"put-backs ({sum(a.unresolved for a in actions)} with something unresolved); "
        f"{len(truth.excluded)} clips excluded"
        + (
            " (" + ", ".join(f"{n} {why}" for why, n in sorted(reasons.items())) + ")"
            if reasons
            else ""
        )
        + f"; {len(draft.disputes)} disputes"
    )
    print(
        f"Recorded caveats: blind to model outputs: {args.blind_to_model_outputs}; watched the "
        f"original video: {args.watched_original_video}; shelf counts: {draft.shelf_count}"
    )
    if counts is not None and draft.shelf_count == "unresolved":
        print(
            "Shelf counts stay unresolved: they settle only when every recording of one session "
            "is adjudicated, none excluded, with every quantity and SKU resolved"
        )
    if draft.shelf_count == "mismatch":
        count = len(draft.mismatched)
        print(
            f"Warning: shelf counts do not reconcile for {count} product{'' if count == 1 else 's'}"
            "; recorded as a caveat, not refused"
        )
    return 0


def seal_refusals(
    session: RegisteredSession,
    clips: Sequence[ClipLabels],
    truth: ExactTruth,
    catalog: FrozenRoomCatalog,
) -> list[str]:
    """Why a holdout may not be sealed on these labels, truth and catalog.

    The labels must be exactly its recordings, every line naming the session and
    split holdout. The truth must be human-adjudicated (version 2), adjudicate at
    least one recording and at least one take or put-back, and decide every
    recording: adjudicated, or excluded for a reason the adjudicator decided
    (disputed, unclear, an unlabelled action), never left not adjudicated. It names
    the registered recordings and is bound to this catalog.
    """
    sources = {source.clip: source.sha256 for source in session.entry.sources}
    refusals: list[str] = []
    if {labels.clip for labels in clips} != set(sources):
        refusals.append(f"the labels are not exactly the session's {len(sources)} recordings")
    unnamed = sorted(
        labels.clip
        for labels in clips
        if labels.session != session.name or labels.split != "holdout"
    )
    if unnamed:
        refusals.append(
            f"{_first(unnamed)}: every labels line of a holdout names its session "
            f"({session.name}) and split holdout, as labels-template writes it"
        )
    if truth.version != 2:
        refusals.append("a holdout is sealed on human-adjudicated truth version 2 (truth)")
    blank = sorted(item.clip for item in truth.excluded if item.reason == "not_adjudicated")
    if blank:
        refusals.append(
            f"the truth leaves {_first(blank)} not adjudicated: a holdout is sealed only once "
            "every recording is adjudicated or excluded for a reason the adjudicator decided"
        )
    missing = sorted(set(sources) - set(truth) - {item.clip for item in truth.excluded})
    if missing:
        refusals.append(
            f"the truth does not cover {_first(missing)}: adjudicate (or exclude) every "
            "recording of the session"
        )
    if not truth:
        refusals.append(
            "the truth adjudicates no recording: a holdout sealed on it measures nothing"
        )
    elif not any(clip_truth.actions for clip_truth in truth.values()):
        refusals.append(
            "the truth adjudicates no take or put-back: a holdout sealed on it measures no "
            "stock action, and G1 sizes a holdout by its adjudicated stock actions"
        )
    for clip, clip_truth in truth.items():
        if clip in sources and clip_truth.source_sha256 != sources[clip]:
            refusals.append(f"{clip}: the truth's source_sha256 is not the registered recording")
        if clip_truth.room_catalog_sha256 is None:
            refusals.append(
                f"{clip}: the truth names no room catalog: adjudicate with truth --room-catalog, "
                "the catalog it is sealed with"
            )
            continue
        try:
            validate_catalog_truth(clip_truth, catalog)
        except ValueError as error:
            refusals.append(_said(error))
    return refusals


def ledger_line(registry: Registry, name: str) -> str:
    """A sealed session's ledger state, for ``ledger status``."""
    run = registry.ledger.get(name)
    if run is None:
        return f"{name}: sealed, no ledger entry"
    if run.state == "open":
        return f"{name}: open (run {run.run})"
    if run.state == "closed":
        return f"{name}: closed (exposed: {run.reason}) (run {run.run})"
    assert run.binding is not None
    where = f"commit {run.binding.commit[:12]}, replies {run.binding.replies}"
    if run.state == "interrupted":
        return (
            f"{name}: interrupted (run {run.run}: {run.reason}); it resumes with a missing-only "
            f"fetch at {where}"
        )
    return (
        f"{name}: running (run {run.run}, {where}); a run cut short without word resumes as an "
        "interrupted one does"
    )


def read_session(root: Path, session: RegisteredSession) -> Session:
    """A session's immutable ``sessions/<session>/session.json`` in the data root at
    ``root``, checked against its registered sha256; ``ValueError`` naming the file
    when it is missing, changed or malformed."""
    name = session.name
    try:
        data = (root / "sessions" / name / "session.json").read_bytes()
        if hashlib.sha256(data).hexdigest() != session.entry.session_sha256:
            raise ValueError("its sha256 is not the registered one")
        return Session.model_validate(_strict_json(data.decode("utf-8")))
    except (OSError, ValueError) as error:
        raise ValueError(f"sessions/{name}/session.json: {_said(error)}") from None


def _session_record(
    parser: argparse.ArgumentParser, root: Path, registry: Registry, name: str
) -> tuple[RegisteredSession, Session]:
    """The registered session and its immutable session.json, checked against its hash."""
    session = registry.sessions.get(name)
    if session is None:
        parser.error(f"session {name} is not registered")
    try:
        return session, read_session(root, session)
    except ValueError as error:
        parser.error(str(error))


def _write_csv(rows: Sequence[Mapping[str, str]], columns: Sequence[str]) -> str:
    text = io.StringIO()
    writer = csv.DictWriter(text, fieldnames=columns, lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
    return text.getvalue()


def _script(parser: argparse.ArgumentParser, args: argparse.Namespace) -> int:
    root = _root(parser, args.registry)
    registry = _registry(parser, args.registry, missing_ok=True)
    name = args.session
    if name in registry.sessions or name in registry.forgotten:
        parser.error(
            f"session {name} is already registered (or was forgotten): a session is scripted "
            "before it is recorded and registered"
        )
    folder = root / "protocols" / name
    if folder.exists():
        parser.error(f"protocols/{name}/ already exists: a session is scripted once")
    try:
        plan = build_trial_plan(name, args.protocol, args.seed)
    except ValueError as error:
        parser.error(_said(error))
    text = _json_text(plan.model_dump(mode="json"))
    created: list[Path] = []
    try:
        folder.mkdir(parents=True)
        _write_read_only(folder / "trial_plan.json", text, created)
        checklist = _write_csv(checklist_rows(plan), CHECKLIST_COLUMNS)
        _write_read_only(folder / "checklist.csv", checklist, created)
    except OSError as error:
        stuck = _unwrite(created)
        if folder.is_dir() and not any(folder.iterdir()):
            folder.rmdir()
        parser.error(
            f"cannot write the script ({error}); nothing written"
            + (f", but remove {', '.join(stuck)} by hand" if stuck else "")
        )
    trials = [trial for block in plan.blocks for trial in block.trials]
    kinds = Counter(TRIAL_TYPES[trial.code].category for trial in trials)
    moves = sum(a.kind in ("take", "putback") for trial in trials for a in trial.actions)
    minutes = sum(block.length_s for block in plan.blocks) / 60
    sha = hashlib.sha256(text.encode("utf-8")).hexdigest()
    named: tuple[tuple[Category, str], ...] = (
        ("two_person", "two-person trials"),
        ("no_withdrawal", "back-to-back trials"),
    )
    two_hands = "".join(f", {kinds[kind]} {what}" for kind, what in named if kinds[kind])
    print(
        f"Trial plan for {name} ({args.protocol}, seed {args.seed}): {len(trials)} trials, "
        f"{moves} takes and put-backs, {kinds['reach_negative']} reach negatives, "
        f"{kinds['gesture_negative']} gesture negatives{two_hands}; {len(plan.blocks)} blocks, "
        f"one recording each, {minutes:.0f} minutes. protocols/{name}/trial_plan.json sha256 "
        f"{sha}"
    )
    print(
        f'Name it in the session spec: "protocol": {{"name": "{args.protocol}", '
        f'"script_sha256": "{sha}"}}. Print protocols/{name}/checklist.csv for the operator.'
    )
    if kinds["two_person"]:
        print(
            "This plan has two-person blocks: name both people (pseudonyms) in the session "
            "spec's actors, and both must have agreed before recording (D12)."
        )
    for block_set in get_args(BlockSet):
        clips = [block.clip for block in plan.blocks if block.block_set == block_set]
        if clips:
            print(f"Block set {block_set}: {' '.join(clips)}")
    return 0


def _box_arg(parser: argparse.ArgumentParser, values: Sequence[float], flag: str) -> Box:
    """A box given as ``x y width height``, checked as the labels check theirs."""
    try:
        return _box(list(values), flag)
    except ValueError as error:
        parser.error(f"{_said(error)} (x y width height)")


def _labels_template(parser: argparse.ArgumentParser, args: argparse.Namespace) -> int:
    root = _root(parser, args.registry)
    registry = _registry(parser, args.registry)
    session, record = _session_record(parser, root, registry, args.session)
    name = session.name
    if name in registry.seals:
        parser.error(f"session {name} is sealed: its labels are fixed")
    out = _inside(parser, root, args.out, "--out")
    if out.suffix != ".jsonl" or out.exists():
        parser.error("--out is a new .jsonl file; a template is never overwritten")
    zone = _box_arg(parser, args.zone, "--zone")
    plan_path = root / "protocols" / name / "trial_plan.json"
    try:
        data = plan_path.read_bytes()
    except OSError:
        parser.error(f"protocols/{name}/trial_plan.json is missing: script the session first")
    sha = hashlib.sha256(data).hexdigest()
    if record.spec.protocol.script_sha256 != sha:
        parser.error(
            f"the session's protocol.script_sha256 is not protocols/{name}/trial_plan.json's "
            f"sha256 ({sha}): it was registered against another plan"
        )
    try:
        plan = TrialPlan.model_validate(_strict_json(data.decode("utf-8")))
    except ValueError as error:
        parser.error(f"protocols/{name}/trial_plan.json: {_said(error)}")
    try:
        # utf-8-sig: a log saved from Excel as "CSV UTF-8" starts with a byte-order mark.
        with args.operator_log.open(encoding="utf-8-sig", newline="") as sheet:
            reader = csv.DictReader(sheet)
            rows = list(reader)
            header = tuple(reader.fieldnames or ())
    except (OSError, UnicodeDecodeError, csv.Error) as error:
        parser.error(f"--operator-log: {error}")
    if header != CHECKLIST_COLUMNS:
        parser.error("--operator-log: its columns are not the checklist's (protocols/<session>/)")
    try:
        logs = parse_operator_log(plan, rows)
    except ValueError as error:
        parser.error(f"--operator-log: {_said(error)}")
    registered = {source.name for source in session.entry.sources}
    for block in plan.blocks:
        recorded = logs[block.block].clap_s is not None
        if recorded and block.file not in registered:
            parser.error(
                f"block {block.block}'s recording {block.file} is not registered: if it was "
                "never recorded, mark its clap row skipped"
            )
        if not recorded and block.file in registered:
            parser.error(
                f"block {block.block} is marked skipped, but its recording {block.file} is "
                "registered"
            )
    stray = sorted(registered - {block.file for block in plan.blocks})
    if stray:
        parser.error(f"{stray[0]} is registered, but no block of the plan records it")
    durations: dict[str, float] = {}
    for block in plan.blocks:
        if logs[block.block].clap_s is not None:
            try:
                durations[block.clip] = decoded_duration(root / "sources" / name / block.file)
            except (OSError, ValueError) as error:
                parser.error(f"{block.file}: {_said(error)}")
    split = "dev" if session.entry.split == "dev" else "holdout"
    lines = template_lines(
        plan,
        logs,
        split=split,
        setup=args.setup,
        zone=zone,
        durations=durations,
        body_visibility=args.body_visibility,
    )
    try:
        out.parent.mkdir(parents=True, exist_ok=True)
        with out.open("x", encoding="utf-8", newline="\n") as written:
            written.write("".join(json.dumps(line) + "\n" for line in lines))
    except OSError as error:
        parser.error(f"--out cannot be written: {error}")
    events = sum(len(line["events"]) for line in lines)
    distractors = sum(len(line["distractors"]) for line in lines)
    unclear = sum(event["kind"] == "unclear" for line in lines for event in line["events"])
    print(
        f"Template {out.name}: {len(lines)} clips, {events} events and {distractors} gestures "
        "from the plan and the operator's log. Every hand_box is null: watch each recording, "
        "refine the times, draw a hand box at each contact, then run labels-validate. "
        f"{unclear} events are 'unclear' (the operator logged them so): give each the kind "
        "that happened before adjudication, since truth leaves out every recording with an "
        "event still unclear."
    )
    return 0


def _labels_idle_template(parser: argparse.ArgumentParser, args: argparse.Namespace) -> int:
    root = _root(parser, args.registry)
    registry = _registry(parser, args.registry)
    session, record = _session_record(parser, root, registry, args.session)
    name = session.name
    if name in registry.seals:
        parser.error(f"session {name} is sealed: its labels are fixed")
    if record.spec.protocol.script_sha256 is not None:
        parser.error(
            f"session {name} follows a timed script (protocol.script_sha256): use labels-template"
        )
    out = _inside(parser, root, args.out, "--out")
    if out.suffix != ".jsonl" or out.exists():
        parser.error("--out is a new .jsonl file; a template is never overwritten")
    if record.spec.zone_source == "helper_saved_box" and args.helper_box is None:
        parser.error(
            "the session's zone is the Helper's saved box (zone_source helper_saved_box): pass "
            "--helper-box with the box the Helper saved"
        )
    zone = (
        _box_arg(parser, args.helper_box, "--helper-box")
        if args.helper_box is not None
        else _box_arg(parser, args.zone, "--zone")
    )
    try:
        # utf-8-sig: notes saved from Excel as "CSV UTF-8" start with a byte-order mark.
        with args.notes.open(encoding="utf-8-sig", newline="") as sheet:
            reader = csv.DictReader(sheet)
            rows = list(reader)
            header = tuple(reader.fieldnames or ())
    except (OSError, UnicodeDecodeError, csv.Error) as error:
        parser.error(f"--notes: {error}")
    if header != IDLE_NOTE_COLUMNS:
        parser.error(
            f"--notes: its columns are {', '.join(IDLE_NOTE_COLUMNS)} exactly (a time and a code)"
        )
    try:
        notes = parse_idle_notes(rows)
    except ValueError as error:
        parser.error(f"--notes: {_said(error)}")
    recordings: list[tuple[str, float]] = []
    for source in session.entry.sources:
        try:
            clip_start(source.clip)
            duration = decoded_duration(root / "sources" / name / source.name)
        except (OSError, ValueError) as error:
            parser.error(f"{source.name}: {_said(error)}")
        recordings.append((source.clip, duration))
    problem = idle_clock_problem(recordings)
    if problem is not None:
        parser.error(f"session {name}'s recordings: {problem}")
    try:
        lines = idle_template_lines(
            recordings,
            notes,
            session=name,
            split="dev" if session.entry.split == "dev" else "holdout",
            setup=args.setup,
            zone=zone,
            body_visibility=args.body_visibility,
        )
    except ValueError as error:
        parser.error(f"--notes: {_said(error)}")
    try:
        out.parent.mkdir(parents=True, exist_ok=True)
        with out.open("x", encoding="utf-8", newline="\n") as written:
            written.write("".join(json.dumps(line) + "\n" for line in lines))
    except OSError as error:
        parser.error(f"--out cannot be written: {error}")
    events = sum(len(line["events"]) for line in lines)
    distractors = sum(len(line["distractors"]) for line in lines)
    environment = sum(len(line["environment"]) for line in lines)
    hours = sum(line["duration_s"] for line in lines) / 3600
    print(
        f"Idle template {out.name}: {len(lines)} recordings, {hours:.2f} hours; {events} positive "
        f"controls, {distractors} presence windows (distractors, the operator's included), "
        f"{environment} light or infrared changes (environment, kept in idle time)."
    )
    print(
        f"{events} events still need a hand box: watch each positive control, refine its "
        "times, draw a hand box at its contact, then run labels-validate."
    )
    return 0


def _labels_validate(parser: argparse.ArgumentParser, args: argparse.Namespace) -> int:
    root = _root(parser, args.registry)
    registry = _registry(parser, args.registry)
    session, record = _session_record(parser, root, registry, args.session)
    name = session.name
    if name in registry.seals:
        parser.error(f"session {name} is sealed: its labels are fixed")
    labels = _inside(parser, root, args.labels, "--labels")
    footage = args.footage or root / "sources" / name
    try:
        data = labels.read_bytes()
        text = data.decode("utf-8")
        recordings = sorted(path.name for path in footage.iterdir() if path.is_file())
    except (OSError, UnicodeDecodeError) as error:
        parser.error(f"cannot read the labels or the recordings: {error}")
    registered = [source.clip for source in session.entry.sources]
    others = [
        source.clip
        for other in registry.sessions.values()
        if other.name != name
        for source in other.entry.sources
    ]
    durations: dict[str, float] = {}
    unreadable: list[str] = []
    for clip in registered:
        if f"{clip}.mp4" in recordings:
            try:
                durations[clip] = decoded_duration(footage / f"{clip}.mp4")
            except (OSError, ValueError) as error:
                unreadable.append(f"{clip}: {_said(error)}")
    problems = unreadable + labels_problems(
        text,
        session=name,
        split="dev" if session.entry.split == "dev" else "holdout",
        registered=registered,
        others=others,
        recordings=recordings,
        durations=durations,
        helper_box=_box_arg(parser, args.helper_box, "--helper-box") if args.helper_box else None,
        helper_box_required=record.spec.zone_source == "helper_saved_box",
        scripted=record.spec.protocol.script_sha256 is not None,
    )
    for problem in problems:
        print(problem)
    if problems:
        print(f"{len(problems)} problem{'' if len(problems) == 1 else 's'}: nothing bound")
        return 1
    sha = hashlib.sha256(data).hexdigest()
    if registry.validated_labels.get(name) != sha:
        entry = LabelsEntry(record="labels", session=name, bound_at=_now(), labels_sha256=sha)
        try:
            _append(args.registry, entry)
        except (OSError, ValueError) as error:
            parser.error(f"--registry cannot be appended to: {_said(error)}")
    clips = parse_labels(text)
    print(
        f"Labels {labels.name}: sha256 {sha}; {len(clips)} clips, "
        f"{sum(len(clip.events) for clip in clips)} events; bound to session {name}, to be "
        "adjudicated (sheet, truth) and, for a holdout, sealed"
    )
    return 0


def _seal(parser: argparse.ArgumentParser, args: argparse.Namespace) -> int:
    root = _root(parser, args.registry)
    registry = _registry(parser, args.registry)
    session = registry.sessions.get(args.session)
    if session is None:
        parser.error(f"session {args.session} is not registered")
    name = session.name
    if name in registry.seals:
        parser.error(f"session {name} is already sealed: a holdout is sealed once")
    if session.entry.split != "holdout" or any(s.split != "holdout" for s in session.entry.sources):
        parser.error(
            f"session {name} is not a holdout nobody has viewed (split holdout, nothing "
            "regression-exposed): only such a session is sealed"
        )
    flags = (
        ("--labels", args.labels),
        ("--truth", args.truth),
        ("--room-catalog", args.room_catalog),
    )
    paths = {flag: _inside(parser, root, path, flag) for flag, path in flags}
    try:
        hashes = {flag: file_sha256(path) for flag, path in paths.items()}
        if hashes["--labels"] != registry.validated_labels.get(name):
            raise ValueError(
                f"--labels is not the labels labels-validate last checked and bound to {name}"
            )
        clips = parse_labels(paths["--labels"].read_text(encoding="utf-8"))
        truth_text = paths["--truth"].read_text(encoding="utf-8")
        truth = parse_exact_truth(truth_text, hashes["--labels"], clips)
        catalog = load_room_catalog(paths["--room-catalog"])
    except (OSError, ValueError) as error:
        parser.error(_said(error))
    refusals = seal_refusals(session, clips, truth, catalog)
    if refusals:
        parser.error("; ".join(refusals))
    refs = {
        flag: FileRef(path=path.relative_to(root).as_posix(), sha256=hashes[flag])
        for flag, path in paths.items()
    }
    entry = SealedEntry(
        record="sealed",
        session=name,
        sealed_at=_now(),
        labels=refs["--labels"],
        truth=refs["--truth"],
        room_catalog=refs["--room-catalog"],
        room_catalog_contents_sha256=catalog.sha256,
    )
    try:
        _append(args.registry, entry)
    except (OSError, ValueError) as error:
        parser.error(f"--registry cannot be appended to: {_said(error)}")
    print(f"Sealed {name}; copy these hashes into its acceptance record (M21):")
    for what, ref in (("labels", entry.labels), ("truth", entry.truth)):
        print(f"  {what} {ref.path} sha256 {ref.sha256}")
    print(
        f"  room catalog {entry.room_catalog.path} sha256 {entry.room_catalog.sha256} "
        f"(contents {catalog.sha256})"
    )
    print(f"Next: dataset_registry ledger open --session {name} --run <run>.")
    return 0


def _ledger(parser: argparse.ArgumentParser, args: argparse.Namespace) -> int:
    _root(parser, args.registry)
    registry = _registry(parser, args.registry)
    if args.action == "status":
        names = [args.session] if args.session else sorted(registry.seals)
        for name in names:
            if name not in registry.seals:
                parser.error(f"session {name} is not sealed")
            print(ledger_line(registry, name))
        if not names:
            print("No sealed session.")
        return 0
    name = args.session
    if name is None:
        parser.error(f"ledger {args.action} needs --session")
    if name not in registry.seals:
        parser.error(f"session {name} is not sealed: seal it before its ledger entry opens")
    run = registry.ledger.get(name)
    try:
        if args.action == "open":
            if args.run is None:
                parser.error("ledger open needs --run, the run's id (as in runs/<run>/)")
            if run is not None:
                parser.error(
                    f"session {name} already has its one entry ({run.run}, {run.state}): a "
                    "sealed session gets one entry"
                )
            entry = LedgerEntry(
                record="ledger", session=name, run=args.run, event="open", at=_now()
            )
        else:
            if args.reason is None:
                parser.error("ledger close needs --reason: " + ", ".join(MANUAL_CLOSE_REASONS))
            if run is None:
                parser.error(f"session {name} has no ledger entry to close")
            if run.state == "closed":
                parser.error(f"session {name}'s entry is already closed")
            entry = LedgerEntry(
                record="ledger",
                session=name,
                run=run.run,
                event="closed",
                at=_now(),
                reason=args.reason,
            )
    except ValueError as error:
        parser.error(_said(error))
    try:
        _append(args.registry, entry)
    except (OSError, ValueError) as error:
        parser.error(f"--registry cannot be appended to: {_said(error)}")
    print(ledger_line(load_registry(args.registry), name))
    return 0


def _session_name(value: str) -> str:
    if not re.match(_ID, value):
        raise argparse.ArgumentTypeError("a session name: lowercase letters, digits and dashes")
    return value


def _setup_name(value: str) -> str:
    if not re.match(r"^[a-z0-9_]{1,40}$", value):
        raise argparse.ArgumentTypeError("a placement name such as close_cabinet_wall")
    return value


def _arguments() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="The private dataset registry: register sessions, record consent, verify, "
        "forget, and adjudicate truth v2. Every file lives in the data root, never in git."
    )
    commands = parser.add_subparsers(dest="command", required=True)

    def command(name: str, said: str) -> argparse.ArgumentParser:
        sub = commands.add_parser(name, help=said)
        sub.add_argument(
            "--registry",
            type=Path,
            required=True,
            help="the private registry.jsonl; its folder is the data root",
        )
        return sub

    registering = command("register", "register a session before anyone views it")
    registering.add_argument("--spec", type=Path, required=True, help="the session spec JSON")
    registering.add_argument("--footage", type=Path, required=True, help="the recordings' folder")
    registering.add_argument("--labels", type=Path, help="register one recording per clip")
    consenting = command("consent", "record consent given after registration")
    consenting.add_argument("--session", required=True)
    consenting.add_argument("--consent", type=Path, required=True, help="the consent block JSON")
    command("verify", "re-hash everything and flag lapsed retention")
    forgetting = command("forget", "delete every copy of a session in the data root")
    forgetting.add_argument("session")
    forgetting.add_argument("--yes", action="store_true", help="delete (otherwise a dry run)")
    sheeting = command("sheet", "write an adjudication sheet from the labels alone")
    sheeting.add_argument("--labels", type=Path, required=True)
    sheeting.add_argument(
        "--out", type=Path, required=True, help="<data root>/truth/<name>/sheet.csv"
    )
    sheeting.add_argument("--clips", nargs="*", help="only these clip prefixes")
    sheeting.add_argument("--split", choices=("dev", "holdout", "all"), default="dev")
    sheeting.add_argument(
        "--allow-exposed-holdout",
        action="store_true",
        help="include the labels' regression-exposed former holdout",
    )
    truthing = command("truth", "turn a filled sheet into truth v2")
    truthing.add_argument("--labels", type=Path, required=True)
    truthing.add_argument("--sheet", type=Path, required=True)
    truthing.add_argument("--out", type=Path, help="default: the sheet's folder")
    truthing.add_argument("--adjudicator", choices=ADJUDICATORS, required=True)
    truthing.add_argument("--blind-to-model-outputs", choices=("yes", "no"), required=True)
    truthing.add_argument("--watched-original-video", choices=("yes", "no"), required=True)
    truthing.add_argument("--shelf-counts", type=Path, help="cv-shelf-counts-v1 JSON")
    truthing.add_argument("--room-catalog", type=Path, help="the frozen catalog targets name")
    scripting = command("script", "write a new session's seeded, timed trial plan and checklist")
    scripting.add_argument("--session", type=_session_name, required=True)
    scripting.add_argument("--protocol", choices=PROTOCOLS, required=True)
    scripting.add_argument("--seed", type=int, required=True)
    templating = command("labels-template", "pre-fill a scripted session's labels")
    templating.add_argument("--session", type=_session_name, required=True)
    templating.add_argument(
        "--operator-log",
        type=Path,
        required=True,
        help="the session's checklist.csv with its log column filled",
    )
    templating.add_argument("--setup", type=_setup_name, required=True)
    templating.add_argument(
        "--zone", type=float, nargs=4, required=True, help="the watched area: x y width height"
    )
    templating.add_argument("--body-visibility", type=_setup_name, default="arm_or_hand_only")
    templating.add_argument("--out", type=Path, required=True, help="a new .jsonl in the data root")
    idling = command(
        "labels-idle-template", "pre-fill an unscripted overnight session's labels from its notes"
    )
    idling.add_argument("--session", type=_session_name, required=True)
    idling.add_argument("--setup", type=_setup_name, required=True)
    watched = idling.add_mutually_exclusive_group(required=True)
    watched.add_argument("--zone", type=float, nargs=4, help="the watched area: x y width height")
    watched.add_argument(
        "--helper-box", type=float, nargs=4, help="the Helper's saved watched area, when it has one"
    )
    idling.add_argument(
        "--notes",
        type=Path,
        required=True,
        help="a CSV of local_time (YYYY-MM-DD HH:MM:SS) and code, one row per note",
    )
    idling.add_argument("--body-visibility", type=_setup_name, default="none")
    idling.add_argument("--out", type=Path, required=True, help="a new .jsonl in the data root")
    validating = command("labels-validate", "check a session's labels and bind them")
    validating.add_argument("--session", type=_session_name, required=True)
    validating.add_argument("--labels", type=Path, required=True)
    validating.add_argument("--footage", type=Path, help="default: the session's sources/ folder")
    validating.add_argument(
        "--helper-box", type=float, nargs=4, help="the Helper's saved watched area, when it has one"
    )
    sealing = command("seal", "seal a holdout session on its labels, truth and catalog")
    sealing.add_argument("--session", type=_session_name, required=True)
    sealing.add_argument("--labels", type=Path, required=True)
    sealing.add_argument("--truth", type=Path, required=True)
    sealing.add_argument("--room-catalog", type=Path, required=True)
    ledgering = command("ledger", "open, close or show a sealed session's one ledger entry")
    ledgering.add_argument("action", choices=("open", "close", "status"))
    ledgering.add_argument("--session", type=_session_name)
    ledgering.add_argument("--run", help="ledger open: the run's id")
    ledgering.add_argument(
        "--reason", choices=MANUAL_CLOSE_REASONS, help="ledger close: why it is exposed"
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = _arguments()
    args = parser.parse_args(argv)
    run = {
        "register": _register,
        "consent": _consent,
        "verify": _verify,
        "forget": _forget,
        "sheet": _sheet,
        "truth": _truth,
        "script": _script,
        "labels-template": _labels_template,
        "labels-idle-template": _labels_idle_template,
        "labels-validate": _labels_validate,
        "seal": _seal,
        "ledger": _ledger,
    }[args.command]
    return run(parser, args)


if __name__ == "__main__":
    sys.exit(main())

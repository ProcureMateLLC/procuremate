"""Score Gemini on the clips the shipped helper sends, against the labelled footage.

Each labelled clip is replayed through the cloud runtime's bundled palm trigger,
an input cadence anchored to the first decoded frame, and the shipped
``CameraReachPipeline`` -- but with the cloud
clip recognizer attached and the look-back filled, frame by frame, as the camera
monitor fills it. So every reach is cut into exactly the clip the helper would
send: the production ``ClipConfig`` (2 s lead, 3 s trail, a target frame every
0.25 s, at most 32, 768 px, JPEG 80), by the helper's own ``ReachClipRecorder``
and ``encode_clip``. Each clip goes to Gemini as the request
``/api/agent/recognize`` sends, built from the committed production contract
(``scripts/clip_contract.py``). The shipped Helper always reads with the room's
product list, so a run reads with a frozen one, ``--room-catalog``, and
``--gate-facts`` says what the database's suggestion gate reads behind it (both
made by ``scripts/room_catalog.py``). ``--clip-contract`` names the contract the
played route reads: ``room-catalog-v1`` (the default) answers the counted header
422 as a route from before #953 does, so the Helper reads each clip again in v1,
as installed 0.3.15 Helpers always read; ``room-catalog-v2`` reads it counted, as
Helpers 0.3.16+ ask first, and the receipt adds each action's count and the
shelf-before comparison with the room record. ``--baseline-prompt``
reads with the no-catalog prompt instead: a comparison production never sends.
``--contract-variant NAME`` reads with a committed eval-only prompt or generation
variant (``fixtures/camera/variants/``) in production's place: its own policy id,
its own reply books and run plan, and named in the receipt.
Each request goes through the helper's own ``CloudTransport`` and
its retry policy (a failed read the route answers 502 for is sent again, a
reading outside the contract is not), and the pipeline maps what comes back onto
the reach and publishes it itself (``MovementAttribution``, ``movement_candidate``).
The harness observes actual published results, including movements a later
reading passes back to an earlier one.
One live cadence by default, 5 fps (``--cadences 0.2``); ``--cadences 0.2 0.4``
adds 2.5 fps. The dev split by default; the labels' former holdout, already
inspected, needs ``--allow-exposed-holdout``. A sealed holdout session's clips are
read only with ``--registry`` and ``--sealed-run`` naming its open ledger entry, on
its sealed labels, truth and catalog (``dataset_registry holdout_check``): the
preflight leaves the entry open; every reading invocation names the run's plan
(``--run-plan``, offline too); a reader run records where it began (commit,
fingerprint, replies folder, cadences, plan), a guard stop leaves it interrupted
(it resumes only there, buying what is missing), and its receipt, recorded before
it is moved into place, closes the entry: the session is exposed. It is read again
only with ``--registry`` and ``--allow-exposed-holdout``, as regression-exposed.

The existing labels support DIAGNOSTICS ONLY: direction (take -> removed,
put-back -> added), quantity assumed to be one package, and an approximate name
comparison. --exact-truth adds separately adjudicated SKU/identity/unit/quantity
and explicit take/return pairs; no truth is invented from old labels. Neither
mode establishes release acceptance of the real route/database/hardware.
Also counted: actions read twice (PM-588), stock changes read
where no take or put-back was labelled, and questions for a person
(unidentified grabs) by reason. The receipt is text only, in a fixed order, and
leads with the reviewer outcome of every take and put-back
(``scripts/reviewer_scorecard.py``: one bucket each, false cards, the replica of
the database's suggestion gate). A run also writes those outcomes, ids and codes
only, to ``<receipt name>.outcomes.json`` beside ``--replies``.

Every read is saved under ``--replies``, a failed one as its reason (the model's
raw answer, the timing of the clip it read and each frame's sha256; never a
frame). Only a paid mode buys a read: ``--fresh`` (a new or empty reply folder)
or ``--allow-paid-missing`` (only the reads an existing folder lacks), each with
``GEMINI_API_KEY``, one worker, ``--max-usd``, ``--max-attempts``, ``--ledger``
and the three price flags; because it uploads footage, it also needs
``--registry``, in which every selected recording's consent allows paid upload (a
clip whose labels mention a face never goes), and ``--run-plan``, the
``runs/<id>/plan.json`` the run must match (``scripts/dataset_registry.py``).
``scripts/spend_guard.py`` reserves before every HTTP
attempt and stops the run, with no receipt, before either cap is passed. The
plan names the model and token rates the run must use, and its ``--max-usd`` is
the plan's cap across every invocation in ``--ledger``: once spent, a resume is
refused unless ``--acknowledge-extra-usd`` allows an approved amount beyond it. Every
other run reads only saved replies, key or no key, so the scoring can be run
again without paying again; it stops if a clip has none, or if a clip fails to
encode for any reason but the helper's own refusals. ``--preflight`` counts the
reads a run would buy (offline, into an empty folder), the requests' frames and
size, and their worst-case cost; with ``--estimate-from`` an earlier run's reply
folder over the same room, it estimates the cost per read from that run's
measured usage and the characters this contract adds;
``--accounting-probe`` (R0) sends three synthetic grey frames to learn which
usage fields Gemini reports, and with ``--probe-set reasoning`` (WS4-T7) four that
ask whether ``max_tokens`` bounds thinking and which efforts and ceilings the
endpoint accepts. Every paid attempt reserves what it can cost at the run's own
token rates and its contract's ``max_tokens`` (``spend_guard.priced_reserve``).
Replies, receipts and ledgers are refused inside a git checkout
(``scripts/private_paths.py``). A saved read is reused only while
the inputs ``scripts/source_pins.py`` lists (what is cut and sent) are unchanged.
What attributes and publishes a reading, the scoring, parsing and accounting are
not among them, so they can change without paying again; the receipt records the
read-and-publish code beside the inputs' fingerprint.

Evaluation only, on internal test footage. Every frame of every clip read is
uploaded to Google, as the shipped cloud path does. Never run it on footage from
a customer's site.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import math
import os
import re
import secrets
import statistics
import sys
import tempfile
import time
import unicodedata
import warnings
from collections import Counter
from collections.abc import Callable, Collection, Iterable, Mapping, Sequence
from concurrent.futures import ProcessPoolExecutor
from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime, timedelta
from decimal import Decimal, InvalidOperation
from itertools import pairwise
from pathlib import Path
from typing import Any, Literal, NoReturn

import numpy as np

from procuremate_agent.cameras.jpeg import encode_jpeg
from procuremate_agent.cloud.transport import CloudTransport, Sender, TransportError
from procuremate_agent.inference.clip import (
    ClipConfig,
    ClipMovement,
    ClipRecognition,
    movement_candidate,
)
from procuremate_agent.inference.diagnostics import LossCounters
from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.hands import (
    HAND_MODEL_ID,
    TOWARD_LENS_RULE,
    HandSampler,
    load_bundled_hand_model,
)
from procuremate_agent.inference.pipeline import (
    CameraReachPipeline,
    EvidencePairs,
    PipelineConfig,
    _ClipReading,
    _PendingClip,
)
from procuremate_agent.inference.pose import PoseSampler
from procuremate_agent.inference.reach import ReachConfig
from procuremate_agent.inference.rolling_buffer import RollingFrameBuffer
from procuremate_agent.inference.semantic_observation import QuantityEvidence
from procuremate_agent.inference.trigger import (
    HANDS,
    hand_search_region,
    shipped_palm_model_id,
    shipped_palms,
)
from scripts.clip_contract import (
    CLIENT_ATTEMPTS,
    CLIP_CONTRACT_HEADER,
    CLIP_CONTRACTS,
    CONTRACT,
    COUNTED_CONTRACT,
    ROOM_CATALOG_CONTRACT,
    ROOM_CATALOG_V1,
    ROOM_CATALOG_V2,
    VARIANTS,
    CatalogClipContract,
    ClipContract,
    CountedCatalogClipContract,
    FrozenRoomCatalog,
    GeminiClient,
    GeminiError,
    GeminiRefusedError,
    GeminiUnusableReplyError,
    Meter,
    Post,
    ReadingMalformedError,
    Reply,
    UnusableReason,
    VariantClipContract,
    _compact_json,
    http_post,
    load_catalog_contract,
    load_contract,
    load_reading_contract,
    load_room_catalog,
    load_variant,
)
from scripts.clip_measurement import (
    ReadMeasurement,
    RecordedRead,
    TokenPrices,
    attempt_outcomes,
    cost_per_read_quantiles,
    finish_reasons,
    largest_output,
    load_measurement,
    reads_over,
    thinking_observed,
    thinking_share,
    thinking_summary,
    thinking_tokens,
    total_cost,
    usd,
)
from scripts.dataset_registry import (
    LedgerBinding,
    PlannedRun,
    Registry,
    RunPlan,
    consent_basis,
    consent_refusals,
    file_sha256,
    holdout_check,
    load_registry,
    load_run_plan,
    record_ledger,
    resume_refusals,
    run_plan_refusals,
    sealed_input_refusals,
)
from scripts.evaluate_event_detection import (
    EPOCH,
    INPUT_TIMESTAMPS,
    LABEL_SLACK_S,
    Footage,
    anchored_frames,
    find_video,
    git_dirty,
    git_head,
)
from scripts.event_labels import (
    ClipLabels,
    LabelledEvent,
    clips_mentioning_faces,
    load_labels,
    select_clips,
)
from scripts.exact_clip_truth import (
    ExactAction,
    ExactClipTruth,
    ExactTruth,
    load_exact_truth,
    validate_catalog_truth,
    validate_truth,
)
from scripts.private_paths import public_receipt_path, refuse_inside_git
from scripts.reader_receipt import build_public_receipt
from scripts.reviewer_scorecard import (
    AUTHORITY,
    BAR_QUALIFIERS,
    BARS,
    CATALOG_CODES,
    CURRENT_GATE_AUTHORITY,
    DEPLOYED_UNIT_RULE,
    GATE_CODES,
    GATE_UNKNOWN,
    MIRROR_NO_CHANGE_CODES,
    NO_WITHDRAWAL_CODES,
    QUANTITY_AUTHORITY,
    RATE_BARS,
    SEPARATE_ACTION_CODES,
    STANDING_CAVEATS,
    STOCK_TRIGGER_AUTHORITY,
    TWO_PERSON_CODES,
    UNIT_RULES,
    ActionRecord,
    Card,
    CatalogCall,
    FalseCard,
    FalseCardRecord,
    GateResult,
    GateState,
    Rate,
    ReviewerOutcome,
    StockRecord,
    Truth,
    UnitRule,
    action_codes,
    bar_verdict,
    card_type,
    catalog_code,
    catalog_metrics,
    false_cards,
    false_cards_in_idle,
    false_cards_near_environment,
    idle_bar_verdict,
    idle_intervals,
    outcomes_document,
    placement,
    poisson_upper,
    quantity_bucket,
    rate_bar_verdict,
    scripted_no_change_trials,
    semantic_summary,
    separate_group_line,
    suggestion_survives,
    trial_false_cards,
    truth_basis,
    truth_stock_units,
    two_package_controls,
    two_package_verdict,
    valid_stock_quantity,
)
from scripts.reviewer_scorecard import outcome as reviewer_outcome
from scripts.room_catalog import PROFILE_MEANING, GateFacts, gate_state, load_gate_facts
from scripts.source_pins import (
    READ_CLIP_SETTINGS,
    VARIANT_FUNCTIONS,
    PinSpec,
    pins,
    receipt_pins,
)
from scripts.spend_guard import (
    CHARS_PER_TOKEN,
    PLANNING_USD_PER_READ,
    RESERVE_OUTPUT_TOKENS,
    RESERVE_PRICES,
    RESERVE_USD_PER_ATTEMPT,
    BudgetExhausted,
    PlanSpend,
    SpendLedger,
    append_jsonl,
    estimated_usd_per_read,
    plan_spend,
    priced_reserve,
    resume_refusal,
    scaled_reserve,
    suggested_caps,
    worst_case_usd,
)
from scripts.trigger_taxonomy import FALSE_ALARM_CATEGORIES, distractor_category

AGENT = Path(__file__).resolve().parents[1]
#: The helper package whose pure clip modules a saved reply is pinned to.
PACKAGE = AGENT / "procuremate_agent"
LABELS = AGENT.parent / "fixtures" / "camera" / "footage-labels.jsonl"
#: The live cadence a run reads by default: 5 fps. Each cadence buys its own reads.
CADENCES = (0.2,)
# Preserve the evaluator's public name while both runners use one implementation.
cloud_frames = anchored_frames
# Direction comes from the event kind. Old labels do not explicitly adjudicate
# quantity: the one-package assumption is for diagnostic comparisons only.
EXPECTED = {"take": "removed", "putback": "added"}
EXPECTED_QUANTITY = 1
# The labelled events that move no stock, as the receipt names them.
OTHER_EVENTS = {
    "touch_no_change": "a touch that moved nothing",
    "rearrange": "a rearrangement",
    "unclear": "an unclear action",
}
# What the helper does with a movement it keeps (movement_candidate's reasons):
# publish a stock change, or ask a person.
OUTCOMES = {
    "observed_movement": "change",
    "movement_unresolved": "uncertain direction",
    "identity_unreadable": "label unreadable",
    "identity_incomplete": "brand without a name",
}
QUESTIONS = (
    "uncertain direction",
    "label unreadable",
    "brand without a name",
    "read failed",
    "not sent",
    "no clip",
    "reading malformed",
)
# The blank frames replay_frames ends a recording with, so an open reach closes.
TAIL_FRAMES = 15
#: The helper's own refusals to send a clip (``encode_clip`` and the pipeline's
#: ``_read_clip``), the same on every replay: each is a question, as the helper
#: asks one. Anything else raised before a clip reaches the recognizer is the
#: evaluation failing, and stops the run.
HELPER_REFUSALS: tuple[str, ...] = (
    "a clip needs at least two frames",
    "two frames alone exceed the clip byte budget",
    "the clip starts after its reach ended",
)


@dataclass(frozen=True)
class Movement:
    """One movement Gemini read, at its clip-relative time plus the clip's start."""

    t: float
    direction: str
    quantity: int | None = None
    name: str = ""
    brand: str = ""
    variant: str = ""
    size: str = ""
    unit: str = ""
    catalog_status: str | None = None
    inventory_item_id: str | None = None
    #: The catalog snapshot the choice was made from, as the route stamped it.
    catalog_snapshot_id: str | None = None
    #: The counted reader's evidence (room-catalog-v2), as published; None on a v1 reading.
    evidence: QuantityEvidence | None = None
    #: Whether the database accepts that evidence (``valid_stock_quantity`` over what the
    #: Helper published); None without evidence.
    quantity_valid: bool | None = None

    def describe(self) -> str:
        selection = (
            f"; catalog {self.catalog_status} {self.inventory_item_id or '-'}"
            if self.catalog_status is not None
            else ""
        )
        counted = ""
        if self.evidence is not None:
            evidence = self.evidence
            counted = (
                f"; counted {evidence.kind} {evidence.packages_moved} x "
                f"{evidence.units_per_package}, before {evidence.before} after {evidence.after}"
                + (" (the database refuses this evidence)" if self.quantity_valid is False else "")
            )
        if not self.name:
            return f"{self.direction}, no product seen" + selection
        detail = ", ".join(part for part in (self.brand, self.variant, self.size) if part)
        return (
            f'{self.direction} {self.quantity} "{self.name}"'
            + (f" ({detail})" if detail else "")
            + selection
            + counted
        )


@dataclass(frozen=True)
class Outcome:
    """One thing the helper would publish: a stock change, or a question for a person."""

    #: The reach the clip was cut for (entry, exit) in recording seconds.
    reach: tuple[float, float]
    #: "change", or why a person is asked (QUESTIONS).
    kind: str
    movement: Movement | None = None
    note: str = ""

    @property
    def t(self) -> float:
        return self.movement.t if self.movement is not None else self.reach[1]


@dataclass(frozen=True)
class ClipReads:
    """Everything one recording published, plus clip/frame counts and read provenance."""

    outcomes: tuple[Outcome, ...]
    clips_read: int
    frames_read: int
    #: Spacing of consecutive frames inside the clips read, in seconds.
    frame_gaps: tuple[float, ...]
    #: Movements the real pipeline rejected for lying beyond their clip's frames.
    outside_window: int
    #: Reaches the pipeline dropped as a product shown to the camera.
    held_to_lens: int
    #: The models that answered.
    served: tuple[str, ...]
    #: Clips sent again after the route answered a failed read (the helper's retry).
    resent: int = 0
    #: Provider requests made now (including failed requests), versus saved sends.
    fresh_reads: int = 0
    saved_reads: int = 0
    provider_reads: tuple[RecordedRead, ...] = ()
    unusable_reads: int = 0
    refused_reads: int = 0
    #: WS13-T3's dropped names. Since keeps-identity-v2 the counted route drops none, so
    #: these stay empty; the pinned ``read_frames`` still fills them (see ``CountedReading``).
    dropped_name_times: tuple[float, ...] = ()
    dropped_no_evidence: int = 0
    dropped_rejected: int = 0
    movements_read: int = 0
    #: Counted runs: movements read with a product whose count the route could not check
    #: (kept without evidence, so the review asks how many). ``_run`` sets it from the
    #: recognizer, outside the pinned read path.
    quantity_unchecked: int = 0


@dataclass
class _Read:
    """What the recognizer saw of the clip being read, for the pipeline's accounting."""

    frames: list[dict[str, Any]]
    recognition: ClipRecognition | None = None
    failure: str = ""
    failure_code: str = ""
    dropped_s: tuple[float, ...] = ()
    dropped_no_evidence: int = 0
    dropped_rejected: int = 0
    movements_read: int = 0
    #: Times the helper's transport sent this clip to the route.
    sent: int = 0


@dataclass(frozen=True)
class RequestSize:
    """A request the run would send for a clip with no saved reply: its size, never its content."""

    frames: int
    #: The characters of its text prompt: the clip prompt, the catalog's rules and list.
    prompt_chars: int
    #: The bytes of its JSON body, frames included: what goes to Google.
    body_bytes: int


def _request_size(body: Mapping[str, Any]) -> RequestSize:
    content = body["messages"][0]["content"]
    return RequestSize(
        sum(part.get("type") == "image_url" for part in content),
        len(str(content[0]["text"])),
        len(json.dumps(body).encode("utf-8")),
    )


def _fingerprint(
    payload: dict[str, Any],
    policy_id: str,
    trigger_fingerprint: str,
    room_catalog_sha256: str | None = None,
) -> dict[str, Any]:
    """Which clip a saved reply answered: the policy, the reach and the frame times.

    Not the frame bytes: another OpenCV build encodes the same frames differently.
    The reply book is tied to its recording by the recording's hash instead.
    """
    value = {
        "policy_id": policy_id,
        "trigger_fingerprint": trigger_fingerprint,
        "reach": payload["reach"],
        "frames_t": [frame["t"] for frame in payload["frames"]],
    }
    if room_catalog_sha256 is not None:
        value["room_catalog_sha256"] = room_catalog_sha256
    return value


#: Provenance kept beside a saved read's key: the sha256 of each frame as sent.
FRAMES_SHA256 = "frames_sha256"


def _frames_sha256(frames: Sequence[dict[str, Any]]) -> list[str]:
    """Each frame's sha256 as sent (its base64 JPEG): provenance, never part of the key."""
    return [hashlib.sha256(str(frame["jpeg_b64"]).encode()).hexdigest() for frame in frames]


_UNUSABLE_MESSAGES: tuple[tuple[str, UnusableReason], ...] = (
    ("gemini stopped early", "stopped_early"),
    ("gemini answered with no single choice", "no_text"),
    ("gemini reply carried no text content", "no_text"),
    ("gemini response exceeded its limit", "too_large"),
    ("gemini answered with an unreadable body", "unreadable"),
    ("gemini reply arrived after the deadline", "late"),
    ("gemini reply was cut off before it was read", "body_cut_off"),
)
_REFUSED_MESSAGE = re.compile(r"^gemini refused the request \((40[0-4])\)$")


def failure_code(message: str) -> str:
    """Classify older saved failures without guessing what a timeout answered."""
    if any(message.startswith(prefix) for prefix, _ in _UNUSABLE_MESSAGES):
        return "reading_unusable"
    if _REFUSED_MESSAGE.fullmatch(message):
        return "recognizer_refused"
    return "recognizer_unavailable"


class ReplyBook:
    """Gemini's reads for one recording at one cadence, kept as text so a run can be rescored.

    A read that failed is kept too, as its reason, so a rescore fails it again
    rather than finding nothing; a clip sent again has one entry per send, in order.
    Each read records the sha256 of the frames it read. A replayed clip whose
    frames encode to other bytes (another OpenCV build) still uses the saved read,
    with a warning: the key is the policy, the reach and the frame times. A book
    read under a prompt variant is bound to it, and only that variant opens it; a
    book read in room-catalog-v2 (``clip_contract``) likewise, and only a counted run
    opens it. A v1 or baseline book records no contract, as books always did.
    """

    def __init__(
        self,
        path: Path,
        *,
        source_sha256: str,
        room_catalog_sha256: str | None = None,
        contract_variant: Mapping[str, str] | None = None,
        clip_contract: str | None = None,
    ) -> None:
        self._path = path
        self._source = source_sha256
        self.room_catalog_sha256 = room_catalog_sha256
        #: The variant every read here was made under (``VariantClipContract.binding``);
        #: None for production's contract.
        self.contract_variant = None if contract_variant is None else dict(contract_variant)
        #: ``room-catalog-v2`` for a counted run's book; None for v1 and the baseline.
        self.clip_contract = clip_contract
        self._entries: list[dict[str, Any]] = []
        self._used: set[int] = set()
        #: Saved reads replayed for frames that encode to other bytes.
        self.frames_differ = 0
        saved = self.check_binding(path, room_catalog_sha256, contract_variant, clip_contract)
        if saved is not None:
            if saved.get("source_sha256") != source_sha256:
                raise ValueError(f"{path.name} holds replies for another recording")
            self._entries = list(saved["reads"])

    @staticmethod
    def check_binding(
        path: Path,
        room_catalog_sha256: str | None,
        contract_variant: Mapping[str, str] | None = None,
        clip_contract: str | None = None,
    ) -> dict[str, Any] | None:
        """Preflight every selected book before any task can make a paid request.

        A book holds one room catalog's reads (or the baseline's), one prompt
        variant's (or production's) and one clip contract's: a variant's and a counted
        run's replies live in a folder of their own.
        """
        if not path.exists():
            return None
        saved = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(saved, dict) or saved.get("room_catalog_sha256") != room_catalog_sha256:
            raise ValueError(
                f"{path.name} uses a different room catalog; use the original snapshot "
                "to replay or a new --replies folder for fresh calls"
            )
        read_in = saved.get("clip_contract")
        if read_in != clip_contract:
            held = read_in or ROOM_CATALOG_V1
            raise ValueError(
                f"{path.name} holds {held} replies: rescore them with --clip-contract {held}, "
                "and read anything else into its own --replies folder"
            )
        bound = saved.get("contract_variant")
        if bound != (None if contract_variant is None else dict(contract_variant)):
            if bound is None:
                raise ValueError(
                    f"{path.name} holds production replies: a prompt variant's replies need "
                    "their own --replies folder"
                )
            name = bound.get("name") if isinstance(bound, dict) else bound
            raise ValueError(
                f"{path.name} holds replies read under prompt variant {name}: rescore them "
                f"with --contract-variant {name} at the fixture they were read with, and "
                "read anything else into its own --replies folder"
            )
        return saved

    def take(
        self, key: dict[str, Any], frames_sha256: Sequence[str] = ()
    ) -> tuple[Reply | GeminiError, ReadMeasurement | None] | None:
        if any(
            entry["clip"].get(field) != key.get(field)
            for entry in self._entries
            for field in ("policy_id", "trigger_fingerprint", "room_catalog_sha256")
        ):
            raise ValueError(
                "saved replies use a different model policy or trigger/input implementation; "
                "use the original runner to replay them, or a new --replies folder for fresh calls"
            )
        for index, entry in enumerate(self._entries):
            clip = {
                field: value for field, value in entry["clip"].items() if field != FRAMES_SHA256
            }
            if index not in self._used and clip == key:
                self._used.add(index)
                self._check_frames(entry["clip"].get(FRAMES_SHA256), frames_sha256, key)
                measurement = load_measurement(entry.get("measurement"))
                if "failure" in entry:
                    message = str(entry["failure"])
                    code = entry.get("failure_code", failure_code(message))
                    if code == "reading_unusable":
                        reason: UnusableReason = next(
                            (
                                reason
                                for prefix, reason in _UNUSABLE_MESSAGES
                                if message.startswith(prefix)
                            ),
                            "no_text",
                        )
                        return GeminiUnusableReplyError(message, reason), measurement
                    if code == "recognizer_refused":
                        status = _REFUSED_MESSAGE.fullmatch(message)
                        return GeminiRefusedError(int(status[1]) if status else 400), measurement
                    return GeminiError(message), measurement
                return Reply(**entry["reply"]), measurement
        return None

    def _check_frames(
        self, saved: list[str] | None, sent: Sequence[str], key: dict[str, Any]
    ) -> None:
        """Warn once per book when a saved read answered other frame bytes than these."""
        if saved is None or not sent or list(saved) == list(sent):
            return
        self.frames_differ += 1
        if self.frames_differ == 1:
            warnings.warn(
                f"{self._path.name}: frame bytes differ (OpenCV build?) from the frames the "
                f"saved read answered, first at reach {key['reach']}; the saved read is used",
                stacklevel=3,
            )

    def add(
        self,
        key: dict[str, Any],
        read: Reply | GeminiError,
        measurement: ReadMeasurement,
        frames_sha256: Sequence[str] = (),
    ) -> None:
        clip = {**key, FRAMES_SHA256: list(frames_sha256)} if frames_sha256 else key
        entry: dict[str, Any] = (
            {"clip": clip, "failure": str(read)}
            if isinstance(read, GeminiError)
            else {"clip": clip, "reply": asdict(read)}
        )
        if isinstance(read, GeminiError):
            entry["failure_code"] = (
                "reading_unusable"
                if isinstance(read, GeminiUnusableReplyError)
                else "recognizer_refused"
                if isinstance(read, GeminiRefusedError)
                else "recognizer_unavailable"
            )
        entry["measurement"] = measurement.to_dict()
        self._entries.append(entry)
        self._used.add(len(self._entries) - 1)
        # Saved at once: a reply is paid for whether or not the run finishes.
        self._path.parent.mkdir(parents=True, exist_ok=True)
        partial = self._path.with_suffix(".partial")
        saved: dict[str, Any] = {"source_sha256": self._source, "reads": self._entries}
        if self.room_catalog_sha256 is not None:
            saved["room_catalog_sha256"] = self.room_catalog_sha256
        if self.contract_variant is not None:
            saved["contract_variant"] = self.contract_variant
        if self.clip_contract is not None:
            saved["clip_contract"] = self.clip_contract
        partial.write_text(
            json.dumps(saved, indent=1) + "\n",
            encoding="utf-8",
        )
        partial.replace(self._path)


class _NoSavedReply(Exception):
    """A clip with no saved read and no client to read it: nothing to score."""


def _evaluation_transport(route: Sender) -> CloudTransport:
    """The helper's ``CloudTransport``, with its production retry policy, sending to ``route``.

    Backoff is not waited out. How many times it may send a clip decides how many
    saved reads a replay takes, so the fingerprint reads that count from one built here.
    """
    return CloudTransport(
        "https://recognizer.evaluation.invalid",
        "evaluation",
        sender=route,
        backoff_base=0.0,
        sleep=lambda _s: None,
    )


class ContractRecognizer:
    """The cloud recognizer as the helper reaches it: its transport, then the route's answer.

    The helper's ``CloudTransport`` with its production retry policy sends each
    clip; the route is played here, over Gemini or a saved read: 200 with a
    reading, 502 when Gemini is unavailable (the helper sends the clip again,
    a fresh read each time), 422 for an unusable reading and 424 for a provider
    refusal (neither sent again). Backoff is not waited out. The
    route reads ``clip_contract``: in room-catalog-v2 the counted reading, and in
    room-catalog-v1 it answers the counted header as a route from before #953 does.
    """

    #: Counted runs: the movements read whose count the route could not check, added up
    #: by ``ReadingPipeline._submit_clip`` (WS4-T3). A class default, so the pinned
    #: ``__init__`` and the reply-key fingerprint stay as they were.
    quantity_unchecked: int = 0

    def __init__(
        self,
        contract: ClipContract,
        *,
        model: str,
        book: ReplyBook,
        client: GeminiClient | None,
        room_catalog: FrozenRoomCatalog | None = None,
        trigger_fingerprint: str = "synthetic-evaluation",
        prices: TokenPrices | None = None,
        monotonic: Callable[[], float] = time.monotonic,
        clip_contract: str = ROOM_CATALOG_V1,
    ) -> None:
        if clip_contract not in CLIP_CONTRACTS:
            raise ValueError(f"the route reads {' or '.join(CLIP_CONTRACTS)}")
        self.counted = clip_contract == ROOM_CATALOG_V2
        if self.counted and room_catalog is None:
            raise ValueError("the counted reader (room-catalog-v2) reads the room's product list")
        self._contract = contract
        self.room_catalog = room_catalog
        self._reading_contract: ClipContract | CatalogClipContract = (
            load_reading_contract(room_catalog, clip_contract, baseline=contract)
            if room_catalog
            else contract
        )
        self._catalog_sha256 = room_catalog.sha256 if room_catalog else None
        if book.room_catalog_sha256 != self._catalog_sha256:
            raise ValueError("reply book is not bound to the supplied room catalog")
        if book.clip_contract != (ROOM_CATALOG_V2 if self.counted else None):
            raise ValueError(f"reply book is not bound to {clip_contract}")
        self._model = model
        self._book = book
        self._client = client
        self._trigger_fingerprint = trigger_fingerprint
        self._prices = prices
        self._monotonic = monotonic
        self._transport = _evaluation_transport(self._route)
        self.read: _Read | None = None
        #: Clips with no saved reply and no client to read them.
        self.missing = 0
        self.served: set[str] = set()
        self.fresh_reads = 0
        self.saved_reads = 0
        self.provider_reads: list[RecordedRead] = []
        #: The requests a clip with no saved reply and no client would have sent.
        self.unsent: list[RequestSize] = []
        #: A fault in the evaluation itself, which the pipeline would swallow as an
        #: unidentified grab: raised once the recording has been replayed.
        self.fault: Exception | None = None

    def recognize(self, payload: dict[str, Any]) -> dict[str, Any]:
        read = self.read = _Read(frames=list(payload["frames"]))
        try:
            answer = self._transport.recognize_clip(payload)
            read.recognition = ClipRecognition.model_validate(answer)
        except (TransportError, ValueError) as error:  # a ValidationError is a ValueError
            read.failure = read.failure or str(error).splitlines()[0]
            if read.sent > 1:
                read.failure += f" (sent {read.sent} times)"
            raise
        except Exception as error:
            self.fault = self.fault or error
            raise
        return answer

    def _route(
        self, _url: str, payload: dict[str, Any], _headers: dict[str, str]
    ) -> tuple[int, dict[str, Any]]:
        """``/api/agent/recognize`` answering one send of a clip, in the run's contract.

        A v1 run's route answers the counted header 422 before any model work, as a
        route from before #953 does: the Helper reads the clip again in v1.
        """
        requested = _headers.get(CLIP_CONTRACT_HEADER)
        if requested == ROOM_CATALOG_V2 and not self.counted:
            return 422, {"ok": False, "error": {"code": "unsupported_recognition_contract"}}
        if self.counted and requested != ROOM_CATALOG_V2:
            # The counted route answers the Helper's first send; it never falls back.
            self.fault = self.fault or RuntimeError(f"a counted run was sent {requested!r}")
            raise self.fault
        read = self.read
        assert read is not None
        read.sent += 1
        try:
            answer = self._answer(payload)
        except GeminiUnusableReplyError as error:
            read.failure = str(error)
            read.failure_code = "reading_unusable"
            return 422, {"ok": False, "error": {"code": "reading_unusable"}}
        except GeminiRefusedError as error:
            read.failure = str(error)
            read.failure_code = "recognizer_refused"
            return 424, {"ok": False, "error": {"code": "recognizer_refused"}}
        except GeminiError as error:
            read.failure = str(error)
            read.failure_code = "recognizer_unavailable"
            return 502, {"ok": False, "error": {"code": "recognizer_unavailable"}}
        except ReadingMalformedError as error:
            read.failure = str(error)
            return 422, {"ok": False, "error": {"code": "reading_malformed"}}
        except _NoSavedReply:
            # Not a route answer: a status the transport never sends again, so the
            # clip counts as missing once. A run with any missing writes no receipt.
            self.missing += 1
            read.failure = "no saved reply for this clip"
            return 409, {"ok": False, "error": {"code": "no_saved_reply"}}
        except Exception as error:
            # The transport would retry this as a network error and hide it.
            self.fault = self.fault or error
            raise
        read.failure = ""
        read.failure_code = ""
        return 200, {"ok": True, "data": answer}

    def _answer(self, payload: dict[str, Any]) -> dict[str, Any]:
        frames = payload["frames"]
        if len(frames) > self._contract.max_frames or any(
            len(frame["jpeg_b64"]) > self._contract.max_frame_b64_chars for frame in frames
        ):
            raise ReadingMalformedError("the route would refuse this clip (422)")
        key = _fingerprint(
            payload,
            self._reading_contract.policy_id(self._model, payload["sampling"]),
            self._trigger_fingerprint,
            self._catalog_sha256,
        )
        frames_sha256 = _frames_sha256(frames)
        saved = self._book.take(key, frames_sha256)
        measurement: ReadMeasurement | None
        if saved is None:
            if self._client is None:
                self.unsent.append(
                    _request_size(self._reading_contract.request(frames, model=self._model))
                )
                raise _NoSavedReply
            self.fresh_reads += 1
            started = self._monotonic()
            attempt_index = len(self._client.attempts)
            reply: Reply | GeminiError
            try:
                reply = self._client.complete(
                    self._reading_contract.request(frames, model=self._model)
                )
            except GeminiError as error:
                reply = error
            measurement = ReadMeasurement(
                self._model,
                self._monotonic() - started,
                tuple(self._client.attempts[attempt_index:]),
                self._prices,
            )
            self._book.add(key, reply, measurement, frames_sha256)
        else:
            self.saved_reads += 1
            reply, measurement = saved
        self.provider_reads.append(RecordedRead(measurement, replayed=saved is not None))
        if isinstance(reply, GeminiError):
            raise reply
        # The route binds the model that answered, not the one asked for.
        served = reply.model.strip() or self._model
        self.served.add(served)
        read = self.read
        if isinstance(self._reading_contract, CountedCatalogClipContract):
            counted = self._reading_contract.read(reply.text)
            movements = counted.movements
            if read is not None:
                read.dropped_s = counted.quantity_dropped_s
                read.dropped_no_evidence = counted.dropped_no_evidence
                read.dropped_rejected = counted.dropped_rejected
        else:
            movements = self._reading_contract.parse_reading(reply.text)
        if read is not None:
            read.movements_read = len(movements)
        return {
            "movements": movements,
            "model_id": self._contract.model_id(served),
            "policy_id": self._reading_contract.policy_id(served, payload["sampling"]),
        }


class VariantRecognizer(ContractRecognizer):
    """The recognizer reading with a committed eval-only variant (``--contract-variant``).

    Production never reads this way. Each clip's request is the variant's, bound to that
    clip's reach window for a variant whose prompt says it, and the reply book must be
    bound to the variant: its replies are never production's, nor another variant's.
    """

    def __init__(self, contract: ClipContract, *, book: ReplyBook, **kwargs: Any) -> None:
        if not isinstance(contract, VariantClipContract):
            raise TypeError("a variant recognizer reads with a committed variant (load_variant)")
        if book.contract_variant != contract.binding:
            raise ValueError("reply book is not bound to this prompt variant")
        super().__init__(contract, book=book, **kwargs)
        self._variant = contract

    def recognize(self, payload: dict[str, Any]) -> dict[str, Any]:
        bound = self._variant.with_reach(payload["reach"])
        reading = self._reading_contract
        self._reading_contract = (
            replace(reading, baseline=bound) if isinstance(reading, CatalogClipContract) else bound
        )
        return super().recognize(payload)


def _movement(movement: ClipMovement, clip_t0: float) -> Movement:
    t = round(clip_t0 + movement.seconds, 3)
    product = movement.product
    selection = movement.catalog_selection
    status = selection.status if selection else None
    item_id = selection.inventory_item_id if selection else None
    snapshot = selection.snapshot_id if selection else None
    if product is None:
        return Movement(
            t,
            movement.direction,
            catalog_status=status,
            inventory_item_id=item_id,
            catalog_snapshot_id=snapshot,
            evidence=movement.quantity_evidence,
        )
    return Movement(
        t,
        movement.direction,
        product.quantity,
        product.name,
        product.brand,
        product.variant,
        product.size,
        product.package_type,
        status,
        item_id,
        snapshot,
        movement.quantity_evidence,
    )


class ReadingPipeline(CameraReachPipeline):
    """The shipped pipeline with the production ``ClipConfig``, noting what each clip published.

    Every result it publishes is accounted for: a change or a question per kept
    movement, a question for a read that failed, and a question with no clip when
    the pipeline asked without cutting one (two arms tied in depth).
    """

    def __init__(self, *, recognizer: ContractRecognizer, **kwargs: Any) -> None:
        self.published: list[dict[str, object]] = []
        self.outcomes: list[Outcome] = []
        self.clips_read = 0
        self.frame_gaps: list[float] = []
        self.resent = 0
        self.unusable_reads = 0
        self.refused_reads = 0
        self.dropped_name_times: list[float] = []
        self.dropped_no_evidence = 0
        self.dropped_rejected = 0
        self.movements_read = 0
        self._reader = recognizer
        self._reading: _PendingClip | None = None
        self._publishing_movement: tuple[tuple[float, float], Movement] | None = None
        super().__init__(
            result_sink=self._sink,
            clip_recognizer=recognizer,
            clip_config=ClipConfig(),
            **kwargs,
        )

    @property
    def outside_window(self) -> int:
        """Count actual timing refusals, using the shipped pipeline's decision."""
        losses = self._silent_losses
        assert isinstance(losses, LossCounters)
        return losses.report()["outside_window"]["total"]

    @property
    def sending(self) -> bool:
        """A closed reach's clip is still recording its trail."""
        return bool(self._pending_clips)

    def _sink(self, payload: dict[str, object]) -> None:
        self.published.append(payload)
        if self._publishing_movement is not None:
            reach, movement = self._publishing_movement
            published = payload.get("contract") == "semantic-v1"
            kind = "change" if published else self._movement_kind
            if published and "quantity_evidence" in payload:
                # What the database's own check makes of the counted evidence as stored.
                summary = semantic_summary(payload)
                movement = replace(movement, quantity_valid=valid_stock_quantity(summary))
            self.outcomes.append(Outcome(reach, kind, movement))
        elif self._reading is None:
            exit_s = (datetime.fromisoformat(str(payload["captured_at"])) - EPOCH).total_seconds()
            self.outcomes.append(Outcome((exit_s, exit_s), "no clip"))
        else:
            pending = self._reading
            read = self._reader.read
            if read is None:
                frames = pending.recorder.frames()
                why = "fewer than two frames" if len(frames) < 2 else "clip could not be encoded"
                self.outcomes.append(
                    Outcome((pending.entry_t, pending.exit_t), "not sent", note=why)
                )
            elif read.recognition is None:
                self.outcomes.append(
                    Outcome((pending.entry_t, pending.exit_t), "read failed", note=read.failure)
                )
            else:
                self.outcomes.append(
                    Outcome((pending.entry_t, pending.exit_t), "reading malformed")
                )

    def _ask_unread(
        self,
        pending: _PendingClip,
        crops: EvidencePairs | None = None,
        *,
        cause: str,
        note: str | None = None,
    ) -> None:
        # The helper asks a person about any clip it could not send. Here only its
        # own refusals are questions (HELPER_REFUSALS: too few frames, over the byte
        # budget, a reach the look-back lost), the same on every replay. Anything
        # else raised before the clip reached the recognizer (an OpenCV fault while
        # decoding, cropping or encoding) is the evaluation failing, so the run stops.
        error = sys.exc_info()[1]
        refused = isinstance(error, ValueError) and str(error) in HELPER_REFUSALS
        if self._reader.read is None and isinstance(error, Exception) and not refused:
            self._reader.fault = self._reader.fault or error
        super()._ask_unread(pending, crops, cause=cause, note=note)

    def _publish_clip_movement(self, reading: _ClipReading, movement: ClipMovement) -> None:
        # Observe the real ownership decision, including movements passed back
        # by a later reading. Never duplicate MovementAttribution in this harness.
        self._publishing_movement = reading.reach, _movement(movement, reading.clip_start_t)
        self._movement_kind = OUTCOMES[movement_candidate(movement).reason]
        try:
            super()._publish_clip_movement(reading, movement)
        finally:
            self._publishing_movement = None

    def _submit_clip(self, pending: _PendingClip) -> None:
        self._reader.read = None
        self._reading = pending
        try:
            super()._submit_clip(pending)
        finally:
            self._reading = None
        read = self._reader.read
        if read is not None:
            self.clips_read += 1
            self.resent += max(0, read.sent - 1)
            self.unusable_reads += read.failure_code == "reading_unusable"
            self.refused_reads += read.failure_code == "recognizer_refused"
            self.movements_read += read.movements_read
            if self._reader.counted and read.recognition is not None:
                # Exactly CountedReading.quantity_unchecked: a kept product without
                # evidence is one whose count the route could not check.
                self._reader.quantity_unchecked += sum(
                    1
                    for movement in read.recognition.movements
                    if isinstance(movement, Mapping)
                    and movement.get("product") is not None
                    and movement.get("quantity_evidence") is None
                )
            stamps = [float(frame["t"]) for frame in read.frames]
            self.frame_gaps.extend(round(b - a, 3) for a, b in pairwise(stamps))


def read_frames(
    frames: Iterable[tuple[float, np.ndarray]],
    labels: ClipLabels,
    sampler: PoseSampler,
    reach: ReachConfig,
    *,
    every_s: float,
    recognizer: ContractRecognizer,
    trigger_model_id: str = "synthetic-evaluation",
) -> ClipReads:
    """The pipeline's run over `frames` (t, picture), one every `every_s`, reading each clip.

    As ``replay_frames``, but the look-back holds the frames, as the camera
    monitor appends each one before handing it on. A recording ends with blank
    frames so an open reach closes; they are not added to the look-back, so a
    clip whose trail runs past the recording's end ends with the recording. The
    helper skips a frame it cannot keep in the look-back; here that stops the run,
    as every clip near it would be cut from other frames than the recording's.
    """
    stamp = 0.0
    pipeline = ReadingPipeline(
        recognizer=recognizer,
        camera_id="evaluation",
        room_id=recognizer.room_catalog.room_id if recognizer.room_catalog else "evaluation",
        config_revision="evaluation",
        monitoring_box=NormalizedBox(*labels.zone),
        pose_sampler=sampler,
        pose_model_id=trigger_model_id,
        config=PipelineConfig(reach=reach),
        monotonic=lambda: stamp,
        wall_clock=lambda: EPOCH + timedelta(seconds=stamp),
    )
    buffer = RollingFrameBuffer(clock=lambda: stamp)
    blank: np.ndarray | None = None
    for stamp, frame in frames:
        if not buffer.append(frame):
            raise RuntimeError(
                f"the look-back could not keep the frame at {stamp:.3f} s (encode failed?)"
            )
        pipeline.process_frame(frame, t=stamp, buffer=buffer)
        blank = np.zeros_like(frame) if blank is None else blank
    if blank is not None:
        end = stamp
        # A reach closing on the last blank frame still records its whole trail.
        limit = TAIL_FRAMES + math.ceil(ClipConfig().trail_s / every_s) + 1
        for step in range(1, limit + 1):
            if step > TAIL_FRAMES and not pipeline.sending:
                break
            stamp = end + step * every_s
            pipeline.process_frame(blank, t=stamp, buffer=buffer)
    if recognizer.fault is not None:
        raise recognizer.fault
    return ClipReads(
        outcomes=tuple(pipeline.outcomes),
        clips_read=pipeline.clips_read,
        frames_read=pipeline.clips_read + len(pipeline.frame_gaps),
        frame_gaps=tuple(pipeline.frame_gaps),
        outside_window=pipeline.outside_window,
        held_to_lens=pipeline.reaches_held_to_lens,
        served=tuple(sorted(recognizer.served)),
        resent=pipeline.resent,
        fresh_reads=recognizer.fresh_reads,
        saved_reads=recognizer.saved_reads,
        provider_reads=tuple(recognizer.provider_reads),
        unusable_reads=pipeline.unusable_reads,
        refused_reads=pipeline.refused_reads,
        dropped_name_times=tuple(pipeline.dropped_name_times),
        dropped_no_evidence=pipeline.dropped_no_evidence,
        dropped_rejected=pipeline.dropped_rejected,
        movements_read=pipeline.movements_read,
    )


# --- Scoring -----------------------------------------------------------------


def _words(text: str) -> list[str]:
    return re.findall(r"[a-z0-9]+", unicodedata.normalize("NFKC", text).casefold())


def product_matches(label: str, movement: Movement) -> bool:
    """Approximate: at least half the name and brand words Gemini returned are in the label."""
    said = set(_words(label))
    words = [
        word
        for word in _words(f"{movement.name} {movement.brand}")
        if len(word) >= 3 or word.isdigit()
    ]
    return bool(words) and 2 * sum(word in said for word in words) >= len(words)


def _overlap(reach: tuple[float, float], start: float, end: float, slack_s: float) -> float:
    return min(reach[1], end + slack_s) - max(reach[0], start - slack_s)


#: Labelled contacts this close are one moment (two people, or two hands): an outcome
#: then goes to the action it fits, not just the first one.
SIMULTANEOUS_S = 0.5


def product_fit(event: LabelledEvent, truth: ExactAction | None, movement: Movement) -> int:
    """Whether a change names a labelled action's product: 0 it does, 2 it names
    another, 1 nothing says. The adjudicated catalog target decides a room-list choice
    (the target a one-tap card is judged against); else the accepted identities; else
    the labels' own product text (``product_matches``).

    Known limit, kept as the ordinary one-card-at-a-time attribution: when the tied
    contacts differ (within ``SIMULTANEOUS_S``), a card that fits neither action, such
    as an uncertain one, can land on the nearer event (say, an off-list target), and a
    following "not on the list" card that fits that event still joins it there,
    because the fit outranks the count of cards already attributed.
    """
    # Only a real room-list choice is compared with the target: a match, or "not on
    # the list". An uncertain choice (K5) names no item, so it says nothing here.
    if (
        truth is not None
        and truth.catalog_target is not None
        and movement.catalog_status in ("matched", "not_on_list")
    ):
        target = truth.catalog_target.inventory_item_id
        chosen = movement.inventory_item_id
        # An id on both sides, compared as the gate compares ids; or "not on the list" on both.
        same = (chosen or "").lower() == (target or "").lower()
        return 0 if same else 2
    if truth is not None and truth.identities and movement.name:
        named = truth.matches(
            name=movement.name, brand=movement.brand, variant=movement.variant, size=movement.size
        )
        return 0 if named else 2
    if event.product and movement.name:
        return 0 if product_matches(event.product, movement) else 2
    return 1


def attribute(
    labels: ClipLabels,
    outcome: Outcome,
    slack_s: float = LABEL_SLACK_S,
    *,
    taken: Mapping[int, int] | None = None,
    truth: ExactClipTruth | None = None,
) -> int | None:
    """The labelled event an outcome is about: by when it happened, else by its reach.

    Among events whose contacts are within ``SIMULTANEOUS_S`` of the nearest one, a
    change goes first to an event of its direction, then to one whose product it
    names (``product_fit``, from ``truth`` or the labels), then to the one with the
    fewest outcomes already attributed (``taken``), then the nearest, then the first.
    So two right cards for two simultaneous actions are two found actions, not a
    duplicate and a miss, whichever order they were read in. Otherwise the nearest
    contact wins, the first on a tie, as before.
    """
    events = labels.events
    around = [
        index
        for index, event in enumerate(events)
        if event.start_s - slack_s <= outcome.t <= event.end_s + slack_s
    ]
    if around:
        nearest = min(around, key=lambda index: (abs(events[index].contact_s - outcome.t), index))
        tied = [
            index
            for index in around
            if abs(events[index].contact_s - events[nearest].contact_s) <= SIMULTANEOUS_S
        ]
        if len(tied) == 1:
            return nearest
        change = outcome.movement if outcome.kind == "change" else None
        counts = taken or {}

        def fit(index: int) -> tuple[bool, int]:
            if change is None:
                return False, 1
            event = events[index]
            exact = truth.for_event(index) if truth is not None else None
            return EXPECTED.get(event.kind) != change.direction, product_fit(event, exact, change)

        return min(
            tied,
            key=lambda index: (
                *fit(index),
                counts.get(index, 0),
                abs(events[index].contact_s - outcome.t),
                index,
            ),
        )
    overlaps = [
        (_overlap(outcome.reach, event.start_s, event.end_s, slack_s), -index)
        for index, event in enumerate(labels.events)
    ]
    best = max(overlaps, default=None)
    return -best[1] if best is not None and best[0] >= 0 else None


@dataclass(frozen=True)
class ActionScore:
    """One labelled event and everything published about it."""

    event: LabelledEvent
    changes: tuple[Outcome, ...]
    questions: tuple[Outcome, ...]
    truth: ExactAction | None = None
    #: What a reviewer is left with (``scripts/reviewer_scorecard.py``); takes and put-backs only.
    reviewer: ReviewerOutcome | None = None
    #: The gate's code for the catalog choice on the one change, when exactly one was
    #: published. A question beside it makes the action a duplicate (whose bucket
    #: carries no gate), but the gate still judged that choice.
    catalog_gate: str | None = None
    #: Takes and put-backs: the count the cards propose (``QUANTITY_BUCKETS``), and the
    #: diagnostic comparison of the counted card's before count (``BEFORE_BUCKETS``).
    quantity: str | None = None
    before: str | None = None

    @property
    def verdict(self) -> str:
        if len(self.changes) >= 2:
            return "read twice"
        if not self.changes:
            return "asked" if self.questions else "missed"
        movement = self.changes[0].movement
        assert movement is not None
        if movement.direction != EXPECTED.get(self.event.kind):
            return "wrong direction"
        # Truth v2 can leave a quantity or an identity unresolved: that field is never
        # scored, so the action is never right, but a field it did settle can be wrong.
        truth = self.truth
        quantity_unresolved = truth is not None and truth.quantity_status == "unresolved"
        if not quantity_unresolved and movement.quantity != (
            truth.quantity if truth else EXPECTED_QUANTITY
        ):
            return "wrong quantity"
        if truth is not None and truth.identity_status != "unresolved":
            if movement.unit != truth.unit:
                return "wrong unit"
            if not truth.matches(
                name=movement.name,
                brand=movement.brand,
                variant=movement.variant,
                size=movement.size,
            ):
                return "wrong product"
        if quantity_unresolved:
            return "quantity unresolved"
        if truth is not None and truth.identity_status == "unresolved":
            return "identity unresolved"
        return "right"

    @property
    def product_right(self) -> bool:
        return (
            self.verdict == "right"
            and self.changes[0].movement is not None
            and product_matches(self.event.product, self.changes[0].movement)
        )

    @property
    def catalog_code(self) -> str | None:
        """The K code of the one catalog choice made about an adjudicated target, if any."""
        if self.truth is None or self.truth.catalog_target is None or len(self.changes) != 1:
            return None
        movement = self.changes[0].movement
        if movement is None or movement.catalog_status is None:
            return None
        return catalog_code(
            movement.catalog_status,
            movement.inventory_item_id,
            self.truth.catalog_target.inventory_item_id,
        )

    @property
    def catalog_verdict(self) -> str:
        """Score only an explicitly adjudicated target, independently of the label."""
        if self.truth is None or self.truth.catalog_target is None:
            return "unverified"
        if len(self.changes) >= 2:
            return "read twice"
        if not self.changes:
            return "asked" if self.questions else "missed"
        code = self.catalog_code
        if code is None:
            return "missing selection"
        return {"K1": "right", "K5": "abstained"}.get(code, "wrong target")


@dataclass(frozen=True)
class ClipScore:
    labels: ClipLabels
    actions: tuple[ActionScore, ...]
    #: Changes published with no take or put-back behind them, with what they were on.
    stray_changes: tuple[tuple[Outcome, str], ...]
    #: Questions about no labelled event.
    stray_questions: tuple[Outcome, ...]
    #: Every card with no take or put-back behind it, and what it was on.
    false_cards: tuple[tuple[Outcome, FalseCard], ...] = ()


def _card(outcome: Outcome, gate: GateState | None, rule: UnitRule) -> Card:
    """The card a reviewer sees for one outcome; a movement carries the gate's answer.

    Without a gate (no room catalog) or a catalog choice, the suggestion's survival
    is unknown: the non-catalog branch is not replicated.
    """
    if outcome.kind != "change":
        return Card("question")
    movement = outcome.movement
    assert movement is not None
    evidence = movement.evidence
    counted: dict[str, Any] = (
        {}
        if evidence is None
        else {
            "evidence_kind": evidence.kind,
            "before": evidence.before,
            "quantity_valid": movement.quantity_valid,
        }
    )
    if gate is None or movement.catalog_status is None or movement.quantity is None:
        return Card(
            "movement",
            GateResult(None, GATE_UNKNOWN),
            movement.direction,
            movement.quantity,
            **counted,
        )
    selection = {
        "contract": "room-catalog-v1",
        "snapshot_id": movement.catalog_snapshot_id,
        "status": movement.catalog_status,
        "inventory_item_id": movement.inventory_item_id,
    }
    delta = -movement.quantity if movement.direction == "removed" else movement.quantity
    survives = suggestion_survives(
        selection,
        state=gate,
        package_type=movement.unit,
        delta=delta,
        rule=rule,
        counted_individual=evidence is not None
        and evidence.kind == "individual"
        and movement.quantity_valid is True,
    )
    return Card("movement", survives, movement.direction, movement.quantity, **counted)


def _record(gate: GateState | None) -> StockRecord:
    """The room's recorded stock at the start of a run: the gate facts' on-hand, if known."""
    return StockRecord(gate.rows if gate is not None and gate.rows is not None else ())


def _reviewed(
    event: LabelledEvent, truth: ExactAction | None, *, counted: bool = False
) -> Truth | None:
    """The adjudicated action a one-tap card is judged against; none without a catalog target."""
    if truth is None or truth.catalog_target is None:
        return None
    return Truth(
        truth.catalog_target.inventory_item_id,
        EXPECTED[event.kind],
        _true_quantity(truth, counted=counted),
    )


def _true_quantity(truth: ExactAction | None, *, counted: bool = False) -> int | None:
    """The stock units an action moved: its exact truth (None while unresolved), else the
    labels' assumed one package, for diagnostics only."""
    if truth is None:
        return EXPECTED_QUANTITY
    if not counted or truth.quantity is None or truth.unit is None or not truth.identities:
        return truth.quantity
    # Every accepted identity describes the same product. Conflicting pack sizes
    # cannot establish stock units; do not select one alternative arbitrarily.
    quantities = {
        truth_stock_units(truth.quantity, truth.unit, name.name, name.variant, name.size)
        for name in truth.identities
    }
    return quantities.pop() if len(quantities) == 1 else None


def score_reads(
    labels: ClipLabels,
    reads: ClipReads,
    slack_s: float = LABEL_SLACK_S,
    *,
    truth: ExactClipTruth | None = None,
    gate: GateState | None = None,
    rule: UnitRule = DEPLOYED_UNIT_RULE,
    record: StockRecord | None = None,
    counted: bool = False,
) -> ClipScore:
    """Each labelled event with what was published about it, and the cards no action explains.

    Each take and put-back also gets its reviewer outcome, its count bucket and, for a
    counted card, its shelf-before comparison with the room record. ``gate`` (the run's
    room catalog, and its rows when known) decides whether a movement card's catalog
    choice becomes a one-tap suggestion; ``rule`` is the unit rule it compares with.
    ``record`` is the room's recorded stock, moved in capture order only by one taps
    the database can accept (``score_run`` keeps one across a run's clips); a new one
    by default.
    """
    if truth is not None:
        validate_truth(truth, labels)
    cameras = gate.cameras_in_room if gate is not None else 1
    record = _record(gate) if record is None else record
    attributed: dict[int, list[tuple[Outcome, Card, str | None]]] = {}
    stray_changes: list[tuple[Outcome, str]] = []
    stray_questions: list[Outcome] = []
    false: list[tuple[Outcome, FalseCard]] = []
    for outcome in sorted(reads.outcomes, key=lambda o: (o.t, o.reach, o.kind)):
        card = _card(outcome, gate, rule)
        # Confirm in capture order; held rooms and refused stock changes do not move the record.
        confirmed = record.confirm(card if cameras == 1 else replace(card, gate=None))
        index = attribute(
            labels,
            outcome,
            slack_s,
            taken={event: len(entries) for event, entries in attributed.items()},
            truth=truth,
        )
        if index is not None:
            attributed.setdefault(index, []).append((outcome, card, confirmed))
            kind = labels.events[index].kind
            if kind not in EXPECTED:
                # A no-change question is filed under its event's questions: count it here.
                false.append((outcome, FalseCard(kind, card)))
                if outcome.kind == "change":
                    stray_changes.append((outcome, OTHER_EVENTS[kind]))
            continue
        cause = next(
            (
                what
                for start, end, what in labels.distractors
                if start - slack_s <= outcome.t <= end + slack_s
            ),
            None,
        )
        on = "unattributed" if cause is None else distractor_category(cause)
        false.append((outcome, FalseCard(on, card)))
        if outcome.kind != "change":
            stray_questions.append(outcome)
            continue
        stray_changes.append((outcome, "nothing labelled" if cause is None else cause))
    actions: list[ActionScore] = []
    for index, event in enumerate(labels.events):
        entries = attributed.get(index, [])
        published = [outcome for outcome, _, _ in entries]
        exact = truth.for_event(index) if truth else None
        cards = [card for _, card, _ in entries]
        moved = [card.gate for card in cards if card.kind == "movement"]
        checked = [confirmed for _, card, confirmed in entries if card.kind == "movement"]
        expected = event.kind in EXPECTED
        reviewer = (
            reviewer_outcome(
                cards, _reviewed(event, exact, counted=counted), cameras_in_room=cameras
            )
            if expected
            else None
        )
        actions.append(
            ActionScore(
                event,
                tuple(o for o in published if o.kind == "change"),
                tuple(o for o in published if o.kind != "change"),
                exact,
                reviewer,
                moved[0].code if len(moved) == 1 and moved[0] is not None else None,
                quantity_bucket(cards, _true_quantity(exact, counted=counted))
                if expected
                else None,
                checked[0] if expected and len(checked) == 1 else None,
            )
        )
    return ClipScore(
        labels, tuple(actions), tuple(stray_changes), tuple(stray_questions), tuple(false)
    )


# --- The receipt ---------------------------------------------------------------

VERDICTS = (
    ("right", "read once, direction and quantity right"),
    ("product", "and the product name matches the label (approximate)"),
    ("wrong direction", "read once, wrong direction"),
    ("wrong quantity", "read once, wrong quantity"),
    ("read twice", "read twice or more (PM-588)"),
    ("asked", "only a question for a person"),
    ("missed", "nothing published"),
)
#: Exact verdicts on an action whose truth v2 left the quantity or identity unresolved.
UNRESOLVED = ("quantity unresolved", "identity unresolved")


@dataclass(frozen=True)
class Run:
    """One cadence's replay of every clip."""

    every_s: float
    clips: tuple[tuple[ClipLabels, str, ClipReads], ...]  # labels, route, reads


def _table(rows: list[list[str]]) -> list[str]:
    widths = [max(len(cells[i]) for cells in rows) for i in range(len(rows[0]))]
    return [
        "  ".join(cell.ljust(width) for cell, width in zip(cells, widths, strict=True)).rstrip()
        for cells in rows
    ]


def _fps(every_s: float) -> str:
    return f"{1 / every_s:g} fps"


def _spacing(gaps: Iterable[float]) -> str:
    """Seconds between the frames sent, min/median/max: it moves with each recording's rate."""
    values = sorted(gaps)
    if not values:
        return "-"
    return f"{values[0]:g}/{statistics.median(values):g}/{values[-1]:g}"


def _summary(
    contract: ClipContract,
    model: str,
    runs: list[Run],
    room_catalog: FrozenRoomCatalog | None = None,
    clip_contract: str = ROOM_CATALOG_V1,
) -> list[str]:
    scores = [[score_reads(labels, reads) for labels, _, reads in run.clips] for run in runs]
    rows: list[list[str]] = [["", *(_fps(run.every_s) for run in runs)]]

    def row(name: str, values: Iterable[object]) -> None:
        rows.append([name, *(str(value) for value in values)])

    actions = [[a for s in run for a in s.actions if a.event.kind in EXPECTED] for run in scores]
    row("labelled takes and put-backs", (len(run) for run in actions))
    for key, name in VERDICTS:
        if key == "product":
            row(f"    {name}", (sum(a.product_right for a in run) for run in actions))
        else:
            row(f"  {name}", (sum(a.verdict == key for a in run) for run in actions))
    strays = [[cause for s in run for _, cause in s.stray_changes] for run in scores]
    row("changes where no take or put-back was labelled", (len(run) for run in strays))
    for kind in OTHER_EVENTS.values():
        row(f"  on {kind}", (sum(c == kind for c in run) for run in strays))
    row(
        "  on a labelled distractor",
        (sum(c not in (*OTHER_EVENTS.values(), "nothing labelled") for c in run) for run in strays),
    )
    row("  on nothing labelled", (sum(c == "nothing labelled" for c in run) for run in strays))
    questions = [
        Counter(o.kind for _, _, reads in run.clips for o in reads.outcomes if o.kind != "change")
        for run in runs
    ]
    row("questions for a person (unidentified grab)", (sum(q.values()) for q in questions))
    for reason in QUESTIONS:
        row(f"  {reason}", (q[reason] for q in questions))
    row("clips read", (sum(reads.clips_read for _, _, reads in run.clips) for run in runs))
    row(
        "  fresh provider requests (including failures)",
        (sum(reads.fresh_reads for _, _, reads in run.clips) for run in runs),
    )
    row(
        "  saved replies/failures replayed",
        (sum(reads.saved_reads for _, _, reads in run.clips) for run in runs),
    )
    row(
        "  sent again after a failed read",
        (sum(reads.resent for _, _, reads in run.clips) for run in runs),
    )
    if any(
        reads.unusable_reads or reads.refused_reads for run in runs for _, _, reads in run.clips
    ):
        row(
            "  read unusable, not sent again (422)",
            (sum(reads.unusable_reads for _, _, reads in run.clips) for run in runs),
        )
        row(
            "  refused by the provider, not sent again (424)",
            (sum(reads.refused_reads for _, _, reads in run.clips) for run in runs),
        )
    row("  frames in them", (sum(reads.frames_read for _, _, reads in run.clips) for run in runs))
    row(
        "  seconds between their frames, min/median/max",
        (_spacing(g for _, _, reads in run.clips for g in reads.frame_gaps) for run in runs),
    )
    row(
        "  movements rejected outside their clip",
        (sum(reads.outside_window for _, _, reads in run.clips) for run in runs),
    )
    row(
        "reaches dropped as shown to the camera",
        (sum(reads.held_to_lens for _, _, reads in run.clips) for run in runs),
    )
    served = sorted({name for run in runs for _, _, reads in run.clips for name in reads.served})
    config = ClipConfig()
    sampling = {
        "every_s": config.every_s,
        "max_edge": config.max_edge,
        "jpeg_quality": config.jpeg_quality,
    }
    if room_catalog is None:
        sent = [
            f"Contract sent: {contract.contract}, {_contract_file(contract)}: the "
            "no-catalog BASELINE prompt (--baseline-prompt), a comparison only; the shipped "
            "Helper never sends it, it always asks for room-catalog-v1",
            f"Prompt sha256: {contract.prompt_sha256}",
            f"Model asked: {model}; answered as: {', '.join(served) or '-'}",
            *(
                f"Cloud policy for {name}: {contract.policy_id(name, sampling)}"
                for name in served or [model]
            ),
        ]
    elif clip_contract == ROOM_CATALOG_V2:
        counted = load_reading_contract(room_catalog, ROOM_CATALOG_V2, baseline=contract)
        sent = [
            f"Contract sent: {ROOM_CATALOG_V2} (counted), as Helpers 0.3.16+ send it, extending "
            f"{contract.contract}; fixtures/camera/{COUNTED_CONTRACT.name} over "
            f"{_contract_file(contract)}",
            "No receipt authorizes automatic stock counting: a person accepts a counted policy.",
            f"Prompt sha256: {contract.prompt_sha256}; counted prompt suffix sha256: "
            f"{counted.prompt_suffix_sha256}",
            f"Model asked: {model}; answered as: {', '.join(served) or '-'}",
            *(
                f"Counted policy for {name}: {counted.policy_id(name, sampling)}"
                for name in served or [model]
            ),
        ]
    else:
        extension = load_catalog_contract(room_catalog, baseline=contract)
        sent = [
            f"Contract sent: {room_catalog.contract} (legacy review evaluation), extending "
            f"{contract.contract}; fixtures/camera/{ROOM_CATALOG_CONTRACT.name} over "
            f"{_contract_file(contract)}: what installed 0.3.15 Helpers send, and 0.3.16+ "
            "against a route from before #953",
            "This legacy scorecard does not evaluate or authorize automatic stock counting.",
            f"Prompt sha256: {contract.prompt_sha256}; catalog prompt suffix sha256: "
            f"{extension.prompt_suffix_sha256}",
            f"Model asked: {model}; answered as: {', '.join(served) or '-'}",
            *(
                f"Catalog policy for {name}: {extension.policy_id(name, sampling)}"
                for name in served or [model]
            ),
        ]
    return [
        *sent,
        f"Clips: {config.lead_s:g} s before the reach, {config.trail_s:g} s after, target "
        f"frame interval {config.every_s:g} s, at most {config.max_frames}, {config.max_edge} px, "
        f"JPEG {config.jpeg_quality}; movements kept within the transmitted frames, "
        f"duplicate-time slack {config.window_slack_s:g} s",
        "",
        "DIAGNOSTIC ONLY: approximate names; quantity one is assumed, not adjudicated.",
        *_table(rows),
    ]


def _contract_file(contract: ClipContract) -> str:
    """The committed file a run's clip contract came from: production's, or a variant's."""
    if isinstance(contract, VariantClipContract):
        return f"fixtures/camera/{VARIANTS.name}/{contract.variant}.json (eval-only variant)"
    return f"fixtures/camera/{CONTRACT.name}"


def _exact_summary(
    runs: list[Run], truth: Mapping[str, ExactClipTruth], *, catalog_mode: bool = False
) -> list[str]:
    rows = [["Exact adjudicated scoring", *(_fps(run.every_s) for run in runs)]]
    totals: list[dict[str, int | str]] = []
    for run in runs:
        count: Counter[str] = Counter()
        for labels, _, reads in run.clips:
            reviewed = truth.get(labels.clip)
            if reviewed is None:
                count["missing truth"] += 1
                continue
            score = score_reads(labels, reads, truth=reviewed)
            count["adjudicated clips"] += 1
            count["false changes"] += len(score.stray_changes)
            pairs: dict[str, list[ActionScore]] = {}
            for action in score.actions:
                if action.truth is None:
                    continue
                count["actions"] += 1
                count[action.verdict] += 1
                if action.truth.pair_id is not None:
                    pairs.setdefault(action.truth.pair_id, []).append(action)
            count["pairs"] += len(pairs)
            count["complete pairs"] += sum(
                len(actions) == 2 and all(action.verdict == "right" for action in actions)
                for actions in pairs.values()
            )
        unresolved = sum(count[verdict] for verdict in UNRESOLVED)
        totals.append(
            {
                **count,
                "status": "INSUFFICIENT_TRUTH"
                if count["missing truth"] or not run.clips
                else "PASS"
                if count["right"] == count["actions"] and not count["false changes"]
                # Unresolved actions are never right, but they are not errors either.
                else "INSUFFICIENT_TRUTH"
                if count["right"] + unresolved == count["actions"] and not count["false changes"]
                else "FAIL",
            }
        )
    for key, name in (
        ("status", "exact sample result"),
        ("adjudicated clips", "completely adjudicated clips"),
        ("missing truth", "clips without exact truth"),
        ("actions", "adjudicated stock actions"),
        ("right", "exact SKU/identity/unit/direction/quantity once"),
        ("quantity unresolved", "quantity unresolved (not scored)"),
        ("identity unresolved", "identity unresolved (not scored)"),
        ("wrong product", "wrong product/brand/variant/size"),
        ("wrong unit", "wrong package unit"),
        ("wrong quantity", "wrong quantity"),
        ("wrong direction", "wrong direction"),
        ("read twice", "duplicate actions"),
        ("asked", "only asked; action not identified"),
        ("missed", "silent missed actions"),
        ("false changes", "changes without a stock action"),
        ("pairs", "explicit take/return pairs"),
        ("complete pairs", "complete exact take/return pairs"),
    ):
        if catalog_mode and key == "status":
            name = "exact observed-label sample result"
        elif catalog_mode and key == "right":
            name = "exact observed identity/unit/direction/quantity once"
        rows.append([name, *(str(total.get(key, 0)) for total in totals)])
    selected = {labels.clip for run in runs for labels, _, _ in run.clips}
    excluded = [
        f"{item.clip} ({item.reason})"
        for item in (truth.excluded if isinstance(truth, ExactTruth) else ())
        if item.clip in selected
    ]
    return [
        "Acceptance: NOT_ACCEPTED. This evaluates recorded samples; the real authenticated",
        "route, database count/review path, concurrent load and installed hardware are not tested.",
        "Exact PASS means every action in this sample matched once with no false changes.",
        "Zero adjudicated actions or pairs gives no evidence for that category;",
        "replay is not fresh inference. An action whose quantity or identity truth v2 left",
        "unresolved is never scored right; a direction, quantity or identity it settled can",
        "still be wrong.",
        *(["Excluded from exact truth: " + ", ".join(excluded)] if excluded else []),
        *_table(rows),
    ]


def _catalog_summary(
    runs: list[Run], truth: Mapping[str, ExactClipTruth], catalog: FrozenRoomCatalog
) -> list[str]:
    rows = [["Adjudicated catalog selection", *(_fps(run.every_s) for run in runs)]]
    totals: list[dict[str, int | str]] = []
    for run in runs:
        count: Counter[str] = Counter()
        for labels, _, reads in run.clips:
            reviewed = truth.get(labels.clip)
            score = score_reads(labels, reads, truth=reviewed)
            if reviewed is None or reviewed.room_catalog_sha256 is None:
                count["missing truth"] += 1
            if reviewed is not None:
                count["false changes"] += len(score.stray_changes)
            pairs: dict[str, list[ActionScore]] = {}
            for action in score.actions:
                if action.event.kind not in EXPECTED:
                    continue
                count["actions"] += 1
                count[action.catalog_verdict] += 1
                if action.verdict == "right" and action.catalog_verdict == "right":
                    count["joint right"] += 1
                elif action.verdict in UNRESOLVED and action.catalog_verdict == "right":
                    count["tuple unresolved"] += 1
                if action.truth is not None and action.truth.pair_id is not None:
                    pairs.setdefault(action.truth.pair_id, []).append(action)
            count["complete pairs"] += sum(
                len(actions) == 2
                and all(a.verdict == "right" and a.catalog_verdict == "right" for a in actions)
                for actions in pairs.values()
            )
        count["adjudicated targets"] = count["actions"] - count["unverified"]
        totals.append(
            {
                **count,
                "status": "INSUFFICIENT_TRUTH"
                if count["missing truth"]
                or count["unverified"]
                or catalog.truncated
                or not run.clips
                else "PASS"
                if count["joint right"] == count["actions"] and not count["false changes"]
                # An unresolved observed tuple is never right, but it is not an error either.
                else "INSUFFICIENT_TRUTH"
                if count["joint right"] + count["tuple unresolved"] == count["actions"]
                and not count["false changes"]
                else "FAIL",
            }
        )
    for key, name in (
        ("status", "exact catalog sample result"),
        ("missing truth", "clips without catalog-bound truth"),
        ("adjudicated targets", "actions with adjudicated catalog targets"),
        ("unverified", "actions without adjudicated catalog targets"),
        ("right", "selected catalog target correct once"),
        ("joint right", "observed tuple and catalog target correct once"),
        ("tuple unresolved", "catalog target correct once, observed tuple unresolved"),
        ("wrong target", "wrong catalog selections"),
        ("abstained", "catalog abstentions"),
        ("missing selection", "published actions without catalog selections"),
        ("read twice", "duplicate actions with catalog truth"),
        ("asked", "catalog-labelled actions only asked about"),
        ("missed", "catalog-labelled actions silently missed"),
        ("false changes", "catalog changes without a stock action"),
        ("complete pairs", "complete exact catalog take/return pairs"),
    ):
        rows.append([name, *(str(total.get(key, 0)) for total in totals)])
    return [
        *(
            ["Catalog target correctness: UNVERIFIED; no adjudicated inventory-item IDs."]
            if not any(total.get("adjudicated targets") for total in totals)
            else []
        ),
        "Catalog PASS requires the observed tuple and explicit target once for every action,",
        "complete catalog-bound truth, and no false changes. An absent target must be explicitly",
        "adjudicated as not on the list; missing truth and an uncertain reply are never a match.",
        "A right target on an action whose observed tuple truth v2 left unresolved is",
        "INSUFFICIENT_TRUTH, never PASS.",
        "Observed-label PASS does not accept the selected catalog target or SKU.",
        *_table(rows),
    ]


#: The receipt's name for each reviewer-outcome bucket, in the order they are decided.
REVIEWER_ROWS = (
    ("duplicate", "duplicate: two or more cards"),
    ("silent_miss", "silent miss: no card"),
    # Printed only when a column holds one, so a one-camera receipt reads as it did.
    ("held", "held: the room has more than one camera, so no one tap"),
    ("question", "question only"),
    ("needs_a_pick", "needs a pick: no surviving suggestion"),
    ("count_asked", "count asked: row preselected, the person types how many"),
    ("count_asked_wrong", "count asked on a WRONG row or direction"),
    ("count_asked_unverified", "count asked, unverified (no adjudicated target)"),
    # Printed only when a column holds one, as held is.
    (
        "evidence_refused",
        "evidence refused: the database rejects the count, so the card cannot be approved",
    ),
    ("one_tap_correct", "one tap, correct"),
    ("one_tap_wrong", "one tap, WRONG (writes a wrong count)"),
    ("one_tap_unverified", "one tap, unverified (no adjudicated target)"),
    ("gate_unknown", "movement card, survival unknown (no gate facts)"),
)
FALSE_CARD_ROWS = (
    ("one_tap", "false one-tap cards"),
    ("count_asked", "false cards asking a count"),
    ("evidence_refused", "false cards with refused count evidence"),
    ("needs_a_pick", "false cards needing a pick"),
    ("gate_unknown", "false movement cards, survival unknown"),
    ("question", "false questions"),
)
#: What a false card can be on: an event that moves no stock, or a distractor's category.
FALSE_CARD_ON = (*OTHER_EVENTS, *FALSE_ALARM_CATEGORIES)
#: The receipt's name for each count bucket (``QUANTITY_BUCKETS``), in their order.
QUANTITY_ROWS = (
    ("quantity_missing", "quantity missing (no movement card)"),
    ("quantity_repeated", "quantity repeated (two or more movement cards)"),
    ("quantity_asked", "quantity asked (no count evidence: the person types it)"),
    ("quantity_refused", "quantity refused (the database rejects the count evidence)"),
    ("quantity_correct", "quantity correct"),
    ("quantity_off", "quantity OFF"),
    ("quantity_unverified", "quantity unverified (truth leaves it unresolved)"),
)
#: The receipt's name for each starting-count bucket (``BEFORE_BUCKETS``), in their order.
BEFORE_ROWS = (
    ("before_unobserved", "before count not read: the trigger checks nothing"),
    ("before_unchecked", "evidence the database refuses: the trigger checks nothing"),
    ("before_unknown", "no recorded row to check: no one tap, or no gate facts"),
    ("before_agrees", "before count agrees with the record"),
    (
        "before_differs",
        "before count DIFFERS from the record: automatic apply would wait; "
        "a person can confirm if the other approval guards pass",
    ),
)


def score_run(
    run: Run,
    truth: Mapping[str, ExactClipTruth],
    gate: GateState | None,
    rule: UnitRule,
    *,
    counted: bool = False,
) -> dict[str, ClipScore]:
    """Each clip of ``run``, by name, scored against one record of the room's stock.

    The clips are scored in the order of their names (their recording times), so each
    one tap the database can accept moves the record that later before counts are
    compared with, including when the shelf count differs from the room record.
    """
    record = _record(gate)
    return {
        labels.clip: score_reads(
            labels,
            reads,
            truth=truth.get(labels.clip),
            gate=gate,
            rule=rule,
            record=record,
            counted=counted,
        )
        for labels, _, reads in sorted(run.clips, key=lambda clip: clip[0].clip)
    }


#: A shelf-count status as the truth basis says it: reconciled or not, else not recorded.
_RECONCILED = {"reconciled": True, "mismatch": False, "unresolved": False, "not_recorded": None}


def _truth_basis(
    labels: ClipLabels, truth: Mapping[str, ExactClipTruth], sealed: Collection[str] = ()
) -> str:
    # Truth v1 attests nothing (see truth_basis). A holdout clip is the sealed holdout
    # only in its one sealed run (``sealed``); any other read of one is exposed.
    exposure: Literal["dev", "regression-exposed", "sealed holdout"] = (
        "sealed holdout"
        if labels.clip in sealed
        else "regression-exposed"
        if labels.split == "holdout"
        else "dev"
    )
    reviewed = truth.get(labels.clip)
    if reviewed is None:
        return truth_basis(source="ai_labels", exposure=exposure)
    if reviewed.version == 1:
        return truth_basis(source="truth_v1", exposure=exposure)
    assert reviewed.shelf_count is not None
    return truth_basis(
        source="truth_v2",
        blind_to_model_outputs=reviewed.blind_to_model_outputs,
        watched_original_video=reviewed.watched_original_video,
        shelf_count_reconciled=_RECONCILED[reviewed.shelf_count],
        exposure=exposure,
    )


@dataclass(frozen=True)
class _Column:
    """One cadence's actions at one placement: a column of the reviewer-outcome table."""

    title: str
    every_s: float
    place: str
    scores: tuple[tuple[ClipLabels, ClipScore], ...]
    readings: tuple[tuple[ClipLabels, ClipReads], ...]

    @property
    def outcomes(self) -> list[ReviewerOutcome]:
        return [
            action.reviewer
            for _, score in self.scores
            for action in score.actions
            if action.reviewer is not None
        ]

    @property
    def scored_actions(self) -> list[ActionScore]:
        """The takes and put-backs: the actions with a reviewer outcome."""
        return [action for _, score in self.scores for action in score.actions if action.reviewer]

    def counted_kinds(self) -> list[str]:
        """The evidence kind of each take or put-back's one counted movement card."""
        kinds: list[str] = []
        for action in self.scored_actions:
            if action.before is None:
                continue
            [change] = action.changes
            assert change.movement is not None and change.movement.evidence is not None
            kinds.append(change.movement.evidence.kind)
        return kinds

    def catalog_calls(self) -> list[CatalogCall]:
        calls: list[CatalogCall] = []
        for _, score in self.scores:
            for action in score.actions:
                code = action.catalog_code
                if code is None or action.reviewer is None or action.truth is None:
                    continue
                movement = action.changes[0].movement
                target = action.truth.catalog_target
                assert movement is not None and movement.catalog_status is not None
                assert target is not None
                # The choice's own gate code: a duplicate's bucket carries none.
                judged = action.catalog_gate not in (None, GATE_UNKNOWN)
                calls.append(
                    CatalogCall(
                        movement.catalog_status,
                        code,
                        on_list=target.inventory_item_id is not None,
                        survives=action.catalog_gate == "G1"
                        if judged and movement.catalog_status == "matched"
                        else None,
                        held=action.reviewer.held,
                    )
                )
        return calls


def _columns(
    runs: list[Run],
    truth: Mapping[str, ExactClipTruth],
    gate: GateState | None,
    rule: UnitRule,
    *,
    counted: bool = False,
) -> list[_Column]:
    columns: list[_Column] = []
    for run in runs:
        scores = score_run(run, truth, gate, rule, counted=counted)
        scored = [(labels, scores[labels.clip]) for labels, _, _ in run.clips]
        for place in ("close shelf", "far"):
            chosen = tuple(item for item in scored if placement(item[0].setup) == place)
            if chosen:
                readings = tuple(
                    (labels, reads)
                    for labels, _, reads in run.clips
                    if placement(labels.setup) == place
                )
                columns.append(
                    _Column(f"{_fps(run.every_s)} {place}", run.every_s, place, chosen, readings)
                )
    return columns


#: The buckets of a card that asks the person how many (reviewer-outcomes-v2).
COUNT_ASKED_BUCKETS = frozenset({"count_asked", "count_asked_wrong", "count_asked_unverified"})


def asked_count_matches(actions: Iterable[ActionScore], *, counted: bool) -> Rate:
    """Of the cards that ask the count and have a resolved true count, how many carried
    the right model number anyway. Informational: the reviewer never sees that number."""
    matched = total = 0
    for action in actions:
        if action.reviewer is None or action.reviewer.bucket not in COUNT_ASKED_BUCKETS:
            continue
        truth = _true_quantity(action.truth, counted=counted)
        movement = action.changes[0].movement if len(action.changes) == 1 else None
        if truth is None or movement is None:
            continue
        total += 1
        matched += movement.quantity == truth
    return Rate(matched, total)


def _one_tap_wrong(count: Counter[str]) -> tuple[str | None, Rate]:
    """Wrong one-tap cards among verified ones, or why no rate may be printed."""
    rate = Rate(count["one_tap_wrong"], count["one_tap_correct"] + count["one_tap_wrong"])
    if count["gate_unknown"]:
        return "UNKNOWN", rate
    if count["one_tap_unverified"]:
        return "INSUFFICIENT_TRUTH", rate
    return None, rate


def _per_hour(count: int, hours: float) -> str:
    if hours <= 0:
        return "-"
    return f"{count / hours:.1f} (<={poisson_upper(count) / hours:.1f})"


def _bar_lines(
    columns: Sequence[_Column],
    truth: Mapping[str, ExactClipTruth],
    raw_labels: Sequence[Mapping[str, Any]] = (),
) -> list[str]:
    raw_by_clip = {line["clip"]: line for line in raw_labels}
    bars: list[str] = []
    for column in columns:
        if column.place != "close shelf":
            continue
        coded = _coded_outcomes(column, raw_by_clip)
        # Block set M's actions are reported on their own lines, never in the bars
        # (D-WS13-14 (a)); an action without a code, every historical label, stays in.
        in_bars = [result for result, code in coded if code not in SEPARATE_ACTION_CODES]
        count = Counter(result.bucket for result in in_bars)
        n = len(in_bars)
        for bar in BARS:
            if bar.measure == "one_tap_wrong":
                why, rate = _one_tap_wrong(count)
                verdict = why or bar_verdict(bar, rate.k, rate.n)
            else:
                verdict = bar_verdict(bar, count[bar.measure], n)
            bars.append(
                f"  {_fps(column.every_s)}: {bar.measure} at most {bar.max_failures} "
                f"of at least {bar.min_n}: {verdict}"
            )
        trials_n = failed = excluded = mirror_n = mirror_failed = idle_cards = near = 0
        idle_seconds = 0.0
        raw_lines = []
        scored: dict[tuple[str, int], str | None] = {}
        for labels, score in column.scores:
            raw = raw_by_clip.get(labels.clip)
            if raw is None:
                continue
            raw_lines.append(raw)
            times = [outcome.t for outcome, _ in score.false_cards]
            trials, skipped = scripted_no_change_trials(raw)
            trials_n += len(trials)
            failed += sum(trial_false_cards(trials, times, LABEL_SLACK_S))
            excluded += skipped
            mirrors, _ = scripted_no_change_trials(raw, MIRROR_NO_CHANGE_CODES)
            mirror_n += len(mirrors)
            mirror_failed += sum(trial_false_cards(mirrors, times, LABEL_SLACK_S))
            idle_seconds += sum(end - start for start, end in idle_intervals(raw))
            idle_cards += false_cards_in_idle(raw, times)
            near += false_cards_near_environment(raw, times)
            scored.update(
                {(labels.clip, i): action.quantity for i, action in enumerate(score.actions)}
            )
        tp = two_package_controls(raw_lines, scored, truth)
        bars.extend(
            [
                f"  {_fps(column.every_s)}: no_change_false_card: "
                f"{rate_bar_verdict(RATE_BARS[0], failed, trials_n)}; excluded {excluded}",
                f"  {_fps(column.every_s)}: idle: "
                f"{idle_bar_verdict(idle_cards, idle_seconds / 3600, near)}",
                f"  {_fps(column.every_s)}: two_package: {two_package_verdict(tp)}",
                f"  {_fps(column.every_s)}: mirror reflections (N4): {mirror_failed} of "
                f"{mirror_n} trials with a false card",
            ]
        )
        for name, codes, group in (
            ("two people at one shelf", "M1-M3", TWO_PERSON_CODES),
            ("back-to-back without withdrawal", "B1-B2", NO_WITHDRAWAL_CODES),
        ):
            outcomes = [result for result, code in coded if code in group]
            line = separate_group_line(name, codes, outcomes, in_bars=False)
            bars.append(f"  {_fps(column.every_s)}: {line}")
    return bars


def _coded_outcomes(
    column: _Column, raw_by_clip: Mapping[str, Mapping[str, Any]]
) -> list[tuple[ReviewerOutcome, str | None]]:
    """Each take or put-back's reviewer outcome with its scripted trial code: ``None``
    for a clip with no raw labels line, or an event without a code."""
    coded: list[tuple[ReviewerOutcome, str | None]] = []
    for labels, score in column.scores:
        raw = raw_by_clip.get(labels.clip)
        codes = action_codes(raw) if raw is not None else [None] * len(score.actions)
        if len(codes) != len(score.actions):
            raise ValueError(
                f"{labels.clip}: its labels line has {len(codes)} events, but "
                f"{len(score.actions)} were scored"
            )
        coded += [
            (action.reviewer, code)
            for action, code in zip(score.actions, codes, strict=True)
            if action.reviewer is not None
        ]
    return coded


def _reviewer_summary(
    runs: list[Run],
    truth: Mapping[str, ExactClipTruth],
    room_catalog: FrozenRoomCatalog | None,
    *,
    gate_facts: GateFacts | None = None,
    rule: UnitRule = DEPLOYED_UNIT_RULE,
    sealed: Collection[str] = (),
    clip_contract: str = ROOM_CATALOG_V1,
    raw_labels: Sequence[Mapping[str, Any]] = (),
) -> list[str]:
    """The primary metric: what a reviewer is left with for each take and put-back.
    ``sealed``: the clips of the sealed holdout this run reads under its ledger entry.
    Then each action's count and, for a counted run, the diagnostic comparison of
    each counted card's before count with the room record."""
    columns = _columns(
        runs,
        truth,
        gate_state(room_catalog, gate_facts),
        rule,
        counted=clip_contract == ROOM_CATALOG_V2,
    )
    rows: list[list[str]] = [["Reviewer outcome per take or put-back", *(c.title for c in columns)]]

    def row(name: str, values: Iterable[object]) -> None:
        rows.append([name, *(str(value) for value in values)])

    counts = [Counter(result.bucket for result in column.outcomes) for column in columns]
    totals = [len(column.outcomes) for column in columns]
    row("take/put-back actions", totals)
    for key, name in REVIEWER_ROWS:
        if key in ("held", "evidence_refused") and not any(count[key] for count in counts):
            continue
        row(f"  {name}", (Rate(count[key], n) for count, n in zip(counts, totals, strict=True)))
    row(
        "one-tap wrong among verified one-tap cards",
        (why or rate for why, rate in map(_one_tap_wrong, counts)),
    )
    quantities = [
        Counter(action.quantity for action in column.scored_actions) for column in columns
    ]
    row("count per take or put-back, in stock units", totals)
    for key, name in QUANTITY_ROWS:
        row(f"  {name}", (Rate(count[key], n) for count, n in zip(quantities, totals, strict=True)))
    counted = clip_contract == ROOM_CATALOG_V2
    row(
        "cards that ask the count whose model number matched truth (the reviewer never sees it)",
        (asked_count_matches(column.scored_actions, counted=counted) for column in columns),
    )
    if counted:
        befores = [
            Counter(action.before for action in column.scored_actions if action.before)
            for column in columns
        ]
        kinds = [Counter(column.counted_kinds()) for column in columns]
        found = [sum(count.values()) for count in befores]
        row("counted cards on takes and put-backs", found)
        row(
            "movements read with an unchecked count (the card asks how many; "
            "an uncertain direction is asked without its product)",
            (
                f"{sum(reads.quantity_unchecked for _, reads in column.readings)} of "
                f"{sum(reads.movements_read for _, reads in column.readings)} movements read"
                for column in columns
            ),
        )
        for key, name in BEFORE_ROWS:
            row(f"  {name}", (Rate(count[key], n) for count, n in zip(befores, found, strict=True)))
        row("  sealed drink packs among them", (kind["beverage_pack"] for kind in kinds))
    false = [
        false_cards(card for _, score in column.scores for _, card in score.false_cards)
        for column in columns
    ]
    hours = [sum(labels.duration_s for labels, _ in column.scores) / 3600 for column in columns]
    row("false cards (no take or put-back behind them)", (found.total for found in false))
    row("  per labelled hour", map(_per_hour, (found.total for found in false), hours))
    for key, name in FALSE_CARD_ROWS:
        kind = [found.by_type.get(key, 0) for found in false]
        row(f"  {name}", kind)
        row(f"  {name} per labelled hour", map(_per_hour, kind, hours))
    for on in FALSE_CARD_ON:
        if any(found.by_category.get(on) for found in false):
            row(f"  on {on}", (found.by_category.get(on, 0) for found in false))
    if room_catalog is not None:
        metrics = [catalog_metrics(column.catalog_calls()) for column in columns]
        row(
            "catalog choices against adjudicated targets", (sum(m.counts.values()) for m in metrics)
        )
        for code, name in CATALOG_CODES.items():
            row(f"  {code} {name}", (m.counts[code] for m in metrics))
        row("  matches naming the adjudicated item", (m.precision for m in metrics))
        row("  on-list targets matched at all", (m.coverage for m in metrics))
        row("  off-list targets called not on the list", (m.abstention for m in metrics))
        row(
            "  correct matches that survive the gate",
            ("UNKNOWN" if m.survival_unknown else m.survival for m in metrics),
        )
        row(
            "  WRONG matches that survive the gate",
            ("UNKNOWN" if m.survival_unknown else m.dangerous_survival for m in metrics),
        )
    if room_catalog is None:
        facts = (
            "Gate facts: none. The no-catalog baseline prompt, which production never sends, "
            "makes no catalog choice, so every movement card's survival is unknown."
        )
    elif gate_facts is None:
        facts = (
            "Gate facts: not supplied (--gate-facts), so a matched choice's survival is unknown; "
            "a choice that matched nothing needs a pick."
        )
    else:
        cameras = gate_facts.cameras_in_room
        facts = (
            f"Gate facts: profile {gate_facts.profile} ({PROFILE_MEANING[gate_facts.profile]}); "
            f"{len(gate_facts.rows)} rows; {cameras} camera{'' if cameras == 1 else 's'} in the "
            "room."
        )
    bases = Counter(
        {
            labels.clip: _truth_basis(labels, truth, sealed)
            for run in runs
            for labels, _, _ in run.clips
        }.values()
    )
    bars = _bar_lines(columns, truth, raw_labels)
    authority = CURRENT_GATE_AUTHORITY if counted else AUTHORITY
    counting = (
        [
            "Counts: each take or put-back's cards against its true stock units (exact truth, "
            "else the labels' assumed one package, diagnostic only); adjudicated sealed "
            "drink packs "
            "are expanded to their printed inner stock units. Before counts: each counted "
            "card's against the room record; only automatic writes must match it "
            f"({Path(STOCK_TRIGGER_AUTHORITY).name.split('_')[0]}:882-900). A person can confirm "
            "a difference if the other approval guards pass. The record is "
            "modelled as the gate facts' on-hand moved by one taps the database can accept "
            "in capture order across the run's clips, by clip name; the gate facts' counts "
            "are the room's books, not the shelf."
        ]
        if counted
        else [
            "Counts: each take or put-back's cards against its true stock units (exact truth, "
            "else the labels' assumed one package, diagnostic only)."
        ]
    )
    return [
        "Reviewer outcome (agent/scripts/reviewer_scorecard.py): each labelled take or put-back",
        "gets exactly one bucket, decided in the order below. A share is actions/total with its",
        "exact one-sided 95% upper bound (Clopper-Pearson); missing truth or gate facts are",
        "never a rate.",
        f"Gate: the Python replica of migration {Path(authority).name.split('_')[0]}"
        + (
            " (counted branch: the database's check of the evidence, migration "
            f"{Path(QUANTITY_AUTHORITY).name.split('_')[0]}, and the each-row exception)"
            if counted
            else ""
        )
        + f", unit rule {rule}"
        + (
            " (deployed)."
            if rule == DEPLOYED_UNIT_RULE
            else " (not deployed: what the gate would do under it)."
        ),
        facts,
        *counting,
        "Placement: the close shelf is reported on its own; far placements are unsupported and "
        "informational.",
        "Truth basis: "
        + " | ".join(
            f"{basis} ({n} clip{'' if n == 1 else 's'})" for basis, n in sorted(bases.items())
        ),
        *_table(rows),
        BAR_QUALIFIERS[0],
        *(bars or ["  no close-shelf actions in this run"]),
        BAR_QUALIFIERS[1],
        "Standing caveats: " + " ".join(STANDING_CAVEATS),
    ]


def outcomes_path(replies: Path, output: Path) -> Path:
    """Where a run's reviewer outcomes go: beside its replies, named after its receipt.

    Private, like the replies: refused inside a git checkout.
    """
    path = replies.parent / f"{output.stem}.outcomes.json"
    refuse_inside_git(path)
    return path


def reviewer_outcomes(
    runs: list[Run],
    truth: Mapping[str, ExactClipTruth],
    room_catalog: FrozenRoomCatalog | None,
    *,
    provenance: dict[str, str | None],
    gate_facts: GateFacts | None = None,
    rule: UnitRule = DEPLOYED_UNIT_RULE,
    sealed: Collection[str] = (),
) -> dict[str, Any]:
    """Every action's outcome and every false card, for ``reviewer_scorecard compare``.

    Ids, codes and numbers only: no label text.
    """
    gate = gate_state(room_catalog, gate_facts)
    documented: list[tuple[float, list[str], list[ActionRecord], list[FalseCardRecord]]] = []
    for run in runs:
        actions: list[ActionRecord] = []
        cards: list[FalseCardRecord] = []
        scores = score_run(
            run, truth, gate, rule, counted=provenance.get("clip_contract") == ROOM_CATALOG_V2
        )
        for labels, _, _ in run.clips:
            score = scores[labels.clip]
            basis = _truth_basis(labels, truth, sealed)
            for index, action in enumerate(score.actions):
                if action.reviewer is not None:
                    actions.append(
                        ActionRecord(
                            labels.clip,
                            index,
                            action.event.kind,
                            placement(labels.setup),
                            basis,
                            action.reviewer,
                            action.catalog_code,
                            action.quantity,
                            action.before,
                        )
                    )
            for outcome, card in score.false_cards:
                cards.append(
                    FalseCardRecord(
                        labels.clip,
                        outcome.t,
                        card.category,
                        card_type(card.card),
                        card.card.gate.code if card.card.gate else None,
                    )
                )
        clips = [labels.clip for labels, _, _ in run.clips]
        documented.append((run.every_s, clips, actions, cards))
    return outcomes_document(provenance=provenance, runs=documented)


def _reviewer_line(result: ReviewerOutcome) -> str:
    said = result.bucket
    if result.gate in GATE_CODES:
        said += f" ({result.gate} {GATE_CODES[result.gate]})"
    elif result.gate == GATE_UNKNOWN:
        said += " (survival unknown)"
    if result.wrong:
        said += "; one tap would write a wrong " + " and ".join(result.wrong)
    if result.bucket == "held":
        said += ": the room has more than one camera"
    elif result.held:
        said += "; held: the room has more than one camera"
    return f"    reviewer: {said}"


def _when(outcome: Outcome) -> str:
    return f"{outcome.t:.2f} s (reach {outcome.reach[0]:.2f}-{outcome.reach[1]:.2f})"


def _provider_reads(reads: ClipReads) -> tuple[RecordedRead, ...]:
    # Old programmatic callers may have counts but no measurement objects.
    missing_fresh = reads.fresh_reads - sum(not read.replayed for read in reads.provider_reads)
    missing_saved = reads.saved_reads - sum(read.replayed for read in reads.provider_reads)
    return reads.provider_reads + (
        *(RecordedRead(None, False) for _ in range(missing_fresh)),
        *(RecordedRead(None, True) for _ in range(missing_saved)),
    )


def _latency(reads: tuple[RecordedRead, ...]) -> str:
    if not reads:
        return "-"
    if any(read.measurement is None for read in reads):
        return "UNKNOWN"
    values = sorted(read.measurement.elapsed_s for read in reads if read.measurement is not None)
    # Nearest-rank p95: no interpolated tail latency from a tiny sample.
    return (
        f"{statistics.median(values):.3f}/"
        f"{values[math.ceil(len(values) * 0.95) - 1]:.3f}/{values[-1]:.3f}"
    )


def _share(value: float | None) -> str:
    return "UNKNOWN" if value is None else f"{value:.1%}"


def _not_stopped(reads: tuple[RecordedRead, ...]) -> str:
    """The 200s that did not end with ``stop``, by how they ended; ``UNKNOWN`` when no
    reply recorded a finish reason (reply books saved before they were kept)."""
    ended = finish_reasons(reads)
    if not ended:
        return "UNKNOWN"
    other = sorted((reason, count) for reason, count in ended.items() if reason != "stop")
    return ", ".join(f"{reason} {count}" for reason, count in other) or "none"


def _by_outcome(reads: tuple[RecordedRead, ...]) -> str:
    outcomes = attempt_outcomes(reads)
    return ", ".join(f"{name} {count}" for name, count in sorted(outcomes.items())) or "none"


def _measurement_summary(
    runs: list[Run], truth: Mapping[str, ExactClipTruth], *, catalog_mode: bool = False
) -> list[str]:
    rows = [["Provider cost and timing", *(_fps(run.every_s) for run in runs)]]
    all_reads = [
        tuple(read for _, _, clip in run.clips for read in _provider_reads(clip)) for run in runs
    ]
    fresh = [tuple(read for read in reads if not read.replayed) for reads in all_reads]
    saved = [tuple(read for read in reads if read.replayed) for reads in all_reads]

    def row(name: str, values: Iterable[object]) -> None:
        rows.append([name, *(str(value) for value in values)])

    def attempts(reads: tuple[RecordedRead, ...]) -> str:
        if any(read.measurement is None for read in reads):
            return "UNKNOWN"
        return str(
            sum(len(read.measurement.attempts) for read in reads if read.measurement is not None)
        )

    row("HTTP attempts made this run (retries included)", map(attempts, fresh))
    row("HTTP attempts in saved calls replayed", map(attempts, saved))
    row("new inference estimate USD", (usd(total_cost(reads)) for reads in fresh))
    row("original estimate USD for replayed calls", (usd(total_cost(reads)) for reads in saved))
    row("combined original estimate USD", (usd(total_cost(reads)) for reads in all_reads))
    row(
        "calls with unknown cost",
        (
            sum(read.measurement is None or read.measurement.cost_usd is None for read in reads)
            for reads in all_reads
        ),
    )
    row("thinking_tokens_observed", map(thinking_observed, all_reads))
    # What a reasoning arm is judged on beside the reviewer buckets (WS4-T7).
    row("thinking tokens per read, p50/p95/max (n known)", map(thinking_summary, all_reads))
    row("thinking share of output tokens", map(_share, map(thinking_share, all_reads)))
    row(
        f"largest output per read (completion + thinking); reads over {RESERVE_OUTPUT_TOKENS}",
        (
            f"{'UNKNOWN' if (most := largest_output(reads)) is None else most}; "
            f"{reads_over(reads, RESERVE_OUTPUT_TOKENS)}"
            for reads in all_reads
        ),
    )
    row("replies not stopped normally, by finish_reason", map(_not_stopped, all_reads))
    row("HTTP attempts by outcome", map(_by_outcome, all_reads))
    row("cost per read incl. thinking, p50/p95/max (USD)", map(cost_per_read_quantiles, all_reads))
    row("provider call seconds this run, p50/p95/max", map(_latency, fresh))
    row("original provider call seconds replayed, p50/p95/max", map(_latency, saved))
    per_correct: list[str] = []
    per_catalog_correct: list[str] = []
    for run, reads in zip(runs, all_reads, strict=True):
        cost = total_cost(reads)
        covered = bool(run.clips) and all(labels.clip in truth for labels, _, _ in run.clips)
        correct = sum(
            action.verdict == "right" and action.truth is not None
            for labels, _, clip in run.clips
            if labels.clip in truth
            for action in score_reads(labels, clip, truth=truth[labels.clip]).actions
        )
        per_correct.append(
            usd(cost / correct if cost is not None and covered and correct else None)
        )
        if catalog_mode:
            catalog_covered = covered and all(
                truth[labels.clip].room_catalog_sha256 is not None
                and all(a.catalog_target is not None for a in truth[labels.clip].actions)
                for labels, _, _ in run.clips
            )
            catalog_correct = sum(
                a.verdict == "right" and a.catalog_verdict == "right"
                for labels, _, clip in run.clips
                if labels.clip in truth
                for a in score_reads(labels, clip, truth=truth[labels.clip]).actions
            )
            per_catalog_correct.append(
                usd(
                    cost / catalog_correct
                    if cost is not None and catalog_covered and catalog_correct
                    else None
                )
            )
    row(
        "original estimate USD per exact observed action"
        if catalog_mode
        else "original estimate USD per exact correct action",
        per_correct,
    )
    if catalog_mode:
        row("original estimate USD per exact catalog action", per_catalog_correct)
    prices = sorted(
        {
            f"{read.measurement.requested_model}: "
            f"input ${read.measurement.prices.input_usd_per_million}"
            f", output ${read.measurement.prices.output_usd_per_million} per million tokens; "
            f"source: {read.measurement.prices.source}"
            for reads in all_reads
            for read in reads
            if read.measurement is not None and read.measurement.prices is not None
        }
    )
    return [
        *_table(rows),
        "Cost is an estimate from reported usage and supplied USD rates, not a provider invoice.",
        "All attempts count, including unsuccessful replies. Missing usage/prices stays UNKNOWN.",
        "Rates apply to the requested model/tier; discounts and extra fees are not inferred.",
        "Provider call time includes retries/waits; attempt times in saved JSON exclude waits.",
        "This is NOT camera-to-review latency: capture, encoding, app upload/queue/database",
        "and Helper retry backoff are excluded. Replay uses original timing/cost, not new spend.",
        *(f"Price basis: {value}" for value in prices),
    ]


def _said(outcome: Outcome) -> str:
    if outcome.kind == "change":
        assert outcome.movement is not None
        return outcome.movement.describe()
    what = outcome.kind + (f": {outcome.note}" if outcome.note else "")
    if outcome.movement is not None:
        what += f" ({outcome.movement.describe()})"
    return what


def _details(
    run: Run,
    truth: Mapping[str, ExactClipTruth],
    *,
    catalog_mode: bool = False,
    gate: GateState | None = None,
    rule: UnitRule = DEPLOYED_UNIT_RULE,
    counted: bool = False,
) -> list[str]:
    lines = [f"{_fps(run.every_s)} (a frame every {run.every_s:g} s)"]
    scores = score_run(run, truth, gate, rule, counted=counted)
    for labels, route, reads in run.clips:
        score = score_reads(labels, reads)
        outcomes = scores[labels.clip]
        exact = (
            score_reads(labels, reads, truth=truth[labels.clip]) if labels.clip in truth else None
        )
        spacing = f"  frames {_spacing(reads.frame_gaps)} s apart" if reads.frame_gaps else ""
        lines.append(f"{labels.clip}  {labels.setup}  {labels.split}  {route}{spacing}")
        calls = _provider_reads(reads)
        lines.append(
            f"  provider: {len(calls)} calls; original estimate {usd(total_cost(calls))}; "
            f"original call seconds p50/p95/max {_latency(calls)}"
        )
        for index, action in enumerate(score.actions):
            event = action.event
            head = f"  {event.kind} {event.start_s:.2f}-{event.end_s:.2f}"
            if event.kind in EXPECTED:
                head += f": {action.verdict}"
            lines.append(head)
            lines.append(f"    label: {event.product}")
            if (result := outcomes.actions[index].reviewer) is not None:
                lines.append(_reviewer_line(result))
                counted_action = outcomes.actions[index]
                lines.append(
                    f"    count: {counted_action.quantity}"
                    + (f"; before: {counted_action.before}" if counted_action.before else "")
                )
            if exact is not None and (reviewed := exact.actions[index].truth) is not None:
                said = [
                    "unresolved" if value is None else str(value)
                    for value in (reviewed.sku, reviewed.quantity, reviewed.unit)
                ]
                lines.append(
                    f"    exact: {exact.actions[index].verdict}; SKU {said[0]}; "
                    f"{said[1]} {said[2]}; pair {reviewed.pair_id or '-'}"
                    + (f"; unresolved: {reviewed.unresolved_reason}" if reviewed.unresolved else "")
                )
                lines.append(
                    "    accepted identities: "
                    + json.dumps(
                        [identity.model_dump() for identity in reviewed.identities],
                        ensure_ascii=False,
                    )
                )
                if catalog_mode:
                    target = reviewed.catalog_target
                    expected = (
                        "UNVERIFIED"
                        if target is None
                        else target.inventory_item_id or "not_on_list"
                    )
                    lines.append(
                        f"    catalog: {exact.actions[index].catalog_verdict}; expected {expected}"
                    )
            for outcome in (*action.changes, *action.questions):
                match = ""
                if outcome.kind == "change" and outcome.movement is not None:
                    matched = product_matches(event.product, outcome.movement)
                    match = f"; product {'matches' if matched else 'differs'} (approximate)"
                lines.append(f"    at {_when(outcome)}: {_said(outcome)}{match}")
        for outcome, cause in score.stray_changes:
            if cause in OTHER_EVENTS.values():
                continue  # listed under its event above
            lines.append(f"  change with no action, at {_when(outcome)}: {_said(outcome)}")
            lines.append(f"    on: {cause}")
        for outcome in score.stray_questions:
            lines.append(f"  question with no action, at {_when(outcome)}: {_said(outcome)}")
    return lines


def reader_public_receipt(
    contract: ClipContract,
    model: str,
    runs: list[Run],
    *,
    provenance: Mapping[str, Any],
    exact_truth: Mapping[str, ExactClipTruth] | None = None,
    room_catalog: FrozenRoomCatalog | None = None,
    gate_facts: GateFacts | None = None,
    rule: UnitRule = DEPLOYED_UNIT_RULE,
    sealed: Collection[str] = (),
    clip_contract: str = ROOM_CATALOG_V1,
    raw_labels: Sequence[Mapping[str, Any]] = (),
    images_uploaded: int = 0,
    calibrated_usd_per_read: Decimal | None = None,
) -> dict[str, Any]:
    """Aggregate the same scored columns, counters and measurements as the private receipt."""
    truth = exact_truth or {}
    counted = room_catalog is not None and clip_contract == ROOM_CATALOG_V2
    columns = _columns(runs, truth, gate_state(room_catalog, gate_facts), rule, counted=counted)
    public_columns = []
    for column in columns:
        counts = Counter(result.bucket for result in column.outcomes)
        why, rate = _one_tap_wrong(counts)
        false = false_cards(card for _, score in column.scores for _, card in score.false_cards)
        entry = {
            "place": column.place,
            "every_s": column.every_s,
            "n_actions": len(column.outcomes),
            "reviewer": counts,
            "one_tap_wrong": why or {"k": rate.k, "n": rate.n, "upper_95": rate.upper},
            "quantity": Counter(action.quantity for action in column.scored_actions),
            "false_cards": {
                "total": false.total,
                "by_type": false.by_type,
                "by_category": false.by_category,
                "labelled_hours": sum(labels.duration_s for labels, _ in column.scores) / 3600,
            },
            "catalog": catalog_metrics(column.catalog_calls()).counts,
        }
        if counted:
            entry["before"] = Counter(
                action.before for action in column.scored_actions if action.before
            )
            entry["quantity_unchecked"] = {
                "movements": sum(reads.quantity_unchecked for _, reads in column.readings),
                "of_movements": sum(reads.movements_read for _, reads in column.readings),
            }
        asked = asked_count_matches(column.scored_actions, counted=counted)
        entry["count_asked_model_count"] = {"matched": asked.k, "of": asked.n}
        public_columns.append(entry)
    clips = [reads for run in runs for _, _, reads in run.clips]
    calls = tuple(call for reads in clips for call in _provider_reads(reads))
    fresh = tuple(call for call in calls if not call.replayed)
    replayed = tuple(call for call in calls if call.replayed)
    timings = sorted(call.measurement.elapsed_s for call in calls if call.measurement is not None)
    complete_timing = bool(timings) and len(timings) == len(calls)
    provider = {
        "fresh_reads": sum(reads.fresh_reads for reads in clips),
        "replayed_reads": sum(reads.saved_reads for reads in clips),
        "http_attempts": sum(
            len(call.measurement.attempts) for call in fresh if call.measurement is not None
        )
        if all(call.measurement is not None for call in fresh)
        else None,
        "resends_after_502": sum(reads.resent for reads in clips),
        "unusable_422": sum(reads.unusable_reads for reads in clips),
        "refused_424": sum(reads.refused_reads for reads in clips),
        "usd_new": float(value) if (value := total_cost(fresh)) is not None else None,
        "usd_replayed_original": float(value)
        if (value := total_cost(replayed)) is not None
        else None,
        "unknown_cost_calls": sum(
            call.measurement is None or call.measurement.cost_usd is None for call in calls
        ),
        "thinking_tokens_observed": thinking_observed(calls),
        "calibrated_usd_per_read": float(calibrated_usd_per_read)
        if calibrated_usd_per_read is not None
        else None,
        "call_seconds": {
            "p50": statistics.median(timings) if complete_timing else None,
            "p95": timings[math.ceil(len(timings) * 0.95) - 1] if complete_timing else None,
            "max": timings[-1] if complete_timing else None,
        },
    }
    served = sorted({name for reads in clips for name in reads.served})
    reading = (
        load_reading_contract(room_catalog, clip_contract, baseline=contract)
        if room_catalog
        else contract
    )
    config = ClipConfig()
    sampling = {
        "every_s": config.every_s,
        "max_edge": config.max_edge,
        "jpeg_quality": config.jpeg_quality,
    }
    tags = {"contract": contract.contract}
    if isinstance(reading, CatalogClipContract):
        tags["selection"] = reading.selection_rule
    if isinstance(reading, CountedCatalogClipContract):
        tags["quantity_rule"] = reading.quantity_rule
    return build_public_receipt(
        provenance={
            **provenance,
            "room_catalog_sha256": room_catalog.sha256 if room_catalog else None,
            "gate_facts_profile": gate_facts.profile if gate_facts else None,
            "unit_rule": rule,
            "clip_contract": clip_contract if room_catalog else contract.contract,
            "contract_variant": contract.variant
            if isinstance(contract, VariantClipContract)
            else None,
            "model_asked": model,
            "models_served": served,
            "policy_ids": sorted({reading.policy_id(name, sampling) for name in served or [model]}),
            "reading_tags": tags,
            "trigger_fingerprint": _variant_fingerprint(
                _trigger_fingerprint(),
                contract if isinstance(contract, VariantClipContract) else None,
            ),
            "read_fingerprint": _read_fingerprint(),
            "cadences": [run.every_s for run in runs],
            "truth_basis": dict(
                Counter(
                    {
                        labels.clip: _truth_basis(labels, truth, sealed)
                        for run in runs
                        for labels, _, _ in run.clips
                    }.values()
                )
            ),
        },
        generation=contract.generation,
        columns=public_columns,
        bars=_bar_lines(columns, truth, raw_labels),
        provider=provider,
        images_uploaded=images_uploaded,
    )


def receipt(
    contract: ClipContract,
    model: str,
    runs: list[Run],
    *,
    header: list[str],
    exact_truth: Mapping[str, ExactClipTruth] | None = None,
    room_catalog: FrozenRoomCatalog | None = None,
    gate_facts: GateFacts | None = None,
    rule: UnitRule = DEPLOYED_UNIT_RULE,
    sealed: Collection[str] = (),
    clip_contract: str = ROOM_CATALOG_V1,
    raw_labels: Sequence[Mapping[str, Any]] = (),
) -> str:
    """The text receipt, reviewer outcome first.

    Without ``room_catalog`` the run read with the no-catalog baseline prompt.
    ``gate_facts`` are the room's rows as the gate reads them; without them a
    matched catalog choice's survival is unknown. ``sealed``: the clips of the
    sealed holdout this run reads, under its ledger entry. ``clip_contract``: the
    contract the run read in (room-catalog-v2 adds the before-count rows).
    """
    truth = exact_truth or {}
    if room_catalog is not None:
        for run in runs:
            for labels, _, _ in run.clips:
                if labels.clip in truth:
                    validate_catalog_truth(truth[labels.clip], room_catalog)
    counted = room_catalog is not None and clip_contract == ROOM_CATALOG_V2
    reads_in = ROOM_CATALOG_V2 if counted else ROOM_CATALOG_V1
    lines = [
        "Gemini on the clips the shipped helper sends, scored against the labelled footage",
        "(agent/scripts/evaluate_gemini_clip.py; fixtures/camera/README.md).",
        *header,
        *_reviewer_summary(
            runs,
            truth,
            room_catalog,
            gate_facts=gate_facts,
            rule=rule,
            sealed=sealed,
            clip_contract=reads_in,
            raw_labels=raw_labels,
        ),
        "",
        *_exact_summary(runs, truth, catalog_mode=room_catalog is not None),
        *(_catalog_summary(runs, truth, room_catalog) if room_catalog is not None else []),
        "",
        *_summary(contract, model, runs, room_catalog, reads_in),
        "",
        *_measurement_summary(runs, truth, catalog_mode=room_catalog is not None),
        "",
        "Per clip: each labelled event, the label's product text, and what was published",
        "about it; then changes and questions about no labelled action.",
    ]
    gate = gate_state(room_catalog, gate_facts)
    for run in runs:
        lines += [
            "",
            *_details(
                run,
                truth,
                catalog_mode=room_catalog is not None,
                gate=gate,
                rule=rule,
                counted=counted,
            ),
        ]
    return "\n".join(lines) + "\n"


# --- Running it --------------------------------------------------------------


@dataclass(frozen=True)
class _Task:
    labels: ClipLabels
    video: Path
    every_s: float
    replies: Path
    model: str
    offline: bool
    expected_source_sha256: str | None = None
    prices: TokenPrices | None = None
    room_catalog: FrozenRoomCatalog | None = None
    #: A paid run's spend cap. A task that would read with no ledger stops instead.
    ledger: SpendLedger | None = None
    #: The committed prompt variant read with (``--contract-variant``); None: production.
    contract_variant: str | None = None
    #: The contract the played route reads (``--clip-contract``).
    clip_contract: str = ROOM_CATALOG_V1

    @property
    def reply_path(self) -> Path:
        return self.replies / f"{self.labels.clip}.every-{self.every_s:g}s.json"


@dataclass(frozen=True)
class _Done:
    route: str
    reads: ClipReads
    missing: int
    images_uploaded: int
    #: The requests the clips with no saved reply would send (a preflight's count).
    unsent: tuple[RequestSize, ...] = ()


def _never_routed(_url: str, _payload: dict[str, Any], _headers: dict[str, str]) -> NoReturn:
    raise AssertionError("the fingerprint's transport never sends")


def _trigger_fingerprint(area: tuple[float, float, float, float] | None = None) -> str:
    """Bind saved reads to the palm model, its thresholds and the inputs to the request.

    The pure clip modules and the named functions that sample, cut and send a
    clip are pinned (``scripts/source_pins.py``), with the settings and constants
    they read: the clip settings but the attribution-only ones, the pipeline and
    transport-retry settings, the blank tail frames, and which sampler
    ``cloud_frames`` is. What reads and publishes a reply (attribution, the
    publishing functions, ``clip_policy_id``), the scoring, parsing and
    accounting are not: the receipt records them (``_read_fingerprint``).
    """
    # As built, not the signature default: the transport may keep fewer attempts.
    max_attempts = _evaluation_transport(_never_routed)._max_attempts
    clip = {
        name: value
        for name, value in asdict(ClipConfig()).items()
        if name not in READ_CLIP_SETTINGS
    }
    descriptor = {
        "model": f"{shipped_palm_model_id(HAND_MODEL_ID)}#{TOWARD_LENS_RULE}",
        "reach": asdict(HANDS.reach),
        "watched_area": area,
        **pins(PinSpec(PACKAGE)),
        "configs": {
            "clip": clip,
            "pipeline": asdict(PipelineConfig()),
            "transport_max_attempts": max_attempts,
            "tail_frames": TAIL_FRAMES,
            "frame_source": f"{cloud_frames.__module__}:{cloud_frames.__qualname__}",
        },
    }
    return hashlib.sha256(json.dumps(descriptor, sort_keys=True).encode()).hexdigest()


def _read_fingerprint() -> str:
    """Every input and read-and-publish pin with every clip setting: the receipt's record
    of the code behind its outcomes. Never a saved reply's key, so editing attribution or
    publishing replays the same paid reads."""
    descriptor = {**receipt_pins(PACKAGE), "clip": asdict(ClipConfig())}
    return hashlib.sha256(json.dumps(descriptor, sort_keys=True).encode()).hexdigest()


def _variant_fingerprint(fingerprint: str, variant: VariantClipContract | None) -> str:
    """The input fingerprint a saved read is keyed on: production's as it was, a variant's apart.

    A variant read also binds the variant (its name and fixture sha256) and the code
    that applies it (``VARIANT_FUNCTIONS``), so it is never taken for a production read
    and editing that code voids only variant replies.
    """
    if variant is None:
        return fingerprint
    descriptor = {
        "inputs": fingerprint,
        "contract_variant": variant.binding,
        "variant_code": pins(PinSpec(PACKAGE, files=(), functions=VARIANT_FUNCTIONS))["functions"],
    }
    return hashlib.sha256(json.dumps(descriptor, sort_keys=True).encode()).hexdigest()


def _read_recording(task: _Task, recognizer: ContractRecognizer) -> ClipReads:
    """The recording read as the helper reads it: its palms, searched around the watched area.

    Pinned with the clip inputs; ``_run`` around it (the client, the reply book and
    accounting) is not, so it can change without voiding saved replies.
    """
    hands = shipped_palms(load_bundled_hand_model())
    sampler = HandSampler(hands, region=hand_search_region(NormalizedBox(*task.labels.zone)))
    return read_frames(
        cloud_frames(Footage(task.video), task.every_s),
        task.labels,
        sampler,
        HANDS.reach,
        every_s=task.every_s,
        recognizer=recognizer,
        trigger_model_id=f"{hands.model_id}#{TOWARD_LENS_RULE}",
    )


def _run(task: _Task) -> _Done:
    variant = load_variant(task.contract_variant) if task.contract_variant else None
    contract = load_contract() if variant is None else variant
    source_sha256 = file_sha256(task.video)
    if task.expected_source_sha256 is not None and source_sha256 != task.expected_source_sha256:
        raise ValueError(f"{task.labels.clip}: exact truth source_sha256 does not match the video")
    key = "" if task.offline else os.environ.get("GEMINI_API_KEY", "").strip()
    if key and task.ledger is None:
        raise ValueError(
            "a paid read needs a spend ledger: run with --max-usd, --max-attempts and --ledger"
        )
    client = GeminiClient(contract, api_key=key, post=http_post, meter=task.ledger) if key else None
    counted = task.room_catalog is not None and task.clip_contract == ROOM_CATALOG_V2
    book = ReplyBook(
        task.reply_path,
        source_sha256=source_sha256,
        room_catalog_sha256=task.room_catalog.sha256 if task.room_catalog else None,
        contract_variant=None if variant is None else variant.binding,
        clip_contract=ROOM_CATALOG_V2 if counted else None,
    )
    reader = ContractRecognizer if variant is None else VariantRecognizer
    recognizer = reader(
        contract,
        model=task.model,
        book=book,
        client=client,
        room_catalog=task.room_catalog,
        trigger_fingerprint=_variant_fingerprint(_trigger_fingerprint(task.labels.zone), variant),
        prices=task.prices,
        clip_contract=ROOM_CATALOG_V2 if counted else ROOM_CATALOG_V1,
    )
    reads = _read_recording(task, recognizer)
    return _Done(
        HANDS.name,
        replace(reads, quantity_unchecked=recognizer.quantity_unchecked),
        recognizer.missing,
        0 if client is None else client.images_uploaded,
        tuple(recognizer.unsent),
    )


def _execute(tasks: list[_Task], workers: int) -> list[_Done]:
    if workers > 1:
        with ProcessPoolExecutor(workers) as pool:
            return list(pool.map(_run, tasks))
    return [_run(task) for task in tasks]


# --- Spending ------------------------------------------------------------------

#: A run its spend cap stopped exits with this: the replies read so far are
#: saved, and no receipt is written.
BUDGET_EXIT = 3


def _spend_ledger(
    max_attempts: int,
    max_usd: Decimal,
    prices: TokenPrices,
    calibrated: Decimal | None,
    path: Path,
    *,
    max_tokens: int = RESERVE_OUTPUT_TOKENS,
    plan_sha256: str | None = None,
    earlier: PlanSpend | None = None,
    acknowledged_extra_usd: Decimal | None = None,
) -> SpendLedger:
    run_id = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ") + "-" + secrets.token_hex(3)
    return SpendLedger(
        max_attempts,
        max_usd,
        # The most an attempt can cost at this run's rates and its contract's ceiling.
        priced_reserve(prices, max_tokens),
        prices=prices,
        run_id=run_id,
        calibrated_usd_per_read=calibrated,
        plan_sha256=plan_sha256,
        earlier=earlier,
        acknowledged_extra_usd=acknowledged_extra_usd,
        sink=append_jsonl(path),
    )


def _after_a_stop(ledger: SpendLedger) -> str:
    """What a person may do once the spend cap stopped a footage run."""
    if ledger.cap_spent:
        return (
            f"This run plan's ${ledger.max_usd} cap is spent "
            f"(${ledger.plan_charged_usd:.6f} charged under it in {ledger.plan_attempts} "
            "HTTP attempts): a resume is refused until a new plan with an approved cap, or "
            "--acknowledge-extra-usd naming an amount beyond this one that the owner approves, "
            "covers the reads still missing."
        )
    return (
        "Resume with --allow-paid-missing into the same --replies folder: it buys only what "
        f"is missing, against what is left of this run plan's ${ledger.max_usd} cap "
        f"(${ledger.plan_charged_usd:.6f} charged under it so far)."
    )


#: What a counted reply adds to each movement it reports, as Gemini writes it: an
#: estimate's measure of the reply characters room-catalog-v2 adds over v1.
COUNTED_REPLY_FIELD = (
    ',"quantity_evidence":{"kind":"individual","packages_moved":1,"units_per_package":1,'
    '"label_text":"","before":4,"after":3}'
)


def request_characters(reading: ClipContract | CatalogClipContract) -> int:
    """The characters a contract adds to every request over the bare clip prompt: its
    catalog rules and response schema (the list itself is the same in every contract)."""
    if not isinstance(reading, CatalogClipContract):
        return 0
    return len(reading.prompt_suffix) + len(_compact_json(reading.schema()))


def _reply_characters(clip_contract: str) -> int:
    return len(COUNTED_REPLY_FIELD) if clip_contract == ROOM_CATALOG_V2 else 0


@dataclass(frozen=True)
class ReferenceReads:
    """An earlier run's measured reads over one room (``--estimate-from``): usage only."""

    folder: Path
    reads: int
    cost_usd: Decimal
    movements: int
    prices: TokenPrices
    clip_contract: str
    room_catalog_sha256: str | None


def reference_reads(folder: Path) -> ReferenceReads:
    """Every read saved in ``folder``'s reply books, with its measured cost and the
    movements its reply reported. Refused unless every read was metered at one price."""
    reads = 0
    movements = 0
    cost = Decimal(0)
    prices: set[tuple[Decimal, Decimal]] = set()
    sources: set[str] = set()
    contracts: set[str] = set()
    catalogs: set[str | None] = set()
    named: TokenPrices | None = None
    for path in sorted(folder.glob("*.json")):
        book = json.loads(path.read_text(encoding="utf-8"))
        if book.get("contract_variant") is not None:
            raise ValueError(f"{path.name} holds a prompt variant's replies, not production's")
        contracts.add(str(book.get("clip_contract") or ROOM_CATALOG_V1))
        catalogs.add(book.get("room_catalog_sha256"))
        for entry in book["reads"]:
            measured = load_measurement(entry.get("measurement"))
            if measured is None or measured.cost_usd is None or measured.prices is None:
                raise ValueError(f"{path.name} holds a read with no measured cost")
            reads += 1
            cost += measured.cost_usd
            named = measured.prices
            prices.add((named.input_usd_per_million, named.output_usd_per_million))
            sources.add(named.source)
            if "reply" in entry:
                try:
                    said = json.loads(entry["reply"]["text"])
                except ValueError:
                    said = None
                listed = said.get("movements") if isinstance(said, dict) else None
                movements += len(listed) if isinstance(listed, list) else 0
    if not reads or named is None:
        raise ValueError(f"{folder} holds no measured reads")
    if len(prices) != 1 or len(contracts) != 1 or len(catalogs) != 1:
        raise ValueError(
            f"{folder}'s reads do not share one price, one clip contract and one room catalog"
        )
    return ReferenceReads(folder, reads, cost, movements, named, contracts.pop(), catalogs.pop())


@dataclass(frozen=True)
class PreflightEstimate:
    """What a preflight estimates a read costs from: a reference run and this run's contract."""

    reference: ReferenceReads
    clip_contract: str
    #: Characters this run's requests carry beyond the reference's, each.
    extra_request_chars: int


def _estimate_lines(estimate: PreflightEstimate, reads: int) -> tuple[list[str], Decimal]:
    reference = estimate.reference
    per_read = reference.cost_usd / reference.reads
    movements = Decimal(reference.movements) / reference.reads
    extra_reply = _reply_characters(estimate.clip_contract) - _reply_characters(
        reference.clip_contract
    )
    estimated = estimated_usd_per_read(
        per_read, estimate.extra_request_chars, movements * extra_reply, reference.prices
    )
    prices = reference.prices
    return [
        f"estimate from {reference.folder}: {reference.reads} reads in {reference.clip_contract} "
        f"cost ${reference.cost_usd:.6f} (${per_read:.6f} per read) at "
        f"${prices.input_usd_per_million} in / ${prices.output_usd_per_million} out per million "
        f"tokens ({prices.source})",
        f"  this run's requests in {estimate.clip_contract} carry "
        f"{estimate.extra_request_chars} characters more each (rules and schema), and each "
        f"of the reference's {movements:.2f} movements per read {extra_reply} reply "
        f"characters more, at {CHARS_PER_TOKEN} characters a token; reasoning about the added "
        "rules is not estimated",
        f"  estimated ${estimated:.6f} per read; planned: {reads} reads x ${estimated:.6f} = "
        f"${reads * estimated:.6f}",
    ], estimated


def _preflight(
    tasks_for: Callable[[Path], list[_Task]],
    workers: int,
    usd_per_read: Decimal,
    estimate: PreflightEstimate | None = None,
    clip_contract: str | None = None,
    *,
    generation: Mapping[str, Any] | None = None,
    reserve: Decimal = RESERVE_USD_PER_ATTEMPT,
    priced: bool = False,
) -> int:
    """Every selected clip read offline into an empty folder: the reads the selection needs.

    The folder is always empty, so for ``--allow-paid-missing`` this counts the whole
    selection, an upper bound on the reads the resume buys. Each would-be request is
    built, and its frames and size counted, never sent. ``estimate`` prices a read from
    a reference run's measured usage instead of the planning rate. ``reserve`` is what
    each attempt reserves: at the paid command's own rates when ``priced``, else at the
    2026 rates the reserve was sized at, for the contract's ``generation``.
    """
    with tempfile.TemporaryDirectory(
        prefix="gemini-preflight-", ignore_cleanup_errors=True
    ) as empty:
        tasks = tasks_for(Path(empty))
        done = _execute(tasks, workers)
    by_cadence: dict[float, int] = {}
    for task, result in zip(tasks, done, strict=True):
        by_cadence[task.every_s] = by_cadence.get(task.every_s, 0) + result.missing
    reads = sum(by_cadence.values())
    unsent = [size for result in done for size in result.unsent]
    # The helper's transport may send a clip this often, and the client tries each send this often.
    per_read = _evaluation_transport(_never_routed)._max_attempts * CLIENT_ATTEMPTS
    lines = [
        "Preflight: nothing was sent and no key was used; each selected clip was read "
        "into an empty reply folder.",
        *(f"  {every_s:g} s: {count} reads" for every_s, count in by_cadence.items()),
        f"{reads} reads (clips with no saved reply in an empty folder)",
    ]
    if unsent:
        prompts = sorted({size.prompt_chars for size in unsent})
        said = f"{prompts[0]}" if len(prompts) == 1 else f"{prompts[0]}-{prompts[-1]}"
        lines.append(
            f"requests: {len(unsent)} in {clip_contract or 'the baseline prompt'}, one HTTP "
            f"attempt each unless retried; {sum(size.frames for size in unsent)} frames, "
            f"{sum(size.body_bytes for size in unsent) / 2**20:.1f} MiB of request bodies; "
            f"{said} prompt characters each"
        )
    if generation is not None:
        lines.append(
            f"generation: reasoning_effort {generation.get('reasoning_effort')}, max_tokens "
            f"{generation.get('max_tokens')}; reserve per attempt ${reserve}"
        )
    lines.append(
        f"worst case: {reads} reads x {per_read} HTTP attempts x ${reserve} "
        f"= ${worst_case_usd(reads, per_read, reserve):.6f}"
        + ("" if priced else " (at 2026 rates; preflight the paid command itself to use its rates)")
    )
    if estimate is None:
        lines.append(f"planned at ${usd_per_read} per read: ${reads * usd_per_read:.6f}")
    else:
        estimated, usd_per_read = _estimate_lines(estimate, reads)
        lines += estimated
    max_usd, max_attempts = suggested_caps(reads, usd_per_read)
    lines.append(
        f"suggested caps (plan section 6): --max-usd {max_usd} --max-attempts {max_attempts}"
    )
    print("\n".join(lines))
    return 0


#: The accounting probe's requests (R0): the production request, then the same
#: request with ``media_resolution``, sent where the generation settings travel
#: (the top level of the body), as a generation variant would ship.
PROBE_VARIANTS: tuple[tuple[str, dict[str, object]], ...] = (
    ("production request", {}),
    ("media_resolution medium", {"media_resolution": "medium"}),
    ("media_resolution low", {"media_resolution": "low"}),
)
#: The reasoning probe (WS4-T7, about a cent): does ``max_tokens`` bound thinking, does
#: the endpoint accept ``minimal`` or ``none``, and does it accept the effort arms'
#: 32768 ceiling. Each override replaces a top-level generation key of production's
#: request; the others keep production's.
REASONING_PROBE_VARIANTS: tuple[tuple[str, dict[str, object]], ...] = (
    ("effort high, max_tokens 16", {"reasoning_effort": "high", "max_tokens": 16}),
    ("effort minimal", {"reasoning_effort": "minimal"}),
    ("effort none", {"reasoning_effort": "none"}),
    ("max_tokens 32768", {"max_tokens": 32768}),
)
#: ``--probe-set``: which requests the probe sends.
PROBE_SETS: dict[str, tuple[tuple[str, dict[str, object]], ...]] = {
    "accounting": PROBE_VARIANTS,
    "reasoning": REASONING_PROBE_VARIANTS,
}


def probe_frame() -> dict[str, Any]:
    """One flat mid-grey frame at the clip's width and JPEG quality: nothing from a camera."""
    config = ClipConfig()
    picture = np.full((config.max_edge * 9 // 16, config.max_edge, 3), 128, np.uint8)
    jpeg = encode_jpeg(picture, quality=config.jpeg_quality)
    return {"t": 0.0, "jpeg_b64": base64.b64encode(jpeg).decode("ascii")}


@dataclass(frozen=True)
class ProbeRead:
    """What one probe request learned: the provider's usage record, and no reply text."""

    variant: str
    #: ``usage`` from the last answer that carried one, numbers only.
    usage: dict[str, Any] | None
    #: Prompt tokens of the reply that was read, if one was.
    prompt_tokens: int | None
    failure: str = ""
    #: The last HTTP attempt's status, how its 200 ended (a sanitized code, as
    #: ``ProviderAttempt`` keeps it) and its token counts, a failed 200's included.
    status: int | None = None
    finish_reason: str | None = None
    completion_tokens: int | None = None
    total_tokens: int | None = None
    thinking_tokens: int | None = None


def _numbers(value: object) -> object:
    """A usage record keeping only its numbers and the objects that hold them."""
    if isinstance(value, dict):
        kept = {str(key): _numbers(item) for key, item in value.items()}
        return {key: item for key, item in kept.items() if item is not None}
    if isinstance(value, int | float) and not isinstance(value, bool):
        return value
    return None


def _count(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def accounting_probe(
    contract: ClipContract,
    *,
    model: str,
    api_key: str,
    meter: Meter,
    post: Post,
    variants: Sequence[tuple[str, Mapping[str, object]]] = PROBE_VARIANTS,
) -> list[ProbeRead]:
    """Send ``variants`` (``PROBE_VARIANTS`` by default), each with one ``probe_frame``,
    through ``meter``.

    Field presence only: whether Gemini's usage carries ``total_tokens`` and
    ``completion_tokens_details.reasoning_tokens``, and whether ``media_resolution``
    changes the prompt's tokens. A spend-cap stop ends the probe without losing what
    it paid for: the variant it stopped and every later one is returned as a failure,
    beside the reads already made.
    """
    usages: list[object] = []

    def capturing(
        url: str, headers: dict[str, str], body: bytes, timeout_s: float
    ) -> tuple[int, bytes]:
        status, raw = post(url, headers, body, timeout_s)
        try:
            decoded = json.loads(raw)
        except (ValueError, RecursionError):
            decoded = None
        usage = decoded.get("usage") if isinstance(decoded, dict) else None
        usages.append(_numbers(usage) if isinstance(usage, dict) else None)
        return status, raw

    client = GeminiClient(contract, api_key=api_key, post=capturing, meter=meter)
    frame = probe_frame()
    reads: list[ProbeRead] = []
    stopped = False
    for variant, extra in variants:
        if stopped:
            reads.append(ProbeRead(variant, None, None, "not sent: the spend cap stopped it"))
            continue
        body = {**contract.request([frame], model=model), **extra}
        seen = len(usages)
        made = len(client.attempts)
        failure = ""
        prompt_tokens: int | None = None
        try:
            prompt_tokens = client.complete(body).input_tokens
        except GeminiError as error:
            failure = str(error)
        except BudgetExhausted as error:
            stopped = True
            failure = f"stopped by the spend cap: {error}"
        usage = next((item for item in reversed(usages[seen:]) if isinstance(item, dict)), None)
        last = client.attempts[-1] if len(client.attempts) > made else None
        reads.append(
            ProbeRead(
                variant,
                usage,
                prompt_tokens,
                failure,
                status=None if last is None else last.status,
                finish_reason=None if last is None else last.finish_reason,
                completion_tokens=None if last is None else last.output_tokens,
                total_tokens=None if last is None else last.total_tokens,
                thinking_tokens=None if last is None else thinking_tokens(last),
            )
        )
    return reads


def probe_answers(reads: Sequence[ProbeRead]) -> list[str]:
    """The probe's three answers: yes, no, or unknown when no reply was read."""
    answered = [read.usage for read in reads if not read.failure and read.usage is not None]

    def present(check: Callable[[dict[str, Any]], bool]) -> str:
        if not answered:
            return "unknown"
        return "yes" if any(check(usage) for usage in answered) else "no"

    def reasoning(usage: dict[str, Any]) -> bool:
        details = usage.get("completion_tokens_details")
        return isinstance(details, dict) and _count(details.get("reasoning_tokens"))

    lines = [
        f"total_tokens reported: {present(lambda usage: _count(usage.get('total_tokens')))}",
        f"completion_tokens_details.reasoning_tokens reported: {present(reasoning)}",
    ]
    baseline = reads[0].prompt_tokens if reads else None
    for read in reads[1:]:
        if baseline is None or read.prompt_tokens is None:
            verdict = "unknown"
        else:
            changed = "yes" if read.prompt_tokens != baseline else "no"
            verdict = f"{changed} ({baseline} -> {read.prompt_tokens})"
        lines.append(f"{read.variant} changes prompt tokens: {verdict}")
    return lines


def _tokens_said(read: ProbeRead) -> str:
    def count(value: object) -> str:
        return str(value) if _count(value) else "unknown"

    # A failed 200 (one that stopped at its ceiling) still reported its prompt's tokens.
    prompt = (read.usage or {}).get("prompt_tokens", read.prompt_tokens)
    return (
        f"status {count(read.status)}, finish_reason {read.finish_reason or 'none'}, tokens "
        f"prompt {count(prompt)} / completion {count(read.completion_tokens)} / "
        f"total {count(read.total_tokens)} / thinking {count(read.thinking_tokens)}"
    )


def reasoning_probe_answers(reads: Sequence[ProbeRead]) -> list[str]:
    """What the reasoning probe set answers: whether ``max_tokens`` bounds thinking,
    whether ``minimal`` and ``none`` are accepted, and whether 32768 is."""
    by_variant = {read.variant: read for read in reads}
    lines: list[str] = []
    capped = by_variant.get("effort high, max_tokens 16")
    if capped is None or capped.status != 200 or capped.thinking_tokens is None:
        lines.append(
            "max_tokens bounds thinking: unknown (no 200 with thinking reported at max_tokens 16)"
        )
    else:
        thinking, completion = capped.thinking_tokens, capped.completion_tokens or 0
        if thinking + completion <= 16:
            verdict = "yes: thinking and completion together stayed within 16"
        elif completion <= 16:
            verdict = f"no: thinking ran to {thinking} past a ceiling of 16"
        else:
            verdict = f"unclear: completion {completion} itself passed 16"
        ended = capped.finish_reason or "none"
        lines.append(
            f"max_tokens bounds thinking: {verdict} (thinking {thinking}, completion "
            f"{completion}, finish_reason {ended})"
        )
    for name in ("effort minimal", "effort none"):
        read = by_variant.get(name)
        if read is None or read.status is None:
            said = "unknown (not sent)"
        elif read.status == 200:
            said = "accepted"
        elif read.status == 400:
            said = "refused with a 400"
        else:
            said = f"unknown (status {read.status})"
        lines.append(f"reasoning_effort {name.removeprefix('effort ')}: {said}")
    ceiling = by_variant.get("max_tokens 32768")
    if ceiling is None or ceiling.status is None:
        lines.append("max_tokens 32768: unknown (not sent)")
    elif ceiling.status == 400:
        lines.append(
            "max_tokens 32768: refused with a 400; EFFORT_ARM_MAX_TOKENS must drop to 16384 in a "
            "one-line follow-up PR before the paid effort arms (WS4-T8)"
        )
    else:
        lines.append(f"max_tokens 32768: {'accepted' if ceiling.status == 200 else 'unknown'}")
    return lines


def _probe(
    contract: ClipContract,
    model: str,
    api_key: str,
    ledger: SpendLedger,
    probe_set: str = "accounting",
) -> int:
    edge = ClipConfig().max_edge
    reasoning = probe_set == "reasoning"
    try:
        reads = accounting_probe(
            contract,
            model=model,
            api_key=api_key,
            meter=ledger,
            post=http_post,
            variants=PROBE_SETS[probe_set],
        )
        if reasoning:
            print(
                f"Reasoning probe (WS4-T7): {len(reads)} request variants to {model}, each "
                f"carrying one synthetic grey {edge}x{edge * 9 // 16} JPEG; every attempt "
                f"reserved ${ledger.reserve_usd} for the largest ceiling sent."
            )
        else:
            print(
                f"Accounting probe (R0): {len(reads)} request variants to {model}, each carrying "
                f"one synthetic grey {edge}x{edge * 9 // 16} JPEG. Field presence only; thinking "
                "volume is measured on real clips."
            )
        for read in reads:
            said = "usage " + json.dumps(read.usage, sort_keys=True)
            if read.failure:
                said = f"failed ({read.failure})" + ("" if read.usage is None else f"; {said}")
            if reasoning:
                said += "; " + _tokens_said(read)
            print(f"  {read.variant}: {said}")
        print("\n".join(reasoning_probe_answers(reads) if reasoning else probe_answers(reads)))
        if ledger.refusal is not None:
            # Stopped by its cap, or its ledger could not record an attempt it made.
            print(f"Stopped by the spend cap: {ledger.refusal}.")
            return BUDGET_EXIT
    finally:
        print("\n".join(ledger.summary()))
    return 0


def _amount(parser: argparse.ArgumentParser, flag: str, value: str | None) -> Decimal | None:
    if value is None:
        return None
    try:
        amount = Decimal(value)
    except InvalidOperation:
        parser.error(f"{flag} must be a USD amount")
    if not amount.is_finite() or amount <= 0:
        parser.error(f"{flag} must be a positive USD amount")
    return amount


def _arguments() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--labels", type=Path, default=LABELS)
    parser.add_argument(
        "--public-receipt", type=Path, help="new aggregates-only JSON in fixtures/camera/receipts/"
    )
    parser.add_argument(
        "--exact-truth",
        type=Path,
        help="adjudicated exact SKU/unit/quantity sidecar; old labels are diagnostic",
    )
    parser.add_argument("--footage", type=Path, help="folder holding the recordings")
    parser.add_argument(
        "--replies", type=Path, help="folder of saved replies (private: never inside git)"
    )
    parser.add_argument(
        "--output",
        type=Path,
        help="the text receipt to write (private: never inside git); the reviewer outcomes "
        "go beside --replies as <receipt name>.outcomes.json",
    )
    parser.add_argument(
        "--model",
        help="Gemini model; default: the env default of CAMERA_RECOGNITION_MODEL in the "
        "contract, which a deployment may override: pass the deployed value",
    )
    parser.add_argument("--cadences", type=float, nargs="+", default=list(CADENCES))
    parser.add_argument("--clips", nargs="*", help="only these clip prefixes")
    prompt = parser.add_mutually_exclusive_group()
    prompt.add_argument(
        "--room-catalog",
        type=Path,
        help="the frozen room-catalog-v1 JSON (scripts/room_catalog.py freeze) for one "
        "explicitly selected room cohort (--clips): what the shipped Helper always sends",
    )
    parser.add_argument(
        "--clip-contract",
        choices=CLIP_CONTRACTS,
        help="with --room-catalog: the contract the played route reads; room-catalog-v1 "
        "(what installed 0.3.15 Helpers read, and 0.3.16+ against a route from "
        "before #953) or room-catalog-v2 (the counted reading 0.3.16+ ask for first); each "
        "reads under its own policy, so its replies need their own --replies folder",
    )
    parser.add_argument(
        "--estimate-from",
        type=Path,
        metavar="REPLIES",
        help="preflight: an earlier run's reply folder over the same room catalog; the "
        "estimate per read is its measured cost plus what this run's contract adds",
    )
    prompt.add_argument(
        "--baseline-prompt",
        action="store_true",
        help="read with the no-catalog clip prompt instead: a comparison only, which the "
        "shipped Helper never sends",
    )
    parser.add_argument(
        "--contract-variant",
        metavar="NAME",
        help="read with a committed eval-only prompt or generation variant "
        "(fixtures/camera/variants/index.json) in production's place: a comparison "
        "production never sends, under its own policy id; its replies need their own "
        "--replies folder, and a paid run's plan names it",
    )
    parser.add_argument(
        "--gate-facts",
        type=Path,
        help="with --room-catalog: the room's gate-facts sidecar (scripts/room_catalog.py "
        "freeze writes <room>.gate.json), so the gate's replica can judge each catalog choice",
    )
    parser.add_argument(
        "--unit-rule",
        choices=UNIT_RULES,
        default=DEPLOYED_UNIT_RULE,
        help="the unit rule the gate's replica scores under (default: the deployed one, "
        f"{DEPLOYED_UNIT_RULE}); scoring only, so saved replies are reused",
    )
    parser.add_argument(
        "--split",
        choices=("dev", "holdout", "all"),
        default="dev",
        help="the labelled split to read (default dev)",
    )
    parser.add_argument(
        "--allow-exposed-holdout",
        action="store_true",
        help="include the clips the labels mark holdout: already inspected, so "
        "regression-exposed, never an independent test",
    )
    parser.add_argument(
        "--registry",
        type=Path,
        help="paid footage runs: the private registry.jsonl (scripts/dataset_registry.py); "
        "every clip's recording must be registered with consent to gemini_paid_upload",
    )
    parser.add_argument(
        "--run-plan",
        type=Path,
        help="paid footage runs, and every reading of a sealed run (offline too): the run's "
        "runs/<id>/plan.json, written before it; the run must be exactly the one planned",
    )
    parser.add_argument(
        "--sealed-run",
        help="read a sealed holdout session under its open ledger entry (with --registry): "
        "the id given to dataset_registry ledger open",
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--offline", action="store_true", help="read only saved replies (also the default)"
    )
    mode.add_argument(
        "--fresh",
        action="store_true",
        help="paid: buy every read into a new or empty reply folder",
    )
    mode.add_argument(
        "--allow-paid-missing",
        action="store_true",
        help="paid: buy only the reads an existing reply folder lacks",
    )
    mode.add_argument(
        "--accounting-probe",
        action="store_true",
        help="paid (R0): send synthetic grey frames and print which usage fields "
        "Gemini reports; reads no footage",
    )
    parser.add_argument(
        "--probe-set",
        choices=tuple(PROBE_SETS),
        help="with --accounting-probe: accounting (default; R0's three requests) or "
        "reasoning (WS4-T7: effort high at max_tokens 16, minimal, none, max_tokens 32768)",
    )
    parser.add_argument(
        "--preflight",
        action="store_true",
        help="count the reads the selected clips need from an empty folder (for "
        "--allow-paid-missing, an upper bound) and their worst-case cost; sends nothing "
        "and needs no key",
    )
    parser.add_argument("--workers", type=int, default=1)
    parser.add_argument(
        "--input-usd-per-million", help="verified input token rate for this model/tier"
    )
    parser.add_argument(
        "--output-usd-per-million", help="verified output token rate for this model/tier"
    )
    parser.add_argument("--price-source", help="source, tier and date for the supplied USD rates")
    parser.add_argument(
        "--max-usd", help="paid: refuse any HTTP attempt that could take spend past this"
    )
    parser.add_argument(
        "--max-attempts", type=int, help="paid: at most this many HTTP attempts, retries included"
    )
    parser.add_argument(
        "--ledger",
        type=Path,
        help="paid: JSONL spend ledger to append each attempt to (private: never inside git)",
    )
    parser.add_argument(
        "--calibrated-usd-per-read",
        help="paid: the least each reply read is charged (AI Studio dollars / reads), for "
        "when the provider's usage leaves thinking out",
    )
    parser.add_argument(
        "--acknowledge-extra-usd",
        help="paid footage run whose run plan's --max-usd its earlier invocations (in "
        "--ledger) already spent: the most, approved by the owner, that the plan may spend beyond "
        "its cap in all; recorded in the ledger and the receipt",
    )
    parser.add_argument(
        "--planning-usd-per-read",
        default=str(PLANNING_USD_PER_READ),
        help="preflight: the per-read rate for the planned cost and suggested caps",
    )
    return parser


def main() -> int:
    parser = _arguments()
    args = parser.parse_args()
    if args.public_receipt is not None:
        if args.preflight or args.accounting_probe:
            parser.error("a public receipt requires a completed footage evaluation")
        try:
            args.public_receipt = public_receipt_path(args.public_receipt)
        except ValueError as error:
            parser.error(f"public receipt: {error}")
    paid = args.fresh or args.allow_paid_missing or args.accounting_probe
    if args.accounting_probe and args.preflight:
        parser.error("--preflight counts a footage run's reads; the accounting probe reads none")
    if args.probe_set is not None and not args.accounting_probe:
        parser.error("--probe-set chooses the requests of an --accounting-probe")
    args.probe_set = args.probe_set or "accounting"
    if not args.accounting_probe:
        required = ["--footage", *([] if args.preflight else ["--replies", "--output"])]
        absent = [flag for flag in required if getattr(args, flag[2:]) is None]
        if absent:
            parser.error("the following arguments are required: " + ", ".join(absent))
        if args.room_catalog is None and not args.baseline_prompt:
            parser.error(
                "the shipped Helper always reads with the room's product list "
                "(room-catalog-v1 or room-catalog-v2): pass --room-catalog with its "
                "--gate-facts (scripts/room_catalog.py freezes both), or --baseline-prompt "
                "for the no-catalog prompt, a comparison production never sends"
            )
    if args.gate_facts is not None and args.room_catalog is None:
        parser.error("--gate-facts describes the rows behind a --room-catalog: pass both")
    if args.clip_contract == ROOM_CATALOG_V2 and args.room_catalog is None:
        parser.error(
            "--clip-contract room-catalog-v2 reads with the room's product list: pass "
            "--room-catalog (and its --gate-facts)"
        )
    if args.room_catalog is not None and args.clip_contract is None:
        parser.error(
            "--clip-contract is required with --room-catalog: room-catalog-v2 is what "
            "Helpers 0.3.16+ (Desktop 1.1.59+) read first; room-catalog-v1 is what installed "
            "0.3.15 Helpers read and what every reply book saved before #953 holds"
        )
    if args.estimate_from is not None and not args.preflight:
        parser.error("--estimate-from prices a --preflight's reads")
    room_catalog = None
    if args.room_catalog:
        if not args.clips:
            parser.error("--room-catalog requires --clips selecting one room cohort")
        try:
            room_catalog = load_room_catalog(args.room_catalog)
        except (OSError, ValueError) as error:
            parser.error(f"invalid --room-catalog: {error}")
    variant: VariantClipContract | None = None
    if args.contract_variant is not None:
        if args.accounting_probe:
            parser.error(
                "--contract-variant reads footage under a variant; the accounting probe "
                "sends production's request"
            )
        try:
            variant = load_variant(args.contract_variant)
        except (OSError, ValueError) as error:
            parser.error(f"--contract-variant: {error}")
    gate_facts: GateFacts | None = None
    if args.gate_facts is not None:
        assert room_catalog is not None
        try:
            gate_facts = load_gate_facts(args.gate_facts, room_catalog)
        except (OSError, ValueError) as error:
            parser.error(f"invalid --gate-facts: {' '.join(str(error).split())}")
    prices = None
    price_args = (args.input_usd_per_million, args.output_usd_per_million, args.price_source)
    if any(value is not None for value in price_args):
        if not all(value is not None for value in price_args):
            parser.error("supply both token rates and --price-source together")
        if args.offline:
            parser.error("offline replay uses original saved prices; do not supply new rates")
        if not paid:
            parser.error(
                "token rates are for a paid run (--fresh, --allow-paid-missing or "
                "--accounting-probe); a replay keeps the original saved prices"
            )
        try:
            prices = TokenPrices(
                Decimal(args.input_usd_per_million),
                Decimal(args.output_usd_per_million),
                args.price_source,
            )
        except (ValueError, InvalidOperation) as error:
            parser.error(f"invalid token prices: {error}")
        if prices.input_usd_per_million == 0 or prices.output_usd_per_million == 0:
            parser.error(
                "a paid run's token rates must be positive: at a zero rate an attempt is "
                "charged nothing and the dollar cap never stops the run"
            )
    if args.acknowledge_extra_usd is not None and not (args.fresh or args.allow_paid_missing):
        parser.error(
            "--acknowledge-extra-usd is for a paid footage run (--fresh or "
            "--allow-paid-missing) whose run plan's cap is spent"
        )
    limits = {
        "--max-usd": args.max_usd,
        "--max-attempts": args.max_attempts,
        "--ledger": args.ledger,
        "--calibrated-usd-per-read": args.calibrated_usd_per_read,
    }
    if not paid and any(value is not None for value in limits.values()):
        parser.error(
            "spend limits are for a paid run (--fresh, --allow-paid-missing or --accounting-probe)"
        )
    if paid:
        absent = [
            flag for flag in ("--max-usd", "--max-attempts", "--ledger") if limits[flag] is None
        ]
        if prices is None:
            absent.append("--input-usd-per-million, --output-usd-per-million and --price-source")
        if absent:
            parser.error("a paid run needs " + ", ".join(absent))
        if args.max_attempts < 1:
            parser.error("--max-attempts must be at least one")
    # Consent and a plan for every paid upload of footage; the probe reads none.
    governed = {"--registry": args.registry, "--run-plan": args.run_plan}
    if args.fresh or args.allow_paid_missing:
        absent = [flag for flag, value in governed.items() if value is None]
        if absent:
            parser.error(
                "a paid footage run needs "
                + " and ".join(absent)
                + ": consent for every recording it uploads, and the plan written before it "
                "(scripts/dataset_registry.py)"
            )
    elif args.run_plan is not None and args.sealed_run is None:
        parser.error(
            "--run-plan is for a paid footage run (--fresh or --allow-paid-missing), or for "
            "every reading of a sealed holdout session's run (--sealed-run)"
        )
    elif args.registry is not None and args.sealed_run is None and not args.allow_exposed_holdout:
        parser.error(
            "--registry and --run-plan are for a paid footage run (--fresh or "
            "--allow-paid-missing); --registry also reads a sealed holdout session "
            "(--sealed-run), or tells an exposed one apart (--allow-exposed-holdout)"
        )
    if args.sealed_run is not None and (args.accounting_probe or args.registry is None):
        parser.error("--sealed-run reads a sealed session's footage under --registry")
    registry: Registry | None = None
    if args.registry is not None:
        try:
            refuse_inside_git(args.registry)
            registry = load_registry(args.registry)
        except (OSError, ValueError) as error:
            parser.error(f"--registry: {' '.join(str(error).split())}")
    run_plan: RunPlan | None = None
    if args.run_plan is not None:
        try:
            run_plan = load_run_plan(args.run_plan)
        except (OSError, ValueError) as error:
            parser.error(f"--run-plan: {' '.join(str(error).split())}")
    max_usd = _amount(parser, "--max-usd", args.max_usd)
    calibrated = _amount(parser, "--calibrated-usd-per-read", args.calibrated_usd_per_read)
    acknowledged = _amount(parser, "--acknowledge-extra-usd", args.acknowledge_extra_usd)
    planning = _amount(parser, "--planning-usd-per-read", args.planning_usd_per_read)
    assert planning is not None
    if any(not math.isfinite(every) or not 0.05 <= every <= 2 for every in args.cadences):
        parser.error("--cadences must be within 0.05..2 seconds")
    if len(set(args.cadences)) != len(args.cadences):
        parser.error("--cadences must not repeat (each cadence owns one reply file)")
    if args.workers < 1:
        parser.error("--workers must be at least one")
    if paid and args.workers > 1:
        parser.error("a paid run uses one worker (--workers 1): its spend cap lives in one process")
    for flag, path in (
        ("--replies", args.replies),
        ("--output", args.output),
        ("--ledger", args.ledger),
    ):
        if path is not None:
            try:
                refuse_inside_git(path)
            except ValueError as error:
                parser.error(f"{flag}: {error}")
    if args.fresh and args.replies is not None and args.replies.exists():
        if not args.replies.is_dir() or any(args.replies.iterdir()):
            parser.error("--fresh requires a new or empty --replies folder")
    if args.allow_paid_missing and (args.replies is None or not args.replies.is_dir()):
        parser.error(
            "--allow-paid-missing reads into an existing --replies folder; start a run with --fresh"
        )
    key = os.environ.get("GEMINI_API_KEY", "").strip()
    if paid and not args.preflight and not key:
        parser.error("a paid run requires GEMINI_API_KEY (--preflight needs none)")
    if key and not paid and not args.preflight:
        print(
            "GEMINI_API_KEY is set, but no paid mode was chosen: reading saved replies only "
            "(--fresh or --allow-paid-missing buys reads, within spend limits)"
        )
    if args.output is not None and not args.preflight and args.output.exists():
        parser.error("output exists; use a new receipt path")
    outcomes: Path | None = None
    if not (args.preflight or args.accounting_probe) and args.replies and args.output:
        try:
            outcomes = outcomes_path(args.replies, args.output)
        except ValueError as error:
            parser.error(f"reviewer outcomes: {error}")
        if outcomes.exists():
            parser.error(
                f"reviewer outcomes {outcomes.name} exist beside the replies; "
                "use a new receipt path"
            )
    contract = load_contract() if variant is None else variant
    model = args.model or contract.model

    def spend_ledger(
        plan_sha256: str | None = None,
        earlier: PlanSpend | None = None,
        max_tokens: int | None = None,
    ) -> SpendLedger:
        # Opened before anything is sent: a ledger that cannot be written refuses the run.
        assert prices is not None and max_usd is not None and args.ledger is not None
        try:
            return _spend_ledger(
                args.max_attempts,
                max_usd,
                prices,
                calibrated,
                args.ledger,
                max_tokens=contract.max_tokens if max_tokens is None else max_tokens,
                plan_sha256=plan_sha256,
                earlier=earlier,
                acknowledged_extra_usd=acknowledged,
            )
        except OSError as error:
            parser.error(f"--ledger cannot be appended to: {error}")

    if args.accounting_probe:
        variants = PROBE_SETS[args.probe_set]
        # Every attempt reserves for the largest ceiling the set sends.
        ceilings = [contract.max_tokens]
        for _, extra in variants:
            asked = extra.get("max_tokens")
            if isinstance(asked, int) and not isinstance(asked, bool):
                ceilings.append(asked)
        probe_ledger = spend_ledger(max_tokens=max(ceilings))
        return _probe(contract, model, key, probe_ledger, args.probe_set)
    all_labels = load_labels(args.labels)
    try:
        exact_truth = (
            load_exact_truth(args.exact_truth, args.labels, all_labels) if args.exact_truth else {}
        )
    except ValueError as error:
        parser.error(str(error))
    clips = select_clips(all_labels, args.clips, args.split)
    if not clips:
        parser.error("no clips match the selected labels/split/prefixes")
    unread, sealed = holdout_check(
        clips, registry, sealed_run=args.sealed_run, allow_exposed=args.allow_exposed_holdout
    )
    if unread:
        parser.error("; ".join(unread))
    if sealed is not None:
        refused = sealed_input_refusals(
            sealed,
            labels_sha256=file_sha256(args.labels),
            truth_sha256=file_sha256(args.exact_truth) if args.exact_truth else None,
            room_catalog_sha256=room_catalog.sha256 if room_catalog else None,
            reading=not args.preflight,
        )
        if run_plan is not None and run_plan.run_id != sealed.run.run:
            refused.append(f"the run plan is {run_plan.run_id}'s, not the sealed run's")
        if run_plan is None and not args.preflight:
            refused.append(
                f"every reading of sealed run {sealed.run.run} names its plan, offline too: "
                f"pass --run-plan <data-root>/runs/{sealed.run.run}/plan.json"
            )
        if refused:
            parser.error("; ".join(refused))
    if room_catalog is not None:
        try:
            for labels in clips:
                if labels.clip in exact_truth:
                    validate_catalog_truth(exact_truth[labels.clip], room_catalog)
        except ValueError as error:
            parser.error(str(error))
    videos = {labels.clip: find_video(args.footage, labels.clip) for labels in clips}

    def tasks_for(
        replies: Path, *, offline: bool, ledger: SpendLedger | None = None
    ) -> list[_Task]:
        return [
            _Task(
                labels,
                videos[labels.clip],
                every_s,
                replies,
                model,
                offline,
                exact_truth[labels.clip].source_sha256 if labels.clip in exact_truth else None,
                prices,
                room_catalog,
                ledger,
                args.contract_variant,
                args.clip_contract or ROOM_CATALOG_V1,
            )
            for every_s in args.cadences
            for labels in clips
        ]

    # Only a counted run's reply books record their contract.
    counted = room_catalog is not None and args.clip_contract == ROOM_CATALOG_V2

    try:
        source_hashes: dict[Path, str] = {}
        for labels in clips:
            if labels.clip not in exact_truth and registry is None:
                continue
            video = videos[labels.clip]
            if video not in source_hashes:
                source_hashes[video] = file_sha256(video)
            if (
                labels.clip in exact_truth
                and source_hashes[video] != exact_truth[labels.clip].source_sha256
            ):
                raise ValueError(
                    f"{labels.clip}: exact truth source_sha256 does not match the video"
                )
        if args.replies is not None:
            for task in tasks_for(args.replies, offline=True):
                ReplyBook.check_binding(
                    task.reply_path,
                    room_catalog.sha256 if room_catalog else None,
                    None if variant is None else variant.binding,
                    ROOM_CATALOG_V2 if counted else None,
                )
    except (OSError, ValueError) as error:
        parser.error(str(error))
    governance: list[str] = []
    if registry is not None:
        recordings: dict[str, str | None] = {
            labels.clip: source_hashes[videos[labels.clip]] for labels in clips
        }
        refused = consent_refusals(
            registry,
            "gemini_paid_upload",
            recordings,
            faces=clips_mentioning_faces(args.labels),
            today=datetime.now(UTC).date(),
        )
        if refused:
            more = f"; and {len(refused) - 5} more" if len(refused) > 5 else ""
            parser.error("--registry: " + "; ".join(refused[:5]) + more)
        governance += consent_basis(registry, "gemini_paid_upload", recordings)
    planned: PlannedRun | None = None
    if run_plan is not None:
        # Offline (a sealed run's reading), no caps are given: it spends nothing.
        assert args.run_plan is not None and (max_usd is not None or not paid)
        planned = PlannedRun(
            clips=tuple(labels.clip for labels in clips),
            cadences=tuple(args.cadences),
            max_usd=max_usd,
            max_attempts=args.max_attempts,
            labels_sha256=file_sha256(args.labels),
            room_catalog_sha256=room_catalog.sha256 if room_catalog else None,
            commit=git_head(),
            dirty=git_dirty(),
            contract_variant=args.contract_variant,
            # What a paid run is charged at, held to its plan; an offline reading buys nothing.
            model=model if paid else None,
            input_usd_per_million=prices.input_usd_per_million if prices else None,
            output_usd_per_million=prices.output_usd_per_million if prices else None,
            clip_contract=args.clip_contract if room_catalog else None,
        )
        refused = run_plan_refusals(run_plan, args.run_plan, planned)
        if refused:
            parser.error("--run-plan: " + "; ".join(refused))
        governance.append(
            f"Run plan: {run_plan.run_id}; sha256 {file_sha256(args.run_plan)}; commit "
            f"{run_plan.commit}"
        )
    if args.preflight:
        estimate: PreflightEstimate | None = None
        reads_in = args.clip_contract if room_catalog else None
        if args.estimate_from is not None:
            try:
                reference = reference_reads(args.estimate_from)
            except (OSError, ValueError, KeyError, TypeError) as error:
                parser.error(f"--estimate-from: {' '.join(str(error).split())}")
            if room_catalog is None or reference.room_catalog_sha256 != room_catalog.sha256:
                parser.error(
                    "--estimate-from: the reference read another room catalog; its usage "
                    "does not price this run's requests"
                )
            planned_reading = load_reading_contract(
                room_catalog, args.clip_contract, baseline=contract
            )
            reference_reading = load_reading_contract(
                room_catalog, reference.clip_contract, baseline=contract
            )
            estimate = PreflightEstimate(
                reference,
                args.clip_contract,
                request_characters(planned_reading) - request_characters(reference_reading),
            )
        return _preflight(
            lambda folder: tasks_for(folder, offline=True),
            args.workers,
            planning,
            estimate,
            reads_in,
            generation=contract.generation,
            # What the ledger and the resume check will hold: the paid command's own rates
            # and any calibrated rate; a plain preflight has neither, so 2026 rates.
            reserve=scaled_reserve(prices or RESERVE_PRICES, calibrated, contract.max_tokens),
            priced=prices is not None,
        )
    # The sealed holdout's one run: it starts from no replies, or resumes exactly where
    # it began after a guard stopped it, buying only what is missing.
    binding: LedgerBinding | None = None
    staged: Path | None = None
    if sealed is not None:
        # Its plan held this checkout to the planned commit, clean (run_plan_refusals).
        assert planned is not None and planned.commit is not None and args.run_plan is not None
        assert args.replies is not None and args.output is not None
        binding = LedgerBinding(
            planned.commit,
            _variant_fingerprint(_trigger_fingerprint(), variant),
            str(args.replies.resolve()),
            tuple(sorted(args.cadences)),
            file_sha256(args.run_plan),
        )
        empty = not args.replies.exists() or not any(args.replies.iterdir())
        refused = resume_refusals(
            sealed.run, binding, missing_only=not args.fresh, replies_empty=empty
        )
        staged = args.output.with_name(args.output.name + ".unrecorded")
        if staged.exists():
            refused.append(
                f"{staged.name} is a receipt an earlier invocation wrote but never recorded: "
                "check the entry (dataset_registry ledger status) before removing it"
            )
        if refused:
            parser.error("; ".join(refused))
    ledger: SpendLedger | None = None
    if paid:
        # The plan's cap counts what its earlier invocations spent, so a resume never
        # restores it.
        assert run_plan is not None and args.run_plan is not None and args.ledger is not None
        assert max_usd is not None
        plan_sha256 = file_sha256(args.run_plan)
        try:
            earlier = plan_spend(args.ledger, plan_sha256)
        except (OSError, ValueError) as error:
            parser.error(
                f"--ledger: {' '.join(str(error).split())}: what this run plan spent before "
                "cannot be read"
            )
        print(
            f"Run plan {run_plan.run_id}: its earlier invocations made {earlier.attempts} HTTP "
            f"attempts, charged ${earlier.charged_usd:.6f} of its ${max_usd} cap"
            + (
                f" ({earlier.untagged_lines} older ledger lines name no run plan and are not "
                "counted)"
                if earlier.untagged_lines
                else ""
            )
        )
        assert prices is not None
        # The same reserve the ledger holds: this run's rates and its contract's ceiling.
        reserve = scaled_reserve(prices, calibrated, contract.max_tokens)
        refusal = resume_refusal(earlier, max_usd, reserve, acknowledged)
        if refusal is not None:
            parser.error(refusal)
        ledger = spend_ledger(plan_sha256, earlier)

    def stopped(reason: str) -> None:
        """A guard stopped the sealed run before its receipt: interrupted, resumable. An
        entry that cannot record that stays running, which resumes as interrupted."""
        if sealed is not None and args.registry is not None:
            try:
                record_ledger(args.registry, sealed, "interrupted", reason=reason)
            except (OSError, ValueError) as error:
                print(
                    f"Warning: the interruption was not recorded ({' '.join(str(error).split())})"
                    "; the entry stays running, which resumes as an interrupted run does",
                    file=sys.stderr,
                )

    if sealed is not None and binding is not None and args.registry is not None:
        # The run's own folder exists from its start, so a run stopped before its first
        # reply still resumes into it, missing-only.
        Path(binding.replies).mkdir(parents=True, exist_ok=True)
        try:
            record_ledger(
                args.registry,
                sealed,
                "started",
                commit=binding.commit,
                fingerprint=binding.fingerprint,
                replies=binding.replies,
                cadences=list(binding.cadences),
                run_plan_sha256=binding.run_plan_sha256,
            )
        except (OSError, ValueError) as error:
            parser.error(f"--registry: {' '.join(str(error).split())}")
    tasks = tasks_for(args.replies, offline=not paid, ledger=ledger)
    try:
        done = _execute(tasks, args.workers)
        if ledger is not None and ledger.refusal is not None:
            # Nothing was refused, but the ledger lost the line of an attempt it made.
            raise BudgetExhausted(ledger.refusal)
    except BudgetExhausted as error:
        assert ledger is not None
        print(
            f"Stopped by the spend cap: {error}. The replies read so far are saved and no "
            "receipt was written. " + _after_a_stop(ledger)
        )
        stopped("spend_cap")
        return BUDGET_EXIT
    except BaseException:
        stopped("error")
        raise
    finally:
        if ledger is not None:
            print("\n".join(ledger.summary()))
    missing = sum(result.missing for result in done)
    print(f"{sum(result.images_uploaded for result in done)} images uploaded to Google")
    if missing:
        print(
            f"{missing} clips have no saved reply; --preflight them, then buy them with "
            "--allow-paid-missing and spend limits"
        )
        stopped("missing_replies")
        return 1
    runs = [
        Run(
            every_s,
            tuple(
                (task.labels, result.route, result.reads)
                for task, result in zip(tasks, done, strict=True)
                if task.every_s == every_s
            ),
        )
        for every_s in args.cadences
    ]
    header = [
        f"Labels: sha256 {file_sha256(args.labels)}, {len(clips)} clips",
        f"Recording timestamps: {INPUT_TIMESTAMPS}",
        f"Trigger: production cloud palms; "
        f"{shipped_palm_model_id(HAND_MODEL_ID)}#{TOWARD_LENS_RULE}",
        "Trigger/input implementation fingerprint: "
        + _variant_fingerprint(_trigger_fingerprint(), variant),
        "Read-and-publish implementation (receipt only, never a reply key): " + _read_fingerprint(),
    ]
    if variant is not None:
        # The line above is the variant's fingerprint; this names the production one it
        # extends, as a production receipt prints it, so the two match line for line.
        header.append(
            f"Contract variant: {variant.variant} (eval-only; production never sends it); "
            f"fixtures/camera/{VARIANTS.name}/{variant.variant}.json sha256 "
            f"{variant.fixture_sha256}; extends production's trigger/input implementation "
            f"fingerprint {_trigger_fingerprint()}; {variant.change}"
        )
    if args.exact_truth:
        header.append(f"Exact truth: sha256 {file_sha256(args.exact_truth)}")
    if room_catalog:
        header += [
            f"Frozen room catalog: {room_catalog.room_id}; {room_catalog.snapshot_id}; "
            f"contents sha256 {room_catalog.sha256}; {len(room_catalog.items)} items; "
            f"truncated={room_catalog.truncated}",
            f"Catalog extension contract: sha256 {file_sha256(ROOM_CATALOG_CONTRACT)}",
            *(
                [
                    f"Clip contract: {ROOM_CATALOG_V2} (--clip-contract), the counted reading; "
                    f"Counted extension contract: sha256 {file_sha256(COUNTED_CONTRACT)}"
                ]
                if counted
                else [
                    f"Clip contract: {ROOM_CATALOG_V1} (--clip-contract): the route answers "
                    "room-catalog-v2 422, so each clip is read again in v1"
                ]
            ),
            "Explicit catalog cohort: " + ", ".join(labels.clip for labels in clips),
            "Catalog target selection is scored only against explicit catalog-bound human truth; "
            "missing mappings remain unverified.",
        ]
        if gate_facts is not None:
            assert args.gate_facts is not None
            header.append(
                f"Gate facts: sha256 {file_sha256(args.gate_facts)}; profile {gate_facts.profile}"
            )
    else:
        header.append(
            "Prompt: the no-catalog BASELINE (--baseline-prompt), a comparison only; the "
            "shipped Helper always reads with the room catalog"
        )
    header.append(
        "Reply mode: "
        + (
            "fresh only"
            if args.fresh
            else "reuse saved; new requests for missing replies"
            if args.allow_paid_missing
            else "saved only"
        )
    )
    if ledger is not None:
        header.append(
            f"Spend: run {ledger.run_id}; caps {ledger.max_attempts} HTTP attempts per "
            f"invocation and ${ledger.max_usd} per run plan; {ledger.attempts_made} attempts "
            f"charged ${ledger.charged_usd:.6f}; run plan total {ledger.plan_attempts} "
            f"attempts, ${ledger.plan_charged_usd:.6f}"
        )
        if ledger.acknowledged_extra_usd is not None:
            header.append(
                f"Spend past the plan's cap acknowledged (--acknowledge-extra-usd): up to "
                f"${ledger.acknowledged_extra_usd} beyond ${ledger.max_usd}, in all"
            )
    reading = frozenset(labels.clip for labels in clips) if sealed is not None else frozenset()
    held = sum(labels.split == "holdout" and labels.clip not in reading for labels in clips)
    if held:
        header.append(
            f"Includes {held} clips of the labels' former holdout (--allow-exposed-holdout): "
            "regression-exposed, never an independent test"
        )
    header += governance
    if sealed is not None:
        seal = sealed.seal
        header.append(
            f"Sealed run: {sealed.run.run} on session {sealed.session}; sealed labels sha256 "
            f"{seal.labels.sha256}, truth sha256 {seal.truth.sha256}, room catalog sha256 "
            f"{seal.room_catalog.sha256}. This receipt closes its ledger entry: exposed."
        )
    raw_labels = [
        json.loads(line)
        for line in args.labels.read_text(encoding="utf-8-sig").splitlines()
        if line.strip()
    ]
    text = receipt(
        contract,
        model,
        runs,
        header=header,
        exact_truth=exact_truth,
        room_catalog=room_catalog,
        gate_facts=gate_facts,
        rule=args.unit_rule,
        sealed=reading,
        clip_contract=args.clip_contract or ROOM_CATALOG_V1,
        raw_labels=raw_labels,
    )
    assert args.output is not None and outcomes is not None
    args.output.parent.mkdir(parents=True, exist_ok=True)
    if staged is None:
        with args.output.open("x", encoding="utf-8") as output:
            output.write(text)
    else:
        # Staged beside its place, recorded, then moved in: a sealed receipt on disk
        # always has its entry closed, and a close that is not recorded leaves no
        # receipt to read and an entry that resumes as an interrupted one.
        assert sealed is not None and args.registry is not None
        with staged.open("x", encoding="utf-8") as output:
            output.write(text)
        try:
            recorded = record_ledger(
                args.registry,
                sealed,
                "closed",
                reason="receipt_written",
                receipt_sha256=file_sha256(staged),
            )
        except (OSError, ValueError) as error:
            staged.unlink()
            print(
                f"The ledger did not record the receipt ({' '.join(str(error).split())}): no "
                "receipt written. The entry stays running; run again offline into the same "
                "--replies folder to write it."
            )
            return 1
        if not recorded:
            staged.unlink()
            print(
                f"Sealed session {sealed.session}'s entry was closed while this run went on: "
                "the session is exposed, so no sealed-holdout receipt is written. Its replies "
                "are saved: read them with --registry and --allow-exposed-holdout, as "
                "regression-exposed."
            )
            return 1
        staged.replace(args.output)
    document = reviewer_outcomes(
        runs,
        exact_truth,
        room_catalog,
        provenance={
            "labels_sha256": file_sha256(args.labels),
            "exact_truth_sha256": file_sha256(args.exact_truth) if args.exact_truth else None,
            "room_catalog_sha256": room_catalog.sha256 if room_catalog else None,
            "clip_contract": args.clip_contract if room_catalog else None,
            "gate_rule": args.unit_rule,
            "gate_facts_sha256": file_sha256(args.gate_facts) if args.gate_facts else None,
            "gate_facts_profile": gate_facts.profile if gate_facts else None,
            **(
                {}
                if variant is None
                else {
                    "contract_variant": variant.variant,
                    "contract_variant_sha256": variant.fixture_sha256,
                }
            ),
        },
        gate_facts=gate_facts,
        rule=args.unit_rule,
        sealed=reading,
    )
    with outcomes.open("x", encoding="utf-8") as saved:
        saved.write(json.dumps(document, indent=1) + "\n")
    if args.public_receipt is not None:
        from procuremate_agent.version import __version__

        public = reader_public_receipt(
            contract,
            model,
            runs,
            provenance={
                "run_id": run_plan.run_id if run_plan else None,
                "run_plan_sha256": file_sha256(args.run_plan) if args.run_plan else None,
                "commit": git_head(),
                "git_dirty": git_dirty(),
                "desktop_version": json.loads(
                    (AGENT.parent / "apps/desktop/package.json").read_text()
                )["version"],
                "helper_version": __version__,
                "labels_sha256": file_sha256(args.labels),
            },
            exact_truth=exact_truth,
            room_catalog=room_catalog,
            gate_facts=gate_facts,
            rule=args.unit_rule,
            sealed=reading,
            clip_contract=args.clip_contract or ROOM_CATALOG_V1,
            raw_labels=raw_labels,
            images_uploaded=sum(result.images_uploaded for result in done),
            calibrated_usd_per_read=calibrated,
        )
        # The private receipt and, for a sealed run, its successful ledger close already exist.
        with args.public_receipt.open("x", encoding="utf-8") as saved_public:
            saved_public.write(json.dumps(public, indent=2, sort_keys=True) + "\n")
    print("\n".join(text.splitlines()[: len(header) + 40]))
    print(f"Reviewer outcomes: {outcomes}")
    if sealed is not None:
        print(
            f"The sealed session {sealed.session} is now exposed: its ledger entry is closed, "
            "and it is never read as a holdout again."
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())

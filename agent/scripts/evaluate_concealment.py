"""Read labelled footage with the possible-concealment prompt and score it (PM-620).

Two modes, reported separately because they answer different questions:

- ``system``: each recording goes through the shipped palm trigger
  (``evaluate_event_detection.replay``: the production ``HandSampler`` over the
  labels' ``watched_area``, at the live 5 fps cadence). Every reach it reports
  is cut into one concealment clip, from 2 s before the reach to 10 s after the
  hand leaves the shelf, and read. A concealment the trigger never opened is
  never read, and is reported as such.
- ``reader``: each labelled action's own window, from 2 s before it starts to
  4 s after it ends, is read. That measures the reader alone, on hand-picked
  windows; it cannot say whether the trigger would have opened a clip.

A clip is the whole frame, or the labels' ``view``, at 2 frames a second, at most
32 frames, 768 px on the long edge, JPEG 80. It is wider and longer than the
inventory clip on purpose: the product's destination is usually outside the shelf
crop and after its 3 s tail. It goes to Gemini through the camera reader's own
client and committed contract (endpoint, model, reasoning effort), asked the
concealment question in ``scripts/concealment.py``. Nothing here changes the
Helper or the web app.

Every read is saved under ``--replies``: the reading's text or why it failed, the
policy id, each frame's sha256 and the provider attempts, never a frame. A saved
read is reused while its policy and frames are unchanged. Only a paid mode buys a
read: ``--fresh`` (a new or empty reply folder) or ``--allow-paid-missing`` (only
the reads the folder lacks). Either needs ``GEMINI_API_KEY``; ``--registry``, in
which every recording's session consents to ``gemini_paid_upload`` with the
people in frame confirmed, and no recording whose labels say a face is visible
(plan decision D12); ``--max-usd``, ``--max-attempts`` and ``--ledger``; and the
token rates. ``scripts/spend_guard.py`` reserves before every HTTP attempt what it
can cost at those rates and the reader's ``max_tokens`` (``priced_reserve``), and
stops the run, with no receipt, before either cap is passed. ``--preflight``
counts the reads and frames a run would send and its worst-case cost at that
reserve (at 2026 rates unless the token rates are given), sending nothing.
Replies, receipts and ledgers are refused inside a git checkout.

Unlike ``evaluate_gemini_clip.py`` this evaluator binds no run plan
(``dataset_registry`` ``RunPlan``); the caps and the consent check are its guards.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import math
import os
import statistics
import sys
from collections.abc import Iterable, Sequence
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any, cast

import cv2
import numpy as np

from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.hands import HandDetector, HandSampler, load_bundled_hand_model
from procuremate_agent.inference.trigger import HANDS, hand_search_region
from scripts.clip_contract import (
    CLIENT_ATTEMPTS,
    ClipContract,
    GeminiClient,
    GeminiError,
    Post,
    ProviderAttempt,
    ReadingMalformedError,
    http_post,
    load_contract,
)
from scripts.clip_measurement import TokenPrices, attempt_cost
from scripts.concealment import (
    CONTRACT,
    Box,
    ConcealmentLabels,
    Mode,
    Read,
    RecordingScore,
    clips_showing_faces,
    concealment_contract,
    load_labels,
    parse_reading,
    population_sha256,
    receipt_lines,
    score_recording,
    summarize,
    summary_record,
)
from scripts.dataset_registry import consent_basis, consent_refusals, file_sha256, load_registry
from scripts.evaluate_event_detection import (
    Footage,
    ReplayCamera,
    anchored_frames,
    camera_for,
    find_video,
    reaches,
    replay,
)
from scripts.event_labels import ClipLabels
from scripts.private_paths import refuse_inside_git
from scripts.spend_guard import (
    RESERVE_PRICES,
    BudgetExhausted,
    SpendLedger,
    append_jsonl,
    priced_reserve,
    worst_case_usd,
)

#: Seconds of look-back before a reach or a labelled action, as the reader clip keeps.
LEAD_S = 2.0
#: Seconds a system clip runs after the hand leaves the shelf.
SYSTEM_TAIL_S = 10.0
#: Seconds a reader clip runs after a labelled action ends.
READER_TAIL_S = 4.0
#: One frame every half second: 2 fps keeps a 14 s clip under the frame limit.
EVERY_S = 0.5
MAX_FRAMES = 32
MAX_EDGE = 768
JPEG_QUALITY = 80
#: The live input cadence the trigger replay runs at (5 fps).
TRIGGER_EVERY_S = 0.2
SAMPLING = {"every_s": EVERY_S, "jpeg_quality": JPEG_QUALITY, "max_edge": MAX_EDGE}
REPLY_FORMAT = "concealment-reply-v1"


# --- Windows and frames ---------------------------------------------------------


@dataclass(frozen=True)
class Window:
    """One clip to read: its anchor (a reach's entry, or a labelled action's start),
    and where it starts and ends, in recording seconds."""

    anchor_s: float
    start_s: float
    end_s: float


def reader_windows(labels: ConcealmentLabels) -> list[Window]:
    """Each labelled action's own window, kept inside the recording."""
    return [
        Window(
            anchor_s=action.start_s,
            start_s=max(0.0, action.start_s - LEAD_S),
            end_s=min(labels.duration_s, action.end_s + READER_TAIL_S),
        )
        for action in labels.actions
    ]


def system_windows(reached: Sequence[tuple[float, float]], *, duration_s: float) -> list[Window]:
    """One window per reported reach, from just before it to well after the hand leaves."""
    return [
        Window(
            anchor_s=entry_s,
            start_s=max(0.0, entry_s - LEAD_S),
            end_s=min(duration_s, exit_s + SYSTEM_TAIL_S),
        )
        for entry_s, exit_s in reached
    ]


def thin[T](frames: Sequence[T], limit: int) -> list[T]:
    """At most ``limit`` frames, evenly spread, the first and last always kept."""
    if len(frames) <= limit:
        return list(frames)
    last = len(frames) - 1
    return [frames[round(index * last / (limit - 1))] for index in range(limit)]


def encode(frame: np.ndarray, view: Box | None) -> str:
    """The frame cut to ``view``, its long edge at most ``MAX_EDGE``, as base64 JPEG."""
    height, width = frame.shape[:2]
    if view is not None:
        x, y, w, h = view
        left, top = round(x * width), round(y * height)
        right = min(width, max(left + 1, round((x + w) * width)))
        bottom = min(height, max(top + 1, round((y + h) * height)))
        frame = frame[top:bottom, left:right]
        height, width = frame.shape[:2]
    scale = MAX_EDGE / max(height, width)
    if scale < 1.0:
        size = (max(1, round(width * scale)), max(1, round(height * scale)))
        frame = cv2.resize(frame, size, interpolation=cv2.INTER_AREA)
    ok, data = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, JPEG_QUALITY])
    if not ok:
        raise ValueError("a frame could not be encoded as JPEG")
    return base64.b64encode(data.tobytes()).decode("ascii")


def clip_frames(
    frames: Iterable[tuple[float, np.ndarray]],
    windows: Sequence[Window],
    *,
    view: Box | None,
) -> list[list[dict[str, Any]]]:
    """Every window's wire frames from one pass over the recording, times relative to
    the window's start. A frame two windows share is encoded once."""
    cut: list[list[dict[str, Any]]] = [[] for _ in windows]
    for t, frame in frames:
        inside = [
            index
            for index, window in enumerate(windows)
            if window.start_s - 1e-6 <= t <= window.end_s + 1e-6
        ]
        if not inside:
            continue
        jpeg = encode(frame, view)
        for index in inside:
            cut[index].append({"t": round(t - windows[index].start_s, 3), "jpeg_b64": jpeg})
    return [thin(window_frames, MAX_FRAMES) for window_frames in cut]


# --- The trigger ----------------------------------------------------------------


class Trigger:
    """The shipped palm trigger, its detector loaded once and one toward-lens
    fallback per placement, as one camera per setup keeps it."""

    def __init__(self) -> None:
        self._detector: HandDetector | None = None
        self._cameras: dict[str, ReplayCamera] = {}

    def reaches(self, video: Path, labels: ConcealmentLabels) -> list[tuple[float, float]]:
        if self._detector is None:
            self._detector = load_bundled_hand_model()
        clip_labels = ClipLabels(
            clip=labels.clip,
            setup=labels.placement,
            body_visibility="unknown",
            zone=labels.watched_area,
            duration_s=labels.duration_s,
            events=(),
        )
        area = NormalizedBox(*labels.watched_area)
        sampler = HandSampler(self._detector, region=hand_search_region(area))
        run = replay(
            video,
            clip_labels,
            sampler,
            HANDS.reach,
            every_s=TRIGGER_EVERY_S,
            lens_fallback=camera_for(self._cameras, clip_labels),
        )
        return [(entry_s, exit_s) for entry_s, exit_s, _ in reaches(run)]


# --- Saved reads ----------------------------------------------------------------


class MissingReply(Exception):
    """A read with no saved reply, in a run that may not buy one."""


@dataclass(frozen=True)
class SavedRead:
    text: str | None
    failure: str | None
    attempts: tuple[ProviderAttempt, ...]


def reply_path(replies: Path, clip: str, mode: Mode, window: Window) -> Path:
    return replies / f"{clip}.{mode}.{round(window.anchor_s * 1000):09d}.json"


def frames_sha256(frames: Sequence[dict[str, Any]]) -> list[str]:
    return [hashlib.sha256(str(frame["jpeg_b64"]).encode("ascii")).hexdigest() for frame in frames]


def input_record(
    recording: str, windows: Sequence[Window], cut: Sequence[Sequence[dict[str, Any]]]
) -> dict[str, Any]:
    """Bind the comparison to the actual shared wire windows, times and JPEGs."""
    return {
        "recording": recording,
        "windows": [
            {
                "anchor_s": window.anchor_s,
                "start_s": window.start_s,
                "end_s": window.end_s,
                "times": [frame["t"] for frame in frames],
                "frames_sha256": frames_sha256(frames),
            }
            for window, frames in zip(windows, cut, strict=True)
        ],
    }


def input_sha256(records: Sequence[dict[str, Any]]) -> str:
    canonical = json.dumps(
        sorted(records, key=lambda record: record["recording"]),
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def load_saved(path: Path, policy_id: str, hashes: list[str]) -> SavedRead | None:
    """The saved read, or ``None`` when there is none or it was read from other inputs."""
    if not path.exists():
        return None
    raw = json.loads(path.read_text(encoding="utf-8"))
    if (
        not isinstance(raw, dict)
        or raw.get("format") != REPLY_FORMAT
        or raw.get("policy_id") != policy_id
        or raw.get("frames_sha256") != hashes
    ):
        return None
    attempts = tuple(ProviderAttempt(**attempt) for attempt in raw["attempts"])
    return SavedRead(text=raw["text"], failure=raw["failure"], attempts=attempts)


def _save(path: Path, policy_id: str, hashes: list[str], window: Window, read: SavedRead) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    record = {
        "format": REPLY_FORMAT,
        "policy_id": policy_id,
        "anchor_s": window.anchor_s,
        "start_s": window.start_s,
        "end_s": window.end_s,
        "frames_sha256": hashes,
        "text": read.text,
        "failure": read.failure,
        "attempts": [asdict(attempt) for attempt in read.attempts],
    }
    path.write_text(json.dumps(record, indent=1) + "\n", encoding="utf-8")


def read_window(
    *,
    contract: ClipContract,
    client: GeminiClient | None,
    path: Path,
    policy_id: str,
    window: Window,
    frames: Sequence[dict[str, Any]],
) -> SavedRead:
    """The window's saved read, or a new one bought through ``client`` and saved.

    ``BudgetExhausted`` passes through unsaved: the read was never made.
    """
    hashes = frames_sha256(frames)
    saved = load_saved(path, policy_id, hashes)
    if saved is not None:
        return saved
    if client is None:
        raise MissingReply(path.name)
    if len(frames) < 2:
        read = SavedRead(None, "the window holds fewer than two frames", ())
    else:
        before = len(client.attempts)
        text: str | None = None
        failure: str | None = None
        try:
            text = client.complete(contract.request(frames, model=contract.model)).text
        except GeminiError as error:
            failure = str(error)
        read = SavedRead(text, failure, tuple(client.attempts[before:]))
    _save(path, policy_id, hashes, window, read)
    return read


def as_read(window: Window, saved: SavedRead) -> Read:
    if saved.text is None:
        return Read(window.anchor_s, window.start_s, None, saved.failure or "no reply")
    try:
        return Read(window.anchor_s, window.start_s, parse_reading(saved.text))
    except ReadingMalformedError as error:
        return Read(window.anchor_s, window.start_s, None, f"reading malformed: {error}")


# --- Receipt --------------------------------------------------------------------


def _percentile(values: Sequence[float], share: float) -> float:
    ordered = sorted(values)
    return ordered[max(0, math.ceil(share * len(ordered)) - 1)]


def _latencies(saved: Sequence[SavedRead]) -> list[float]:
    """Per answered read, the seconds its attempts took in all."""
    return [
        sum(a.elapsed_s for a in read.attempts)
        for read in saved
        if read.text is not None and read.attempts
    ]


def _estimated_cost(saved: Sequence[SavedRead], prices: TokenPrices) -> tuple[Decimal, int]:
    """The known cost of every attempt, and how many attempts had unknown usage."""
    costs = [attempt_cost(a, prices) for read in saved for a in read.attempts]
    known = [cost for cost in costs if cost is not None]
    return sum(known, Decimal(0)), len(costs) - len(known)


def measurement_lines(
    saved: Sequence[SavedRead], frames_sent: int, prices: TokenPrices | None
) -> list[str]:
    failed = sum(read.text is None for read in saved)
    lines = [f"Reads: {len(saved)} ({failed} failed), {frames_sent} frames in all."]
    latencies = _latencies(saved)
    if latencies:
        lines.append(
            f"Reader latency per read: median {statistics.median(latencies):.1f} s, 95th "
            f"percentile {_percentile(latencies, 0.95):.1f} s, slowest {max(latencies):.1f} s "
            f"({len(latencies)} reads)."
        )
    attempts = [attempt for read in saved for attempt in read.attempts]
    if attempts:
        inputs = sum(a.input_tokens or 0 for a in attempts)
        outputs = sum(a.output_tokens or 0 for a in attempts)
        lines.append(f"Tokens: {inputs} input, {outputs} output, over {len(attempts)} attempts.")
        if prices is not None:
            total, unknown = _estimated_cost(saved, prices)
            per_read = total / len(saved) if saved else Decimal(0)
            lines.append(
                f"Estimated cost: ${total:.4f}, ${per_read:.4f} per read, at {prices.source}"
                + (f"; {unknown} attempts with unknown usage not counted." if unknown else ".")
            )
    return lines


def summary_measures(
    saved: Sequence[SavedRead], prices: TokenPrices | None
) -> tuple[float | None, str | None]:
    """The comparison's latency and cost: the median answered read, and the
    estimated cost per read when the token rates are known."""
    latencies = _latencies(saved)
    median = round(statistics.median(latencies), 3) if latencies else None
    if prices is None or not saved:
        return median, None
    total, unknown = _estimated_cost(saved, prices)
    if unknown or any(not read.attempts for read in saved):
        return median, None
    return median, f"{total / len(saved):.4f}"


def recording_lines(scores: Sequence[RecordingScore]) -> list[str]:
    """Private detail for the evaluator's own receipt: names each recording."""
    lines = ["Per recording:"]
    for score in scores:
        outcomes = ", ".join(f"{action.code} {action.outcome}" for action in score.actions)
        lines.append(
            f"  {score.clip} ({score.placement}): {outcomes or 'no actions'}; "
            f"stray flags {score.stray_alerts}"
        )
    return lines


# --- The run --------------------------------------------------------------------


def _decimal(text: str) -> Decimal:
    try:
        value = Decimal(text)
    except InvalidOperation as error:
        raise argparse.ArgumentTypeError(f"{text!r} is not a number") from error
    if not value.is_finite() or value < 0:
        raise argparse.ArgumentTypeError(f"{text!r} must be a nonnegative number")
    return value


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Score possible-concealment reads on labelled footage (PM-620).",
    )
    parser.add_argument("--labels", type=Path, required=True, help="concealment labels (JSONL)")
    parser.add_argument("--footage", type=Path, required=True, help="the recordings' folder")
    parser.add_argument("--replies", type=Path, required=True, help="private saved-reply folder")
    parser.add_argument("--output", type=Path, help="private receipt to write")
    parser.add_argument("--summary-json", type=Path, help="private summary for the comparison")
    parser.add_argument("--mode", choices=("system", "reader"), default="system")
    parser.add_argument("--clips", nargs="+", help="only these labelled recordings")
    parser.add_argument("--preflight", action="store_true", help="count reads; send nothing")
    paid = parser.add_mutually_exclusive_group()
    paid.add_argument("--fresh", action="store_true", help="paid: a new or empty reply folder")
    paid.add_argument(
        "--allow-paid-missing", action="store_true", help="paid: buy only the reads not saved"
    )
    parser.add_argument("--registry", type=Path, help="paid: the private registry.jsonl")
    parser.add_argument("--max-usd", type=_decimal, help="paid: the dollar cap")
    parser.add_argument("--max-attempts", type=int, help="paid: the HTTP attempt cap")
    parser.add_argument("--ledger", type=Path, help="paid: the private spend ledger (JSONL)")
    parser.add_argument("--input-usd-per-million", type=_decimal)
    parser.add_argument("--output-usd-per-million", type=_decimal)
    parser.add_argument("--price-source", help="where the token rates come from")
    return parser


def _prices(args: argparse.Namespace) -> TokenPrices | None:
    rates = (args.input_usd_per_million, args.output_usd_per_million, args.price_source)
    if all(rate is None for rate in rates):
        return None
    if any(rate is None for rate in rates):
        raise ValueError(
            "token rates need --input-usd-per-million, --output-usd-per-million and "
            "--price-source together"
        )
    return TokenPrices(
        input_usd_per_million=args.input_usd_per_million,
        output_usd_per_million=args.output_usd_per_million,
        source=args.price_source,
    )


def main(argv: Sequence[str] | None = None, *, post: Post = http_post) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    mode = cast(Mode, args.mode)
    paid = bool(args.fresh or args.allow_paid_missing)
    try:
        replies = refuse_inside_git(args.replies)
        output = None if args.output is None else refuse_inside_git(args.output)
        summary_json = None if args.summary_json is None else refuse_inside_git(args.summary_json)
        ledger_path = None if args.ledger is None else refuse_inside_git(args.ledger)
        clips = load_labels(args.labels)
        if args.clips:
            unknown = sorted(set(args.clips) - {labels.clip for labels in clips})
            if unknown:
                raise ValueError(f"not labelled: {', '.join(unknown)}")
            clips = [labels for labels in clips if labels.clip in set(args.clips)]
        videos = {labels.clip: find_video(args.footage, labels.clip) for labels in clips}
        prices = _prices(args)
    except (OSError, ValueError) as error:
        parser.error(str(error))

    contract = concealment_contract(load_contract())
    policy_id = contract.policy_id(contract.model, SAMPLING)
    governance: list[str] = []
    client: GeminiClient | None = None
    ledger: SpendLedger | None = None
    if paid and not args.preflight:
        needed = {
            "--registry": args.registry,
            "--max-usd": args.max_usd,
            "--max-attempts": args.max_attempts,
            "--ledger": ledger_path,
            "token rates": prices,
        }
        missing = [flag for flag, value in needed.items() if value is None]
        if missing:
            parser.error("a paid run needs " + ", ".join(missing))
        key = os.environ.get("GEMINI_API_KEY", "").strip()
        if not key:
            parser.error("a paid run needs GEMINI_API_KEY")
        if args.fresh and replies.exists() and any(replies.iterdir()):
            parser.error("--fresh needs a new or empty --replies folder")
        try:
            registry = load_registry(args.registry)
        except (OSError, ValueError) as error:
            parser.error(f"--registry: {error}")
        recordings: dict[str, str | None] = {
            labels.clip: file_sha256(videos[labels.clip]) for labels in clips
        }
        refused = consent_refusals(
            registry,
            "gemini_paid_upload",
            recordings,
            faces=clips_showing_faces(clips),
            today=datetime.now(UTC).date(),
        )
        if refused:
            more = f"; and {len(refused) - 5} more" if len(refused) > 5 else ""
            parser.error("--registry: " + "; ".join(refused[:5]) + more)
        governance = consent_basis(registry, "gemini_paid_upload", recordings)
        assert prices is not None and ledger_path is not None
        try:
            ledger = SpendLedger(
                args.max_attempts,
                args.max_usd,
                # The most an attempt can cost at these rates and the reader's ceiling.
                priced_reserve(prices, contract.max_tokens),
                prices=prices,
                run_id=f"concealment-{datetime.now(UTC):%Y%m%dT%H%M%SZ}",
                sink=append_jsonl(ledger_path),
            )
        except (OSError, ValueError) as error:
            parser.error(str(error))
        client = GeminiClient(contract, api_key=key, post=post, meter=ledger)

    trigger = Trigger()
    scores: list[RecordingScore] = []
    input_records: list[dict[str, Any]] = []
    saved_reads: list[SavedRead] = []
    planned_reads = planned_frames = frames_sent = 0
    missing_replies: list[str] = []
    try:
        for labels in clips:
            video = videos[labels.clip]
            windows = (
                reader_windows(labels)
                if mode == "reader"
                else system_windows(trigger.reaches(video, labels), duration_s=labels.duration_s)
            )
            if args.preflight:
                planned_reads += len(windows)
                planned_frames += sum(
                    min(MAX_FRAMES, math.floor((w.end_s - w.start_s) / EVERY_S) + 1)
                    for w in windows
                )
                continue
            cut = (
                clip_frames(anchored_frames(Footage(video), EVERY_S), windows, view=labels.view)
                if windows
                else []
            )
            if summary_json is not None:
                input_records.append(input_record(file_sha256(video), windows, cut))
            reads: list[Read] = []
            for window, frames in zip(windows, cut, strict=True):
                try:
                    saved = read_window(
                        contract=contract,
                        client=client,
                        path=reply_path(replies, labels.clip, mode, window),
                        policy_id=policy_id,
                        window=window,
                        frames=frames,
                    )
                except MissingReply as absent:
                    missing_replies.append(str(absent))
                    continue
                saved_reads.append(saved)
                frames_sent += len(frames)
                reads.append(as_read(window, saved))
            scores.append(score_recording(labels, reads))
    except BudgetExhausted as stopped:
        print(f"stopped before the cap was passed, with no receipt: {stopped}", file=sys.stderr)
        if ledger is not None:
            print("\n".join(ledger.summary()), file=sys.stderr)
        return 3

    if args.preflight:
        # The reserve the paid run's ledger will hold: at its token rates when they are
        # given, otherwise at the 2026 rates the reserve was sized at.
        reserve = priced_reserve(prices or RESERVE_PRICES, contract.max_tokens)
        worst = worst_case_usd(planned_reads, CLIENT_ATTEMPTS, reserve)
        rates = "" if prices is not None else " (at 2026 rates; pass the run's token rates)"
        print(
            f"Preflight ({mode}): {planned_reads} reads, about {planned_frames} frames; "
            f"worst case ${worst:.2f}{rates} if every read is sent {CLIENT_ATTEMPTS} times at "
            f"${reserve}, the most an attempt can cost. Nothing was sent."
        )
        return 0
    if missing_replies:
        parser.error(
            f"{len(missing_replies)} reads have no saved reply in {replies} (first: "
            f"{missing_replies[0]}): buy them with --allow-paid-missing, or point --replies "
            "at the run's folder"
        )

    summary = summarize(scores)
    lines = [
        *receipt_lines(summary, mode=mode),
        *measurement_lines(saved_reads, frames_sent, prices),
        f"Contract {CONTRACT}, model {contract.model}, policy {policy_id}.",
        *governance,
        *(ledger.summary() if ledger is not None else []),
        *recording_lines(scores),
    ]
    text = "\n".join(lines) + "\n"
    if output is not None:
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(text, encoding="utf-8")
    if summary_json is not None:
        median, per_read = summary_measures(saved_reads, prices)
        record = summary_record(
            summary,
            mode=mode,
            reader=f"gemini:{contract.model}",
            reads=len(saved_reads),
            median_latency_s=median,
            cost_per_read_usd=per_read,
            input_sha256=input_sha256(input_records),
            population_sha256=population_sha256(
                (file_sha256(videos[labels.clip]), labels) for labels in clips
            ),
        )
        summary_json.parent.mkdir(parents=True, exist_ok=True)
        summary_json.write_text(json.dumps(record, indent=1) + "\n", encoding="utf-8")
    print(text, end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

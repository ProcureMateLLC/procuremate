"""The labelled footage replayed from recorded model outputs, and its receipt.

``tests/test_labelled_replay.py`` replays the committed record of both models'
outputs on every labelled clip (``tests/fixtures/labelled-model-outputs.json.gz``)
through the harness's own code -- the historical samplers and routing,
``CameraReachPipeline`` and the scoring of ``evaluate_event_detection``
-- and compares the result with the committed receipt: the counts and every
reported reach's window. Three cadences: every recorded frame (5 fps, the
harness's cadence; about 4 fps on clips just faster than 20 fps), and every
other frame starting from the first or from the second (2.5 fps, the low end of
the live rate), as the published 2.5 fps numbers were measured.

For archived model-output records, ``build`` checks they reproduce the recorded run
and that rounding them changes no reported reach, then writes the fixture and
the receipt. After a deliberate change to the rules, ``receipt`` rewrites the
receipt from the committed fixture. See fixtures/camera/README.md.
"""

from __future__ import annotations

import argparse
import json
import statistics
import sys
from collections.abc import Callable
from concurrent.futures import ProcessPoolExecutor
from itertools import pairwise
from pathlib import Path

from scripts import evaluate_event_detection as harness
from scripts.event_labels import ClipLabels, load_labels, score_clip, summarize
from scripts.model_outputs import (
    ClipOutputs,
    from_json,
    read_fixture,
    to_json,
    write_fixture,
)

AGENT = Path(__file__).resolve().parents[1]
FIXTURE = AGENT / "tests" / "fixtures" / "labelled-model-outputs.json.gz"
RECEIPT = AGENT / "tests" / "fixtures" / "labelled-replay-receipt.txt"
LABELS = AGENT.parent / "fixtures" / "camera" / "footage-labels.jsonl"
# Scores and coordinates are kept to 1/SCALE, which ``build`` checks leaves every
# reported reach unchanged on every route and cadence. 1/10,000 does not: it moves
# a doorway wrist barely inside the watched area onto its edge, ending that reach
# a frame early.
SCALE = 100_000

#: (every, first): every `every`-th recorded frame from `first`.
CADENCES = ((1, 0), (2, 0), (2, 1))
TRIGGERS = ("auto", "pose", "hands", "pose-plain")


def replay_clip(
    labels: ClipLabels,
    outputs: ClipOutputs,
    *,
    every: int = 1,
    first: int = 0,
    trigger: str = "auto",
) -> harness.ClipRun:
    """The harness's run of one clip, with the recorded outputs standing in for the models.

    ``harness.replay_recorded`` with the historical routing: ``auto`` routes by
    the clip's watched area (``historical_trigger.choose_trigger``), as the
    committed fixture was recorded.
    """
    return harness.replay_recorded(
        labels, outputs, trigger=harness.trigger_name(trigger, labels), every=every, first=first
    )


def _cadence_name(every_s: float, every: int, first: int) -> str:
    rate = f"{1 / (every_s * every):g} fps"
    return rate if every == 1 else f"{rate} ({'ab'[first]})"


def _step(outputs: ClipOutputs) -> str:
    """The spacing of the recorded frames, which the clip's own frame rate sets."""
    t = [frame.t for frame in outputs.frames]
    return f"{statistics.median(b - a for a, b in pairwise(t)):.2f}" if len(t) > 1 else "-"


def _reach(entry_s: float, exit_s: float, arm: int | None) -> str:
    return f"{entry_s:.2f}-{exit_s:.2f}/{'?' if arm is None else arm}"


def _table(rows: list[list[str]]) -> list[str]:
    widths = [max(len(cells[i]) for cells in rows) for i in range(len(rows[0]))]
    return [
        "  ".join(cell.ljust(width) for cell, width in zip(cells, widths, strict=True)).rstrip()
        for cells in rows
    ]


def receipt(clips: list[ClipLabels], outputs: dict[str, ClipOutputs]) -> str:
    """Every cadence's counts (overall, per split, setup and clip) and reported reaches."""
    unmatched = sorted({labels.clip for labels in clips} ^ set(outputs))
    if unmatched:
        raise ValueError(
            f"clips labelled but not recorded, or recorded but not labelled: {unmatched}"
        )
    every_s = {outputs[labels.clip].every_s for labels in clips}
    if len(every_s) != 1:
        raise ValueError("every clip must be recorded at one cadence")
    [base] = every_s
    runs = {
        labels.clip: [
            replay_clip(labels, outputs[labels.clip], every=every, first=first)
            for every, first in CADENCES
        ]
        for labels in clips
    }
    scores = {
        labels.clip: [
            score_clip(labels, run.detections, slack_s=harness.LABEL_SLACK_S)
            for run in runs[labels.clip]
        ]
        for labels in clips
    }

    def found(members: list[ClipLabels], cadence: int) -> str:
        total = summarize(scores[labels.clip][cadence] for labels in members)
        return f"{total.hits}/{total.events} {total.duplicates} {total.false_alarms}"

    def read(members: list[ClipLabels], cadence: int) -> str:
        windows = [
            harness.contact_reach_windows(event, runs[labels.clip][cadence].detections)
            for labels in members
            for event in labels.events
        ]
        return f"{sum(n >= 1 for n in windows)}/{len(windows)} {sum(n >= 2 for n in windows)}"

    def rows(cell: Callable[[list[ClipLabels], int], str]) -> list[list[str]]:
        groups = [("all", clips)]
        groups += [
            (f"split {split}", [c for c in clips if c.split == split])
            for split in sorted({labels.split for labels in clips})
        ]
        groups += [
            (setup, [c for c in clips if c.setup == setup])
            for setup in sorted({labels.setup for labels in clips})
        ]
        return [
            [name] + [cell(members, i) for i in range(len(CADENCES))] for name, members in groups
        ]

    cadences = [_cadence_name(base, every, first) for every, first in CADENCES]
    per_clip = [
        [
            labels.clip,
            labels.setup,
            labels.split,
            harness.trigger_name("auto", labels),
            _step(outputs[labels.clip]),
            *(found([labels], i) for i in range(len(CADENCES))),
        ]
        for labels in clips
    ]
    reached = [
        [
            labels.clip if index == 0 else "",
            name,
            " ".join(_reach(*reach) for reach in harness.reaches(run)) or "none",
        ]
        for labels in clips
        for index, (name, run) in enumerate(zip(cadences, runs[labels.clip], strict=True))
    ]
    lines = [
        "Reach detection on the labelled footage, replayed from recorded model outputs",
        "(tests/test_labelled_replay.py).",
        f"{cadences[0]} is every recorded frame: each one at least {base:g} s after the last,",
        "which on footage just faster than 20 fps is every fifth frame, 0.25 s apart",
        f"(step: each clip's spacing in seconds). {cadences[1]} and {cadences[2]} are",
        "every other recorded frame, starting from the first and from the second.",
        "",
        "Actions found/labelled, actions reported twice, false alarms:",
        *_table([["", *cadences], *rows(found)]),
        "",
        f"Actions whose contact is within {harness.READ_SLACK_S:g} s of a reported reach, so the",
        "clip reader could report it/labelled, and within that of two reaches:",
        *_table([["", *cadences], *rows(read)]),
        "",
        *_table([["clip", "setup", "split", "route", "step", *cadences], *per_clip]),
        "",
        "Reported reaches: entry-exit in seconds/the arm acted on (? when the pipeline",
        "could not give the action to one hand).",
        *_table(reached),
    ]
    return "\n".join(lines) + "\n"


def _replays(
    task: tuple[ClipLabels, ClipOutputs, str],
) -> list[tuple[str, int, int, harness.Reaches]]:
    labels, outputs, trigger = task
    return [
        (
            trigger,
            every,
            first,
            harness.reaches(
                replay_clip(labels, outputs, every=every, first=first, trigger=trigger)
            ),
        )
        for every, first in CADENCES
    ]


def _all_replays(
    clips: list[ClipLabels], outputs: dict[str, ClipOutputs], workers: int
) -> dict[tuple[str, str, int, int], harness.Reaches]:
    tasks = [(labels, outputs[labels.clip], trigger) for labels in clips for trigger in TRIGGERS]
    with ProcessPoolExecutor(workers) as pool:
        return {
            (labels.clip, trigger, every, first): found
            for (labels, _, _), runs in zip(tasks, pool.map(_replays, tasks), strict=True)
            for trigger, every, first, found in runs
        }


def build(args: argparse.Namespace) -> int:
    clips = load_labels(args.labels)
    raw = {
        labels.clip: json.loads((args.recordings / f"{labels.clip}.json").read_text("utf-8"))
        for labels in clips
    }
    recorded = {clip: from_json(record) for clip, record in raw.items()}
    # 1. The records reproduce the video run.
    differ = []
    for labels in clips:
        video = raw[labels.clip]["video_run"]
        trigger = video["trigger"]
        run = replay_clip(labels, recorded[labels.clip], trigger=trigger)
        if not harness.reproduces(run, video["reaches"]):
            differ.append(labels.clip)
    if differ:
        print(f"replaying the records does not reproduce the video run: {differ}")
        return 1
    # 2. Rounding changes no reported reach, on any route or cadence.
    rounded = {
        clip: from_json(to_json(outputs, scale=args.scale)) for clip, outputs in recorded.items()
    }
    exact = _all_replays(clips, recorded, args.workers)
    coarse = _all_replays(clips, rounded, args.workers)
    changed = sorted(key for key in exact if exact[key] != coarse[key])
    if changed:
        print(f"rounding to 1/{args.scale} changes reported reaches: {changed}")
        return 1
    write_fixture(args.fixture, (recorded[labels.clip] for labels in clips), scale=args.scale)
    fixture = {outputs.clip: outputs for outputs in read_fixture(args.fixture)}
    args.receipt.write_bytes(receipt(clips, fixture).encode())
    print(
        f"{len(clips)} clips: {args.fixture} ({args.fixture.stat().st_size} bytes), {args.receipt}"
    )
    return 0


def rewrite_receipt(args: argparse.Namespace) -> int:
    fixture = {outputs.clip: outputs for outputs in read_fixture(args.fixture)}
    args.receipt.write_bytes(receipt(load_labels(args.labels), fixture).encode())
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    built = commands.add_parser(
        "build", help="fixture and receipt from archived model-output records"
    )
    built.add_argument("--recordings", type=Path, required=True)
    built.add_argument("--scale", type=int, default=SCALE)
    built.add_argument("--workers", type=int, default=6)
    rewritten = commands.add_parser("receipt", help="the receipt from the committed fixture")
    for command in (built, rewritten):
        command.add_argument("--labels", type=Path, default=LABELS)
        command.add_argument("--fixture", type=Path, default=FIXTURE)
        command.add_argument("--receipt", type=Path, default=RECEIPT)
    args = parser.parse_args()
    return build(args) if args.command == "build" else rewrite_receipt(args)


if __name__ == "__main__":
    sys.exit(main())

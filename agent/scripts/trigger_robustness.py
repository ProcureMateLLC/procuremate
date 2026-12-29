"""How the trigger holds up when the Helper processes fewer than 5 frames a second.

The Helper captures on a 0.2 s deadline that never rushes a missed frame, and its
recognition worker keeps only the latest frame per camera, so a busy facility
machine reads fewer frames than the 5 fps the labelled baseline was measured at.
On the recorded palms of a fresh run (``evaluate_event_detection
--record-model-outputs``), this replays the shipped reach rules at that 5 fps, at
both 2.5 fps halves, and with frames dropped at random (70% and 50% kept, four
seeds each, seeded per clip), and counts each setup's actions found, duplicates,
false alarms and actions whose contact lies in a reach window. No model runs and
no frame is decoded: the 101 labelled clips replay in seconds, at no cost.

On the #924 palms (2026-10-12) the close shelf found 71/75 at 5 fps, 70-71 at
2.5 fps, 68-69 keeping 70% of frames and 62-67 keeping 50%: up to 9 of 75 lost
when the rate drops. ``compare`` is the gate for any trigger change aimed at that
loss: a candidate fails if any setup gains a duplicate or a false alarm in any of
the eleven replays. A fresh video receipt still has to confirm a candidate that
passes. Each setup's clips replay in label order as one camera, sharing its
toward-lens fallback (``inference/lens_fallback.py``) afresh at every rate; the
results count what it judged, sent and capped (``lens_fallback``), which
``compare`` does not gate. Aggregates only, never a label's text::

    python -B -m scripts.trigger_robustness replay --labels <labels.jsonl> \\
        --model-outputs <palms folder> --output <out.json>
    python -B -m scripts.trigger_robustness compare <baseline.json> <candidate.json>
"""

from __future__ import annotations

import argparse
import hashlib
import json
import random
import sys
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

from scripts.evaluate_event_detection import (
    ReplayCamera,
    camera_for,
    contact_reach_windows,
    read_recording,
    replay_recorded,
    reproduces,
)
from scripts.event_labels import ClipLabels, load_labels, score_clip
from scripts.model_outputs import ClipOutputs

SCHEMA = "trigger-robustness-v1"
#: The cadence the palms must have been recorded at: the Helper's own.
RECORDED_EVERY_S = 0.2
#: The scoring slack past a label's edges, as the event-detection receipt uses.
SLACK_S = 0.5
#: What each replay counts per setup, in this order.
COUNTS = ("hits", "events", "duplicates", "false_alarms", "contact_in_window")


@dataclass(frozen=True)
class Rate:
    """One replay: every ``every``-th recorded frame from ``first``, then, with ``keep``,
    each frame kept with that chance (``random.Random(f"{clip}-{seed}")``)."""

    name: str
    every: int = 1
    first: int = 0
    keep: float | None = None
    seed: int = 0


RATES: tuple[Rate, ...] = (
    Rate("5fps"),
    Rate("2.5fps-a", every=2),
    Rate("2.5fps-b", every=2, first=1),
    *(Rate(f"keep70-s{seed}", keep=0.7, seed=seed) for seed in range(4)),
    *(Rate(f"keep50-s{seed}", keep=0.5, seed=seed) for seed in range(4)),
)


def thinned(outputs: ClipOutputs, rate: Rate) -> ClipOutputs:
    """The recording as this rate reads it, before ``every`` and ``first`` apply."""
    if rate.keep is None:
        return outputs
    chance = random.Random(f"{outputs.clip}-{rate.seed}")
    return replace(
        outputs, frames=tuple(frame for frame in outputs.frames if chance.random() < rate.keep)
    )


def group(labels: ClipLabels) -> str:
    """Where a clip's numbers are counted: its setup and its split."""
    return f"{labels.setup}/{labels.split}"


def replay(
    clips: Iterable[tuple[ClipLabels, ClipOutputs]],
    rates: Sequence[Rate] = RATES,
    fallbacks: dict[str, dict[str, ReplayCamera]] | None = None,
) -> dict[str, dict[str, dict[str, int]]]:
    """Each rate's counts (``COUNTS``) per setup and split.

    ``fallbacks`` receives each rate's cameras' toward-lens fallbacks, by setup.
    """
    listed = list(clips)
    results: dict[str, dict[str, dict[str, int]]] = {}
    for rate in rates:
        counts: dict[str, dict[str, int]] = {}
        cameras: dict[str, ReplayCamera] = {}
        for labels, outputs in listed:
            run = replay_recorded(
                labels,
                thinned(outputs, rate),
                every=rate.every,
                first=rate.first,
                lens_fallback=camera_for(cameras, labels),
            )
            score = score_clip(labels, run.detections, slack_s=SLACK_S)
            found = sum(
                contact_reach_windows(event, run.detections) >= 1 for event in labels.events
            )
            row = counts.setdefault(group(labels), dict.fromkeys(COUNTS, 0))
            for name, value in zip(
                COUNTS,
                (score.hits, score.events, score.duplicates, score.false_alarms, found),
                strict=True,
            ):
                row[name] += value
        results[rate.name] = dict(sorted(counts.items()))
        if fallbacks is not None:
            fallbacks[rate.name] = cameras
    return results


def lens_line(summaries: Mapping[str, Mapping[str, Mapping[str, int]]]) -> str:
    """One line over every replay's cameras: what the toward-lens fallback did."""
    cameras = [camera for rate in summaries.values() for camera in rate.values()]
    return (
        f"toward-lens fallback: {sum(c['sent'] for c in cameras)} sent, "
        f"{sum(c['capped'] for c in cameras)} capped over every replay; at most "
        f"{max((c['peak_window_held'] for c in cameras), default=0)} of a full window "
        "would have been dropped"
    )


def by_setup(counts: Mapping[str, Mapping[str, int]]) -> dict[str, dict[str, int]]:
    """A replay's counts summed over splits, per setup."""
    totals: dict[str, dict[str, int]] = {}
    for key, row in counts.items():
        total = totals.setdefault(key.split("/")[0], dict.fromkeys(COUNTS, 0))
        for name in COUNTS:
            total[name] += row[name]
    return dict(sorted(totals.items()))


def _row(row: Mapping[str, int]) -> str:
    return (
        f"{row['hits']}/{row['events']} found, {row['duplicates']} dup, "
        f"{row['false_alarms']} FA, contact in a window {row['contact_in_window']}"
    )


def replay_lines(results: Mapping[str, Mapping[str, Mapping[str, int]]]) -> list[str]:
    lines: list[str] = []
    for name, counts in results.items():
        lines.append(name)
        lines += [f"  {setup}: {_row(row)}" for setup, row in by_setup(counts).items()]
        lines += [
            f"  {key}: {_row(row)}" for key, row in counts.items() if not key.endswith("/dev")
        ]
    return lines


def gate(
    baseline: Mapping[str, Mapping[str, Mapping[str, int]]],
    candidate: Mapping[str, Mapping[str, Mapping[str, int]]],
) -> tuple[bool, list[str]]:
    """Whether a candidate passes (no setup gains a duplicate or a false alarm in any
    replay), and each replay's change per setup."""
    if set(baseline) != set(candidate):
        raise ValueError("the two results replayed different rates")
    passed = True
    lines: list[str] = []
    for name in baseline:
        before, after = by_setup(baseline[name]), by_setup(candidate[name])
        if set(before) != set(after) or any(
            before[setup]["events"] != after[setup]["events"] for setup in before
        ):
            raise ValueError(f"{name}: the two results scored different clips")
        for setup in before:
            delta = {key: after[setup][key] - before[setup][key] for key in COUNTS}
            worse = delta["duplicates"] > 0 or delta["false_alarms"] > 0
            passed = passed and not worse
            if any(delta.values()):
                lines.append(
                    f"{'FAIL' if worse else 'ok  '} {name} {setup}: found {delta['hits']:+d}, "
                    f"dup {delta['duplicates']:+d}, FA {delta['false_alarms']:+d}, contact in "
                    f"a window {delta['contact_in_window']:+d}"
                )
    lines.append(
        "PASS: no setup gains a duplicate or a false alarm in any replay"
        if passed
        else "FAIL: a setup gains a duplicate or a false alarm"
    )
    return passed, lines


def _read(path: Path) -> dict[str, Any]:
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict) or raw.get("schema") != SCHEMA:
        raise ValueError(f"{path.name} is not a {SCHEMA} file")
    return raw


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Replay recorded palms at lower sample rates, and gate a trigger change."
    )
    commands = parser.add_subparsers(dest="command", required=True)
    run = commands.add_parser("replay", help="replay recorded palms at every rate")
    run.add_argument("--labels", type=Path, required=True)
    run.add_argument("--model-outputs", type=Path, required=True, help="recorded palms")
    run.add_argument("--output", type=Path, required=True, help="a new file for the results")
    paired = commands.add_parser("compare", help="gate a candidate against a baseline")
    paired.add_argument("baseline", type=Path)
    paired.add_argument("candidate", type=Path)
    args = parser.parse_args(argv)
    if args.command == "compare":
        try:
            baseline, candidate = _read(args.baseline), _read(args.candidate)
            if baseline["labels_sha256"] != candidate["labels_sha256"]:
                raise ValueError("the two results were scored against different labels")
            passed, lines = gate(baseline["rates"], candidate["rates"])
        except (OSError, ValueError, KeyError) as error:
            parser.error(str(error))
        print("\n".join(lines))
        return 0 if passed else 1
    if args.output.exists():
        parser.error(f"{args.output} exists; write the results to a new file")
    clips: list[tuple[ClipLabels, ClipOutputs]] = []
    reproduced = 0
    recorded_cameras: dict[str, ReplayCamera] = {}
    for labels in load_labels(args.labels):
        path = args.model_outputs / f"{labels.clip}.json"
        if not path.is_file():
            continue
        try:
            outputs, recorded = read_recording(path, every_s=RECORDED_EVERY_S)
        except ValueError as error:
            parser.error(str(error))
        reproduced += reproduces(
            replay_recorded(labels, outputs, lens_fallback=camera_for(recorded_cameras, labels)),
            recorded,
        )
        clips.append((labels, outputs))
    if not clips:
        parser.error("no labelled clip has recorded palms in --model-outputs")
    if reproduced < len(clips):
        print(
            f"Warning: the shipped rules give the recorded run on {reproduced}/{len(clips)} "
            "clips: these palms were recorded under other rules",
            file=sys.stderr,
        )
    fallbacks: dict[str, dict[str, ReplayCamera]] = {}
    results = replay(clips, fallbacks=fallbacks)
    summaries = {
        rate: {setup: camera.summary() for setup, camera in sorted(cameras.items())}
        for rate, cameras in fallbacks.items()
    }
    document = {
        "schema": SCHEMA,
        "labels_sha256": hashlib.sha256(args.labels.read_bytes()).hexdigest(),
        "clips": len(clips),
        "recorded_run_reproduced": reproduced,
        "rates": results,
        "lens_fallback": summaries,
    }
    args.output.write_text(json.dumps(document, indent=1) + "\n", encoding="utf-8")
    print("\n".join([*replay_lines(results), lens_line(summaries)]))
    return 0


if __name__ == "__main__":
    sys.exit(main())

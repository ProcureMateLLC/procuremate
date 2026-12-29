"""Offline concealment-p7 capture coverage, using the shipped Helper's clip path.

This experiment measures whether a reader would receive the concealment moment.
It never calls a reader, reads an API key, or writes inventory. Its trial codes
all carry the protocol's ``P7-`` prefix: the older paid concealment experiment
(``scripts/concealment.py``) uses bare C1-C4 with other meanings, and stays separate.
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import math
import random
import re
import tempfile
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import date, timedelta
from pathlib import Path
from typing import Any

import numpy as np

from procuremate_agent.inference.clip import ClipConfig, ClipRecognition
from procuremate_agent.inference.geometry import NormalizedBox
from procuremate_agent.inference.hands import (
    TOWARD_LENS_RULE,
    HandSampler,
    load_bundled_hand_model,
)
from procuremate_agent.inference.pipeline import PipelineConfig, _clip_evidence_frames
from procuremate_agent.inference.pose import PoseSampler
from procuremate_agent.inference.reach import ReachConfig
from procuremate_agent.inference.rolling_buffer import RollingFrameBuffer
from procuremate_agent.inference.trigger import HANDS, hand_search_region
from scripts import dataset_registry as registry
from scripts.clip_contract import load_contract
from scripts.evaluate_event_detection import EPOCH, Footage, anchored_frames
from scripts.evaluate_gemini_clip import (
    TAIL_FRAMES,
    ContractRecognizer,
    ReadingPipeline,
    ReplyBook,
    _Read,
    _trigger_fingerprint,
)
from scripts.event_labels import SESSION_NAME, Box, ClipLabels, _box, _number, parse_labels
from scripts.private_paths import public_receipt_path, refuse_inside_git

PROTOCOL = "concealment-p7"
#: Prefixed so no code equals one from #995's reader evaluation (C1 = bag there)
#: or a recording-protocol trial code such as P7.
TOUCH = "P7-C6"
PHONE = "P7-C7"
PHONE_DISTRACTOR = f"{PHONE} scripted phone to pocket"
CONCEALMENT_TRIALS: dict[str, dict[str, Any]] = {
    "P7-C1": {"count": 8, "container": "pocket", "do": "Take one item to a trouser pocket."},
    "P7-C2": {"count": 8, "container": "bag", "do": "Take one item to a hip-level bag."},
    "P7-C3": {"count": 6, "container": "clothing", "do": "Take one item under a jacket/sweater."},
    "P7-C4": {"count": 6, "container": "none", "do": "Take one item and walk openly with it."},
    "P7-C5": {"count": 4, "container": "none", "do": "Take one item into a visible basket."},
    TOUCH: {"count": 6, "container": "none", "do": "Touch the shelf, then empty hand to pocket."},
    PHONE: {"count": 4, "container": "none", "do": "Own phone out/back to pocket; no shelf reach."},
}
POSITIVE = frozenset({"P7-C1", "P7-C2", "P7-C3"})
MEASURES = ("reach_found", "time_covered", "space_covered", "both", "evidence_covered")


def _bounded_box(value: object, name: str) -> Box:
    box = _box(value, name)
    if box[0] + box[2] > 1 + 1e-12 or box[1] + box[3] > 1 + 1e-12:
        raise ValueError(f"{name}: the whole box must be inside the frame")
    return box


def crop_box(area: Box, *, frame_size: tuple[int, int] | None = None) -> Box:
    """The Helper's padded inventory crop, including its pixel rounding when known."""
    x, y, width, height = _bounded_box(area, "monitoring box")
    left, top = max(0.0, x - width / 2), max(0.0, y - height / 2)
    right, bottom = min(1.0, x + 1.5 * width), min(1.0, y + 1.5 * height)
    if frame_size is not None:
        fw, fh = frame_size
        if fw < 1 or fh < 1:
            raise ValueError("frame dimensions must be positive")
        px = min(fw - 1, max(0, math.floor(round((x - width / 2) * fw, 6))))
        py = min(fh - 1, max(0, math.floor(round((y - height / 2) * fh, 6))))
        rx = min(fw, max(px + 1, math.ceil(round((x + 1.5 * width) * fw, 6))))
        by = min(fh, max(py + 1, math.ceil(round((y + 1.5 * height) * fh, 6))))
        left, top, right, bottom = px / fw, py / fh, rx / fw, by / fh
    return left, top, right - left, bottom - top


def time_covered(conceal_s: float, sent_ts_recording: Sequence[float]) -> bool:
    return bool(
        sent_ts_recording
        and min(sent_ts_recording) <= conceal_s <= max(sent_ts_recording)
        and min(abs(t - conceal_s) for t in sent_ts_recording) <= 0.5
    )


def space_covered(conceal_box: Box, crop: Box) -> float:
    x, y, width, height = _bounded_box(conceal_box, "concealment box")
    cx, cy, cw, ch = _bounded_box(crop, "crop")
    intersection = max(0.0, min(x + width, cx + cw) - max(x, cx)) * max(
        0.0, min(y + height, cy + ch) - max(y, cy)
    )
    return min(1.0, intersection / (width * height))


def evidence_covered(conceal_s: float, before_t_recording: float, after_t_recording: float) -> bool:
    return min(abs(conceal_s - before_t_recording), abs(conceal_s - after_t_recording)) <= 0.5


@dataclass(frozen=True)
class Trial:
    clip: str
    trial: int
    code: str
    start_s: float
    end_s: float
    conceal_s: float | None = None
    conceal_box: Box | None = None


@dataclass(frozen=True)
class CapturedClip:
    reach: tuple[float, float]
    frame_times: tuple[float, ...]
    evidence_times: tuple[float, float]
    crop: Box
    trigger_reach: tuple[float, float] | None = None


@dataclass(frozen=True)
class Replay:
    clips: tuple[CapturedClip, ...]
    reaches: tuple[tuple[float, float], ...]


def score_trial(trial: Trial, replay: Replay) -> dict[str, Any]:
    def matches(reach: tuple[float, float]) -> bool:
        return reach[0] <= trial.end_s + 0.5 and reach[1] >= trial.start_s - 0.5

    clips = [clip for clip in replay.clips if matches(clip.reach)]
    timed = [
        trial.conceal_s is not None and time_covered(trial.conceal_s, clip.frame_times)
        for clip in clips
    ]
    spaced = [
        trial.conceal_box is not None and space_covered(trial.conceal_box, clip.crop) >= 0.5 - 1e-12
        for clip in clips
    ]
    return {
        "clip": trial.clip,
        "trial": trial.trial,
        "code": trial.code,
        "container": CONCEALMENT_TRIALS[trial.code]["container"],
        "reach_found": any(matches(reach) for reach in replay.reaches),
        "time_covered": any(timed),
        "space_covered": any(spaced),
        "both": any(t and s for t, s in zip(timed, spaced, strict=True)),
        "evidence_covered": any(
            trial.conceal_s is not None and evidence_covered(trial.conceal_s, *clip.evidence_times)
            for clip in clips
        ),
        "reaches_triggered": sum(matches(reach) for reach in replay.reaches),
    }


def metric(k: int, n: int) -> dict[str, Any]:
    if not 0 <= k <= n:
        raise ValueError("metric requires 0 <= k <= n")
    if not n:
        return {"k": k, "n": n, "rate": None, "wilson95": None}
    p, z = k / n, 1.959963984540054
    denominator = 1 + z * z / n
    center = (p + z * z / (2 * n)) / denominator
    radius = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / denominator
    return {
        "k": k,
        "n": n,
        "rate": p,
        "wilson95": [max(0, center - radius), min(1, center + radius)],
    }


def summarize(rows: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    def measures(selected: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
        return {
            name: metric(sum(bool(row[name]) for row in selected), len(selected))
            for name in MEASURES
        }

    positive = [row for row in rows if row["code"] in POSITIVE]
    per_trial = {
        code: measures([row for row in rows if row["code"] == code]) for code in CONCEALMENT_TRIALS
    }
    complete = all(
        per_trial[code]["reach_found"]["n"] == kind["count"]
        for code, kind in CONCEALMENT_TRIALS.items()
    )
    both = sum(bool(row["both"]) for row in positive)
    return {
        "positive": measures(positive),
        "by_trial": per_trial,
        "by_container": {
            container: measures([row for row in rows if row["container"] == container])
            for container in ("pocket", "bag", "clothing", "none")
        },
        "negative_controls": {
            code: {
                "trials": sum(row["code"] == code for row in rows),
                "reaches_triggered": sum(
                    row["reaches_triggered"] for row in rows if row["code"] == code
                ),
            }
            for code in (TOUCH, PHONE)
        },
        "complete_protocol": complete,
        "gate_point_estimate": 0.8,
        "gate_passed": both / len(positive) >= 0.8 if complete else None,
        "summary": (
            "Today's clips would show the concealment moment to a reader in "
            f"{both} of {len(positive)} staged pocket/bag/clothing trials"
        ),
    }


def build_plan(session: str, seed: int) -> dict[str, Any]:
    if not re.fullmatch(SESSION_NAME, session):
        raise ValueError("session must be a registry session slug")
    groups: list[tuple[str, int]] = []
    for code, kind in CONCEALMENT_TRIALS.items():
        count = int(kind["count"])
        groups.extend([(code, 4)] if count == 4 else [(code, count // 2)] * 2)
    random.Random(seed).shuffle(groups)
    blocks = []
    trial = 0
    for number, (code, count) in enumerate(groups, 1):
        trials = []
        for index in range(count):
            trial += 1
            trials.append({"trial": trial, "code": code, "offset_s": 15 + 45 * index})
        blocks.append(
            {
                "block": number,
                "file": f"{session}.{number:03d}.mp4",
                "length_s": 15 + 45 * count,
                "trials": trials,
            }
        )
    return {"protocol": PROTOCOL, "session": session, "seed": seed, "blocks": blocks}


def checklist_rows(plan: Mapping[str, Any]) -> list[dict[str, str]]:
    rows: list[dict[str, str]] = []
    for block in plan["blocks"]:
        base = {"block": str(block["block"]), "file": block["file"], "mirror": "covered"}
        rows.append(
            {
                **base,
                "row": "clap",
                "at": "00:00",
                "code": "",
                "do": (
                    "Start recording and clap once in view. "
                    "Log clap time in recording seconds, or skipped."
                ),
                "log": "",
            }
        )
        for trial in block["trials"]:
            rows.append(
                {
                    **base,
                    "row": str(trial["trial"]),
                    "at": registry._clock(trial["offset_s"]),
                    "code": trial["code"],
                    "do": CONCEALMENT_TRIALS[trial["code"]]["do"],
                    "log": "",
                }
            )
        rows.append(
            {
                **base,
                "row": "end",
                "at": registry._clock(block["length_s"]),
                "code": "",
                "do": "Wait quietly, stop recording, and name the file as shown.",
                "log": "",
            }
        )
    return rows


def parse_operator_log(plan: Mapping[str, Any], text: str) -> dict[int, registry.BlockLog]:
    reader = csv.DictReader(io.StringIO(text))
    if reader.fieldnames != list(registry.CHECKLIST_COLUMNS):
        raise ValueError("operator log must keep the checklist columns")
    rows, expected = list(reader), checklist_rows(plan)
    if len(rows) != len(expected):
        raise ValueError("operator log must keep every checklist row")
    claps: dict[int, float | None] = {}
    trials: dict[int, dict[int, registry.TrialLog]] = {}
    for number, (row, want) in enumerate(zip(rows, expected, strict=True), 2):
        if any(
            (row.get(key) or "").strip() != want[key] for key in registry.CHECKLIST_COLUMNS[:-1]
        ):
            raise ValueError(f"operator log line {number}: edit only the log column")
        block, cell = int(want["block"]), (row.get("log") or "").strip()
        if want["row"] == "clap":
            clap = None if cell == "skipped" else float(cell)
            if clap is not None and (not math.isfinite(clap) or clap < 0):
                raise ValueError("clap must be finite and nonnegative")
            claps[block] = clap
        elif want["row"] == "end":
            if cell not in ("", "done"):
                raise ValueError("end row log must be blank or done")
        else:
            if claps[block] is None and cell not in ("", "skipped"):
                raise ValueError("a skipped block cannot contain performed trials")
            trials.setdefault(block, {})[int(want["row"])] = registry._trial_log(cell, number)
    return {
        number: registry.BlockLog(clap, trials.get(number, {})) for number, clap in claps.items()
    }


def _json(value: object) -> str:
    return json.dumps(value, indent=2, sort_keys=True, allow_nan=False) + "\n"


def _jsonl(values: Sequence[Mapping[str, Any]]) -> str:
    return "".join(json.dumps(value, sort_keys=True, allow_nan=False) + "\n" for value in values)


def _new_private(path: Path) -> Path:
    result = refuse_inside_git(path)
    if result.exists():
        raise ValueError(f"{result}: write-once output exists; choose a new filename")
    return result


def _write_new(files: Mapping[Path, str], *, readonly: bool = False) -> None:
    # All destinations were checked before any directory is created.
    written: list[Path] = []
    try:
        for path, content in files.items():
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("x", encoding="utf-8", newline="\n") as stream:
                stream.write(content)
            written.append(path)
            if readonly:
                path.chmod(0o444)
    except Exception:
        for path in written:
            path.chmod(0o600)
            path.unlink()
        raise


def write_script(registry_path: Path, session: str, seed: int) -> Path:
    refuse_inside_git(registry_path)
    state = registry.load_registry(registry_path, missing_ok=True)
    if session in state.sessions or session in state.forgotten:
        raise ValueError("script must be frozen before the session is registered")
    plan = build_plan(session, seed)
    directory = registry_path.parent / "protocols" / session
    plan_path = _new_private(directory / "concealment_plan.json")
    checklist = _new_private(directory / "checklist.csv")
    stream = io.StringIO(newline="")
    writer = csv.DictWriter(stream, fieldnames=registry.CHECKLIST_COLUMNS)
    writer.writeheader()
    writer.writerows(checklist_rows(plan))
    _write_new({plan_path: _json(plan), checklist: stream.getvalue()}, readonly=True)
    return plan_path


class CoverageRecognizer(ContractRecognizer):
    """Observe the real request and return an empty answer without reaching any client."""

    pipeline: ReadingPipeline
    captures: list[CapturedClip]
    crop: Box

    def recognize(self, payload: dict[str, Any]) -> dict[str, Any]:
        pending = self.pipeline._reading
        if pending is None or pending.clip is None:
            raise RuntimeError("capture must observe the active encoded clip")
        t0 = pending.clip.start_t
        parts = list(payload["frames"])
        entry, exit_s = float(payload["reach"]["entry_s"]), float(payload["reach"]["exit_s"])
        before, after = _clip_evidence_frames(
            parts, max(0, pending.entry_t - t0), pending.exit_t - t0
        )
        self.captures.append(
            CapturedClip(
                (t0 + entry, t0 + exit_s),
                tuple(t0 + float(part["t"]) for part in parts),
                (t0 + before.t, t0 + after.t),
                self.crop,
                (pending.entry_t, pending.exit_t),
            )
        )
        answer = {
            "movements": [],
            "model_id": self._contract.model_id(self._model),
            "policy_id": self._reading_contract.policy_id(self._model, payload["sampling"]),
        }
        self.read = _Read(frames=parts, sent=1, recognition=ClipRecognition.model_validate(answer))
        return answer


def capture_frames(
    frames: Iterable[tuple[float, np.ndarray]],
    labels: ClipLabels,
    sampler: PoseSampler,
    reach: ReachConfig,
    *,
    every_s: float = 0.2,
    trigger_model_id: str = "synthetic-evaluation",
) -> Replay:
    """Replay the unchanged harness with its actual recording clock and buffer order."""
    stamp = 0.0
    contract = load_contract()
    with tempfile.TemporaryDirectory(prefix="concealment-p7-") as temporary:
        # A new nonexistent path: constructor cannot load somebody else's private replies.
        recognizer = CoverageRecognizer(
            contract,
            model=contract.model,
            book=ReplyBook(Path(temporary) / "never-written.json", source_sha256="0" * 64),
            client=None,
        )
        recognizer.captures = []
        pipeline = ReadingPipeline(
            recognizer=recognizer,
            camera_id="evaluation",
            room_id="evaluation",
            config_revision="evaluation",
            monitoring_box=NormalizedBox(*labels.zone),
            pose_sampler=sampler,
            pose_model_id=trigger_model_id,
            config=PipelineConfig(reach=reach),
            monotonic=lambda: stamp,
            wall_clock=lambda: EPOCH + timedelta(seconds=stamp),
        )
        recognizer.pipeline = pipeline
        buffer = RollingFrameBuffer(clock=lambda: stamp)
        blank: np.ndarray | None = None
        shape: tuple[int, ...] | None = None
        for stamp, frame in frames:
            if shape is not None and shape != frame.shape:
                raise ValueError("recording changes frame dimensions")
            shape = frame.shape
            recognizer.crop = crop_box(labels.zone, frame_size=(frame.shape[1], frame.shape[0]))
            if not buffer.append(frame):
                raise RuntimeError(f"look-back could not keep frame at {stamp:.3f} s")
            pipeline.process_frame(frame, t=stamp, buffer=buffer)
            blank = np.zeros_like(frame) if blank is None else blank
        if blank is not None:
            end = stamp
            limit = TAIL_FRAMES + math.ceil(ClipConfig().trail_s / every_s) + 1
            for step in range(1, limit + 1):
                if step > TAIL_FRAMES and not pipeline.sending:
                    break
                stamp = end + step * every_s
                pipeline.process_frame(blank, t=stamp, buffer=buffer)
        if recognizer.fault is not None:
            raise recognizer.fault
        clips = tuple(recognizer.captures)
        reaches = tuple(
            dict.fromkeys(
                [clip.trigger_reach or clip.reach for clip in clips]
                + [outcome.reach for outcome in pipeline.outcomes]
            )
        )
        return Replay(clips, reaches)


@dataclass(frozen=True)
class SessionInputs:
    state: registry.Registry
    registered: registry.RegisteredSession
    session: registry.Session
    plan: dict[str, Any]
    paths: Mapping[str, Path]
    durations: Mapping[str, float]


def _object(value: object, name: str) -> dict[str, Any]:
    if not isinstance(value, dict) or any(not isinstance(key, str) for key in value):
        raise ValueError(f"{name} must be an object")
    return value


def _json_lines(path: Path) -> list[dict[str, Any]]:
    return [
        _object(registry._strict_json(line), f"{path.name} line")
        for line in path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]


def session_inputs(registry_path: Path, name: str, footage: Path | None) -> SessionInputs:
    refuse_inside_git(registry_path)
    state = registry.load_registry(registry_path)
    registered = state.sessions.get(name)
    if registered is None:
        raise ValueError("session is not registered")
    session = registry.read_session(registry_path.parent, registered)
    spec = session.spec
    if (
        spec.split != "dev"
        or spec.exposed
        or name in state.seals
        or name in state.ledger
        or any(source.split != "dev" for source in session.sources)
    ):
        raise ValueError("concealment-p7 refuses holdout, sealed, or exposed sessions")
    if spec.protocol.name != PROTOCOL:
        raise ValueError(f"session protocol must be {PROTOCOL}; #995's C-codes mean other actions")
    plan_path = registry_path.parent / "protocols" / name / "concealment_plan.json"
    refuse_inside_git(plan_path)
    if registry.file_sha256(plan_path) != spec.protocol.script_sha256:
        raise ValueError("concealment plan differs from the registered protocol hash")
    plan = _object(registry._strict_json(plan_path.read_text(encoding="utf-8")), "plan")
    seed = plan.get("seed")
    if isinstance(seed, bool) or not isinstance(seed, int) or plan != build_plan(name, seed):
        raise ValueError("concealment plan is not its deterministic seeded script")
    consent = registered.consent
    if (
        not consent.consent_ref
        or not consent.consent_ref.strip()
        or consent.consent_ref.upper().startswith(("FILL", "TODO"))
        or not consent.people_in_frame_confirmed
    ):
        raise ValueError(
            "staged actors and facility need a real consent reference and confirmation"
        )
    hashes = {source.clip: source.sha256 for source in session.sources}
    refusals = registry.consent_refusals(state, "local_eval", hashes, today=date.today())
    if refusals:
        raise ValueError("; ".join(refusals))
    source_root = refuse_inside_git(footage or registry_path.parent / "sources" / name)
    paths: dict[str, Path] = {}
    names = [path.name for path in source_root.iterdir()]
    for source in session.sources:
        if source.name != f"{source.clip}.mp4" or Path(source.name).name != source.name:
            raise ValueError("scripted recordings must use their exact clip.mp4 filename")
        if source.name in consent.excluded_sources:
            raise ValueError("consent excludes a recording in this session")
        if [item for item in names if item.startswith(source.clip)] != [source.name]:
            raise ValueError("recording is missing or has ambiguous duplicate/prefix files")
        path = refuse_inside_git(source_root / source.name)
        if path.stat().st_size != source.bytes or registry.file_sha256(path) != source.sha256:
            raise ValueError("recording bytes do not match the registered source")
        paths[source.clip] = path
    # Hash every recording before decoding any of them.
    durations = {clip: registry.decoded_duration(path) for clip, path in paths.items()}
    return SessionInputs(state, registered, session, plan, paths, durations)


def _logged_trials(
    inputs: SessionInputs, operator_log: Path
) -> dict[str, list[tuple[dict[str, Any], registry.TrialLog, float]]]:
    refuse_inside_git(operator_log)
    logs = parse_operator_log(inputs.plan, operator_log.read_text(encoding="utf-8"))
    recorded: dict[str, list[tuple[dict[str, Any], registry.TrialLog, float]]] = {}
    for block in inputs.plan["blocks"]:
        log = logs[block["block"]]
        clip = Path(block["file"]).stem
        if log.clap_s is None:
            if clip in inputs.paths:
                raise ValueError("a registered recording is marked skipped in the operator log")
            continue
        if clip not in inputs.paths:
            raise ValueError("a recorded block is missing from the registered sources")
        recorded[clip] = [
            (
                trial,
                log.trials[trial["trial"]],
                log.clap_s + trial["offset_s"] + log.trials[trial["trial"]].shift_s,
            )
            for trial in block["trials"]
            if log.trials[trial["trial"]].status != "skipped"
        ]
    if set(recorded) != set(inputs.paths):
        raise ValueError("registered recordings and recorded script blocks differ")
    return recorded


def write_template(
    inputs: SessionInputs,
    operator_log: Path,
    setup: str,
    zone: Box,
    body_visibility: str,
    output: Path,
) -> None:
    labels_path = _new_private(output)
    sidecar_path = _new_private(output.parent / "concealment.template.jsonl")
    if labels_path == sidecar_path:
        raise ValueError("labels and sidecar need different paths")
    _bounded_box(zone, "zone")
    rows, sidecars = [], []
    for clip, trials in _logged_trials(inputs, operator_log).items():
        events: list[dict[str, Any]] = []
        distractors: list[dict[str, Any]] = []
        for trial, log, cue in trials:
            code, number = trial["code"], trial["trial"]
            start, end = max(0, cue - 2), cue + 2
            if start >= inputs.durations[clip] or end > inputs.durations[clip]:
                raise ValueError("logged performed trial lies outside its recording")
            if code == PHONE and log.status != "unclear":
                distractors.append(
                    {
                        "start_s": start,
                        "end_s": min(cue + 10, inputs.durations[clip]),
                        "what": PHONE_DISTRACTOR,
                        "trial": number,
                        "code": code,
                    }
                )
                continue
            kind = (
                "unclear"
                if log.status == "unclear"
                else "touch_no_change"
                if code == TOUCH
                else "take"
            )
            event_index = len(events)
            events.append(
                {
                    "kind": kind,
                    "start_s": start,
                    "contact_s": cue,
                    "end_s": end,
                    "product": "",
                    "hand_box": None,
                    "trial": number,
                    "code": code,
                }
            )
            if kind == "take":
                sidecars.append(
                    {
                        "clip": clip,
                        "event_index": event_index,
                        "trial": number,
                        "container": CONCEALMENT_TRIALS[code]["container"],
                        "conceal_s": cue + 4,
                        "conceal_box": None,
                    }
                )
        rows.append(
            {
                "clip": clip,
                "session": inputs.session.spec.session,
                "split": "dev",
                "setup": setup,
                "body_visibility": body_visibility,
                "zone": list(zone),
                "duration_s": inputs.durations[clip],
                "events": events,
                "distractors": distractors,
            }
        )
    _write_new({labels_path: _jsonl(rows), sidecar_path: _jsonl(sidecars)})


def _integer(value: object, name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"{name} must be an integer")
    return value


def validate_inputs(
    inputs: SessionInputs,
    labels_path: Path,
    sidecar_path: Path,
    operator_log: Path,
    helper_box: Box | None,
) -> tuple[list[ClipLabels], list[Trial], dict[str, Any]]:
    for path in (labels_path, sidecar_path, operator_log):
        refuse_inside_git(path)
    labels_text = labels_path.read_text(encoding="utf-8")
    problems = registry.labels_problems(
        labels_text,
        session=inputs.session.spec.session,
        split="dev",
        registered=inputs.paths,
        others=(),
        recordings=[path.name for path in inputs.paths.values()],
        durations=inputs.durations,
        helper_box=helper_box,
        helper_box_required=inputs.session.spec.zone_source == "helper_saved_box",
    )
    if problems:
        raise ValueError("; ".join(problems))
    if helper_box is not None:
        _bounded_box(helper_box, "helper box")
    parsed = parse_labels(labels_text)
    performed = _logged_trials(inputs, operator_log)
    sidecars: dict[tuple[str, int], dict[str, Any]] = {}
    for side in _json_lines(sidecar_path):
        if set(side) != {"clip", "event_index", "trial", "container", "conceal_s", "conceal_box"}:
            raise ValueError("concealment sidecar has unexpected or missing fields")
        key = (str(side["clip"]), _integer(side["event_index"], "event_index"))
        if key in sidecars:
            raise ValueError("duplicate concealment sidecar event")
        sidecars[key] = side
    used_sidecars: set[tuple[str, int]] = set()
    trials: list[Trial] = []
    for raw in _json_lines(labels_path):
        clip = raw["clip"]
        duration = inputs.durations[clip]
        _bounded_box(raw["zone"], "zone")
        expected = {trial["trial"]: trial["code"] for trial, _log, _cue in performed[clip]}
        observed: set[int] = set()
        events = raw["events"]
        if [event["start_s"] for event in events] != sorted(event["start_s"] for event in events):
            raise ValueError("events must remain in recording-time order for sidecar indexes")
        for index, event in enumerate(events):
            number = _integer(event.get("trial"), "trial")
            code = event.get("code")
            if number in observed or expected.get(number) != code or code == PHONE:
                raise ValueError("event is not one unique performed trial from the operator log")
            observed.add(number)
            wanted = "touch_no_change" if code == TOUCH else "take"
            if event["kind"] != wanted:
                raise ValueError(
                    "performed trial needs an adjudicated scripted action; unclear is not truth"
                )
            start, end = _number(event["start_s"], "start"), _number(event["end_s"], "end")
            if not 0 <= start <= end <= duration:
                raise ValueError("event timing lies outside its recording")
            _bounded_box(event["hand_box"], "hand box")
            if wanted != "take":
                trials.append(Trial(clip, number, code, start, end))
                continue
            key = (clip, index)
            matched = sidecars.get(key)
            if matched is None or _integer(matched["trial"], "sidecar trial") != number:
                raise ValueError("every take needs its own matching concealment sidecar")
            if matched["container"] != CONCEALMENT_TRIALS[code]["container"]:
                raise ValueError("concealment container differs from the scripted trial")
            conceal_s = _number(matched["conceal_s"], "conceal_s")
            if not 0 <= conceal_s <= duration:
                raise ValueError("conceal_s lies outside its recording")
            box = (
                None
                if matched["conceal_box"] is None
                else _bounded_box(matched["conceal_box"], "conceal_box")
            )
            if matched["container"] != "none" and box is None:
                raise ValueError("pocket, bag and clothing trials need a drawn concealment box")
            used_sidecars.add(key)
            trials.append(Trial(clip, number, code, start, end, conceal_s, box))
        for distractor in raw.get("distractors", []):
            number = _integer(distractor.get("trial"), "distractor trial")
            if (
                number in observed
                or expected.get(number) != PHONE
                or distractor.get("code") != PHONE
                or distractor.get("what") != PHONE_DISTRACTOR
            ):
                raise ValueError(f"distractor must be a unique performed {PHONE} phone trial")
            observed.add(number)
            start, end = (
                _number(distractor["start_s"], "start"),
                _number(distractor["end_s"], "end"),
            )
            if not 0 <= start <= end <= duration:
                raise ValueError("distractor timing lies outside its recording")
            trials.append(Trial(clip, number, PHONE, start, end))
        if observed != set(expected):
            raise ValueError("labels omit a performed trial from the operator log")
    if used_sidecars != set(sidecars):
        raise ValueError("concealment sidecar does not point at a labelled take")
    binding = {
        "format": "concealment-p7-validation-v1",
        "protocol": PROTOCOL,
        "session": inputs.session.spec.session,
        "session_sha256": inputs.registered.entry.session_sha256,
        "registry_sha256": inputs.state.sha256,
        "script_sha256": inputs.session.spec.protocol.script_sha256,
        "labels_sha256": registry.file_sha256(labels_path),
        "concealment_sha256": registry.file_sha256(sidecar_path),
        "operator_log": str(operator_log.resolve()),
        "operator_log_sha256": registry.file_sha256(operator_log),
        "helper_box": list(helper_box) if helper_box is not None else None,
        "sources": {source.clip: source.sha256 for source in inputs.session.sources},
        "performed_trials": len(trials),
    }
    return parsed, trials, binding


def _sampler(labels: ClipLabels) -> tuple[PoseSampler, ReachConfig, str]:
    hands = load_bundled_hand_model()
    return (
        HandSampler(hands, region=hand_search_region(NormalizedBox(*labels.zone))),
        HANDS.reach,
        f"{hands.model_id}#{TOWARD_LENS_RULE}",
    )


def write_coverage(
    inputs: SessionInputs,
    labels_path: Path,
    sidecar_path: Path,
    output: Path,
    public: Path | None,
) -> dict[str, Any]:
    private_path = _new_private(output)
    public_path = public_receipt_path(public) if public else None
    receipt = _object(
        registry._strict_json(
            labels_path.with_suffix(".concealment-validation.json").read_text(encoding="utf-8")
        ),
        "validation receipt",
    )
    helper_box = (
        _bounded_box(receipt["helper_box"], "helper box")
        if receipt.get("helper_box") is not None
        else None
    )
    labels, trials, binding = validate_inputs(
        inputs, labels_path, sidecar_path, Path(receipt["operator_log"]), helper_box
    )
    if receipt != binding:
        raise ValueError(
            "validation receipt no longer matches its bound inputs; validate versioned files"
        )
    rows: list[dict[str, Any]] = []
    for clip in labels:
        sampler, reach, model = _sampler(clip)
        replay = capture_frames(
            anchored_frames(Footage(inputs.paths[clip.clip]), 0.2),
            clip,
            sampler,
            reach,
            trigger_model_id=model,
        )
        rows.extend(score_trial(trial, replay) for trial in trials if trial.clip == clip.clip)
    report = {
        "format": "concealment-p7-coverage-v1",
        "protocol": PROTOCOL,
        "trigger_fingerprint": _trigger_fingerprint(),
        "images_uploaded": 0,
        "inventory_writes": 0,
        **summarize(rows),
    }
    files = {private_path: _json({**report, "binding": binding, "trials": rows})}
    if public_path:
        files[public_path] = _json(report)
    _write_new(files)
    return report


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    script = commands.add_parser("script", help="freeze a seeded capture script before recording")
    script.add_argument("--registry", type=Path, required=True)
    script.add_argument("--session", required=True)
    script.add_argument("--seed", type=int, required=True)
    template = commands.add_parser(
        "labels-template", help="prefill labels and a concealment sidecar"
    )
    validate = commands.add_parser("labels-validate", help="validate and bind adjudicated labels")
    coverage = commands.add_parser("coverage", help="measure shipped capture coverage locally")
    for command in (template, validate, coverage):
        command.add_argument("--registry", type=Path, required=True)
        command.add_argument("--session", required=True)
        command.add_argument("--footage", type=Path, required=command is coverage)
    for command in (template, validate):
        command.add_argument("--operator-log", type=Path, required=True)
    template.add_argument("--setup", choices=("close_shelf", "far"), required=True)
    template.add_argument("--zone", nargs=4, type=float, required=True)
    template.add_argument(
        "--body-visibility",
        choices=("arm_or_hand_only", "upper_body_visible"),
        default="arm_or_hand_only",
    )
    template.add_argument("--out", type=Path, required=True)
    for command in (validate, coverage):
        command.add_argument("--labels", type=Path, required=True)
        command.add_argument("--concealment", type=Path, required=True)
    validate.add_argument("--helper-box", nargs=4, type=float)
    coverage.add_argument("--output", type=Path, required=True)
    coverage.add_argument("--public-receipt", type=Path)
    args = parser.parse_args(argv)
    try:
        if args.command == "script":
            path = write_script(args.registry, args.session, args.seed)
            print(
                _json({"protocol": PROTOCOL, "script_sha256": registry.file_sha256(path)}).strip()
            )
            return 0
        # Refuse output/collision paths before any decoding or computation.
        if args.command == "labels-template":
            _new_private(args.out)
            _new_private(args.out.parent / "concealment.template.jsonl")
        elif args.command == "labels-validate":
            _new_private(args.labels.with_suffix(".concealment-validation.json"))
        else:
            _new_private(args.output)
            if args.public_receipt:
                public_receipt_path(args.public_receipt)
        inputs = session_inputs(args.registry, args.session, args.footage)
        if args.command == "labels-template":
            write_template(
                inputs,
                args.operator_log,
                args.setup,
                _bounded_box(args.zone, "zone"),
                args.body_visibility,
                args.out,
            )
        elif args.command == "labels-validate":
            helper = _bounded_box(args.helper_box, "helper box") if args.helper_box else None
            _labels, _trials, binding = validate_inputs(
                inputs, args.labels, args.concealment, args.operator_log, helper
            )
            _write_new(
                {
                    _new_private(args.labels.with_suffix(".concealment-validation.json")): _json(
                        binding
                    )
                },
                readonly=True,
            )
        else:
            report = write_coverage(
                inputs, args.labels, args.concealment, args.output, args.public_receipt
            )
            print(report["summary"])
    except (OSError, ValueError, KeyError, TypeError) as error:
        parser.error(str(error))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

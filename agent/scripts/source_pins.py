"""What a saved Gemini reply depends on: the code that cuts and sends a clip, pinned by hash.

A paid reply is reused only while the inputs to the request this file names are
unchanged: the pure modules that sample, trigger, cut and encode a reach
(``INPUT_FILES``, whole, but for the definitions ``READ_DEFINITIONS`` names), and
the named functions elsewhere that drive them and send the clip
(``INPUT_FUNCTIONS``, by source). A function's pin covers its own text only, not
the module constants it reads or the unnamed helpers it calls: the evaluator's
fingerprint adds the settings and constants, and a new input must be added here.

What runs only after a reply came back, attributing its movements to reaches and
publishing them (``READ_FILES``, ``READ_FUNCTIONS``, ``READ_DEFINITIONS``), never
changes what is cut or sent, so it is not part of a reply's key: it is recorded
in the receipt instead (``receipt_pins``). Editing it, such as an attribution
rule, the ``window`` tag of ``clip_policy_id`` or an attribution-only clip
setting, keeps every paid reply, and the replay shows what the edit changes. Each
saved read also keeps the sha256 of every frame it was sent. Scoring, parsing,
accounting and the receipt are not pinned either; the raw reply text is kept and
parsed again on every replay.

Sources and files are hashed with line endings normalised to LF, so a CRLF
checkout pins the same as an LF one. A function is named ``module:qualname`` and
resolved when pinned, so the hash covers the code that would run now.
"""

from __future__ import annotations

import ast
import hashlib
import importlib
import inspect
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path

#: Whole pure modules a clip depends on, relative to the ``procuremate_agent`` package.
INPUT_FILES: tuple[str, ...] = (
    "inference/hands.py",
    "inference/trigger.py",
    "inference/reach.py",
    "inference/lens_fallback.py",
    "inference/palm_tiles.py",
    "inference/shelf_change.py",
    "inference/clip.py",
    "inference/rolling_buffer.py",
    "inference/hand_crop.py",
    "inference/geometry.py",
    "cameras/jpeg.py",
)

#: Top-level definitions an ``INPUT_FILES`` module holds that only read a reply or
#: stamp what is published: left out of that file's pin (with the comment lines
#: right above each). ``ClipConfig`` is left out because the evaluator's fingerprint
#: binds its values instead, all but ``READ_CLIP_SETTINGS``.
READ_DEFINITIONS: Mapping[str, tuple[str, ...]] = {
    "inference/clip.py": (
        "ClipConfig",
        "Seconds",
        "ClipMovement",
        "_Timed",
        "ClipRecognition",
        "MovementFault",
        "read_movement_with_fault",
        "read_movement",
        "movement_candidate",
        "clip_policy_id",
    ),
}

#: ``ClipConfig`` fields only attribution reads, after a clip's reply came back:
#: left out of the clip settings a reply is keyed on.
READ_CLIP_SETTINGS: tuple[str, ...] = ("window_slack_s", "same_movement_s")

#: Whole modules that only attribute or publish a reading: in the receipt, never a key.
READ_FILES: tuple[str, ...] = (
    "inference/movement_attribution.py",
    "inference/semantic_observation.py",
    "cloud/semantic_results.py",
)

#: The functions that only publish a reading or a question: in the receipt, never a key.
READ_FUNCTIONS: tuple[str, ...] = (
    "procuremate_agent.inference.pipeline:CameraReachPipeline._publish_passed_on",
    "procuremate_agent.inference.pipeline:CameraReachPipeline._publish_clip_movement",
    "procuremate_agent.inference.pipeline:CameraReachPipeline._publish_result",
    "procuremate_agent.inference.pipeline:CameraReachPipeline._emit_unidentified",
)

#: The functions outside those modules that sample, cut and send a clip, and decide
#: how often it is sent.
INPUT_FUNCTIONS: tuple[str, ...] = (
    "procuremate_agent.inference.pipeline:_collapse_arms",
    "procuremate_agent.inference.pipeline:_handling_arm",
    "procuremate_agent.inference.pipeline:_overlapping_reaches",
    "procuremate_agent.inference.pipeline:CameraReachPipeline.__init__",
    "procuremate_agent.inference.pipeline:CameraReachPipeline.process_frame",
    "procuremate_agent.inference.pipeline:CameraReachPipeline._retire_arm",
    "procuremate_agent.inference.pipeline:CameraReachPipeline._set_aside",
    "procuremate_agent.inference.pipeline:CameraReachPipeline._set_aside_outranked",
    "procuremate_agent.inference.pipeline:CameraReachPipeline._follow_clips",
    "procuremate_agent.inference.pipeline:CameraReachPipeline._clip_for",
    "procuremate_agent.inference.pipeline:CameraReachPipeline._recognise_clip",
    "procuremate_agent.inference.pipeline:CameraReachPipeline._submit_clip",
    "procuremate_agent.inference.pipeline:CameraReachPipeline._cut_clip",
    "procuremate_agent.inference.pipeline:CameraReachPipeline._read_clip",
    "procuremate_agent.inference.pipeline:CameraReachPipeline._ask_unread",
    "procuremate_agent.inference.pipeline:CameraReachPipeline._held_to_lens",
    "procuremate_agent.inference.pipeline:CameraReachPipeline._drops_held_to_lens",
    "procuremate_agent.cloud.transport:CloudTransport._send",
    "procuremate_agent.cloud.transport:CloudTransport.recognize_clip",
    "scripts.evaluate_event_detection:Footage",
    "scripts.evaluate_event_detection:anchored_frames",
    "scripts.evaluate_gemini_clip:cloud_frames",
    "scripts.evaluate_gemini_clip:_read_recording",
    "scripts.evaluate_gemini_clip:read_frames",
    "scripts.evaluate_gemini_clip:ReadingPipeline.__init__",
    "scripts.evaluate_gemini_clip:ReadingPipeline.sending",
    "scripts.evaluate_gemini_clip:_fingerprint",
    "scripts.evaluate_gemini_clip:_evaluation_transport",
    "scripts.evaluate_gemini_clip:ContractRecognizer.__init__",
    "scripts.evaluate_gemini_clip:ContractRecognizer.recognize",
    "scripts.evaluate_gemini_clip:ContractRecognizer._route",
    "scripts.evaluate_gemini_clip:ContractRecognizer._answer",
    "scripts.clip_contract:frame_label",
    "scripts.clip_contract:ClipContract.request",
    "scripts.clip_contract:CatalogClipContract.request",
    "scripts.clip_contract:CatalogClipContract.schema",
)

#: The code that applies a committed eval-only prompt variant to a clip's request
#: (``--contract-variant``). Only a variant read's key pins it, beside the variant's
#: fixture, so editing it never voids a production reply.
VARIANT_FUNCTIONS: tuple[str, ...] = (
    "scripts.clip_contract:VariantClipContract.request",
    "scripts.clip_contract:VariantClipContract.with_reach",
    "scripts.evaluate_gemini_clip:VariantRecognizer.recognize",
)

#: Event detection's own replay (its sampler, frame source and observing
#: pipeline). The cloud evaluator cuts clips with its own pipeline and sampler,
#: so no saved reply runs these and they are not part of a reply's key; a
#: trigger receipt pins them beside ``INPUT_FUNCTIONS``.
DETECTOR_FUNCTIONS: tuple[str, ...] = (
    "scripts.evaluate_event_detection:at_cadence",
    "scripts.evaluate_event_detection:live_frames",
    "scripts.evaluate_event_detection:ObservedPipeline",
)


@dataclass(frozen=True)
class PinSpec:
    """What to pin: files relative to ``root``, and functions named ``module:qualname``.

    ``without`` names, per file, the top-level definitions left out of its pin.
    """

    root: Path
    files: tuple[str, ...] = INPUT_FILES
    functions: tuple[str, ...] = INPUT_FUNCTIONS
    without: tuple[tuple[str, tuple[str, ...]], ...] = tuple(READ_DEFINITIONS.items())


def _lf_sha(data: bytes) -> str:
    return hashlib.sha256(data.replace(b"\r\n", b"\n")).hexdigest()


def source_sha(obj: Callable[..., object]) -> str:
    """sha256 of a function's or class's source, with LF line endings."""
    return _lf_sha(inspect.getsource(obj).encode("utf-8"))


def file_sha(path: Path) -> str:
    """sha256 of a file's bytes, with LF line endings."""
    return _lf_sha(path.read_bytes())


def _defined(node: ast.stmt) -> str | None:
    """The one name a top-level statement defines, if it defines exactly one."""
    if isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef | ast.ClassDef):
        return node.name
    if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
        return node.target.id
    if isinstance(node, ast.Assign) and len(node.targets) == 1:
        [target] = node.targets
        return target.id if isinstance(target, ast.Name) else None
    return None


def file_sha_without(path: Path, names: tuple[str, ...]) -> str:
    """sha256 of a module's text, LF line endings, without the named top-level definitions.

    Each definition goes with its decorators and the comment lines right above it.
    A name the module does not define at top level is an error: a stale list
    would otherwise pin code it was meant to leave out.
    """
    if not names:
        return file_sha(path)
    text = path.read_bytes().replace(b"\r\n", b"\n").decode("utf-8")
    lines = text.splitlines(keepends=True)
    dropped: set[int] = set()
    found: set[str] = set()
    for node in ast.parse(text).body:
        name = _defined(node)
        if name not in names or node.end_lineno is None:
            continue
        found.add(name)
        decorators = getattr(node, "decorator_list", [])
        first = min([node.lineno, *(decorator.lineno for decorator in decorators)]) - 1
        while first > 0 and lines[first - 1].lstrip().startswith("#"):
            first -= 1
        dropped.update(range(first, node.end_lineno))
    if missing := sorted(set(names) - found):
        raise ValueError(f"{path.name} defines no top-level {', '.join(missing)}")
    kept = "".join(line for index, line in enumerate(lines) if index not in dropped)
    return _lf_sha(kept.encode("utf-8"))


def resolve(name: str) -> Callable[..., object]:
    """The function or class a ``module:qualname`` names, as it is now (monkeypatches too).

    A property resolves to its getter.
    """
    module, sep, qualname = name.partition(":")
    if not sep or not module or not qualname:
        raise ValueError(f"{name!r}: name a function as module:qualname")
    target: object = importlib.import_module(module)
    for part in qualname.split("."):
        target = getattr(target, part)
    if isinstance(target, property) and target.fget is not None:
        target = target.fget
    if not callable(target):
        raise TypeError(f"{name!r} is not a function or class")
    return target


def pins(spec: PinSpec) -> dict[str, dict[str, str]]:
    """Each pinned file's and function's sha256, in the spec's order."""
    without = dict(spec.without)
    return {
        "files": {
            name: file_sha_without(spec.root / name, without.get(name, ())) for name in spec.files
        },
        "functions": {name: source_sha(resolve(name)) for name in spec.functions},
    }


def receipt_pins(root: Path) -> dict[str, dict[str, str]]:
    """What a receipt records but a reply is not keyed on: every input file whole, and
    every input and read function, so a receipt names all the code behind its numbers."""
    return pins(
        PinSpec(
            root,
            files=(*INPUT_FILES, *READ_FILES),
            functions=(*INPUT_FUNCTIONS, *READ_FUNCTIONS),
            without=(),
        )
    )

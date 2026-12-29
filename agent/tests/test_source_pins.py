"""Saved replies are pinned to what was sent and which reaches were cut, nothing more."""

from __future__ import annotations

import hashlib
import importlib.util
import sys
from pathlib import Path
from types import ModuleType

import pytest

from procuremate_agent.inference import pipeline
from scripts.source_pins import (
    DETECTOR_FUNCTIONS,
    INPUT_FILES,
    INPUT_FUNCTIONS,
    READ_CLIP_SETTINGS,
    READ_DEFINITIONS,
    READ_FILES,
    READ_FUNCTIONS,
    VARIANT_FUNCTIONS,
    PinSpec,
    file_sha,
    file_sha_without,
    pins,
    receipt_pins,
    resolve,
    source_sha,
)

PACKAGE = Path(pipeline.__file__).resolve().parents[1]
SOURCE = "def step(x):\n    # one line of input code\n    return x + 1\n"


def _module(path: Path, text: str, newline: str, monkeypatch: pytest.MonkeyPatch) -> ModuleType:
    path.write_bytes(text.replace("\n", newline).encode())
    spec = importlib.util.spec_from_file_location(path.stem, path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, path.stem, module)
    spec.loader.exec_module(module)
    return module


def test_input_functions_and_files_are_pinned() -> None:
    # A change here changes every saved reply's key: make it deliberately.
    assert INPUT_FILES == (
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
    assert INPUT_FUNCTIONS == (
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
    # Event detection's own replay: a saved reply never runs it, so it stays out
    # of the reply key and is pinned only where a trigger receipt needs it.
    assert DETECTOR_FUNCTIONS == (
        "scripts.evaluate_event_detection:at_cadence",
        "scripts.evaluate_event_detection:live_frames",
        "scripts.evaluate_event_detection:ObservedPipeline",
    )
    assert not set(DETECTOR_FUNCTIONS) & set(INPUT_FUNCTIONS)


def test_what_reads_and_publishes_a_reply_is_in_the_receipt_never_a_key() -> None:
    # Attribution and publishing run after the reply came back: they never change what
    # is cut or sent, so editing them must not void a paid reply. Before this split an
    # attribution fix voided all 31 saved reads of every C1-dev run.
    assert READ_FILES == (
        "inference/movement_attribution.py",
        "inference/semantic_observation.py",
        "cloud/semantic_results.py",
    )
    assert READ_FUNCTIONS == (
        "procuremate_agent.inference.pipeline:CameraReachPipeline._publish_passed_on",
        "procuremate_agent.inference.pipeline:CameraReachPipeline._publish_clip_movement",
        "procuremate_agent.inference.pipeline:CameraReachPipeline._publish_result",
        "procuremate_agent.inference.pipeline:CameraReachPipeline._emit_unidentified",
    )
    # clip.py cuts and encodes the clip, and also reads the reply and names its
    # policy: only the reading half is left out, so a window-tag bump keeps replies.
    assert dict(READ_DEFINITIONS) == {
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
        )
    }
    assert READ_CLIP_SETTINGS == ("window_slack_s", "same_movement_s")
    assert not set(READ_FILES) & set(INPUT_FILES)
    assert not set(READ_FUNCTIONS) & {*INPUT_FUNCTIONS, *DETECTOR_FUNCTIONS, *VARIANT_FUNCTIONS}
    assert set(READ_DEFINITIONS) <= set(INPUT_FILES)
    receipt = receipt_pins(PACKAGE)
    assert list(receipt["files"]) == [*INPUT_FILES, *READ_FILES]
    assert list(receipt["functions"]) == [*INPUT_FUNCTIONS, *READ_FUNCTIONS]
    # The receipt pins each file whole, reading half included.
    assert receipt["files"]["inference/clip.py"] == file_sha(PACKAGE / "inference/clip.py")
    assert (
        pins(PinSpec(PACKAGE))["files"]["inference/clip.py"]
        != receipt["files"]["inference/clip.py"]
    )


def test_the_code_that_applies_a_prompt_variant_is_pinned_apart() -> None:
    # Only a variant read's key pins it (PR-7): production's saved replies, and a
    # trigger receipt's pins, never change when it does.
    assert VARIANT_FUNCTIONS == (
        "scripts.clip_contract:VariantClipContract.request",
        "scripts.clip_contract:VariantClipContract.with_reach",
        "scripts.evaluate_gemini_clip:VariantRecognizer.recognize",
    )
    assert not set(VARIANT_FUNCTIONS) & {*INPUT_FUNCTIONS, *DETECTOR_FUNCTIONS}
    assert PinSpec(PACKAGE).functions == INPUT_FUNCTIONS
    for name in VARIANT_FUNCTIONS:
        assert callable(resolve(name)), name


def test_every_pin_names_real_code() -> None:
    for name in (*INPUT_FILES, *READ_FILES):
        assert (PACKAGE / name).is_file(), name
    for name in (*INPUT_FUNCTIONS, *DETECTOR_FUNCTIONS, *READ_FUNCTIONS):
        assert callable(resolve(name)), name
    # Every definition left out of a file's pin is defined there (else this raises).
    for name, definitions in READ_DEFINITIONS.items():
        file_sha_without(PACKAGE / name, definitions)
    from procuremate_agent.inference.clip import ClipConfig

    assert set(READ_CLIP_SETTINGS) <= set(ClipConfig.__dataclass_fields__)
    pinned = pins(PinSpec(PACKAGE))
    assert set(pinned) == {"files", "functions"}
    assert list(pinned["files"]) == list(INPUT_FILES)
    assert list(pinned["functions"]) == list(INPUT_FUNCTIONS)
    assert all(len(value) == 64 for group in pinned.values() for value in group.values())


def test_a_name_resolves_through_its_module_and_qualified_name() -> None:
    assert (
        resolve("procuremate_agent.inference.pipeline:CameraReachPipeline._read_clip")
        is pipeline.CameraReachPipeline._read_clip
    )
    with pytest.raises(ValueError, match="module:qualname"):
        resolve("procuremate_agent.inference.pipeline._collapse_arms")
    with pytest.raises(AttributeError):
        resolve("procuremate_agent.inference.pipeline:no_such_function")


def test_a_property_pins_its_getter() -> None:
    from scripts.evaluate_gemini_clip import ReadingPipeline

    sending = vars(ReadingPipeline)["sending"]
    assert isinstance(sending, property) and sending.fget is not None
    assert resolve("scripts.evaluate_gemini_clip:ReadingPipeline.sending") is sending.fget


def test_a_function_pins_its_source_whatever_the_line_endings(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    lf = _module(tmp_path / "pinned_lf.py", SOURCE, "\n", monkeypatch)
    crlf = _module(tmp_path / "pinned_crlf.py", SOURCE, "\r\n", monkeypatch)
    edited_source = SOURCE.replace("x + 1", "x + 2")
    edited = _module(tmp_path / "pinned_edit.py", edited_source, "\n", monkeypatch)
    assert source_sha(lf.step) == source_sha(crlf.step)
    assert source_sha(lf.step) == hashlib.sha256(SOURCE.encode()).hexdigest()
    assert source_sha(edited.step) != source_sha(lf.step)


def test_a_file_pins_its_bytes_whatever_the_line_endings(tmp_path: Path) -> None:
    lf, crlf, edited = (tmp_path / name for name in ("lf.py", "crlf.py", "edited.py"))
    lf.write_bytes(SOURCE.encode())
    crlf.write_bytes(SOURCE.replace("\n", "\r\n").encode())
    edited.write_bytes((SOURCE + "# edited\n").encode())
    assert file_sha(lf) == file_sha(crlf) == hashlib.sha256(SOURCE.encode()).hexdigest()
    assert file_sha(edited) != file_sha(lf)


def test_pins_cover_exactly_the_spec(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    module = _module(tmp_path / "pinned_spec.py", SOURCE, "\n", monkeypatch)
    (tmp_path / "pure.py").write_bytes(SOURCE.encode())
    spec = PinSpec(tmp_path, files=("pure.py",), functions=("pinned_spec:step",))
    assert pins(spec) == {
        "files": {"pure.py": file_sha(tmp_path / "pure.py")},
        "functions": {"pinned_spec:step": source_sha(module.step)},
    }


MIXED = '''"""Cuts a clip, and reads its reply."""

import math

LADDER = (0, -15)


def cut(x):
    return x * 2


#: What a reply says.
@staticmethod
def read(reply):
    return reply


Fault = int
'''


def _mixed(path: Path, text: str = MIXED, newline: str = "\n") -> Path:
    path.write_bytes(text.replace("\n", newline).encode())
    return path


def test_a_file_pin_can_leave_out_named_definitions(tmp_path: Path) -> None:
    whole = _mixed(tmp_path / "whole.py")
    kept = file_sha_without(whole, ("read", "Fault"))
    assert kept != file_sha(whole)
    assert file_sha_without(whole, ()) == file_sha(whole)
    # Editing a left-out definition, its decorator or the comment right above it keeps
    # the pin; so does a CRLF checkout.
    for edited in (
        MIXED.replace("return reply", "return reply.strip()"),
        MIXED.replace("@staticmethod", "@classmethod"),
        MIXED.replace("#: What a reply says.", "#: What the reply says now."),
        MIXED.replace("Fault = int", "Fault = str"),
    ):
        assert file_sha_without(_mixed(tmp_path / "edit.py", edited), ("read", "Fault")) == kept
    assert file_sha_without(_mixed(tmp_path / "crlf.py", newline="\r\n"), ("read", "Fault")) == kept
    # Editing anything else, a constant included, changes it.
    for edited in (
        MIXED.replace("return x * 2", "return x * 3"),
        MIXED.replace("(0, -15)", "(0, -30)"),
        MIXED.replace("import math", "import cmath"),
    ):
        assert file_sha_without(_mixed(tmp_path / "edit.py", edited), ("read", "Fault")) != kept


def test_a_file_pin_refuses_to_leave_out_what_the_file_does_not_define(tmp_path: Path) -> None:
    whole = _mixed(tmp_path / "whole.py")
    with pytest.raises(ValueError, match="defines no top-level gone"):
        file_sha_without(whole, ("read", "gone"))


def test_a_spec_leaves_definitions_out_only_of_the_files_it_names(tmp_path: Path) -> None:
    whole = _mixed(tmp_path / "whole.py")
    spec = PinSpec(tmp_path, files=("whole.py",), functions=(), without=(("whole.py", ("read",)),))
    assert pins(spec)["files"] == {"whole.py": file_sha_without(whole, ("read",))}
    # A file the spec does not pin is never read, whatever it would leave out of it.
    spec = PinSpec(tmp_path, files=(), functions=(), without=(("absent.py", ("read",)),))
    assert pins(spec) == {"files": {}, "functions": {}}

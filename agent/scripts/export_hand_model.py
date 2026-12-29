# /// script
# requires-python = ">=3.11,<3.12"
# dependencies = [
#   "numpy==1.26.4",
#   "onnx==1.15.0",
#   "onnxruntime==1.17.3",
#   "protobuf==3.20.3",
#   "tensorflow==2.15.1",
#   "tf2onnx==1.16.1",
# ]
# ///
"""Rebuild the palm detector the helper bundles, byte for byte, from Google's release.

The source is MediaPipe's full-range palm detector (BlazePalm), taken from the
pinned ``mediapipe`` 0.10.21 wheel on PyPI (Apache-2.0). The script verifies the
wheel and the model file inside it, converts it to ONNX, renames tf2onnx's
randomly suffixed constants in graph order so the output is reproducible, checks
the ONNX outputs against TensorFlow Lite's on procedural frames, and refuses to
write anything whose hash differs from the artifact committed at
``procuremate_agent/inference/assets``.

Run: ``uv run agent/scripts/export_hand_model.py --output-dir <new dir>``
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path
from typing import Any

WHEEL_URL = (
    "https://files.pythonhosted.org/packages/ad/83/56f760fecdc60de84c529d6c05c9dfc7d972617c6632bd254d5e021e5b16/"
    "mediapipe-0.10.21-cp311-cp311-manylinux_2_28_x86_64.whl"
)
WHEEL_SHA256 = "05dc4a9e593655a79558d05d6227d31018c2537a4bd3362b51e230cf22aecfe3"
WHEEL_SIZE = 35_622_638
TFLITE_MEMBER = "mediapipe/modules/palm_detection/palm_detection_full.tflite"
TFLITE_SHA256 = "1b14e9422c6ad006cde6581a46c8b90dd573c07ab7f3934b5589e7cea3f89a54"
EXPECTED_ARTIFACT_SHA256 = "2fddf9e20100bf227f7d2911273229a81d3cdd19052463dfb82fa3e490245802"
OPSET = 17
# Relative to each value's magnitude (box regressors are in pixels of a 192 grid).
# TensorFlow Lite runs XNNPACK kernels that accumulate differently from ONNX
# Runtime; 2e-4 was measured, which moves a palm score by under 1e-4.
PARITY_MAX_RELATIVE = 1e-3


class ExportError(RuntimeError):
    """The source, the conversion, or the parity check did not hold."""


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _wheel(local: Path | None) -> bytes:
    if local is not None:
        data = local.read_bytes()
    else:
        with urllib.request.urlopen(WHEEL_URL, timeout=120) as response:  # noqa: S310 - pinned https URL
            data = response.read(WHEEL_SIZE + 1)
    if len(data) != WHEEL_SIZE or _sha256(data) != WHEEL_SHA256:
        raise ExportError("the mediapipe wheel does not match its pinned size and hash")
    return data


def _canonical(model: Any) -> Any:
    """Name every initializer by first use so two conversions serialize identically."""
    order: list[str] = []
    for node in model.graph.node:
        for name in node.input:
            if name not in order:
                order.append(name)
    initializers = {item.name for item in model.graph.initializer}
    renamed = {
        old: f"weight_{index}" for index, old in enumerate(n for n in order if n in initializers)
    }
    for item in model.graph.initializer:
        item.name = renamed[item.name]
    for node in model.graph.node:
        for position, name in enumerate(node.input):
            if name in renamed:
                node.input[position] = renamed[name]
    ordered = sorted(model.graph.initializer, key=lambda item: int(item.name.split("_")[1]))
    del model.graph.initializer[:]
    model.graph.initializer.extend(ordered)
    return model


def _parity(tflite: Path, onnx_bytes: bytes) -> float:
    import numpy as np  # noqa: PLC0415 - pinned in the script environment only
    import onnxruntime  # noqa: PLC0415
    import tensorflow as tf  # type: ignore[import-untyped, import-not-found, unused-ignore]  # noqa: PLC0415

    interpreter = tf.lite.Interpreter(model_path=str(tflite))
    interpreter.allocate_tensors()
    session = onnxruntime.InferenceSession(onnx_bytes, providers=["CPUExecutionProvider"])
    rng = np.random.default_rng(20260928)
    frames = [
        rng.random((1, 192, 192, 3), dtype=np.float32),
        np.broadcast_to(
            np.linspace(0, 1, 192, dtype=np.float32)[None, :, None, None], (1, 192, 192, 3)
        ).copy(),
        np.zeros((1, 192, 192, 3), dtype=np.float32),
    ]
    worst = 0.0
    for frame in frames:
        interpreter.set_tensor(interpreter.get_input_details()[0]["index"], frame)
        interpreter.invoke()
        expected = sorted(
            (
                interpreter.get_tensor(detail["index"])
                for detail in interpreter.get_output_details()
            ),
            key=lambda tensor: tensor.shape[-1],
            reverse=True,
        )
        actual = session.run(None, {session.get_inputs()[0].name: frame})
        for reference, candidate in zip(expected, actual, strict=True):
            relative = np.abs(reference - candidate) / (1.0 + np.abs(reference))
            worst = max(worst, float(np.max(relative)))
    return worst


def export(output_dir: Path, wheel: Path | None) -> dict[str, object]:
    import onnx  # type: ignore[import-untyped, import-not-found, unused-ignore]  # noqa: PLC0415
    import tf2onnx  # type: ignore[import-untyped, import-not-found, unused-ignore]  # noqa: PLC0415

    if output_dir.exists() and any(output_dir.iterdir()):
        raise ExportError("output directory must be new or empty")
    output_dir.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(io.BytesIO(_wheel(wheel))) as archive:
        tflite_bytes = archive.read(TFLITE_MEMBER)
    if _sha256(tflite_bytes) != TFLITE_SHA256:
        raise ExportError("the palm detector inside the wheel does not match its pinned hash")
    with tempfile.TemporaryDirectory() as scratch:
        tflite = Path(scratch) / "palm_detection_full.tflite"
        tflite.write_bytes(tflite_bytes)
        converted, _ = tf2onnx.convert.from_tflite(str(tflite), opset=OPSET)
        model = _canonical(converted)
        onnx.checker.check_model(model)
        artifact = model.SerializeToString()
        worst = _parity(tflite, artifact)
    if worst > PARITY_MAX_RELATIVE:
        raise ExportError(f"ONNX outputs differ from TensorFlow Lite by {worst}")
    digest = _sha256(artifact)
    if digest != EXPECTED_ARTIFACT_SHA256:
        raise ExportError(f"conversion produced {digest}, not the committed artifact")
    (output_dir / f"{digest}.onnx").write_bytes(artifact)
    provenance: dict[str, object] = {
        "model": "MediaPipe palm detection, full range (BlazePalm)",
        "license": "Apache-2.0",
        "source_wheel": WHEEL_URL,
        "source_wheel_sha256": WHEEL_SHA256,
        "source_member": TFLITE_MEMBER,
        "source_sha256": TFLITE_SHA256,
        "converter": "tf2onnx 1.16.1, opset 17, initializers renamed by first use",
        "parity_max_relative": worst,
        "artifact_sha256": digest,
    }
    (output_dir / "provenance.json").write_text(json.dumps(provenance, indent=2) + "\n")
    return provenance


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--wheel", type=Path, help="a local copy of the pinned wheel")
    args = parser.parse_args()
    try:
        print(json.dumps(export(args.output_dir, args.wheel), indent=2))
    except ExportError as error:
        print(f"export refused: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

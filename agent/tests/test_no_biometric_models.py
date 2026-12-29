"""PM-396 guard: the Helper carries no face or biometric model.

The only person-related model is the bundled MediaPipe palm detector, which
gives transient reach geometry.
A second model file, a face library or a call into OpenCV's face APIs re-opens
PM-396 (audit section 5). It must be a deliberate decision, never a side effect
of a dependency, asset or trigger change.
"""

from __future__ import annotations

import hashlib
import re
from pathlib import Path
from types import ModuleType

import pytest
from packaging.requirements import Requirement
from packaging.utils import canonicalize_name

from procuremate_agent.inference import hands

# tomllib is Python 3.11+. On 3.10 use tomli when it is installed; otherwise only
# the two tests that read TOML skip, never the whole file.
toml: ModuleType | None
try:
    import tomllib as toml
except ModuleNotFoundError:
    try:
        import tomli as toml
    except ModuleNotFoundError:
        toml = None
needs_toml = pytest.mark.skipif(toml is None, reason="reading TOML needs Python 3.11+ or tomli")

_AGENT = Path(__file__).resolve().parents[1]
_PACKAGE = _AGENT / "procuremate_agent"
_GUARD = "PM-396: this re-opens the biometric audit (section 5); decide it, don't drift into it"

# Files that hold model weights or a detector definition. OpenCV's face
# cascades are XML, so XML counts too.
_MODEL_SUFFIXES = {
    ".onnx",
    ".tflite",
    ".task",
    ".pt",
    ".pth",
    ".pb",
    ".h5",
    ".keras",
    ".ckpt",
    ".safetensors",
    ".caffemodel",
    ".mlmodel",
    ".engine",
    ".dat",
    ".xml",
}

# A deny-list of known face libraries by canonical package name (lowercase, runs of
# -_. folded to -). It is not a complete guarantee: a library under a name not
# listed here would pass. opencv-contrib-python is on it because it ships cv2.face.
_FACE_PACKAGE = re.compile(
    r"face-?(?:api|detection|landmarks?|recognition|mesh|alignment|id)"
    r"|facemesh|blazeface|batch-face|insightface|deepface|facenet|arcface|retina-?face"
    r"|facexlib|mtcnn|mediapipe|dlib|opencv-contrib"
)

# OpenCV ships face cascades inside its wheel and has face detector and
# recognizer classes. The Helper must never load them.
_OPENCV_FACE_API = re.compile(
    r"CascadeClassifier|haarcascade|lbpcascade|FaceDetectorYN|FaceRecognizerSF"
    r"|cv2\.face\b|cv2\.data\b"
)


def _lock_package_names(text: str) -> set[str]:
    names = set()
    for line in text.splitlines():
        line = line.strip().removesuffix("\\").strip()
        if line and not line.startswith(("#", "--")):
            names.add(canonicalize_name(Requirement(line).name))
    return names


def _declared_package_names() -> set[str]:
    assert toml is not None
    project = toml.loads((_AGENT / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    declared = list(project.get("dependencies", []))
    for extra in project.get("optional-dependencies", {}).values():
        declared.extend(extra)
    return {canonicalize_name(Requirement(text).name) for text in declared}


def test_the_palm_detector_is_the_only_model_file() -> None:
    models = sorted(
        path.relative_to(_PACKAGE).as_posix()
        for path in _PACKAGE.rglob("*")
        if path.is_file() and path.suffix.lower() in _MODEL_SUFFIXES
    )
    assert models == ["inference/assets/palm_detection_full.onnx"], _GUARD
    assert hands.BUNDLED_HAND_MODEL.name == "palm_detection_full.onnx"


@pytest.mark.parametrize(
    "path",
    [_PACKAGE / "inference" / "assets" / "palm_detection_full.onnx", hands.BUNDLED_HAND_MODEL],
    ids=["source tree", "imported package"],
)
def test_the_bundled_model_is_the_audited_palm_detector(path: Path) -> None:
    assert hashlib.sha256(path.read_bytes()).hexdigest() == hands.HAND_MODEL_SHA256, _GUARD
    assert hands.HAND_MODEL_ID.startswith("mediapipe/palm-detection-full/")


@needs_toml
def test_no_face_library_is_declared() -> None:
    names = _declared_package_names()
    assert "onnxruntime" in names, "the parser read no dependencies"
    assert sorted(name for name in names if _FACE_PACKAGE.search(name)) == [], _GUARD


@pytest.mark.parametrize(
    "lock", sorted(path.name for path in _AGENT.glob("requirements*.lock")), ids=str
)
def test_no_face_library_is_locked(lock: str) -> None:
    names = _lock_package_names((_AGENT / lock).read_text(encoding="utf-8"))
    assert "onnxruntime" in names, f"the parser read no packages from {lock}"
    assert sorted(name for name in names if _FACE_PACKAGE.search(name)) == [], _GUARD


@needs_toml
def test_no_face_library_is_in_the_uv_lock() -> None:
    assert toml is not None
    lock = toml.loads((_AGENT / "uv.lock").read_text(encoding="utf-8"))
    names = {canonicalize_name(package["name"]) for package in lock["package"]}
    assert "onnxruntime" in names, "the parser read no packages from uv.lock"
    assert sorted(name for name in names if _FACE_PACKAGE.search(name)) == [], _GUARD


def test_the_helper_never_calls_an_opencv_face_api() -> None:
    callers = sorted(
        path.relative_to(_PACKAGE).as_posix()
        for path in _PACKAGE.rglob("*.py")
        if _OPENCV_FACE_API.search(path.read_text(encoding="utf-8"))
    )
    assert callers == [], _GUARD


def test_the_guards_recognize_what_they_forbid() -> None:
    for name in (
        "face_recognition",
        "dlib",
        "insightface",
        "deepface",
        "facenet-pytorch",
        "retina-face",
        "retinaface",
        "blazeface",
        "batch-face",
        "opencv-contrib-python",
        "opencv-contrib-python-headless",
    ):
        assert _FACE_PACKAGE.search(canonicalize_name(name)), name
    assert _FACE_PACKAGE.search(canonicalize_name("mediapipe"))
    for name in ("onnxruntime", "opencv-python-headless", "zope-interface", "typeface"):
        assert not _FACE_PACKAGE.search(canonicalize_name(name)), name
    assert _OPENCV_FACE_API.search("cv2.CascadeClassifier(cv2.data.haarcascades)")
    assert _OPENCV_FACE_API.search("cv2.FaceDetectorYN.create(model, '', size)")
    assert not _OPENCV_FACE_API.search("cv2.dnn.blobFromImage(frame)")
    assert _lock_package_names("Face_Recognition==1.3.0 \\\n    --hash=sha256:face\n") == {
        "face-recognition"
    }

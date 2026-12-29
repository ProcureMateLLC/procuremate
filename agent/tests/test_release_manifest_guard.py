"""Release-pointer migration and immutability checks."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
from types import ModuleType

import pytest


def _module() -> ModuleType:
    path = Path(__file__).parents[1] / "scripts" / "release_manifest_guard.py"
    spec = importlib.util.spec_from_file_location("release_manifest_guard", path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


guard = _module()


def _write(path: Path, value: object) -> Path:
    path.write_text(json.dumps(value), encoding="utf-8")
    return path


def _manifest(version: str = "0.1.12") -> dict[str, object]:
    return {
        "schema_version": 1,
        "version": version,
        "min_supported_version": "0.1.12",
        "files": {"windows": {"sha256": "abc"}},
    }


def test_newer_release_replaces_the_legacy_manifest(tmp_path: Path) -> None:
    candidate = _write(tmp_path / "candidate.json", _manifest())
    legacy = _write(tmp_path / "current.json", {"version": "0.1.10", "windows": "old.exe"})

    assert guard.decide_release(candidate, legacy) == "publish"


def test_newer_release_replaces_the_real_legacy_manifest_shape(tmp_path: Path) -> None:
    candidate = _write(tmp_path / "candidate.json", _manifest())
    legacy = tmp_path / "current.json"
    legacy.write_text(
        "\ufeff" + json.dumps({"version": "v0.1.10", "windows": "old.exe"}),
        encoding="utf-8",
    )

    assert guard.decide_release(candidate, legacy) == "publish"


def test_legacy_manifest_still_cannot_be_downgraded(tmp_path: Path) -> None:
    candidate = _write(tmp_path / "candidate.json", _manifest("0.1.9"))
    legacy = _write(tmp_path / "current.json", {"version": "0.1.10"})

    with pytest.raises(guard.ManifestGuardError, match="older release"):
        guard.decide_release(candidate, legacy)


def test_legacy_manifest_requires_a_new_version_for_migration(tmp_path: Path) -> None:
    candidate = _write(tmp_path / "candidate.json", _manifest("0.1.10"))
    legacy = _write(tmp_path / "current.json", {"version": "0.1.10"})

    with pytest.raises(guard.ManifestGuardError, match="publish a newer version"):
        guard.decide_release(candidate, legacy)


def test_identical_schema_v1_release_is_safe_to_retry(tmp_path: Path) -> None:
    manifest = _manifest()
    candidate = _write(tmp_path / "candidate.json", manifest)
    current = _write(tmp_path / "current.json", manifest)

    assert guard.decide_release(candidate, current) == "same"


def test_schema_v1_current_version_remains_strict(tmp_path: Path) -> None:
    candidate = _write(tmp_path / "candidate.json", _manifest("0.1.13"))
    current = _manifest("v0.1.12")
    current_path = _write(tmp_path / "current.json", current)

    with pytest.raises(guard.ManifestGuardError, match="numeric dotted version"):
        guard.decide_release(candidate, current_path)


def test_same_version_with_different_files_is_rejected(tmp_path: Path) -> None:
    candidate = _write(tmp_path / "candidate.json", _manifest())
    different = _manifest()
    different["files"] = {"windows": {"sha256": "different"}}
    current = _write(tmp_path / "current.json", different)

    with pytest.raises(guard.ManifestGuardError, match="remove or change"):
        guard.decide_release(candidate, current)


def test_same_version_can_add_a_new_platform_without_changing_published_files(
    tmp_path: Path,
) -> None:
    current_manifest = _manifest()
    current_files = {
        "macos_arm64": {"sha256": "arm"},
        "macos_x64": {"sha256": "x64"},
    }
    current_manifest["files"] = current_files
    candidate_manifest = _manifest()
    candidate_manifest["files"] = {
        **current_files,
        "windows": {"sha256": "win"},
    }
    candidate = _write(tmp_path / "candidate.json", candidate_manifest)
    current = _write(tmp_path / "current.json", current_manifest)

    assert guard.decide_release(candidate, current) == "publish"


def test_platform_retry_is_a_noop_when_current_manifest_is_already_a_superset(
    tmp_path: Path,
) -> None:
    current_manifest = _manifest()
    current_manifest["files"] = {
        "macos_arm64": {"sha256": "arm"},
        "macos_x64": {"sha256": "x64"},
        "windows": {"sha256": "win"},
    }
    candidate_manifest = _manifest()
    candidate_manifest["files"] = {
        "macos_arm64": {"sha256": "arm"},
        "macos_x64": {"sha256": "x64"},
    }
    candidate = _write(tmp_path / "candidate.json", candidate_manifest)
    current = _write(tmp_path / "current.json", current_manifest)

    assert guard.decide_release(candidate, current) == "same"


def test_same_version_cannot_change_an_already_published_platform(tmp_path: Path) -> None:
    current_manifest = _manifest()
    current_manifest["files"] = {"macos_arm64": {"sha256": "arm"}}
    candidate_manifest = _manifest()
    candidate_manifest["files"] = {"macos_arm64": {"sha256": "changed"}}
    candidate = _write(tmp_path / "candidate.json", candidate_manifest)
    current = _write(tmp_path / "current.json", current_manifest)

    with pytest.raises(guard.ManifestGuardError, match="remove or change"):
        guard.decide_release(candidate, current)


def test_malformed_current_pointer_is_not_silently_overwritten(tmp_path: Path) -> None:
    candidate = _write(tmp_path / "candidate.json", _manifest())
    current = tmp_path / "current.json"
    current.write_text("not json", encoding="utf-8")

    with pytest.raises(guard.ManifestGuardError, match="not valid readable JSON"):
        guard.decide_release(candidate, current)

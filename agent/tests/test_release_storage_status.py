from __future__ import annotations

import importlib.util
import json
from pathlib import Path
from types import ModuleType

import pytest


def _module() -> ModuleType:
    path = Path(__file__).parents[1] / "scripts" / "release_storage_status.py"
    spec = importlib.util.spec_from_file_location("release_storage_status", path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


storage_status = _module()


def _response(tmp_path: Path, payload: object) -> Path:
    path = tmp_path / "response.json"
    path.write_text(json.dumps(payload), encoding="utf-8")
    return path


def test_normalizes_supabase_missing_object_response(tmp_path: Path) -> None:
    response = _response(
        tmp_path,
        {"statusCode": "404", "error": "not_found", "message": "Object not found"},
    )

    assert storage_status.normalize_storage_status("400", response) == "404"


@pytest.mark.parametrize("status", ["200", "404", "500"])
def test_preserves_non_400_statuses(tmp_path: Path, status: str) -> None:
    response = _response(tmp_path, {"message": "ignored"})

    assert storage_status.normalize_storage_status(status, response) == status


@pytest.mark.parametrize(
    "payload",
    [
        {"statusCode": "400", "error": "bad_request", "message": "Bad request"},
        {"statusCode": "404", "error": "not_found", "message": "Bucket not found"},
        {"statusCode": "404", "error": "other", "message": "Object not found"},
    ],
)
def test_preserves_unrecognized_400_responses(tmp_path: Path, payload: object) -> None:
    response = _response(tmp_path, payload)

    assert storage_status.normalize_storage_status("400", response) == "400"


def test_preserves_400_when_response_is_not_json(tmp_path: Path) -> None:
    response = tmp_path / "response.json"
    response.write_text("upstream failure", encoding="utf-8")

    assert storage_status.normalize_storage_status("400", response) == "400"

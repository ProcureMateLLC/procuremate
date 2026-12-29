"""Decide whether a Camera Helper release may replace ``latest.json``.

The production bucket predates the strict schema-v1 release manifest.  The first
tagged release must be able to replace that legacy pointer without weakening the
normal downgrade and immutability checks used for every schema-v1 release after
it.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any, Literal

Decision = Literal["publish", "same"]
_VERSION = re.compile(r"^[0-9]+(?:\.[0-9]+)+$")


class ManifestGuardError(ValueError):
    """A release pointer is unsafe to replace or reuse."""


def _load(path: Path, *, label: str) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, UnicodeError, json.JSONDecodeError) as error:
        raise ManifestGuardError(f"{label} is not valid readable JSON") from error
    if not isinstance(value, dict):
        raise ManifestGuardError(f"{label} must be a JSON object")
    return value


def _version(value: object, *, label: str) -> tuple[int, ...]:
    if not isinstance(value, str) or not _VERSION.fullmatch(value):
        raise ManifestGuardError(f"{label} has no valid numeric dotted version")
    return tuple(int(part) for part in value.split("."))


def _compare(left: tuple[int, ...], right: tuple[int, ...]) -> int:
    width = max(len(left), len(right))
    padded_left = left + (0,) * (width - len(left))
    padded_right = right + (0,) * (width - len(right))
    return (padded_left > padded_right) - (padded_left < padded_right)


def decide_release(candidate_path: Path, current_path: Path) -> Decision:
    """Return ``publish`` or ``same``; raise when replacement would be unsafe."""
    candidate = _load(candidate_path, label="candidate manifest")
    current = _load(current_path, label="current latest.json")

    if candidate.get("schema_version") != 1:
        raise ManifestGuardError("candidate manifest must use schema_version 1")
    candidate_version = _version(candidate.get("version"), label="candidate manifest")

    current_version_value = current.get("version")
    if current.get("schema_version") != 1 and isinstance(current_version_value, str):
        current_version_value = current_version_value.removeprefix("v")
    current_version = _version(current_version_value, label="current latest.json")
    ordering = _compare(candidate_version, current_version)
    if ordering < 0:
        raise ManifestGuardError("refusing to move latest.json to an older release")

    if current.get("schema_version") != 1:
        if ordering == 0:
            raise ManifestGuardError(
                "legacy latest.json already uses this version; "
                "publish a newer version to migrate it"
            )
        print(
            "::warning::Replacing the legacy Camera Helper release manifest with schema version 1",
            file=sys.stderr,
        )
        return "publish"

    if ordering > 0:
        return "publish"

    if current.get("min_supported_version") != candidate.get("min_supported_version"):
        raise ManifestGuardError(
            "this release version is already published with different metadata"
        )

    current_files = current.get("files")
    candidate_files = candidate.get("files")
    if not isinstance(current_files, dict) or not isinstance(candidate_files, dict):
        raise ManifestGuardError("schema-v1 release files must be JSON objects")

    if candidate_files == current_files:
        return "same"
    if all(current_files.get(key) == value for key, value in candidate_files.items()):
        # A platform-specific publisher was retried after another publisher had
        # already expanded this version. The current pointer is a safe superset;
        # leave it untouched.
        return "same"
    if all(candidate_files.get(key) == value for key, value in current_files.items()):
        # A newly signed platform may extend a release at the same version, but
        # every previously published artifact remains byte-for-byte immutable.
        return "publish"
    raise ManifestGuardError("a same-version release cannot remove or change a published platform")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--candidate", type=Path, required=True)
    parser.add_argument("--current", type=Path, required=True)
    args = parser.parse_args()
    try:
        print(decide_release(args.candidate, args.current))
    except ManifestGuardError as error:
        print(f"::error::{error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

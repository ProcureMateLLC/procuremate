"""Validate this checkout's replies with the interpreter's installed Helper.

Run with ``python -I`` in a venv holding a non-editable published Helper package.
Only fixture JSON comes from ``--repo``; no package from that checkout is imported.
"""

from __future__ import annotations

import argparse
import json
from collections.abc import Sequence
from pathlib import Path

FIXTURES = (
    "apps/web/lib/vision/__fixtures__/clip-recognition-reply.json",
    "apps/web/lib/vision/__fixtures__/clip-recognition-reply-counted.json",
    "fixtures/contracts/agent-models-manifest.json",
)
REMEDY = (
    "Installed Helpers would refuse this reply. Keep the reply compatible, or ship the Helper "
    "change in a Desktop release first and wait for the fleet (Camera minimum-version preflight)."
)


def _reason(error: Exception) -> str:
    """Show the first validation issue without dumping the payload."""
    errors = getattr(error, "errors", None)
    if callable(errors) and (issues := errors()):
        first = issues[0]
        location = ".".join(str(part) for part in first.get("loc", ()))
        return f"{location}: {first['msg']} ({first['type']})"
    return str(error)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, required=True)
    args = parser.parse_args(argv)
    version = "unknown"
    try:
        from procuremate_agent.version import __version__

        version = __version__
        from procuremate_agent.inference.clip import (
            ClipMovement,
            ClipRecognition,
            read_movement_with_fault,
        )
        from procuremate_agent.models.sync import _parse_manifest
    except ImportError as error:
        print(
            f"PUBLISHED HELPER {version}: the published Helper's API moved; "
            f"update this compatibility script ({error})."
        )
        return 1

    rejected = False
    for name in FIXTURES:
        try:
            payload = json.loads((args.repo / name).read_text(encoding="utf-8"))
            if name == FIXTURES[-1]:
                _parse_manifest(payload["data"])
                continue
            reading = ClipRecognition.model_validate(payload)
            for index, raw in enumerate(reading.movements):
                _, movement, fault = read_movement_with_fault(raw)
                if movement is None:
                    try:
                        ClipMovement.model_validate(raw)
                    except Exception as error:
                        raise ValueError(f"movement {index}: {fault}; {_reason(error)}") from error
                    raise ValueError(f"movement {index}: {fault}")
            try:
                ClipRecognition.model_validate({**payload, "__compatibility_probe__": True})
            except Exception:
                pass
            else:
                raise ValueError("strictness sanity check accepted an unknown top-level key")
        except Exception as error:
            rejected = True
            print(f"PUBLISHED HELPER {version} REJECTS {name}: {_reason(error)}. {REMEDY}")
    if rejected:
        return 1
    print(f"PUBLISHED HELPER {version} ACCEPTS: {', '.join(FIXTURES)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

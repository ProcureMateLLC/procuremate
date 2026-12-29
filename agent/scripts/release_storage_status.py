"""Normalize the legacy missing-object response from Supabase Storage."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any


def _payload(path: Path) -> dict[str, Any] | None:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError):
        return None
    return value if isinstance(value, dict) else None


def normalize_storage_status(http_status: str, response_path: Path) -> str:
    """Map only Supabase's exact HTTP-400 object-missing response to 404."""
    if http_status != "400":
        return http_status

    response = _payload(response_path)
    if response is None:
        return http_status
    if (
        str(response.get("statusCode")) == "404"
        and response.get("error") == "not_found"
        and response.get("message") == "Object not found"
    ):
        return "404"
    return http_status


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--http-status", required=True)
    parser.add_argument("--response", type=Path, required=True)
    args = parser.parse_args()
    print(normalize_storage_status(args.http_status, args.response))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""Put possible-concealment readers side by side (PM-620).

Each evaluator writes a summary JSON with ``--summary-json``: Gemini through
``evaluate_concealment.py`` and V-JEPA through ``evaluate_vjepa_concealment.py``.
This prints one table per mode, a column per reader, and refuses a mode whose
summaries scored different recordings (``population_sha256``). It reads
aggregates only, so it names no recording.

    python -B -m scripts.compare_concealment gemini.json vjepa.json
"""

from __future__ import annotations

import argparse
import json
import re
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

from scripts.concealment import SUMMARY_FORMAT

_COUNTS = (
    "positives",
    "detected",
    "destination_right",
    "negatives",
    "false_alerts",
    "abstained",
    "read_failed",
    "no_read",
    "stray_alerts",
    "reads",
)
_SHA256 = re.compile(r"[0-9a-f]{64}")


def load_summary(path: Path) -> dict[str, Any]:
    """One reader's summary, or ``ValueError`` naming what is wrong with it."""
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict) or raw.get("format") != SUMMARY_FORMAT:
        raise ValueError(f"{path.name} is not a concealment summary ({SUMMARY_FORMAT})")
    if not isinstance(raw.get("reader"), str) or raw.get("mode") not in ("reader", "system"):
        raise ValueError(f"{path.name}: the reader or mode is missing")
    for key in _COUNTS:
        value = raw.get(key)
        if isinstance(value, bool) or not isinstance(value, int) or value < 0:
            raise ValueError(f"{path.name}: {key} must be a count")
    latency = raw.get("median_latency_s")
    if latency is not None and (isinstance(latency, bool) or not isinstance(latency, (int, float))):
        raise ValueError(f"{path.name}: median_latency_s must be a number or null")
    cost = raw.get("cost_per_read_usd")
    if cost is not None and not isinstance(cost, str):
        raise ValueError(f"{path.name}: cost_per_read_usd must be a string or null")
    population = raw.get("population_sha256")
    if not isinstance(population, str) or not _SHA256.fullmatch(population):
        raise ValueError(
            f"{path.name}: population_sha256 must be 64 lowercase hex, the recordings it scored"
        )
    inputs = raw.get("input_sha256")
    if not isinstance(inputs, str) or not _SHA256.fullmatch(inputs):
        raise ValueError(
            f"{path.name}: input_sha256 must be 64 lowercase hex, the windows and frames read"
        )
    return raw


def _of(count: int, total: int) -> str:
    return f"{count}/{total}" + ("" if total == 0 else f" ({round(100 * count / total)}%)")


def _latency(summary: dict[str, Any]) -> str:
    value = summary["median_latency_s"]
    return "n/a" if value is None else f"{value:.1f} s"


def _cost(summary: dict[str, Any]) -> str:
    value = summary["cost_per_read_usd"]
    return "n/a" if value is None else f"${value}"


_ROWS: tuple[tuple[str, Callable[[dict[str, Any]], str]], ...] = (
    ("Concealment detected", lambda s: _of(s["detected"], s["positives"])),
    ("Destination right", lambda s: _of(s["destination_right"], s["detected"])),
    ("False alerts", lambda s: _of(s["false_alerts"], s["negatives"])),
    ("Abstained", lambda s: str(s["abstained"])),
    ("Read failed", lambda s: str(s["read_failed"])),
    ("Not read", lambda s: str(s["no_read"])),
    ("Stray flags", lambda s: str(s["stray_alerts"])),
    ("Reads", lambda s: str(s["reads"])),
    ("Median latency", _latency),
    ("Cost per read", _cost),
)


def tables(summaries: Sequence[dict[str, Any]]) -> list[str]:
    """One aligned table per mode (system first), a column per reader."""
    seen: set[tuple[str, str]] = set()
    for summary in summaries:
        key = (str(summary["reader"]), str(summary["mode"]))
        if key in seen:
            raise ValueError(f"two summaries for {key[0]} in mode {key[1]}")
        seen.add(key)
    lines: list[str] = []
    for mode in ("system", "reader"):
        columns = [summary for summary in summaries if summary["mode"] == mode]
        if not columns:
            continue
        for other in columns[1:]:
            if other["population_sha256"] != columns[0]["population_sha256"]:
                raise ValueError(
                    f"{mode} summaries scored different recordings (population_sha256 "
                    f"differs): {columns[0]['reader']}, {other['reader']}"
                )
        if any(other["input_sha256"] != columns[0]["input_sha256"] for other in columns[1:]):
            raise ValueError(
                f"{mode} summaries read different windows or frames (input_sha256 differs)"
            )
        rows = [
            ["", *(str(summary["reader"]) for summary in columns)],
            *([label, *(cell(summary) for summary in columns)] for label, cell in _ROWS),
        ]
        widths = [max(len(row[index]) for row in rows) for index in range(len(rows[0]))]
        if lines:
            lines.append("")
        lines.append(f"Mode {mode}:")
        lines.extend(
            "  ".join(text.ljust(width) for text, width in zip(row, widths, strict=True)).rstrip()
            for row in rows
        )
    return lines


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Compare possible-concealment readers (PM-620).")
    parser.add_argument("summaries", nargs="+", type=Path, help="summary JSONs (--summary-json)")
    args = parser.parse_args(argv)
    try:
        lines = tables([load_summary(path) for path in args.summaries])
    except (OSError, ValueError) as error:
        parser.error(str(error))
    print("\n".join(lines))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

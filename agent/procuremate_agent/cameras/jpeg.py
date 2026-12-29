"""The one JPEG encoder. Frames leave this process only through here.

There used to be two implementations of the same degradation ladder — one in
`main.py` for the preview/legacy-capture path, one in the old crop-evidence
pipeline (deleted 2026-08-31) — which also forced awkward imports
and a deferred-import cycle. Both are gone: this module has no dependencies
inside the package, so everyone can import it directly.

Two entry points, because the two callers genuinely want different failure
behaviour, not because the encoding differs:

* :func:`encode_jpeg` raises. Evidence that cannot be encoded must not be
  silently skipped — the caller has to decide whether to drop the window.
* :func:`encode_preview_jpeg` returns ``None``. A dropped preview frame is a
  momentarily frozen image in a setup wizard, and the next frame is 200 ms away.
"""

from __future__ import annotations

from typing import Any

# Preview frames stay on the loopback bridge (the setup wizard is their only
# consumer), so this is purely a rendering budget: a setup wizard that receives
# a frame this large has nothing to gain from a bigger one.
PREVIEW_MAX_BYTES = 4_000_000

# Tried in order once the first attempt overshoots its budget: shrink the longest
# edge, and at each size step the quality down. Ordered widest-and-best first so a
# frame that already fits is encoded once and returned.
_MAX_EDGE_LADDER = (1280, 1024, 800, 640, 480, 320, 240)
_QUALITY_LADDER = (75, 65, 55, 45, 35)


def encode_jpeg(
    frame: Any,
    *,
    quality: int = 84,
    max_width: int | None = None,
    max_bytes: int | None = None,
) -> bytes:
    """Encode ``frame`` to JPEG, degrading until it fits ``max_bytes``.

    Returns the smallest attempt made if nothing clears the budget outright, so a
    crop is never silently persisted oversized while still producing *something*
    a caller can inspect. Raises ``RuntimeError`` only when the very first encode
    fails, which means the frame itself is unusable.
    """
    import cv2

    image = frame
    if max_width is not None and int(frame.shape[1]) > max_width:
        scale = max_width / float(frame.shape[1])
        image = cv2.resize(
            frame,
            (max_width, max(1, int(frame.shape[0] * scale))),
            interpolation=cv2.INTER_AREA,
        )
    ok, buffer = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, quality])
    if not ok:
        raise RuntimeError("could not encode frame as JPEG")
    encoded = bytes(buffer)
    if max_bytes is None or len(encoded) <= max_bytes:
        return encoded

    original_height, original_width = frame.shape[:2]
    longest = max(original_height, original_width)
    best = encoded
    for max_edge in _MAX_EDGE_LADDER:
        if longest > max_edge:
            scale = max_edge / float(longest)
            candidate = cv2.resize(
                frame,
                (max(1, int(original_width * scale)), max(1, int(original_height * scale))),
                interpolation=cv2.INTER_AREA,
            )
        else:
            candidate = frame
        for step_quality in _QUALITY_LADDER:
            ok, buffer = cv2.imencode(".jpg", candidate, [cv2.IMWRITE_JPEG_QUALITY, step_quality])
            if not ok:
                continue
            stepped = bytes(buffer)
            if len(stepped) < len(best):
                best = stepped
            if len(stepped) <= max_bytes:
                return stepped
    return best


def encode_preview_jpeg(frame: Any) -> bytes | None:
    """Best-effort encode for the setup wizard's live preview.

    Never raises: an invalid frame from a flaky stream is isolated to the frame,
    and the grabber simply keeps the previous image on screen until the next one
    arrives.
    """
    try:
        return encode_jpeg(frame, max_bytes=PREVIEW_MAX_BYTES)
    except Exception:  # noqa: BLE001 — a preview frame is never worth crashing for
        return None

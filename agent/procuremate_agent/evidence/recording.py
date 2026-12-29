"""Save the selected clip views locally without exposing pixels to transport."""

import cv2
import numpy as np

from procuremate_agent.evidence.store import EVIDENCE_MAX_PAIRS_PER_EVENT, EvidenceStore
from procuremate_agent.util.logging import get_logger

logger = get_logger("agent.evidence.recording")


class LocalEvidenceRecorder:
    def __init__(self, store: EvidenceStore) -> None:
        self._store = store

    def __call__(self, request_id: str, pairs: list[tuple[np.ndarray, np.ndarray]]) -> int:
        """A failed local write must not prevent delivery of the text result."""
        if not 1 <= len(pairs) <= EVIDENCE_MAX_PAIRS_PER_EVENT:
            return 0
        try:
            encoded_pairs: list[tuple[bytes, bytes]] = []
            for pair in pairs:
                encoded: list[bytes] = []
                for crop in pair:
                    ok, jpeg = cv2.imencode(".jpg", crop, [cv2.IMWRITE_JPEG_QUALITY, 90])
                    if not ok or jpeg is None:
                        return 0
                    encoded.append(jpeg.tobytes())
                encoded_pairs.append((encoded[0], encoded[1]))
            return self._store.record(request_id, encoded_pairs)
        except (OSError, cv2.error):
            logger.warning("local camera evidence could not be saved; retaining text result")
            return 0

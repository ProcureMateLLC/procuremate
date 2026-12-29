"""Logging that redacts credentials, tokens, and full stream URLs (spec §6.6).

Every record goes through ``_RedactingFilter`` on both the logger and each handler.

**It is a backstop, not a guarantee.** The filter matches `key: value` / `key=value`
secret shapes, `Authorization` headers, and RTSP userinfo. A secret sitting in prose
is NOT matched, and a keyring backend will happily put one there::

    _redact('password=hunter2')                    -> 'password=[redacted]'
    _redact('failed for user admin password hunter2')  -> unchanged

So never hand this module a value you have not already decided is safe to write. When
logging a third-party exception, log its TYPE rather than its text — see
``Agent._camera_credentials``, where the message could contain the camera password.
"""

from __future__ import annotations

import logging
import logging.handlers
import os
import re
import threading
import traceback
from pathlib import Path

# Any rtsp URL (with or without credentials) -> fully redacted to a stable marker.
_RTSP_RE = re.compile(r"rtsp://\S+", re.IGNORECASE)
# Any OTHER scheme carrying userinfo, e.g. http://admin:pass@host/... (ONVIF xaddrs are
# http(s), and a 401 from `requests` echoes the full credentialed URL). The scheme is
# bounded to 1-20 chars (real schemes are <=10) so a long contiguous alpha blob with no
# "://" can't trigger O(n^2) backtracking (ReDoS) inside the logging filter.
_CRED_URL_RE = re.compile(r"\b[a-zA-Z][a-zA-Z0-9+.\-]{0,20}://[^/\s@]+@\S+", re.IGNORECASE)
# HTTP Authorization headers (e.g. "Authorization: Basic <b64>").
_AUTH_HEADER_RE = re.compile(r"(?i)\bauthorization\b\s*[:=]\s*\S+(?:\s+\S+)?")
# key=value / "key": "value" secrets (incl. JSON colon form and quoted values).
_SECRET_RE = re.compile(
    r"(?i)\b(password|passwd|pwd|pass|secret|token|credentials)\b[\"']?\s*[:=]\s*[\"']?[^\"'\s,}]+"
)


def _redact(text: str) -> str:
    text = _RTSP_RE.sub("[redacted-stream]", text)
    text = _CRED_URL_RE.sub("[redacted-url]", text)
    text = _AUTH_HEADER_RE.sub("Authorization=[redacted]", text)
    text = _SECRET_RE.sub(lambda mo: f"{mo.group(1)}=[redacted]", text)
    return text


def mask_stream_location(url: str) -> str:
    """Return a host-only representation of an RTSP URL — no creds, no path.

    Splits on the LAST '@' so passwords containing a literal '@' cannot leak a
    fragment into the host portion. Preserves IPv6 bracketed hosts intact.
    """
    if not url.lower().startswith("rtsp://"):
        return "[redacted-stream]"
    without_scheme = url[len("rtsp://") :]
    at_idx = without_scheme.rfind("@")
    host_part = without_scheme[at_idx + 1 :] if at_idx != -1 else without_scheme
    if host_part.startswith("["):  # IPv6 literal, e.g. [::1]:554/path
        end = host_part.find("]")
        host = host_part[: end + 1] if end != -1 else host_part
    else:
        host = re.split(r"[:/\s]", host_part, maxsplit=1)[0]
    return f"{host} [redacted-stream]" if host else "[redacted-stream]"


class _RedactingFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        record.msg = _redact(record.getMessage())
        record.args = ()
        # Tracebacks are rendered separately by the handler's formatter, so they
        # bypass the message scrub above. Pre-render + redact them here and drop
        # exc_info so the formatter cannot re-expose the raw traceback.
        if record.exc_info and record.exc_info[0] is not None:
            etype, evalue, tb = record.exc_info
            rendered = "".join(traceback.format_exception(etype, evalue, tb))
            record.exc_text = _redact(rendered)
            record.exc_info = None
        elif record.exc_text:
            record.exc_text = _redact(record.exc_text)
        return True


_FORMAT = "%(asctime)s %(levelname)s %(name)s %(message)s"

#: Total on-disk budget: one live file plus two rotations. Small on purpose —
#: this exists so a user can send us (or read) the last few hours, not so the
#: helper keeps an archive.
_LOG_MAX_BYTES = 512_000
_LOG_BACKUPS = 2

_file_handler_lock = threading.Lock()
_file_handler: logging.Handler | None = None


def log_dir() -> Path:
    """Directory holding the helper's log file.

    Mirrors ``AgentConfig.state_dir`` (see ``config.py``) deliberately by reading
    the env var directly: ``get_logger`` runs at import time in nearly every
    module, and importing/validating the whole config there would make logging
    depend on a parseable environment.
    """
    base = os.environ.get("PROCUREMATE_AGENT_STATE_DIR") or str(Path.home() / ".procuremate-agent")
    return Path(base) / "logs"


def log_file_path() -> Path:
    """The file the status window's "View logs" action reveals."""
    return log_dir() / "camera-helper.log"


def enable_file_logging() -> Path | None:
    """Start writing the helper's log to ``log_file_path()``; return that path.

    The standalone helper ships without a console, while the Desktop-owned
    payload keeps only a hidden parent pipe for its private readiness proof.
    Neither gives an operator a diagnostic console, so without this there is no
    durable record of what the helper did and "View logs" has nothing to reveal.

    The handler is attached to the ROOT logger: every ``agent.*`` logger
    propagates there, so one handler captures the whole process and the
    per-logger setup in ``get_logger`` stays untouched. Idempotent, and
    deliberately opt-in (called from ``main``) so importing the package — in
    tests, or in the ``--self-test`` path — never creates files in the user's
    home directory.

    Best-effort: a read-only or unwritable home must still leave the helper
    running, so a failure returns None instead of raising.
    """
    global _file_handler
    with _file_handler_lock:
        if _file_handler is not None:
            return log_file_path()
        try:
            log_dir().mkdir(parents=True, exist_ok=True)
            handler: logging.Handler = logging.handlers.RotatingFileHandler(
                log_file_path(),
                maxBytes=_LOG_MAX_BYTES,
                backupCount=_LOG_BACKUPS,
                encoding="utf-8",
                delay=True,
            )
            handler.setLevel(logging.INFO)
            handler.setFormatter(logging.Formatter(_FORMAT))
            handler.addFilter(_RedactingFilter())
            logging.getLogger().addHandler(handler)
            _file_handler = handler
        except Exception:  # noqa: BLE001 — logging must never break the helper
            return None
        return log_file_path()


def get_logger(name: str) -> logging.Logger:
    """A logger with the redacting filter attached (idempotent)."""
    logger = logging.getLogger(name)
    if not any(isinstance(f, _RedactingFilter) for f in logger.filters):
        logger.addFilter(_RedactingFilter())
    if not logger.handlers:
        handler = logging.StreamHandler()
        handler.setFormatter(logging.Formatter(_FORMAT))
        handler.addFilter(_RedactingFilter())
        logger.addHandler(handler)
        logger.setLevel(logging.INFO)
    return logger

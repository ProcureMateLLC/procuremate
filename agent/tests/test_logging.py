import io
import logging

import procuremate_agent.util.logging as agent_logging
from procuremate_agent.util.logging import (
    enable_file_logging,
    get_logger,
    log_file_path,
    mask_stream_location,
)


def test_mask_stream_location_hides_credentials_and_path():
    url = "rtsp://admin:s3cret@192.168.1.42:554/Streaming/Channels/102"
    masked = mask_stream_location(url)
    assert "s3cret" not in masked
    assert "admin" not in masked
    assert "Streaming/Channels/102" not in masked
    assert "192.168.1.42" in masked  # host is allowed; creds + path are not


def test_logger_redacts_rtsp_url_in_message(caplog):
    logger = get_logger("test.redact")
    with caplog.at_level(logging.INFO):
        logger.info("connecting to rtsp://admin:s3cret@192.168.1.42:554/live")
    text = caplog.text
    assert "s3cret" not in text
    assert "rtsp://admin:s3cret" not in text
    assert "[redacted-stream]" in text


def test_logger_redacts_password_kwarg_lookalikes(caplog):
    logger = get_logger("test.redact2")
    with caplog.at_level(logging.INFO):
        logger.info("auth password=hunter2 token=abc.def.ghi")
    text = caplog.text
    assert "hunter2" not in text
    assert "abc.def.ghi" not in text


def test_mask_stream_location_handles_at_in_password():
    url = "rtsp://user:p@ssword@192.168.1.1:554/stream"
    masked = mask_stream_location(url)
    assert "ssword" not in masked
    assert "192.168.1.1" in masked


def test_mask_stream_location_non_rtsp_input_is_fully_redacted():
    assert mask_stream_location("not-a-url") == "[redacted-stream]"


def _capture_emitted(logger_name: str):
    """Attach a fresh StreamHandler writing to a StringIO; return (logger, buffer)."""
    from procuremate_agent.util.logging import _RedactingFilter

    buf = io.StringIO()
    handler = logging.StreamHandler(buf)
    handler.setFormatter(logging.Formatter("%(message)s"))
    handler.addFilter(_RedactingFilter())  # mirror the real logger's filter on the handler path
    logger = logging.getLogger(logger_name)
    logger.handlers.clear()
    logger.addFilter(_RedactingFilter())
    logger.addHandler(handler)
    logger.setLevel(logging.INFO)
    logger.propagate = False
    return logger, buf


def test_exc_info_traceback_is_redacted():
    logger, buf = _capture_emitted("test.excinfo")
    try:
        raise ValueError("Connection refused to rtsp://admin:SuperSecret99@192.168.1.100:554/cam")
    except ValueError:
        logger.error("connect blew up", exc_info=True)
    out = buf.getvalue()
    assert "SuperSecret99" not in out
    assert "rtsp://admin:SuperSecret99" not in out


def test_logger_exception_is_redacted():
    logger, buf = _capture_emitted("test.exception")
    try:
        raise ValueError("boom rtsp://admin:hunter2@10.0.0.5:554/s")
    except ValueError:
        logger.exception("failed")
    out = buf.getvalue()
    assert "hunter2" not in out


def test_http_xaddr_credentials_redacted_in_message():
    logger, buf = _capture_emitted("test.httpcred")
    err = "401 Client Error: Unauthorized for url: http://admin:SuperSecret99@192.168.1.42:80/onvif/device_service"
    logger.error("connect failed: %s", err)
    out = buf.getvalue()
    assert "SuperSecret99" not in out
    assert "admin:SuperSecret99" not in out


def test_secret_re_covers_auth_header_and_json():
    logger, buf = _capture_emitted("test.secretshapes")
    logger.info("hdr Authorization: Basic YWRtaW46U3VwZXJTZWNyZXQ5OQ==")
    logger.info('body {"password": "hunter2"}')
    logger.info("legacy passwd=mypass123")
    out = buf.getvalue()
    assert "YWRtaW46U3VwZXJTZWNyZXQ5OQ==" not in out
    assert "hunter2" not in out
    assert "mypass123" not in out


def test_mask_stream_location_handles_ipv6():
    masked = mask_stream_location("rtsp://user:pw@[::1]:554/path")
    assert "pw" not in masked
    assert "::1" in masked  # the bracketed host is preserved, not garbled to "["


def test_redact_long_alpha_blob_is_fast_and_unchanged():
    # A long contiguous alpha string with no "://" must not trigger ReDoS in the
    # credentialed-URL regex, and must pass through unredacted (it is not a secret).
    import time

    from procuremate_agent.util.logging import _redact

    blob = "a" * 200_000
    start = time.perf_counter()
    out = _redact(blob)
    elapsed = time.perf_counter() - start
    assert out == blob  # nothing to redact
    assert elapsed < 1.0  # bounded scheme prevents O(n^2) backtracking


def test_redact_still_catches_credentialed_url_after_long_prefix():
    from procuremate_agent.util.logging import _redact

    msg = "x" * 5000 + " http://admin:s3cret@10.0.0.9:80/onvif/device_service"
    out = _redact(msg)
    assert "s3cret" not in out
    assert "admin:s3cret" not in out


# ----- rotating log file (what the status window's "View logs" reveals) -----


def _reset_file_logging():
    """Detach any handler a previous test attached to the root logger."""
    handler = agent_logging._file_handler
    if handler is not None:
        logging.getLogger().removeHandler(handler)
        handler.close()
    agent_logging._file_handler = None


def test_log_file_lives_under_the_agent_state_dir(monkeypatch, tmp_path):
    monkeypatch.setenv("PROCUREMATE_AGENT_STATE_DIR", str(tmp_path / "state"))
    assert log_file_path() == tmp_path / "state" / "logs" / "camera-helper.log"


def test_enable_file_logging_writes_records_and_is_idempotent(monkeypatch, tmp_path):
    monkeypatch.setenv("PROCUREMATE_AGENT_STATE_DIR", str(tmp_path / "state"))
    _reset_file_logging()
    try:
        path = enable_file_logging()
        assert path == log_file_path()
        # Called twice (a re-entrant main) must not attach a second handler.
        assert enable_file_logging() == path
        attached = [h for h in logging.getLogger().handlers if h is agent_logging._file_handler]
        assert len(attached) == 1

        get_logger("agent.test.filelog").warning("helper started")
        agent_logging._file_handler.flush()
        assert "helper started" in path.read_text(encoding="utf-8")
    finally:
        _reset_file_logging()


def test_log_file_never_records_camera_passwords_or_tokens(monkeypatch, tmp_path):
    monkeypatch.setenv("PROCUREMATE_AGENT_STATE_DIR", str(tmp_path / "state"))
    _reset_file_logging()
    try:
        path = enable_file_logging()
        logger = get_logger("agent.test.filelog.secrets")
        logger.warning("connect rtsp://admin:s3cret@192.168.1.42:554/live")
        logger.warning("auth token=eyJhbGciOi.PAYLOAD.SIG password=hunter2")
        agent_logging._file_handler.flush()

        written = path.read_text(encoding="utf-8")
        assert "s3cret" not in written
        assert "hunter2" not in written
        assert "eyJhbGciOi.PAYLOAD.SIG" not in written
        assert "[redacted-stream]" in written
    finally:
        _reset_file_logging()


def test_file_logging_is_bounded(monkeypatch, tmp_path):
    """One live file plus two rotations — the helper keeps a tail, not an archive."""
    monkeypatch.setenv("PROCUREMATE_AGENT_STATE_DIR", str(tmp_path / "state"))
    _reset_file_logging()
    try:
        enable_file_logging()
        handler = agent_logging._file_handler
        assert handler.maxBytes == 512_000
        assert handler.backupCount == 2
    finally:
        _reset_file_logging()


def test_unwritable_state_dir_does_not_break_the_helper(monkeypatch, tmp_path):
    monkeypatch.setenv("PROCUREMATE_AGENT_STATE_DIR", str(tmp_path / "state"))
    _reset_file_logging()

    def boom(*_args, **_kwargs):
        raise OSError("read-only file system")

    monkeypatch.setattr(agent_logging.Path, "mkdir", boom)
    try:
        assert enable_file_logging() is None
        assert agent_logging._file_handler is None
        # Logging still works; it just isn't persisted.
        get_logger("agent.test.filelog.readonly").warning("still alive")
    finally:
        _reset_file_logging()

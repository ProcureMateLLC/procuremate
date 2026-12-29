"""A keychain that cannot be read must not look like a wrong password.

Both cases used to return ``("", "")``, so a locked or unavailable OS keychain
produced an auth failure against the camera. The helper blamed the camera, the user
re-typed a password that was already correct, and nothing said otherwise.
"""

from __future__ import annotations

import logging

from procuremate_agent.cloud.state import ConnectedCamera
from tests.test_main import FakeStore, make_agent


class _Transport:
    """The credential path never touches the cloud."""


CAM = ConnectedCamera(camera_id="cam-1", mac="aa:bb:cc:dd:ee:ff", identity_key="mac:aabbccddeeff")


def agent_with(store) -> object:
    agent = make_agent(store=FakeStore(), transport=_Transport())
    agent._store = store
    return agent


class ExplodingStore:
    """Stands in for the keyring backend when the OS refuses to hand it over."""

    def get_camera_credentials_for(self, *_args, **_kwargs):
        raise OSError("keychain is locked")


class EmptyStore:
    def get_camera_credentials_for(self, *_args, **_kwargs):
        return None


class LeakyStore:
    def get_camera_credentials_for(self, *_args, **_kwargs):
        raise RuntimeError("failed for user admin password hunter2")


def test_unreadable_keychain_reads_as_unknown_not_blank(caplog):
    agent = agent_with(ExplodingStore())
    with caplog.at_level(logging.ERROR):
        result = agent._camera_credentials(CAM)

    # None means "could not read" — the caller must treat that differently from blank.
    assert result is None
    assert any("keychain" in r.getMessage().lower() for r in caplog.records)


def test_a_camera_with_nothing_stored_still_reads_as_blank():
    # An open camera legitimately has no login; that must stay quiet and keep working.
    assert agent_with(EmptyStore())._camera_credentials(CAM) == ("", "")


def test_the_camera_is_skipped_rather_than_dialled_with_blank_credentials(caplog):
    # Dialling with "" would fail authentication and blame the camera for a fault
    # that is entirely on this PC.
    agent = agent_with(ExplodingStore())
    with caplog.at_level(logging.WARNING):
        assert agent._resolve_connected_stream(CAM) is None
    assert any("could not be read" in r.getMessage() for r in caplog.records)


def test_the_secret_never_reaches_the_log(caplog):
    """Assert on everything that reaches the file, not just the format string.

    The first version of this test only inspected `record.getMessage()` — the static
    format string — so it could never fail. Meanwhile `logger.exception` was putting
    the raw exception into `record.exc_text`, and the redacting filter only rewrites
    `key=value` shapes, so a message like "... password hunter2" was written verbatim.
    """
    agent = agent_with(LeakyStore())
    with caplog.at_level(logging.ERROR):
        agent._camera_credentials(CAM)

    ours = [r for r in caplog.records if "could not read saved login" in r.getMessage()]
    assert ours, "expected our own error line"
    for record in ours:
        rendered = " ".join(
            part
            for part in (record.getMessage(), record.exc_text, str(record.exc_info or ""))
            if part
        )
        assert "hunter2" not in rendered
        assert "admin" not in rendered
    # The failure is still diagnosable: the exception TYPE survives.
    assert any("RuntimeError" in r.getMessage() for r in ours)

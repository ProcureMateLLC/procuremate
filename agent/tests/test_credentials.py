"""Tests for procuremate_agent.cameras.credentials — OS secure-store wrapper (spec §3.4).

All tests use an in-memory fake keyring backend (never touches the real OS keychain).
"""

from __future__ import annotations

import json
import logging
from concurrent.futures import ThreadPoolExecutor

import pytest

import procuremate_agent.cameras.credentials as credentials_module
from procuremate_agent.cameras.credentials import (
    SERVICE_NAME,
    CredentialDeletionError,
    CredentialStore,
)

# ---------------------------------------------------------------------------
# In-memory fake keyring backend
# ---------------------------------------------------------------------------


class FakeKeyring:
    """Minimal in-memory keyring that mirrors the real keyring API.

    ``delete_password`` raises ``KeyError`` for a missing entry, exactly like
    the real keyring on some backends — this exercises the store's try/except.
    """

    def __init__(self) -> None:
        self._store: dict[tuple[str, str], str] = {}
        self.operations: list[tuple[str, str]] = []

    def get_password(self, service: str, name: str) -> str | None:
        self.operations.append(("get", name))
        return self._store.get((service, name))

    def set_password(self, service: str, name: str, value: str) -> None:
        self.operations.append(("set", name))
        self._store[(service, name)] = value

    def delete_password(self, service: str, name: str) -> None:
        self.operations.append(("delete", name))
        if (service, name) not in self._store:
            raise KeyError(f"no entry for {service!r}/{name!r}")
        del self._store[(service, name)]

    # Convenience helpers for assertions
    def raw(self, service: str, name: str) -> str | None:
        return self._store.get((service, name))

    def all_keys(self) -> list[tuple[str, str]]:
        return list(self._store.keys())


class FailingCanonicalWriteKeyring(FakeKeyring):
    def set_password(self, service: str, name: str, value: str) -> None:
        if name.startswith("cam:mac:"):
            raise RuntimeError("keychain unavailable")
        super().set_password(service, name, value)


class MismatchingCanonicalReadKeyring(FakeKeyring):
    """Stores canonical writes but corrupts their value when reread."""

    def get_password(self, service: str, name: str) -> str | None:
        raw = super().get_password(service, name)
        if name.startswith("cam:mac:") and raw is not None:
            return raw.replace("pass123", "corrupt")
        return raw


class UndeletableMismatchingCanonicalKeyring(MismatchingCanonicalReadKeyring):
    def delete_password(self, service: str, name: str) -> None:
        if name.startswith("cam:mac:"):
            raise RuntimeError("keychain delete unavailable")
        super().delete_password(service, name)


class MarkerWriteFailingKeyring(MismatchingCanonicalReadKeyring):
    def set_password(self, service: str, name: str, value: str) -> None:
        if name.startswith("cam-quarantine:"):
            raise RuntimeError("keychain marker write unavailable")
        super().set_password(service, name, value)


class ThrowingDeleteKeyring(FakeKeyring):
    def delete_password(self, service: str, name: str) -> None:
        self.operations.append(("delete", name))
        raise OSError("secure store unavailable")


class SilentDeleteKeyring(FakeKeyring):
    def delete_password(self, service: str, name: str) -> None:
        self.operations.append(("delete", name))


def make_store(fake: FakeKeyring | None = None) -> tuple[CredentialStore, FakeKeyring]:
    if fake is None:
        fake = FakeKeyring()
    store = CredentialStore(backend=fake)
    return store, fake


def seed_legacy(fake: FakeKeyring, mac_or_ip: str, username: str, password: str) -> None:
    """Write a legacy ``cam:{mac-or-ip}`` entry the way an older helper did.

    The current store no longer has a legacy writer; migration tests seed the
    backend directly so they exercise the real upgrade path.
    """
    fake.set_password(
        SERVICE_NAME,
        f"cam:{mac_or_ip}",
        json.dumps({"username": username, "password": password}),
    )


# ---------------------------------------------------------------------------
# Generic secret: set / get / delete
# ---------------------------------------------------------------------------


class TestGenericSecret:
    def test_successful_reads_reuse_memory_until_restart(self) -> None:
        store, fake = make_store()
        fake.set_password(SERVICE_NAME, "agent-token", "tok-xyz")
        fake.operations.clear()

        for _ in range(10):
            assert store.get_secret("agent-token") == "tok-xyz"
        assert fake.operations == [("get", "agent-token")]

        restarted = CredentialStore(backend=fake)
        assert restarted.get_secret("agent-token") == "tok-xyz"
        assert fake.operations == [("get", "agent-token"), ("get", "agent-token")]

    def test_write_invalidates_cached_value_and_verifies_backend(self) -> None:
        store, _ = make_store(MismatchingCanonicalReadKeyring())
        store.set_secret("cam:mac:test", "old")
        assert store.get_secret("cam:mac:test") == "old"
        store.set_secret("cam:mac:test", "pass123")
        assert store.get_secret("cam:mac:test") == "corrupt"

    def test_concurrent_readers_authorize_once(self) -> None:
        store, fake = make_store()
        fake.set_password(SERVICE_NAME, "agent-token", "tok-xyz")
        fake.operations.clear()
        with ThreadPoolExecutor(max_workers=8) as pool:
            values = list(pool.map(store.get_secret, ["agent-token"] * 20))
        assert values == ["tok-xyz"] * 20
        assert fake.operations == [("get", "agent-token")]

    def test_failed_read_can_recover_without_restart(self) -> None:
        class LockedKeyring(FakeKeyring):
            locked = True

            def get_password(self, service: str, name: str) -> str | None:
                if self.locked:
                    raise RuntimeError("keychain locked")
                return super().get_password(service, name)

        fake = LockedKeyring()
        store, _ = make_store(fake)
        fake.set_password(SERVICE_NAME, "agent-token", "tok-xyz")
        with pytest.raises(RuntimeError, match="keychain locked"):
            store.get_secret("agent-token")
        fake.locked = False
        assert store.get_secret("agent-token") == "tok-xyz"

    def test_deletion_reads_backend_even_after_cached_read(self) -> None:
        store, fake = make_store()
        store.set_secret("agent-token", "tok-xyz")
        assert store.get_secret("agent-token") == "tok-xyz"
        fake.operations.clear()
        assert store.delete_secret("agent-token") is True
        assert fake.operations == [
            ("get", "agent-token"),
            ("delete", "agent-token"),
            ("get", "agent-token"),
        ]
        assert store.get_secret("agent-token") is None

    def test_set_and_get_secret(self) -> None:
        store, _ = make_store()
        store.set_secret("agent-token", "tok-xyz")
        assert store.get_secret("agent-token") == "tok-xyz"

    def test_get_missing_secret_returns_none(self) -> None:
        store, _ = make_store()
        assert store.get_secret("no-such-key") is None

    def test_delete_existing_secret(self) -> None:
        store, _ = make_store()
        store.set_secret("agent-token", "tok-xyz")
        assert store.delete_secret("agent-token") is True
        assert store.get_secret("agent-token") is None

    def test_delete_missing_secret_does_not_raise(self) -> None:
        store, _ = make_store()
        assert store.delete_secret("no-such-key") is False

    def test_backend_delete_error_is_not_reported_as_success(self) -> None:
        store, _ = make_store(ThrowingDeleteKeyring())
        store.set_secret("agent-token", "tok-xyz")

        with pytest.raises(CredentialDeletionError, match="deletion failed"):
            store.delete_secret("agent-token")

        assert store.get_secret("agent-token") == "tok-xyz"

    def test_silent_backend_delete_noop_is_not_reported_as_success(self) -> None:
        store, _ = make_store(SilentDeleteKeyring())
        store.set_secret("agent-token", "tok-xyz")

        with pytest.raises(CredentialDeletionError, match="verification failed"):
            store.delete_secret("agent-token")

        assert store.get_secret("agent-token") == "tok-xyz"

    def test_overwrite_secret(self) -> None:
        store, _ = make_store()
        store.set_secret("key", "old")
        store.set_secret("key", "new")
        assert store.get_secret("key") == "new"

    def test_uses_configured_service_name(self) -> None:
        fake = FakeKeyring()
        store = CredentialStore(backend=fake, service="my-service")
        store.set_secret("mykey", "myval")
        # The raw store uses the custom service name
        assert fake.raw("my-service", "mykey") == "myval"
        # Default service is not used
        assert fake.raw(SERVICE_NAME, "mykey") is None

    def test_default_service_name(self) -> None:
        store, fake = make_store()
        store.set_secret("mykey", "myval")
        assert fake.raw(SERVICE_NAME, "mykey") == "myval"


# ---------------------------------------------------------------------------
# Camera credentials: round-trip + key/value shape
# ---------------------------------------------------------------------------


class TestCameraCredentials:
    def test_monitor_reconnect_reuses_authorized_camera_secret(self) -> None:
        store, fake = make_store()
        store.set_camera_credentials_for("mac:test", "admin", "pass123")
        fake.operations.clear()
        for _ in range(10):
            assert store.get_camera_credentials_for("mac:test", []) == {
                "username": "admin",
                "password": "pass123",
            }
        assert ("get", "cam:mac:test") not in fake.operations

    def test_canonical_credentials_are_keyed_by_identity(self) -> None:
        store, fake = make_store()

        store.set_camera_credentials_for("mac:AA:BB:CC:DD:EE:FF", "admin", "pass123")

        assert fake.raw(SERVICE_NAME, "cam:mac:AA:BB:CC:DD:EE:FF") is not None

    def test_canonical_lookup_precedes_legacy_aliases(self) -> None:
        store, fake = make_store()
        store.set_camera_credentials_for("mac:AA:BB:CC:DD:EE:FF", "canonical", "new")
        seed_legacy(fake, "AA:BB:CC:DD:EE:FF", "legacy", "old")

        creds = store.get_camera_credentials_for(
            "mac:AA:BB:CC:DD:EE:FF",
            ["AA:BB:CC:DD:EE:FF", "10.0.0.9"],
        )

        assert creds == {"username": "canonical", "password": "new"}

    def test_legacy_alias_is_copied_verified_then_deleted(self) -> None:
        store, fake = make_store()
        seed_legacy(fake, "10.0.0.8", "admin", "pass123")
        fake.operations.clear()

        creds = store.get_camera_credentials_for(
            "mac:AA:BB:CC:DD:EE:FF",
            ["AA:BB:CC:DD:EE:FF", "10.0.0.9", "10.0.0.8"],
        )

        assert creds == {"username": "admin", "password": "pass123"}
        assert fake.raw(SERVICE_NAME, "cam:mac:AA:BB:CC:DD:EE:FF") is not None
        assert fake.raw(SERVICE_NAME, "cam:10.0.0.8") is None
        assert fake.operations == [
            ("get", "cam-quarantine:mac:AA:BB:CC:DD:EE:FF"),
            ("get", "cam:mac:AA:BB:CC:DD:EE:FF"),
            ("get", "cam:AA:BB:CC:DD:EE:FF"),
            ("get", "cam:10.0.0.9"),
            ("get", "cam:10.0.0.8"),
            ("set", "cam:mac:AA:BB:CC:DD:EE:FF"),
            ("get", "cam:mac:AA:BB:CC:DD:EE:FF"),
            ("get", "cam-quarantine:mac:AA:BB:CC:DD:EE:FF"),
            ("get", "cam:10.0.0.8"),
            ("delete", "cam:10.0.0.8"),
            ("get", "cam:10.0.0.8"),
        ]

    def test_failed_canonical_write_keeps_legacy_alias(self) -> None:
        fake = FailingCanonicalWriteKeyring()
        store = CredentialStore(backend=fake)
        seed_legacy(fake, "10.0.0.8", "admin", "pass123")

        creds = store.get_camera_credentials_for("mac:AA:BB:CC:DD:EE:FF", ["10.0.0.8"])

        assert creds == {"username": "admin", "password": "pass123"}
        assert fake.raw(SERVICE_NAME, "cam:10.0.0.8") is not None
        assert fake.raw(SERVICE_NAME, "cam:mac:AA:BB:CC:DD:EE:FF") is None

    def test_identity_migration_retains_login_until_durable_config_commit(self) -> None:
        store, fake = make_store()
        old_key = "onvif:urn:uuid:old-camera"
        new_key = "mac:AA:BB:CC:DD:EE:FF"
        store.set_camera_credentials_for(old_key, "admin", "pass123")
        assert store.get_camera_credentials_for(new_key, [old_key], retain_aliases=True)
        assert fake.raw(SERVICE_NAME, f"cam:{old_key}") is not None
        # Cleanup must not delete an alias another setup request changed meanwhile.
        store.set_camera_credentials_for(old_key, "admin", "changed")
        store.retire_camera_credential_aliases(new_key, [old_key])
        assert store.get_camera_credentials_for(old_key, []) == {
            "username": "admin",
            "password": "changed",
        }
        store.set_camera_credentials_for(old_key, "admin", "pass123")
        store.retire_camera_credential_aliases(new_key, [old_key])
        assert fake.raw(SERVICE_NAME, f"cam:{old_key}") is None

    def test_mismatched_canonical_reread_never_shadows_legacy(self) -> None:
        fake = MismatchingCanonicalReadKeyring()
        store = CredentialStore(backend=fake)
        seed_legacy(fake, "10.0.0.8", "admin", "pass123")

        first = store.get_camera_credentials_for("mac:AA:BB:CC:DD:EE:FF", ["10.0.0.8"])
        second = store.get_camera_credentials_for("mac:AA:BB:CC:DD:EE:FF", ["10.0.0.8"])

        assert first == {"username": "admin", "password": "pass123"}
        assert second == {"username": "admin", "password": "pass123"}
        assert fake.raw(SERVICE_NAME, "cam:10.0.0.8") is not None
        assert fake.raw(SERVICE_NAME, "cam:mac:AA:BB:CC:DD:EE:FF") is None

    def test_undeletable_mismatched_canonical_is_quarantined(self) -> None:
        fake = UndeletableMismatchingCanonicalKeyring()
        store = CredentialStore(backend=fake)
        seed_legacy(fake, "10.0.0.8", "admin", "pass123")

        first = store.get_camera_credentials_for("mac:AA:BB:CC:DD:EE:FF", ["10.0.0.8"])
        restarted = CredentialStore(backend=fake)
        second = restarted.get_camera_credentials_for("mac:AA:BB:CC:DD:EE:FF", ["10.0.0.8"])

        assert first == {"username": "admin", "password": "pass123"}
        assert second == {"username": "admin", "password": "pass123"}
        assert fake.raw(SERVICE_NAME, "cam:10.0.0.8") is not None
        assert fake.raw(SERVICE_NAME, "cam:mac:AA:BB:CC:DD:EE:FF") is not None
        assert (
            fake.raw(
                SERVICE_NAME,
                "cam-quarantine:mac:AA:BB:CC:DD:EE:FF",
            )
            == "unverified"
        )

    def test_verified_retry_clears_durable_quarantine_marker(self) -> None:
        fake = FakeKeyring()
        fake.set_password(
            SERVICE_NAME,
            "cam-quarantine:mac:AA:BB:CC:DD:EE:FF",
            "unverified",
        )
        fake.set_password(
            SERVICE_NAME,
            "cam:mac:AA:BB:CC:DD:EE:FF",
            json.dumps({"username": "wrong", "password": "wrong"}),
        )
        store = CredentialStore(backend=fake)
        seed_legacy(fake, "10.0.0.8", "admin", "pass123")

        credentials = store.get_camera_credentials_for("mac:AA:BB:CC:DD:EE:FF", ["10.0.0.8"])

        assert credentials == {"username": "admin", "password": "pass123"}
        assert (
            fake.raw(
                SERVICE_NAME,
                "cam-quarantine:mac:AA:BB:CC:DD:EE:FF",
            )
            is None
        )
        assert fake.raw(SERVICE_NAME, "cam:10.0.0.8") is None
        canonical = fake.raw(SERVICE_NAME, "cam:mac:AA:BB:CC:DD:EE:FF")
        assert canonical is not None
        assert json.loads(canonical)["password"] == "pass123"

    def test_marker_write_failure_surfaces_controlled_error(self) -> None:
        fake = MarkerWriteFailingKeyring()
        store = CredentialStore(backend=fake)
        seed_legacy(fake, "10.0.0.8", "admin", "pass123")

        with pytest.raises(credentials_module.CredentialMigrationError):
            store.get_camera_credentials_for("mac:AA:BB:CC:DD:EE:FF", ["10.0.0.8"])

        assert fake.raw(SERVICE_NAME, "cam:10.0.0.8") is not None

    def test_set_and_get_camera_credentials(self) -> None:
        store, _ = make_store()
        store.set_camera_credentials_for("mac:aa:bb:cc:dd:ee:ff", "admin", "s3cret")
        creds = store.get_camera_credentials_for("mac:aa:bb:cc:dd:ee:ff", [])
        assert creds == {"username": "admin", "password": "s3cret"}

    def test_get_missing_camera_credentials_returns_none(self) -> None:
        store, _ = make_store()
        assert store.get_camera_credentials_for("mac:00:00:00:00:00:00", []) is None

    def test_camera_credentials_stored_under_cam_identity_key(self) -> None:
        """The secret is keyed exactly 'cam:{identity}' in the underlying store."""
        identity = "mac:aa:bb:cc:dd:ee:ff"
        store, fake = make_store()
        store.set_camera_credentials_for(identity, "admin", "pass123")
        raw = fake.raw(SERVICE_NAME, f"cam:{identity}")
        assert raw is not None, "expected secret under key cam:{identity}"

    def test_camera_credentials_stored_as_json(self) -> None:
        """The stored VALUE is JSON with 'username' and 'password' keys."""
        identity = "mac:aa:bb:cc:dd:ee:ff"
        store, fake = make_store()
        store.set_camera_credentials_for(identity, "admin", "pass123")
        raw = fake.raw(SERVICE_NAME, f"cam:{identity}")
        assert raw is not None
        parsed = json.loads(raw)
        assert parsed["username"] == "admin"
        assert parsed["password"] == "pass123"

    def test_camera_credentials_overwrite(self) -> None:
        identity = "mac:aa:bb:cc:dd:ee:ff"
        store, _ = make_store()
        store.set_camera_credentials_for(identity, "admin", "old")
        store.set_camera_credentials_for(identity, "admin", "new")
        creds = store.get_camera_credentials_for(identity, [])
        assert creds is not None
        assert creds["password"] == "new"

    def test_blob_missing_keys_returns_empty_strings_not_keyerror(self) -> None:
        """A stored blob missing username/password (older/hand-written) must not
        raise KeyError — it returns empty strings the caller treats as 'none'."""
        identity = "mac:aa:bb:cc:dd:ee:ff"
        store, _ = make_store()
        store.set_secret(f"cam:{identity}", json.dumps({"username": "admin"}))  # no password
        creds = store.get_camera_credentials_for(identity, [])
        assert creds == {"username": "admin", "password": ""}

    def test_multiple_cameras_isolated(self) -> None:
        """Credentials for different identities do not interfere."""
        store, _ = make_store()
        store.set_camera_credentials_for("mac:aa:aa:aa:aa:aa:aa", "user1", "pass1")
        store.set_camera_credentials_for("mac:bb:bb:bb:bb:bb:bb", "user2", "pass2")
        c1 = store.get_camera_credentials_for("mac:aa:aa:aa:aa:aa:aa", [])
        c2 = store.get_camera_credentials_for("mac:bb:bb:bb:bb:bb:bb", [])
        assert c1 == {"username": "user1", "password": "pass1"}
        assert c2 == {"username": "user2", "password": "pass2"}

    def test_unicode_credentials(self) -> None:
        """Non-ASCII username/password round-trip correctly."""
        store, _ = make_store()
        store.set_camera_credentials_for("mac:aa:bb:cc:dd:ee:ff", "üser", "pä55")
        creds = store.get_camera_credentials_for("mac:aa:bb:cc:dd:ee:ff", [])
        assert creds == {"username": "üser", "password": "pä55"}


# ---------------------------------------------------------------------------
# Security: password must NOT appear in any log line
# ---------------------------------------------------------------------------


class TestPasswordNeverLogged:
    def test_password_not_in_log_on_set(self, caplog: pytest.LogCaptureFixture) -> None:
        store, _ = make_store()
        with caplog.at_level(logging.DEBUG, logger="agent.cameras.credentials"):
            store.set_camera_credentials_for("mac:aa:bb:cc:dd:ee:ff", "admin", "super-secret-pw")
        full_output = " ".join(r.getMessage() for r in caplog.records)
        assert "super-secret-pw" not in full_output

    def test_password_not_in_log_on_get(self, caplog: pytest.LogCaptureFixture) -> None:
        store, _ = make_store()
        store.set_camera_credentials_for("mac:aa:bb:cc:dd:ee:ff", "admin", "super-secret-pw")
        with caplog.at_level(logging.DEBUG, logger="agent.cameras.credentials"):
            store.get_camera_credentials_for("mac:aa:bb:cc:dd:ee:ff", [])
        full_output = " ".join(r.getMessage() for r in caplog.records)
        assert "super-secret-pw" not in full_output

"""OS secure-store wrapper (spec §3.4).

Credentials live in Windows Credential Manager / macOS Keychain / libsecret —
never in plaintext, logs, or the cloud.

The real backend is the ``keyring`` library; inject a different backend
(implementing :class:`KeyringBackend`) for tests so the OS keychain is
never touched in unit tests.
"""

from __future__ import annotations

import json
import secrets
from collections.abc import Iterable
from threading import RLock
from typing import Protocol

from procuremate_agent.util.logging import get_logger

logger = get_logger("agent.cameras.credentials")

SERVICE_NAME = "procuremate-agent"
_CAMERA_QUARANTINE_PREFIX = "cam-quarantine:"
_CAMERA_QUARANTINE_VALUE = "unverified"


class CredentialMigrationError(RuntimeError):
    """A camera credential migration could not be made restart-safe."""


class CredentialDeletionError(RuntimeError):
    """A secret could not be proven absent from the OS secure store."""


class KeyringBackend(Protocol):
    """Minimal interface required of any keyring backend."""

    def get_password(self, service: str, name: str) -> str | None: ...

    def set_password(self, service: str, name: str, value: str) -> None: ...

    def delete_password(self, service: str, name: str) -> None: ...


def _default_backend() -> KeyringBackend:
    import keyring

    return keyring  # noqa: PGH003 — mypy override silences missing stubs; Protocol duck-types at runtime


class CredentialStore:
    """Get/set/delete secrets in the OS secure store.

    Camera credentials are stored as a single JSON secret keyed
    ``cam:{identity_key}``. Legacy ``cam:{mac-or-ip}`` entries are migrated
    lazily after a verified canonical write.

    Parameters
    ----------
    backend:
        Keyring backend to use.  Defaults to the real ``keyring`` module
        (Windows Credential Manager / macOS Keychain / libsecret).  Pass
        an in-memory fake in tests.
    service:
        Keyring service name.  All secrets for this agent are grouped
        under one service so they are easy to audit / revoke.
    """

    def __init__(
        self,
        backend: KeyringBackend | None = None,
        service: str = SERVICE_NAME,
    ) -> None:
        self._kr = backend if backend is not None else _default_backend()
        self._service = service
        # Monitoring and setup share this store. Read an authorized secret once
        # per process instead of repeatedly invoking Keychain's permission UI.
        # Never populate from writes: their read-back must still verify the OS.
        self._read_cache: dict[str, str] = {}
        self._lock = RLock()

    # ------------------------------------------------------------------
    # Generic secret primitives (used for the agent token too)
    # ------------------------------------------------------------------

    def set_secret(self, name: str, value: str) -> None:
        """Write *value* under *name* in the OS secure store."""
        with self._lock:
            self._read_cache.pop(name, None)
            self._kr.set_password(self._service, name, value)

    def get_secret(self, name: str) -> str | None:
        """Return the stored value for *name*, or ``None`` if absent."""
        with self._lock:
            if name in self._read_cache:
                return self._read_cache[name]
            value = self._kr.get_password(self._service, name)
            if value is not None:
                self._read_cache[name] = value
            return value

    def delete_secret(self, name: str) -> bool:
        """Delete *name* and verify that it is absent.

        Returns ``True`` when a stored value was removed and ``False`` when the
        value was already absent. Backend failures and silent delete no-ops raise
        :class:`CredentialDeletionError`; callers must never treat those outcomes
        as a committed identity or credential transition.
        """
        with self._lock:
            self._read_cache.pop(name, None)
            return self._delete_secret(name)

    def _delete_secret(self, name: str) -> bool:
        try:
            previous = self._kr.get_password(self._service, name)
        except Exception as error:  # noqa: BLE001 — backend types vary by platform
            raise CredentialDeletionError("could not read secret before deletion") from error
        if previous is None:
            return False

        try:
            self._kr.delete_password(self._service, name)
        except Exception as error:  # noqa: BLE001 — backend types vary by platform
            raise CredentialDeletionError("secure-store deletion failed") from error

        try:
            remaining = self._kr.get_password(self._service, name)
        except Exception as error:  # noqa: BLE001 — backend types vary by platform
            raise CredentialDeletionError("could not verify secure-store deletion") from error
        if remaining is not None:
            raise CredentialDeletionError("secure-store deletion verification failed")
        return True

    # ------------------------------------------------------------------
    # Camera credential helpers
    # ------------------------------------------------------------------

    @staticmethod
    def _cam_key(value: str) -> str:
        return f"cam:{value}"

    @staticmethod
    def _decode_camera_credentials(raw: str) -> dict[str, str]:
        data: dict[str, object] = json.loads(raw)
        return {
            "username": str(data.get("username", "")),
            "password": str(data.get("password", "")),
        }

    @staticmethod
    def _quarantine_key(identity_key: str) -> str:
        return f"{_CAMERA_QUARANTINE_PREFIX}{identity_key}"

    def _is_camera_key_quarantined(self, identity_key: str) -> bool:
        try:
            return self.get_secret(self._quarantine_key(identity_key)) is not None
        except Exception as e:
            raise CredentialMigrationError(
                "could not read camera credential migration state"
            ) from e

    def _mark_camera_key_quarantined(self, identity_key: str) -> None:
        marker_key = self._quarantine_key(identity_key)
        try:
            self.set_secret(marker_key, _CAMERA_QUARANTINE_VALUE)
            if self.get_secret(marker_key) != _CAMERA_QUARANTINE_VALUE:
                raise RuntimeError("camera credential marker verification failed")
        except Exception as e:
            raise CredentialMigrationError(
                "could not persist camera credential migration state"
            ) from e

    def _clear_camera_key_quarantine(self, identity_key: str) -> None:
        marker_key = self._quarantine_key(identity_key)
        try:
            if self.get_secret(marker_key) is None:
                return
            self.delete_secret(marker_key)
        except Exception as e:
            raise CredentialMigrationError(
                "could not clear camera credential migration state"
            ) from e

    def set_camera_credentials_for(self, identity_key: str, username: str, password: str) -> None:
        """Store credentials under the canonical stable camera identity."""
        canonical_key = self._cam_key(identity_key)
        raw = json.dumps({"username": username, "password": password})
        existing = self.get_secret(canonical_key)
        if existing is not None and secrets.compare_digest(existing, raw):
            # keyring's macOS backend overwrites by deleting and recreating the
            # item. An identical credential written by an earlier signed helper
            # can be readable but not replaceable (errSecInvalidOwnerEdit).
            # Avoiding that unnecessary owner-changing write also makes repeated
            # activation genuinely idempotent on every keyring backend.
            self._clear_camera_key_quarantine(identity_key)
            logger.info("camera credentials already stored for identity")
            return
        self.set_secret(canonical_key, raw)
        verified = self.get_secret(canonical_key)
        if verified != raw:
            try:
                self._mark_camera_key_quarantined(identity_key)
            except CredentialMigrationError:
                if verified is not None:
                    self._delete_camera_secret_if_unchanged(canonical_key, verified)
                raise
            if verified is not None:
                self._delete_camera_secret_if_unchanged(canonical_key, verified)
            raise CredentialMigrationError("camera credential write verification failed")
        self._clear_camera_key_quarantine(identity_key)
        logger.info("stored credentials for camera identity")

    def _delete_camera_secret_if_unchanged(self, name: str, expected_value: str) -> bool:
        """Best-effort compare-before-delete for a failed migration write."""
        try:
            with self._lock:
                self._read_cache.pop(name, None)
                if self.get_secret(name) != expected_value:
                    return False
                self.delete_secret(name)
        except Exception:  # noqa: BLE001 — legacy remains the usable source
            return False
        return True

    def get_camera_credentials_for(
        self, identity_key: str, aliases: Iterable[str], *, retain_aliases: bool = False
    ) -> dict[str, str] | None:
        """Read canonical credentials, lazily migrating the first legacy alias.

        A legacy entry is deleted only after the canonical value is written and
        reread byte-for-byte. If the keychain write or verification fails, the
        usable legacy credentials are returned and remain intact.
        """
        canonical_key = self._cam_key(identity_key)
        quarantined = self._is_camera_key_quarantined(identity_key)
        canonical = self.get_secret(canonical_key)
        if canonical is not None and not quarantined:
            return self._decode_camera_credentials(canonical)

        legacy_keys = [
            self._cam_key(alias)
            for alias in dict.fromkeys(alias.strip() for alias in aliases if alias.strip())
            if self._cam_key(alias) != canonical_key
        ]
        for legacy_key in legacy_keys:
            raw = self.get_secret(legacy_key)
            if raw is None:
                continue
            credentials = self._decode_camera_credentials(raw)
            try:
                self.set_secret(canonical_key, raw)
                verified = self.get_secret(canonical_key)
                if verified != raw:
                    try:
                        self._mark_camera_key_quarantined(identity_key)
                    except CredentialMigrationError:
                        if verified is not None:
                            self._delete_camera_secret_if_unchanged(canonical_key, verified)
                        raise
                    if verified is not None:
                        self._delete_camera_secret_if_unchanged(canonical_key, verified)
                    return credentials
            except CredentialMigrationError:
                raise
            except Exception:  # noqa: BLE001 — preserve + use the only readable copy
                observed = self.get_secret(canonical_key)
                if observed is not None and not quarantined:
                    try:
                        self._mark_camera_key_quarantined(identity_key)
                    except CredentialMigrationError:
                        self._delete_camera_secret_if_unchanged(canonical_key, observed)
                        raise
                return credentials
            self._clear_camera_key_quarantine(identity_key)
            if not retain_aliases:
                self.delete_secret(legacy_key)
            return credentials
        return None

    def retire_camera_credential_aliases(self, identity_key: str, aliases: Iterable[str]) -> None:
        """After durable identity commit, remove only copies matching the verified login."""
        if self._is_camera_key_quarantined(identity_key):
            return
        canonical_key = self._cam_key(identity_key)
        raw = self.get_secret(canonical_key)
        if raw is None:
            return
        for alias in dict.fromkeys(aliases):
            key = self._cam_key(alias)
            if key != canonical_key and self.get_secret(key) == raw:
                self._delete_camera_secret_if_unchanged(key, raw)

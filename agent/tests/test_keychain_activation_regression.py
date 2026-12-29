"""Regressions for Camera Helper activation with macOS Keychain state."""

from __future__ import annotations

import json

from procuremate_agent.cameras.credentials import SERVICE_NAME, CredentialStore


class ExistingItemRejectsOverwriteKeyring:
    """Model a Keychain item owned by an earlier helper executable.

    macOS permits the existing value to be read but rejects keyring's
    delete-and-recreate overwrite with errSecInvalidOwnerEdit (-25244).
    """

    def __init__(self, name: str, value: str) -> None:
        self._name = name
        self._value = value
        self.set_attempts = 0

    def get_password(self, service: str, name: str) -> str | None:
        if service == SERVICE_NAME and name == self._name:
            return self._value
        return None

    def set_password(self, service: str, name: str, value: str) -> None:
        self.set_attempts += 1
        if service == SERVICE_NAME and name == self._name:
            raise RuntimeError("-25244 invalid owner edit")
        raise AssertionError(f"unexpected keychain write: {service}/{name}")

    def delete_password(self, service: str, name: str) -> None:
        raise AssertionError(f"unexpected keychain delete: {service}/{name}")


def test_identical_canonical_credentials_do_not_overwrite_keychain_item() -> None:
    """Activation is idempotent when the validated login is already stored.

    Regression: the packaged macOS helper used to overwrite an identical
    canonical secret. The keyring backend deletes and recreates the item, and
    a credential written by an earlier helper owner fails with -25244. That
    exception closed the localhost request without a response.

    Found by /qa on 2026-08-01 while activating a physical Tapo C120.
    Report: .gstack/qa-reports/camera-agent-2026-08-01.md
    """
    identity_key = "ip:192.168.4.78"
    canonical_name = f"cam:{identity_key}"
    raw = json.dumps({"username": "camera-user", "password": "camera-password"})
    keyring = ExistingItemRejectsOverwriteKeyring(canonical_name, raw)
    store = CredentialStore(backend=keyring)

    store.set_camera_credentials_for(identity_key, "camera-user", "camera-password")

    assert keyring.set_attempts == 0

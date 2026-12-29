"""CA certificates for the frozen macOS Helper (WS8-D4).

Python's ssl module on macOS trusts only OpenSSL's compiled-in default paths;
it never reads the keychain. In the frozen Helper those paths belong to the
machine that built OpenSSL: OpenCV's wheels bundle a Homebrew-built libcrypto
(`/opt/homebrew/etc/openssl@3` on Apple silicon, `/usr/local/etc/openssl@3` on
Intel), which a Mac without Homebrew does not have. Every HTTPS call would then
fail certificate checks, so the frozen Mac build trusts the certifi bundle it
ships instead. Windows uses its system certificate store and is unaffected.
"""

from __future__ import annotations

import os
import ssl
import sys
from collections.abc import Callable, MutableMapping


def frozen_macos() -> bool:
    return sys.platform == "darwin" and bool(getattr(sys, "frozen", False))


def use_bundled_ca_certificates(
    environ: MutableMapping[str, str] | None = None,
    *,
    frozen_mac: bool | None = None,
    bundled_cafile: Callable[[], str] | None = None,
) -> None:
    """Point OpenSSL at the shipped CA bundle, unless SSL_CERT_FILE names a file.

    Call before any HTTPS: OpenSSL reads the variable whenever a default
    context loads its verify paths.
    """
    if not (frozen_macos() if frozen_mac is None else frozen_mac):
        return
    env = os.environ if environ is None else environ
    current = env.get("SSL_CERT_FILE")
    if current and os.path.isfile(current):
        return
    if bundled_cafile is None:
        import certifi

        bundled_cafile = certifi.where
    env["SSL_CERT_FILE"] = bundled_cafile()


def bundled_trust_problem(
    *,
    frozen_mac: bool | None = None,
    bundle: str | None = None,
    verify_paths: Callable[[], ssl.DefaultVerifyPaths] = ssl.get_default_verify_paths,
) -> str | None:
    """Why the frozen Mac Helper does not trust its own CA bundle, or None.

    CI runners have Homebrew, so a passing HTTPS call there proves nothing;
    this check fails whenever trust comes from outside the bundle.
    """
    if not (frozen_macos() if frozen_mac is None else frozen_mac):
        return None
    root = bundle if bundle is not None else getattr(sys, "_MEIPASS", None)
    if not isinstance(root, str) or not root:
        return "the Helper bundle directory is unknown"
    cafile = verify_paths().cafile
    if not cafile or not os.path.isfile(cafile):
        return "no CA certificate file is available"
    if not _inside(cafile, root):
        return "CA certificates come from outside the Helper bundle"
    return None


def tls_trust_label(*, frozen_mac: bool | None = None) -> str:
    return "bundled" if (frozen_macos() if frozen_mac is None else frozen_mac) else "platform"


def _inside(path: str, root: str) -> bool:
    # A macOS .app may link bundled data from Contents/Resources into the
    # bundle directory, so accept either the literal or the resolved path.
    for resolve in (os.path.abspath, os.path.realpath):
        target, base = resolve(path), resolve(root)
        try:
            if os.path.commonpath([target, base]) == base:
                return True
        except ValueError:  # different drives on Windows
            continue
    return False

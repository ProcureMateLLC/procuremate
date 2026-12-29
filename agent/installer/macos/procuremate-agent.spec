# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller spec for the ProcureMate Camera Helper (macOS).

Bundles the `procuremate_agent` package into a single-file macOS executable
named `ProcureMateCameraHelper`. The entrypoint is `procuremate_agent/main.py`,
whose `main()` is invoked under `if __name__ == "__main__"`.

Build with (see build.sh):

    pyinstaller installer/macos/procuremate-agent.spec

This is authored to be correct; it is NOT run in repo CI on the dev box —
PyInstaller is heavy and needs platform-native dependencies. The release
workflow runs it on a macos-latest runner; locally run it on a Mac build box
with `pip install -e ".[build]"`.

Notes on hidden imports: several dependencies are imported dynamically (plugin
backends, lazy `import cv2`, zeep/onvif SOAP machinery) so PyInstaller's static
analysis can miss them. We list the known ones explicitly. `collect_*` helpers
pull in data files / submodules that ship inside those packages.

This mirrors the Windows spec; the only platform differences are the keyring
backend (macOS Keychain instead of the Windows Credential Locker) and that the
output is a plain Mach-O binary rather than a `.exe`.
"""

from PyInstaller.utils.hooks import collect_submodules, collect_data_files
from procuremate_agent.version import __version__

block_cipher = None

# --- hidden imports ----------------------------------------------------------
# Modules imported lazily or via plugin discovery that static analysis misses.
hiddenimports = [
    # Secure credential storage — keyring resolves its backend at runtime.
    # On macOS this is the Keychain backend.
    "keyring",
    "keyring.backends",
    "keyring.backends.macOS",
    # Frame capture / encoding (imported lazily inside functions).
    "cv2",
    # Local pose + product recognition (lazy import). This activates the
    # bundled PyInstaller onnxruntime hook so its native dylibs ship too.
    "onnxruntime",
    # Pydantic v2 models.
    "pydantic",
    "pydantic.deprecated.decorator",
    # ONVIF discovery + client (zeep-based SOAP, dynamic plugin loading).
    "wsdiscovery",
    "onvif",
    "zeep",
    # Native status window (lazy-imported in main). Without this, PyInstaller's
    # tkinter hook never fires, Tcl/Tk is not bundled, and run_status_window
    # falls back to its headless path — leaving a Mac user with NO window and
    # therefore no way to reach the pairing screen and its setup link, which is
    # the one thing setup requires. The Windows spec has always listed it; the
    # omission here is why the macOS build shipped with no visible UI.
    "tkinter",
    "tkinter.ttk",
]

# keyring discovers backends via entry points — pull every submodule so the
# macOS Keychain backend is present in the frozen bundle.
hiddenimports += collect_submodules("keyring.backends")

# --- data files --------------------------------------------------------------
# onvif-zeep ships .wsdl/.xsd files it loads at runtime; zeep ships its own.
datas = collect_data_files(
    "procuremate_agent", includes=["bridge/assets/*", "inference/assets/*"]
)
datas += collect_data_files("onvif")
datas += collect_data_files("wsdiscovery")
datas += collect_data_files("zeep")
# Brand artwork for the status window's masthead + window icon. Shared by all
# three platform specs; ui.status_window falls back to a drawn mark if missing.
datas += [
    ("../brand/pm-wordmark.png", "brand"),
    ("../brand/pm-mark.png", "brand"),
]


a = Analysis(
    ["../../procuremate_agent/main.py"],
    pathex=[],
    binaries=[],
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    # Trim test/dev-only deps from the frozen bundle.
    excludes=["pytest", "ruff", "mypy"],
    cipher=block_cipher,
    noarchive=False,
)

pyz = PYZ(a.pure, a.zipped_data, cipher=block_cipher)

# ONEDIR, not onefile. PyInstaller deprecates onefile inside a .app ("clashes
# with macOS's security", an error from v7), and it genuinely misbehaves: a
# onefile .app launched through LaunchServices (i.e. by double-click, the only
# way a real user starts it) failed to boot, while the same binary run straight
# from a shell worked. Onedir keeps the payload in Contents/Frameworks where
# codesign and notarization expect it.
exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="ProcureMateCameraHelper",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    # UPX is unreliable on recent macOS / Apple Silicon and can break code
    # signing, so leave it off for this target.
    upx=False,
    upx_exclude=[],
    runtime_tmpdir=None,
    # Windowed helper: the status window remains available from the menu-bar app.
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    # Host arch only, deliberately. "universal2" cannot be used here: it requires
    # EVERY binary dependency to ship a universal2 wheel, and opencv-python-
    # headless does not — it publishes separate x86_64 and arm64 wheels. Setting
    # it would fail the build rather than widen support. Build on each host arch
    # for local developer coverage; nothing publishes these standalone builds.
    target_arch=None,
    # Codesigning + notarization are applied to the produced .app as a separate,
    # post-build owner step (see build.sh) using the org's Apple Developer ID.
    codesign_identity=None,
    entitlements_file=None,
)

# A bare Mach-O binary is not a usable macOS deliverable: downloaded from a
# browser it arrives without the executable bit and carries a quarantine xattr,
# so the user has to reach for Terminal (`chmod +x`) before it will start. A
# .app bundle double-clicks, gets a Dock/​taskbar identity, and — unlike a loose
# binary — can be stapled with a notarization ticket so first launch works
# offline. build.sh wraps this bundle in a .dmg for distribution.
coll = COLLECT(
    exe,
    a.binaries,
    a.zipfiles,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name="ProcureMateCameraHelper",
)

app = BUNDLE(
    coll,
    name="ProcureMate Camera Helper.app",
    icon="procuremate.icns",
    bundle_identifier="com.procuremate.camerahelper",
    info_plist={
        "CFBundleName": "ProcureMate Camera Helper",
        "CFBundleDisplayName": "ProcureMate Camera Helper",
        "CFBundleShortVersionString": __version__,
        "CFBundleVersion": __version__,
        "NSHighResolutionCapable": True,
        # The helper is a background monitor with a status window, not a
        # document app; keep it out of the Dock's app-switcher churn but still
        # visible when the Tk window is open.
        "LSUIElement": False,
        # It only ever talks to the local network (ONVIF/RTSP discovery) and the
        # ProcureMate cloud. Declaring this gives the user an honest, specific
        # prompt instead of a generic one on macOS 15+.
        "NSLocalNetworkUsageDescription": (
            "ProcureMate finds security cameras on this network so you can "
            "connect them without typing any addresses."
        ),
    },
)

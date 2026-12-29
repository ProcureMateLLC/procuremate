# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller spec for the ProcureMate Camera Helper (Linux).

Bundles the `procuremate_agent` package into a single-file Linux executable
named `ProcureMateCameraHelper`. The entrypoint is `procuremate_agent/main.py`,
whose `main()` is invoked under `if __name__ == "__main__"`.

Build with (see build.sh):

    pyinstaller installer/linux/procuremate-agent.spec

This is authored to be correct; it is NOT run in repo CI on the dev box —
PyInstaller is heavy and needs platform-native dependencies. The release
workflow runs it on an ubuntu-latest runner; locally run it on a Linux build
box with `pip install -e ".[build]"`.

NOTE on portability: a PyInstaller binary is only as portable as its glibc /
shared-library baseline. Build on the OLDEST distro you intend to support
(e.g. an older Ubuntu LTS) so the binary runs on newer ones; a binary built on
a newer glibc will fail to start on older systems.

Notes on hidden imports: several dependencies are imported dynamically (plugin
backends, lazy `import cv2`, zeep/onvif SOAP machinery) so PyInstaller's static
analysis can miss them. We list the known ones explicitly. `collect_*` helpers
pull in data files / submodules that ship inside those packages.

This mirrors the Windows spec; the only platform differences are the keyring
backend (SecretService / libsecret instead of the Windows Credential Locker)
and that the output is a plain ELF binary rather than a `.exe`.
"""

from PyInstaller.utils.hooks import collect_submodules, collect_data_files

block_cipher = None

# --- hidden imports ----------------------------------------------------------
# Modules imported lazily or via plugin discovery that static analysis misses.
hiddenimports = [
    # Secure credential storage — keyring resolves its backend at runtime.
    # On Linux this is typically the SecretService (libsecret) backend.
    "keyring",
    "keyring.backends",
    "keyring.backends.SecretService",
    # Frame capture / encoding (imported lazily inside functions).
    "cv2",
    # Local pose + product recognition (lazy import). This activates the
    # bundled PyInstaller onnxruntime hook so its native shared libraries ship.
    "onnxruntime",
    # Pydantic v2 models.
    "pydantic",
    "pydantic.deprecated.decorator",
    # ONVIF discovery + client (zeep-based SOAP, dynamic plugin loading).
    "wsdiscovery",
    "onvif",
    "zeep",
]

# keyring discovers backends via entry points — pull every submodule so the
# Linux SecretService backend is present in the frozen bundle.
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

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.zipfiles,
    a.datas,
    [],
    name="ProcureMateCameraHelper",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    upx_exclude=[],
    runtime_tmpdir=None,
    # Headless systemd service: no console expected.
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    # No code signing on Linux.
    codesign_identity=None,
    entitlements_file=None,
)

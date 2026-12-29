# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller spec for the ProcureMate Camera Helper (Windows).

Bundles the `procuremate_agent` package into a Windows application directory
named `ProcureMateCameraHelper`. The entrypoint is `procuremate_agent/main.py`,
whose `main()` is invoked under `if __name__ == "__main__"`.

The Inno Setup installer already provides a single downloadable file. Keeping
PyInstaller in one-directory mode avoids a second unpack-on-every-launch step
into `%TEMP%\\_MEI*`; that temporary DLL load is fragile under endpoint security
software and adds unnecessary startup latency.

Build with (see build.ps1):

    pyinstaller installer/windows/procuremate-agent.spec

This is authored to be correct; it is NOT run in CI (PyInstaller is heavy and
needs platform-native dependencies). Run it on a Windows build box with
`pip install -e ".[build]"`.

Notes on hidden imports: several dependencies are imported dynamically (plugin
backends, lazy `import cv2`, zeep/onvif SOAP machinery) so PyInstaller's static
analysis can miss them. We list the known ones explicitly. `collect_*` helpers
pull in data files / submodules that ship inside those packages.
"""

from PyInstaller.utils.hooks import collect_submodules, collect_data_files

block_cipher = None

# --- hidden imports ----------------------------------------------------------
# Modules imported lazily or via plugin discovery that static analysis misses.
hiddenimports = [
    # Secure credential storage — keyring resolves its backend at runtime.
    "keyring",
    "keyring.backends",
    "keyring.backends.Windows",
    # Frame capture / encoding (imported lazily inside functions).
    "cv2",
    # Local pose + product recognition (lazy import). This activates the
    # bundled PyInstaller onnxruntime hook so its native DLLs ship too.
    "onnxruntime",
    # Pydantic v2 models.
    "pydantic",
    "pydantic.deprecated.decorator",
    # ONVIF discovery + client (zeep-based SOAP, dynamic plugin loading).
    "wsdiscovery",
    "onvif",
    "zeep",
    # Native status window (lazy-imported in main). Listed explicitly so the Tk
    # runtime + Tcl/Tk data files are bundled (PyInstaller's tkinter hook keys
    # off this import).
    "tkinter",
    "tkinter.ttk",
]

# keyring discovers backends via entry points — pull every submodule so the
# Windows Credential Locker backend is present in the frozen bundle.
hiddenimports += collect_submodules("keyring.backends")

# --- data files --------------------------------------------------------------
# onvif-zeep ships .wsdl/.xsd files it loads at runtime; zeep ships its own.
datas = collect_data_files(
    "procuremate_agent", includes=["bridge/assets/*", "inference/assets/*"]
)
datas += collect_data_files("onvif")
datas += collect_data_files("wsdiscovery")
datas += collect_data_files("zeep")
# The app icon, for the status window's titlebar/taskbar (loaded at runtime via
# ui.status_window.resource_path). Spec-relative source → bundle root.
datas += [("procuremate.ico", ".")]
# Brand artwork for the status window's masthead + window icon. Shared by all
# three platform specs; ui.status_window falls back to a drawn mark if missing.
datas += [
    ("..\\brand\\pm-wordmark.png", "brand"),
    ("..\\brand\\pm-mark.png", "brand"),
]


a = Analysis(
    ["..\\..\\procuremate_agent\\main.py"],
    pathex=[],
    binaries=[],
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    # Trim test/dev-only deps from the frozen bundle.
    excludes=["pytest", "ruff", "mypy"],
    win_no_prefer_redirects=False,
    win_private_assemblies=False,
    cipher=block_cipher,
    noarchive=False,
)

pyz = PYZ(a.pure, a.zipped_data, cipher=block_cipher)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="ProcureMateCameraHelper",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    upx_exclude=[],
    runtime_tmpdir=None,
    # Windowed helper: the Tk status window owns the user-visible process.
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    # Code signing is applied to the produced exe as a separate, post-build
    # step (see build.ps1) using the org's code-signing certificate.
    codesign_identity=None,
    entitlements_file=None,
    # Branded app identity: a real icon (Explorer/taskbar) + Windows version
    # resource (publisher/product/version in Properties + SmartScreen/UAC) so the
    # download presents as a proper application, not an anonymous .exe. Paths are
    # relative to this spec file's directory (PyInstaller resolves them from there).
    icon="procuremate.ico",
    version="version_info.txt",
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=True,
    upx_exclude=[],
    name="ProcureMateCameraHelper",
)

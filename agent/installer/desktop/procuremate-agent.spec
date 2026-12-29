"""Headless PyInstaller payload embedded inside the ProcureMate desktop app.

Unlike the standalone Helper specs, this payload deliberately excludes Tk and
does not create an app bundle of its own. Electron owns every user-visible
window, startup registration, update, and uninstall action.
"""

# PyInstaller injects Analysis/PYZ/EXE/COLLECT into the spec execution scope.
# ruff: noqa: F821

import sys

from PyInstaller.utils.hooks import collect_data_files, collect_submodules

block_cipher = None

keyring_backend = (
    "keyring.backends.Windows" if sys.platform == "win32" else "keyring.backends.macOS"
)
hiddenimports = [
    "keyring",
    "keyring.backends",
    keyring_backend,
    "cv2",
    # The bundled palm detector is loaded through a lazy import. Listing
    # the package is what activates PyInstaller's onnxruntime hook, which
    # collects the platform-native provider libraries into the frozen helper.
    "onnxruntime",
    "pydantic",
    "pydantic.deprecated.decorator",
    "wsdiscovery",
    "onvif",
    "zeep",
    # The frozen Mac Helper trusts certifi's CA bundle (procuremate_agent.tls_trust).
    "certifi",
]
hiddenimports += collect_submodules("keyring.backends")

datas = collect_data_files(
    "procuremate_agent", includes=["bridge/assets/*", "inference/assets/*"]
)
datas += collect_data_files("onvif")
datas += collect_data_files("wsdiscovery")
datas += collect_data_files("zeep")

a = Analysis(
    ["../../procuremate_agent/main.py"],
    pathex=[],
    binaries=[],
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=["pytest", "ruff", "mypy", "tkinter", "tkinter.ttk"],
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
    upx=sys.platform == "win32",
    # The Electron parent validates a private readiness proof over this
    # inherited stdout pipe before it sends the bridge control token. Electron
    # launches the process with windowsHide=True, so a console-enabled
    # bootloader does not surface a window to the operator.
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=sys.platform == "win32",
    name="ProcureMateCameraHelper",
)

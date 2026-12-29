"""Verify Google Nest (SDM) credentials against the REAL Google API.

With your Device Access project's OAuth credentials set, this authenticates,
lists the Nest cameras the linked Google account has granted access to, and tries
to mint an RTSP stream for each - telling you exactly which cameras ProcureMate
can use directly (modern WebRTC-only Nest cams need a local bridge instead).

Usage (PowerShell), from the agent/ directory:

    $env:PROCUREMATE_NEST_PROJECT_ID="<Device Access project id>"
    $env:PROCUREMATE_NEST_CLIENT_ID="<OAuth client id>"
    $env:PROCUREMATE_NEST_CLIENT_SECRET="<OAuth client secret>"
    $env:PROCUREMATE_NEST_REFRESH_TOKEN="<refresh token from the consent flow>"
    python scripts\nest_check.py

Nothing is logged or uploaded; this only prints to your terminal. The client
secret + refresh token are sensitive - keep them out of source control.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

# Make the agent package importable when run straight from the repo.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from procuremate_agent.cloud_cameras.base import CloudCameraError  # noqa: E402
from procuremate_agent.cloud_cameras.registry import build_providers  # noqa: E402


def main() -> int:
    providers = build_providers(dict(os.environ))
    nest = next((p for p in providers if p.name == "nest"), None)
    if nest is None:
        print(
            "No Nest credentials found.\n"
            "Set PROCUREMATE_NEST_PROJECT_ID, _CLIENT_ID, _CLIENT_SECRET and "
            "_REFRESH_TOKEN, then re-run."
        )
        return 2

    try:
        cams = nest.list_cameras()
    except CloudCameraError as e:
        print(f"\n[FAIL] Could not reach Nest / list cameras:\n   {e}\n")
        print(
            "Common causes: the refresh token expired or was revoked; the Device "
            "Access project isn't linked to the SDM API; or the Google account "
            "hasn't granted camera access during the OAuth consent flow."
        )
        return 1

    if not cams:
        print(
            "\n[!] Connected to Nest, but found 0 cameras.\n"
            "   Make sure the Google account that owns the cameras completed the "
            "OAuth consent flow and granted access to them, then re-run."
        )
        return 0

    print(f"\n[OK] Found {len(cams)} camera(s):\n")
    usable = 0
    for c in cams:
        print(f"  - {c.name or '(unnamed)'}  [{c.device_id}]  {c.model or ''}")
        try:
            url = nest.stream_url(c.device_id)
            usable += 1
            scheme = url.split("://", 1)[0]
            print(f"      [OK] stream OK ({scheme}://... {len(url)} chars) - usable.")
        except CloudCameraError as e:
            print(f"      [!] no direct RTSP: {e}")
            print("         (Use a local bridge such as Scrypted for this camera.)")

    print(f"\n{usable}/{len(cams)} camera(s) can stream directly to ProcureMate.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

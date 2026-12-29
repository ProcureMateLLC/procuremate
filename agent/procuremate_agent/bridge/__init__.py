"""Localhost bridge: the agent's HTTP surface for the prod onboarding UI.

The production web app (procuremateai.com) is the UI; this bridge supplies the
device-only parts a public web server physically cannot reach: live discovery
state, JPEG camera previews pulled off the LAN, and credential validation. It
binds to loopback and checks the Host and Origin allowlists; once paired,
controls and images require a workspace-bound local session.

.
"""

from procuremate_agent.bridge.state import CameraView, RuntimeState, camera_key

__all__ = ["CameraView", "RuntimeState", "camera_key"]

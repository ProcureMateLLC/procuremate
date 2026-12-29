"""Build the configured cloud camera providers from the environment.

Each provider is enabled only when its credentials are present, so the feature is
off by default and adds zero behavior until an owner supplies vendor API keys.

Nest (Google Smart Device Management — the official, US-based integration):
  PROCUREMATE_NEST_PROJECT_ID / _CLIENT_ID / _CLIENT_SECRET / _REFRESH_TOKEN
  (or the bare NEST_* equivalents).

Only official, sanctioned vendor APIs are added here. Reverse-engineered clients
are deliberately NOT shipped: they route customer credentials/feeds through a
third party and break on every auth change. The supported path for cameras
without an official API is a local bridge (Scrypted) that re-exposes the camera
as on-LAN RTSP — which the agent then discovers as a normal local camera, so the
feed never leaves the building.
"""

from __future__ import annotations

import os

from procuremate_agent.cloud_cameras.base import CloudCameraProvider
from procuremate_agent.cloud_cameras.nest import NestConfig, NestProvider
from procuremate_agent.util.logging import get_logger

logger = get_logger("agent.cloud.registry")


def _env(env: dict[str, str], *names: str) -> str | None:
    for n in names:
        v = env.get(n)
        if v:
            return v
    return None


def build_providers(env: dict[str, str] | None = None) -> list[CloudCameraProvider]:
    """Instantiate every cloud provider whose credentials are configured."""
    e = env if env is not None else dict(os.environ)
    providers: list[CloudCameraProvider] = []

    nest_project = _env(e, "PROCUREMATE_NEST_PROJECT_ID", "NEST_PROJECT_ID")
    nest_client = _env(e, "PROCUREMATE_NEST_CLIENT_ID", "NEST_CLIENT_ID")
    nest_secret = _env(e, "PROCUREMATE_NEST_CLIENT_SECRET", "NEST_CLIENT_SECRET")
    nest_refresh = _env(e, "PROCUREMATE_NEST_REFRESH_TOKEN", "NEST_REFRESH_TOKEN")
    if nest_project and nest_client and nest_secret and nest_refresh:
        providers.append(
            NestProvider(NestConfig(nest_project, nest_client, nest_secret, nest_refresh))
        )
        logger.info("cloud provider enabled: nest")

    if not providers:
        logger.info("no cloud camera providers configured")
    return providers

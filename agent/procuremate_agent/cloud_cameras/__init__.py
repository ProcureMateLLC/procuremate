"""Cloud camera providers (Phase 2): connect cameras that only stream to a vendor
cloud, by authenticating with the owner's vendor API credentials and obtaining a
playable RTSP/RTSPS URL the existing pipeline can consume.

A provider is configured from agent config/env (the owner's vendor API keys). With
no provider configured, this package is inert — local ONVIF/RTSP discovery is
unaffected.
"""

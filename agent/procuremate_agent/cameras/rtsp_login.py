"""Classify a camera login with one RTSP DESCRIBE exchange (PM-573).

Opening a stream through FFmpeg cannot say *why* it failed, so path probing used
to try every vendor path with the same bad login: 29 attempts in 16 s on a Tapo
C110, after which the camera refused even its correct login until it was
power-cycled. An RTSP server answers an unauthenticated DESCRIBE with 401 and a
challenge; one authenticated retry is a definitive verdict. Only a 401 *after*
credentials is REJECTED. Anything else is UNKNOWN, so callers keep their
existing behavior rather than trusting a guess. Credentials are never logged.
"""

from __future__ import annotations

import base64
import hashlib
import os
import re
import socket
from collections.abc import Callable
from enum import Enum

_MAX_HEADER_BYTES = 16 * 1024
_MAX_BODY_BYTES = 64 * 1024
_PARAM = re.compile(r'(\w+)=(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))')
_ESCAPE = re.compile(r"\\(.)")


class LoginCheck(Enum):
    ACCEPTED = "accepted"
    REJECTED = "rejected"
    UNKNOWN = "unknown"


# (host, port, username, password, path) -> verdict; injectable for tests.
LoginChecker = Callable[[str, int, str, str, str], LoginCheck]


class _Unknown(Exception):
    """The exchange could not produce a definitive verdict."""


class _Closed(_Unknown):
    """The camera hung up without answering, so it never judged the request."""


class _Connection:
    def __init__(self, host: str, port: int, timeout: float) -> None:
        self._sock = socket.create_connection((host, port), timeout=timeout)
        self._sock.settimeout(timeout)
        self._buffer = b""

    def close(self) -> None:
        self._sock.close()

    def describe(
        self, uri: str, cseq: int, authorization: str | None = None
    ) -> tuple[int, list[str]]:
        lines = [f"DESCRIBE {uri} RTSP/1.0", f"CSeq: {cseq}", "Accept: application/sdp"]
        if authorization is not None:
            lines.append(f"Authorization: {authorization}")
        try:
            self._sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode("latin-1"))
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError) as error:
            raise _Closed from error
        while b"\r\n\r\n" not in self._buffer:
            try:
                chunk = self._sock.recv(4096)
            except (ConnectionResetError, ConnectionAbortedError) as error:
                # Windows may report a peer's challenge-time close as WSAECONNABORTED
                # (10053), not WSAECONNRESET. A partial answer still forbids a retry.
                raise (_Unknown if self._buffer else _Closed) from error
            if not chunk:
                # Any byte already received means the camera did answer.
                raise _Unknown if self._buffer else _Closed
            if len(self._buffer) > _MAX_HEADER_BYTES:
                raise _Unknown
            self._buffer += chunk
        head, self._buffer = self._buffer.split(b"\r\n\r\n", 1)
        lines = head.decode("latin-1").split("\r\n")
        status = lines[0].split(" ", 2)
        if len(status) < 2 or not status[0].startswith("RTSP/") or not status[1].isdigit():
            raise _Unknown
        headers = lines[1:]
        # Consume any body so a second request on this connection parses cleanly.
        length = next(
            (
                int(v)
                for n, _, v in (h.partition(":") for h in headers)
                if n.strip().lower() == "content-length" and v.strip().isdigit()
            ),
            0,
        )
        if length > _MAX_BODY_BYTES:
            raise _Unknown
        while len(self._buffer) < length:
            chunk = self._sock.recv(4096)
            if not chunk:
                raise _Unknown
            self._buffer += chunk
        self._buffer = self._buffer[length:]
        return int(status[1]), headers


def _is_md5(params: dict[str, str]) -> bool:
    return params.get("algorithm", "MD5").upper() == "MD5"


def _challenges(headers: list[str]) -> dict[str, dict[str, str]]:
    found: dict[str, dict[str, str]] = {}
    for line in headers:
        name, _, value = line.partition(":")
        if name.strip().lower() != "www-authenticate":
            continue
        scheme, _, params = value.strip().partition(" ")
        parsed = {
            key.lower(): bare or _ESCAPE.sub(r"\1", quoted)
            for key, quoted, bare in _PARAM.findall(params)
        }
        current = found.get(scheme.lower())
        # Only MD5 can be computed here, so an MD5 Digest wins over another
        # algorithm the camera listed first.
        replaces = scheme.lower() == "digest" and _is_md5(parsed) and not _is_md5(current or {})
        if current is None or replaces:
            found[scheme.lower()] = parsed
    return found


def _md5(value: str) -> str:
    # Values are latin-1 views of raw bytes (see check_rtsp_login), so this
    # hashes exactly the bytes the camera sent and FFmpeg would hash.
    return hashlib.md5(value.encode("latin-1")).hexdigest()  # noqa: S324 — RTSP Digest is MD5


def _quote(value: str) -> str:
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'


def _authorization(
    challenges: dict[str, dict[str, str]], username: str, password: str, uri: str
) -> str:
    digest = challenges.get("digest")
    if digest is not None and digest.get("nonce"):
        realm, nonce, opaque = digest.get("realm", ""), digest["nonce"], digest.get("opaque")
        qops = [q.strip() for q in digest.get("qop", "").split(",") if q.strip()]
        # A response this check cannot compute exactly would read as a refused
        # login; stay UNKNOWN and send nothing instead.
        if (
            not _is_md5(digest)
            or (qops and "auth" not in qops)
            or any(c in username for c in '"\\\r\n')
            or any(c in value for value in (realm, nonce, opaque or "") for c in "\r\n")
        ):
            raise _Unknown
        ha1 = _md5(f"{username}:{realm}:{password}")
        ha2 = _md5(f"DESCRIBE:{uri}")
        fields = [f'username="{username}"', f"realm={_quote(realm)}", f"nonce={_quote(nonce)}"]
        fields.append(f'uri="{uri}"')
        if qops:
            cnonce = os.urandom(8).hex()
            response = _md5(f"{ha1}:{nonce}:00000001:{cnonce}:auth:{ha2}")
            fields += ["qop=auth", "nc=00000001", f'cnonce="{cnonce}"']
        else:
            response = _md5(f"{ha1}:{nonce}:{ha2}")
        fields.append(f'response="{response}"')
        if opaque is not None:
            fields.append(f"opaque={_quote(opaque)}")
        return "Digest " + ", ".join(fields)
    if "basic" in challenges:
        credentials = f"{username}:{password}".encode("latin-1")
        return "Basic " + base64.b64encode(credentials).decode("ascii")
    raise _Unknown


def _verdict(status: int, headers: list[str]) -> LoginCheck:
    if status == 200:
        return LoginCheck.ACCEPTED
    if status == 401:
        # An expired Digest nonce says nothing about the password.
        stale = _challenges(headers).get("digest", {}).get("stale", "").lower() == "true"
        return LoginCheck.UNKNOWN if stale else LoginCheck.REJECTED
    return LoginCheck.UNKNOWN


def _exchange(
    host: str, port: int, timeout: float, username: str, password: str, uri: str
) -> LoginCheck:
    connection = _Connection(host, port, timeout)
    try:
        status, headers = connection.describe(uri, 1)
        if status != 401:
            # 200: this camera does not ask for a login.
            return LoginCheck.ACCEPTED if status == 200 else LoginCheck.UNKNOWN
        authorization = _authorization(_challenges(headers), username, password, uri)
        return _verdict(*connection.describe(uri, 2, authorization))
    finally:
        connection.close()


def check_rtsp_login(
    host: str,
    port: int,
    username: str,
    password: str,
    path: str,
    *,
    timeout: float = 3.0,
) -> LoginCheck:
    """Send the login in one authenticated DESCRIBE and classify the camera's answer.

    It is sent a second time only when the camera hung up without answering it,
    so the camera never judged it. A slow or unreadable answer is UNKNOWN: the
    camera may already have counted a refused login.
    """
    path = path if path.startswith("/") else "/" + path
    try:
        # Digest hashes bytes. Latin-1 views of the UTF-8 login and URI let the
        # camera's own header bytes round-trip exactly, as FFmpeg's do.
        username = username.encode("utf-8").decode("latin-1")
        password = password.encode("utf-8").decode("latin-1")
        uri = f"rtsp://{f'[{host}]' if ':' in host else host}:{port}{path}"
        uri = uri.encode("utf-8").decode("latin-1")
        try:
            return _exchange(host, port, timeout, username, password, uri)
        except _Closed:
            # Some servers hang up after every challenge; a Digest nonce may
            # also be bound to its connection.
            return _exchange(host, port, timeout, username, password, uri)
    except (_Unknown, OSError, ValueError):
        return LoginCheck.UNKNOWN

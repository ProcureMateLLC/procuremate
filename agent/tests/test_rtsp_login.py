"""One definitive login check instead of a burst of blind stream opens (PM-573).

A single wrong camera login used to open every vendor RTSP path with the same
bad credentials: 29 attempts in 16 s on the owner's Tapo C110, after which the camera
refused its correct saved login until it was power-cycled. These fixtures model
the RTSP challenge the C110 actually sends (Basic and Digest, realm
"TP-LINK IP-Camera") with synthetic credentials only.
"""

from __future__ import annotations

import base64
import hashlib
import re
import socket
import threading
import time

import pytest

from procuremate_agent.cameras.rtsp_login import LoginCheck, check_rtsp_login

REALM = "TP-LINK IP-Camera"
NONCE = "c0ffee1234"


_FIELD = re.compile(r'(\w+)=(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))')


def _md5(value: str) -> str:
    return hashlib.md5(value.encode()).hexdigest()  # noqa: S324 — RTSP Digest is MD5


def _quoted(value: str) -> str:
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'


class FakeRtspServer:
    """Answers DESCRIBE like a camera; records every Authorization it receives."""

    def __init__(
        self,
        *,
        username: str = "camera-user",
        password: str = "camera-pass",
        schemes: tuple[str, ...] = ("Basic", "Digest"),
        require_auth: bool = True,
        status_for_path: dict[str, int] | None = None,
        close_after_challenge: bool = False,
        silent: bool = False,
        stale_nonce: bool = False,
        realm: str = REALM,
        qop: str | None = None,
        auth_reply_delay: float = 0.0,
        challenge_body: bytes = b"",
        unusable_digest_first: bool = False,
    ) -> None:
        self.username = username
        self.password = password
        self.schemes = schemes
        self.require_auth = require_auth
        self.status_for_path = status_for_path or {}
        self.close_after_challenge = close_after_challenge
        self.silent = silent
        self.stale_nonce = stale_nonce
        self.realm = realm
        self.qop = qop
        self.auth_reply_delay = auth_reply_delay
        self.challenge_body = challenge_body
        self.unusable_digest_first = unusable_digest_first
        self.authorizations: list[str] = []
        self.connections = 0
        self._sock = socket.socket()
        self._sock.bind(("127.0.0.1", 0))
        self._sock.listen(8)
        self.port = self._sock.getsockname()[1]
        threading.Thread(target=self._accept, daemon=True).start()

    def close(self) -> None:
        self._sock.close()

    def _accept(self) -> None:
        while True:
            try:
                conn, _ = self._sock.accept()
            except OSError:
                return
            self.connections += 1
            # Only the first connection hangs up after its challenge.
            hang_up = self.close_after_challenge and self.connections == 1
            threading.Thread(target=self._serve, args=(conn, hang_up), daemon=True).start()

    def _valid(self, header: str, uri: str) -> bool:
        if header.startswith("Basic "):
            expected = base64.b64encode(f"{self.username}:{self.password}".encode()).decode()
            return header == f"Basic {expected}"
        if header.startswith("Digest "):
            fields = {
                key: bare or re.sub(r"\\(.)", r"\1", quoted)
                for key, quoted, bare in _FIELD.findall(header[len("Digest ") :])
            }
            ha1 = _md5(f"{self.username}:{self.realm}:{self.password}")
            ha2 = _md5(f"DESCRIBE:{uri}")
            if self.qop is not None:
                if fields.get("qop") not in [q.strip() for q in self.qop.split(",")]:
                    return False
                expected = _md5(
                    f"{ha1}:{NONCE}:{fields.get('nc')}:{fields.get('cnonce')}:{fields['qop']}:{ha2}"
                )
            else:
                expected = _md5(f"{ha1}:{NONCE}:{ha2}")
            return (
                fields.get("username") == self.username
                and fields.get("realm") == self.realm
                and fields.get("uri") == uri
                and fields.get("response") == expected
            )
        return False

    def _serve(self, conn: socket.socket, hang_up_after_challenge: bool = False) -> None:
        with conn:
            if self.silent:
                threading.Event().wait(5)
                return
            buffer = b""
            while True:
                try:
                    chunk = conn.recv(4096)
                except OSError:
                    return
                if not chunk:
                    return
                buffer += chunk
                while b"\r\n\r\n" in buffer:
                    request, buffer = buffer.split(b"\r\n\r\n", 1)
                    lines = request.decode().split("\r\n")
                    _method, uri, _version = lines[0].split(" ")
                    headers = dict(line.split(": ", 1) for line in lines[1:] if ": " in line)
                    cseq = headers.get("CSeq", "1")
                    auth = headers.get("Authorization")
                    path = "/" + uri.split("/", 3)[3] if uri.count("/") >= 3 else "/"
                    if auth is not None:
                        self.authorizations.append(auth)
                        if self.auth_reply_delay:
                            time.sleep(self.auth_reply_delay)
                    if path in self.status_for_path:
                        status = self.status_for_path[path]
                        reason = "Not Found" if status == 404 else "Error"
                        conn.sendall(f"RTSP/1.0 {status} {reason}\r\nCSeq: {cseq}\r\n\r\n".encode())
                        continue
                    if not self.require_auth or (auth is not None and self._valid(auth, uri)):
                        conn.sendall(
                            f"RTSP/1.0 200 OK\r\nCSeq: {cseq}\r\nContent-Length: 0\r\n\r\n".encode()
                        )
                        continue
                    stale = ", stale=true" if self.stale_nonce and auth is not None else ""
                    qop = f", qop={_quoted(self.qop)}" if self.qop is not None else ""
                    realm = _quoted(self.realm)
                    challenge = "".join(
                        f"WWW-Authenticate: Basic realm={realm}\r\n"
                        if scheme == "Basic"
                        else f'WWW-Authenticate: Digest realm={realm}, nonce="{NONCE}"'
                        f"{qop}{stale}\r\n"
                        for scheme in self.schemes
                    )
                    if self.unusable_digest_first:
                        challenge = (
                            f'WWW-Authenticate: Digest realm={realm}, nonce="other", '
                            "algorithm=SHA-256\r\n" + challenge
                        )
                    conn.sendall(
                        f"RTSP/1.0 401 Unauthorized\r\nCSeq: {cseq}\r\n{challenge}\r\n".encode()
                        + self.challenge_body
                    )
                    if hang_up_after_challenge and auth is None:
                        return


@pytest.fixture
def server_factory():
    servers: list[FakeRtspServer] = []

    def make(**kwargs) -> FakeRtspServer:
        server = FakeRtspServer(**kwargs)
        servers.append(server)
        return server

    yield make
    for server in servers:
        server.close()


def _check(server: FakeRtspServer, username: str, password: str, path: str = "/stream1"):
    return check_rtsp_login("127.0.0.1", server.port, username, password, path, timeout=2.0)


def test_accepts_the_correct_login_with_digest(server_factory) -> None:
    server = server_factory()
    assert _check(server, "camera-user", "camera-pass") is LoginCheck.ACCEPTED
    assert server.authorizations and server.authorizations[-1].startswith("Digest ")


def test_rejects_a_wrong_password_after_exactly_one_login_attempt(server_factory) -> None:
    server = server_factory()
    assert _check(server, "camera-user", "typo-pass") is LoginCheck.REJECTED
    assert len(server.authorizations) == 1


def test_preview_stops_reconnecting_after_one_real_rtsp_login_rejection(server_factory) -> None:
    from types import SimpleNamespace

    from procuremate_agent.bridge.preview import FrameGrabber

    server = server_factory(password="new-password")
    captures: list[str] = []
    released: list[bool] = []
    frames: list[bytes] = []
    unavailable: list[bool] = []
    reads = iter(((True, object()), (False, None)))

    def capture(reference):
        captures.append(reference)
        return SimpleNamespace(
            isOpened=lambda: True,
            read=lambda: next(reads),
            release=lambda: released.append(True),
        )

    count = FrameGrabber(
        f"rtsp://camera-user:old-password@127.0.0.1:{server.port}/stream2",
        frames.append,
        capture_factory=capture,
        encode_jpeg=lambda _frame: b"jpeg",
        sleep=lambda _seconds: None,
        on_unavailable=lambda: unavailable.append(True),
    ).run()

    assert count == 1
    assert frames == [b"jpeg"]
    assert released == [True]
    assert unavailable == [True]
    assert len(captures) == 1
    assert len(server.authorizations) == 1


def test_a_stale_digest_nonce_is_not_mistaken_for_a_wrong_password(server_factory) -> None:
    # A false "rejected" would block a correct login or mark a working camera
    # as needing a new one; an expired nonce says nothing about the password.
    server = server_factory(schemes=("Digest",), stale_nonce=True, password="other-pass")
    assert _check(server, "camera-user", "camera-pass") is LoginCheck.UNKNOWN


def test_uses_basic_when_the_camera_offers_only_basic(server_factory) -> None:
    server = server_factory(schemes=("Basic",))
    assert _check(server, "camera-user", "camera-pass") is LoginCheck.ACCEPTED
    assert server.authorizations[-1].startswith("Basic ")
    assert _check(server, "camera-user", "typo-pass") is LoginCheck.REJECTED


def test_reconnects_when_the_camera_closes_after_its_challenge(server_factory) -> None:
    server = server_factory(close_after_challenge=True)
    assert _check(server, "camera-user", "camera-pass") is LoginCheck.ACCEPTED
    assert server.connections == 2
    assert len(server.authorizations) == 1


@pytest.mark.parametrize("failure", ["send", "recv", "partial", "twice"])
def test_aborted_challenge_connection_retries_only_without_an_answer_and_at_most_once(
    monkeypatch: pytest.MonkeyPatch, failure: str
) -> None:
    challenge = b'RTSP/1.0 401 Unauthorized\r\nWWW-Authenticate: Basic realm="camera"\r\n\r\n'

    class ScriptedSocket:
        def __init__(self, responses, *, abort_send=False):
            self.responses = iter(responses)
            self.abort_send = abort_send
            self.requests: list[bytes] = []
            self.closed = False

        def settimeout(self, _timeout):
            pass

        def sendall(self, data):
            self.requests.append(data)
            if self.abort_send and len(self.requests) == 2:
                raise ConnectionAbortedError(10053, "connection aborted")

        def recv(self, _size):
            answer = next(self.responses)
            if isinstance(answer, Exception):
                raise answer
            return answer

        def close(self):
            self.closed = True

    responses = [challenge]
    if failure == "partial":
        responses.append(b"RTSP/1.0 4")
    first = ScriptedSocket(
        [*responses, ConnectionAbortedError(10053, "connection aborted")],
        abort_send=failure == "send",
    )
    second = ScriptedSocket(
        [
            challenge,
            ConnectionAbortedError(10053, "connection aborted")
            if failure == "twice"
            else b"RTSP/1.0 200 OK\r\n\r\n",
        ]
    )
    sockets = iter([first, second])
    connected = []

    def connect(*_args, **_kwargs):
        connection = next(sockets)  # A third connection must fail this test.
        connected.append(connection)
        return connection

    monkeypatch.setattr(socket, "create_connection", connect)
    verdict = check_rtsp_login("127.0.0.1", 554, "camera-user", "camera-pass", "/stream1")
    assert verdict is (
        LoginCheck.UNKNOWN if failure in {"partial", "twice"} else LoginCheck.ACCEPTED
    )
    assert len(connected) == (1 if failure == "partial" else 2)
    assert all(connection.closed for connection in connected)
    assert sum(b"Authorization:" in request for sock in connected for request in sock.requests) == (
        1 if failure == "partial" else 2
    )


def test_a_camera_without_login_is_accepted_without_sending_credentials(server_factory) -> None:
    server = server_factory(require_auth=False)
    assert _check(server, "camera-user", "anything") is LoginCheck.ACCEPTED
    assert server.authorizations == []


@pytest.mark.parametrize("status", [404, 500])
def test_non_login_answers_are_unknown_so_callers_keep_their_existing_probe(
    server_factory, status: int
) -> None:
    server = server_factory(status_for_path={"/stream1": status})
    assert _check(server, "camera-user", "camera-pass") is LoginCheck.UNKNOWN


def test_network_silence_and_refusal_are_unknown(server_factory) -> None:
    silent = server_factory(silent=True)
    assert (
        check_rtsp_login("127.0.0.1", silent.port, "u", "p", "/stream1", timeout=0.3)
        is LoginCheck.UNKNOWN
    )
    closed = socket.socket()
    closed.bind(("127.0.0.1", 0))
    port = closed.getsockname()[1]
    closed.close()
    assert check_rtsp_login("127.0.0.1", port, "u", "p", "/stream1", timeout=0.3) is (
        LoginCheck.UNKNOWN
    )


def test_a_slow_answer_to_a_login_never_makes_the_check_send_it_again(server_factory) -> None:
    # The camera may already have counted the refused login. Re-sending it on a
    # fresh connection doubled the attempts the check exists to avoid.
    server = server_factory(auth_reply_delay=1.0)
    verdict = check_rtsp_login(
        "127.0.0.1", server.port, "camera-user", "typo-pass", "/stream1", timeout=0.3
    )
    assert verdict is LoginCheck.UNKNOWN
    assert len(server.authorizations) == 1


def test_an_unparseable_answer_to_a_login_never_makes_the_check_send_it_again(
    server_factory,
) -> None:
    # A 401 body without Content-Length leaves bytes that break the next reply.
    server = server_factory(challenge_body=b"<html>401</html>")
    assert _check(server, "camera-user", "typo-pass") is LoginCheck.UNKNOWN
    assert len(server.authorizations) == 1


def test_digest_hashes_the_exact_realm_bytes_the_camera_sent(server_factory) -> None:
    # A correct login must never read as refused: that would lock setup out.
    server = server_factory(schemes=("Digest",), realm="Überwachungskamera")
    assert _check(server, "camera-user", "camera-pass") is LoginCheck.ACCEPTED
    assert _check(server, "camera-user", "typo-pass") is LoginCheck.REJECTED


def test_digest_unescapes_a_quoted_realm(server_factory) -> None:
    server = server_factory(schemes=("Digest",), realm='Cam "A" \\ 1')
    assert _check(server, "camera-user", "camera-pass") is LoginCheck.ACCEPTED


def test_digest_answers_a_qop_auth_challenge(server_factory) -> None:
    server = server_factory(schemes=("Digest",), qop="auth")
    assert _check(server, "camera-user", "camera-pass") is LoginCheck.ACCEPTED
    assert _check(server, "camera-user", "typo-pass") is LoginCheck.REJECTED


def test_a_digest_it_cannot_compute_is_unknown_and_sends_no_login(server_factory) -> None:
    server = server_factory(schemes=("Digest",), qop="auth-int")
    assert _check(server, "camera-user", "camera-pass") is LoginCheck.UNKNOWN
    assert server.authorizations == []


def test_prefers_an_md5_digest_offered_after_one_it_cannot_compute(server_factory) -> None:
    server = server_factory(schemes=("Digest",), unusable_digest_first=True)
    assert _check(server, "camera-user", "camera-pass") is LoginCheck.ACCEPTED

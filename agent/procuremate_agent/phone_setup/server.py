"""Bounded HTTPS shell for phone setup; never exposes the Desktop bridge."""

from __future__ import annotations

import json
import socket
import ssl
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, HTTPServer
from socketserver import ThreadingMixIn
from typing import Any

from procuremate_agent.phone_setup.tls import TLSIdentity, private_ipv4

MAX_BODY = 8192
MAX_REPLY = 2 * 1024 * 1024
_PATHS = frozenset(
    {
        "/authorize",
        "/cameras",
        "/scan",
        "/credentials",
        "/preview",
        "/prepare",
        "/close",
    }
)


@dataclass(frozen=True)
class SetupReply:
    status: int
    body: bytes
    content_type: str = "application/json"

    @classmethod
    def json(cls, status: int, value: dict[str, Any]) -> SetupReply:
        return cls(status, json.dumps(value, allow_nan=False, separators=(",", ":")).encode())


Dispatch = Callable[[str, dict[str, Any], str | None], SetupReply]


class _BoundedServer(ThreadingMixIn, HTTPServer):
    daemon_threads = True
    block_on_close = False
    request_queue_size = 4
    allow_reuse_address = False

    def __init__(
        self, address: tuple[str, int], handler: type[BaseHTTPRequestHandler], identity: TLSIdentity
    ) -> None:
        self.identity = identity
        self.slots = threading.BoundedSemaphore(4)
        self.active: set[socket.socket] = set()
        self.active_lock = threading.Lock()
        self.closed = threading.Event()
        super().__init__(address, handler)

    def process_request(
        self, request: socket.socket | tuple[bytes, socket.socket], client_address: Any
    ) -> None:
        assert isinstance(request, socket.socket)
        if self.closed.is_set() or not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        with self.active_lock:
            self.active.add(request)
        try:
            super().process_request(request, client_address)
        except Exception:
            with self.active_lock:
                self.active.discard(request)
            self.slots.release()
            self.shutdown_request(request)

    def process_request_thread(
        self, request: socket.socket | tuple[bytes, socket.socket], client_address: Any
    ) -> None:
        assert isinstance(request, socket.socket)
        tls: ssl.SSLSocket | None = None
        try:
            request.settimeout(5)
            # Handshake belongs to a bounded worker, never the accept loop.
            tls = self.identity.context.wrap_socket(
                request, server_side=True, do_handshake_on_connect=False
            )
            with self.active_lock:
                self.active.discard(request)
                if self.closed.is_set():
                    return
                self.active.add(tls)
            tls.do_handshake()
            self.finish_request(tls, client_address)
        except (OSError, ValueError):
            pass
        finally:
            with self.active_lock:
                self.active.discard(request)
                if tls is not None:
                    self.active.discard(tls)
            self.shutdown_request(tls or request)
            self.slots.release()

    def handle_error(self, request: Any, client_address: Any) -> None:
        # Socket failures must never emit HTTP bodies or credentials in traces.
        pass

    def close_connections(self) -> None:
        self.closed.set()
        with self.active_lock:
            for connection in self.active:
                try:
                    connection.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass


class PhoneSetupServer:
    def __init__(
        self,
        address: str,
        identity: TLSIdentity,
        dispatch: Dispatch,
        *,
        _test_bind: str | None = None,
    ) -> None:
        if not private_ipv4(address) or _test_bind not in {None, "127.0.0.1"}:
            raise ValueError("phone setup requires one private interface")
        self.identity = identity
        owner = self

        class Handler(BaseHTTPRequestHandler):
            server_version = "ProcureMate"
            sys_version = ""

            def log_message(self, format: str, *args: Any) -> None:
                pass

            def send_error(
                self, code: int, message: str | None = None, explain: str | None = None
            ) -> None:
                self.reply(SetupReply.json(code, {"error": "invalid_request"}))

            def reply(self, response: SetupReply) -> None:
                if len(response.body) > MAX_REPLY or response.content_type not in {
                    "application/json",
                    "image/jpeg",
                }:
                    response = SetupReply.json(503, {"error": "response_unavailable"})
                self.close_connection = True
                self.send_response(response.status)
                self.send_header("Content-Type", response.content_type)
                self.send_header("Content-Length", str(len(response.body)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(response.body)

            def do_GET(self) -> None:  # noqa: N802
                self.send_error(405)

            def do_POST(self) -> None:  # noqa: N802
                if self.headers.get_all("Host") != [owner.host_header] or any(
                    name in self.headers
                    for name in ("Origin", "Authorization", "Transfer-Encoding", "Expect")
                ):
                    self.send_error(403)
                    return
                if self.path not in _PATHS:
                    self.send_error(404)
                    return
                if time.time() >= identity.expires_at or owner._server.closed.is_set():
                    self.reply(SetupReply.json(410, {"error": "setup_expired"}))
                    return
                lengths = self.headers.get_all("Content-Length", [])
                if len(lengths) != 1 or not lengths[0].isdigit():
                    self.send_error(411)
                    return
                length = int(lengths[0])
                if length > MAX_BODY:
                    self.send_error(413)
                    return
                if self.headers.get_content_type() != "application/json":
                    self.send_error(415)
                    return
                try:
                    body = json.loads(self.rfile.read(length))
                    if not isinstance(body, dict):
                        raise ValueError("object required")
                except (ValueError, RecursionError):
                    self.send_error(422)
                    return
                tokens = self.headers.get_all("X-ProcureMate-Setup", [])
                if len(tokens) > 1:
                    self.send_error(403)
                    return
                try:
                    response = dispatch(self.path, body, tokens[0] if tokens else None)
                except Exception:  # noqa: BLE001 — errors may include local credentials
                    response = SetupReply.json(503, {"error": "setup_unavailable"})
                if time.time() >= identity.expires_at or owner._server.closed.is_set():
                    response = SetupReply.json(410, {"error": "setup_expired"})
                self.reply(response)

        self._server = _BoundedServer((_test_bind or address, 0), Handler, identity)
        self.port = int(self._server.server_address[1])
        self.host_header = f"{address}:{self.port}"
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        if self._thread is not None:
            return
        self._thread = threading.Thread(
            target=self._server.serve_forever,
            kwargs={"poll_interval": 0.1},
            name="phone-setup-tls",
            daemon=True,
        )
        self._thread.start()

    def close(self) -> None:
        self._server.close_connections()
        if self._thread is not None:
            self._server.shutdown()
            self._thread.join(timeout=2)
        self._server.server_close()

"""Run on a Mac with Xcode and the agent's Python dependencies, without a camera.

Pass --address with this Mac's private IPv4 interface. Two synthetic TLS servers
exist only during the test. No installed Helper, credential store, camera, cloud
session, or inventory is accessed. No ATS exception is needed by the test client.
"""

from __future__ import annotations

import argparse
import http.server
import json
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--address", required=True)
    address: str = parser.parse_args().address
    module = Path(__file__).resolve().parents[2]
    repo = module.parents[3]
    sys.path.insert(0, str(repo / "agent"))
    from procuremate_agent.phone_setup.tls import create_identity, private_ipv4

    if not private_ipv4(address):
        parser.error("--address must be this Mac's private IPv4 interface")
    observations: list[str] = []
    servers: list[http.server.ThreadingHTTPServer] = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            assert length == 2 and self.rfile.read(length) == b"{}"
            assert not any(
                name in self.headers for name in ("Authorization", "Cookie", "Origin")
            )
            observations.append(self.path)
            if self.path == "/scan":
                self.send_response(302)
                self.send_header(
                    "Location",
                    f"https://{address}:{self.server.server_port}/unexpected",
                )
                body = b"{}"
            elif self.path == "/cameras":
                self.send_response(200)
                body = b'{"ok":true,"synthetic":true}'
            else:
                raise AssertionError("Unexpected request or redirect follow")
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args: object) -> None:
            pass

    try:
        with tempfile.TemporaryDirectory(prefix="pm-native-tls-") as folder:
            executable = Path(folder) / "handshake-client"
            subprocess.run(
                [
                    "xcrun",
                    "swiftc",
                    "-parse-as-library",
                    "-o",
                    str(executable),
                    str(module / "ios/Core/PinnedSetupTransport.swift"),
                    str(module / "tests/integration/handshake-client.swift"),
                ],
                check=True,
                timeout=120,
            )
            expires = time.time() + 120

            def server(cert_address: str) -> tuple[int, str]:
                identity = create_identity(cert_address, expires)
                instance = http.server.ThreadingHTTPServer((address, 0), Handler)
                instance.socket = identity.context.wrap_socket(
                    instance.socket, server_side=True
                )
                servers.append(instance)
                threading.Thread(target=instance.serve_forever, daemon=True).start()
                return instance.server_port, identity.certificate_sha256

            port, fingerprint = server(address)
            other = (
                "192.168.254.253" if address != "192.168.254.253" else "10.254.253.252"
            )
            wrong_port, wrong_fingerprint = server(other)
            config = Path(folder) / "fixture.json"
            config.write_text(
                json.dumps(
                    {
                        "address": address,
                        "port": port,
                        "fingerprint": fingerprint,
                        "expiresAt": expires,
                        "wrongSANPort": wrong_port,
                        "wrongSANFingerprint": wrong_fingerprint,
                    }
                )
            )
            subprocess.run([str(executable), str(config)], check=True, timeout=60)
            assert observations == ["/cameras", "/scan"], observations
            print(
                "PASS only expected requests reached server; no auth/cookie/origin headers"
            )
    finally:
        for instance in servers:
            instance.shutdown()
            instance.server_close()
        print("Synthetic TLS listeners closed; camera and installed Helper untouched")


if __name__ == "__main__":
    main()

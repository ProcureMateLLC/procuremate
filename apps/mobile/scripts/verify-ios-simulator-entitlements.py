#!/usr/bin/env python3
"""Check Xcode's simulator entitlements embedded in every Mach-O slice.

Simulator entitlements are in __TEXT,__entitlements, distinct from the signed
entitlements reported by codesign. Distribution signing is verified elsewhere.
"""
import plistlib
import struct
import sys
from pathlib import Path


def check_slice(data: bytes, expected: str) -> None:
    if len(data) < 32 or data[:4] != b"\xcf\xfa\xed\xfe":
        raise ValueError("Expected a 64-bit little-endian simulator executable")
    command_count, command_bytes = struct.unpack_from("<II", data, 16)
    commands_end = 32 + command_bytes
    if commands_end > len(data):
        raise ValueError("Truncated load commands")
    position = 32
    found = 0
    for _ in range(command_count):
        if position + 8 > commands_end:
            raise ValueError("Truncated load command")
        command, size = struct.unpack_from("<II", data, position)
        if size < 8 or position + size > commands_end:
            raise ValueError("Invalid load command size")
        if command == 0x19:  # LC_SEGMENT_64
            if size < 72:
                raise ValueError("Truncated segment")
            section_count = struct.unpack_from("<I", data, position + 64)[0]
            if 72 + section_count * 80 > size:
                raise ValueError("Truncated sections")
            for index in range(section_count):
                section = position + 72 + index * 80
                name = data[section:section + 16].rstrip(b"\0")
                segment = data[section + 16:section + 32].rstrip(b"\0")
                if name == b"__entitlements" and segment == b"__TEXT":
                    length = struct.unpack_from("<Q", data, section + 40)[0]
                    offset = struct.unpack_from("<I", data, section + 48)[0]
                    if not length or offset < commands_end or offset + length > len(data):
                        raise ValueError("Invalid simulator entitlement section")
                    entitlements = plistlib.loads(data[offset:offset + length].rstrip(b"\0"))
                    if entitlements.get("application-identifier") != expected:
                        raise ValueError("Simulator Keychain application identity mismatch")
                    found += 1
        position += size
    if found != 1:
        raise ValueError("Expected exactly one simulator entitlement section per slice")


def verify(data: bytes, expected: str) -> None:
    if data[:4] in (b"\xca\xfe\xba\xbe", b"\xca\xfe\xba\xbf"):
        if len(data) < 8:
            raise ValueError("Truncated universal header")
        count = struct.unpack_from(">I", data, 4)[0]
        wide = data[:4] == b"\xca\xfe\xba\xbf"
        size = 32 if wide else 20
        if not count or count > 16 or 8 + count * size > len(data):
            raise ValueError("Invalid universal architecture count")
        for index in range(count):
            offset, length = struct.unpack_from(">QQ" if wide else ">II", data, 8 + index * size + 8)
            if offset < 8 + count * size or offset + length > len(data):
                raise ValueError("Invalid universal slice bounds")
            check_slice(data[offset:offset + length], expected)
    else:
        check_slice(data, expected)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("usage: verify-ios-simulator-entitlements.py <executable> <application-id>")
    try:
        verify(Path(sys.argv[1]).read_bytes(), sys.argv[2])
    except (ValueError, OSError, struct.error, plistlib.InvalidFileException):
        raise SystemExit("Simulator executable is missing valid Keychain application identity entitlements")
    print("Simulator Keychain application identity verified.")

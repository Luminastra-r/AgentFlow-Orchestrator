#!/usr/bin/env python3
"""DPAPI-sealed secret storage for the untrusted Worker account password.

The seal is bound to the *Operator* Windows profile (CurrentUser scope), so a
copied file cannot be opened by AgentFlowWorker or any other local account.
Plaintext is only ever held in process memory; it is never written to disk and
never passed on a command line.

Commands
  generate <out-file>   create a fresh 32-char password, seal it, print plaintext to stdout once
  seal <out-file>       read plaintext from stdin, seal it, print OK
  verify <in-file>      open the sealed file and print only its length (no plaintext)
"""
from __future__ import annotations

import base64
import ctypes
import os
import secrets
import string
import sys
from ctypes import wintypes

CRYPTPROTECT_UI_FORBIDDEN = 0x1


class DATA_BLOB(ctypes.Structure):
    _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_ubyte))]


_crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
_kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

_crypt32.CryptProtectData.argtypes = [
    ctypes.POINTER(DATA_BLOB), wintypes.LPCWSTR, ctypes.POINTER(DATA_BLOB),
    ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(DATA_BLOB),
]
_crypt32.CryptProtectData.restype = wintypes.BOOL
_crypt32.CryptUnprotectData.argtypes = [
    ctypes.POINTER(DATA_BLOB), ctypes.POINTER(ctypes.c_wchar_p), ctypes.POINTER(DATA_BLOB),
    ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(DATA_BLOB),
]
_crypt32.CryptUnprotectData.restype = wintypes.BOOL
_kernel32.LocalFree.argtypes = [ctypes.c_void_p]


def _blob(payload: bytes) -> tuple[DATA_BLOB, object]:
    buf = (ctypes.c_ubyte * len(payload)).from_buffer_copy(payload)
    return DATA_BLOB(len(payload), buf), buf


def seal(plaintext: bytes) -> str:
    blob_in, _keep = _blob(plaintext)
    blob_out = DATA_BLOB()
    ok = _crypt32.CryptProtectData(
        ctypes.byref(blob_in), "agentflow-worker-credential", None,
        None, None, CRYPTPROTECT_UI_FORBIDDEN, ctypes.byref(blob_out),
    )
    if not ok:
        raise OSError(ctypes.get_last_error(), "CryptProtectData failed")
    try:
        raw = ctypes.string_at(blob_out.pbData, blob_out.cbData)
    finally:
        _kernel32.LocalFree(blob_out.pbData)
    return base64.b64encode(raw).decode("ascii")


def open_sealed(payload_b64: str) -> bytes:
    raw = base64.b64decode(payload_b64)
    blob_in, _keep = _blob(raw)
    blob_out = DATA_BLOB()
    ok = _crypt32.CryptUnprotectData(
        ctypes.byref(blob_in), None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN, ctypes.byref(blob_out),
    )
    if not ok:
        raise OSError(ctypes.get_last_error(), "CryptUnprotectData failed (not this operator profile?)")
    try:
        return ctypes.string_at(blob_out.pbData, blob_out.cbData)
    finally:
        _kernel32.LocalFree(blob_out.pbData)


def _write_atomic(path: str, text: str) -> None:
    directory = os.path.dirname(os.path.abspath(path))
    os.makedirs(directory, exist_ok=True)
    temporary = f"{path}.{os.getpid()}.tmp"
    with open(temporary, "w", encoding="ascii", newline="\n") as handle:
        handle.write(text.strip() + "\n")
    os.replace(temporary, path)


def _alphabet() -> str:
    # Exclude characters that Windows password filters commonly reject and that
    # are easy to mangle when a human debugs the account interactively.
    return string.ascii_letters + string.digits + "!@#$%^&*()-_=+[]{}:,.?"


def main(argv: list[str]) -> int:
    if len(argv) < 3:
        print(__doc__, file=sys.stderr)
        return 2
    command, target = argv[1], argv[2]
    if command == "generate":
        password = "".join(secrets.choice(_alphabet()) for _ in range(32))
        _write_atomic(target, seal(password.encode("utf-8")))
        sys.stdout.write(password)
        sys.stdout.flush()
        return 0
    if command == "seal":
        plaintext = sys.stdin.buffer.read().strip()
        if len(plaintext) < 12:
            print("SECRET_TOO_SHORT", file=sys.stderr)
            return 2
        _write_atomic(target, seal(plaintext))
        print("OK")
        return 0
    if command == "verify":
        try:
            with open(target, "r", encoding="ascii") as handle:
                secret = open_sealed(handle.read())
        except Exception as error:  # noqa: BLE001 - verification must never leak the value
            print(f"SEALED_SECRET_UNREADABLE {type(error).__name__}", file=sys.stderr)
            return 1
        print(f"SEALED_SECRET_OK length={len(secret)}")
        return 0
    if command == "open":
        # Used by the trusted operator CLI to obtain the HMAC key. Output is
        # base64 so no locale or newline translation can corrupt it; the key only
        # ever lives in the calling process memory.
        try:
            with open(target, "r", encoding="ascii") as handle:
                secret = open_sealed(handle.read())
        except Exception as error:  # noqa: BLE001 - never echo the value on failure
            print(f"SEALED_SECRET_UNREADABLE {type(error).__name__}", file=sys.stderr)
            return 1
        sys.stdout.write(base64.b64encode(secret).decode("ascii"))
        sys.stdout.flush()
        return 0
    print(f"unknown command: {command}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))

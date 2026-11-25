#!/usr/bin/env python3
"""Start one process as a *different* Windows security principal.

This is the only component that ever holds the Worker account password in
plaintext. It decrypts the DPAPI-sealed secret in its own memory, calls
CreateProcessWithLogonW and returns the new pid. It never writes the password
anywhere and never passes it on a command line.

The child does not inherit Host handles (CreateProcessWithLogonW cannot do
that). Instead the child connects back to a loopback listener the Host opened,
which is what keeps the ACP stdio channel working across principals.

Usage:
  python worker-launch.py --job <job.json>

job.json:
  { "user": "...", "domain": null, "secretFile": "...", "cwd": "...",
    "executable": "C:\\...\\node.exe", "arguments": ["C:\\...\\bootstrap.mjs", "..."],
    "environment": { "KEY": "value" }, "logonFlags": 1, "waitMs": 0 }
"""
from __future__ import annotations

import base64
import ctypes
import json
import os
import sys
from ctypes import wintypes

CREATE_UNICODE_ENVIRONMENT = 0x00000400
CREATE_NO_WINDOW = 0x08000000
LOGON_WITH_PROFILE = 0x00000001
LOGON_NETCREDENTIALS_ONLY = 0x00000002


class DATA_BLOB(ctypes.Structure):
    _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_ubyte))]


class STARTUPINFO(ctypes.Structure):
    _fields_ = [
        ("cb", wintypes.DWORD), ("lpReserved", wintypes.LPWSTR), ("lpDesktop", wintypes.LPWSTR),
        ("lpTitle", wintypes.LPWSTR), ("dwX", wintypes.DWORD), ("dwY", wintypes.DWORD),
        ("dwXSize", wintypes.DWORD), ("dwYSize", wintypes.DWORD), ("dwXCountChars", wintypes.DWORD),
        ("dwYCountChars", wintypes.DWORD), ("dwFillAttribute", wintypes.DWORD), ("dwFlags", wintypes.DWORD),
        ("wShowWindow", wintypes.WORD), ("cbReserved2", wintypes.WORD),
        ("lpReserved2", ctypes.POINTER(ctypes.c_ubyte)),
        ("hStdInput", wintypes.HANDLE), ("hStdOutput", wintypes.HANDLE), ("hStdError", wintypes.HANDLE),
    ]


class PROCESS_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("hProcess", wintypes.HANDLE), ("hThread", wintypes.HANDLE),
        ("dwProcessId", wintypes.DWORD), ("dwThreadId", wintypes.DWORD),
    ]


_crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
_kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
_advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)

_crypt32.CryptUnprotectData.argtypes = [
    ctypes.POINTER(DATA_BLOB), ctypes.POINTER(ctypes.c_wchar_p), ctypes.POINTER(DATA_BLOB),
    ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(DATA_BLOB),
]
_crypt32.CryptUnprotectData.restype = wintypes.BOOL
_kernel32.LocalFree.argtypes = [ctypes.c_void_p]
_kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
_advapi32.CreateProcessWithLogonW.argtypes = [
    wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
    wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD, ctypes.c_void_p,
    wintypes.LPCWSTR, ctypes.POINTER(STARTUPINFO), ctypes.POINTER(PROCESS_INFORMATION),
]
_advapi32.CreateProcessWithLogonW.restype = wintypes.BOOL


def open_sealed(sealed_b64: str) -> str:
    raw = base64.b64decode(sealed_b64)
    buf = (ctypes.c_ubyte * len(raw)).from_buffer_copy(raw)
    blob_in = DATA_BLOB(len(raw), buf)
    blob_out = DATA_BLOB()
    ok = _crypt32.CryptUnprotectData(
        ctypes.byref(blob_in), None, None, None, None, 0x1, ctypes.byref(blob_out),
    )
    if not ok:
        raise OSError(ctypes.get_last_error(), "CryptUnprotectData failed for the worker credential")
    try:
        payload = ctypes.string_at(blob_out.pbData, blob_out.cbData)
    finally:
        _kernel32.LocalFree(blob_out.pbData)
    return payload.decode("utf-8", "strict")


def environment_block(values: dict[str, str]) -> ctypes.Array:
    """Create a sorted, double-NUL-terminated UTF-16 environment block."""
    entries = [f"{key}={value}" for key, value in sorted(values.items()) if "\x00" not in key + value]
    text = "\x00".join(entries) + "\x00\x00"
    return ctypes.create_unicode_buffer(text, len(text) + 1)


def quote(argument: str) -> str:
    if argument == "":
        return '""'
    if not any(character in argument for character in ' \t"'):
        return argument
    out = ['"']
    backslashes = 0
    for character in argument:
        if character == "\\":
            backslashes += 1
            continue
        if character == '"':
            out.append("\\" * (backslashes * 2 + 1))
            out.append('"')
        else:
            out.append("\\" * backslashes)
            out.append(character)
        backslashes = 0
    out.append("\\" * (backslashes * 2))
    out.append('"')
    return "".join(out)


def main(argv: list[str]) -> int:
    if len(argv) < 3 or argv[1] != "--job":
        print(__doc__, file=sys.stderr)
        return 2
    with open(argv[2], "r", encoding="utf-8") as handle:
        job = json.load(handle)

    user = str(job["user"])
    domain = job.get("domain") or None
    with open(job["secretFile"], "r", encoding="ascii") as handle:
        password = open_sealed(handle.read())

    executable = str(job["executable"])
    arguments = [str(item) for item in job.get("arguments") or []]
    command_line = ctypes.create_unicode_buffer(
        " ".join(quote(item) for item in [executable, *arguments])
    )
    cwd = str(job["cwd"])
    env_values = {str(k): str(v) for k, v in (job.get("environment") or {}).items()}
    env_block = environment_block(env_values) if env_values else None
    flags = int(job.get("logonFlags", LOGON_WITH_PROFILE)) | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW

    startup = STARTUPINFO()
    startup.cb = ctypes.sizeof(STARTUPINFO)
    info = PROCESS_INFORMATION()
    ok = _advapi32.CreateProcessWithLogonW(
        user, domain, password, int(job.get("logonFlags", LOGON_WITH_PROFILE)),
        executable, command_line, flags,
        ctypes.cast(env_block, ctypes.c_void_p) if env_block is not None else None,
        cwd, ctypes.byref(startup), ctypes.byref(info),
    )
    if not ok:
        code = ctypes.get_last_error()
        print(json.dumps({"ok": False, "win32Error": code, "message": ctypes.FormatError(code).strip()}))
        return 1

    wait_ms = int(job.get("waitMs", 0))
    if wait_ms > 0:
        _kernel32.WaitForSingleObject(info.hProcess, wait_ms)
    _kernel32.CloseHandle(info.hThread)
    _kernel32.CloseHandle(info.hProcess)
    print(json.dumps({"ok": True, "pid": info.dwProcessId, "user": user}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))

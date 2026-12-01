"""Native credential and TLS trust adapters for the executable OAuth journey."""

from __future__ import annotations

import atexit
import ctypes
import json
import os
from pathlib import Path
import subprocess
from typing import Any

from cryptography import x509
from cryptography.hazmat.primitives import hashes


class Credential(ctypes.Structure):
    _fields_ = [
        ("flags", ctypes.c_uint32), ("type", ctypes.c_uint32),
        ("target", ctypes.c_wchar_p), ("comment", ctypes.c_wchar_p),
        ("written", ctypes.c_uint64), ("blob_size", ctypes.c_uint32),
        ("blob", ctypes.c_void_p), ("persist", ctypes.c_uint32),
        ("attribute_count", ctypes.c_uint32), ("attributes", ctypes.c_void_p),
        ("target_alias", ctypes.c_wchar_p), ("username", ctypes.c_wchar_p),
    ]


def windows_api() -> Any:
    api: Any = ctypes.WinDLL("advapi32", use_last_error=True)
    api.CredReadW.argtypes = [ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32,
                             ctypes.POINTER(ctypes.POINTER(Credential))]
    api.CredReadW.restype = ctypes.c_int
    api.CredWriteW.argtypes = [ctypes.POINTER(Credential), ctypes.c_uint32]
    api.CredWriteW.restype = ctypes.c_int
    api.CredFree.argtypes = [ctypes.c_void_p]
    api.CredFree.restype = None
    return api


def trust_fixture_certificate(certificate: Path) -> None:
    if os.name != "nt":
        return
    parsed = x509.load_pem_x509_certificate(certificate.read_bytes())
    thumbprint = parsed.fingerprint(hashes.SHA1()).hex()
    # CurrentUser may require desktop consent. Only disposable hosted CI selects LocalMachine.
    scope = [] if os.environ.get("MAGENTS_OAUTH_FIXTURE_MACHINE_ROOT") == "1" else ["-user"]
    subprocess.run(["certutil", *scope, "-f", "-addstore", "Root", str(certificate)], check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=60)

    def remove() -> None:
        subprocess.run(["certutil", *scope, "-delstore", "Root", thumbprint], check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=60)

    atexit.register(remove)


def windows_identity(origin: str) -> tuple[str, str]:
    # Both CLI implementations use the serialized API base URL as the keyring user.
    base = origin.rstrip('/') + '/'
    return f'{base}.dev.moesegfault.agents', base


def windows_credential(origin: str, metadata: tuple[str, str, str] | None = None) -> dict[str, Any] | None:
    if os.name != "nt":
        raise RuntimeError("Credential Manager inspection requires Windows")

    api = windows_api()
    pointer = ctypes.POINTER(Credential)()
    target, base = windows_identity(origin)
    if not api.CredReadW(target, 1, 0, ctypes.byref(pointer)):
        error = ctypes.get_last_error()
        if error == 1168:
            return None
        raise OSError(error, "Cannot inspect fixture Credential Manager entry")
    try:
        credential = pointer.contents
        assert credential.target == target
        assert credential.username == (metadata[0] if metadata else base)
        if metadata:
            assert (credential.comment, credential.target_alias) == metadata[1:]
        assert credential.type == 1 and credential.persist == 3
        return json.loads(ctypes.string_at(credential.blob, credential.blob_size).decode("utf-16-le"))
    finally:
        api.CredFree(pointer)


def assert_native_credential(origin: str, refresh_token: str | None, metadata: tuple[str, str, str] | None = None) -> None:
    if os.name != "nt":
        return
    credential = windows_credential(origin, metadata)
    if refresh_token is None:
        assert credential is None, "Logout left its native credential behind"
    else:
        assert credential is not None and credential["refresh_token"] == refresh_token


def set_fixture_metadata(origin: str) -> tuple[str, str, str]:
    api = windows_api()
    pointer = ctypes.POINTER(Credential)()
    target, _ = windows_identity(origin)
    if not api.CredReadW(target, 1, 0, ctypes.byref(pointer)):
        raise OSError(ctypes.get_last_error(), "Cannot prepare fixture credential metadata")
    metadata = ("Fixture user 雪", "Fixture retained comment 雪", "Fixture retained alias")
    try:
        credential = pointer.contents
        credential.username, credential.comment, credential.target_alias = metadata
        if not api.CredWriteW(ctypes.byref(credential), 0):
            raise OSError(ctypes.get_last_error(), "Cannot write fixture credential metadata")
    finally:
        api.CredFree(pointer)
    return metadata


def cleanup_fixture_credential(origin: str) -> None:
    if os.name != "nt":
        return
    target, _ = windows_identity(origin)

    def remove() -> None:
        api: Any = ctypes.WinDLL("advapi32", use_last_error=True)
        api.CredDeleteW.argtypes = [ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32]
        api.CredDeleteW.restype = ctypes.c_int
        if not api.CredDeleteW(target, 1, 0) and ctypes.get_last_error() != 1168:
            raise OSError(ctypes.get_last_error(), "Cannot clean up the fixture's native credential")

    atexit.register(remove)

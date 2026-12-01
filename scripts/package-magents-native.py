"""Verify a Native AOT publish and package the exact tested executable."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tarfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
PROJECT = ROOT / "apps" / "magents" / "magents.csproj"
TARGETS = {
    "linux-x64": ("x86_64-unknown-linux-gnu", "magents", "tar.gz"),
    "win-x64": ("x86_64-pc-windows-msvc", "magents.exe", "zip"),
}


def capture(*command: str) -> str:
    return subprocess.check_output(command, cwd=ROOT, encoding="utf-8").strip()


def verify_executable(binary: Path, runtime: str) -> None:
    if any(binary.with_name(f"magents{suffix}").exists() for suffix in (".dll", ".runtimeconfig.json", ".deps.json")):
        raise ValueError("Publish directory contains managed app-host sidecars; use a clean Native AOT publish")
    with binary.open("rb") as stream:
        prefix = stream.read(64)
        if runtime == "linux-x64":
            if len(prefix) != 64 or not prefix.startswith(b"\x7fELF\x02\x01") or struct.unpack_from("<H", prefix, 18)[0] != 62:
                raise ValueError("Expected an x86-64 Linux ELF executable")
            return
        if len(prefix) != 64 or not prefix.startswith(b"MZ"):
            raise ValueError("Expected a Windows PE executable")
        stream.seek(struct.unpack_from("<I", prefix, 0x3C)[0])
        pe = stream.read(264)
        if len(pe) != 264 or not pe.startswith(b"PE\x00\x00\x64\x86") or struct.unpack_from("<H", pe, 24)[0] != 0x20B:
            raise ValueError("Expected an x86-64 PE32+ executable")
        if struct.unpack_from("<II", pe, 24 + 112 + 14 * 8) != (0, 0):
            raise ValueError("Unexpected CLR entry in Windows executable")


def release_source(version: str, release_tag: str) -> tuple[str, str, bool]:
    commit = capture("git", "rev-parse", "HEAD")
    changed = bool(capture("git", "status", "--porcelain"))
    if not release_tag:
        return commit, os.environ.get("GITHUB_REF", commit), changed
    if release_tag != f"v{version}":
        raise ValueError(f"Release tag {release_tag!r} does not match magents v{version}")
    tagged = capture("git", "rev-parse", "--verify", f"refs/tags/{release_tag}^{{commit}}")
    if tagged != commit:
        raise ValueError("Checked-out source does not match the requested release tag")
    if changed:
        raise ValueError("Release packages require a clean checkout of their exact tag")
    return commit, f"refs/tags/{release_tag}", changed


def package(publish: Path, runtime: str, destination: Path, release_tag: str = "") -> Path:
    target, filename, extension = TARGETS[runtime]
    binary = (publish / filename).resolve(strict=True)
    verify_executable(binary, runtime)
    version = capture("dotnet", "msbuild", str(PROJECT), "-getProperty:Version", "-nologo")
    source, source_ref, changed = release_source(version, release_tag)
    if capture(str(binary), "--version") != f"magents {version}":
        raise ValueError("Native binary version differs from project version")
    subprocess.run([sys.executable, str(ROOT / "tests" / "cli" / "native_journey.py"),
                    str(binary), "--version", version], check=True, cwd=ROOT)
    subprocess.run([sys.executable, str(ROOT / "tests" / "cli" / "workspace-journey.py"),
                    str(binary)], check=True, cwd=ROOT)

    metadata = {
        "package": "magents", "version": version, "target": target, "runtime_identifier": runtime,
        "compilation": "native-aot", "dotnet_sdk": capture("dotnet", "--version"), "commit": source,
        "source_ref": source_ref,
        "working_tree_changed": changed,
        "workflow_run": (
            f"{os.environ['GITHUB_SERVER_URL']}/{os.environ['GITHUB_REPOSITORY']}/actions/runs/{os.environ['GITHUB_RUN_ID']}"
            if "GITHUB_RUN_ID" in os.environ else None
        ),
        "validation": "native-journey",
    }
    info = publish / "BUILD-INFO.json"
    info.write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf-8")
    destination.mkdir(parents=True, exist_ok=True)
    archive = destination / f"magents-{version}-{target}.{extension}"
    members = [(binary, filename), (ROOT / "LICENSE", "LICENSE"), (info, info.name)]
    if extension == "zip":
        with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as output:
            for path, name in members:
                output.write(path, name)
    else:
        with tarfile.open(archive, "w:gz") as output:
            for path, name in members:
                output.add(path, name, recursive=False)
    with archive.open("rb") as stream:
        checksum = hashlib.file_digest(stream, "sha256").hexdigest()
    archive.with_name(f"{archive.name}.sha256").write_bytes(f"{checksum}  {archive.name}\n".encode("ascii"))
    return archive


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--publish", type=Path, required=True)
    parser.add_argument("--runtime", choices=TARGETS, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--release-tag", default=os.environ.get("RELEASE_TAG", ""))
    args = parser.parse_args()
    print(package(args.publish, args.runtime, args.output, args.release_tag))


if __name__ == "__main__":
    main()

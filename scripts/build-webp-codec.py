"""Rebuild the decoder-only upstream libwebp artifact used by the native Worker."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import urllib.request
from typing import Any

ROOT: Path = Path(__file__).resolve().parents[1]
VENDOR: Path = ROOT / "apps/worker/vendor/libwebp"
WORK: Path = ROOT / ".temp/libwebp-build"
VERSION: str = "1.6.0"
SOURCE_SHA256: str = "e4ab7009bf0629fd11982d4c2aa83964cf244cffba7347ecd39019a9e38c4564"
EMSDK_VERSION: str = "3.1.69"
EMSDK_REVISION: str = "a36df02dc438e8b02f91122a4c62eeecb6784272"
SOURCE_URL: str = f"https://storage.googleapis.com/downloads.webmproject.org/releases/webp/libwebp-{VERSION}.tar.gz"


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run(arguments: list[str], *, environment: dict[str, str] | None = None) -> None:
    subprocess.run(arguments, cwd=ROOT, env=environment, check=True)


def toolchain(location: Path) -> Path:
    if not (location / "emsdk").is_file():
        run(["git", "clone", "--depth", "1", "--branch", EMSDK_VERSION,
             "https://github.com/emscripten-core/emsdk.git", str(location)])
    revision: str = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=location, text=True).strip()
    if revision != EMSDK_REVISION:
        raise RuntimeError(f"Expected emsdk {EMSDK_REVISION}, found {revision}")
    if not (location / "upstream/emscripten/emcc").is_file():
        run([str(location / "emsdk"), "install", EMSDK_VERSION])
    run([str(location / "emsdk"), "activate", EMSDK_VERSION])
    return location / "upstream/emscripten"


def source() -> Path:
    archive: Path = WORK / f"libwebp-{VERSION}.tar.gz"
    if not archive.exists():
        with urllib.request.urlopen(SOURCE_URL) as response, archive.open("wb") as output:
            shutil.copyfileobj(response, output)
    if digest(archive) != SOURCE_SHA256:
        raise RuntimeError("libwebp source digest mismatch")
    with tarfile.open(archive) as package:
        package.extractall(WORK, filter="data")
    return WORK / f"libwebp-{VERSION}"


def check() -> None:
    manifest: dict[str, Any] = json.loads((VENDOR / "manifest.json").read_text(encoding="utf-8"))
    for filename in ("decoder.c", "decoder.wasm"):
        if digest(VENDOR / filename) != manifest["artifacts"][filename]:
            raise RuntimeError(f"libwebp artifact digest mismatch: {filename}")
    print(f"libwebp {manifest['version']} decoder artifact and wrapper verified")


def build(emsdk: Path) -> None:
    WORK.mkdir(parents=True, exist_ok=True)
    compiler: Path = toolchain(emsdk)
    upstream: Path = source()
    directory: Path = WORK / "build"
    binary: Path = WORK / "decoder.wasm"
    environment: dict[str, str] = {**os.environ, "SOURCE_DATE_EPOCH": "0", "EMSDK": str(emsdk),
                                    "EM_CONFIG": str(emsdk / ".emscripten")}
    environment["PATH"] = os.pathsep.join((str(compiler), str(emsdk), os.environ.get("PATH", "")))
    flags: list[str] = ["-DCMAKE_BUILD_TYPE=Release", "-DBUILD_SHARED_LIBS=OFF", "-DWEBP_ENABLE_SIMD=OFF", "-DWEBP_USE_THREAD=OFF"]
    flags.extend(f"-DWEBP_BUILD_{name}=OFF" for name in
                 ("ANIM_UTILS", "CWEBP", "DWEBP", "GIF2WEBP", "IMG2WEBP", "VWEBP", "WEBPINFO", "WEBPMUX", "EXTRAS"))
    run([str(compiler / "emcmake"), "cmake", "-S", str(upstream), "-B", str(directory), "-G", "Ninja", *flags], environment=environment)
    run(["cmake", "--build", str(directory), "--target", "webpdemux", "-j", "4"], environment=environment)
    command: list[str] = [str(compiler / "emcc"), str(VENDOR / "decoder.c"), str(directory / "libwebpdemux.a"),
                          str(directory / "libwebp.a"), "-I", str(upstream / "src"), "-O3", "-DNDEBUG",
                          "-sSTANDALONE_WASM=1", "-sALLOW_MEMORY_GROWTH=1", "-sMAXIMUM_MEMORY=134217728",
                          "-sINITIAL_MEMORY=16777216", "-sFILESYSTEM=0", "-sASSERTIONS=0",
                          '-sEXPORTED_FUNCTIONS=["_malloc","_free","_decode_image","_image_width","_image_height","_image_channels","_WebPGetDecoderVersion"]',
                          "--no-entry", "-o", str(binary)]
    run(command, environment=environment)
    binary.chmod(0o644)
    binary.replace(VENDOR / "decoder.wasm")
    for filename in ("COPYING", "PATENTS"):
        shutil.copyfile(upstream / filename, VENDOR / filename)
    manifest: dict[str, Any] = {"library": "libwebp", "version": VERSION, "source_url": SOURCE_URL,
                                "source_sha256": SOURCE_SHA256, "emsdk_version": EMSDK_VERSION,
                                "emsdk_revision": EMSDK_REVISION, "artifacts": {filename: digest(VENDOR / filename)
                                for filename in ("decoder.c", "decoder.wasm")}}
    (VENDOR / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    check()


def main() -> None:
    parser: argparse.ArgumentParser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--emsdk", type=Path, default=WORK / "emsdk")
    parser.add_argument("--check", action="store_true")
    arguments: argparse.Namespace = parser.parse_args()
    if arguments.check:
        check()
    else:
        build(arguments.emsdk.resolve())


if __name__ == "__main__":
    main()

"""Rebuild the pinned, standalone Zune JPEG pixel decoder (not the archived Worker)."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
from typing import Any
import urllib.request

ROOT: Path = Path(__file__).resolve().parents[1]
VENDOR: Path = ROOT / "apps/worker/vendor/zune-jpeg"
WORK: Path = ROOT / ".temp/jpeg-codec-build"
RUST_VERSION: str = "1.99.1"
TARGET: str = "wasm32-unknown-unknown"
STD_URL: str = f"https://static.rust-lang.org/dist/rust-std-{RUST_VERSION}-{TARGET}.tar.xz"
STD_SHA256: str = "5f628f857dd00a8aa3fcac2e275665d2782066a5795274ed124c5b560f46423c"
ARTIFACTS: tuple[str, ...] = ("Cargo.toml", "Cargo.lock", "src/lib.rs", "jpeg-decoder.wasm")


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def check() -> None:
    manifest: dict[str, Any] = json.loads((VENDOR / "manifest.json").read_text())
    for name in ARTIFACTS:
        if digest(VENDOR / name) != manifest["artifacts"][name]:
            raise RuntimeError(f"JPEG codec artifact mismatch: {name}")
    print("Pinned Zune JPEG codec sources, lockfile and static artifact verified")


def build(rust_root: Path) -> None:
    compiler: Path = rust_root / "bin/rustc"
    version: str = subprocess.check_output([str(compiler), "--version"], text=True).strip()
    if not version.startswith(f"rustc {RUST_VERSION} "):
        raise RuntimeError(f"Expected rustc {RUST_VERSION}; found {version}")
    WORK.mkdir(parents=True, exist_ok=True)
    archive: Path = WORK / "rust-std.tar.xz"
    if not archive.exists():
        with urllib.request.urlopen(STD_URL) as response, archive.open("wb") as output:
            shutil.copyfileobj(response, output)
    if digest(archive) != STD_SHA256:
        raise RuntimeError("Rust target standard library digest mismatch")
    with tarfile.open(archive) as package:
        package.extractall(WORK, filter="data")
    sysroot: Path = WORK / "sysroot"
    shutil.copytree(WORK / f"rust-std-{RUST_VERSION}-{TARGET}/rust-std-{TARGET}/lib/rustlib" / TARGET,
                    sysroot / "lib/rustlib" / TARGET, dirs_exist_ok=True)
    host: str = next(line.removeprefix("host: ") for line in
                     subprocess.check_output([str(compiler), "-vV"], text=True).splitlines() if line.startswith("host: "))
    linker: Path = rust_root / "lib/rustlib" / host / "bin/rust-lld"
    environment: dict[str, str] = {**os.environ, "RUSTC": str(compiler), "SOURCE_DATE_EPOCH": "0",
        "RUSTFLAGS": f"--sysroot {sysroot} -C linker={linker} -C link-arg=--max-memory=134217728"}
    subprocess.run([str(rust_root / "bin/cargo"), "build", "--locked", "--manifest-path", str(VENDOR / "Cargo.toml"),
                    "--target-dir", str(WORK / "target"), "--target", TARGET, "--release"],
                   cwd=ROOT, env=environment, check=True)
    shutil.copyfile(WORK / "target" / TARGET / "release/agents_jpeg_codec.wasm", VENDOR / "jpeg-decoder.wasm")
    (VENDOR / "jpeg-decoder.wasm").chmod(0o644)
    manifest: dict[str, Any] = {"library": "zune-jpeg", "version": "0.5.15", "zune_core": "0.5.3",
        "source": "https://github.com/etemesi254/zune-image", "rustc": version,
        "target_std_url": STD_URL, "target_std_sha256": STD_SHA256,
        "artifacts": {name: digest(VENDOR / name) for name in ARTIFACTS}}
    (VENDOR / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    check()


def main() -> None:
    parser: argparse.ArgumentParser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--rust-root", type=Path, help=f"Installed Rust {RUST_VERSION} toolchain sysroot")
    args: argparse.Namespace = parser.parse_args()
    if args.check:
        check()
        return
    rust_root: Path = args.rust_root or Path(subprocess.check_output(["rustc", "+stable", "--print", "sysroot"], text=True).strip())
    build(rust_root.resolve())


if __name__ == "__main__":
    main()

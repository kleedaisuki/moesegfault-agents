"""Build the TypeScript Worker for either realm; deploy only to staging."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
from typing import Any, Literal


ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / ".temp" / "worker-typescript"
CONFIG = OUTPUT / "wrangler.json"
TSCONFIG = ROOT / "apps" / "worker" / "tsconfig.json"
VERSION_LINE = re.compile(r"^Worker Version ID: ([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$", re.MULTILINE)
RUNTIME_CONFIG = """\
import { readFileSync } from 'node:fs';
import { applyWorkerRuntime, deploymentRuntime, requireDistinctEnvironmentDatabases, supportedWorkerRuntimes } from './scripts/deploy-config.mjs';
const { target, environment, canonical } = JSON.parse(readFileSync(0, 'utf8'));
requireDistinctEnvironmentDatabases(canonical);
const runtime = deploymentRuntime({ DEPLOY_ENVIRONMENT: environment,
  ...(environment === 'staging' ? { RUNTIME_FEATURES: supportedWorkerRuntimes.join(',') } : {}),
}, target.vars.HOSTED_TOOL_RUNTIMES);
applyWorkerRuntime(target, environment, runtime);
process.stdout.write(JSON.stringify(target));
"""


def worker_config(node: str, environment: Literal["staging", "production"]) -> dict[str, Any]:
    canonical: dict[str, Any] = json.loads((ROOT / "wrangler.jsonc").read_text(encoding="utf-8"))
    candidate: dict[str, Any] = {**canonical, **canonical["env"][environment]}
    for field in ("$schema", "build", "env"):
        candidate.pop(field, None)
    candidate["main"] = str(ROOT / "apps" / "worker" / "src" / "index.ts")
    candidate["rules"] = [*candidate.get("rules", []), {"type": "Data", "globs": ["**/*.json.gz"], "fallthrough": True}]
    candidate["assets"]["directory"] = str(ROOT / candidate["assets"]["directory"])
    for db in candidate["d1_databases"]:
        db["migrations_dir"] = str(ROOT / db["migrations_dir"])
    for container in candidate["containers"]:
        container["image"] = str(ROOT / container["image"])
        container["image_build_context"] = str(ROOT / container["image_build_context"])
    rendered = subprocess.run(
        [node, "--input-type=module", "-e", RUNTIME_CONFIG],
        cwd=ROOT, input=json.dumps({"target": candidate, "environment": environment, "canonical": canonical}),
        text=True, stdout=subprocess.PIPE, check=True,
    )
    return json.loads(rendered.stdout)


def build_identity(candidate: dict[str, Any]) -> str:
    # /healthz's 40-hex contract predates unpublished source snapshots.
    portable_config = json.dumps(candidate, sort_keys=True).replace(f"{ROOT}/", "")
    digest = hashlib.sha256(portable_config.encode())
    inputs = subprocess.check_output(
        ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--",
         "apps/worker", "package-lock.json", "scripts/worker-typescript.py", "scripts/deploy-config.mjs"],
        cwd=ROOT,
    )
    for name in sorted(set(os.fsdecode(entry) for entry in inputs.split(b"\0") if entry)):
        source = ROOT / name
        if not source.is_file():
            continue
        content = source.read_bytes()
        digest.update(os.fsencode(name) + b"\0" + hashlib.sha256(content).digest())
    return digest.hexdigest()[:40]


def publish_bundle(source: Path, destination: Path) -> None:
    entry = source / "index.js"
    if not entry.is_file():
        raise SystemExit("Wrangler did not produce the expected index.js")
    destination.mkdir(exist_ok=True)
    # Publish the entry last, after all of its content-addressed modules exist.
    for artifact in source.iterdir():
        if artifact != entry:
            artifact.replace(destination / artifact.name)
    entry.replace(destination / entry.name)


def stage_version(node: str, cli: str, config: Path, output: Path, *, deploy: bool, dry_run: bool,
                  expected_entry_sha: str | None) -> None:
    args = [
        node, cli, "versions", "upload",
        "--config", str(config), "--outdir", str(output), "--tsconfig", str(TSCONFIG),
        "--keep-vars", "--tag", "typescript-rewrite", "--message", "TypeScript staging candidate",
        *(["--dry-run"] if dry_run else []),
    ]
    uploaded = subprocess.run(args, cwd=ROOT, text=True, stdout=subprocess.PIPE, check=False)
    print(uploaded.stdout, end="", flush=True)
    uploaded.check_returncode()
    if expected_entry_sha:
        digest = hashlib.sha256((output / "index.js").read_bytes()).hexdigest()
        if digest != expected_entry_sha:
            raise SystemExit("The assembled staging Worker differs from the tested entry; no traffic was changed")
    publish_bundle(output, OUTPUT / ("staging-upload-preview" if dry_run else "staging-candidate"))
    if not deploy or dry_run:
        return
    found = VERSION_LINE.search(uploaded.stdout)
    if not found:
        raise SystemExit("Wrangler did not identify the uploaded staging version")
    subprocess.run([
        node, cli, "versions", "deploy", f"{found[1]}@100", "--config", str(config),
        "--yes", "--message", "Deploy the TypeScript staging Worker",
    ], cwd=ROOT, check=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["bundle", "bundle-production", "config", "dev", "upload-staging", "deploy-staging"])
    parser.add_argument("--dry-run", action="store_true", help="Compile the staging upload without uploading a version")
    parser.add_argument("--expected-entry-sha", help="Require the assembled entry to match a tested SHA-256")
    args, extra = parser.parse_known_args()
    version_command = args.command in ("upload-staging", "deploy-staging")
    if args.dry_run and not version_command:
        parser.error("--dry-run is only available for a staging version command")
    if args.expected_entry_sha is not None and (not version_command or not re.fullmatch(r"[a-f0-9]{64}", args.expected_entry_sha)):
        parser.error("--expected-entry-sha requires a staging version command and a lower-case SHA-256")
    if args.command != "dev" and extra:
        parser.error(f"unexpected arguments: {' '.join(extra)}")
    node = shutil.which("node")
    if node is None:
        raise SystemExit("Node.js is required for Wrangler")
    OUTPUT.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="build-", dir=OUTPUT) as temporary:
        scratch = Path(temporary)
        config = scratch / "wrangler.json"
        production_preview = args.command == "bundle-production"
        candidate = worker_config(node, "production" if production_preview else "staging")
        if version_command:
            candidate["vars"]["BUILD_ID"] = build_identity(candidate)
            print(f"Staging Build ID: {candidate['vars']['BUILD_ID']}", flush=True)
        config.write_text(json.dumps(candidate, indent=2) + "\n", encoding="utf-8")
        if args.command in ("config", "dev"):
            config.replace(CONFIG)
            if args.command == "config":
                print(CONFIG.relative_to(ROOT))
                return
        cli = str(ROOT / "node_modules" / "wrangler" / "bin" / "wrangler.js")
        if args.command == "dev":
            scratch.rmdir()
            os.chdir(ROOT)
            os.execv(node, [node, cli, "dev", "--local", "--config", str(CONFIG),
                            "--persist-to", str(OUTPUT / "state"), *extra])
        output = scratch / "bundle"
        if version_command:
            if not candidate["name"].endswith("-staging") or candidate["vars"]["ENVIRONMENT"] != "staging":
                raise SystemExit("Refusing to upload a non-staging Worker")
            stage_version(node, cli, config, output, deploy=args.command == "deploy-staging",
                          dry_run=args.dry_run, expected_entry_sha=args.expected_entry_sha)
            return
        subprocess.run([
            node, cli, "deploy",
            "--dry-run", "--containers-rollout", "none",
            "--config", str(config), "--outdir", str(output), "--tsconfig", str(TSCONFIG),
            "--autoconfig=false",
        ], cwd=ROOT, check=True)
        publish_bundle(output, OUTPUT / ("production-preview" if production_preview else "bundle"))


if __name__ == "__main__":
    main()

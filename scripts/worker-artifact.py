"""Seal and verify a source-bound TypeScript Worker release artifact."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = "worker-artifact.json"
ARTIFACT = "worker-typescript"
JOB = "TypeScript Worker"
SHA = re.compile(r"[a-f0-9]{40}")
DIGEST = re.compile(r"[a-f0-9]{64}")
IMPORTS = """\
import ts from 'typescript';
import {readFileSync} from 'node:fs';
const file = ts.createSourceFile(process.argv[1], readFileSync(process.argv[1], 'utf8'), ts.ScriptTarget.Latest, true);
const names = new Set();
function visit(node) {
  if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) names.add(node.moduleSpecifier.text);
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0])) names.add(node.arguments[0].text);
  ts.forEachChild(node, visit);
}
visit(file);
process.stdout.write(JSON.stringify([...names].filter(name => name.startsWith('.')).sort()));
"""


def require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def files(directory: Path) -> dict[str, str]:
    result: dict[str, str] = {}
    for path in sorted(directory.rglob("*")):
        require(not path.is_symlink(), "Worker artifact cannot contain symlinks")
        if path.is_file() and path != directory / MANIFEST:
            result[path.relative_to(directory).as_posix()] = hashlib.sha256(path.read_bytes()).hexdigest()
    return result


def module_files(directory: Path) -> list[Path]:
    pending = [directory / "index.js"]
    selected: set[Path] = set()
    while pending:
        path = pending.pop()
        if path in selected:
            continue
        require(path.is_file() and not path.is_symlink(), "Missing compiled Worker module")
        selected.add(path)
        if path.suffix not in (".js", ".mjs"):
            continue
        imports = subprocess.run(["node", "--input-type=module", "-e", IMPORTS, str(path)], cwd=ROOT,
                                 stdout=subprocess.PIPE, text=True, encoding="utf-8", check=True)
        names: list[str] = json.loads(imports.stdout)
        for name in names:
            target = (path.parent / name).resolve()
            require(target.is_relative_to(directory.resolve()), "Worker import leaves its release directory")
            pending.append(target)
        source_map = Path(str(path) + ".map")
        if source_map.is_file():
            selected.add(source_map)
    return sorted(selected)


def verify(directory: Path, source: str) -> dict[str, Any]:
    require(SHA.fullmatch(source) is not None, "Missing immutable Worker source")
    manifest: dict[str, Any] = json.loads((directory / MANIFEST).read_text(encoding="utf-8"))
    require(manifest.get("schema_version") == 1 and manifest.get("implementation") == "typescript",
            "Not a TypeScript Worker artifact")
    require(manifest.get("source_sha") == source and manifest.get("entry") == "index.js",
            "Worker source or entry differs from the verified candidate")
    actual = files(directory)
    require("index.js" in actual and manifest.get("files") == actual, "Worker module digest or inventory mismatch")
    require(manifest.get("entry_sha256") == actual["index.js"], "Worker entry digest mismatch")
    return manifest


def seal(bundle: Path, output: Path, source: str) -> dict[str, Any]:
    require(SHA.fullmatch(source) is not None, "Missing immutable Worker source")
    require(not output.exists(), "Refusing to overwrite an existing Worker release artifact")
    require(bundle.resolve() != output.resolve(), "Worker release must be separate from build output")
    bundle = bundle.resolve()
    selected = module_files(bundle)
    output.mkdir(parents=True)
    for path in selected:
        target = output / path.relative_to(bundle)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, target)
    hashes = files(output)
    manifest = {"schema_version": 1, "implementation": "typescript", "source_sha": source,
                "entry": "index.js", "entry_sha256": hashes["index.js"], "files": hashes}
    (output / MANIFEST).write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return verify(output, source)


def api(repository: str, suffix: str) -> dict[str, Any]:
    result = subprocess.run(["gh", "api", f"repos/{repository}/{suffix}"], cwd=ROOT, check=True,
                            stdout=subprocess.PIPE, text=True, encoding="utf-8")
    value: dict[str, Any] = json.loads(result.stdout)
    return value


def verify_ci(repository: str, run_id: str, source: str) -> dict[str, Any]:
    require(re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repository) is not None, "Invalid repository")
    require(re.fullmatch(r"[1-9][0-9]{0,14}", run_id) is not None, "Invalid CI run identity")
    require(SHA.fullmatch(source) is not None, "Missing immutable Worker source")
    run = api(repository, f"actions/runs/{run_id}")
    require(run.get("id") == int(run_id) and run.get("head_sha") == source
            and run.get("repository", {}).get("full_name") == repository
            and run.get("head_repository", {}).get("full_name") == repository
            and run.get("path") == ".github/workflows/ci.yml"
            and run.get("event") in ("push", "workflow_dispatch")
            and run.get("status") == "completed" and run.get("conclusion") == "success",
            "TypeScript Worker requires successful same-source normal CI")
    jobs = api(repository, f"actions/runs/{run_id}/jobs?filter=latest&per_page=100")
    matching = [job for job in jobs.get("jobs", []) if job.get("name") == JOB]
    require(len(matching) == 1 and matching[0].get("conclusion") == "success",
            "TypeScript Worker CI job did not succeed")
    artifacts = api(repository, f"actions/runs/{run_id}/artifacts?name={ARTIFACT}&per_page=100")
    matching_artifacts = [artifact for artifact in artifacts.get("artifacts", [])
                          if artifact.get("name") == ARTIFACT and not artifact.get("expired")]
    require(len(matching_artifacts) == 1, "Missing unique TypeScript Worker release artifact")
    artifact = matching_artifacts[0]
    require(artifact.get("workflow_run", {}).get("head_sha") == source
            and artifact.get("workflow_run", {}).get("id") == int(run_id), "Worker artifact source mismatch")
    digest = artifact.get("digest", "")
    require(isinstance(digest, str) and digest.startswith("sha256:")
            and DIGEST.fullmatch(digest[7:]) is not None, "Missing GitHub artifact digest")
    return {"schema_version": 1, "implementation": "typescript", "source_sha": source,
            "source_run": run_id, "artifact_id": artifact["id"], "artifact_digest": digest,
            "artifact_name": ARTIFACT, "job": JOB}


def adopt(directory: Path, source: str, ci_receipt: Path, provenance: Path) -> dict[str, Any]:
    manifest = verify(directory, source)
    ci: dict[str, Any] = json.loads(ci_receipt.read_text(encoding="utf-8"))
    evidence: dict[str, Any] = json.loads(provenance.read_text(encoding="utf-8"))
    require(evidence.get("status") == "incremental_build_and_selected_checks_verified"
            and evidence.get("source_sha") == source and evidence.get("source_run") == ci.get("source_run")
            and ci.get("implementation") == "typescript" and ci.get("source_sha") == source
            and ci.get("artifact_name") == ARTIFACT and ci.get("job") == JOB,
            "Native and component provenance do not identify the same candidate")
    previous = evidence["artifacts"]["worker"]
    if previous.get("implementation") == "typescript":
        require(previous.get("entry_sha256") == manifest["entry_sha256"]
                and previous.get("id") == ci["artifact_id"], "Native Worker adoption changed")
        return evidence
    evidence["legacy_worker_reference"] = previous
    evidence["artifacts"]["worker"] = {"name": ARTIFACT, "id": ci["artifact_id"],
        "run_id": ci["source_run"], "source_sha": source, "digest": ci["artifact_digest"],
        "fingerprint": evidence["component_fingerprints"]["worker"],
        "status": "built_current", "implementation": "typescript", "entry_sha256": manifest["entry_sha256"]}
    provenance.write_text(json.dumps(evidence, indent=2) + "\n", encoding="utf-8")
    return evidence


def deploy_production(config_path: Path, artifact: Path, provenance_path: Path, ci_receipt: Path,
                      source: str, dry_run: bool) -> None:
    require(os.environ.get("DEPLOY_ENVIRONMENT") == "production", "Set the explicit production deployment environment")
    manifest = verify(artifact, source)
    ci = verify_ci(os.environ.get("GITHUB_REPOSITORY", ""), os.environ.get("SOURCE_RUN", ""), source)
    retained: dict[str, Any] = json.loads(ci_receipt.read_text(encoding="utf-8"))
    require(ci == retained, "Native Worker CI identity changed after verification")
    evidence: dict[str, Any] = json.loads(provenance_path.read_text(encoding="utf-8"))
    worker = evidence.get("artifacts", {}).get("worker", {})
    require(evidence.get("source_sha") == source and evidence.get("source_run") == ci["source_run"]
            and evidence.get("status") == "incremental_build_and_selected_checks_verified"
            and worker.get("implementation") == "typescript" and worker.get("id") == ci["artifact_id"]
            and worker.get("entry_sha256") == manifest["entry_sha256"], "Missing adopted native deployment provenance")
    config: dict[str, Any] = json.loads(config_path.read_text(encoding="utf-8"))
    target = config.get("env", {}).get("production", {})
    require(config.get("no_bundle") is True and "build" not in config
            and Path(config.get("main", "")).resolve() == (artifact / "index.js").resolve()
            and target.get("vars", {}).get("ENVIRONMENT") == "production"
            and target.get("vars", {}).get("BUILD_ID") == source, "Production config is not the verified native entry")
    command = ["node", str(ROOT / "node_modules/wrangler/bin/wrangler.js"), "deploy",
               "--env", "production", "--config", str(config_path)]
    if dry_run:
        command.extend(["--dry-run", "--containers-rollout", "none"])
    subprocess.run(command, cwd=ROOT, check=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    sealing = sub.add_parser("seal")
    sealing.add_argument("--bundle", type=Path, required=True)
    sealing.add_argument("--output", type=Path, required=True)
    checking = sub.add_parser("verify")
    checking.add_argument("--artifact", type=Path, required=True)
    ci = sub.add_parser("verify-ci")
    ci.add_argument("--run", required=True)
    ci.add_argument("--repository", default=os.environ.get("GITHUB_REPOSITORY", ""))
    adoption = sub.add_parser("adopt")
    adoption.add_argument("--artifact", type=Path, default=ROOT / ".temp/worker-typescript/release")
    production = sub.add_parser("deploy-production")
    production.add_argument("--config", type=Path, default=ROOT / ".temp/deploy.json")
    production.add_argument("--artifact", type=Path, default=ROOT / ".temp/worker-typescript/release")
    production.add_argument("--dry-run", action="store_true")
    for command in (adoption, production):
        command.add_argument("--ci-receipt", type=Path, default=ROOT / ".temp/deploy-verification/worker-typescript-ci.json")
        command.add_argument("--provenance", type=Path, default=ROOT / ".temp/deploy-verification/deployment-provenance.json")
    for command in (sealing, checking, ci, adoption, production):
        command.add_argument("--source", default=os.environ.get("GITHUB_SHA", ""), required=False)
        command.add_argument("--receipt", type=Path)
    args = parser.parse_args()
    if args.command == "seal":
        result = seal(args.bundle, args.output, args.source)
    elif args.command == "verify":
        result = verify(args.artifact, args.source)
    elif args.command == "verify-ci":
        result = verify_ci(args.repository, args.run, args.source)
    elif args.command == "adopt":
        result = adopt(args.artifact, args.source, args.ci_receipt, args.provenance)
    else:
        deploy_production(args.config, args.artifact, args.provenance, args.ci_receipt, args.source, args.dry_run)
        return
    encoded = json.dumps(result, indent=2) + "\n"
    if args.receipt:
        args.receipt.parent.mkdir(parents=True, exist_ok=True)
        args.receipt.write_text(encoded, encoding="utf-8")
    print(encoded, end="")


if __name__ == "__main__":
    main()

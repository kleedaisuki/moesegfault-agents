"""Exercise native artifact identity, immutable modules and production entry guards."""
from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import tempfile
from types import ModuleType
from typing import Any
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SPEC: Any = importlib.util.spec_from_file_location("worker_artifact", ROOT / "scripts/worker-artifact.py")
worker: ModuleType = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(worker)
SOURCE = "a" * 40


class WorkerArtifactTests(unittest.TestCase):
    def setUp(self) -> None:
        (ROOT / ".temp").mkdir(exist_ok=True)
        self.temporary = tempfile.TemporaryDirectory(dir=ROOT / ".temp", prefix="native-worker-artifact-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.bundle = self.root / "bundle"
        self.bundle.mkdir()
        (self.bundle / "index.js").write_text('import codec from "./codec.wasm"; export default {};\n')
        (self.bundle / "codec.wasm").write_bytes(b"\x00asmfixture")
        self.release = self.root / "release"

    def seal(self) -> dict[str, Any]:
        result: dict[str, Any] = worker.seal(self.bundle, self.release, SOURCE)
        return result

    def ci(self) -> dict[str, Any]:
        return {"schema_version": 1, "implementation": "typescript", "source_sha": SOURCE,
                "source_run": "123", "artifact_id": 456, "artifact_digest": "sha256:" + "b" * 64,
                "artifact_name": "worker-typescript", "job": "TypeScript Worker"}

    def test_roundtrip_inventory_and_wrong_source(self) -> None:
        manifest = self.seal()
        self.assertEqual(worker.verify(self.release, SOURCE), manifest)
        self.assertEqual(set(manifest["files"]), {"index.js", "codec.wasm"})
        with self.assertRaisesRegex(ValueError, "source"):
            worker.verify(self.release, "c" * 40)
        with self.assertRaisesRegex(ValueError, "overwrite"):
            worker.seal(self.bundle, self.release, SOURCE)

    def test_any_modified_missing_or_extra_module_is_rejected(self) -> None:
        self.seal()
        original = (self.release / "codec.wasm").read_bytes()
        for content in (b"different", None):
            if content is None:
                (self.release / "codec.wasm").unlink()
            else:
                (self.release / "codec.wasm").write_bytes(content)
            with self.assertRaisesRegex(ValueError, "inventory"):
                worker.verify(self.release, SOURCE)
            (self.release / "codec.wasm").write_bytes(original)
        (self.release / "extra.wasm").write_bytes(b"untracked")
        with self.assertRaisesRegex(ValueError, "inventory"):
            worker.verify(self.release, SOURCE)

    def test_release_copies_only_reachable_modules_and_preserves_source_map(self) -> None:
        (self.bundle / "obsolete-tokenizer.json.gz").write_bytes(b"not imported")
        (self.bundle / "index.js.map").write_text('{"version":3}')
        manifest = self.seal()
        self.assertNotIn("obsolete-tokenizer.json.gz", manifest["files"])
        self.assertIn("index.js.map", manifest["files"])
        self.assertFalse((self.release / "obsolete-tokenizer.json.gz").exists())

    def test_archived_rust_artifact_cannot_be_relabelled(self) -> None:
        self.seal()
        path = self.release / "worker-artifact.json"
        manifest = json.loads(path.read_text())
        manifest["implementation"] = "rust"
        path.write_text(json.dumps(manifest))
        with self.assertRaisesRegex(ValueError, "Not a TypeScript"):
            worker.verify(self.release, SOURCE)

    def test_github_requires_native_job_and_unique_native_artifact(self) -> None:
        ci = self.ci()
        run = {"id": 123, "head_sha": SOURCE, "repository": {"full_name": "owner/repo"},
               "head_repository": {"full_name": "owner/repo"}, "path": ".github/workflows/ci.yml",
               "event": "push", "status": "completed", "conclusion": "success"}
        jobs = {"jobs": [{"name": "TypeScript Worker", "conclusion": "success"}]}
        artifacts = {"artifacts": [{"id": 456, "name": "worker-typescript", "expired": False,
                                    "digest": ci["artifact_digest"], "workflow_run": {"id": 123, "head_sha": SOURCE}}]}
        with patch.object(worker, "api", side_effect=[run, jobs, artifacts]):
            self.assertEqual(worker.verify_ci("owner/repo", "123", SOURCE), ci)
        with patch.object(worker, "api", side_effect=[run, {"jobs": []}]):
            with self.assertRaisesRegex(ValueError, "CI job"):
                worker.verify_ci("owner/repo", "123", SOURCE)
        artifacts["artifacts"][0]["name"] = "worker"
        with patch.object(worker, "api", side_effect=[run, jobs, artifacts]):
            with self.assertRaisesRegex(ValueError, "unique TypeScript"):
                worker.verify_ci("owner/repo", "123", SOURCE)

    def adopt(self) -> tuple[dict[str, Any], Path, Path]:
        self.seal()
        ci_path = self.root / "ci.json"
        ci_path.write_text(json.dumps(self.ci()))
        provenance = self.root / "deployment.json"
        provenance.write_text(json.dumps({"status": "incremental_build_and_selected_checks_verified",
            "source_sha": SOURCE, "source_run": "123", "component_fingerprints": {"worker": "d" * 64},
            "artifacts": {"worker": {"name": "worker", "id": 100, "source_sha": "e" * 40},
                          "container": {"source_sha": "f" * 40}}}))
        evidence: dict[str, Any] = worker.adopt(self.release, SOURCE, ci_path, provenance)
        return evidence, ci_path, provenance

    def test_adoption_retains_separate_reference_and_daemon_provenance(self) -> None:
        evidence, ci_path, provenance = self.adopt()
        self.assertEqual(evidence["artifacts"]["worker"]["source_sha"], SOURCE)
        self.assertEqual(evidence["artifacts"]["worker"]["name"], "worker-typescript")
        self.assertEqual(evidence["legacy_worker_reference"]["id"], 100)
        self.assertEqual(evidence["artifacts"]["container"]["source_sha"], "f" * 40)
        self.assertEqual(worker.adopt(self.release, SOURCE, ci_path, provenance), evidence)

    def test_production_command_checks_native_artifact_before_delegating(self) -> None:
        _, ci_path, provenance = self.adopt()
        config = self.root / "config.json"
        body = {"main": str(self.release / "index.js"), "no_bundle": True,
                "env": {"production": {"vars": {"ENVIRONMENT": "production", "BUILD_ID": SOURCE}}}}
        config.write_text(json.dumps(body))
        with patch.dict(os.environ, {"DEPLOY_ENVIRONMENT": "production", "GITHUB_REPOSITORY": "owner/repo", "SOURCE_RUN": "123"}), \
             patch.object(worker, "verify_ci", return_value=self.ci()), patch.object(worker.subprocess, "run") as run:
            worker.deploy_production(config, self.release, provenance, ci_path, SOURCE, True)
            argv = run.call_args.args[0]
            self.assertIn("--dry-run", argv)
            self.assertIn("none", argv)
            body["main"] = str(ROOT / "legacy/crates/agents-worker/build/worker/shim.mjs")
            config.write_text(json.dumps(body))
            run.reset_mock()
            with self.assertRaisesRegex(ValueError, "not the verified native"):
                worker.deploy_production(config, self.release, provenance, ci_path, SOURCE, False)
            run.assert_not_called()


if __name__ == "__main__":
    unittest.main()

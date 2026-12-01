"""Exercise native release selection and immutable tag metadata without publishing."""
from __future__ import annotations

from contextlib import contextmanager
import importlib.util
import os
from pathlib import Path
import tempfile
import textwrap
from types import ModuleType
from typing import Any, Iterator
import unittest
from unittest.mock import patch

ROOT: Path = Path(__file__).resolve().parents[1]
SPEC: Any = importlib.util.spec_from_file_location("package_native", ROOT / "scripts/package-magents-native.py")
package: ModuleType = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(package)
SOURCE: str = "a" * 40


@contextmanager
def workspace() -> Iterator[Path]:
    (ROOT / ".temp").mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=ROOT / ".temp", prefix="native-release-") as directory:
        previous = Path.cwd()
        os.chdir(directory)
        try:
            yield Path(directory)
        finally:
            os.chdir(previous)


def workflow_script(step: str, next_step: str) -> str:
    workflow = (ROOT / ".github/workflows/release-magents.yml").read_text()
    body = workflow.split(f"      - id: {step}\n", 1)[1].split(next_step, 1)[0]
    return textwrap.dedent(body.split("        run: |\n", 1)[1])


class NativeReleaseTests(unittest.TestCase):
    def test_selected_checkout_chooses_native_or_historical_rust(self) -> None:
        source = workflow_script("source", "      - id: plan\n")
        for native in (False, True):
            with workspace() as directory:
                if native:
                    project = directory / "apps/magents/magents.csproj"
                    project.parent.mkdir(parents=True)
                    project.write_text("<Project />")
                output = directory / "outputs"
                with patch.dict(os.environ, {"GITHUB_OUTPUT": str(output)}):
                    exec(compile(source, "workflow-source-selection", "exec"), {})
                self.assertEqual(output.read_text(), f"implementation={'native' if native else 'rust'}\n")

    def test_native_plan_preserves_artifact_only_build_and_rejects_rust_reuse(self) -> None:
        source = workflow_script("native", "\n  package:\n")
        with workspace() as directory:
            output = directory / "outputs"
            with patch.dict(os.environ, {"GITHUB_OUTPUT": str(output), "REUSE_RUN": ""}):
                exec(compile(source, "workflow-native-plan", "exec"), {})
            self.assertEqual(output.read_text(), "mode=build\n")
            with patch.dict(os.environ, {"GITHUB_OUTPUT": str(output), "REUSE_RUN": "123"}), self.assertRaises(SystemExit):
                exec(compile(source, "workflow-native-plan", "exec"), {})

    def test_release_metadata_uses_actual_tag_not_dispatch_branch(self) -> None:
        with patch.object(package, "capture", side_effect=[SOURCE, "", SOURCE]), patch.dict(os.environ, {"GITHUB_REF": "refs/heads/main"}):
            self.assertEqual(package.release_source("0.4.0", "v0.4.0"), (SOURCE, "refs/tags/v0.4.0", False))
        with patch.object(package, "capture", side_effect=[SOURCE, " M file"]), patch.dict(os.environ, {"GITHUB_REF": "refs/heads/dev"}):
            self.assertEqual(package.release_source("0.4.0", ""), (SOURCE, "refs/heads/dev", True))

    def test_releases_reject_wrong_version_source_or_local_changes(self) -> None:
        for replies, tag in [([SOURCE, ""], "v0.3.0"), ([SOURCE, "", "b" * 40], "v0.4.0"), ([SOURCE, " M file", SOURCE], "v0.4.0")]:
            with self.subTest(tag=tag, replies=replies), patch.object(package, "capture", side_effect=replies), self.assertRaises(ValueError):
                package.release_source("0.4.0", tag)

    def test_both_implementations_share_no_clobber_attach_and_archive_names(self) -> None:
        workflow = (ROOT / ".github/workflows/release-magents.yml").read_text()
        self.assertIn("release:\n    types: [published]", workflow)
        self.assertIn("if: steps.source.outputs.implementation == 'rust'", workflow)
        self.assertIn("run: python scripts/magents-release-promotion.py plan", workflow)
        self.assertIn("if: needs.prepare.outputs.implementation == 'native'", workflow)
        self.assertIn("dotnet restore apps/magents/magents.csproj --locked-mode", workflow)
        self.assertIn("run: python scripts/package-magents-native.py", workflow)
        self.assertIn("gh release upload \"$RELEASE_TAG\" dist/*", workflow)
        self.assertNotIn("--clobber", workflow)
        self.assertNotIn("gh release create", workflow)
        self.assertEqual(package.TARGETS["linux-x64"], ("x86_64-unknown-linux-gnu", "magents", "tar.gz"))
        self.assertEqual(package.TARGETS["win-x64"], ("x86_64-pc-windows-msvc", "magents.exe", "zip"))


if __name__ == "__main__":
    unittest.main()

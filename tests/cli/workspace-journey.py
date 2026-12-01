"""Exercise exact committed workspace-file extraction using a published native CLI."""

from __future__ import annotations

import argparse
import hashlib
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from native_journey import FIXTURE_KEY, ROOT, fixture

SELECTED = "long-directory/" * 12 + "可莉.bin"
PAYLOAD = bytes(range(256)) + b"\x00workspace\xff"
FIXTURES = Path(__file__).with_name("fixtures")


class WorkspaceJourney(unittest.TestCase):
    binary: Path
    work: Path

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory(dir=ROOT / ".temp", prefix="workspace-native-")
        self.addCleanup(temporary.cleanup)
        self.work = Path(temporary.name)

    def cli(self, origin: str, selected: str, output: Path) -> subprocess.CompletedProcess[bytes]:
        env = {key: value for key, value in os.environ.items() if not key.upper().startswith("MAGENTS_")}
        env.update(MAGENTS_API_KEY=FIXTURE_KEY, MAGENTS_API_URL=origin)
        return subprocess.run(
            [str(self.binary), "sessions", "workspace", "file", "session_1", selected, "--output", str(output)],
            cwd=self.work, env=env, capture_output=True, timeout=20, check=False,
        )

    def download(self, content: bytes, output: Path, selected: str = SELECTED) -> subprocess.CompletedProcess[bytes]:
        headers = {"Content-Type": "application/zstd", "X-Snapshot-Sha256": hashlib.sha256(content).hexdigest()}
        with fixture(content, headers=headers) as (origin, requests):
            result = self.cli(origin, selected, output)
        self.assertEqual(len(requests), 1, result.stderr.decode(errors="replace"))
        self.assertEqual((requests[0].method, requests[0].path), ("GET", "/v1/sessions/session_1/workspace/archive"))
        self.assertEqual(requests[0].headers.get("authorization"), f"Bearer {FIXTURE_KEY}")
        return result

    def test_unicode_long_path_and_exact_binary_content(self) -> None:
        output = self.work / "selected.bin"
        result = self.download((FIXTURES / "workspace-valid.tar.zst").read_bytes(), output)
        self.assertEqual(result.returncode, 0, result.stderr.decode(errors="replace"))
        self.assertEqual(output.read_bytes(), PAYLOAD)
        self.assertEqual(result.stdout, b"")
        with fixture(b"") as (origin, requests):
            result = self.cli(origin, SELECTED, output)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(requests, [])
        self.assertEqual(output.read_bytes(), PAYLOAD)

    def test_invalid_snapshots_never_publish_selected_bytes(self) -> None:
        valid = (FIXTURES / "workspace-valid.tar.zst").read_bytes()
        variants = [
            ("bad-manifest", (FIXTURES / "workspace-bad-manifest.tar.zst").read_bytes()),
            ("nonfinal-manifest", (FIXTURES / "workspace-nonfinal-manifest.tar.zst").read_bytes()),
            ("truncated", valid[: len(valid) // 2]),
            ("missing-file", valid),
        ]
        for name, content in variants:
            with self.subTest(name=name):
                output = self.work / (name + ".bin")
                result = self.download(content, output, "missing.bin" if name == "missing-file" else SELECTED)
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(output.exists())
                self.assertEqual(result.stdout, b"")
                self.assertEqual(list(self.work.iterdir()), [])

    def test_non_normalized_selector_fails_without_network(self) -> None:
        with fixture(b"") as (origin, requests):
            for selected in ("../file", "/file", "a//b", "a/./b", "a\\b", "C:/file"):
                result = self.cli(origin, selected, self.work / "rejected.bin")
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse((self.work / "rejected.bin").exists())
        self.assertEqual(requests, [])


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    arguments = parser.parse_args()
    WorkspaceJourney.binary = arguments.binary.resolve(strict=True)
    (ROOT / ".temp").mkdir(exist_ok=True)
    unittest.main(argv=[__file__, "-v"])


if __name__ == "__main__":
    main()

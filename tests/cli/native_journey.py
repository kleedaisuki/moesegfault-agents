"""Run wire-level CLI acceptance against an actual platform executable."""

from __future__ import annotations

import argparse
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import tempfile
from threading import Thread
from typing import Any
import unittest
from urllib.parse import parse_qs, urlsplit

ROOT = Path(__file__).resolve().parents[2]
FIXTURE_KEY = "fixture-only-key"
JsonObject = dict[str, Any]


@dataclass(frozen=True)
class Request:
    method: str
    path: str
    headers: Mapping[str, str]
    body: bytes

    def json(self) -> JsonObject:
        return json.loads(self.body)


@contextmanager
def fixture(
    body: bytes, status: int = 200, headers: Mapping[str, str] | None = None,
) -> Iterator[tuple[str, list[Request]]]:
    seen: list[Request] = []
    reply = {"Content-Type": "application/json", **(headers or {})}

    class Handler(BaseHTTPRequestHandler):
        def handle_request(self) -> None:
            request_headers = {name.lower(): value for name, value in self.headers.items()}
            payload = self.rfile.read(int(request_headers.get("content-length", "0")))
            seen.append(Request(self.command, self.path, request_headers, payload))
            self.send_response(status)
            for name, value in reply.items():
                self.send_header(name, value)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            try:
                # Deliberately fragment UTF-8 and SSE delimiters at transport boundaries.
                step = 7 if reply["Content-Type"] == "text/event-stream" else 65536
                for offset in range(0, len(body), step):
                    self.wfile.write(body[offset : offset + step])
            except (BrokenPipeError, ConnectionResetError):
                pass

        do_GET = do_POST = do_PATCH = do_DELETE = handle_request

        def log_message(self, format: str, *args: object) -> None:
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", seen
        finally:
            server.shutdown()
            thread.join()


class NativeJourney(unittest.TestCase):
    binary: Path
    version: str
    work: Path

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory(dir=ROOT / ".temp", prefix="magents-native-")
        self.addCleanup(temporary.cleanup)
        self.work = Path(temporary.name)

    def cli(self, *args: str, origin: str | None = None, stdin: bytes = b"") -> subprocess.CompletedProcess[bytes]:
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith("MAGENTS_")}
        for name in ("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "TMPDIR", "TEMP", "TMP"):
            env[name] = str(self.work)
        if origin is not None:
            env.update(MAGENTS_API_KEY=FIXTURE_KEY, MAGENTS_API_URL=origin)
        return subprocess.run([str(self.binary), *args], input=stdin, env=env, cwd=self.work,
                              capture_output=True, timeout=20, check=False)

    def ok(self, result: subprocess.CompletedProcess[bytes]) -> bytes:
        self.assertEqual(result.returncode, 0, result.stderr.decode("utf-8", errors="replace"))
        return result.stdout

    def request(self, *args: str, response: bytes, status: int = 200, stdin: bytes = b"",
                headers: Mapping[str, str] | None = None) -> tuple[subprocess.CompletedProcess[bytes], Request]:
        with fixture(response, status, headers) as (origin, seen):
            result = self.cli(*args, stdin=stdin, origin=origin)
        self.assertEqual(len(seen), 1, result.stderr.decode("utf-8", errors="replace"))
        self.assertEqual(seen[0].headers.get("authorization"), f"Bearer {FIXTURE_KEY}")
        self.assertEqual(seen[0].headers.get("user-agent"), f"magents/{self.version}")
        return result, seen[0]

    def test_offline_discovery_and_configuration(self) -> None:
        self.assertEqual(self.ok(self.cli("--version")), f"magents {self.version}\n".encode("utf-8"))
        root_help = self.ok(self.cli("--help"))
        self.assertIn(f"Usage: {self.binary.name} [OPTIONS] <COMMAND>\n".encode("utf-8"), root_help)
        self.assertNotIn(b"\r", root_help)
        self.assertFalse(root_help.startswith(b"\xef\xbb\xbf"))
        root_help.decode("utf-8", errors="strict")
        for command in (("agents", "validate"), ("responses", "compact"), ("conversations", "items", "list"),
                        ("space", "files", "upload"), ("sessions", "workspace", "file"), ("skills",)):
            help_output = self.ok(self.cli(*command, "--help"))
            self.assertIn(b"Usage:", help_output)
            self.assertNotIn(b"\r", help_output)
        missing_command = self.cli("not-a-command")
        self.assertEqual(missing_command.returncode, 2)
        self.assertNotIn(b"\r", missing_command.stderr)
        missing_command.stderr.decode("utf-8", errors="strict")
        destination = self.work / "agent.toml"
        self.ok(self.cli("agents", "init"))
        original = destination.read_bytes()
        self.assertEqual(json.loads(self.ok(self.cli("agents", "validate", "-",
                                                    stdin=original))), {"valid": True, "schema_version": 1})
        self.assertNotEqual(self.cli("agents", "init").returncode, 0)
        self.assertEqual(destination.read_bytes(), original)
        bad = self.cli("agents", "validate", "-", stdin=b"api_key = 'must-not-echo-credential'\n")
        self.assertNotEqual(bad.returncode, 0)
        self.assertNotIn(b"must-not-echo-credential", bad.stderr + bad.stdout)
        bad = self.cli("responses", "run", "agent", "message", "--session", "../invalid")
        self.assertIn(b"Identifier", bad.stderr)

    def test_responses_submission_and_recovery(self) -> None:
        payload = {"model": "agent", "previous_response_id": "resp_1", "input": [
            {"type": "function_call_output", "call_id": "call_1", "output": "研究"}],
            "tools": [{"type": "function", "name": "look_up", "parameters": {"type": "object"}}]}
        returned = {"id": "resp_2", "status": "failed", "output": [], "error": {"message": "provider-private"}}
        result, req = self.request("responses", "create", "-", "--idempotency-key", "accepted-request",
                                   "--session", "session_1", response=json.dumps(returned).encode(),
                                   stdin=json.dumps(payload).encode())
        self.assertEqual((req.method, req.path), ("POST", "/v1/responses"))
        self.assertEqual(req.headers.get("idempotency-key"), "accepted-request")
        self.assertEqual(req.headers.get("x-agents-session"), "session_1")
        self.assertEqual(req.json(), payload)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stdout), returned)
        self.assertNotIn(b"provider-private", result.stderr)
        observed, req = self.request("responses", "show", "resp_2", response=json.dumps(returned).encode())
        self.assertEqual((req.method, req.path), ("GET", "/v1/responses/resp_2"))
        self.assertEqual(json.loads(self.ok(observed)), returned)

    def test_streaming_terminal_and_resume_cursor(self) -> None:
        def event(value: JsonObject) -> bytes:
            return ("data: " + json.dumps(value, ensure_ascii=False) + "\r\n\r\n").encode()

        part = {"type": "response.output_text.delta", "delta": "你好🌱", "sequence_number": 18}
        terminal = {"type": "response.completed", "sequence_number": 19,
                    "response": {"id": "resp_1", "status": "completed", "usage": {"output_tokens": 4}}}
        sse = {"Content-Type": "text/event-stream", "X-Agents-Session": "session_1"}
        result, req = self.request("responses", "show", "resp_1", "--stream", "--events", "--starting-after", "17",
                                   response=event(part) + event(terminal), headers=sse)
        self.assertEqual(req.method, "GET")
        url = urlsplit(req.path)
        self.assertEqual(url.path, "/v1/responses/resp_1")
        self.assertEqual(parse_qs(url.query), {"stream": ["true"], "starting_after": ["17"]})
        self.assertEqual([json.loads(line) for line in self.ok(result).splitlines()], [part, terminal])
        result, _ = self.request("responses", "show", "resp_1", "--stream",
                                 response=event(part) + b"data: [DONE]\n\n", headers=sse)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("你好🌱".encode(), result.stdout)

    def test_count_compact_and_conversations_wire(self) -> None:
        payload = {"model": "agent", "input": [{"role": "user", "content": "keep me"}], "store": False}
        for command, path in (("count", "/v1/responses/input_tokens"), ("compact", "/v1/responses/compact")):
            returned = {"output": [*payload["input"], {"type": "compaction", "encrypted_content": "opaque"}]}
            options = ("--idempotency-key", "compact-1") if command == "compact" else ()
            result, req = self.request("responses", command, "-", *options,
                                       stdin=json.dumps(payload).encode(), response=json.dumps(returned).encode())
            self.assertEqual((req.method, req.path, req.json()), ("POST", path, payload))
            self.assertEqual(req.headers.get("idempotency-key"), "compact-1" if options else None)
            self.assertEqual(json.loads(self.ok(result)), returned)
        metadata = {"metadata": {"name": "fixture"}}
        result, req = self.request("conversations", "update", "conv_1", "-", stdin=json.dumps(metadata).encode(),
                                   response=b'{"id":"conv_1"}')
        self.assertEqual((req.method, req.path, req.json()), ("POST", "/v1/conversations/conv_1", metadata))
        self.assertEqual(json.loads(self.ok(result)), {"id": "conv_1"})
        result, req = self.request("containers", "delete", "cntr_1", response=b'{"deleted":true}')
        self.assertEqual((req.method, req.path), ("DELETE", "/v1/containers/cntr_1"))
        self.assertEqual(json.loads(self.ok(result)), {"deleted": True})

    def test_space_binary_receipts_and_no_clobber(self) -> None:
        content = bytes(range(251)) * 757
        source = self.work / "binary.dat"
        source.write_bytes(content)
        digest = hashlib.sha256(content).hexdigest()
        file = {"id": "file_1", "bytes": len(content), "sha256": digest}
        result, req = self.request("space", "files", "upload", str(source), "--name", "研究 notes.bin",
                                   response=json.dumps(file).encode())
        url = urlsplit(req.path)
        self.assertEqual((req.method, url.path), ("POST", "/v1/space/files"))
        self.assertEqual(parse_qs(url.query), {"filename": ["研究 notes.bin"], "purpose": ["user_data"]})
        self.assertEqual(req.headers.get("x-content-sha256"), digest)
        self.assertEqual(req.body, content)
        self.assertEqual(json.loads(self.ok(result)), file)

        output = self.work / "version.tar.zst"
        request_args = ("space", "versions", "download", "wv_1", "--output", str(output))
        result, req = self.request(*request_args, response=content,
                                   headers={"X-Snapshot-Sha256": "0" * 64, "Content-Type": "application/zstd"})
        self.assertEqual((req.method, req.path), ("GET", "/v1/space/workspace-versions/wv_1/content"))
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(output.exists())
        result, _ = self.request(*request_args, response=content,
                                 headers={"X-Snapshot-Sha256": digest, "Content-Type": "application/zstd"})
        self.ok(result)
        self.assertEqual(output.read_bytes(), content)
        with fixture(b"") as (origin, _):
            self.assertNotEqual(self.cli(*request_args, origin=origin).returncode, 0)
        self.assertEqual(output.read_bytes(), content)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path, help="Published executable, not a dotnet app host")
    parser.add_argument("--version", default="0.3.0")
    args = parser.parse_args()
    NativeJourney.binary = args.binary.resolve(strict=True)
    NativeJourney.version = args.version
    (ROOT / ".temp").mkdir(exist_ok=True)
    unittest.main(argv=[__file__, "-v"])


if __name__ == "__main__":
    main()

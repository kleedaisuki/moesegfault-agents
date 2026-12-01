"""Run the native Responses Code Interpreter journey against an isolated daemon image."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import secrets
import subprocess
import time
from typing import Sequence
import urllib.error
import urllib.request
import uuid

ROOT = Path(__file__).resolve().parents[1]


def command(arguments: Sequence[str]) -> str:
    return subprocess.check_output(list(arguments), cwd=ROOT, text=True).strip()


def wait_ready(origin: str, token: str) -> None:
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        request = urllib.request.Request(origin + "/health", headers={"Authorization": "Bearer " + token})
        try:
            with urllib.request.urlopen(request, timeout=3) as response:
                if response.status == 200:
                    return
        except (urllib.error.URLError, TimeoutError):
            time.sleep(0.2)
    raise RuntimeError("The isolated workspace daemon did not become ready")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image", default="magents-workspace-native-acceptance:local")
    parser.add_argument("--build", action="store_true", help="Build container/Dockerfile before acceptance")
    arguments = parser.parse_args()
    artifacts = ROOT / ".temp" / "code-native-acceptance"
    artifacts.mkdir(parents=True, exist_ok=True)
    if arguments.build:
        subprocess.run(["docker", "build", "-f", "container/Dockerfile", "-t", arguments.image, "."], cwd=ROOT, check=True)
    name = "magents-code-acceptance-" + uuid.uuid4().hex[:12]
    token = secrets.token_urlsafe(40)
    revision = command(["git", "rev-parse", "HEAD"])
    allocation = json.dumps({"memory_limit": "1g", "application_class": "Session", "image_source": revision})
    subprocess.run([
        "docker", "run", "--detach", "--rm", "--name", name,
        "--memory", "1g", "--memory-swap", "1g", "--publish", "127.0.0.1::8080",
        "--env", "MAGENTS_DAEMON_TOKEN=" + token,
        "--env", "MAGENTS_CF_ALLOCATION=" + allocation,
        arguments.image,
    ], cwd=ROOT, check=True, stdout=subprocess.DEVNULL)
    try:
        port = command(["docker", "port", name, "8080/tcp"]).rsplit(":", 1)[1]
        origin = "http://127.0.0.1:" + port
        wait_ready(origin, token)
        environment = {**os.environ, "MAGENTS_CODE_EXECUTOR_ORIGIN": origin, "MAGENTS_CODE_EXECUTOR_TOKEN": token}
        log = artifacts / "journey.log"
        with log.open("w", encoding="utf-8") as output:
            result = subprocess.run(["node", "--test", "tests/worker-typescript/code-real.test.mjs"], cwd=ROOT, env=environment, stdout=output, stderr=subprocess.STDOUT, check=False)
        print(log.relative_to(ROOT))
        if result.returncode:
            print(log.read_text(encoding="utf-8"))
            raise SystemExit(result.returncode)
    finally:
        with (artifacts / "daemon.log").open("w", encoding="utf-8") as output:
            subprocess.run(["docker", "logs", name], cwd=ROOT, stdout=output, stderr=subprocess.STDOUT, check=False)
        subprocess.run(["docker", "rm", "--force", name], cwd=ROOT, check=False, stdout=subprocess.DEVNULL)


if __name__ == "__main__":
    main()

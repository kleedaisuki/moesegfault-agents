"""Compare command discovery and option contracts against the released CLI."""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import re
import subprocess

OPTION = re.compile(r"^\s+(?:-[A-Za-z], )?--([a-z][a-z-]*)", re.MULTILINE)


def help_text(binary: Path, path: list[str], *, subcommand: bool = False) -> str:
    command = [str(binary), "help", *path] if subcommand else [str(binary), *path, "--help"]
    result = subprocess.run(command, capture_output=True, text=True, check=False, timeout=10)
    assert result.returncode == 0, (command, result.returncode, result.stderr)
    return result.stdout


def children(source: str) -> dict[str, str]:
    result: dict[str, str] = {}
    if "\nCommands:\n" not in source:
        return result
    section = source.split("\nCommands:\n", 1)[1].split("\n\n", 1)[0]
    for line in section.splitlines():
        fields = line.strip().split(None, 1)
        if fields:
            result[fields[0]] = fields[1] if len(fields) == 2 else ""
    return result


def compare(reference: Path, binary: Path) -> int:
    pending: list[list[str]] = [[]]
    count = 0
    while pending:
        path = pending.pop(0)
        old = help_text(reference, path)
        new = help_text(binary, path)
        assert set(OPTION.findall(old)) == set(OPTION.findall(new)), (path, "option names drift")
        assert old.split("Usage:", 1)[0].strip() == new.split("Usage:", 1)[0].strip(), (path, "description drift")
        old_children, new_children = children(old), children(new)
        assert old_children == new_children, (path, old_children, new_children)
        assert help_text(binary, path, subcommand=True) == new, (path, "help subcommand drift")
        child_prefix = [*path, "fixture"] if path == ["conversations", "items"] else path
        pending.extend([*child_prefix, name] for name in old_children if name != "help")
        count += 1
    return count


def validate_arguments(reference: Path, binary: Path) -> int:
    cases: list[list[str]] = [
        [], ["models", "--version"], ["--version", "models"],
        ["run", "agent", "help"], ["keys", "create", "help"],
        ["space", "rename", "help"], ["conversations", "items", "help", "list"],
        ["responses", "create", "-", "--events"],
        ["responses", "show", "r", "--starting-after", "0"],
        ["responses", "show", "r", "--stream", "--starting-after", "+1"],
        ["responses", "show", "r", "--stream", "--starting-after=-0"],
        ["responses", "inputs", "r", "--limit", "+1"],
        ["responses", "inputs", "r", "--limit", " 1"],
        ["responses", "inputs", "r", "--limit", "0"],
        ["responses", "inputs", "r", "--limit", "101"],
        ["conversations", "items", "c", "list", "--order", "invalid"],
        ["sessions", "export", "s", "--format", "text", "-o", "-"],
        ["sessions", "export", "s", "--format", "markdown", "-o", "-"],
        ["diagnostics", "--upload"], ["diagnostics", "--consent"],
        ["byok", "add", "deepseek", "--base-url", "https://p.test"],
        ["byok", "set", "key", "--protocol", "openai"],
        ["keys", "create", "name", "--api-url", "-foo"],
        ["agents", "show", "../account"], ["sessions", "list", "--unknown"],
    ]
    environment = dict(os.environ, MAGENTS_API_KEY="")
    for case in cases:
        old = subprocess.run([str(reference), *case], input="{}", env=environment,
                             capture_output=True, text=True, check=False, timeout=10)
        new = subprocess.run([str(binary), *case], input="{}", env=environment,
                             capture_output=True, text=True, check=False, timeout=10)
        assert old.returncode == new.returncode, (case, old.returncode, new.returncode, new.stderr)
        if not case:
            assert old.stdout == new.stdout == "", "missing-command help must go to stderr"
    return len(cases)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reference", type=Path, required=True)
    parser.add_argument("--binary", type=Path, required=True)
    args = parser.parse_args()
    count = compare(args.reference.resolve(), args.binary.resolve())
    validation_count = validate_arguments(args.reference.resolve(), args.binary.resolve())
    print(f"PASS: {count} help paths and {validation_count} argument/exit contracts match the reference")


if __name__ == "__main__":
    main()

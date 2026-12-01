"""Compare native Worker numeric schema decisions with the archived Rust policy."""
from __future__ import annotations

import os
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
ORACLE = ROOT / ".temp" / "schema-number-oracle"
MANIFEST = '''[package]
name = "schema-number-oracle"
version = "0.0.0"
edition = "2024"
[workspace]
[dependencies]
jsonschema = { version="=0.49.9", default-features=false, features=["arbitrary-precision"] }
serde_json = { version="=1.0.154", features=["arbitrary_precision"] }
percent-encoding="2"
'''
SOURCE = '''#[path="../../../legacy/crates/agents-worker/src/responses_schema.rs"]
mod policy;
use std::io::{self,BufRead};
fn main(){for line in io::stdin().lock().lines(){
 let value:serde_json::Value=serde_json::from_str(&line.unwrap()).unwrap();
 let valid=if value["op"]=="schema" {policy::validate_schema(&value["schema"]).is_ok()}
 else {policy::validate_instance(&value["schema"],&value["instance"]).is_ok()};
 println!("{}",valid);
}}
'''


def main() -> None:
    (ORACLE / "src").mkdir(parents=True, exist_ok=True)
    (ORACLE / "Cargo.toml").write_text(MANIFEST, encoding="utf-8")
    (ORACLE / "src" / "main.rs").write_text(SOURCE, encoding="utf-8")
    env = dict(os.environ, CARGO_TARGET_DIR=str(ROOT / "target"))
    subprocess.run(
        ["cargo", "+stable", "build", "--manifest-path", str(ORACLE / "Cargo.toml")],
        cwd=ROOT, env=env, check=True,
    )
    env["SCHEMA_NUMBER_ORACLE"] = str(ROOT / "target" / "debug" / "schema-number-oracle")
    subprocess.run(
        ["node", "--test", "tests/worker-typescript/schema-numbers.test.mjs"],
        cwd=ROOT, env=env, check=True,
    )


if __name__ == "__main__":
    main()

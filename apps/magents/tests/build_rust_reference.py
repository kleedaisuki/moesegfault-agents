"""Build the archived CLI with only an added isolated TLS test-CA trust anchor."""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import shutil
from pathlib import Path
import subprocess
import tarfile

ROOT: Path = Path(__file__).resolve().parents[3]
PUBLISHED_SOURCE: str = 'bb18283f80cdc1a9cf87a020de174eb828fc0a8c'
ANCHOR: str = '.redirect(reqwest::redirect::Policy::none())'
TRUST: str = '\n            .add_root_certificate(reqwest::Certificate::from_pem(&std::fs::read(std::env::var("MAGENTS_OAUTH_TEST_CA")?)?)?)'


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', default=PUBLISHED_SOURCE)
    parser.add_argument('--output', type=Path, default=ROOT / '.temp/cli-oauth-reference')
    parser.add_argument('--toolchain', default='stable')
    args = parser.parse_args()
    source: str = subprocess.check_output(['git', 'rev-parse', '--verify', f'{args.source}^{{commit}}'], cwd=ROOT, text=True).strip()
    output: Path = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    archive: bytes = subprocess.check_output(['git', 'archive', '--format=tar', source], cwd=ROOT)
    with tarfile.open(fileobj=io.BytesIO(archive)) as bundle:
        bundle.extractall(output, filter='data')
    instrumentation: dict[str, dict[str, str | int]] = {}
    for relative in ('crates/magents/src/auth.rs', 'crates/magents/src/client.rs'):
        path = output / relative
        original = path.read_text()
        count = original.count(ANCHOR)
        if count == 0:
            raise ValueError(f'No original HTTP client builder found: {relative}')
        patched = original.replace(ANCHOR, ANCHOR + TRUST)
        path.write_text(patched)
        instrumentation[relative] = {'trusted_ca_insertions': count,
                                     'original_sha256': hashlib.sha256(original.encode()).hexdigest(),
                                     'instrumented_sha256': hashlib.sha256(patched.encode()).hexdigest()}
    environment = dict(os.environ, RUSTUP_TOOLCHAIN=args.toolchain, CARGO_TARGET_DIR=str(ROOT / 'target'))
    subprocess.run(['cargo', 'build', '--locked', '--manifest-path', str(output / 'Cargo.toml'), '-p', 'magents'], cwd=ROOT, env=environment, check=True)
    binary: Path = output / ('magents.exe' if os.name == 'nt' else 'magents')
    shutil.copy2(ROOT / 'target/debug' / binary.name, binary)
    metadata: dict[str, object] = {
        'reference_source': source, 'transport_instrumentation': 'add_root_certificate(MAGENTS_OAUTH_TEST_CA)',
        'unchanged': ['OIDC metadata and JWT verification', 'PKCE and callback binding', 'OS credential store', 'refresh rotation'],
        'files': instrumentation,
        'compiler': subprocess.check_output(['rustc', '--version'], env=environment, text=True).strip(),
        'binary': str(binary), 'binary_sha256': hashlib.sha256(binary.read_bytes()).hexdigest(),
    }
    (output / 'REFERENCE-INFO.json').write_text(json.dumps(metadata, indent=2) + '\n')
    print(json.dumps(metadata, indent=2))


if __name__ == '__main__':
    main()

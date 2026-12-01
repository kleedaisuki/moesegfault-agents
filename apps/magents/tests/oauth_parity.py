"""Compare real CLI TLS/OAuth/keyring journeys against the CA-instrumented archive."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import time

from oauth_cases import ACCEPTED_CASES, CASES

ROOT: Path = Path(__file__).resolve().parents[3]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--binary', type=Path, required=True)
    parser.add_argument('--reference', type=Path, required=True)
    parser.add_argument('--case', choices=CASES, action='append')
    parser.add_argument('--output', type=Path, default=ROOT / '.temp/cli-oauth-parity')
    args = parser.parse_args()
    output: Path = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    binaries: dict[str, Path] = {'reference': args.reference.resolve(), 'native-aot': args.binary.resolve()}
    records: list[dict[str, object]] = []
    for case in args.case or CASES:
        expected = 'accepted' if case in ACCEPTED_CASES else 'rejected'
        for implementation, binary in binaries.items():
            started = time.monotonic()
            result = subprocess.run([sys.executable, str(ROOT / 'apps/magents/tests/oauth_journey.py'),
                                     '--binary', str(binary), '--case', case, '--expect', expected],
                                    cwd=ROOT, capture_output=True, text=True, timeout=60)
            log = output / f'{case}.{implementation}.log'
            log.write_text(result.stdout + result.stderr)
            record: dict[str, object] = {
                'case': case, 'implementation': implementation, 'expected': expected,
                'passed': result.returncode == 0, 'elapsed_seconds': round(time.monotonic() - started, 3),
                'log': str(log.relative_to(ROOT)),
            }
            records.append(record)
            print(f"{case}: {implementation} {expected} {'PASS' if record['passed'] else 'FAIL'}", flush=True)
    report: dict[str, object] = {
        'reference_scope': 'Archived app and lockfile, with only an isolated test CA added to HTTP client trust',
        'binaries': {name: {'path': str(binary), 'sha256': hashlib.sha256(binary.read_bytes()).hexdigest()}
                     for name, binary in binaries.items()},
        'records': records,
    }
    (output / 'result.json').write_text(json.dumps(report, indent=2) + '\n')
    failed = [record for record in records if not record['passed']]
    if failed:
        raise SystemExit(f'{len(failed)} OAuth case(s) failed; inspect {output / "result.json"}')
    print(f'PASS: {len(records) // 2} cases agree on both real TLS/OAuth/native credential journeys')


if __name__ == '__main__':
    main()

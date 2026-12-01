"""Derive one native plain vocabulary and profile-specific added-token metadata."""
from __future__ import annotations
import gzip
import hashlib
import json
from pathlib import Path
from typing import Any

ROOT: Path = Path(__file__).resolve().parents[2]
ASSETS: Path = ROOT / 'apps/worker/assets/deepseek'
PLAIN_HASH: str = 'b64f58e1ec67577c2fc4b6b93689b12da288a974e46c088bad52ae6e5defe5f8'


def main() -> None:
    manifest: dict[str, Any] = json.loads((ASSETS / 'manifest.json').read_text(encoding='utf-8'))
    plain: bytes | None = None
    names: dict[str, set[str]] = {}
    for profile in ('v4', 'v41'):
        compressed: bytes = (ASSETS / f'{profile}.json.gz').read_bytes()
        raw: bytes = gzip.decompress(compressed)
        assert hashlib.sha256(raw).hexdigest() == manifest[profile]['sha256']
        assert hashlib.sha256(compressed).hexdigest() == manifest[profile]['gzip_sha256']
        value: dict[str, Any] = json.loads(raw)
        names[profile] = {item['content'] for item in value['added_tokens']}
        value['added_tokens'] = []
        canonical: bytes = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode('utf-8')
        assert hashlib.sha256(canonical).hexdigest() == PLAIN_HASH
        assert plain is None or canonical == plain
        plain = canonical
    assert plain is not None
    compressed_plain: bytes = gzip.compress(plain, compresslevel=9, mtime=0)
    (ASSETS / 'plain.json.gz').write_bytes(compressed_plain)
    common: set[str] = names['v4'] & names['v41']
    metadata: dict[str, Any] = {
        'plain_sha256': PLAIN_HASH,
        'plain_bytes': len(plain),
        'gzip_sha256': hashlib.sha256(compressed_plain).hexdigest(),
        'gzip_bytes': len(compressed_plain),
        'common': sorted(common),
        'v4': sorted(names['v4'] - common),
        'v41': sorted(names['v41'] - common),
        'source_sha256': {profile: manifest[profile]['sha256'] for profile in ('v4', 'v41')},
    }
    (ASSETS / 'plain-metadata.json').write_text(json.dumps(metadata, ensure_ascii=False, indent=2)+'\n', encoding='utf-8')
    print(json.dumps({key: metadata[key] for key in ('plain_bytes', 'gzip_bytes', 'plain_sha256')}))


if __name__ == '__main__':
    main()

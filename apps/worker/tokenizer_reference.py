"""Generate offline plain-token vectors with the pinned Rust Hugging Face binding."""
from __future__ import annotations
import argparse
import gzip
import hashlib
import json
from pathlib import Path
import random
import subprocess
from typing import Any
from tokenizers import Tokenizer

ROOT: Path = Path(__file__).resolve().parents[2]


def main() -> None:
    parser: argparse.ArgumentParser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=ROOT / 'tests/fixtures/deepseek-plain-count.json')
    parser.add_argument('--recipe-renderer', type=Path, help='Original Rust recipe renderer using the JSONL protocol documented below')
    parser.add_argument('--recipe-fixtures', type=Path, default=ROOT / 'tests/fixtures/deepseek-recipe-count.json')
    parser.add_argument('--chunks-renderer', type=Path, help='Original Rust text-splitter renderer using the JSONL protocol documented below')
    parser.add_argument('--chunks-fixtures', type=Path, default=ROOT / 'tests/fixtures/deepseek-chunks.json')
    args: argparse.Namespace = parser.parse_args()
    if args.recipe_renderer is not None:
        regenerate_recipe(args.recipe_renderer, args.recipe_fixtures)
        return
    if args.chunks_renderer is not None:
        regenerate_chunks(args.chunks_renderer, args.chunks_fixtures)
        return
    data: bytes = gzip.decompress((ROOT / 'apps/worker/assets/deepseek/v41.json.gz').read_bytes())
    assert hashlib.sha256(data).hexdigest() == '81f64d1248a68ce3663e07ab3ee48b851e5df0e32d27cb98e4c9a268151e8d99'
    definition: dict[str, Any] = json.loads(data)
    definition['added_tokens'] = []
    tokenizer: Tokenizer = Tokenizer.from_str(json.dumps(definition))
    rng: random.Random = random.Random(935817)
    units: list[str] = ['a', 'foo', '1234567', '123.456e-07', '世界', 'かな', 'カナ', '한글', 'é', 'e\u0301', '\u00a0', '\u2003', '\r\n', '\t', '  ', '!hello', '@foo', '🙂', '👩\u200d💻', '𐍈', '१२३४५६७', '\u0000', '<｜Assistant｜>', '<think>', '</think>', '｜DSML｜', '<｜image｜>']
    strings: list[str] = ['', *units, *(a+b for a in units[:13] for b in units[:13])]
    strings.extend(''.join(rng.choices(units,k=rng.randint(2,40))) for _ in range(100))
    fixtures: list[dict[str, Any]] = [{'text': text, 'tokens': len(tokenizer.encode(text, add_special_tokens=False).ids)} for text in strings]
    args.output.parent.mkdir(parents=True,exist_ok=True)
    args.output.write_text(json.dumps({'reference':'tokenizers==0.23.2 Python binding (Rust tokenizer)', 'tokenizer_sha256':hashlib.sha256(data).hexdigest(), 'added_tokens':False,'api_calls':0,'fixtures':fixtures},ensure_ascii=False,indent=2)+'\n',encoding='utf-8')


def regenerate_recipe(renderer: Path, destination: Path) -> None:
    """Renderer: {model,body} JSONL in, {prompt,ranges:[[byte_start,byte_end]]}|{error} out."""
    corpus: dict[str, Any] = json.loads(destination.read_text(encoding='utf-8'))
    fixtures: list[dict[str, Any]] = corpus['fixtures']
    requests: str = ''.join('{"model":'+json.dumps(item['body']['model'])+',"body":'+item['wire']+'}\n' for item in fixtures)
    rendered: list[str] = subprocess.check_output([str(renderer.resolve())], input=requests, text=True, cwd=ROOT).splitlines()
    assert len(rendered) == len(fixtures)
    tokenizers: dict[str, tuple[Tokenizer, dict[str, int]]] = {}
    for item, line in zip(fixtures, rendered, strict=True):
        model: str = item['body']['model']
        version: str = 'v4' if model == 'deepseek-v4-pro' else 'v41'
        if version not in tokenizers:
            definition: dict[str, Any] = json.loads(gzip.decompress((ROOT / f'apps/worker/assets/deepseek/{version}.json.gz').read_bytes()))
            special: dict[str, int] = {token['content']: token['id'] for token in definition['added_tokens']}
            definition['added_tokens'] = []
            tokenizers[version] = (Tokenizer.from_str(json.dumps(definition)), special)
        tokenizer, special = tokenizers[version]
        result: dict[str, Any] = json.loads(line)
        for key in ('input_tokens', 'prompt_sha256', 'error'):
            item.pop(key, None)
        if 'error' in result:
            item['error'] = result['error']
            continue
        prompt: bytes = result['prompt'].encode('utf-8')
        count: int = 0
        start: int = 0
        for begin, end in result['ranges']:
            count += len(tokenizer.encode(prompt[start:begin].decode('utf-8'), add_special_tokens=False).ids)
            assert prompt[begin:end].decode('utf-8') in special
            count += 1
            start = end
        count += len(tokenizer.encode(prompt[start:].decode('utf-8'), add_special_tokens=False).ids)
        item.update({'input_tokens': count, 'prompt_sha256': hashlib.sha256(prompt).hexdigest()})
    destination.write_text(json.dumps(corpus, ensure_ascii=False, indent=2)+'\n', encoding='utf-8')


def regenerate_chunks(renderer: Path, destination: Path) -> None:
    """Renderer: {text,size,overlap} JSONL in, [{text,byte_start,byte_end}] JSONL out."""
    corpus: dict[str, Any] = json.loads(destination.read_text(encoding='utf-8'))
    fixtures: list[dict[str, Any]] = corpus['fixtures']
    requests: str = ''.join(json.dumps({key:item[key] for key in ('text','size','overlap')}, ensure_ascii=False)+'\n' for item in fixtures)
    rendered: list[str] = subprocess.check_output([str(renderer.resolve())], input=requests, text=True, cwd=ROOT).splitlines()
    assert len(rendered) == len(fixtures)
    for item, line in zip(fixtures, rendered, strict=True):
        item['chunks'] = json.loads(line)
    destination.write_text(json.dumps(corpus, ensure_ascii=False, indent=2)+'\n', encoding='utf-8')


if __name__ == '__main__':
    main()

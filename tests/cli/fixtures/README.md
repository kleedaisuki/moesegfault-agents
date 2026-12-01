# Committed workspace fixtures

These deterministic GNU tar archives use mtime/uid/gid zero and zstd level 3.
They contain `data/` plus the normalized selector `long-directory/` repeated 12
 times, followed by `可莉.bin`; its bytes are `bytes(range(256)) + b'\x00workspace\xff'`.
The GNU long-name record exercises the workspace daemon's supported framing.

The final `.magents-manifest.json` uses version 1, the selector's UTF-8 hex key,
SHA-256 and byte-length receipts, and `directory=false`, `fifo=false`, `target=null`.
`workspace-bad-manifest.tar.zst` replaces the selected digest with 64 zeroes.
`workspace-nonfinal-manifest.tar.zst` appends the regular file `data/after` after
that manifest. Acceptance computes the transport receipt from each fixture,
so malformed-snapshot cases reach extraction rather than failing HTTP integrity.

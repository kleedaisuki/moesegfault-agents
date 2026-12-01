# Native OAuth journey

`oauth_journey.py` exercises the real CLI process against a temporary HTTPS OIDC
issuer and an isolated D-Bus Secret Service. It covers discovery, the printed
manual-login URL, PKCE, loopback callbacks, RS256 ID tokens, nonce and access-token
hash verification, native credential persistence, rotating refresh tokens,
authenticated API access, status, and logout.

On Linux, install the fixture dependencies `dbus`, `gnome-keyring`,
`libsecret-1-0`, and Python `cryptography`, then run from the repository root:

```sh
python3 apps/magents/tests/oauth_journey.py --binary .temp/cli-native/magents
```

A managed build can be passed as `--binary apps/magents/bin/Debug/net10.0/magents.dll`.
The fixture launches its own bus and keyring daemon and stores all generated
certificates and keyring data below `.temp/cli-oauth-fixture`. It neither uses nor
changes the desktop user's keyring. `LD_LIBRARY_PATH` and `PATH` may point to
locally extracted dependency packages when system installation is unavailable.

Linux interactive authentication uses libsecret's Secret Service implementation;
API-key authentication does not load this library. The Secret Service lookup
attributes remain `service=dev.moesegfault.agents` and `username=<API origin>`, so
existing Rust CLI credentials are readable. Windows uses the existing Credential
Manager target `<API origin>.dev.moesegfault.agents` with UTF-16LE blobs; macOS
uses the existing generic-password Keychain service/account pair. Credentials
are never persisted as plaintext files.

## Command discovery differential

The standard-library-only command checker traverses the released CLI's help
hierarchy and compares all discovered command descriptions, children, and option
names. It also checks the candidate's equivalent `help ...` subcommands:

```sh
python3 apps/magents/tests/command_contract.py \
  --reference .temp/legacy-cli/magents --binary .temp/cli-native/magents
```

## Archived OIDC verifier parity

The archived **application** and published v0.3.0 binary explicitly permit only
RS256 ID tokens, even though their pinned `openidconnect` 4.0.1 dependency has
additional asymmetric verifiers. ES256 remains an intentional rejection; library
capability is not evidence that the CLI accepted it.

The fixture's separate CA and end-entity TLS certificate work with normal native
certificate validation. The unmodified published Rust executable uses its
compiled WebPKI roots and rejects that isolated CA (`UnknownIssuer`); it does not
honor `SSL_CERT_FILE`. Consequently a full local comparison uses the exact
published source commit and lockfile, instrumented **only** by adding that test CA
to the three existing HTTP client builders. It retains TLS verification, the
asynchronous discovery/client configuration, PKCE, JWT checks, OS keyring and
refresh behavior. Neither the published binary nor archived production files are
modified. Generated `REFERENCE-INFO.json` records the source commit, compiler,
source hashes and executable hash.

```sh
python3 apps/magents/tests/build_rust_reference.py
python3 apps/magents/tests/oauth_parity.py \
  --reference .temp/cli-oauth-reference/magents \
  --binary .temp/cli-oidc-native/magents
```

The default reference source is `bb18283f80cdc1a9cf87a020de174eb828fc0a8c`, the
commit recorded in the published Linux v0.3.0 archive. The build uses the available
`stable` toolchain by default and records its actual version; `--toolchain` can
select the original compiler when installed. Only the test-reference build reads
`MAGENTS_OAUTH_TEST_CA`. The C# product does not use this setting.

The matrix includes discovery's algorithm allowlist, the discovery-time JWKS
snapshot, key use/algorithm/ID ambiguity, an unrecognized JWK beside a valid key,
JOSE header handling, audience binding, required/fractional NumericDate claims,
nonce and access-token hash validation. It preserves the archived defaults:
`iat` must be a NumericDate but is not rejected for being in the future; `nbf` is
an ignored additional claim and `azp` does not independently restrict audience.
Every audience must still equal this native client ID, expiration and nonce are
verified, and RS256 signatures and optional SHA-256 `at_hash` remain mandatory to
verify when present. Each accepted case completes native credential persistence,
refresh rotation, authenticated API access and logout. Rejected cases prove no
credential was stored. Logs and the two executable hashes are retained under
`.temp/cli-oauth-parity`.

Observed Linux results for this change: all **26 scenarios / 52 executable
journeys** passed against the archived reference and the C# Native AOT ELF.
The reference's only transport modification is recorded in
`.temp/cli-oauth-reference/REFERENCE-INFO.json`; the matrix's actual executable
hashes and individual outcomes are in `.temp/cli-oauth-parity/result.json`.
The independently downloaded, unmodified published executable remains useful for
cross-binary native credential observation through `--reference`.

| Boundary | Preserved behavior |
| --- | --- |
| Application algorithms | RS256 accepted when advertised by discovery; ES256 rejected before signature verification |
| Underlying pinned library | Additional RS/PS, P-256/P-384 and Ed25519 implementations exist, but the CLI's explicit RS256 gate excludes them |
| TLS trust | C# uses platform trust; the published Rust binary uses compiled WebPKI roots. The reference-only CA instrumentation makes local comparison explicit rather than claiming identical trust stores |
| Platform evidence | Linux Native AOT and a real isolated Secret Service; Windows execution is handled by the separate native Windows journey |

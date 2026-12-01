# magents (C# / Native AOT)

This is the native CLI implementation of the `magents` command contract. It
uses .NET 10 Native AOT; published binaries require no installed .NET runtime.
The CLI does not call the legacy Rust binary or load a Rust shared library.

```sh
dotnet publish apps/magents/magents.csproj -c Release -r linux-x64 -o .temp/magents-publish
.temp/magents-publish/magents --help
```

Publish `win-x64` on Windows, with the Visual C++ Native AOT build prerequisites.
Linux publishing requires Clang and zlib development files. Linux interactive
OAuth login uses `libsecret-1.so.0` (Debian/Ubuntu package `libsecret-1-0`) and an
active desktop Secret Service. `MAGENTS_API_KEY` workflows do not load libsecret.
The Windows build uses Credential Manager. Existing keyring service/user and
Windows credential targets are retained; there is no plaintext token store.

On the Linux x86-64 rewrite host, the packaged executable was 7,544,368 bytes,
versus 8,340,496 bytes for published Rust v0.3.0. In 40 alternating `--version`
process launches per binary with warm filesystem cache and no network, the
Native AOT/Rust median was 8.22/7.41 ms and p90 was 9.69/10.04 ms. This measures
process startup rather than remote CLI operations and does not establish a
Windows performance result.

## Release packaging

The existing **Package magents** workflow automatically selects this implementation
when the requested checkout contains `apps/magents/magents.csproj`. It publishes
Native AOT on the Linux and Windows builders and packages the exact executables
that passed the native journeys. Published release tags must match the project
version and checkout commit; release packaging requires clean source. Metadata
records the actual tag, including manual dispatches from another branch.

Archive and checksum filenames remain compatible with previous downloads.
Manual runs without a release tag create Actions artifacts only. Historical
Rust checkouts retain their existing build/promotion workflow; `reuse_run` remains
a historical Rust promotion input. Existing release assets are never overwritten.

## Compatibility boundaries

- Command names, option names, API routes, environment settings, idempotency
  behavior, session headers and JSON payloads follow the legacy CLI.
- Text stdout/stderr are UTF-8 with LF endings on both targets. Help usage uses
  the invoked executable's basename, including `magents.exe` on Windows.
- Stream text goes to stdout; response/session/operation identities go to
  stderr. `responses ... --events` writes complete typed events as JSONL.
- Agent TOML uses the full Tomlyn parser, including multiline strings and nested
  hosted-service tables. Generated serializer metadata makes it Native AOT
  compatible. Account-only fields and credentials are not exported.
- Uploads are streamed and hashed. File and workspace downloads validate their
  integrity receipts; workspace-file extraction validates the final archive
  manifest. Outputs are private temporary files, atomically published without
  overwriting destinations. Binary stdout is explicit (`--output -`).
- OAuth uses PKCE, a registered loopback callback, state/issuer binding and
  verified ID tokens. Refresh credentials are retired before exchange, and
  rotation is serialized with the existing platform credential lock.

### Native credential interoperability

Windows retains the Rust keyring's generic target
`<canonical API base>.dev.moesegfault.agents`, UTF-16LE credential blob, and
Enterprise persistence (`CRED_PERSIST_ENTERPRISE`, value 3). The canonical base
includes its trailing slash: for example,
`https://agents.moesegfault.dev/.dev.moesegfault.agents`. The default credential
username is that same canonical base. An in-place login overwrite preserves the
existing username,
comment and target alias. Refresh deliberately retires the predecessor before
network dispatch, so its new credential does not inherit those old attributes.
The shared lock remains under `%LOCALAPPDATA%\moeSegFault\magents\data`.

`tests/oauth_journey.py --binary PATH --reference OLD_CLI` can verify that the
archived CLI reads the new native login and refresh successor, then observes
the native logout. On Windows the fixture also reads Credential Manager through
the actual Windows API and exercises metadata-preserving login overwrite. Its
temporary TLS issuer is trusted in the current user's certificate store by
default. Disposable Windows CI explicitly sets
`MAGENTS_OAUTH_FIXTURE_MACHINE_ROOT=1` to avoid interactive CurrentUser consent;
its certificate is then added to LocalMachine Root and removed by exact
thumbprint. The fixture removes its certificate and synthetic credential on exit. The
Linux branch uses an isolated real Secret Service instead. Both native CI and
release packaging run the platform's OAuth journey before packaging.

Actual Windows Server 2025 x64 validation ran the published PE, not a managed
app host, through all five native CLI and three workspace journeys. The exact
executable was also packaged by the Windows packaging helper, extracted, and
executed again. Independent seeded HTTP loopback checks used real Credential
Manager under both LocalSystem and a local standard-user token/profile:
Rust/C# credential reads, C# refresh rotation, and logout deletion in both
directions passed. Separately, the full TLS/PKCE/RS256/nonce/at_hash login,
metadata-preserving login overwrite, refresh, authenticated request and logout
journey passed under the same standard-user profile with the original Rust
CLI as credential observer. Its CurrentUser Root certificate was removed after
the test; consent was confirmed for the isolated fixture CA only. The seeded
loopback check and complete OAuth journey are separate evidence.

The accepted cross-AOT candidate has SHA-256
`66d8fa62c79aafa803fb05af6ecd51bc617ab9a4a66bb744319c58f6957e2058`.
It was compiled with the Linux-hosted .NET ILC and Windows native runtime packs,
then linked as PE32+ with `lld-link`; execution and native credential checks
were on genuine Windows under QEMU TCG. Compilation host and validation host
are distinct; the regular release workflow publishes on Windows with MSVC.

Implementation references: [Native AOT deployment](https://learn.microsoft.com/en-us/dotnet/core/deploying/native-aot/),
[Tomlyn DOM](https://xoofx.github.io/Tomlyn/docs/dom/),
[Tomlyn source generation](https://xoofx.github.io/Tomlyn/docs/source-generation/).

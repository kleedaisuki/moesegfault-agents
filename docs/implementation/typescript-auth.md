# TypeScript authentication compatibility

The native Worker implementation is in `apps/worker/src/auth.ts` and
`apps/worker/src/auth/oidc.ts`. It uses platform Web Crypto, D1, and the existing
`AuthSession` Durable Object namespace. It does not call the retired Rust Worker.

## Persistent contracts

- Secret hashes remain unpadded base64url SHA-256. API key revocation is checked
  on every request; informational `last_used_at` writes are coarsened to five
  minutes, as before.
- AES-GCM envelopes remain byte-compatible with `agents-auth`: version byte 1,
  12-byte nonce, ciphertext, 16-byte authentication tag, all base64url encoded.
  Session/login AAD contexts and existing D1 tables are unchanged. Ciphertext
  created by the Node/OpenSSL legacy fixture authenticates in the native Worker.
- Browser cookies retain their `__Host-magents_*` names, fourteen-day session
  lifetime, and same-origin mutation CSRF requirements.
- OAuth callback claims use an atomic `DELETE RETURNING` on the login
  transaction, including denied callbacks. Native client access tokens and web
  client ID tokens have distinct audience/purpose checks.
- Client assertions use native ECDSA P-256/SHA-256 with JOSE's 64-byte `r || s`
  signature format. Identity verification remains RS256 with the registered
  issuer metadata and JWK, purpose, audience, `openid` scope, and clock leeway.

## Refresh ownership

One `AuthSession` object owns each browser-session hash. Its short request
serialization boundary deliberately spans a potentially rotating OAuth token
exchange: storage transactions alone cannot serialize remote token consumption.
A persisted `refresh_inflight` marker invalidates an ambiguous predecessor after
an object restart instead of resubmitting it. Successful rotation is persisted
before clearing the marker. Logout commits local deletion before best-effort
remote revocation. The actual absolute-time alarm deletes expired D1 rows.

Cloudflare documents the 30-second `blockConcurrencyWhile` limit and recommends
it outside constructors only when external async calls must exclude intervening
state changes. The native implementation retains the old actor's particular
refresh ownership model rather than adding a general request lock to other
actors. See [Durable Object state](https://developers.cloudflare.com/durable-objects/api/state/).
Cryptographic wire framing follows [Web Cryptography](https://www.w3.org/TR/webcrypto/).

## Focused acceptance

The existing `tests/worker/auth-journey.mjs` journeys are reused by native Worker
acceptance. An isolated Miniflare run with all 31 original D1 migrations passed
`runClientAssertionJourney` and `runInvalidClientKeyJourney`: registered public
key assertion verification, nonce verification, one refresh rotation persisted
as version 1, no repeated refresh with a fresh access token, rotated-token logout
revocation, and rejection of invalid P-256 material before an upstream request.
Full Worker acceptance additionally exercises existing encrypted browser
sessions, CSRF, credential writes, denied callbacks, and physical alarm expiry.

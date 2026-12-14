# Payment Rail — Security Architecture

This document describes the security controls implemented in the Payment Rail service.

## Threat Model

The Payment Rail mediates escrow, receipts, settlement and streaming between agents.
Primary threats:

| # | Threat | Control |
|---|--------|---------|
| T1 | Unauthorized escrow creation | JWT auth + RBAC (`admin`, `agent`) |
| T2 | Replay of refresh tokens | Refresh-token rotation + revocation list |
| T3 | Cross-site request forgery | Double-submit CSRF token with HMAC signature |
| T4 | Brute-force on password endpoints | `@nestjs/throttler` dual-tier rate limits |
| T5 | Injection via request body | `SanitizePipe` + `class-validator` DTOs |
| T6 | Leak of internal info via headers | `SecurityHeadersMiddleware` (CSP, HSTS, X-Frame-Options) |
| T7 | Passwords stored in plaintext | `PasswordService` with `scrypt` + `timingSafeEqual` |
| T8 | Unlogged privileged actions | `AuditInterceptor` on every mutating request |
| T9 | Compromised or runaway payer drains its funds into escrow | Rolling spending limit per payer (`SpendingLimitService`) |

## Signer key rotation

The rail has one signing key (`BLOCKCHAIN_PRIVATE_KEY`): it sends every
transaction and signs the attestation returned with a receipt inclusion proof
(`GET /receipts/proof/:receiptHash`, field `attestation`). `SignerKeyringService`
(`src/common/blockchain/`) rotates it with an overlap window:

| variable | during a rotation |
|---|---|
| `BLOCKCHAIN_PRIVATE_KEY` | the new key |
| `BLOCKCHAIN_PREVIOUS_PRIVATE_KEY` | the key being retired |
| `SIGNER_ROTATED_AT` | ISO-8601 instant the new key took over |
| `SIGNER_OVERLAP_SECONDS` | how long the old key stays accepted, default 86400 |

After the restart the new key signs everything; the old key signs nothing. It
is only *accepted* when verifying an attestation
(`POST /receipts/proof/verify` with `attestation`), and only until
`SIGNER_ROTATED_AT + SIGNER_OVERLAP_SECONDS`: attestations issued shortly
before the switch keep verifying through the window (`role: "previous"`) and
are refused after it (`reason: "previous_signer_expired"`). The window is
measured from the configured instant, not from the restart, so restarting does
not extend it.

- `GET /admin/signer` (role `admin`) shows the current address and, during a
  rotation, the previous address with `acceptedUntil`. Keys are never returned.
- A previous key without `SIGNER_ROTATED_AT`, an unparseable instant, the same
  key twice or a malformed key stop the service at startup; the error never
  contains the key.
- Once the window is over the service logs a reminder on every start to remove
  the two rotation variables.

What rotation does **not** do: it does not move on-chain rights. `EscrowHub`
has a fixed `owner` (the deployer) and no ownership transfer, and
`emergencyClose`, which refunds use, is owner-only. A new signer can settle
and release (those calls are not restricted) but cannot refund on-chain until
the hub is redeployed or upgraded with the new owner. Fund the new address
with gas before the switch.

## Emergency pause

`PauseService` (`src/modules/ops/`) stops money from leaving towards payees
without stopping the service.

| scope | blocks (HTTP 503) | automatic jobs |
|---|---|---|
| `settlement` | `POST /settlements/batch`, `POST /settlements/:id/replay`, `POST /escrow/:id/release` | batch scheduler and retry queue do nothing; receipts and queued settlements wait |
| `streaming` | `POST /streaming/claim` | none |

Never blocked: opening, closing and cancelling an escrow, refunds, all reads.
A pause must not trap a payer's deposit. A settlement whose transaction was
already sent when the pause came is not recalled.

- `POST /admin/pause` `{ "scope": "settlement" | "streaming" | "all", "reason": "..." }`
  and `POST /admin/resume` `{ "scope": ... }`, role `admin`;
  `GET /admin/pause` shows the state with reason, actor and time.
- The switch is a row per scope in `system_flags`. It takes effect at once on
  the instance that received the call and within `PAUSE_REFRESH_MS` (5 s) on
  the others, and it survives restarts. If the table cannot be read the last
  known state is kept.
- `EMERGENCY_PAUSE=all` (or a comma-separated list of scopes) pauses from the
  environment, for the case where the API or the admin credentials are what
  failed. It cannot be lifted through the API, only by removing it and
  restarting. A misspelled value stops the service at startup.
- `GET /health` reports `paused.settlement` / `paused.streaming` and stays
  `ok`: a paused rail must not be restarted by an orchestrator. The gauge
  `payment_rail_paused{scope}` is `1` while a scope is paused.

### On-chain: the hub guardian

The API pause stops this service. `EscrowHub` has its own stop, for when the
service is not the only thing that can call the hub, or is itself the problem:

- `guardian` (the deployer at first, then `setGuardian` by the owner, typically
  a monitoring key or a fast multisig) and the owner can call `pause()`;
- only the owner can `unpause()`. A stolen guardian key can freeze payouts and
  nothing more;
- while paused, `openEscrow`, `settleBatch` and `claimStream` revert with
  `EscrowHub: paused`; `closeEscrow` and `emergencyClose` keep working, so a
  payer always gets the rest of the deposit back;
- the service treats that revert as a wait, not as a verdict on the batch: the
  settlement stays `retrying` (at the longest backoff, without using up an
  attempt) and goes through after the unpause.

### On-chain: hub ownership

`EscrowHub` and `VerdictIntegration` use two-step ownership
(`contracts/src/Ownable2Step.sol`): the owner calls
`transferOwnership(next)`, nothing changes until `next` calls
`acceptOwnership()`. A wrong address can be replaced or cancelled
(`transferOwnership(0x0)`); ownership cannot be renounced, because unpausing,
`emergencyClose` and repointing the verdict registry need an owner.

The deploying key proposes the operations multisig right after deployment
(`HUB_OWNER` in `Deploy.s.sol`) and the multisig accepts. `GET /admin/hub`
(role `admin`) shows owner, pending owner, guardian, pause state and fee, with
warnings:

| warning | meaning |
|---|---|
| `ownership_transfer_pending` | a transfer was started and not accepted yet |
| `signer_is_owner` | the service's hot signing key owns the hub; finish the hand-over |
| `hub_paused` | stopped on-chain; settlements wait in `retrying` |
| `fee_mismatch` | `feePercent` on-chain differs from the fee the rail books |
| `no_guardian` | only the owner can pause |

## Startup validation (mainnet)

`ConfigModule` runs `validateConfig` (`src/config/config-validation.ts`)
before any module is built. With `NETWORK_PROFILE=mainnet` the process refuses
to start, listing every problem at once, when:

| variable | refused when |
|---|---|
| `NODE_ENV` | not `production` |
| `CHAIN_ID` | missing, or a development/testnet id (31337, 1337, 71234) |
| `BLOCKCHAIN_RPC_URL` | missing, not `https`/`wss`, or a local host |
| `BLOCKCHAIN_PRIVATE_KEY` | missing or malformed (the fallback is the anvil key), or one of the published anvil/hardhat keys |
| `ESCROW_HUB_ADDRESS` | missing, malformed or the zero address |
| `TX_CONFIRMATIONS` | set below 6 |
| `MAX_FEE_PER_GAS_GWEI` | set to 0 (the fee cap cannot be disabled) |
| `JWT_SECRET`, `CSRF_SECRET` | missing, a default from the repository, shorter than 32 characters, or equal to each other |
| `DATABASE_PASSWORD` | missing or a default (`postgres`, ...) |
| `DATABASE_SYNCHRONIZE` | `true` without `MAINNET_ALLOW_SCHEMA_SYNC=true` |
| `CORS_ORIGINS` | missing, `*`, not `https`, or a local origin |
| `HSTS_ENABLED` | `false` |
| `WEBHOOK_ALLOW_HTTP` | `true` |

The error names the variables and never prints their values. An unknown
`NETWORK_PROFILE` is refused on every profile. The `local` and `testnet`
profiles are not checked: the values refused here are the ones that make a
development setup work without configuration.

Schema sync follows the same idea: on mainnet `synchronize` is off and the
schema comes from the migrations in `src/migrations` (docs/DATABASE.md).
`DATABASE_SYNCHRONIZE=true` together with `MAINNET_ALLOW_SCHEMA_SYNC=true` is
still accepted as a break-glass option; on the other profiles sync stays on.

## Spending limits

`POST /escrow` counts the deposit against the payer (`agentA`):

- the limit is the payer's row in `spending_limits`
  (`PUT /spending-limits/:payer`, role `admin`, body `{ "dailyLimit": "25" }`)
  or, without one, `SPENDING_LIMIT_DAILY_DEFAULT`. An empty or zero default
  means unlimited; an override of `"0"` exempts a single payer;
  `DELETE /spending-limits/:payer` removes the override;
- "spent" is the sum of deposits of the sessions the payer opened in the last
  `SPENDING_LIMIT_WINDOW_HOURS` (24), cancelled sessions excluded. The window
  rolls, it does not reset at midnight;
- a deposit that would exceed the limit is refused with `403` before anything
  is stored or sent on-chain. Check and insert run in one transaction under a
  per-payer Postgres advisory lock, so concurrent requests cannot pass together;
- `GET /spending-limits/:payer` returns
  `{ dailyLimit, source, windowHours, windowStart, spent, remaining }`.

## Authentication

- **JWT Bearer** — access tokens, short TTL (`JWT_EXPIRES_IN`, default 1h).
- **Refresh tokens** — long-lived (`JWT_REFRESH_EXPIRES_IN`, default 7d), rotated on every refresh; previous refresh token is pushed to an in-memory revocation list.
- **Passwords** — hashed with `scrypt` (N=16384, r=8, p=1), 16-byte salt, 64-byte key, compared in constant time.

## Authorization

- `RolesGuard` reads `@Roles(...)` metadata and compares against `req.user.role`.
- `@Public()` bypasses `JwtAuthGuard` globally.
- Known roles: `admin`, `agent`, `validator`, `service`.

## Input handling

- `SanitizePipe` runs before `ValidationPipe`: strips HTML, trims strings, recurses into objects and arrays.
- DTOs use `class-validator` with strict constraints (`@IsEthereumAddress`, `@Min`, `@Max`, `@Matches`).
- `ParseEthereumAddressPipe` normalizes and validates route params.

## Transport & headers

| Header | Value |
|--------|-------|
| `X-Content-Type-Options` | `nosniff` |
| `X-Frame-Options` | `DENY` |
| `X-XSS-Protection` | `0` (CSP preferred) |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains` |
| `Referrer-Policy` | `strict-origin-when-cross-origin` |
| `Content-Security-Policy` | `default-src 'self'` |

CORS is pinned to the list in `CORS_ORIGINS`.

## Rate limiting

- **Short**: 10 req / 1s per IP (burst protection).
- **Long**: 100 req / 60s per IP (sustained-load protection).
- `@SkipThrottle()` whitelisted on `/health`.

## CSRF

- Tokens are `nonce.HMAC-SHA256(nonce, CSRF_SECRET)`.
- Double-submit: `X-CSRF-Token` header must equal `csrf-token` cookie.
- Only enforced on non-safe methods (POST, PUT, PATCH, DELETE).

## Audit

`AuditInterceptor` logs one line per mutating request:

```
audit method=POST path=/escrow user=<sub> ip=<ip> ua="..." status=201 durationMs=42
```

### Admin audit log

Administrative actions (every route that requires the `admin` role and
changes something: pause and resume, settlement replay, fee withdrawal,
spending limits, reconciliation runs; plus every export of this log) are
also stored in `admin_audit_events`, by `AdminAuditInterceptor`, before the
response leaves:

- who (JWT subject), what (`Controller.handler`, method, path), the outcome
  and status code, the client IP, and the request's params, query and body
  with secret-looking fields (`*key*`, `*secret*`, `*token*`, `*signature*`,
  `*password*` ...) replaced by `[redacted]`;
- failures are recorded too (`outcome: failure` with the status), so a run of
  refused attempts is visible. Requests stopped by the guards (no token,
  wrong role) are not admin actions and stay in the request log;
- the table is append-only and **hash-chained**: each event stores
  `prevHash` and `hash = sha256(canonical JSON of prevHash and the event)`.
  Appends take a Postgres advisory lock, so instances cannot fork the chain.
  Editing or deleting a row breaks every later hash.

For an external review:

- `GET /admin/audit/export?format=ndjson|csv&from=&to=&actor=&limit=` (admin)
  pages through the log in chain order (`X-Next-Cursor`). Each page carries
  `X-Audit-Attestation`: base64 JSON of a statement signed with the rail's
  current key over the page's first and last `seq`, the last `hash` and the
  count. The reviewer recomputes every hash from the export alone
  (`src/modules/audit/audit-chain.ts` documents the canonical form) and checks
  the signature against the address of `GET /admin/signer`.
- `GET /admin/audit/verify` recomputes the whole chain server-side and names
  the first broken event.
- Exporting is itself an audited action.

## Environment variables

See `.env.example` for `JWT_*`, `THROTTLE_*`, `CSRF_SECRET`, `CORS_ORIGINS`.

## Responsible disclosure

Report vulnerabilities to `security@prom.io`. We aim to acknowledge within 48h.

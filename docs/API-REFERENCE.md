# API reference

For integrators: the HTTP API of a2a-payment-rail, what each call expects and
returns, the errors and what to do about them. The OpenAPI document served at
`/api/docs` is generated from the same code and is authoritative for field
types; this page is about how to use the API correctly.

Design background: [SETTLEMENT-PROTOCOL.md](SETTLEMENT-PROTOCOL.md) (receipts,
batching, fees, refunds), [WEBHOOKS.md](WEBHOOKS.md) (events and signatures),
[ADVANCED.md](ADVANCED.md) (streaming v2, multi-chain).

## Conventions

| | |
|---|---|
| Base URL | `https://<rail host>/v1` - every route below is relative to it |
| Unversioned | `/health`, `/health/live`, `/health/ready`, `/metrics`, `/api/docs` |
| Format | JSON in, JSON out (`Content-Type: application/json`); exports are CSV or NDJSON |
| Amounts | wei as JSON numbers where the field says "wei"; decimal strings in the native token (up to 18 decimals, e.g. `"0.25"`) where it says "decimal". Responses always carry amounts as decimal strings, never as floats |
| Addresses | 0x-prefixed, any case on input; compare case-insensitively |
| Ids | UUID v4 |
| Time | ISO-8601, UTC |
| Body size | 100 kB (`BODY_LIMIT`) |
| Unknown fields | refused with 400 (`property x should not exist`) |

### Authentication

Most agent-facing calls are open on the network path the gateway allows;
operator and integration-management calls need a bearer token
(`Authorization: Bearer <JWT>`) with a role:

| role | may call |
|---|---|
| `admin` | everything under `/admin/*`, settlement replay, fee withdrawal, spending-limit changes, reconciliation runs, webhooks |
| `service` | webhook subscriptions |
| `agent`, `validator` | nothing extra today |

Tokens expire after `JWT_EXPIRES_IN` (15 minutes on mainnet). A missing or
expired token is 401, a token without the role 403.

### Idempotency

`POST /escrow`, `/escrow/:id/close|release|cancel|emergency-close`,
`POST /refunds/:escrowId` and `POST /fees/withdrawals` accept an
`Idempotency-Key` header (1-255 printable ASCII characters). Send a fresh key
per logical operation and **reuse it on every retry** of that operation:

| situation | answer |
|---|---|
| first request with the key | runs normally |
| same key, same body, first finished | the stored response again, with `Idempotency-Replayed: true` |
| same key, first still running | 409 - retry after a short wait |
| same key, different body | 422 - a client bug: one key was used for two operations |

Keys are kept `IDEMPOTENCY_TTL_SECONDS` (24 h). Without the header a retried
`POST /escrow` opens a second escrow; with it, it cannot.

### Rate limits

Per client IP: 10 requests per second and 100 per minute by default (both
windows apply). Over the limit: 429 with `Retry-After`. Health and metrics are
exempt. Back off exponentially; do not retry 429 in a tight loop.

### Errors

Every error has the same shape:

```json
{
  "statusCode": 409,
  "error": "Conflict",
  "message": "Escrow 6f1c...e2 is closed; only an open session can release funds",
  "path": "/v1/escrow/6f1c...e2/release",
  "timestamp": "2026-12-16T10:41:07.120Z"
}
```

`message` is a string, or an array of strings for validation errors (one per
broken field). Messages are for humans and logs; branch on `statusCode`.

| status | meaning | retry? | what to do |
|---|---|---|---|
| 400 | malformed request: validation, bad amount, bad cursor, unknown field | no | fix the request; `message` lists each problem |
| 401 | no token, invalid or expired token | after re-authenticating | refresh the token |
| 403 | role missing; **or** the payer's spending limit would be exceeded (`Spending limit exceeded: ...`) | no | the limit message says what remains in the window |
| 404 | escrow, settlement, receipt, refund or subscription not found | no | check the id; a just-created object is readable at once |
| 409 | state conflict (session not open, not refundable, receipt not batched yet, idempotent request still running) | depends | read the state (`GET`), then decide; "not batched yet" resolves by itself |
| 422 | `Idempotency-Key` reused with a different body | no | use a new key for a new operation |
| 429 | rate limited | yes, after `Retry-After` | back off |
| 500 | unexpected error | yes, with backoff and the same `Idempotency-Key` | report it if it persists |
| 502 | the chain refused or failed an on-chain step (e.g. a partial release) | yes, with the same key | the response names the on-chain error |
| 503 | **emergency pause** of settlements or streaming, or the instance is not ready | yes, later | `message` says `... is paused by the operator: <reason>`; closes, cancels and refunds keep working while paused |

## Escrow

### `POST /escrow` - open a session

```json
{
  "agentA": "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
  "agentB": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  "depositAmount": 1000000000000000000,
  "budgetLimit": 800000000000000000,
  "ttl": 3600,
  "verificationRequired": false,
  "policyFlags": { "maxClaimPerMinute": "0.01" }
}
```

`agentA` pays, `agentB` is paid. `ttl` is 60 s to 7 days. Answers 201 with the
session (`id`, `status: "open"`, amounts as decimal strings). 403 when the
payer's daily spending limit would be exceeded.

```bash
curl -sX POST https://rail.example/v1/escrow \
  -H 'Content-Type: application/json' -H "Idempotency-Key: $(uuidgen)" \
  -d '{"agentA":"0xf39F...2266","agentB":"0x7099...79C8","depositAmount":1e18,"budgetLimit":8e17,"ttl":3600}'
```

### Reading and closing

| call | does | errors |
|---|---|---|
| `GET /escrow/:id` | the session | 404 |
| `GET /escrow/:id/balance` | deposit, released total, remaining | 404 |
| `GET /escrow/:id/releases` | partial releases, oldest first | 404 |
| `POST /escrow/:id/release` `{ "amount": "0.25", "note": "milestone 1" }` | pays part of the escrow to the payee, session stays open | 400 amount, 409 not open or over the remaining balance, 502 on-chain failure, 503 settlement paused |
| `POST /escrow/:id/close` | closes; the unspent rest goes back to the payer | 404, 409 |
| `POST /escrow/:id/cancel` | cancels an open session; refund follows | 409 not open |
| `POST /escrow/:id/emergency-close` | operator close of a stuck session | 404, 409 |

## Receipts and streaming

### `POST /receipts` - record a payment receipt

```json
{
  "escrowId": "6f1c2a8e-0b7d-4c55-9a51-3f2d7a1e90e2",
  "sessionId": "1d0e8f5b-7c2a-4a8f-b2f4-2c5e9a7d3b10",
  "fromAgent": "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
  "toAgent": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  "amount": 2500000000000000,
  "receiptHash": "0x5c1e...ab",
  "signature": "0x8a3f...1b"
}
```

`receiptHash` is the keccak-256 of the receipt payload and `signature` the
payer's 65-byte ECDSA signature over it (SETTLEMENT-PROTOCOL.md). Receipts are
batched into settlements by the rail; you do not settle them yourself.

| call | does | errors |
|---|---|---|
| `GET /receipts/:escrowId` | receipts of an escrow, oldest first | |
| `GET /receipts/proof/:receiptHash` | Merkle inclusion proof of a settled receipt, with the rail's signed attestation of the batch root | 404 unknown, 409 not batched yet |
| `POST /receipts/proof/verify` `{ receiptHash, proof, root, attestation? }` | checks a proof, and the attestation's signer (current key, or previous key during a rotation overlap) | 400 malformed |
| `POST /receipts/validate` | checks a receipt signature | 400 |

### Streaming

| call | does | errors |
|---|---|---|
| `POST /streaming/claim` `{ "escrowId": "...", "usageDelta": 1000000000 }` | payee claims usage since the last claim (wei) | 400 over budget or closed, 404, 503 streaming paused |
| `POST /streaming/refund` `{ "escrowId": "...", "reason": "..." }` | refunds unclaimed stream budget before close | 400 already closed |
| `GET /streaming/:escrowId` | claims and cumulative amount | 404 |

## Settlements

The rail settles receipts in batches on its own (window and size limits,
SETTLEMENT-PROTOCOL.md). Integrators read the outcome; operators can submit
or replay.

| call | role | does | errors |
|---|---|---|---|
| `POST /settlements/batch` `{ escrowId, receiptsHash, totalAmount }` | | submits a batch directly | 400, 503 paused |
| `GET /settlements?escrowId=` | | settlements of an escrow | |
| `GET /settlements/:id` | | one settlement: `pending`, `retrying`, `settled`, `rejected`, `dead_letter`, with `txHash` and `lastError` | 404 |
| `GET /settlements/export?format=csv\|ndjson&from=&to=&status=&cursor=&limit=` | | export for accounting; follow `X-Next-Cursor` until it is absent | 400 bad cursor |
| `GET /settlements/dead-letter` | | settlements that need an operator | |
| `POST /settlements/:id/replay` | admin | gives a `rejected` or `dead_letter` settlement new attempts | 404, 409 wrong state, 503 paused |

A settlement in `retrying` is not a failure to act on: transient chain errors,
a gas price above the cap, and an on-chain pause of the hub all keep it queued
until it goes through. Wait for `settlement.settled` or `settlement.failed`
(webhooks) instead of polling.

## Refunds, fees, limits

| call | role | does | errors |
|---|---|---|---|
| `POST /refunds/:escrowId` | | refunds an expired or cancelled session | 404, 409 not refundable |
| `GET /refunds/:escrowId` | | the refund and its on-chain state | 404 |
| `GET /fees/quote?amount=1.5&chainId=` | | fee for an amount under the chain's policy | 400 |
| `GET /fees/policies` | | default and per-chain fee policies | |
| `GET /fees/ledger?chainId=` | | accrued, withdrawn and available fees | 400 |
| `POST /fees/withdrawals` | admin | withdraws accrued fees to the treasury | 400, 409 more than available |
| `GET /spending-limits/:payer` | | limit, spent in the rolling window, remaining | 400 bad address |
| `PUT /spending-limits/:payer` `{ "dailyLimit": "5" }` | admin | sets a payer's limit (`"0"` lifts it) | 400 |
| `DELETE /spending-limits/:payer` | admin | back to the default limit | |

## Webhooks

Role `admin` or `service`. Payloads, the `X-Prom-Signature` header and how to
verify it are in WEBHOOKS.md.

| call | does |
|---|---|
| `POST /webhooks` `{ "url": "https://...", "events": ["settlement.settled"], "description": "..." }` | subscribes; the response contains the signing `secret`, shown only once |
| `GET /webhooks` | subscriptions (secrets never shown again) |
| `DELETE /webhooks/:id` | unsubscribes |
| `POST /webhooks/:id/rotate-secret` | new secret, shown only in this response; deliveries are signed with it from now on |
| `GET /webhooks/:id/deliveries` | recent deliveries with status and attempts |

Events: `escrow.opened`, `escrow.closed`, `escrow.released`,
`escrow.refunded`, `settlement.settled`, `settlement.failed`. Plain `http`
URLs are refused in production.

## Operations (admin)

| call | does |
|---|---|
| `GET /admin/pause`, `POST /admin/pause` `{ "scope": "settlement"\|"streaming"\|"all", "reason": "..." }`, `POST /admin/resume` `{ "scope": ... }` | emergency pause; 409 on resume when paused by `EMERGENCY_PAUSE` |
| `GET /admin/signer` | current signer address and an ongoing key rotation (addresses only) |
| `GET /admin/hub` | EscrowHub owner, pending owner, guardian, on-chain pause and fee, with warnings |
| `GET /admin/audit/export?format=ndjson\|csv&from=&to=&actor=&cursor=&limit=` | hash-chained admin audit log, each page signed (`X-Audit-Attestation`) |
| `GET /admin/audit/verify` | recomputes the audit chain |
| `GET /reconciliation/latest`, `GET /reconciliation/runs`, `POST /reconciliation/run` | ledger vs on-chain reconciliation |

## Health

| call | answers |
|---|---|
| `GET /health` | 200 while the process works, with the pause state |
| `GET /health/live` | 200 `{ "status": "ok" }` |
| `GET /health/ready` | 200 `ready` or 503 `not_ready`, with each check (database, migrations, rpc, signer) |

Use `/health/ready` to decide whether to send traffic to an instance, never to
decide whether the rail is paused: a paused rail is ready.

## End-to-end example

A payer opens an escrow, the payee streams usage and is paid in batches, the
payer closes and gets the rest back:

```bash
API=https://rail.example/v1
ESCROW=$(curl -s -X POST $API/escrow -H 'Content-Type: application/json' \
  -H "Idempotency-Key: open-$(uuidgen)" \
  -d '{"agentA":"0xf39F...2266","agentB":"0x7099...79C8","depositAmount":1e18,"budgetLimit":1e18,"ttl":86400}' | jq -r .id)

# per unit of work, the payee submits a receipt signed by the payer
curl -s -X POST $API/receipts -H 'Content-Type: application/json' -d @receipt.json

# the rail batches and settles; wait for the settlement.settled webhook, or
curl -s "$API/settlements?escrowId=$ESCROW" | jq '.[] | {status, totalAmount, txHash}'

# proof that a receipt was paid, verifiable without trusting the rail
curl -s $API/receipts/proof/0x5c1e...ab | jq '{root, proof, attestation}'

# done: close, the unspent deposit goes back to the payer
curl -s -X POST $API/escrow/$ESCROW/close -H "Idempotency-Key: close-$ESCROW"
```

## Compatibility

The `/v1` surface only changes compatibly: new optional request fields, new
response fields, new endpoints, new webhook event types. Clients must ignore
unknown response fields and unknown event types. Removing or changing
anything else means `/v2`, announced with the deprecation date in the
CHANGELOG.

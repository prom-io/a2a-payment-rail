# Changelog

All notable changes to a2a-payment-rail. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/): from 1.0.0 on, the `/v1` HTTP API,
the webhook payloads and the EscrowHub ABI change only compatibly within a
major version (see docs/API-REFERENCE.md, "Compatibility").

## [1.0.0] - 2026-12-17

First mainnet release. The launch gates are listed in
[docs/MAINNET-READINESS.md](docs/MAINNET-READINESS.md); every one of them is
checked off before the mainnet deploy.

### Added

- **Schema migrations.** TypeORM data source shared by the service and the CLI,
  `migration:generate|run|revert|show` scripts, a baseline migration of the
  payment schema, and a CI job that fails when entities drift from the
  committed migrations or a migration cannot be reverted.
- **EscrowHub guardian and emergency stop.** A guardian (or the owner) can
  pause opening, settling and claiming; only the owner unpauses; payers can
  always close. The rail keeps settlements queued while the hub is paused.
- **Two-step ownership** for EscrowHub and VerdictIntegration
  (`transferOwnership` + `acceptOwnership`, no renounce), owner-only
  verdict-registry switch, deploy-time hand-over to a multisig, and
  `GET /admin/hub` with ownership, guardian, pause and fee warnings.
- **Forge invariant tests** for balance conservation of EscrowHub.
- **RPC failover**: per-endpoint circuit breakers over
  `BLOCKCHAIN_RPC_URL` and `BLOCKCHAIN_RPC_FALLBACK_URLS`, with metrics.
- **Readiness probe** `GET /health/ready` (database, pending migrations, RPC
  and chain id, signer key and balance) and liveness `GET /health/live`.
- **Graceful drain** of the settlement batch scheduler and retry queue on
  SIGTERM, with `SHUTDOWN_READINESS_DELAY_MS` and `SHUTDOWN_DRAIN_TIMEOUT_MS`.
- **SLO metrics** for API availability, settlement latency and settlement
  success, with Prometheus recording rules, multi-window burn-rate alerts and
  promtool tests in CI.
- **Kubernetes manifests** (kustomize): scaled API, single-replica worker,
  probes, PDB, HPA, network policy, migration Job, testnet and mainnet
  overlays, validated in CI.
- **Postgres backups** with WAL archiving, verified base backups, retention,
  a restore check, and a CI drill proving point-in-time recovery.
- **Admin audit log**: hash-chained record of every administrative action,
  signed NDJSON/CSV export for external security review, chain verification.
- Documentation: DISASTER-RECOVERY.md (RTO, RPO, restore and ledger
  reconciliation, drills), API-REFERENCE.md (integrators, errors, examples),
  MAINNET-READINESS.md.
- Earlier in the 0.x series and part of this release: multi-chain escrow,
  streaming v2, batch settlement with Merkle proofs and signed attestations,
  webhooks, refunds, spending limits, reconciliation, settlement export,
  idempotency keys, protocol fees, the mainnet network profile, startup config
  validation, the emergency pause switch and signer key rotation.

### Changed

- The mainnet profile takes its schema from migrations only; the runbook's
  first boot runs `migration:run` instead of schema sync.
- Startup validation also refuses an http or local fallback RPC endpoint and a
  database connection with the TLS certificate check switched off.
- A revert with `EscrowHub: paused` no longer rejects a settlement; it waits at
  the longest backoff without using up attempts.
- Swagger and `GET /health` report the release version from `src/version.ts`.

### Fixed

- `/health`, `/health/live`, `/health/ready` and `/metrics` are served without
  the `/v1` prefix that URI versioning adds to every other route. They answered
  404 at their documented paths, which the Docker `HEALTHCHECK`, the
  Kubernetes probes and the Prometheus scrape config all use.

### Security

- Admin actions are tamper-evident (hash chain) and exportable with the
  rail's signature; secrets in request bodies are redacted before storage.
- The hub's hot signing key is flagged (`signer_is_owner`) until ownership has
  moved to the multisig.

## [0.1.0]

Initial development series: NestJS service, EscrowHub and VerdictIntegration
contracts, Docker images, CI. See the git history for details.

[1.0.0]: https://github.com/prom-network/a2a-payment-rail/releases/tag/v1.0.0
[0.1.0]: https://github.com/prom-network/a2a-payment-rail/commits/v0.1.0

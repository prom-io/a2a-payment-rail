# Mainnet readiness checklist (1.0.0)

The gates between a green build and real value on mainnet. Each line names how
it is proven; a gate is closed when the proof is linked in the release ticket
and signed off by the person in the last column. The operational launch steps
that follow (first boot, smoke test, pause drill, turning on the jobs) are in
[MAINNET-RUNBOOK.md](MAINNET-RUNBOOK.md) section 3.

## 1. Code and contracts

| gate | proof | owner |
|---|---|---|
| CI green on the release commit: lint, build, unit (coverage above the ratchet), e2e, migration drift, prometheus rules, kubernetes manifests, backup drill, contract tests, gas snapshot | the CI run of the `v1.0.0` tag | release manager |
| EscrowHub and VerdictIntegration reviewed by an external auditor, findings closed or accepted in writing | audit report | security lead |
| Forge invariant suite passes with `--profile ci` and a raised `[invariant] runs` (e.g. 1000) once before the tag | log attached | contracts |
| Deployed bytecode matches the tagged source (`forge verify-contract` or the explorer's verification) | explorer link | contracts |
| Hub ownership with the operations multisig: `acceptOwnership()` done, guardian set to the monitoring key; `GET /admin/hub` shows no warnings | screenshot of `/admin/hub` | ops |
| `FEE_DEFAULT_BPS` equals the hub's `feePercent` (no `fee_mismatch`) | `/admin/hub` | ops |

## 2. Data

| gate | proof | owner |
|---|---|---|
| Mainnet database created from migrations; `migration:show` lists every migration as applied | output of the migration Job | ops |
| TLS to the database with certificate checks (`DATABASE_SSL=true`) | startup log, validation passes | ops |
| Backups: daily base backup and WAL archiving running (or provider PITR enabled), `pg_stat_archiver.failed_count` = 0 | dashboard | ops |
| Restore check against the real backup succeeded this week | `restore-check.sh` output | ops |
| DR exercise on staging done with RTO and RPO inside the targets, recorded in DISASTER-RECOVERY.md section 7 | the table entry | on-call lead |

## 3. Runtime

| gate | proof | owner |
|---|---|---|
| Startup validation passes with the mainnet secrets (`NETWORK_PROFILE=mainnet`) | pod logs | ops |
| Two independent RPC providers configured; failover tested by blocking the primary on staging | `payment_rail_rpc_failovers_total` moved | ops |
| `READINESS_MIN_SIGNER_BALANCE` set; signer funded above it with a top-up alert below twice that | `/health/ready` signer check | ops |
| Kubernetes: mainnet overlay applied with an immutable `sha-` tag; 3 API pods across zones, 1 worker; PDB and HPA present | `kubectl get deploy,pdb,hpa` | ops |
| Graceful shutdown verified: a rollout during a settlement batch ends with the batch `settled`, no dead letters | staging rollout log | backend |

## 4. Observability and response

| gate | proof | owner |
|---|---|---|
| Prometheus scrapes `/metrics` of every pod; SLO recording and burn-rate rules loaded (`prometheus-slo-rules.yml`) | rules page in Prometheus | ops |
| Alert routing: critical pages on-call, warnings open tickets; a test alert reached both | Alertmanager test | on-call lead |
| Pause drill on staging: API pause and resume, `EMERGENCY_PAUSE`, and the hub guardian `pause()` and owner `unpause()` | drill notes | on-call lead |
| Signer rotation rehearsed on staging with an overlap window | drill notes | backend |
| On-call rota covers the first two weeks around the clock; the multisig signers are reachable within an hour | rota | engineering manager |

## 5. Integrators and review

| gate | proof | owner |
|---|---|---|
| API-REFERENCE.md published to integrators with the `/v1` compatibility promise | link | product |
| Webhook receivers of launch partners verify `X-Prom-Signature` | partner confirmation | product |
| Admin audit export handed to the external reviewer and the chain verified on their side (`GET /admin/audit/verify` and the signed pages) | reviewer acknowledgement | security lead |
| CHANGELOG.md entry for 1.0.0 complete | this release | release manager |

## Sign-off

| role | name | date |
|---|---|---|
| release manager | | |
| security lead | | |
| on-call lead | | |
| engineering manager | | |

Launch only with every row above closed. A gate that cannot be closed is
either fixed or accepted in writing by the security lead and the engineering
manager, with the risk and the date it will be closed.

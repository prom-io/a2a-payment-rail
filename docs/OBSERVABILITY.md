# Observability

This document describes how tracing, metrics, dashboards, and alerts are wired for `a2a-payment-rail`.

## Probes

| endpoint            | probe     | fails when                                                          |
|---------------------|-----------|---------------------------------------------------------------------|
| `GET /health`       | liveness  | the process does not answer (also reports the pause switch)         |
| `GET /health/live`  | liveness  | same, minimal body                                                  |
| `GET /health/ready` | readiness | database down, migrations pending, no RPC endpoint up or wrong chain, signer key mismatch or balance below `READINESS_MIN_SIGNER_BALANCE`, shutdown in progress |

`/health/ready` answers 200 `{status: "ready"}` or 503 `{status: "not_ready"}`
with every check and its detail. Migrations are skipped under schema sync;
RPC and signer are skipped without `ESCROW_HUB_ADDRESS` (off-chain bookkeeping).
On-chain answers are cached for `READINESS_CHAIN_CACHE_MS` (10 s). A failing
readiness takes the instance out of rotation; it is never a reason to restart
it, so orchestrators must not use it as the liveness probe. The gauge
`payment_rail_ready` follows the last check.

## Tracing

- Bootstrap file: `src/observability/tracing.ts`
- Enabled by default unless `OTEL_ENABLED=false`
- OTLP endpoint resolution order:
  1. `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`
  2. `OTEL_EXPORTER_OTLP_ENDPOINT`
  3. `http://localhost:4318/v1/traces`
- Propagation: W3C Trace Context + W3C Baggage

## Metrics

- Endpoint: `GET /metrics`
- Core series:
  - `http_requests_total{method,route,controller,handler,status}`
  - `http_request_duration_seconds_bucket{...}`
- Bucket tuning:
  - Use `METRICS_HTTP_BUCKETS` to override histogram buckets (`comma-separated seconds`)

## Service level objectives

`src/modules/metrics/slo-metrics.ts` exports the indicators; the targets come
from the environment and are exported as well, so rules and dashboards read
them from the service.

| SLO                  | good event                                                        | default target | series |
|----------------------|-------------------------------------------------------------------|----------------|--------|
| `api_availability`   | an API request answered below 500 (probes, `/metrics`, docs excluded) | 99.9 %     | `payment_rail_slo_api_requests_total{outcome="good"\|"bad"}` |
| `settlement_latency` | a settlement settled within `SLO_SETTLEMENT_LATENCY_SECONDS` (300 s) of its creation | 99 % | `payment_rail_settlement_latency_seconds{outcome}` |
| `settlement_success` | a settlement that ends `settled`, not `rejected` or `dead_letter` | 99.5 %        | `payment_rail_slo_settlements_total{outcome}` |

- `payment_rail_slo_objective{slo}` is the target as a ratio,
  `payment_rail_slo_settlement_latency_threshold_seconds` the latency
  threshold; the histogram always has a bucket exactly at that threshold.
- Targets: `SLO_API_AVAILABILITY_TARGET`, `SLO_SETTLEMENT_LATENCY_TARGET`,
  `SLO_SETTLEMENT_LATENCY_SECONDS`, `SLO_SETTLEMENT_SUCCESS_TARGET`. A value
  that is not a ratio stops the service at startup.
- A 503 from the emergency pause counts against availability on purpose: to an
  integrator a paused rail is an unavailable one.
- Latency runs from the settlement row being created to its final state, so
  retries and waiting for confirmations are inside it. A replayed settlement
  is counted again when it reaches its new final state.

### SLO burn-rate alerts

`docs/observability/prometheus-slo-rules.yml` records the error ratio of each
SLO over 5m, 30m, 1h, 2h, 6h, 1d and 3d
(`payment_rail:slo_api_errors:ratio_rate<window>`,
`payment_rail:slo_settlement_slow:ratio_rate<window>`,
`payment_rail:slo_settlement_failures:ratio_rate<window>`) and the error
budget `payment_rail:slo_error_budget:ratio{slo}` = 1 - objective. Alerts burn
that budget, 30-day window, multi-window multi-burn-rate:

| alert suffix         | long / short window | burn rate | for | severity | means |
|----------------------|---------------------|-----------|-----|----------|-------|
| `BudgetBurnFast`     | 1h / 5m             | 14.4x     | 2m  | critical | 2 % of the monthly budget gone in an hour |
| `BudgetBurnMedium`   | 6h / 30m            | 6x        | 15m | critical | 5 % gone in six hours |
| `BudgetBurnSlow`     | 3d / 6h             | 1x        | 1h  | warning  | the budget will not last the month |

for each of `PaymentRailApiAvailability*`, `PaymentRailSettlementLatency*`
and `PaymentRailSettlementSuccess*`. Both windows must exceed the rate: the
long one shows the burn is real, the short one that it is still going on, so
an alert clears within minutes once the cause is fixed. Without traffic the
ratios are undefined and nothing fires.

First response: `PaymentRailApiAvailability*` - the HTTP alerts and logs
above; a pause counts as unavailability, check `GET /admin/pause`.
`PaymentRailSettlementLatency*` - RPC health (`payment_rail_rpc_endpoint_up`,
`GET /health/ready`), gas above the profile cap, the retry queue length.
`PaymentRailSettlementSuccess*` - `GET /settlements/dead-letter` for the
errors, and whether the hub is paused on-chain (`GET /admin/hub`).

The latency rules read the bucket `le="300"`; it must match
`SLO_SETTLEMENT_LATENCY_SECONDS`. `promtool test rules
docs/observability/prometheus-slo-rules.test.yml` pins the behaviour and runs
in CI (job `prometheus rules`).

## Reconciliation

`ReconciliationService` (`src/modules/reconciliation/`) compares the ledger
with `EscrowHub`. For every open session, oldest first, up to
`RECONCILIATION_BATCH_SIZE` (200):

| finding                 | meaning                                                          |
|-------------------------|------------------------------------------------------------------|
| `missing_on_chain`      | the hub has no escrow with this id                               |
| `inactive_on_chain`     | the ledger says open, the hub says closed                        |
| `deposit_mismatch`      | hub deposit differs from the ledger deposit                      |
| `spent_mismatch`        | hub `spent` differs from settled settlements + partial releases  |
| `hub_balance_shortfall` | hub balance is below the sum of `deposit - spent` of open sessions |

The balance check uses `>=` because the hub also holds withheld fees, and is
skipped when a run could not cover every open session. Off-chain stream claims
are not part of the comparison: `claimStream` is called by the payee, not by
the rail, so a payee claiming on-chain shows up as `spent_mismatch`.

The job only reports; it never corrects the ledger or sends a transaction.
Each run is a row in `reconciliation_runs` with status `ok`, `mismatch`,
`skipped` (no `ESCROW_HUB_ADDRESS`, or a run already in flight) or `failed`
(the RPC could not be read).

- Periodic: set `RECONCILIATION_INTERVAL_MS` (0, the default, keeps it off).
- On demand: `POST /reconciliation/run` (role `admin`).
- Results: `GET /reconciliation/latest`, `GET /reconciliation/runs?limit=`.
- Series: `payment_rail_reconciliation_mismatches` and
  `payment_rail_reconciliation_last_run_timestamp_seconds`, both updated by
  `ok` and `mismatch` runs only. Alert on mismatches `> 0` and on the
  timestamp going stale (a job that stopped running finds nothing).

## Dashboards

- Grafana starter dashboard:
  - `docs/observability/grafana-payment-rail-dashboard.json`
- Prometheus scrape example:
  - `docs/observability/prometheus-scrape.example.yml`

## Load Baseline

- k6 profile:
  - `test/load/k6-settlement-streaming.js`
- Baseline numbers:
  - `test/load/baseline-report.md`

## Alert Runbook

### High latency

- Trigger: `p95(http_request_duration_seconds) > 0.45s` for 10m
- Actions:
  1. Check recent deploys
  2. Inspect DB/chain dependencies
  3. Compare k6 baseline vs current profile

### Elevated 5xx

- Trigger: `rate(http_requests_total{status=~"5.."}[5m]) > 1/s`
- Actions:
  1. Inspect app logs around failing routes
  2. Validate upstream RPC and DB connectivity
  3. Roll back latest deployment if error budget is exhausted

## Alert Rules

The rule file is `docs/observability/prometheus-alerts.yml`. Load it alongside the scrape config:

```yaml
rule_files:
  - /etc/prometheus/prometheus-alerts.yml
```

### Thresholds

| Alert | Expression summary | For | Severity |
|---|---|---|---|
| `PaymentRailDown` | no successful scrape | 2m | critical |
| `SettlementFailureRateHigh` | settlement 5xx share > 5% | 10m | critical |
| `SettlementLatencyDegraded` | settlement p95 > 2s | 15m | warning |
| `EscrowDriftDetected` | > 5 escrows entered dispute in 1h | 5m | warning |
| `EscrowStuckSettling` | any session in `settling` | 30m | critical |
| `EscrowDepositTotalDropped` | held value fell > 20% in 10m | 5m | critical |

Thresholds are deliberately not uniform. `SettlementFailureRateHigh` waits 10 minutes because a single bad RPC endpoint recovers on its own inside that window, while `EscrowStuckSettling` waits 30 because `settling` is transient by design and anything longer means a broadcast never confirmed.

The two escrow value rules read gauges collected on scrape from the database (`payment_rail_escrow_*`), not counters incremented at write time. A settlement applied out of band — a manual replay, a reorg — leaves write-time counters wrong forever; a gauge read from the source of truth self-corrects on the next scrape.

### On-call routing

| Severity | Route | Response |
|---|---|---|
| critical | page immediately, any hour | money movement is affected or funds are locked |
| warning | working-hours ticket | degradation, no funds at risk yet |

Alertmanager grouping:

```yaml
route:
  group_by: ['alertname', 'severity']
  group_wait: 30s
  group_interval: 5m
  repeat_interval: 4h
  routes:
    - matchers: [severity="critical"]
      receiver: payment-rail-page
      repeat_interval: 1h
    - matchers: [severity="warning"]
      receiver: payment-rail-tickets
```

`EscrowDepositTotalDropped` is the one critical alert that fires legitimately during a large batch settlement. Cross-check it against settlement throughput before escalating: if `http_requests_total{controller="SettlementController"}` rose in the same window, the drop is expected.

### Verifying a rule change

```bash
promtool check rules docs/observability/prometheus-alerts.yml
promtool test rules docs/observability/alert-tests.yml   # once unit tests exist
```

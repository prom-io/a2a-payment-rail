# CI/CD

## Pipelines
- **ci** - build, lint, test on every PR and push.
- **image** - build multi-stage image, scan for vulns, push to GHCR on main.
- **staging-deploy** - deploys the pushed image tag to the staging host on main.
- **release** - on a `vX.Y.Z` tag, cuts a GitHub release with generated notes.

### ci jobs

| job               | what fails it                                                           |
|-------------------|-------------------------------------------------------------------------|
| lint              | eslint errors or warnings                                               |
| build             | type errors, nest build                                                 |
| unit tests        | a failing spec or coverage below the thresholds in package.json         |
| e2e tests         | `migration:run` on a fresh Postgres, then the e2e suites                |
| migration drift   | entities and committed migrations disagree, or a migration cannot be reverted |
| contract tests    | forge build, forge test, the testnet profile build                      |

The migration drift job (`scripts/check-migrations.sh`) runs every migration
on an empty database, then asks TypeORM for the SQL the entities would still
need (`migration:generate --check`). Anything there means an entity changed
without a migration; the missing SQL is printed in the job summary, ready to
be turned into one with `npm run migration:generate -- src/migrations/<Name>`.
It then reverts every migration down to an empty schema and applies them
again, so a broken `down()` is caught before a rollback needs it.

The contract tests include invariant suites (`contracts/test/invariant`):
a handler drives `EscrowHub` through random sequences of opens, settlements,
stream claims, closes, pauses, direct transfers and time jumps, and after every
call the suite checks that the hub balance equals the unspent part of the open
escrows plus the fees it kept plus what was sent to it directly, that nothing
is paid beyond a deposit or a budget, and that a closed escrow stays closed.
Runs and depth are set in `[invariant]` of `contracts/foundry.toml`; a failing
sequence is printed shrunk and replayed first on the next run.

Locally, against a database it may wipe:

```bash
npm run build && npm run migration:verify
```

## Kubernetes

Manifests live in `deploy/k8s` (kustomize, no extra tooling in the image):

| path                         | what |
|------------------------------|------|
| `base/`                      | API Deployment, worker Deployment, Service, PDB, HPA, NetworkPolicy, ServiceAccount, ConfigMap (`config.env`) |
| `overlays/testnet`, `overlays/mainnet` | namespace, image tag, network profile, mainnet sizing |
| `jobs/migrate.yaml`          | one-off Job that runs `migration:run` with the image about to ship |

- **Two workloads.** `payment-rail-api` serves HTTP and is scaled by the HPA
  (2-6 replicas, 3-9 on mainnet) with every background job switched off.
  `payment-rail-worker` is a single replica with `Recreate` that runs the
  batch scheduler, the retry queues, the expiry sweep and reconciliation:
  those jobs lock in-process only, so they must never run twice.
- **Probes.** Liveness and startup use `/health/live`; readiness uses
  `/health/ready` (database, migrations, RPC, signer, shutdown). A pod that
  is not ready leaves the Service; it is not restarted.
- **Shutdown.** `SHUTDOWN_READINESS_DELAY_MS=5000` keeps the pod in the
  endpoints just long enough to turn unready, `SHUTDOWN_DRAIN_TIMEOUT_MS=30000`
  lets the settlement in flight finish, and `terminationGracePeriodSeconds: 45`
  covers both.
- **Disruptions.** The PDB keeps one API pod (two on mainnet) through node
  drains. The rollout uses `maxUnavailable: 0`.
- **Pods.** Non-root (uid 1000, the image's `node` user), read-only root
  filesystem with an `emptyDir` on `/tmp`, all capabilities dropped, no
  service account token.

Rollout order: create the migration Job, wait for it to complete, then apply
the overlay. Until the Job is done the new pods stay unready (pending
migrations), so a forgotten Job stalls the rollout instead of serving on an
old schema. Secrets come from the secret store as `payment-rail-secrets`; the
list of keys is at the top of `base/config.env`. CI renders both overlays and
validates them with kubeconform (job `kubernetes manifests`).

## Secrets
`GHCR_TOKEN`, `STAGING_SSH_KEY`, `POSTGRES_PASSWORD`, chain RPC urls. Stored as
GitHub Actions environment secrets scoped to the `staging` environment.

## Rollback
Redeploy the previous image tag: `IMAGE_TAG=<prev-sha> docker compose -f docker-compose.staging.yml up -d`.
Tags are immutable (sha-pinned), so a rollback is deterministic.

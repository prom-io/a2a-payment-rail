# Disaster recovery

How a2a-payment-rail comes back from losing an instance, its database, its
region or its keys: what can be lost (RPO), how long it takes (RTO), the
procedures, and the drill that proves them. Day-to-day operation and incident
first response are in [MAINNET-RUNBOOK.md](MAINNET-RUNBOOK.md); backup tooling
in [DATABASE.md](DATABASE.md#backups).

## 1. Where the state lives

| state | where | source of truth for | recoverable from |
|---|---|---|---|
| escrow funds, spent amounts, fees held | `EscrowHub` on-chain | money | the chain itself, nothing to restore |
| ledger: sessions, receipts, settlements, fee ledger, refunds, webhooks, spending limits, system flags | Postgres | everything the chain does not record (receipts, batching, retries, webhook deliveries, who paused what) | base backup + WAL archive (PITR) |
| signer key, previous key during rotation | secret store | the rail's identity on-chain | secret store backup; a lost key means rotation (section 6.3) |
| JWT and CSRF secrets, DB password, RPC URLs | secret store | sessions and access | secret store backup; regenerating only logs users out |
| configuration | `deploy/k8s`, `.env.mainnet.example`, the secret store | behaviour | git |
| images | GHCR, immutable `sha-<commit>` tags | code | GHCR; rebuildable from git |
| contract addresses, owner and guardian | on-chain, `ESCROW_HUB_ADDRESS` | control of the hub | the chain; `GET /admin/hub` |

The chain is never restored and never behind. Every recovery therefore ends
with the database being made consistent with the chain (section 5), not the
other way round.

## 2. Objectives

| scenario | RPO (data that can be lost) | RTO (time to serve again) | mechanism |
|---|---|---|---|
| one API pod or node lost | 0 | < 1 min | HPA/Deployment replace it; PDB keeps one serving; in-flight settlement finishes on drain or resumes from its recorded tx hash |
| worker pod lost | 0 | < 2 min | Recreate brings it back; receipts and due retries wait in the tables |
| one RPC provider down | 0 | 0 | circuit breaker fails over (`payment_rail_rpc_failovers_total`) |
| database primary lost (managed, HA) | 0-1 min | 15 min | provider failover; readiness keeps pods out until the database answers |
| database lost or corrupted (self-hosted) | <= 60 s (`archive_timeout`) | 1 h | PITR from base backup + WAL archive (section 4.1) |
| operator error, bad data migration | to the chosen point | 2 h | PITR to just before the error (section 4.2) |
| region lost | <= 15 min (off-site WAL copy interval) | 4 h | restore in the second region from the off-site copy (section 4.3) |
| signer key compromised | 0 | 1 h to pause, hub migration planned | guardian pause, key rotation (MAINNET-RUNBOOK 5.3) |
| EscrowHub exploit | n/a | pause within minutes | guardian `pause()`, only the owner unpauses (SECURITY.md) |

RPO on the ledger is bounded by WAL archiving: a quiet database ships a
segment at least every `archive_timeout` (60 s); a busy one more often. The
off-site copy of the archive runs every 15 minutes, which bounds the region
scenario. The figures are targets; section 7 records what the drills measured.

## 3. Before anything else: stop payouts

A restored ledger is older than the chain. A settlement that was `retrying`
at the restore point may have been sent and mined afterwards; its row has no
`txHash`, so the retry queue would send it again and pay the payee twice. So
every restore starts paused and stays paused until section 5 is done:

1. Set `EMERGENCY_PAUSE=all` in the environment of every instance (it cannot
   be lifted through the API, which is the point while the ledger is wrong).
2. Scale the worker to 0 (`kubectl scale deploy/payment-rail-worker --replicas=0`).
3. Keep the API up if it can be: reads, closes and refunds stay available
   while paused, and integrators see 503 with a reason instead of timeouts.

## 4. Restoring the database

### 4.1 Self-hosted: latest state

The tooling is in `scripts/db` (DATABASE.md). With the archive intact:

1. Stop the old server, keep its data directory aside (never delete evidence).
2. Unpack the newest base backup into a fresh data directory:
   `tar -xzf $BACKUP_DIR/base/<newest>/base.tar.gz -C <data>`; check
   `sha256sum -c base.tar.gz.sha256` first.
3. In `postgresql.auto.conf`:
   `restore_command = 'gunzip -c "/wal-archive/%f.gz" > "%p"'` and
   `recovery_target_action = 'promote'`; create `recovery.signal`.
4. Start Postgres. It replays every archived segment and promotes; the log
   shows `last completed transaction was at log time ...`, which is the
   effective restore point. Write it down: section 5 starts from it.
5. Point a new archive directory at the promoted server (a new timeline must
   not mix with the old one's segments) and take a fresh base backup at once.

`restore-check.sh` performs steps 2 to 4 into a throwaway directory; run it
against the backup first when there is any doubt about the archive.

### 4.2 Point in time: before an error

As 4.1, plus in step 3:

```
recovery_target_time = '2026-11-20 14:03:00+00'   # just before the bad statement
recovery_target_inclusive = false
recovery_target_action = 'pause'
```

With `pause` the server stops at the target still in recovery: check the data
with read-only queries, then `SELECT pg_wal_replay_resume();` to promote, or
restart with an earlier target. Find the time of the error from the audit log
(`AuditInterceptor`), the application log or `pg_stat_statements`.

### 4.3 Managed database or second region

Use the provider's point-in-time restore into a new instance (same major
version), then switch `DATABASE_HOST` in the overlay's config and roll the
Deployments. For the region scenario the second region restores from the
off-site copy of the base backups and the WAL archive, as in 4.1. In both
cases the restore point is whatever the provider or the last off-site sync
reports, and section 5 applies unchanged.

### 4.4 Schema

`npm run migration:show` (or the CLI in the image) against the restored
database. Pending migrations mean the backup predates a release: run the
migration Job of the version that will serve. The readiness probe refuses
traffic until then anyway.

## 5. Making the ledger agree with the chain

Everything between the restore point `T` and the outage happened on-chain
but not in the restored ledger. Settlements are the only rows where that can
cost money; receipts and webhook deliveries are re-created by their clients
and retries.

1. **Settlements after `T`.** List `BatchSettled(escrowId, receiptsHash,
   totalAmount)` events of the hub from the block at `T` to now
   (`cast logs --from-block <block at T> --address $ESCROW_HUB_ADDRESS
   "BatchSettled(bytes32,bytes32,uint256)"`). For each event, find the
   settlement with that `receiptsHash`:
   - row exists, not `settled`: set `status = 'settled'`, `txHash`,
     `settledAt` from the event (one transaction, reviewed by a second person);
   - no row: the settlement was created after `T`. Its receipts were lost with
     it; record the payout in the incident log, the payee has been paid.
2. **Stream claims after `T`.** Same with `StreamClaimed`; claims are paid by
   the payee's own transaction, so only the ledger is behind.
3. **Closes and refunds after `T`.** `EscrowClosed` events: mark the sessions
   closed and refunded as the chain says.
4. **Reconciliation.** Run `POST /reconciliation/run` (admin) and resolve
   every mismatch it reports; it compares each session's spent amount and the
   hub balance with the ledger.
5. **Pause state.** `system_flags` is restored too: re-check `GET
   /admin/pause` and the on-chain `paused()` (`GET /admin/hub`).

Only when reconciliation reports no mismatches: remove `EMERGENCY_PAUSE`,
scale the worker back to 1, and watch the settlement SLO alerts and
`payment_rail_reconciliation_mismatches` for the next hour.

## 6. Other components

### 6.1 Application

Images are immutable; redeploy the last known good `sha-` tag (CI-CD.md,
MAINNET-RUNBOOK 6.1). Nothing to restore.

### 6.2 Secrets

The secret store is backed up by its own service. Restoring it restores the
signer key and the database credentials; regenerated JWT and CSRF secrets
only end sessions.

### 6.3 Lost signer key

A lost (not leaked) key cannot sign: payouts stop, funds stay in the hub.
Rotate to a new key (MAINNET-RUNBOOK 7). Sessions opened under the old key
need the hub owner (`emergencyClose`) to return deposits; plan with the
multisig before resuming.

## 7. Restore drill

Restores that are not practised do not work when needed.

| drill | how often | where | passes when |
|---|---|---|---|
| backup drill | every CI run | `npm run db:backup-drill` (job `backup restore drill`) | a row written after the base backup comes back from the WAL |
| restore check | weekly | `restore-check.sh` against the real backups, from a host with read access | latest backup restores, replays, promotes; `EXPECT_MIGRATIONS` met |
| full DR exercise | quarterly, staging | sections 3 to 5 end to end | RTO and RPO measured within the targets of section 2 |

For the quarterly exercise:

1. Note the time, write a marker row through the API (an escrow with a known
   payer), wait one `archive_timeout`, then destroy the staging database.
2. Follow sections 3, 4.1 and 5 from this document only. Every step that was
   unclear or wrong is fixed here in the same week.
3. Measure: RPO = time of the last write found in the restored ledger vs the
   time of destruction; RTO = destruction to `GET /health/ready` answering
   200 with payouts resumed.
4. Record the result below.

| date | scenario | restore point lag (RPO) | time to ready (RTO) | issues found |
|---|---|---|---|---|
| _first exercise before mainnet launch_ | | | | |

## 8. Communication

- The on-call engineer leads; the person who owns the hub multisig must be
  reachable for any step that needs the owner (unpause, `emergencyClose`).
- Integrators: status page entry at the start of section 3, updates at the
  restore point (what may need to be resubmitted: receipts after `T`) and at
  resume.
- After resume: incident review within five working days, with the timeline,
  the measured RPO and RTO, and the changes to this document.

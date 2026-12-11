# Database

PostgreSQL through TypeORM. Connection settings live in
`src/common/database/database-options.ts` and are shared by the service and the
migration CLI, so both always talk to the same database and the same schema
history table (`schema_migrations`).

## Where the schema comes from

| environment        | schema                                                        |
|--------------------|---------------------------------------------------------------|
| laptop, tests, CI  | schema sync from the entities (`synchronize`), the default    |
| mainnet profile    | migrations only; sync needs MAINNET_ALLOW_SCHEMA_SYNC=true     |
| anywhere else      | migrations when `DATABASE_SYNCHRONIZE=false`                  |

Schema sync is convenient and dangerous for the same reason: it makes the
tables match the entities, including dropping a column that an entity no
longer has. Production databases change only through migrations.

## Migrations

Migrations live in `src/migrations`, one class per file, registered in
`src/migrations/index.ts` (oldest first). The CLI reads the compiled output:

```bash
npm run migration:generate -- src/migrations/AddPayoutMemo  # builds first, diffs entities vs database
npm run build
npm run migration:show      # [X] applied, [ ] pending
npm run migration:run       # applies everything pending, one transaction per migration
npm run migration:revert    # undoes the last one
```

`migration:generate` compares the entities with the database it is pointed
at, so point it at a database that is at the latest migration (run
`migration:run` first, with schema sync off). Review the generated SQL, add
the class to `index.ts`, and commit both. `src/common/database/registry.spec.ts`
fails when an entity file or a migration file is not registered.

Rules for a migration:

- a new column on an existing table is nullable or has a default, so it can be
  added to a table that already has rows;
- `down()` really undoes `up()`, so a release can be rolled back;
- data backfills go into their own migration, not into a schema one.

Deploys run `migration:run` once, before the new version starts (the
production image has no npm: `node node_modules/typeorm/cli.js -d
dist/common/database/data-source.js migration:run`). A single-instance setup
can set `DATABASE_RUN_MIGRATIONS=true` instead and let the service apply them
on boot; with several replicas that would race.

## Adopting migrations on an existing database

`1794931500000-Baseline` creates the schema exactly as schema sync left it.
A database that has been running with sync already has every table, so the
baseline must be recorded as applied rather than run:

```sql
-- once, after `npm run migration:show` has created schema_migrations
INSERT INTO schema_migrations ("timestamp", name) VALUES (1794931500000, 'Baseline1794931500000');
```

Before that, check that the existing schema really matches: point
`npm run migration:generate -- src/migrations/Check` at a copy of the database
with the row inserted. It must report "No changes in database schema were
found"; otherwise the differences are what sync never applied, and they go
into a migration of their own.

A new, empty database simply runs `migration:run`.

## Backups

For a self-hosted Postgres (staging, or mainnet outside a managed service)
`scripts/db` holds the backup tooling; a managed database uses the provider's
point-in-time recovery instead, with the same restore check.

| script              | runs                         | does |
|---------------------|------------------------------|------|
| `archive-wal.sh`    | as `archive_command`         | gzips each WAL segment into the archive, atomically; refuses to overwrite a different file under the same name |
| `backup.sh`         | daily (cron, CronJob)        | `pg_basebackup` with a SHA-256 manifest, `pg_verifybackup`, tar+gzip, checksum; drops base backups past `RETENTION_DAYS` (keeping `MIN_BACKUPS`) and WAL older than the oldest kept backup |
| `restore-check.sh`  | weekly, and before relying on a backup | restores the newest backup into a throwaway server, replays the whole WAL archive, promotes, checks `schema_migrations` and an optional `EXPECT_SQL`, prints row counts |
| `backup-drill.sh`   | CI, locally with docker      | all three end to end, with a row written after the backup that must come back from the WAL |

Server settings for archiving:

```
wal_level = replica
archive_mode = on
archive_command = '/scripts/db/archive-wal.sh %p %f /wal-archive'
archive_timeout = 60
```

`archive_timeout` bounds how much a quiet database can lose (RPO). The backup
role needs `REPLICATION` and a `pg_hba.conf` line of type `replication`. Keep
the backup and WAL directories on storage that does not share a failure with
the database volume, and watch `pg_stat_archiver.failed_count`: a failing
`archive_command` makes Postgres keep every WAL segment until the disk fills.

Restore procedures, RPO/RTO targets and the drill schedule are in
[DISASTER-RECOVERY.md](DISASTER-RECOVERY.md).

## TLS

`DATABASE_SSL=true` enables TLS with certificate checks; `DATABASE_SSL_CA`
takes the CA as PEM (literal `\n` is accepted). Skipping the check
(`DATABASE_SSL_REJECT_UNAUTHORIZED=false`) is for a self-signed staging server
only; the mainnet profile refuses to start with it.

## Composite indexes

Declared with `@Index` on the entity, always with an explicit name. Column
order is deliberate: the equality column first, the range or sort column
second. `src/common/database/indexes.spec.ts` pins the list.

| index                              | table               | columns                     | serves                                                            |
|------------------------------------|---------------------|-----------------------------|-------------------------------------------------------------------|
| `IDX_receipt_escrow_created`       | `payment_receipts`  | `escrowId, createdAt`       | `GET /receipts/:escrowId`                                         |
| `IDX_receipt_settlement_batch`     | `payment_receipts`  | `settlementId, batchIndex`  | inclusion proofs (all receipts of a batch, leaf order)            |
| `IDX_receipt_unsettled` (partial)  | `payment_receipts`  | `createdAt, id`             | batch scheduler scan, `WHERE settlementId IS NULL`                |
| `IDX_receipt_hash`                 | `payment_receipts`  | `receiptHash`               | proof and validation lookups                                      |
| `IDX_escrow_status_created`        | `escrow_sessions`   | `status, createdAt`         | expiry sweep, reconciliation, status gauges                       |
| `IDX_escrow_awaiting_refund` (partial) | `escrow_sessions` | `status, closedAt`        | refund sweep, `WHERE refundedAt IS NULL`                          |
| `IDX_settlement_escrow_created`    | `settlements`       | `escrowId, createdAt`       | `GET /settlements?escrowId=`, refund and reconciliation sums      |
| `IDX_settlement_retry_queue`       | `settlements`       | `status, nextRetryAt`       | retry queue poll, dead-letter list                                |
| `IDX_settlement_created_id`        | `settlements`       | `createdAt, id`             | export keyset pagination                                          |
| `IDX_stream_claim_escrow_claimed`  | `stream_claims`     | `escrowId, claimedAt`       | latest claim of an escrow, per-escrow sums                        |
| `IDX_webhook_delivery_retry_queue` | `webhook_deliveries`| `status, nextAttemptAt`     | webhook retry poll                                                |

The two partial indexes cover only the rows still waiting for work (unsettled
receipts, unrefunded sessions), so they stay small as history grows.

The export pages with `(createdAt, id) > (:cursorAt, :cursorId)` on the bare
columns. The cursor carries `createdAt` as text with microseconds taken from
the database, because rounding it through a JavaScript `Date` (milliseconds)
would skip or repeat rows that share a millisecond.

## Known gap

The spending-limit window filters on `LOWER("agentA")`, because addresses were
stored in whatever case the caller sent. An expression index cannot be
declared through entity decorators, and schema sync drops indexes it does not
know about, so that query is not index-backed yet. It becomes one once
addresses are normalised on write and the filter can use the bare column.

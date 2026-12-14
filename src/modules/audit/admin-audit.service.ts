import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { Attestation, SignerKeyringService } from '../../common/blockchain/signer-keyring.service';
import { ChainBreak, GENESIS_HASH, hashEvent, verifyChain } from './audit-chain';
import { ExportAuditQueryDto, AuditExportFormat } from './dto/export-audit.dto';
import { AdminAuditEvent, AuditOutcome } from './entities/admin-audit-event.entity';

/** Arbitrary but fixed: serialises appends across every instance of the rail. */
export const AUDIT_CHAIN_LOCK = 740_155_0001;
export const AUDIT_EXPORT_DEFAULT_LIMIT = 1_000;
export const AUDIT_EXPORT_MAX_LIMIT = 10_000;
const VERIFY_CHUNK = 1_000;

export const AUDIT_EXPORT_COLUMNS = [
  'seq',
  'occurredAt',
  'actor',
  'action',
  'method',
  'path',
  'outcome',
  'statusCode',
  'ip',
  'details',
  'prevHash',
  'hash',
] as const;

export interface AuditInput {
  actor: string;
  action: string;
  method: string;
  path: string;
  outcome: AuditOutcome;
  statusCode: number;
  ip: string | null;
  details: Record<string, unknown>;
}

export interface AuditExportPage {
  body: string;
  contentType: string;
  filename: string;
  count: number;
  nextCursor: string | null;
  /** Signed statement over the newest event of the page; null for an empty page. */
  attestation: Attestation | null;
}

export interface AuditVerification {
  valid: boolean;
  checked: number;
  head: { seq: string; hash: string } | null;
  brokenAt: ChainBreak | null;
}

/**
 * Append-only, hash-chained log of administrative actions, and its export for
 * an external security review.
 *
 * Appends take a transaction-scoped advisory lock, read the newest hash and
 * insert the next event, so two instances can never fork the chain. The
 * export is keyset-paginated on `seq` and signed with the rail's current key:
 * a reviewer checks the hashes offline and the signature against the signer
 * address published in GET /admin/signer.
 */
@Injectable()
export class AdminAuditService {
  private readonly logger = new Logger(AdminAuditService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly keyring: SignerKeyringService,
  ) {}

  async record(input: AuditInput, at: Date = new Date()): Promise<AdminAuditEvent> {
    return this.dataSource.transaction((manager) => this.append(manager, input, at));
  }

  private async append(manager: EntityManager, input: AuditInput, at: Date): Promise<AdminAuditEvent> {
    await manager.query('SELECT pg_advisory_xact_lock($1)', [AUDIT_CHAIN_LOCK]);
    const repo = manager.getRepository(AdminAuditEvent);
    const [last] = await repo.find({ order: { seq: 'DESC' }, take: 1 });
    const prevHash = last?.hash ?? GENESIS_HASH;
    // Millisecond precision on both sides of the hash: what JS sends is what comes back.
    const occurredAt = new Date(Math.floor(at.getTime()));
    const fields = { ...input, occurredAt };
    return repo.save(repo.create({ ...fields, prevHash, hash: hashEvent(prevHash, fields) }));
  }

  async exportPage(query: ExportAuditQueryDto): Promise<AuditExportPage> {
    const format = query.format ?? AuditExportFormat.NDJSON;
    const limit = Math.min(query.limit ?? AUDIT_EXPORT_DEFAULT_LIMIT, AUDIT_EXPORT_MAX_LIMIT);
    const after = query.cursor ? decodeCursor(query.cursor) : null;

    const qb = this.dataSource
      .getRepository(AdminAuditEvent)
      .createQueryBuilder('event')
      .orderBy('event.seq', 'ASC')
      .limit(limit + 1);
    if (after !== null) qb.andWhere('event.seq > :after', { after });
    if (query.from) qb.andWhere('event.occurredAt >= :from', { from: new Date(query.from) });
    if (query.to) qb.andWhere('event.occurredAt < :to', { to: new Date(query.to) });
    if (query.actor) qb.andWhere('event.actor = :actor', { actor: query.actor });

    const rows = await qb.getMany();
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const nextCursor = rows.length > limit && last ? encodeCursor(last.seq) : null;
    const attestation = last
      ? await this.keyring.attest('admin-audit-export', {
          firstSeq: page[0].seq,
          lastSeq: last.seq,
          lastHash: last.hash,
          count: page.length,
        })
      : null;

    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    return format === AuditExportFormat.CSV
      ? {
          body: toCsv(page),
          contentType: 'text/csv; charset=utf-8',
          filename: `admin-audit-${stamp}.csv`,
          count: page.length,
          nextCursor,
          attestation,
        }
      : {
          body: page.map((event) => JSON.stringify(serialise(event))).join('\n') + (page.length ? '\n' : ''),
          contentType: 'application/x-ndjson; charset=utf-8',
          filename: `admin-audit-${stamp}.ndjson`,
          count: page.length,
          nextCursor,
          attestation,
        };
  }

  /** Walks the whole chain from the first event and recomputes every hash. */
  async verify(): Promise<AuditVerification> {
    const repo = this.dataSource.getRepository(AdminAuditEvent);
    let previous: string = GENESIS_HASH;
    let after = '0';
    let checked = 0;
    let head: AuditVerification['head'] = null;
    for (;;) {
      const chunk = await repo
        .createQueryBuilder('event')
        .where('event.seq > :after', { after })
        .orderBy('event.seq', 'ASC')
        .limit(VERIFY_CHUNK)
        .getMany();
      if (chunk.length === 0) break;
      const broken = verifyChain(chunk, previous);
      if (broken) {
        this.logger.error(`Admin audit chain broken at seq ${broken.seq}: ${broken.reason}`);
        return { valid: false, checked: checked + chunk.findIndex((event) => event.seq === broken.seq), head, brokenAt: broken };
      }
      checked += chunk.length;
      const last = chunk[chunk.length - 1];
      previous = last.hash;
      after = last.seq;
      head = { seq: last.seq, hash: last.hash };
    }
    return { valid: true, checked, head, brokenAt: null };
  }
}

function serialise(event: AdminAuditEvent) {
  return {
    seq: event.seq,
    occurredAt: new Date(event.occurredAt).toISOString(),
    actor: event.actor,
    action: event.action,
    method: event.method,
    path: event.path,
    outcome: event.outcome,
    statusCode: event.statusCode,
    ip: event.ip,
    details: event.details ?? {},
    prevHash: event.prevHash,
    hash: event.hash,
  };
}

function csvField(value: unknown): string {
  const text = value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  // Quote everything that could break the row, and neutralise spreadsheet formulas.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) || safe !== text ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function toCsv(events: AdminAuditEvent[]): string {
  const lines = [AUDIT_EXPORT_COLUMNS.join(',')];
  for (const event of events) {
    const row = serialise(event) as Record<string, unknown>;
    lines.push(AUDIT_EXPORT_COLUMNS.map((column) => csvField(row[column])).join(','));
  }
  return lines.join('\n') + '\n';
}

export function encodeCursor(seq: string): string {
  return Buffer.from(`audit:${seq}`).toString('base64url');
}

export function decodeCursor(cursor: string): string {
  const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  const match = /^audit:(\d{1,19})$/.exec(decoded);
  if (!match) throw new BadRequestException('cursor is not a value returned by this export');
  return match[1];
}

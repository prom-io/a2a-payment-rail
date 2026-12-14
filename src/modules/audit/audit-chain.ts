import { createHash } from 'crypto';

/**
 * Hash chain over the admin audit log.
 *
 *   hash(n) = sha256( canonical([prevHash, occurredAt, actor, action, method,
 *                                path, outcome, statusCode, ip, details]) )
 *   prevHash(n) = hash(n - 1), and 64 zeros for the first event
 *
 * `canonical` is JSON with object keys sorted at every level, so the hash does
 * not depend on how Postgres (jsonb) or a reviewer's tooling orders keys. An
 * external reviewer can recompute every hash from an export alone; the export
 * also carries the rail's signature over the newest hash it contains.
 */

export const GENESIS_HASH = '0'.repeat(64);

export interface ChainedFields {
  occurredAt: Date | string;
  actor: string;
  action: string;
  method: string;
  path: string;
  outcome: string;
  statusCode: number;
  ip: string | null;
  details: Record<string, unknown>;
}

export interface ChainedEvent extends ChainedFields {
  seq: string | number;
  prevHash: string;
  hash: string;
}

export type ChainBreak = { seq: string; reason: 'hash_mismatch' | 'broken_link' };

/** JSON with sorted keys; arrays keep their order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (value !== null && typeof value === 'object') {
    const entries = Object.keys(value as Record<string, unknown>)
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function hashEvent(prevHash: string, event: ChainedFields): string {
  const occurredAt = new Date(event.occurredAt).toISOString();
  const payload = canonicalJson([
    prevHash,
    occurredAt,
    event.actor,
    event.action,
    event.method,
    event.path,
    event.outcome,
    event.statusCode,
    event.ip,
    event.details ?? {},
  ]);
  return createHash('sha256').update(payload).digest('hex');
}

/**
 * Checks a run of consecutive events, oldest first. `expectedPrev` is the hash
 * the first event must link to (the genesis hash for a full chain, or the hash
 * of the event just before the run). Returns the first break, or null.
 */
export function verifyChain(events: ChainedEvent[], expectedPrev: string | null = GENESIS_HASH): ChainBreak | null {
  let previous = expectedPrev;
  for (const event of events) {
    if (previous !== null && event.prevHash !== previous) {
      return { seq: String(event.seq), reason: 'broken_link' };
    }
    if (hashEvent(event.prevHash, event) !== event.hash) {
      return { seq: String(event.seq), reason: 'hash_mismatch' };
    }
    previous = event.hash;
  }
  return null;
}

const SECRET_KEY = /(key|secret|password|passphrase|token|signature|mnemonic|authorization|cookie)/i;
const MAX_DETAILS_BYTES = 4_096;

/** Replaces the values of secret-looking keys, at any depth. */
export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      result[key] = SECRET_KEY.test(key) ? '[redacted]' : redact(inner);
    }
    return result;
  }
  return value;
}

/** Redacted request details, cut down to a size a reviewer can read. */
export function auditDetails(parts: Record<string, unknown>): Record<string, unknown> {
  const cleaned = redact(
    Object.fromEntries(
      Object.entries(parts).filter(
        ([, value]) => value !== undefined && !(typeof value === 'object' && value !== null && Object.keys(value).length === 0),
      ),
    ),
  ) as Record<string, unknown>;
  const size = Buffer.byteLength(JSON.stringify(cleaned));
  return size > MAX_DETAILS_BYTES ? { truncated: true, bytes: size } : cleaned;
}

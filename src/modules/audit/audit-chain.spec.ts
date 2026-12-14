import { auditDetails, canonicalJson, ChainedEvent, GENESIS_HASH, hashEvent, redact, verifyChain } from './audit-chain';

function chain(count: number): ChainedEvent[] {
  const events: ChainedEvent[] = [];
  let prev = GENESIS_HASH;
  for (let i = 1; i <= count; i += 1) {
    const fields = {
      occurredAt: new Date(Date.UTC(2026, 11, 1, 10, 0, i)),
      actor: `ops-${i % 2}`,
      action: 'PauseController.pause',
      method: 'POST',
      path: '/admin/pause',
      outcome: 'success',
      statusCode: 200,
      ip: '10.0.0.7',
      details: { body: { scope: 'settlement', reason: `drill ${i}` } },
    };
    const hash = hashEvent(prev, fields);
    events.push({ ...fields, seq: String(i), prevHash: prev, hash });
    prev = hash;
  }
  return events;
}

describe('admin audit hash chain', () => {
  it('serialises objects with sorted keys at every depth', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } })).toBe(
      '{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}',
    );
    expect(canonicalJson({ skipped: undefined, at: new Date('2026-12-01T00:00:00Z') })).toBe(
      '{"at":"2026-12-01T00:00:00.000Z"}',
    );
  });

  it('hashes independently of key order, as jsonb returns it', () => {
    const base = {
      occurredAt: '2026-12-01T10:00:00.000Z',
      actor: 'ops-1',
      action: 'a',
      method: 'POST',
      path: '/x',
      outcome: 'success',
      statusCode: 200,
      ip: null,
    };
    expect(hashEvent(GENESIS_HASH, { ...base, details: { a: 1, b: 2 } })).toBe(
      hashEvent(GENESIS_HASH, { ...base, details: { b: 2, a: 1 } }),
    );
    expect(hashEvent(GENESIS_HASH, { ...base, details: {} })).toMatch(/^[0-9a-f]{64}$/);
  });

  it('accepts an intact chain from genesis and a run from the middle', () => {
    const events = chain(5);

    expect(verifyChain(events)).toBeNull();
    expect(verifyChain(events.slice(2), events[1].hash)).toBeNull();
    // a run whose predecessor is unknown is checked for internal consistency only
    expect(verifyChain(events.slice(3), null)).toBeNull();
  });

  it('detects an edited event', () => {
    const events = chain(4);
    events[1] = { ...events[1], details: { body: { scope: 'all', reason: 'drill 2' } } };

    expect(verifyChain(events)).toEqual({ seq: '2', reason: 'hash_mismatch' });
  });

  it('detects a deleted event', () => {
    const events = chain(4);
    events.splice(2, 1);

    expect(verifyChain(events)).toEqual({ seq: '4', reason: 'broken_link' });
  });

  it('detects an edit that also recomputed its own hash', () => {
    const events = chain(4);
    const forged = { ...events[1], actor: 'someone-else' };
    forged.hash = hashEvent(forged.prevHash, forged);
    events[1] = forged;

    expect(verifyChain(events)).toEqual({ seq: '3', reason: 'broken_link' });
  });

  it('redacts secret-looking keys at any depth', () => {
    expect(
      redact({
        scope: 'all',
        privateKey: '0xabc',
        nested: [{ apiToken: 't', note: 'ok' }],
        Authorization: 'Bearer x',
      }),
    ).toEqual({ scope: 'all', privateKey: '[redacted]', nested: [{ apiToken: '[redacted]', note: 'ok' }], Authorization: '[redacted]' });
  });

  it('keeps request details small and leaves out empty parts', () => {
    expect(auditDetails({ params: {}, query: {}, body: { scope: 'all', reason: 'drill' } })).toEqual({
      body: { scope: 'all', reason: 'drill' },
    });
    expect(auditDetails({ body: { blob: 'x'.repeat(5_000) } })).toEqual({ truncated: true, bytes: expect.any(Number) });
  });
});

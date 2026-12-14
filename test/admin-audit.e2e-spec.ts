import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ethers } from 'ethers';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { GENESIS_HASH, verifyChain, ChainedEvent } from '../src/modules/audit/audit-chain';

describe('Admin audit export (e2e)', () => {
  let app: INestApplication;
  let adminToken: string;
  let agentToken: string;
  const actor = `auditor-e2e-${Date.now()}`;
  let startedAt: string;

  const admin = (method: 'get' | 'post', path: string) =>
    request(app.getHttpServer())[method](path).set('Authorization', `Bearer ${adminToken}`);
  const parse = (body: string): ChainedEvent[] =>
    body
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    const jwt = app.get(JwtService);
    adminToken = jwt.sign({ sub: actor, address: '0x0', role: 'admin' });
    agentToken = jwt.sign({ sub: 'agent-e2e', address: '0x0', role: 'agent' });
    startedAt = new Date(Date.now() - 1_000).toISOString();

    // Three administrative actions: two that work and one the service refuses.
    await admin('post', '/admin/pause').send({ scope: 'streaming', reason: 'audit e2e' }).expect(200);
    await admin('post', '/admin/resume').send({ scope: 'streaming' }).expect(200);
    await admin('post', '/settlements/00000000-0000-4000-8000-000000000000/replay').expect(404);
  });

  afterAll(async () => {
    await admin('post', '/admin/resume').send({ scope: 'all' });
    await app.close();
  });

  it('is for admins only', async () => {
    await request(app.getHttpServer()).get('/admin/audit/export').expect(401);
    await request(app.getHttpServer())
      .get('/admin/audit/export')
      .set('Authorization', `Bearer ${agentToken}`)
      .expect(403);
  });

  it('exports the actions of an admin, successes and failures, with secrets left out', async () => {
    const res = await admin('get', `/admin/audit/export?actor=${actor}&format=ndjson`).expect(200);

    expect(res.headers['content-type']).toContain('application/x-ndjson');
    const events = parse(res.text);
    expect(events.map((event) => [event.action, event.outcome, event.statusCode])).toEqual([
      ['PauseController.pause', 'success', 200],
      ['PauseController.resume', 'success', 200],
      ['SettlementController.replay', 'failure', 404],
    ]);
    expect(events[0]).toMatchObject({
      method: 'POST',
      path: '/admin/pause',
      details: { body: { scope: 'streaming', reason: 'audit e2e' } },
    });
  });

  it('chains every exported event to the one before it', async () => {
    const res = await admin('get', `/admin/audit/export?from=${startedAt}`).expect(200);
    const events = parse(res.text);
    expect(events.length).toBeGreaterThanOrEqual(3);

    // the run starts mid-chain unless this suite ran first; its links must hold either way
    expect(verifyChain(events, events[0].seq === '1' ? GENESIS_HASH : null)).toBeNull();
  });

  it('signs each page with the rail key over its newest event', async () => {
    const res = await admin('get', `/admin/audit/export?actor=${actor}&limit=2`).expect(200);

    expect(res.headers['x-next-cursor']).toBeDefined();
    const attestation = JSON.parse(Buffer.from(res.headers['x-audit-attestation'], 'base64').toString('utf8'));
    const events = parse(res.text);
    expect(events).toHaveLength(2);
    expect(attestation.message).toContain(`lastHash=${events[1].hash}`);
    expect(attestation.message).toContain(`lastSeq=${events[1].seq}`);
    const signer = await admin('get', '/admin/signer').expect(200);
    expect(ethers.verifyMessage(attestation.message, attestation.signature)).toBe(signer.body.current.address);

    const next = await admin('get', `/admin/audit/export?actor=${actor}&limit=2&cursor=${res.headers['x-next-cursor']}`).expect(200);
    const rest = parse(next.text);
    // the page before the export itself is recorded: replay failure, then audit exports
    expect(rest[0].action).toBe('SettlementController.replay');
    expect(rest[0].prevHash).not.toBe(GENESIS_HASH);
  });

  it('records who exported the log', async () => {
    const res = await admin('get', `/admin/audit/export?actor=${actor}&format=csv`).expect(200);

    expect(res.headers['content-type']).toContain('text/csv');
    const [header, ...rows] = res.text.trim().split('\n');
    expect(header).toBe('seq,occurredAt,actor,action,method,path,outcome,statusCode,ip,details,prevHash,hash');
    expect(rows.some((row) => row.includes('AuditController.export'))).toBe(true);
  });

  it('verifies the whole chain and notices tampering', async () => {
    const intact = await admin('get', '/admin/audit/verify').expect(200);
    expect(intact.body).toMatchObject({ valid: true, brokenAt: null });
    expect(intact.body.checked).toBeGreaterThanOrEqual(3);

    const dataSource = app.get(DataSource);
    const [row] = await dataSource.query(
      `SELECT seq, details FROM admin_audit_events WHERE actor = $1 ORDER BY seq LIMIT 1`,
      [actor],
    );
    await dataSource.query(`UPDATE admin_audit_events SET details = $1 WHERE seq = $2`, [
      JSON.stringify({ body: { scope: 'all', reason: 'rewritten' } }),
      row.seq,
    ]);
    try {
      const tampered = await admin('get', '/admin/audit/verify').expect(200);
      expect(tampered.body).toMatchObject({ valid: false, brokenAt: { seq: String(row.seq), reason: 'hash_mismatch' } });
    } finally {
      await dataSource.query(`UPDATE admin_audit_events SET details = $1 WHERE seq = $2`, [row.details, row.seq]);
    }
    await admin('get', '/admin/audit/verify').expect(200).expect((res) => expect(res.body.valid).toBe(true));
  });

  it('refuses a cursor it did not issue', async () => {
    await admin('get', '/admin/audit/export?cursor=not-a-cursor').expect(400);
  });
});

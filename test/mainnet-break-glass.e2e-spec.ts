import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ethers } from 'ethers';
import request from 'supertest';
import { SignerKeyringService } from '../src/common/blockchain/signer-keyring.service';
import { configStub } from '../src/testing/stubs';
import { bootApp, ensureMainnetDbRole, installFakeChain, uninstallFakeChain, useMainnetEnv } from './support/mainnet-e2e';

/**
 * Mainnet with the break-glass settings an incident leaves behind:
 * EMERGENCY_PAUSE from the environment, and a signer rotation whose overlap
 * window has already closed.
 */
describe('Mainnet break-glass settings (e2e)', () => {
  const CURRENT_KEY = '0x' + '4f'.repeat(32);
  const RETIRED_KEY = '0x' + '6b'.repeat(32);

  let app: INestApplication;
  let restoreEnv: () => void;
  let adminToken: string;

  const http = () => request(app.getHttpServer());
  const admin = (method: 'get' | 'post', path: string) =>
    http()[method](path).set('Authorization', `Bearer ${adminToken}`);

  beforeAll(async () => {
    await ensureMainnetDbRole();
    installFakeChain(8800);
    restoreEnv = useMainnetEnv({
      BLOCKCHAIN_PRIVATE_KEY: CURRENT_KEY,
      BLOCKCHAIN_PREVIOUS_PRIVATE_KEY: RETIRED_KEY,
      // rotated three days ago with a one-day overlap: the old key is out
      SIGNER_ROTATED_AT: new Date(Date.now() - 3 * 86_400_000).toISOString(),
      SIGNER_OVERLAP_SECONDS: '86400',
      EMERGENCY_PAUSE: 'settlement',
      READINESS_CHAIN_CACHE_MS: '0',
    });
    app = await bootApp();
    adminToken = app.get(JwtService).sign({ sub: 'ops-break-glass-e2e', address: '0x0', role: 'admin' });
  });

  afterAll(async () => {
    await app.close();
    restoreEnv();
    uninstallFakeChain();
  });

  it('starts with settlements paused from the environment', async () => {
    const res = await admin('get', '/admin/pause').expect(200);

    expect(res.body.settlement).toMatchObject({ paused: true, source: 'env', reason: 'EMERGENCY_PAUSE' });
    expect(res.body.streaming.paused).toBe(false);
    await http()
      .post('/settlements/batch')
      .send({ escrowId: '00000000-0000-4000-8000-000000000002', receiptsHash: '0x' + 'ef'.repeat(32), totalAmount: 1 })
      .expect(503);
  });

  it('cannot be lifted through the API, a compromised admin token included', async () => {
    const res = await admin('post', '/admin/resume').send({ scope: 'settlement' }).expect(409);

    expect(res.body.message).toMatch(/EMERGENCY_PAUSE/);
    expect((await admin('get', '/admin/pause').expect(200)).body.settlement.paused).toBe(true);
  });

  it('records the refused attempt in the admin audit log', async () => {
    const audit = await admin('get', '/admin/audit/export?actor=ops-break-glass-e2e').expect(200);
    const events = audit.text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));

    expect(events).toEqual([
      expect.objectContaining({ action: 'PauseController.resume', outcome: 'failure', statusCode: 409 }),
    ]);
  });

  it('stays ready: a paused rail is working as intended', async () => {
    const res = await http().get('/health/ready').expect(200);

    expect(res.body.checks.migrations.status).toBe('ok');
  });

  it('no longer accepts the retired key once its overlap has passed', async () => {
    const signer = await admin('get', '/admin/signer').expect(200);
    expect(signer.body.previous).toMatchObject({ address: new ethers.Wallet(RETIRED_KEY).address, accepted: false });

    const root = ethers.hexlify(ethers.randomBytes(32));
    const retired = await new SignerKeyringService(configStub({ 'blockchain.privateKey': RETIRED_KEY })).attest(
      'receipt-batch-root',
      { root, leafCount: 1 },
    );
    const res = await http()
      .post('/receipts/proof/verify')
      .send({ receiptHash: root, proof: [], root, attestation: { message: retired.message, signature: retired.signature } })
      .expect(200);

    expect(res.body).toEqual({
      valid: true,
      attestation: {
        valid: false,
        signer: new ethers.Wallet(RETIRED_KEY).address,
        role: null,
        reason: 'previous_signer_expired',
      },
    });
  });
});

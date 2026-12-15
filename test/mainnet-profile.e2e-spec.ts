import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ethers } from 'ethers';
import request from 'supertest';
import { SignerKeyringService } from '../src/common/blockchain/signer-keyring.service';
import { DrainService } from '../src/modules/ops/drain.service';
import { configStub } from '../src/testing/stubs';
import {
  bootApp,
  ensureMainnetDbRole,
  FakeChain,
  installFakeChain,
  uninstallFakeChain,
  useMainnetEnv,
} from './support/mainnet-e2e';

/**
 * The rail booted the way it runs in production: mainnet profile, startup
 * validation on, schema from migrations (no sync), two RPC endpoints, and a
 * signer rotation in progress.
 */
describe('Mainnet profile (e2e)', () => {
  const CURRENT_KEY = '0x' + '4f'.repeat(32);
  const PREVIOUS_KEY = '0x' + '6b'.repeat(32);
  const STRANGER_KEY = '0x' + '9d'.repeat(32);
  const PRIMARY = 'rpc.mainnet.example';
  const BACKUP = 'rpc.backup.example';

  let app: INestApplication;
  let chain: FakeChain;
  let restoreEnv: () => void;
  let adminToken: string;

  const http = () => request(app.getHttpServer());
  const admin = (method: 'get' | 'post', path: string) =>
    http()[method](path).set('Authorization', `Bearer ${adminToken}`);
  const ready = () => http().get('/health/ready');

  beforeAll(async () => {
    await ensureMainnetDbRole();
    chain = installFakeChain(8800);
    restoreEnv = useMainnetEnv({
      BLOCKCHAIN_PRIVATE_KEY: CURRENT_KEY,
      BLOCKCHAIN_PREVIOUS_PRIVATE_KEY: PREVIOUS_KEY,
      SIGNER_ROTATED_AT: new Date(Date.now() - 3_600_000).toISOString(),
      SIGNER_OVERLAP_SECONDS: '86400',
      READINESS_MIN_SIGNER_BALANCE: '0.5',
      READINESS_CHAIN_CACHE_MS: '0',
      RPC_BREAKER_FAILURE_THRESHOLD: '1',
      RPC_BREAKER_COOLDOWN_MS: '600000',
      SHUTDOWN_READINESS_DELAY_MS: '0',
    });
    app = await bootApp();
    adminToken = app.get(JwtService).sign({ sub: 'ops-mainnet-e2e', address: '0x0', role: 'admin' });
  });

  afterAll(async () => {
    await admin('post', '/admin/resume').send({ scope: 'all' });
    await app.close();
    restoreEnv();
    uninstallFakeChain();
  });

  describe('readiness', () => {
    it('is ready: migrations applied, RPC on the right chain, signer funded', async () => {
      const res = await ready().expect(200);

      expect(res.body.status).toBe('ready');
      expect(res.body.checks.database.status).toBe('ok');
      // mainnet never syncs: the schema must come from the migrations
      expect(res.body.checks.migrations).toMatchObject({ status: 'ok' });
      expect(res.body.checks.migrations.applied).toBeGreaterThanOrEqual(2);
      expect(res.body.checks.rpc).toMatchObject({ status: 'ok', block: chain.blockNumber });
      expect(res.body.checks.signer).toMatchObject({
        status: 'ok',
        address: new ethers.Wallet(CURRENT_KEY).address,
        balance: '1.0',
      });
    });

    it('keeps serving through the backup endpoint when the primary RPC fails', async () => {
      chain.down.add(PRIMARY);
      try {
        const res = await ready().expect(200);

        const endpoints = res.body.checks.rpc.endpoints;
        expect(endpoints).toEqual([
          expect.objectContaining({ endpoint: PRIMARY, primary: true, active: false, state: 'open' }),
          expect.objectContaining({ endpoint: BACKUP, primary: false, active: true, state: 'closed' }),
        ]);
        expect(JSON.stringify(endpoints)).not.toContain('/v1/key');
        expect(chain.calls.some((call) => call.host === BACKUP)).toBe(true);
      } finally {
        chain.down.delete(PRIMARY);
      }
    });

    it('takes the instance out of rotation when no RPC endpoint answers', async () => {
      chain.down.add(PRIMARY);
      chain.down.add(BACKUP);
      try {
        const res = await ready().expect(503);

        expect(res.body.status).toBe('not_ready');
        expect(res.body.checks.rpc.status).toBe('fail');
        expect(res.body.checks.signer).toEqual({ status: 'fail', detail: 'rpc unavailable' });
        // liveness is a different question: restarting would not bring the RPC back
        await http().get('/health/live').expect(200);
      } finally {
        chain.down.clear();
      }
    });

    it('is not ready while the signer cannot pay for gas', async () => {
      chain.balanceWei = ethers.parseEther('0.1');
      // ethers keeps identical requests for 250 ms; let the last balance answer expire
      await new Promise((resolve) => setTimeout(resolve, 300));
      try {
        const res = await ready().expect(503);
        expect(res.body.checks.signer).toMatchObject({ status: 'fail', detail: 'signer balance 0.1 is below 0.5' });
      } finally {
        chain.balanceWei = 10n ** 18n;
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    });

    it('is not ready when the endpoint starts serving another chain', async () => {
      chain.chainId = 1;
      try {
        const res = await ready().expect(503);
        expect(res.body.checks.rpc.status).toBe('fail');
        expect(res.body.checks.rpc.detail).toMatch(/network changed|expected 8800/);
      } finally {
        chain.chainId = 8800;
      }
      await ready().expect(200);
    });
  });

  describe('emergency pause', () => {
    it('pauses settlements on mainnet without taking the instance out of rotation', async () => {
      await admin('post', '/admin/pause').send({ scope: 'settlement', reason: 'mainnet e2e drill' }).expect(200);

      const refused = await http()
        .post('/settlements/batch')
        .send({ escrowId: '00000000-0000-4000-8000-000000000001', receiptsHash: '0x' + 'cd'.repeat(32), totalAmount: 1 })
        .expect(503);
      expect(refused.body.message).toBe('settlement is paused by the operator: mainnet e2e drill');

      // paused is not broken: still live and still ready, the gauge says why payouts stopped
      const health = await http().get('/health').expect(200);
      expect(health.body.paused).toEqual({ settlement: true, streaming: false });
      await ready().expect(200);
      const metrics = await http().get('/metrics').expect(200);
      expect(metrics.text).toContain('payment_rail_paused{scope="settlement"} 1');
    });

    it('is lifted through the API and recorded in the admin audit log', async () => {
      await admin('post', '/admin/resume').send({ scope: 'settlement' }).expect(200);

      const audit = await admin('get', '/admin/audit/export?actor=ops-mainnet-e2e').expect(200);
      const actions = audit.text
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).action);
      expect(actions).toEqual(['PauseController.pause', 'PauseController.resume']);
    });
  });

  describe('signer key rotation', () => {
    const attestWith = (key: string, root: string) =>
      new SignerKeyringService(configStub({ 'blockchain.privateKey': key })).attest('receipt-batch-root', {
        root,
        leafCount: 1,
      });
    const verify = async (key: string) => {
      const root = ethers.hexlify(ethers.randomBytes(32));
      const attestation = await attestWith(key, root);
      const res = await http()
        .post('/receipts/proof/verify')
        .send({ receiptHash: root, proof: [], root, attestation: { message: attestation.message, signature: attestation.signature } })
        .expect(200);
      return res.body;
    };

    it('reports the rotation with addresses only', async () => {
      const res = await admin('get', '/admin/signer').expect(200);

      expect(res.body.current.address).toBe(new ethers.Wallet(CURRENT_KEY).address);
      expect(res.body.previous).toMatchObject({ address: new ethers.Wallet(PREVIOUS_KEY).address, accepted: true });
      expect(JSON.stringify(res.body)).not.toContain('4f4f4f');
    });

    it('accepts attestations of the current key and, during the overlap, of the previous one', async () => {
      expect((await verify(CURRENT_KEY)).attestation).toMatchObject({ valid: true, role: 'current' });
      expect((await verify(PREVIOUS_KEY)).attestation).toMatchObject({ valid: true, role: 'previous' });
    });

    it('refuses a key that never belonged to the rail', async () => {
      expect((await verify(STRANGER_KEY)).attestation).toMatchObject({ valid: false, reason: 'unknown_signer' });
    });
  });

  describe('shutdown', () => {
    it('reports not ready as soon as the workers start draining', async () => {
      await ready().expect(200);

      await app.get(DrainService).drain('SIGTERM');

      const res = await ready().expect(503);
      expect(res.body).toMatchObject({ status: 'not_ready', shuttingDown: true });
    });
  });
});

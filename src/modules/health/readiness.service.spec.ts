import { ethers } from 'ethers';
import { DataSource } from 'typeorm';
import { BlockchainService } from '../../common/blockchain/blockchain.service';
import { SignerKeyringService } from '../../common/blockchain/signer-keyring.service';
import { configStub } from '../../testing/stubs';
import { MetricsService } from '../metrics/metrics.service';
import { DrainService } from '../ops/drain.service';
import { ReadinessService } from './readiness.service';

const SIGNER = ethers.getAddress('0x' + '5e'.repeat(20));

function build(options: {
  config?: Record<string, unknown>;
  synchronize?: boolean;
  migrations?: string[];
  applied?: string[] | Error;
  drain?: DrainService;
} = {}) {
  const migrations = (options.migrations ?? ['Baseline1794931500000']).map((name) => ({ name }));
  const query = jest.fn(async (sql: string) => {
    if (sql === 'SELECT 1') return [{ '?column?': 1 }];
    if (options.applied instanceof Error) throw options.applied;
    return (options.applied ?? migrations.map((migration) => migration.name)).map((name) => ({ name }));
  });
  const dataSource = { query, migrations, options: { synchronize: options.synchronize ?? false } };
  const provider = {
    getNetwork: jest.fn(async () => ({ chainId: 8800n })),
    getBlockNumber: jest.fn(async () => 1234),
    getBalance: jest.fn(async () => ethers.parseEther('2')),
  };
  const blockchain = {
    getProvider: () => provider,
    getWallet: () => ({ address: SIGNER }),
    rpcStatus: jest.fn(() => [{ endpoint: 'rpc.example', primary: true, active: true, state: 'closed' }]),
  };
  const keyring = { currentAddress: SIGNER };
  const metrics = new MetricsService();
  const service = new ReadinessService(
    dataSource as unknown as DataSource,
    blockchain as unknown as BlockchainService,
    keyring as unknown as SignerKeyringService,
    configStub({ ESCROW_HUB_ADDRESS: '0x' + 'a1'.repeat(20), CHAIN_ID: '8800', ...options.config }),
    metrics,
    options.drain,
  );
  let clock = 1_000_000;
  service.now = () => clock;
  const advance = (ms: number) => {
    clock += ms;
  };
  return { service, query, provider, blockchain, keyring, metrics, advance };
}

describe('ReadinessService', () => {
  it('is ready when the database, the schema, the RPC and the signer are fine', async () => {
    const { service } = build();

    const result = await service.check();

    expect(result.ready).toBe(true);
    expect(result.shuttingDown).toBe(false);
    expect(result.checks.database).toEqual({ status: 'ok' });
    expect(result.checks.migrations).toEqual({ status: 'ok', applied: 1 });
    expect(result.checks.rpc).toMatchObject({ status: 'ok', block: 1234 });
    expect(result.checks.rpc.endpoints).toHaveLength(1);
    expect(result.checks.signer).toEqual({ status: 'ok', address: SIGNER, balance: '2.0' });
  });

  it('is not ready while the database does not answer', async () => {
    const { service, query } = build();
    query.mockRejectedValueOnce(new Error('connect ECONNREFUSED 10.0.0.5:5432'));

    const result = await service.check();

    expect(result.ready).toBe(false);
    expect(result.checks.database).toEqual({ status: 'fail', detail: 'connect ECONNREFUSED 10.0.0.5:5432' });
  });

  it('holds traffic back until every migration of this build is applied', async () => {
    const { service } = build({ migrations: ['Baseline1794931500000', 'AddMemo1795000000000'], applied: ['Baseline1794931500000'] });

    const result = await service.check();

    expect(result.ready).toBe(false);
    expect(result.checks.migrations).toEqual({
      status: 'fail',
      detail: '1 pending migration(s)',
      pending: ['AddMemo1795000000000'],
    });
  });

  it('treats a missing migration history as nothing applied', async () => {
    const { service } = build({ applied: new Error('relation "schema_migrations" does not exist') });

    const result = await service.check();

    expect(result.checks.migrations).toMatchObject({ status: 'fail', pending: ['Baseline1794931500000'] });
  });

  it('stops reading the history once everything was applied', async () => {
    const { service, query } = build();
    await service.check();
    await service.check();

    const historyReads = query.mock.calls.filter(([sql]) => String(sql).includes('schema_migrations'));
    expect(historyReads).toHaveLength(1);
  });

  it('skips the migration check under schema sync', async () => {
    const { service } = build({ synchronize: true, applied: [] });

    expect((await service.check()).checks.migrations).toEqual({ status: 'skipped', detail: 'schema sync is on' });
  });

  it('skips rpc and signer without a hub: the rail keeps its books off-chain', async () => {
    const { service, provider } = build({ config: { ESCROW_HUB_ADDRESS: '' } });

    const result = await service.check();

    expect(result.ready).toBe(true);
    expect(result.checks.rpc.status).toBe('skipped');
    expect(result.checks.signer.status).toBe('skipped');
    expect(provider.getNetwork).not.toHaveBeenCalled();
  });

  it('is not ready when the RPC serves another chain', async () => {
    const { service, provider } = build();
    provider.getNetwork.mockResolvedValueOnce({ chainId: 1n });

    const result = await service.check();

    expect(result.ready).toBe(false);
    expect(result.checks.rpc).toMatchObject({ status: 'fail', detail: 'RPC serves chain 1, expected 8800' });
  });

  it('is not ready when no RPC endpoint answers, and does not ask for the balance', async () => {
    const { service, provider } = build();
    provider.getNetwork.mockRejectedValueOnce(Object.assign(new Error('All RPC endpoints failed'), { code: 'NETWORK_ERROR' }));

    const result = await service.check();

    expect(result.checks.rpc).toMatchObject({ status: 'fail', detail: 'All RPC endpoints failed' });
    expect(result.checks.signer).toEqual({ status: 'fail', detail: 'rpc unavailable' });
    expect(provider.getBalance).not.toHaveBeenCalled();
  });

  it('is not ready when the signer cannot pay for gas', async () => {
    const { service, provider } = build({ config: { READINESS_MIN_SIGNER_BALANCE: '0.5' } });
    provider.getBalance.mockResolvedValueOnce(ethers.parseEther('0.1'));

    const result = await service.check();

    expect(result.ready).toBe(false);
    expect(result.checks.signer).toMatchObject({ status: 'fail', detail: 'signer balance 0.1 is below 0.5' });
  });

  it('is not ready when the wallet signs with another key than the keyring', async () => {
    const { service, keyring } = build();
    keyring.currentAddress = ethers.getAddress('0x' + '77'.repeat(20));

    const result = await service.check();

    expect(result.checks.signer).toMatchObject({ status: 'fail', detail: 'wallet does not use the current signer key' });
  });

  it('caches the on-chain checks between probes', async () => {
    const { service, provider, advance } = build({ config: { READINESS_CHAIN_CACHE_MS: 5_000 } });

    await service.check();
    advance(4_999);
    await service.check();
    expect(provider.getBlockNumber).toHaveBeenCalledTimes(1);

    advance(1);
    await service.check();
    expect(provider.getBlockNumber).toHaveBeenCalledTimes(2);
  });

  it('reports not ready from the moment shutdown begins', async () => {
    const { service } = build();
    expect((await service.check()).ready).toBe(true);

    service.markShuttingDown();
    const result = await service.check();

    expect(service.isShuttingDown).toBe(true);
    expect(result).toMatchObject({ ready: false, shuttingDown: true });
    expect(result.checks.database.status).toBe('ok');
  });

  it('follows the worker drain: not ready as soon as shutdown draining starts', async () => {
    const drain = new DrainService(configStub());
    const { service } = build({ drain });
    expect((await service.check()).ready).toBe(true);

    await drain.drain('SIGTERM');

    expect(await service.check()).toMatchObject({ ready: false, shuttingDown: true });
  });

  it('exports the outcome of the last check as a gauge', async () => {
    const { service, metrics, query } = build();
    await service.check();
    expect(await metrics.registry.metrics()).toContain('payment_rail_ready 1');

    query.mockRejectedValueOnce(new Error('down'));
    await service.check();
    expect(await metrics.registry.metrics()).toContain('payment_rail_ready 0');
  });

  it('refuses a minimum balance that is not an amount', () => {
    expect(() => build({ config: { READINESS_MIN_SIGNER_BALANCE: 'lots' } })).toThrow(/READINESS_MIN_SIGNER_BALANCE/);
  });
});

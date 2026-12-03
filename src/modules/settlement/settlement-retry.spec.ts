import { ConflictException } from '@nestjs/common';
import { Repository } from 'typeorm';
import { BlockchainService } from '../../common/blockchain/blockchain.service';
import { Settlement, SettlementStatus } from './entities/settlement.entity';
import { FeeLedgerService } from '../fees/fee-ledger.service';
import { FeePolicyService } from '../fees/fee-policy.service';
import { WebhooksService } from '../webhooks/webhooks.service';
import { PauseService } from '../ops/pause.service';
import { MetricsService } from '../metrics/metrics.service';
import { DrainService } from '../ops/drain.service';
import { configStub, pauseStub } from '../../testing/stubs';
import { SettlementRetryService } from './settlement-retry.service';
import { SettlementService, isHubPausedRevert } from './settlement.service';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const ESCROW = '11111111-1111-4111-8111-111111111111';
const HASH = '0x' + 'ab'.repeat(32);

function chainError(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

function build(config: Record<string, unknown> = {}, drain?: DrainService) {
  const metrics = new MetricsService();
  const rows = new Map<string, Settlement>();
  let seq = 0;
  const repo = {
    create: jest.fn((data) => ({ attempts: 0, txHash: null, ...data })),
    save: jest.fn(async (row: Settlement) => {
      if (!row.id) row.id = `settlement-${(seq += 1)}`;
      rows.set(row.id, row);
      return row;
    }),
    findOne: jest.fn(async ({ where }) => rows.get(where.id) ?? null),
    find: jest.fn(async () => [...rows.values()]),
  };
  const settleBatch = jest.fn();
  const provider = { getTransactionReceipt: jest.fn(), getTransaction: jest.fn() };
  const blockchain = {
    getContract: jest.fn().mockReturnValue({ settleBatch }),
    getProvider: jest.fn().mockReturnValue(provider),
    waitFor: jest.fn((tx: { wait: () => Promise<unknown> }) => tx.wait()),
    assertGasWithinCap: jest.fn().mockResolvedValue(undefined),
    confirmations: 3,
  };
  const pause = pauseStub();
  const webhooks = { emit: jest.fn().mockResolvedValue(undefined) };
  const feeLedger = { accrue: jest.fn().mockResolvedValue(null) };
  const config$ = configStub({
    ESCROW_HUB_ADDRESS: '0x' + '1'.repeat(40),
    'settlement.retry.maxAttempts': 3,
    'settlement.retry.baseDelayMs': 1_000,
    'settlement.retry.maxDelayMs': 3_000,
    ...config,
  });
  const service = new SettlementService(
    repo as unknown as Repository<Settlement>,
    blockchain as unknown as BlockchainService,
    config$,
    new FeePolicyService(config$),
    feeLedger as unknown as FeeLedgerService,
    webhooks as unknown as WebhooksService,
    pause as unknown as PauseService,
    metrics,
  );
  const mined = (hash = '0xtx') => ({ hash, wait: jest.fn().mockResolvedValue({ hash }) });
  return { metrics, service, repo, settleBatch, provider, mined, feeLedger, webhooks, blockchain, pause, retry: new SettlementRetryService(service, pause as unknown as PauseService, config$, drain) };
}

const input = { escrowId: ESCROW, receiptsHash: HASH, totalAmount: '1.5' };

describe('settlement retry queue', () => {
  it('feeds the settlement SLOs with final outcomes only', async () => {
    const { service, settleBatch, mined, metrics, repo } = build();
    repo.create.mockImplementation((data) => ({ attempts: 0, txHash: null, createdAt: new Date(NOW.getTime() - 90_000), ...data }));

    settleBatch.mockRejectedValueOnce(chainError('TIMEOUT'));
    const retried = await service.settleBatch(input);
    settleBatch.mockResolvedValueOnce(mined('0xok'));
    await service.attempt(retried, NOW);
    settleBatch.mockRejectedValueOnce(chainError('CALL_EXCEPTION', 'EscrowHub: not active'));
    await service.settleBatch(input);

    const text = await metrics.registry.metrics();
    expect(text).toContain('payment_rail_slo_settlements_total{outcome="settled"} 1');
    expect(text).toContain('payment_rail_slo_settlements_total{outcome="rejected"} 1');
    expect(text).toContain('payment_rail_slo_settlements_total{outcome="dead_letter"} 0');
    // created 90 s before NOW, settled at NOW: inside the 120 s bucket, not the 60 s one
    expect(text).toMatch(/payment_rail_settlement_latency_seconds_bucket\{(le="60",outcome="settled"|outcome="settled",le="60")\} 0/);
    expect(text).toMatch(/payment_rail_settlement_latency_seconds_bucket\{(le="120",outcome="settled"|outcome="settled",le="120")\} 1/);
  });

  it('completes the attempt in flight on shutdown and leaves the rest queued', async () => {
    const drain = new DrainService(configStub({ SHUTDOWN_DRAIN_TIMEOUT_MS: 5_000 }));
    const { service, settleBatch, retry, mined } = build({}, drain);
    settleBatch.mockRejectedValue(chainError('TIMEOUT'));
    const first = await service.settleBatch(input);
    const second = await service.settleBatch(input);
    expect([first.status, second.status]).toEqual([SettlementStatus.RETRYING, SettlementStatus.RETRYING]);

    settleBatch.mockReset();
    let confirm!: () => void;
    settleBatch.mockImplementationOnce(
      () => new Promise((resolve) => (confirm = () => resolve(mined('0xin-flight')))),
    );
    const later = new Date(Date.now() + 3_600_000);
    const run = retry.processDue(later);
    await new Promise((resolve) => setImmediate(resolve));
    expect(drain.running()).toEqual(['settlement-retry']);

    const shutdown = drain.drain('SIGTERM');
    confirm();
    const [result] = await Promise.all([run, shutdown]);

    expect(result).toMatchObject({ attempted: 1, settled: 1, interrupted: true });
    expect(first).toMatchObject({ status: SettlementStatus.SETTLED, txHash: '0xin-flight' });
    expect(second.status).toBe(SettlementStatus.RETRYING);
    expect(await retry.processDue(later)).toMatchObject({ ran: false, attempted: 0 });
  });

  it('keeps a batch queued while the hub is paused on-chain, without using up attempts', async () => {
    const { service, settleBatch, mined, webhooks } = build();
    const paused = Object.assign(chainError('CALL_EXCEPTION', 'execution reverted: "EscrowHub: paused"'), {
      reason: 'EscrowHub: paused',
    });
    settleBatch.mockRejectedValue(paused);

    const first = await service.settleBatch(input);
    expect(first).toMatchObject({ status: SettlementStatus.RETRYING, attempts: 0 });
    // the longest backoff: a pause is lifted by a person, not by time
    expect(first.nextRetryAt!.getTime()).toBeGreaterThanOrEqual(Date.now() + 3_000 - 1_000);

    // more failed rounds than maxAttempts (3) and still not dead-lettered
    for (let round = 0; round < 5; round += 1) await service.attempt(first, NOW);
    expect(first).toMatchObject({ status: SettlementStatus.RETRYING, attempts: 0 });
    expect(first.nextRetryAt).toEqual(new Date(NOW.getTime() + 3_000));
    expect(webhooks.emit).not.toHaveBeenCalled();

    settleBatch.mockReset();
    settleBatch.mockResolvedValue(mined('0xafter-unpause'));
    await service.attempt(first, NOW);
    expect(first).toMatchObject({ status: SettlementStatus.SETTLED, attempts: 1, txHash: '0xafter-unpause' });
  });

  it('recognises the paused revert however ethers reports it', () => {
    expect(isHubPausedRevert({ reason: 'EscrowHub: paused' })).toBe(true);
    expect(isHubPausedRevert({ shortMessage: 'execution reverted: "EscrowHub: paused"' })).toBe(true);
    expect(isHubPausedRevert(new Error('execution reverted: "EscrowHub: paused"'))).toBe(true);
    expect(isHubPausedRevert({ reason: 'EscrowHub: not active' })).toBe(false);
    expect(isHubPausedRevert(null)).toBe(false);
    expect(isHubPausedRevert('EscrowHub: paused')).toBe(false);
  });

  it('settles on the first attempt and records the transaction hash', async () => {
    const { service, settleBatch, mined } = build();
    settleBatch.mockResolvedValue(mined('0xfirst'));

    const settlement = await service.settleBatch(input);

    expect(settlement).toMatchObject({
      feeAmount: '0.0075',
      status: SettlementStatus.SETTLED,
      attempts: 1,
      txHash: '0xfirst',
      nextRetryAt: null,
    });
  });

  it('accrues the fee once the settlement is settled and survives a ledger failure', async () => {
    const { service, settleBatch, mined, feeLedger } = build();
    settleBatch.mockResolvedValue(mined());
    feeLedger.accrue.mockRejectedValueOnce(new Error('ledger down'));

    const first = await service.settleBatch(input);
    const second = await service.settleBatch(input);

    expect(first.status).toBe(SettlementStatus.SETTLED);
    expect(feeLedger.accrue).toHaveBeenLastCalledWith(expect.objectContaining({ id: second.id, feeAmount: '0.0075' }));
  });

  it('does not accrue a fee for a settlement that failed', async () => {
    const { service, settleBatch, feeLedger } = build();
    settleBatch.mockRejectedValue(chainError('CALL_EXCEPTION'));

    await service.settleBatch(input);

    expect(feeLedger.accrue).not.toHaveBeenCalled();
  });

  it('announces final outcomes to webhooks and stays quiet while retrying', async () => {
    const { service, settleBatch, mined, webhooks } = build();
    settleBatch.mockRejectedValueOnce(chainError('TIMEOUT'));
    const settlement = await service.settleBatch(input);
    expect(webhooks.emit).not.toHaveBeenCalled();

    settleBatch.mockResolvedValueOnce(mined('0xok'));
    await service.attempt(settlement, NOW);
    expect(webhooks.emit).toHaveBeenLastCalledWith(
      'settlement.settled',
      expect.objectContaining({ settlementId: settlement.id, txHash: '0xok', feeAmount: '0.0075' }),
    );

    settleBatch.mockRejectedValueOnce(chainError('CALL_EXCEPTION', 'EscrowHub: not active'));
    const rejected = await service.settleBatch(input);
    expect(webhooks.emit).toHaveBeenLastCalledWith(
      'settlement.failed',
      expect.objectContaining({ settlementId: rejected.id, status: 'rejected', lastError: 'EscrowHub: not active' }),
    );
  });

  it('takes no settlement, retries nothing and replays nothing while paused', async () => {
    const { service, settleBatch, retry, repo, pause } = build();
    settleBatch.mockRejectedValueOnce(chainError('TIMEOUT'));
    const queued = await service.settleBatch(input);
    repo.find.mockResolvedValue([queued]);

    pause.paused = true;

    await expect(service.settleBatch(input)).rejects.toMatchObject({ status: 503 });
    expect(await retry.processDue(new Date(NOW.getTime() + 3_600_000))).toMatchObject({ ran: false, attempted: 0 });
    expect(queued).toMatchObject({ status: SettlementStatus.RETRYING, attempts: 1 });
    expect(settleBatch).toHaveBeenCalledTimes(1);

    pause.paused = false;
    expect((await retry.processDue(new Date(NOW.getTime() + 3_600_000))).attempted).toBe(1);
  });

  it('queues a transient failure with exponential backoff capped at the maximum', async () => {
    const { service, settleBatch } = build({ 'settlement.retry.maxAttempts': 10 });
    settleBatch.mockRejectedValue(chainError('NETWORK_ERROR', 'rpc unreachable'));

    const settlement = await service.settleBatch(input);
    expect(settlement.status).toBe(SettlementStatus.RETRYING);
    expect(settlement.lastError).toBe('rpc unreachable');

    const delays: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      await service.attempt(settlement, NOW);
      delays.push(settlement.nextRetryAt!.getTime() - NOW.getTime());
    }
    expect(delays).toEqual([2_000, 3_000, 3_000]);
  });

  it('moves to dead letter once the attempts are used up', async () => {
    const { service, settleBatch, retry, repo } = build();
    settleBatch.mockRejectedValue(chainError('TIMEOUT'));
    const settlement = await service.settleBatch(input);
    repo.find.mockResolvedValue([settlement]);

    await retry.processDue(NOW);
    const last = await retry.processDue(NOW);

    expect(settlement).toMatchObject({ status: SettlementStatus.DEAD_LETTER, attempts: 3, nextRetryAt: null });
    expect(last).toMatchObject({ attempted: 1, deadLettered: 1, settled: 0 });
  });

  it('rejects a revert at once instead of retrying it', async () => {
    const { service, settleBatch } = build();
    settleBatch.mockRejectedValue(chainError('CALL_EXCEPTION', 'EscrowHub: exceeds budget'));

    const settlement = await service.settleBatch(input);

    expect(settlement).toMatchObject({ status: SettlementStatus.REJECTED, attempts: 1, nextRetryAt: null });
  });

  it('does not send a second transaction while the first one is still pending', async () => {
    const { service, settleBatch, provider } = build();
    const lost = { hash: '0xlost', wait: jest.fn().mockRejectedValue(chainError('TIMEOUT')) };
    settleBatch.mockResolvedValue(lost);
    const settlement = await service.settleBatch(input);
    provider.getTransactionReceipt.mockResolvedValue(null);
    provider.getTransaction.mockResolvedValue({ hash: '0xlost' });

    await service.attempt(settlement, NOW);

    expect(settleBatch).toHaveBeenCalledTimes(1);
    expect(settlement).toMatchObject({ status: SettlementStatus.RETRYING, attempts: 1 });
  });

  it('adopts an earlier transaction that was mined after the wait failed', async () => {
    const { service, settleBatch, provider } = build();
    settleBatch.mockResolvedValue({ hash: '0xlost', wait: jest.fn().mockRejectedValue(chainError('TIMEOUT')) });
    const settlement = await service.settleBatch(input);
    provider.getTransactionReceipt.mockResolvedValue({ status: 1, confirmations: async () => 3 });

    await service.attempt(settlement, NOW);

    expect(settleBatch).toHaveBeenCalledTimes(1);
    expect(settlement).toMatchObject({ status: SettlementStatus.SETTLED, txHash: '0xlost' });
  });

  it('keeps waiting for a mined transaction that is not buried deep enough yet', async () => {
    const { service, settleBatch, provider } = build();
    settleBatch.mockResolvedValue({ hash: '0xlost', wait: jest.fn().mockRejectedValue(chainError('TIMEOUT')) });
    const settlement = await service.settleBatch(input);
    provider.getTransactionReceipt.mockResolvedValue({ status: 1, confirmations: async () => 2 });

    await service.attempt(settlement, NOW);

    expect(settleBatch).toHaveBeenCalledTimes(1);
    expect(settlement).toMatchObject({ status: SettlementStatus.RETRYING, attempts: 1 });
  });

  it('does not send while the network fee is above the cap, and retries later', async () => {
    const { service, settleBatch, blockchain, mined } = build();
    blockchain.assertGasWithinCap.mockRejectedValueOnce(chainError('GAS_PRICE_ABOVE_CAP', 'fee above cap'));

    const settlement = await service.settleBatch(input);
    expect(settleBatch).not.toHaveBeenCalled();
    expect(settlement).toMatchObject({ status: SettlementStatus.RETRYING, lastError: 'fee above cap' });

    settleBatch.mockResolvedValue(mined());
    await service.attempt(settlement, NOW);
    expect(settlement.status).toBe(SettlementStatus.SETTLED);
  });

  it('replays a dead-lettered settlement with a fresh set of attempts', async () => {
    const { service, settleBatch, mined } = build({ 'settlement.retry.maxAttempts': 1 });
    settleBatch.mockRejectedValueOnce(chainError('SERVER_ERROR'));
    const settlement = await service.settleBatch(input);
    expect(settlement.status).toBe(SettlementStatus.DEAD_LETTER);

    settleBatch.mockResolvedValue(mined('0xreplayed'));
    const replayed = await service.replay(settlement.id);

    expect(replayed).toMatchObject({ status: SettlementStatus.SETTLED, attempts: 1, lastError: null });
  });

  it('refuses to replay a settlement that is not dead-lettered or rejected', async () => {
    const { service, settleBatch, mined } = build();
    settleBatch.mockResolvedValue(mined());
    const settlement = await service.settleBatch(input);

    await expect(service.replay(settlement.id)).rejects.toBeInstanceOf(ConflictException);
  });
});

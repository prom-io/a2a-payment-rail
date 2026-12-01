import { configStub } from '../../testing/stubs';
import { MetricsService } from '../metrics/metrics.service';
import { DrainService } from './drain.service';

describe('DrainService', () => {
  it('hands out work handles until shutdown, then none', async () => {
    const drain = new DrainService(configStub());

    const work = drain.begin('settlement-retry');
    expect(work).not.toBeNull();
    expect(drain.running()).toEqual(['settlement-retry']);
    work!.done();
    expect(drain.running()).toEqual([]);

    await drain.beforeApplicationShutdown('SIGTERM');

    expect(drain.isDraining).toBe(true);
    expect(drain.begin('settlement-retry')).toBeNull();
  });

  it('returns at once when nothing is in flight', async () => {
    const drain = new DrainService(configStub({ SHUTDOWN_DRAIN_TIMEOUT_MS: 60_000 }));
    const sleeps: number[] = [];
    drain.sleep = async (ms) => {
      sleeps.push(ms);
    };

    expect(await drain.drain()).toMatchObject({ drained: 0, abandoned: [] });
    expect(sleeps).toEqual([]);
  });

  it('waits for the runs in flight to finish', async () => {
    const drain = new DrainService(configStub({ SHUTDOWN_DRAIN_TIMEOUT_MS: 60_000 }));
    const batch = drain.begin('settlement-batch')!;
    const retry = drain.begin('settlement-retry')!;

    let settled = false;
    const shutdown = drain.drain('SIGTERM').then((result) => {
      settled = true;
      return result;
    });
    await new Promise((resolve) => setImmediate(resolve));
    batch.done();
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);

    retry.done();
    retry.done(); // a second call changes nothing
    expect(await shutdown).toMatchObject({ drained: 2, abandoned: [] });
  });

  it('gives up after the drain timeout and names what was left running', async () => {
    const drain = new DrainService(configStub({ SHUTDOWN_DRAIN_TIMEOUT_MS: 25_000 }));
    let clock = 0;
    drain.now = () => clock;
    drain.sleep = async (ms) => {
      clock += ms;
    };
    drain.begin('settlement-retry');

    const result = await drain.drain('SIGTERM');

    expect(result).toEqual({ drained: 0, abandoned: ['settlement-retry'], waitedMs: 25_000 });
  });

  it('stays not ready for the readiness delay before it starts waiting', async () => {
    const drain = new DrainService(configStub({ SHUTDOWN_READINESS_DELAY_MS: 5_000, SHUTDOWN_DRAIN_TIMEOUT_MS: 1_000 }));
    const sleeps: number[] = [];
    drain.sleep = async (ms) => {
      sleeps.push(ms);
      expect(drain.isDraining).toBe(true);
    };

    await drain.drain();

    expect(sleeps).toEqual([5_000]);
  });

  it('falls back to defaults on nonsense settings', async () => {
    const drain = new DrainService(configStub({ SHUTDOWN_DRAIN_TIMEOUT_MS: 'soon', SHUTDOWN_READINESS_DELAY_MS: -1 }));
    const sleeps: number[] = [];
    drain.sleep = async (ms) => {
      sleeps.push(ms);
    };
    drain.begin('settlement-batch');

    await drain.drain();

    expect(sleeps).toEqual([25_000]);
  });

  it('counts runs in flight per worker in a gauge', async () => {
    const metrics = new MetricsService();
    const drain = new DrainService(configStub(), metrics);
    const one = drain.begin('settlement-batch')!;
    drain.begin('settlement-retry');

    let scrape = await metrics.registry.metrics();
    expect(scrape).toContain('payment_rail_worker_runs_in_flight{worker="settlement-batch"} 1');
    expect(scrape).toContain('payment_rail_worker_runs_in_flight{worker="settlement-retry"} 1');

    one.done();
    scrape = await metrics.registry.metrics();
    expect(scrape).not.toContain('worker="settlement-batch"');
  });
});

import { BeforeApplicationShutdown, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Gauge } from 'prom-client';
import { MetricsService } from '../metrics/metrics.service';

/** Handle of one unit of work in flight; call done() exactly once, also on failure. */
export interface WorkHandle {
  done(): void;
}

export interface DrainResult {
  /** Units of work that finished during the drain. */
  drained: number;
  /** Units of work still running when the timeout hit, by worker. */
  abandoned: string[];
  waitedMs: number;
}

interface InFlight {
  worker: string;
  startedAt: number;
}

/**
 * Graceful drain of the background workers on shutdown.
 *
 * Settlement workers send transactions. Killing one between "sent" and
 * "recorded" is survivable (the row keeps the tx hash and the next attempt
 * looks it up first), but it costs a retry cycle and an alert. On SIGTERM the
 * rail therefore:
 *
 *   1. reports not ready at once (GET /health/ready answers 503), and waits
 *      SHUTDOWN_READINESS_DELAY_MS so the load balancer stops sending traffic;
 *   2. lets no worker start a new run or a new item of its current run;
 *   3. waits up to SHUTDOWN_DRAIN_TIMEOUT_MS for the runs in flight, the
 *      transaction being sent included, to finish and record their outcome;
 *   4. lets Nest close the HTTP server and the database pool.
 *
 * Runs before onApplicationShutdown, i.e. while the database is still open.
 * Timers are already cleared by then (onModuleDestroy of each worker).
 */
@Injectable()
export class DrainService implements BeforeApplicationShutdown {
  private readonly logger = new Logger(DrainService.name);
  private readonly drainTimeoutMs: number;
  private readonly readinessDelayMs: number;
  private readonly inFlight = new Map<number, InFlight>();
  private readonly idleWaiters: Array<() => void> = [];
  private draining = false;
  private sequence = 0;
  private drainedCount = 0;
  /** Clock and sleep; replaced in tests. */
  now: () => number = Date.now;
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref());

  constructor(config: ConfigService, @Optional() metrics?: MetricsService) {
    this.drainTimeoutMs = nonNegative(config.get('SHUTDOWN_DRAIN_TIMEOUT_MS', 25_000), 25_000);
    this.readinessDelayMs = nonNegative(config.get('SHUTDOWN_READINESS_DELAY_MS', 0), 0);
    if (metrics) {
      const gauge: Gauge<'worker'> = new Gauge({
        name: 'payment_rail_worker_runs_in_flight',
        help: 'Background worker runs currently in flight',
        labelNames: ['worker'] as const,
        registers: [metrics.registry],
        collect: () => {
          gauge.reset();
          for (const { worker } of this.inFlight.values()) gauge.inc({ worker });
        },
      });
    }
  }

  get isDraining(): boolean {
    return this.draining;
  }

  /** Workers currently running, for logs and the readiness answer. */
  running(): string[] {
    return [...this.inFlight.values()].map((item) => item.worker);
  }

  /**
   * Registers a run. Returns null when the rail is draining: the caller must
   * not start. Otherwise the caller calls done() when the run is over.
   */
  begin(worker: string): WorkHandle | null {
    if (this.draining) return null;
    const id = (this.sequence += 1);
    this.inFlight.set(id, { worker, startedAt: this.now() });
    let finished = false;
    return {
      done: () => {
        if (finished) return;
        finished = true;
        this.inFlight.delete(id);
        if (this.draining) this.drainedCount += 1;
        if (this.inFlight.size === 0) this.idleWaiters.splice(0).forEach((resolve) => resolve());
      },
    };
  }

  async beforeApplicationShutdown(signal?: string): Promise<void> {
    await this.drain(signal);
  }

  async drain(signal?: string): Promise<DrainResult> {
    const started = this.now();
    if (!this.draining) {
      this.draining = true;
      this.logger.warn(
        `Shutdown${signal ? ` on ${signal}` : ''}: not ready from now on, ` +
          `${this.inFlight.size} worker run(s) in flight`,
      );
    }
    if (this.readinessDelayMs > 0) await this.sleep(this.readinessDelayMs);

    if (this.inFlight.size > 0) {
      const idle = new Promise<boolean>((resolve) => this.idleWaiters.push(() => resolve(true)));
      const timeout = this.sleep(this.drainTimeoutMs).then(() => false);
      const finished = await Promise.race([idle, timeout]);
      if (!finished) {
        this.logger.error(
          `Drain timeout after ${this.drainTimeoutMs}ms; still running: ${this.running().join(', ')}. ` +
            'Their rows keep the last recorded state and are picked up after the restart.',
        );
      }
    }
    const result: DrainResult = {
      drained: this.drainedCount,
      abandoned: this.running(),
      waitedMs: this.now() - started,
    };
    if (result.abandoned.length === 0) {
      this.logger.log(`Workers drained (${result.drained} run(s) finished during shutdown)`);
    }
    return result;
  }
}

function nonNegative(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

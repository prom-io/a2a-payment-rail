import { Counter, Gauge, Histogram, Registry } from 'prom-client';

/**
 * Service level indicators of the rail, as Prometheus series.
 *
 *   api_availability     share of API requests answered without a 5xx
 *   settlement_latency   share of settlements confirmed on-chain within
 *                        SLO_SETTLEMENT_LATENCY_SECONDS of being created
 *   settlement_success   share of settlements that end settled rather than
 *                        rejected or dead-lettered
 *
 * The objectives themselves are exported too (`payment_rail_slo_objective`),
 * so recording and burn-rate rules read the target from the service instead of
 * repeating it, and a change of target is a config change, not a rules change.
 */

export type SloName = 'api_availability' | 'settlement_latency' | 'settlement_success';
export type SettlementOutcome = 'settled' | 'rejected' | 'dead_letter';

export interface SloObjectives {
  apiAvailability: number;
  settlementLatency: number;
  settlementLatencySeconds: number;
  settlementSuccess: number;
}

export const DEFAULT_OBJECTIVES: SloObjectives = {
  apiAvailability: 0.999,
  settlementLatency: 0.99,
  settlementLatencySeconds: 300,
  settlementSuccess: 0.995,
};

const BASE_LATENCY_BUCKETS = [5, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];

/** Probes and scrapes say nothing about what integrators experience. */
const EXCLUDED_ROUTE = /^\/?(v\d+\/)?(health(\/.*)?|metrics|api\/docs.*)$/;

type Env = Record<string, string | undefined>;

function ratio(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!(value > 0 && value < 1)) {
    throw new Error(`${name} must be a ratio between 0 and 1 (exclusive), e.g. 0.999; got "${raw}"`);
  }
  return value;
}

export function objectivesFrom(env: Env = process.env): SloObjectives {
  const latencyRaw = env.SLO_SETTLEMENT_LATENCY_SECONDS;
  const latencySeconds =
    latencyRaw === undefined || latencyRaw.trim() === '' ? DEFAULT_OBJECTIVES.settlementLatencySeconds : Number(latencyRaw);
  if (!(Number.isFinite(latencySeconds) && latencySeconds > 0)) {
    throw new Error(`SLO_SETTLEMENT_LATENCY_SECONDS must be a positive number of seconds; got "${latencyRaw}"`);
  }
  return {
    apiAvailability: ratio(env, 'SLO_API_AVAILABILITY_TARGET', DEFAULT_OBJECTIVES.apiAvailability),
    settlementLatency: ratio(env, 'SLO_SETTLEMENT_LATENCY_TARGET', DEFAULT_OBJECTIVES.settlementLatency),
    settlementLatencySeconds: latencySeconds,
    settlementSuccess: ratio(env, 'SLO_SETTLEMENT_SUCCESS_TARGET', DEFAULT_OBJECTIVES.settlementSuccess),
  };
}

/** Latency buckets with the SLO threshold always among them, so `le="<threshold>"` exists exactly. */
export function latencyBuckets(thresholdSeconds: number): number[] {
  return [...new Set([...BASE_LATENCY_BUCKETS, thresholdSeconds])].sort((a, b) => a - b);
}

export class SloMetrics {
  readonly objectives: SloObjectives;
  private readonly requests: Counter<'outcome'>;
  private readonly settlements: Counter<'outcome'>;
  private readonly latency: Histogram<'outcome'>;

  constructor(registry: Registry, env: Env = process.env) {
    this.objectives = objectivesFrom(env);
    const objectives = this.objectives;

    this.requests = new Counter({
      name: 'payment_rail_slo_api_requests_total',
      help: 'API requests counted for the availability SLO, by outcome (bad = 5xx); probes and scrapes excluded',
      labelNames: ['outcome'] as const,
      registers: [registry],
    });
    this.settlements = new Counter({
      name: 'payment_rail_slo_settlements_total',
      help: 'Settlements that reached a final state, by outcome',
      labelNames: ['outcome'] as const,
      registers: [registry],
    });
    this.latency = new Histogram({
      name: 'payment_rail_settlement_latency_seconds',
      help: 'Time from a settlement being created to its final state',
      labelNames: ['outcome'] as const,
      buckets: latencyBuckets(objectives.settlementLatencySeconds),
      registers: [registry],
    });
    const objective: Gauge<'slo'> = new Gauge({
      name: 'payment_rail_slo_objective',
      help: 'Target of each SLO as a ratio of good events',
      labelNames: ['slo'] as const,
      registers: [registry],
      collect: () => {
        objective.set({ slo: 'api_availability' }, objectives.apiAvailability);
        objective.set({ slo: 'settlement_latency' }, objectives.settlementLatency);
        objective.set({ slo: 'settlement_success' }, objectives.settlementSuccess);
      },
    });
    const threshold: Gauge = new Gauge({
      name: 'payment_rail_slo_settlement_latency_threshold_seconds',
      help: 'A settlement confirmed within this many seconds counts as good for the latency SLO',
      registers: [registry],
      collect: () => {
        threshold.set(objectives.settlementLatencySeconds);
      },
    });
    // Zero series exist from the start, so ratios are defined before the first event.
    for (const outcome of ['good', 'bad']) this.requests.inc({ outcome }, 0);
    for (const outcome of ['settled', 'rejected', 'dead_letter']) this.settlements.inc({ outcome }, 0);
  }

  isCounted(route: string): boolean {
    return !EXCLUDED_ROUTE.test(route);
  }

  recordRequest(route: string, status: number): void {
    if (!this.isCounted(route)) return;
    // 503 from the emergency pause counts as bad on purpose: for an integrator
    // a paused rail is an unavailable rail, and the budget should show it.
    this.requests.inc({ outcome: status >= 500 ? 'bad' : 'good' });
  }

  /** Called once per settlement, when it reaches a final state. */
  recordSettlement(outcome: SettlementOutcome, createdAt: Date | string | null | undefined, finishedAt: Date): void {
    this.settlements.inc({ outcome });
    if (!createdAt) return;
    const seconds = (finishedAt.getTime() - new Date(createdAt).getTime()) / 1000;
    if (Number.isFinite(seconds) && seconds >= 0) this.latency.observe({ outcome }, seconds);
  }
}

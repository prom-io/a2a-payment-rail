import { Registry } from 'prom-client';
import { MetricsService } from './metrics.service';
import { DEFAULT_OBJECTIVES, latencyBuckets, objectivesFrom, SloMetrics } from './slo-metrics';

async function scrape(registry: Registry): Promise<string> {
  return registry.metrics();
}

describe('SLO metrics', () => {
  it('uses the default objectives without configuration', () => {
    expect(objectivesFrom({})).toEqual(DEFAULT_OBJECTIVES);
  });

  it('reads the objectives from the environment', () => {
    expect(
      objectivesFrom({
        SLO_API_AVAILABILITY_TARGET: '0.995',
        SLO_SETTLEMENT_LATENCY_TARGET: '0.95',
        SLO_SETTLEMENT_LATENCY_SECONDS: '120',
        SLO_SETTLEMENT_SUCCESS_TARGET: '0.99',
      }),
    ).toEqual({ apiAvailability: 0.995, settlementLatency: 0.95, settlementLatencySeconds: 120, settlementSuccess: 0.99 });
  });

  it.each([
    ['SLO_API_AVAILABILITY_TARGET', '99.9'],
    ['SLO_API_AVAILABILITY_TARGET', '1'],
    ['SLO_SETTLEMENT_SUCCESS_TARGET', 'high'],
    ['SLO_SETTLEMENT_LATENCY_SECONDS', '0'],
    ['SLO_SETTLEMENT_LATENCY_SECONDS', 'five minutes'],
  ])('refuses %s=%p instead of guessing', (name, value) => {
    expect(() => objectivesFrom({ [name]: value })).toThrow(name);
  });

  it('always has a bucket exactly at the latency threshold', () => {
    expect(latencyBuckets(300)).toContain(300);
    expect(latencyBuckets(240)).toContain(240);
    const buckets = latencyBuckets(240);
    expect(buckets).toEqual([...buckets].sort((a, b) => a - b));
  });

  it('counts API requests as good or bad and ignores probes and scrapes', async () => {
    const registry = new Registry();
    const slo = new SloMetrics(registry, {});

    slo.recordRequest('/escrow', 201);
    slo.recordRequest('/settlements/batch', 409);
    slo.recordRequest('/settlements/batch', 503);
    slo.recordRequest('/receipts/:escrowId', 500);
    for (const route of ['/health', '/health/ready', '/v1/health/ready', '/metrics', '/api/docs', 'health/live']) {
      slo.recordRequest(route, 503);
    }

    const text = await scrape(registry);
    expect(text).toContain('payment_rail_slo_api_requests_total{outcome="good"} 2');
    expect(text).toContain('payment_rail_slo_api_requests_total{outcome="bad"} 2');
  });

  it('records settlement outcomes and their latency', async () => {
    const registry = new Registry();
    const slo = new SloMetrics(registry, { SLO_SETTLEMENT_LATENCY_SECONDS: '240' });
    const created = new Date('2026-06-01T12:00:00Z');

    slo.recordSettlement('settled', created, new Date('2026-06-01T12:01:00Z'));
    slo.recordSettlement('settled', created.toISOString(), new Date('2026-06-01T12:10:00Z'));
    slo.recordSettlement('dead_letter', created, new Date('2026-06-01T13:00:00Z'));
    slo.recordSettlement('rejected', undefined, new Date());

    const text = await scrape(registry);
    expect(text).toContain('payment_rail_slo_settlements_total{outcome="settled"} 2');
    expect(text).toContain('payment_rail_slo_settlements_total{outcome="rejected"} 1');
    expect(text).toContain('payment_rail_slo_settlements_total{outcome="dead_letter"} 1');
    expect(text).toContain('payment_rail_settlement_latency_seconds_bucket{le="240",outcome="settled"} 1');
    expect(text).toContain('payment_rail_settlement_latency_seconds_count{outcome="settled"} 2');
    expect(text).toContain('payment_rail_settlement_latency_seconds_count{outcome="dead_letter"} 1');
  });

  it('ignores a settlement that finished before it was created (clock skew)', async () => {
    const registry = new Registry();
    const slo = new SloMetrics(registry, {});

    slo.recordSettlement('settled', new Date('2026-06-01T12:00:10Z'), new Date('2026-06-01T12:00:00Z'));

    const text = await scrape(registry);
    expect(text).toContain('payment_rail_slo_settlements_total{outcome="settled"} 1');
    expect(text).not.toContain('payment_rail_settlement_latency_seconds_count{outcome="settled"}');
  });

  it('exports the objectives and the threshold for the rules to read', async () => {
    const registry = new Registry();
    new SloMetrics(registry, { SLO_API_AVAILABILITY_TARGET: '0.9995' });

    const text = await scrape(registry);
    expect(text).toContain('payment_rail_slo_objective{slo="api_availability"} 0.9995');
    expect(text).toContain('payment_rail_slo_objective{slo="settlement_latency"} 0.99');
    expect(text).toContain('payment_rail_slo_objective{slo="settlement_success"} 0.995');
    expect(text).toContain('payment_rail_slo_settlement_latency_threshold_seconds 300');
    // ratios are defined before the first event
    expect(text).toContain('payment_rail_slo_api_requests_total{outcome="bad"} 0');
  });

  it('is fed by every observed HTTP request', async () => {
    const metrics = new MetricsService();

    metrics.observe('POST', '/escrow', 'EscrowController', 'open', 500, 12);
    metrics.observe('GET', '/health/ready', 'HealthController', 'ready', 503, 3);

    const text = await metrics.registry.metrics();
    expect(text).toContain('payment_rail_slo_api_requests_total{outcome="bad"} 1');
    expect(text).toContain('payment_rail_slo_api_requests_total{outcome="good"} 0');
  });
});

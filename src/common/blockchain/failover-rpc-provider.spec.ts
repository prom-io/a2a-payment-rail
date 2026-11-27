import { CircuitBreaker } from './circuit-breaker';
import { endpointLabel, FailoverRpcProvider, RpcTransport } from './failover-rpc-provider';

const PRIMARY = 'https://primary.rpc.example/v2/secret-key';
const SECONDARY = 'https://secondary.rpc.example/';
const TERTIARY = 'https://tertiary.rpc.example/';

describe('CircuitBreaker', () => {
  let clock = 0;
  const now = () => clock;
  beforeEach(() => {
    clock = 1_000;
  });

  it('opens after the threshold of consecutive failures, not before', () => {
    const breaker = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 500 }, now);

    breaker.recordFailure();
    breaker.recordFailure();
    expect(breaker.state).toBe('closed');
    expect(breaker.canRequest()).toBe(true);

    breaker.recordFailure();
    expect(breaker.state).toBe('open');
    expect(breaker.canRequest()).toBe(false);
    expect(breaker.retryAt).toBe(1_500);
  });

  it('forgets earlier failures after a success', () => {
    const breaker = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 500 }, now);

    breaker.recordFailure();
    breaker.recordSuccess();
    breaker.recordFailure();

    expect(breaker.state).toBe('closed');
    expect(breaker.consecutiveFailures).toBe(1);
  });

  it('lets one probe through after the cool-down and closes on success', () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 500 }, now);
    breaker.recordFailure();

    clock += 499;
    expect(breaker.canRequest()).toBe(false);
    clock += 1;
    expect(breaker.state).toBe('half_open');
    expect(breaker.canRequest()).toBe(true);

    breaker.recordSuccess();
    expect(breaker.state).toBe('closed');
    expect(breaker.retryAt).toBe(0);
  });

  it('re-opens for a full cool-down when the probe fails', () => {
    const breaker = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 500 }, now);
    for (let i = 0; i < 3; i += 1) breaker.recordFailure();
    clock += 600;
    expect(breaker.canRequest()).toBe(true);

    breaker.recordFailure();

    expect(breaker.state).toBe('open');
    expect(breaker.retryAt).toBe(clock + 500);
  });

  it.each([
    [{ failureThreshold: 0, cooldownMs: 1 }],
    [{ failureThreshold: 1.5, cooldownMs: 1 }],
    [{ failureThreshold: 1, cooldownMs: -1 }],
  ])('refuses nonsense settings %p', (options) => {
    expect(() => new CircuitBreaker(options)).toThrow();
  });
});

describe('FailoverRpcProvider', () => {
  let clock = 0;
  let down: Set<string>;
  let calls: string[];
  const providers: FailoverRpcProvider[] = [];

  const ok = (body: string) => {
    const request = JSON.parse(body);
    return JSON.stringify({ jsonrpc: '2.0', id: request.id, result: '0x10' });
  };
  const transport: RpcTransport = async (url, body) => {
    calls.push(endpointLabel(url, 0));
    if (down.has(url)) throw new Error(`request to ${url} failed, reason: connect ECONNREFUSED`);
    return { status: 200, body: ok(body) };
  };

  function build(urls = [PRIMARY, SECONDARY], onFailover?: (from: string, to: string) => void) {
    const provider = new FailoverRpcProvider(
      urls,
      { failureThreshold: 2, cooldownMs: 10_000, timeoutMs: 1_000, transport, now: () => clock, onFailover },
      1,
    );
    providers.push(provider);
    return provider;
  }
  const blockNumber = (provider: FailoverRpcProvider) => provider._send({ id: 1, jsonrpc: '2.0', method: 'eth_blockNumber', params: [] });

  beforeEach(() => {
    clock = 1_000_000;
    down = new Set();
    calls = [];
  });

  afterAll(() => providers.forEach((provider) => provider.destroy()));

  it('uses the primary while it answers', async () => {
    const provider = build();

    await expect(blockNumber(provider)).resolves.toEqual([{ jsonrpc: '2.0', id: 1, result: '0x10' }]);

    expect(calls).toEqual(['primary.rpc.example']);
    expect(provider.activeEndpoint).toBe('primary.rpc.example');
  });

  it('moves the same request to the secondary when the primary fails', async () => {
    const onFailover = jest.fn();
    const provider = build([PRIMARY, SECONDARY], onFailover);
    down.add(PRIMARY);

    await expect(blockNumber(provider)).resolves.toHaveLength(1);

    expect(calls).toEqual(['primary.rpc.example', 'secondary.rpc.example']);
    expect(onFailover).toHaveBeenCalledWith('primary.rpc.example', 'secondary.rpc.example');
    expect(provider.activeEndpoint).toBe('secondary.rpc.example');
  });

  it('stops asking a primary whose circuit is open, then probes it after the cool-down', async () => {
    const onFailover = jest.fn();
    const provider = build([PRIMARY, SECONDARY], onFailover);
    down.add(PRIMARY);
    await blockNumber(provider);
    await blockNumber(provider);
    expect(provider.endpointStatus()[0]).toMatchObject({ state: 'open', consecutiveFailures: 2 });

    calls = [];
    await blockNumber(provider);
    expect(calls).toEqual(['secondary.rpc.example']);

    // recovered, but only noticed once the cool-down is over
    down.delete(PRIMARY);
    clock += 10_000;
    calls = [];
    await blockNumber(provider);

    expect(calls).toEqual(['primary.rpc.example']);
    expect(provider.endpointStatus()[0]).toMatchObject({ state: 'closed', active: true, lastError: null });
    expect(onFailover).toHaveBeenLastCalledWith('secondary.rpc.example', 'primary.rpc.example');
  });

  it('counts HTTP errors and garbage as endpoint failures', async () => {
    const answers = [{ status: 503, body: 'upstream down' }, { status: 200, body: '<html>captive portal</html>' }];
    const provider = new FailoverRpcProvider(
      [PRIMARY, SECONDARY, TERTIARY],
      {
        failureThreshold: 5,
        cooldownMs: 1,
        timeoutMs: 1,
        transport: async (url, body) => answers.shift() ?? { status: 200, body: ok(body) },
      },
      1,
    );
    providers.push(provider);

    await expect(blockNumber(provider)).resolves.toHaveLength(1);

    const [primary, secondary, tertiary] = provider.endpointStatus();
    expect(primary.lastError).toBe('HTTP 503');
    expect(secondary.lastError).toMatch(/JSON/);
    expect(tertiary).toMatchObject({ active: true, consecutiveFailures: 0 });
  });

  it('returns a JSON-RPC error as the answer instead of trying elsewhere', async () => {
    const reverted = JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted' } });
    const seen: string[] = [];
    const provider = new FailoverRpcProvider(
      [PRIMARY, SECONDARY],
      {
        failureThreshold: 1,
        cooldownMs: 1,
        timeoutMs: 1,
        transport: async (url) => {
          seen.push(url);
          return { status: 200, body: reverted };
        },
      },
      1,
    );
    providers.push(provider);

    await expect(blockNumber(provider)).resolves.toEqual([JSON.parse(reverted)]);
    expect(seen).toEqual([PRIMARY]);
    expect(provider.endpointStatus()[0].state).toBe('closed');
  });

  it('fails with a transient NETWORK_ERROR when nobody answers, without leaking the key', async () => {
    const provider = build();
    down.add(PRIMARY);
    down.add(SECONDARY);

    const error = await blockNumber(provider).catch((caught: Error & { code?: string }) => caught);

    expect(error).toMatchObject({ code: 'NETWORK_ERROR' });
    expect((error as Error).message).toContain('All RPC endpoints failed');
    expect((error as Error).message).not.toContain('secret-key');
    expect(JSON.stringify(provider.endpointStatus())).not.toContain('secret-key');
  });

  it('still tries the endpoint due soonest when every circuit is open', async () => {
    const provider = build();
    down.add(PRIMARY);
    down.add(SECONDARY);
    await blockNumber(provider).catch(() => undefined);
    clock += 1;
    await blockNumber(provider).catch(() => undefined);
    expect(provider.isAvailable()).toBe(false);

    down.delete(PRIMARY);
    calls = [];
    await expect(blockNumber(provider)).resolves.toHaveLength(1);

    expect(calls).toEqual(['primary.rpc.example']);
    expect(provider.isAvailable()).toBe(true);
  });

  it('labels endpoints by host only', () => {
    expect(endpointLabel('https://eth.example:8545/v3/abc', 0)).toBe('eth.example:8545');
    expect(endpointLabel('not a url', 2)).toBe('endpoint-2');
    expect(() => new FailoverRpcProvider([' ', ''], { failureThreshold: 1, cooldownMs: 1, timeoutMs: 1 })).toThrow(
      /at least one RPC URL/,
    );
  });
});

import { FetchRequest, JsonRpcPayload, JsonRpcProvider, JsonRpcResult, Networkish } from 'ethers';
import { BreakerState, CircuitBreaker, CircuitBreakerOptions } from './circuit-breaker';

/** Sends one JSON-RPC body to one endpoint. Replaceable in tests. */
export type RpcTransport = (url: string, body: string, timeoutMs: number) => Promise<{ status: number; body: string }>;

export interface FailoverOptions extends CircuitBreakerOptions {
  /** Per-request timeout towards one endpoint. */
  timeoutMs: number;
  transport?: RpcTransport;
  now?: () => number;
  /** Called when requests start going to a different endpoint than the last successful one. */
  onFailover?: (from: string, to: string) => void;
}

export interface RpcEndpointStatus {
  /** Host of the endpoint; the URL itself is never exposed, it often carries an API key. */
  endpoint: string;
  primary: boolean;
  active: boolean;
  state: BreakerState;
  consecutiveFailures: number;
  lastError: string | null;
  /** When an open circuit lets the next probe through. */
  retryAt: string | null;
}

interface Endpoint {
  url: string;
  label: string;
  breaker: CircuitBreaker;
  lastError: string | null;
}

const fetchTransport: RpcTransport = async (url, body, timeoutMs) => {
  const request = new FetchRequest(url);
  request.body = body;
  request.setHeader('content-type', 'application/json');
  request.timeout = timeoutMs;
  const response = await request.send();
  return { status: response.statusCode, body: response.bodyText };
};

/** "rpc.example.com" for "https://rpc.example.com/v2/<key>"; a numbered fallback for anything unparsable. */
export function endpointLabel(url: string, index: number): string {
  try {
    return new URL(url).host || `endpoint-${index}`;
  } catch {
    return `endpoint-${index}`;
  }
}

/**
 * JSON-RPC provider over several endpoints, primary first.
 *
 * Every request goes to the first endpoint whose circuit is not open; an
 * endpoint that fails (network error, timeout, a non-2xx answer, a body that
 * is not JSON) is charged a failure and the same request moves on to the next
 * one. After `failureThreshold` failures in a row an endpoint is skipped for
 * `cooldownMs`, then probed again with live traffic, so the primary takes over
 * again as soon as it answers.
 *
 * A JSON-RPC error inside a valid answer (a revert, a nonce error) is the
 * chain's answer, not the endpoint's failure: it is returned as is and the
 * request is not repeated elsewhere, which would only send a transaction twice.
 *
 * When every circuit is open the endpoint that is due soonest is tried anyway:
 * refusing outright would turn a degraded RPC into a guaranteed outage.
 */
export class FailoverRpcProvider extends JsonRpcProvider {
  private readonly endpoints: Endpoint[];
  private readonly transport: RpcTransport;
  private readonly timeoutMs: number;
  private readonly onFailover?: (from: string, to: string) => void;
  private active: Endpoint;

  constructor(urls: string[], options: FailoverOptions, network?: Networkish) {
    const list = urls.map((url) => url.trim()).filter(Boolean);
    if (list.length === 0) throw new Error('FailoverRpcProvider needs at least one RPC URL');
    super(list[0], network);
    this.endpoints = list.map((url, index) => ({
      url,
      label: endpointLabel(url, index),
      breaker: new CircuitBreaker(options, options.now),
      lastError: null,
    }));
    this.active = this.endpoints[0];
    this.transport = options.transport ?? fetchTransport;
    this.timeoutMs = options.timeoutMs;
    this.onFailover = options.onFailover;
  }

  /** The endpoint the last successful request went to. */
  get activeEndpoint(): string {
    return this.active.label;
  }

  endpointStatus(): RpcEndpointStatus[] {
    return this.endpoints.map((endpoint, index) => ({
      endpoint: endpoint.label,
      primary: index === 0,
      active: endpoint === this.active,
      state: endpoint.breaker.state,
      consecutiveFailures: endpoint.breaker.consecutiveFailures,
      lastError: endpoint.lastError,
      retryAt: endpoint.breaker.retryAt ? new Date(endpoint.breaker.retryAt).toISOString() : null,
    }));
  }

  /** At least one endpoint would take a request right now. */
  isAvailable(): boolean {
    return this.endpoints.some((endpoint) => endpoint.breaker.state !== 'open');
  }

  private candidates(): Endpoint[] {
    const open = this.endpoints.filter((endpoint) => endpoint.breaker.canRequest());
    if (open.length > 0) return open;
    const soonest = [...this.endpoints].sort((a, b) => a.breaker.retryAt - b.breaker.retryAt)[0];
    return [soonest];
  }

  override async _send(payload: JsonRpcPayload | Array<JsonRpcPayload>): Promise<Array<JsonRpcResult>> {
    const body = JSON.stringify(payload);
    const failures: string[] = [];

    for (const endpoint of this.candidates()) {
      let parsed: unknown;
      try {
        const response = await this.transport(endpoint.url, body, this.timeoutMs);
        if (response.status < 200 || response.status >= 300) {
          throw new Error(`HTTP ${response.status}`);
        }
        parsed = JSON.parse(response.body);
      } catch (error) {
        const message = redact((error as Error)?.message ?? String(error), endpoint.url);
        endpoint.lastError = message.slice(0, 200);
        endpoint.breaker.recordFailure();
        failures.push(`${endpoint.label}: ${message}`);
        continue;
      }

      endpoint.breaker.recordSuccess();
      endpoint.lastError = null;
      if (endpoint !== this.active) {
        const from = this.active.label;
        this.active = endpoint;
        this.onFailover?.(from, endpoint.label);
      }
      return (Array.isArray(parsed) ? parsed : [parsed]) as Array<JsonRpcResult>;
    }

    // NETWORK_ERROR is transient for every caller with a retry queue.
    throw Object.assign(new Error(`All RPC endpoints failed: ${failures.join('; ')}`), {
      code: 'NETWORK_ERROR',
    });
  }
}

/** Error messages from fetch can quote the URL, and with it the API key in its path. */
function redact(message: string, url: string): string {
  return message.split(url).join(endpointLabel(url, 0));
}

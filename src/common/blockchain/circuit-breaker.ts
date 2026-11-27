export type BreakerState = 'closed' | 'open' | 'half_open';

export interface CircuitBreakerOptions {
  /** Consecutive failures that open the circuit. */
  failureThreshold: number;
  /** How long an open circuit refuses requests before it lets one probe through. */
  cooldownMs: number;
}

/**
 * A plain three-state circuit breaker for one RPC endpoint.
 *
 *   closed     requests go through; `failureThreshold` failures in a row open it
 *   open       requests are refused until `cooldownMs` has passed
 *   half_open  after the cool-down: the next request is a probe; success
 *              closes the circuit, failure opens it for another cool-down
 *
 * It only keeps state. Deciding what counts as a failure, and where a refused
 * request goes instead, is the caller's business (FailoverRpcProvider).
 */
export class CircuitBreaker {
  private current: BreakerState = 'closed';
  private failures = 0;
  private openedAt = 0;

  constructor(
    private readonly options: CircuitBreakerOptions,
    private readonly now: () => number = Date.now,
  ) {
    if (!Number.isInteger(options.failureThreshold) || options.failureThreshold < 1) {
      throw new Error('failureThreshold must be a positive integer');
    }
    if (!Number.isFinite(options.cooldownMs) || options.cooldownMs < 0) {
      throw new Error('cooldownMs must be a non-negative number');
    }
  }

  /** State as of now: an open circuit whose cool-down has passed reads as half_open. */
  get state(): BreakerState {
    if (this.current === 'open' && this.now() >= this.retryAt) return 'half_open';
    return this.current;
  }

  get consecutiveFailures(): number {
    return this.failures;
  }

  /** When an open circuit lets the next probe through (epoch ms); 0 when it is not open. */
  get retryAt(): number {
    return this.current === 'open' ? this.openedAt + this.options.cooldownMs : 0;
  }

  /** True when a request may be sent now. */
  canRequest(): boolean {
    const state = this.state;
    if (state === 'half_open') this.current = 'half_open';
    return state !== 'open';
  }

  recordSuccess(): void {
    this.failures = 0;
    this.current = 'closed';
  }

  recordFailure(): void {
    this.failures += 1;
    // A failed probe re-opens at once; a closed circuit waits for the threshold.
    if (this.current === 'half_open' || this.failures >= this.options.failureThreshold) {
      this.current = 'open';
      this.openedAt = this.now();
    }
  }
}

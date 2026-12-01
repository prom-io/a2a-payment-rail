import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { ethers } from 'ethers';
import { Gauge } from 'prom-client';
import { DataSource } from 'typeorm';
import { BlockchainService } from '../../common/blockchain/blockchain.service';
import { RpcEndpointStatus } from '../../common/blockchain/failover-rpc-provider';
import { SignerKeyringService } from '../../common/blockchain/signer-keyring.service';
import { MIGRATIONS_TABLE } from '../../common/database/database-options';
import { MetricsService } from '../metrics/metrics.service';
import { DrainService } from '../ops/drain.service';

export type CheckStatus = 'ok' | 'fail' | 'skipped';

export interface CheckResult {
  status: CheckStatus;
  detail?: string;
  [extra: string]: unknown;
}

export interface Readiness {
  ready: boolean;
  /** Set once shutdown has begun; the instance stays not ready until it exits. */
  shuttingDown: boolean;
  checks: {
    database: CheckResult;
    migrations: CheckResult;
    rpc: CheckResult & { endpoints?: RpcEndpointStatus[] };
    signer: CheckResult;
  };
  checkedAt: string;
}

/**
 * Readiness: may this instance take traffic right now?
 *
 * Liveness (`GET /health`) only says the process works; restarting it would
 * not help with any of the conditions below, so they are kept out of it. A
 * readiness failure takes the instance out of the load balancer until it
 * recovers:
 *
 *   database    a trivial query answers
 *   migrations  every migration this build knows has been applied (skipped
 *               under schema sync), so a new version never serves on an old schema
 *   rpc         some RPC endpoint answers with the configured chain id
 *   signer      the signing key is the one the keyring expects and holds at
 *               least READINESS_MIN_SIGNER_BALANCE to pay for gas
 *
 * rpc and signer only count when a hub is configured: without
 * ESCROW_HUB_ADDRESS the rail keeps its books off-chain and needs neither.
 * On-chain answers are cached for READINESS_CHAIN_CACHE_MS so a probe every
 * few seconds does not become RPC load.
 */
@Injectable()
export class ReadinessService {
  private readonly logger = new Logger(ReadinessService.name);
  private readonly hubConfigured: boolean;
  private readonly synchronize: boolean;
  private readonly expectedChainId: number | null;
  private readonly minSignerBalanceWei: bigint;
  private readonly chainCacheMs: number;
  private migrationsApplied = false;
  private chainCache?: { at: number; rpc: Readiness['checks']['rpc']; signer: CheckResult };
  private shuttingDown = false;
  private last?: Readiness;
  /** Clock; replaced in tests. */
  now: () => number = Date.now;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly blockchain: BlockchainService,
    private readonly keyring: SignerKeyringService,
    config: ConfigService,
    @Optional() metrics?: MetricsService,
    @Optional() private readonly drain?: DrainService,
  ) {
    this.hubConfigured = String(config.get('ESCROW_HUB_ADDRESS', '') ?? '').trim() !== '';
    this.synchronize = Boolean(dataSource.options?.synchronize);
    const chainId = Number(config.get('CHAIN_ID', ''));
    this.expectedChainId = Number.isInteger(chainId) && chainId > 0 ? chainId : null;
    this.minSignerBalanceWei = parseMinBalance(String(config.get('READINESS_MIN_SIGNER_BALANCE', '0') ?? '0'));
    const cacheMs = Number(config.get('READINESS_CHAIN_CACHE_MS', 10_000));
    this.chainCacheMs = Number.isFinite(cacheMs) && cacheMs >= 0 ? cacheMs : 10_000;

    if (metrics) {
      const gauge: Gauge = new Gauge({
        name: 'payment_rail_ready',
        help: '1 while the last readiness check passed',
        registers: [metrics.registry],
        collect: () => {
          gauge.set(this.last?.ready ? 1 : 0);
        },
      });
    }
  }

  /** From here on the instance reports not ready, so the balancer drains it before shutdown. */
  markShuttingDown(): void {
    this.shuttingDown = true;
  }

  get isShuttingDown(): boolean {
    return this.shuttingDown || Boolean(this.drain?.isDraining);
  }

  async check(): Promise<Readiness> {
    const [database, migrations, chain] = await Promise.all([
      this.checkDatabase(),
      this.checkMigrations(),
      this.checkChain(),
    ]);
    const checks = { database, migrations, rpc: chain.rpc, signer: chain.signer };
    const shuttingDown = this.isShuttingDown;
    const ready = !shuttingDown && Object.values(checks).every((check) => check.status !== 'fail');
    const result: Readiness = {
      ready,
      shuttingDown,
      checks,
      checkedAt: new Date(this.now()).toISOString(),
    };
    if (this.last && this.last.ready !== ready) {
      const failing = Object.entries(checks)
        .filter(([, check]) => check.status === 'fail')
        .map(([name, check]) => `${name}: ${check.detail ?? 'failed'}`);
      if (ready) this.logger.log('Ready to take traffic');
      else this.logger.warn(`Not ready: ${shuttingDown ? 'shutting down' : failing.join('; ')}`);
    }
    this.last = result;
    return result;
  }

  private async checkDatabase(): Promise<CheckResult> {
    try {
      await this.dataSource.query('SELECT 1');
      return { status: 'ok' };
    } catch (error) {
      return { status: 'fail', detail: message(error) };
    }
  }

  private async checkMigrations(): Promise<CheckResult> {
    if (this.synchronize) return { status: 'skipped', detail: 'schema sync is on' };
    const known = this.dataSource.migrations.map((migration) => migration.name ?? migration.constructor.name);
    // Applied migrations do not become pending while this build runs.
    if (this.migrationsApplied) return { status: 'ok', applied: known.length };
    try {
      const rows: Array<{ name: string }> = await this.dataSource.query(`SELECT name FROM "${MIGRATIONS_TABLE}"`);
      const applied = new Set(rows.map((row) => row.name));
      const pending = known.filter((name) => !applied.has(name));
      if (pending.length > 0) {
        return { status: 'fail', detail: `${pending.length} pending migration(s)`, pending };
      }
      this.migrationsApplied = true;
      return { status: 'ok', applied: known.length };
    } catch (error) {
      // No history table at all: nothing has been migrated yet.
      return { status: 'fail', detail: `migration history unreadable: ${message(error)}`, pending: known };
    }
  }

  private async checkChain(): Promise<{ rpc: Readiness['checks']['rpc']; signer: CheckResult }> {
    if (!this.hubConfigured) {
      const skipped: CheckResult = { status: 'skipped', detail: 'no ESCROW_HUB_ADDRESS, off-chain bookkeeping only' };
      return { rpc: skipped, signer: skipped };
    }
    if (this.chainCache && this.now() - this.chainCache.at < this.chainCacheMs) {
      return { rpc: this.chainCache.rpc, signer: this.chainCache.signer };
    }
    const rpc = await this.checkRpc();
    const signer = rpc.status === 'ok' ? await this.checkSigner() : { status: 'fail' as const, detail: 'rpc unavailable' };
    this.chainCache = { at: this.now(), rpc, signer };
    return { rpc, signer };
  }

  private async checkRpc(): Promise<Readiness['checks']['rpc']> {
    const endpoints = this.blockchain.rpcStatus();
    try {
      const network = await this.blockchain.getProvider().getNetwork();
      if (this.expectedChainId !== null && Number(network.chainId) !== this.expectedChainId) {
        return {
          status: 'fail',
          detail: `RPC serves chain ${network.chainId}, expected ${this.expectedChainId}`,
          endpoints,
        };
      }
      const block = await this.blockchain.getProvider().getBlockNumber();
      return { status: 'ok', block, endpoints: this.blockchain.rpcStatus() };
    } catch (error) {
      return { status: 'fail', detail: message(error), endpoints: this.blockchain.rpcStatus() };
    }
  }

  private async checkSigner(): Promise<CheckResult> {
    const address = this.blockchain.getWallet().address;
    if (address !== this.keyring.currentAddress) {
      return { status: 'fail', detail: 'wallet does not use the current signer key', address };
    }
    try {
      const balance = await this.blockchain.getProvider().getBalance(address);
      if (balance < this.minSignerBalanceWei) {
        return {
          status: 'fail',
          detail: `signer balance ${ethers.formatEther(balance)} is below ${ethers.formatEther(this.minSignerBalanceWei)}`,
          address,
        };
      }
      return { status: 'ok', address, balance: ethers.formatEther(balance) };
    } catch (error) {
      return { status: 'fail', detail: message(error), address };
    }
  }
}

function parseMinBalance(raw: string): bigint {
  const value = raw.trim() === '' ? '0' : raw.trim();
  try {
    return ethers.parseEther(value);
  } catch {
    throw new Error(`READINESS_MIN_SIGNER_BALANCE "${raw}" is not a decimal amount of the native token`);
  }
}

function message(error: unknown): string {
  return String((error as Error)?.message ?? error).slice(0, 200);
}

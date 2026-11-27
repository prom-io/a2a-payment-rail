import { Injectable, OnModuleInit, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ethers } from 'ethers';
import { Counter, Gauge } from 'prom-client';
import { MetricsService } from '../../modules/metrics/metrics.service';
import { FailoverRpcProvider, RpcEndpointStatus } from './failover-rpc-provider';
import { SignerKeyringService } from './signer-keyring.service';

/** The part of a sent transaction the service needs in order to wait for it. */
export interface WaitableTransaction {
  hash: string;
  wait(confirmations?: number, timeoutMs?: number): Promise<ethers.TransactionReceipt | null>;
}

const GWEI = 10n ** 9n;

@Injectable()
export class BlockchainService implements OnModuleInit {
  private readonly logger = new Logger(BlockchainService.name);
  private provider!: FailoverRpcProvider;
  private wallet!: ethers.Wallet;
  private requiredConfirmations = 1;
  private confirmationTimeoutMs = 0;
  private maxFeePerGasWei = 0n;

  constructor(
    private readonly configService: ConfigService,
    private readonly keyring: SignerKeyringService,
    @Optional() private readonly metrics?: MetricsService,
  ) {}

  onModuleInit() {
    const rpcUrl = this.configService.get<string>('blockchain.rpcUrl', 'http://localhost:8545');
    const fallbacks = this.configService.get<string[]>('blockchain.rpcFallbackUrls', []) ?? [];
    const failovers = this.metrics
      ? new Counter({
          name: 'payment_rail_rpc_failovers_total',
          help: 'Times requests moved to a different RPC endpoint',
          labelNames: ['from', 'to'] as const,
          registers: [this.metrics.registry],
        })
      : undefined;
    this.provider = new FailoverRpcProvider([rpcUrl, ...fallbacks], {
      failureThreshold: positive(this.configService.get<number>('blockchain.rpcBreakerFailureThreshold', 3), 3),
      cooldownMs: positive(this.configService.get<number>('blockchain.rpcBreakerCooldownMs', 30_000), 30_000),
      timeoutMs: positive(this.configService.get<number>('blockchain.rpcTimeoutMs', 10_000), 10_000),
      onFailover: (from, to) => {
        this.logger.warn(`RPC failover: ${from} -> ${to}`);
        failovers?.inc({ from, to });
      },
    });
    if (this.metrics) {
      const gauge = new Gauge({
        name: 'payment_rail_rpc_endpoint_up',
        help: '1 while the circuit of the RPC endpoint is not open',
        labelNames: ['endpoint', 'primary'] as const,
        registers: [this.metrics.registry],
        collect: () => {
          for (const endpoint of this.rpcStatus()) {
            gauge.set({ endpoint: endpoint.endpoint, primary: String(endpoint.primary) }, endpoint.state === 'open' ? 0 : 1);
          }
        },
      });
    }
    // Transactions are always signed by the keyring's current key; a key that
    // is being rotated out is never used to send anything.
    this.wallet = new ethers.Wallet(this.keyring.currentPrivateKey, this.provider);

    // Finality and fee limits come from the network profile (network.config.ts).
    this.requiredConfirmations = Math.max(this.configService.get<number>('network.confirmations', 1), 1);
    this.confirmationTimeoutMs = this.configService.get<number>('network.confirmationTimeoutMs', 0);
    const maxFeeGwei = this.configService.get<number>('network.maxFeePerGasGwei', 0);
    this.maxFeePerGasWei = BigInt(Math.round(maxFeeGwei * 1e9));

    this.logger.log(
      `Blockchain connected: ${this.provider.activeEndpoint} (+${fallbacks.length} fallback), ` +
        `wallet: ${this.wallet.address}, ` +
        `profile: ${this.configService.get<string>('network.name', 'local')}, ` +
        `confirmations: ${this.requiredConfirmations}`,
    );
  }

  getProvider(): ethers.JsonRpcProvider { return this.provider; }

  /** State of every RPC endpoint and its circuit breaker; hosts only, never URLs. */
  rpcStatus(): RpcEndpointStatus[] {
    return this.provider.endpointStatus();
  }

  /** False only while every endpoint's circuit is open. */
  rpcAvailable(): boolean {
    return this.provider.isAvailable();
  }
  getWallet(): ethers.Wallet { return this.wallet; }

  getContract(address: string, abi: ethers.InterfaceAbi): ethers.Contract {
    return new ethers.Contract(address, abi, this.wallet);
  }

  async getWalletAddress(): Promise<string> { return this.wallet.address; }

  hashData(data: string): string {
    return ethers.keccak256(ethers.toUtf8Bytes(data));
  }

  /** Blocks a transaction must be buried under before the rail calls it final. */
  get confirmations(): number {
    return this.requiredConfirmations;
  }

  /**
   * Waits until `tx` has the confirmations the network profile asks for.
   * Rejects with ethers' TIMEOUT error when the profile's ceiling passes first;
   * the transaction may still be mined later, so callers keep its hash.
   */
  async waitFor(tx: WaitableTransaction): Promise<ethers.TransactionReceipt> {
    const receipt = await tx.wait(this.requiredConfirmations, this.confirmationTimeoutMs);
    if (!receipt) throw new Error(`Transaction ${tx.hash} has no receipt`);
    return receipt;
  }

  /**
   * Refuses to send while the network fee is above the profile's cap. The
   * error is transient on purpose: callers with a retry queue try again later,
   * when the spike is over, instead of paying it.
   */
  async assertGasWithinCap(): Promise<void> {
    if (this.maxFeePerGasWei === 0n) return;
    const fees = await this.provider.getFeeData();
    const current = fees.maxFeePerGas ?? fees.gasPrice;
    if (current !== null && current > this.maxFeePerGasWei) {
      throw Object.assign(
        new Error(
          `Network fee ${current / GWEI} gwei is above the cap of ${this.maxFeePerGasWei / GWEI} gwei`,
        ),
        { code: 'GAS_PRICE_ABOVE_CAP' },
      );
    }
  }
}

function positive(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

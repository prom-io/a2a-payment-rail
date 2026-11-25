import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ethers } from 'ethers';
import { ESCROW_HUB_ABI } from '../../common/blockchain/abis/escrow-hub.abi';
import { BlockchainService } from '../../common/blockchain/blockchain.service';
import { SignerKeyringService } from '../../common/blockchain/signer-keyring.service';
import { RawFeePolicy } from '../../config/fees.config';

export type HubWarning =
  /** transferOwnership was called and the new owner has not accepted yet. */
  | 'ownership_transfer_pending'
  /** The rail's hot signing key owns the hub: whoever takes the service takes the hub. */
  | 'signer_is_owner'
  /** The hub is stopped on-chain; settlements queue up until the owner unpauses. */
  | 'hub_paused'
  /** The hub keeps a different fee than the rail books. */
  | 'fee_mismatch'
  /** Nobody but the owner can pause. */
  | 'no_guardian';

export interface HubStatus {
  configured: boolean;
  address: string | null;
  owner: string | null;
  pendingOwner: string | null;
  guardian: string | null;
  paused: boolean | null;
  feeBps: { onChain: number | null; configured: number };
  signer: string;
  warnings: HubWarning[];
  /** Set when the hub could not be read; the other on-chain fields are then null. */
  error?: string;
}

/**
 * Reads who controls EscrowHub and compares it with what the rail expects.
 *
 * Ownership moves in two steps on-chain (transferOwnership, then
 * acceptOwnership by the new owner); this is where an operator sees a
 * transfer that was started and never finished, or a hub still owned by the
 * key the service signs with.
 */
@Injectable()
export class HubStatusService {
  private readonly logger = new Logger(HubStatusService.name);
  private readonly hubAddress: string;

  constructor(
    private readonly blockchain: BlockchainService,
    private readonly keyring: SignerKeyringService,
    private readonly config: ConfigService,
  ) {
    this.hubAddress = String(config.get<string>('ESCROW_HUB_ADDRESS', '') ?? '').trim();
  }

  /** The fee the rail books for its own chain, in basis points. */
  configuredFeeBps(): number {
    const chainId = String(this.config.get<number>('fees.chainId', 31337));
    const policies = this.config.get<Record<string, RawFeePolicy>>('fees.policies', {}) ?? {};
    return Number(policies[chainId]?.bps ?? this.config.get<number>('fees.defaultBps', 50));
  }

  async status(): Promise<HubStatus> {
    const base: HubStatus = {
      configured: this.hubAddress !== '',
      address: this.hubAddress || null,
      owner: null,
      pendingOwner: null,
      guardian: null,
      paused: null,
      feeBps: { onChain: null, configured: this.configuredFeeBps() },
      signer: this.keyring.currentAddress,
      warnings: [],
    };
    if (!base.configured) return base;

    try {
      const hub = this.blockchain.getContract(this.hubAddress, ESCROW_HUB_ABI);
      const [owner, pendingOwner, guardian, paused, feePercent] = await Promise.all([
        hub.owner() as Promise<string>,
        hub.pendingOwner() as Promise<string>,
        hub.guardian() as Promise<string>,
        hub.paused() as Promise<boolean>,
        hub.feePercent() as Promise<bigint>,
      ]);
      const status: HubStatus = {
        ...base,
        owner: ethers.getAddress(owner),
        pendingOwner: pendingOwner === ethers.ZeroAddress ? null : ethers.getAddress(pendingOwner),
        guardian: guardian === ethers.ZeroAddress ? null : ethers.getAddress(guardian),
        paused: Boolean(paused),
        feeBps: { onChain: Number(feePercent), configured: base.feeBps.configured },
      };
      status.warnings = warningsFor(status);
      return status;
    } catch (error) {
      const message = (error as Error).message ?? String(error);
      this.logger.warn(`EscrowHub at ${this.hubAddress} could not be read: ${message}`);
      return { ...base, error: message.slice(0, 300) };
    }
  }
}

export function warningsFor(status: HubStatus): HubWarning[] {
  const warnings: HubWarning[] = [];
  if (status.pendingOwner) warnings.push('ownership_transfer_pending');
  if (status.owner && status.owner === status.signer) warnings.push('signer_is_owner');
  if (status.paused) warnings.push('hub_paused');
  if (status.feeBps.onChain !== null && status.feeBps.onChain !== status.feeBps.configured) {
    warnings.push('fee_mismatch');
  }
  if (status.owner && !status.guardian) warnings.push('no_guardian');
  return warnings;
}

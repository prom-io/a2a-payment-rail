import { ethers } from 'ethers';
import { BlockchainService } from '../../common/blockchain/blockchain.service';
import { SignerKeyringService } from '../../common/blockchain/signer-keyring.service';
import { configStub } from '../../testing/stubs';
import { HubStatusService, warningsFor } from './hub-status.service';

const HUB = '0x' + 'a1'.repeat(20);
const SIGNER = ethers.getAddress('0x' + '5e'.repeat(20));
const MULTISIG = ethers.getAddress('0x' + 'aa'.repeat(20));
const GUARDIAN = ethers.getAddress('0x' + '9a'.repeat(20));

function hubReading(overrides: Partial<Record<string, unknown>> = {}) {
  const values: Record<string, unknown> = {
    owner: MULTISIG,
    pendingOwner: ethers.ZeroAddress,
    guardian: GUARDIAN,
    paused: false,
    feePercent: 50n,
    ...overrides,
  };
  const contract: Record<string, jest.Mock> = {};
  for (const [name, value] of Object.entries(values)) {
    contract[name] = jest.fn(async () => {
      if (value instanceof Error) throw value;
      return value;
    });
  }
  return contract;
}

function build(contract = hubReading(), config: Record<string, unknown> = {}) {
  const blockchain = { getContract: jest.fn().mockReturnValue(contract) };
  const keyring = { currentAddress: SIGNER };
  const service = new HubStatusService(
    blockchain as unknown as BlockchainService,
    keyring as unknown as SignerKeyringService,
    configStub({ ESCROW_HUB_ADDRESS: HUB, ...config }),
  );
  return { service, blockchain };
}

describe('HubStatusService', () => {
  it('reports a healthy hub handed over to a multisig', async () => {
    const { service, blockchain } = build();

    const status = await service.status();

    expect(blockchain.getContract).toHaveBeenCalledWith(HUB, expect.any(Array));
    expect(status).toEqual({
      configured: true,
      address: HUB,
      owner: MULTISIG,
      pendingOwner: null,
      guardian: GUARDIAN,
      paused: false,
      feeBps: { onChain: 50, configured: 50 },
      signer: SIGNER,
      warnings: [],
    });
  });

  it('shows a transfer that was started and not accepted yet', async () => {
    const pending = ethers.getAddress('0x' + 'bb'.repeat(20));
    const { service } = build(hubReading({ owner: SIGNER, pendingOwner: pending.toLowerCase() }));

    const status = await service.status();

    expect(status.pendingOwner).toBe(pending);
    expect(status.warnings).toEqual(['ownership_transfer_pending', 'signer_is_owner']);
  });

  it('warns while the hot signing key still owns the hub', async () => {
    const { service } = build(hubReading({ owner: SIGNER.toLowerCase() }));

    expect((await service.status()).warnings).toEqual(['signer_is_owner']);
  });

  it('flags an on-chain pause and a missing guardian', async () => {
    const { service } = build(hubReading({ paused: true, guardian: ethers.ZeroAddress }));

    const status = await service.status();

    expect(status.guardian).toBeNull();
    expect(status.warnings).toEqual(['hub_paused', 'no_guardian']);
  });

  it('compares the hub fee with the fee of the chain the rail settles on', async () => {
    const { service } = build(hubReading({ feePercent: 30n }), {
      'fees.chainId': 71234,
      'fees.defaultBps': 50,
      'fees.policies': { '71234': { bps: 30 } },
    });
    expect(service.configuredFeeBps()).toBe(30);
    expect((await service.status()).warnings).toEqual([]);

    const { service: mismatched } = build(hubReading({ feePercent: 30n }));
    const status = await mismatched.status();
    expect(status.feeBps).toEqual({ onChain: 30, configured: 50 });
    expect(status.warnings).toEqual(['fee_mismatch']);
  });

  it('answers without touching the chain when no hub is configured', async () => {
    const { service, blockchain } = build(hubReading(), { ESCROW_HUB_ADDRESS: '' });

    const status = await service.status();

    expect(blockchain.getContract).not.toHaveBeenCalled();
    expect(status).toMatchObject({ configured: false, address: null, owner: null, warnings: [] });
  });

  it('reports a hub it cannot read instead of failing the request', async () => {
    const { service } = build(hubReading({ pendingOwner: new Error('could not decode result data') }));

    const status = await service.status();

    expect(status).toMatchObject({ configured: true, owner: null, paused: null, warnings: [] });
    expect(status.error).toContain('could not decode result data');
  });

  it('derives warnings from the reading alone', () => {
    expect(
      warningsFor({
        configured: true,
        address: HUB,
        owner: null,
        pendingOwner: null,
        guardian: null,
        paused: null,
        feeBps: { onChain: null, configured: 50 },
        signer: SIGNER,
        warnings: [],
      }),
    ).toEqual([]);
  });
});

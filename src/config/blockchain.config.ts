import { registerAs } from '@nestjs/config';

export default registerAs('blockchain', () => ({
  rpcUrl: process.env.BLOCKCHAIN_RPC_URL || 'http://localhost:8545',
  privateKey:
    process.env.BLOCKCHAIN_PRIVATE_KEY ||
    '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  // Signer rotation, see SignerKeyringService. All three are optional.
  previousPrivateKey: process.env.BLOCKCHAIN_PREVIOUS_PRIVATE_KEY ?? '',
  signerRotatedAt: process.env.SIGNER_ROTATED_AT ?? '',
  signerOverlapSeconds: Number(process.env.SIGNER_OVERLAP_SECONDS ?? 86_400),
  // Failover: further endpoints of the same chain, tried in order when the
  // primary fails, each behind its own circuit breaker (FailoverRpcProvider).
  rpcFallbackUrls: (process.env.BLOCKCHAIN_RPC_FALLBACK_URLS ?? '')
    .split(',')
    .map((url) => url.trim())
    .filter(Boolean),
  rpcTimeoutMs: Number(process.env.RPC_TIMEOUT_MS ?? 10_000),
  rpcBreakerFailureThreshold: Number(process.env.RPC_BREAKER_FAILURE_THRESHOLD ?? 3),
  rpcBreakerCooldownMs: Number(process.env.RPC_BREAKER_COOLDOWN_MS ?? 30_000),
}));

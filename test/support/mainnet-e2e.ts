import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { FetchRequest, GetUrlResponse } from 'ethers';
import { DataSource } from 'typeorm';
import { SAFE_MAINNET_ENV } from '../../src/testing/mainnet-env';

/**
 * Boots the real AppModule under NETWORK_PROFILE=mainnet for e2e suites.
 *
 * Startup validation stays on and is satisfied the honest way: a database role
 * with a non-default password, https RPC endpoints, a real-looking key. The
 * RPC endpoints are answered in-process by a fake JSON-RPC node plugged into
 * ethers' fetch layer (FetchRequest.registerGetUrl), so the whole stack above
 * it, FailoverRpcProvider and its circuit breakers included, runs unchanged.
 */

export const MAINNET_DB_ROLE = 'rail_mainnet_e2e';

export interface FakeChain {
  chainId: number;
  blockNumber: number;
  balanceWei: bigint;
  /** Hosts answering 503, to exercise failover. */
  down: Set<string>;
  /** JSON-RPC methods seen, per host. */
  calls: Array<{ host: string; method: string }>;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function answer(chain: FakeChain, request: { id: number; method: string; params?: unknown[] }) {
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id: request.id, result });
  switch (request.method) {
    case 'eth_chainId':
      return ok('0x' + chain.chainId.toString(16));
    case 'net_version':
      return ok(String(chain.chainId));
    case 'eth_blockNumber':
      return ok('0x' + chain.blockNumber.toString(16));
    case 'eth_getBalance':
      return ok('0x' + chain.balanceWei.toString(16));
    default:
      return { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: `${request.method} not supported by the fake node` } };
  }
}

export function installFakeChain(chainId: number): FakeChain {
  const chain: FakeChain = { chainId, blockNumber: 19_000_000, balanceWei: 10n ** 18n, down: new Set(), calls: [] };
  FetchRequest.registerGetUrl(async (req: FetchRequest): Promise<GetUrlResponse> => {
    const host = new URL(req.url).host;
    const headers = { 'content-type': 'application/json' };
    if (chain.down.has(host)) {
      return { statusCode: 503, statusMessage: 'Service Unavailable', headers, body: encoder.encode('down') };
    }
    const payload = JSON.parse(decoder.decode(req.body ?? new Uint8Array()));
    const requests = Array.isArray(payload) ? payload : [payload];
    for (const item of requests) chain.calls.push({ host, method: item.method });
    const responses = requests.map((item) => answer(chain, item));
    const body = JSON.stringify(Array.isArray(payload) ? responses : responses[0]);
    return { statusCode: 200, statusMessage: 'OK', headers, body: encoder.encode(body) };
  });
  return chain;
}

export function uninstallFakeChain(): void {
  FetchRequest.registerGetUrl(FetchRequest.createGetUrlFunc());
}

/**
 * A login role with the mainnet password from SAFE_MAINNET_ENV and the grants
 * the service needs; the CI superuser's "postgres" password is refused on mainnet.
 */
export async function ensureMainnetDbRole(): Promise<void> {
  const admin = await new DataSource({
    type: 'postgres',
    host: process.env.DATABASE_HOST ?? 'localhost',
    port: Number(process.env.DATABASE_PORT ?? 5432),
    username: process.env.DATABASE_USER ?? 'postgres',
    password: process.env.DATABASE_PASSWORD ?? 'postgres',
    database: process.env.DATABASE_NAME ?? 'payment_db',
  }).initialize();
  try {
    const password = SAFE_MAINNET_ENV.DATABASE_PASSWORD.replace(/'/g, "''");
    await admin.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${MAINNET_DB_ROLE}') THEN
          CREATE ROLE ${MAINNET_DB_ROLE} LOGIN PASSWORD '${password}';
        END IF;
      END $$`);
    await admin.query(`GRANT USAGE ON SCHEMA public TO ${MAINNET_DB_ROLE}`);
    await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${MAINNET_DB_ROLE}`);
    await admin.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${MAINNET_DB_ROLE}`);
  } finally {
    await admin.destroy();
  }
}

/** process.env for a mainnet boot against the e2e database; returns a restore function. */
export function useMainnetEnv(overrides: Record<string, string>): () => void {
  const saved = { ...process.env };
  Object.assign(process.env, SAFE_MAINNET_ENV, {
    NODE_ENV: 'production',
    DATABASE_USER: MAINNET_DB_ROLE,
    // keep pointing at the e2e database
    DATABASE_HOST: saved.DATABASE_HOST ?? 'localhost',
    DATABASE_PORT: saved.DATABASE_PORT ?? '5432',
    DATABASE_NAME: saved.DATABASE_NAME ?? 'payment_db',
    ...overrides,
  });
  delete process.env.DATABASE_SYNCHRONIZE;
  return () => {
    process.env = saved;
  };
}

/** AppModule is imported only now: ConfigModule validates the environment at import time. */
export async function bootApp(): Promise<INestApplication> {
  const { AppModule } = await import('../../src/app.module');
  const moduleFixture = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleFixture.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  await app.init();
  return app;
}

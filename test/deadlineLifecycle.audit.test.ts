import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../src/config';
import { broadcastLiquidity, buildAddLiquidityCall, buildWithdrawLiquidityCall, poolRef } from '../src/liquidity';
import { buildSwapCall } from '../src/swap';
import { signAndBroadcast, submitWithConfirmation } from '../src/wallet';

// A network boundary, not a replacement implementation of the retry loop.
// Both SDK signers are intercepted before they could use even a test key.
const boundary = vi.hoisted(() => ({
  sign: (_options: unknown, _sdk: string): unknown => { throw new Error('test not initialized'); },
  broadcast: async (_tx: unknown): Promise<unknown> => { throw new Error('test not initialized'); },
  status: async (_url: string): Promise<unknown> => { throw new Error('test not initialized'); },
}));
vi.mock('@stacks/transactions', async () => ({
  ...await vi.importActual<typeof import('@stacks/transactions')>('@stacks/transactions'),
  makeContractCall: async (options: unknown) => boundary.sign(options, 'v6'),
  broadcastTransaction: async (tx: unknown) => boundary.broadcast(tx),
}));
vi.mock('stacks-tx-v7', async () => ({
  ...await vi.importActual<typeof import('stacks-tx-v7')>('stacks-tx-v7'),
  makeContractCall: async (options: unknown) => boundary.sign(options, 'v7'),
  broadcastTransaction: async ({ transaction }: { transaction: unknown }) => boundary.broadcast(transaction),
}));
vi.mock('../src/stacks', async () => ({
  ...await vi.importActual<typeof import('../src/stacks')>('../src/stacks'),
  fetchJson: async (url: string) => boundary.status(url),
}));
vi.mock('../src/logger', () => ({ logInfo: vi.fn(), logWarn: vi.fn(), logDebug: vi.fn(), logError: vi.fn() }));

type Action = 'add' | 'swap-x' | 'swap-y' | 'withdraw-1' | 'withdraw-64';
type Mode = 'fourth' | 'confirm-race' | 'lookup-once' | 'lookup-always' | 'cap' | 'late-last' | 'inclusive-boundary';
interface Options { action: Action; ttl?: number; skew?: number; mode?: Mode; maxFee?: number }
interface Signed {
  id: string; sdk: string; at: number; args: unknown[]; nonce: bigint;
  fee: bigint; deadline: number; intent: string; postConditions: string;
  broadcastAt?: number; mined?: string;
}
interface CallLike { functionArgs: unknown[]; postConditions: unknown[]; functionName: string; contract: string; postConditionMode: unknown }
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0, 875);
const SIGNER = 'SP000000000000000000002Q6VF78';
const POOL = 'SM1FKXGNZJWSTWDWXQZJNF7B5TV5ZB235JTCXYXKD.dlmm-pool-sbtc-usdcx-v-1-bps-10';
const saved = { ...CONFIG };
const stable = (value: unknown): string => JSON.stringify(value, (_key, v) => typeof v === 'bigint' ? `${v}n` : v);
const deadlineOf = (args: unknown[]): number => {
  const optional = args[args.length - 1] as { value: { value: string | bigint } };
  return Number(optional.value.value);
};

function callFor(action: Action, preparedDeadline: number) {
  const pool = poolRef(POOL, CONFIG.BASE_TOKEN_CONTRACT, CONFIG.QUOTE_TOKEN_CONTRACT);
  if (action === 'add') return buildAddLiquidityCall(pool, [
    { binId: 500, offset: 0, xAmount: 9876543210123n, yAmount: 4444444444n, minDlp: 997n, maxXFee: 17n, maxYFee: 19n },
    { binId: 501, offset: 1, xAmount: 123456789n, yAmount: 7654321n, minDlp: 331n, maxXFee: 3n, maxYFee: 7n },
  ], SIGNER, { deadline: preparedDeadline, activeBinTolerance: { maxDeviation: 2, expectedSignedBinId: 0 } });
  if (action.startsWith('withdraw')) return buildWithdrawLiquidityCall(pool,
    Array.from({ length: action === 'withdraw-64' ? 64 : 1 }, (_, i) => ({
      binId: 468 + i, amount: 1234567890123n + BigInt(i), minX: 1001n + BigInt(i), minY: 2003n + BigInt(i),
    })), SIGNER, { deadline: preparedDeadline });
  return buildSwapCall({ poolContract: POOL, xToken: CONFIG.BASE_TOKEN_CONTRACT,
    yToken: CONFIG.QUOTE_TOKEN_CONTRACT, xForY: action === 'swap-x',
    amountIn: 1234567890123n, minReceived: 987654321n, maxSteps: 13, deadline: preparedDeadline }, SIGNER);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('OUTBOUND NETWORK FORBIDDEN'); }));
  Object.assign(CONFIG, {
    EXECUTION_MODE: 'dry_run', SIGNER_KEY: 'NOT-A-KEY-SIGNER-IS-MOCKED',
    TX_DEADLINE_SECONDS: 120, TX_CONFIRMATION_TIMEOUT_MS: 120000,
    TX_POLL_INTERVAL_MS: 10000, TX_MAX_FEE_BUMPS: 3,
    TX_FEE_BUMP_MULTIPLIER: 1.5, MAX_TX_FEE_USTX: 150000,
  });
});
afterEach(() => {
  Object.assign(CONFIG, saved);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function run(options: Options) {
  const ttl = options.ttl ?? 120;
  const mode = options.mode ?? 'fourth';
  const skew = options.skew ?? 0;
  Object.assign(CONFIG, { TX_DEADLINE_SECONDS: ttl, MAX_TX_FEE_USTX: options.maxFee ?? 150000 });
  const call = callFor(options.action, Math.floor(Date.now() / 1000) + ttl);
  const originalCall = stable(call);
  const expectedIntent = stable(call.functionArgs.slice(0, -1));
  const expectedPcs = stable(call.postConditions);
  const signs: Signed[] = [];
  const mined = new Map<string, string>();
  const failures: string[] = [];
  const signTimes: number[] = [];
  let statusCalls = 0;
  let nextId = 0;
  let settledNonce: number | null = null;
  let callerResolutions = 0;
  let lastObservedChainSecond = 0;
  const chainSecond = () => Math.floor(Date.now() / 1000) + skew;
  function mine(tx: Signed) {
    if (settledNonce !== null) return;
    lastObservedChainSecond = chainSecond();
    const status = lastObservedChainSecond > tx.deadline ? 'abort_by_response' : 'success';
    tx.mined = status;
    mined.set(tx.id, status);
    settledNonce = Number(tx.nonce);
  }
  boundary.sign = (raw, sdk) => {
    const o = raw as { functionArgs: unknown[]; nonce: number | bigint; fee: bigint; postConditions: unknown[]; functionName: string; contractAddress: string; contractName: string; postConditionMode: unknown };
    const record: Signed = {
      id: (++nextId).toString(16).padStart(64, '0'), sdk, at: Date.now(), args: structuredClone(o.functionArgs),
      nonce: BigInt(o.nonce), fee: BigInt(o.fee), deadline: deadlineOf(o.functionArgs),
      intent: stable(o.functionArgs.slice(0, -1)), postConditions: stable(o.postConditions),
    };
    expect(o.functionName).toBe(call.functionName);
    expect(`${o.contractAddress}.${o.contractName}`).toBe(call.contract);
    expect(o.postConditionMode).toBe(call.postConditionMode);
    signs.push(record);
    signTimes.push(Date.now());
    return record;
  };
  boundary.broadcast = async raw => {
    const tx = raw as Signed;
    tx.broadcastAt = Date.now();
    if (mode === 'confirm-race' && signs.length === 2) {
      // The original wins while the replacement is at the SDK boundary.
      mine(signs[0]);
      failures.push('ConflictingNonceInMempool');
      return { error: 'ConflictingNonceInMempool' };
    }
    return { txid: tx.id };
  };
  boundary.status = async url => {
    expect(url).toMatch(/\/extended\/v1\/tx\/0x[0-9a-f]{64}$/);
    statusCalls++;
    if (mode === 'lookup-always' || (mode === 'lookup-once' && statusCalls === 1)) {
      failures.push('HTTP 503');
      throw new Error('HTTP 503: simulated node unavailable');
    }
    const id = url.split('/0x').pop() as string;
    const known = signs.find(tx => tx.id === id);
    if (!known) throw new Error('unknown simulated transaction');
    if (mode !== 'cap' && mode !== 'late-last' && signs.length === 4 && settledNonce === null) {
      const latest = signs[3];
      // For the boundary case, the router accepts equality (rejects only >).
      const ready = mode === 'inclusive-boundary'
        ? chainSecond() >= latest.deadline
        : Date.now() - latest.at >= 10000;
      if (ready) mine(latest);
    }
    if (mined.has(id)) return { tx_status: mined.get(id) };
    return { tx_status: signs.indexOf(known) < signs.length - 1 ? 'dropped_replace_by_fee' : 'pending' };
  };

  // A two-second prepare/sign gap is legal and makes the old/fixed distinction
  // observable even if a skewed simulated chain rejects the first attempt.
  vi.setSystemTime(T0 + 2000);
  const submit = (fee: bigint) => options.action.startsWith('swap')
    ? signAndBroadcast(call as ReturnType<typeof buildSwapCall>, { address: SIGNER, nonce: 37, fee })
    : broadcastLiquidity(call as ReturnType<typeof buildAddLiquidityCall>, { address: SIGNER, nonce: 37, fee });
  const pending = submitWithConfirmation(submit, 50000n, options.action).then(value => {
    callerResolutions++;
    return value;
  });
  await vi.runAllTimersAsync();
  const result = await pending;
  const signCountAtReturn = signs.length;
  await vi.advanceTimersByTimeAsync(600000);
  expect(callerResolutions).toBe(1);
  expect(signs.length).toBe(signCountAtReturn);
  expect(vi.getTimerCount()).toBe(0);
  expect(mined.size).toBeLessThanOrEqual(1);
  expect(fetch).not.toHaveBeenCalled();
  expect(stable(call)).toBe(originalCall);
  console.info('[deadline-audit]', stable({
    action: options.action, mode, ttl, chainSkewSeconds: skew,
    signedSeconds: signs.map(tx => Math.floor(tx.at / 1000)),
    deadlines: signs.map(tx => tx.deadline), fees: signs.map(tx => tx.fee),
    postConditionCount: call.postConditions.length,
    argumentJsonCharacters: stable(call.functionArgs).length,
    result, minedCount: mined.size,
  }));
  const fees = [50000n, 75000n, 112500n, BigInt(CONFIG.MAX_TX_FEE_USTX)];
  for (const [i, tx] of signs.entries()) {
    expect(tx.deadline, `${options.action}: sign ${i} at ${tx.at}`).toBe(Math.floor(tx.at / 1000) + ttl);
    expect(tx.nonce).toBe(37n);
    expect(tx.intent).toBe(expectedIntent);
    expect(tx.postConditions).toBe(expectedPcs);
    expect(tx.fee).toBe(fees[i]);
    expect(tx.fee).toBeLessThanOrEqual(BigInt(CONFIG.MAX_TX_FEE_USTX));
  }
  return { signs, result, failures, mined, signTimes, chainSecond: lastObservedChainSecond,
    call: call as CallLike, mine, callerResolutions };
}

describe('PR 14: real retry lifecycle against a small simulated chain', () => {
  for (const action of ['add', 'swap-x', 'swap-y', 'withdraw-1', 'withdraw-64'] as Action[]) {
    for (const ttl of [120, 600]) {
      it(`${action}, TTL ${ttl}: original and all three replacements preserve intent and sign-time deadline`, async () => {
        const evidence = await run({ action, ttl });
        expect(evidence.signs).toHaveLength(4);
        expect(evidence.result).toMatchObject({ ok: true, status: 'success', bumps: 3, fee: 150000n });
        expect(evidence.result.txId).toBe(`0x${evidence.signs[3].id}`);
        expect(evidence.signs[1].at - evidence.signs[0].at).toBe(120000);
        expect(evidence.signs[3].sdk).toBe(action.startsWith('swap') ? 'v6' : 'v7');
        expect(evidence.mined.size).toBe(1);
      });
    }
  }
  it('original confirmation during replacement broadcast resolves the original once', async () => {
    const e = await run({ action: 'withdraw-64', ttl: 600, mode: 'confirm-race' });
    expect(e.signs).toHaveLength(2);
    expect(e.failures).toEqual(['ConflictingNonceInMempool']);
    expect(e.result).toMatchObject({ ok: true, status: 'success', bumps: 1, txId: `0x${e.signs[0].id}` });
    expect(e.mined.size).toBe(1);
  });
  it('one failed status lookup recovers without a duplicate result', async () => {
    const e = await run({ action: 'add', mode: 'lookup-once' });
    expect(e.failures).toEqual(['HTTP 503']);
    expect(e.signs).toHaveLength(4);
    expect(e.result.ok).toBe(true);
  });
  it('persistent lookup failure remains a bounded timeout rather than a thrown exception', async () => {
    const e = await run({ action: 'swap-x', mode: 'lookup-always' });
    expect(e.failures.length).toBeGreaterThan(4);
    expect(e.signs).toHaveLength(4);
    expect(e.result).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    expect(e.mined.size).toBe(0);
  });
  for (const skew of [-45, 45, 150]) {
    it(`wall/chain skew ${skew}s: re-stamping uses wall time, while the chain enforces its own time`, async () => {
      const e = await run({ action: 'withdraw-64', skew });
      expect(e.signs).toHaveLength(4);
      expect(e.result.ok).toBe(skew <= 110);
      expect(e.result.status).toBe(skew <= 110 ? 'success' : 'abort_by_response');
      expect(e.chainSecond - Math.floor(e.signs[3].at / 1000)).toBe(10 + skew);
    });
  }
  it('the fee cap ends retries early without raising the maximum', async () => {
    const e = await run({ action: 'withdraw-1', mode: 'cap', maxFee: 112500 });
    expect(e.signs).toHaveLength(3);
    expect(e.result).toMatchObject({ ok: false, status: 'timeout_max_fee', fee: 112500n, bumps: 2 });
  });
  it('the simulated router accepts chain time equal to the signed deadline', async () => {
    const e = await run({ action: 'swap-y', mode: 'inclusive-boundary', skew: 10 });
    expect(e.signs).toHaveLength(4);
    expect(e.chainSecond).toBe(e.signs[3].deadline);
    expect(e.result).toMatchObject({ ok: true, status: 'success', bumps: 3 });
  });
  it('last replacement can remain pending past return and then expire on the chain', async () => {
    const e = await run({ action: 'withdraw-64', mode: 'late-last' });
    expect(e.signs).toHaveLength(4);
    expect(e.result).toMatchObject({ ok: false, status: 'timeout', bumps: 3 });
    e.mine(e.signs[3]);
    expect(e.signs[3].mined).toBe('abort_by_response');
    expect(e.callerResolutions).toBe(1);
  });
  it('a large and a small withdrawal use the same deadline rule despite different payload sizes', async () => {
    const small = await run({ action: 'withdraw-1' });
    vi.setSystemTime(T0);
    const large = await run({ action: 'withdraw-64' });
    expect(small.result.ok).toBe(true);
    expect(large.result.ok).toBe(true);
    expect(large.signs.map(t => t.deadline)).toEqual(small.signs.map(t => t.deadline));
    expect(large.signs.map(t => t.fee)).toEqual(small.signs.map(t => t.fee));
    expect(stable(large.call.functionArgs).length).toBeGreaterThan(stable(small.call.functionArgs).length * 10);
    expect(large.call.postConditions.length).toBeGreaterThan(small.call.postConditions.length);
  });
});

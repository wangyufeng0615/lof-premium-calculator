import { describe, expect, test } from 'bun:test';
import worker, { timingSafeEqual } from '../src/index';
import {
  createFetchContext,
  fetchFundNav,
  fetchFundNavHistory,
  fetchHistoricalPrice,
  fetchLOFList,
} from '../src/fetcher';
import type { CachedData, Env } from '../src/types';

function createMockKv(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  const writes: Array<{ op: 'put' | 'delete'; key: string }> = [];
  const kv = {
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async put(key: string, value: string) {
      writes.push({ op: 'put', key });
      store.set(key, value);
    },
    async delete(key: string) {
      writes.push({ op: 'delete', key });
      store.delete(key);
    },
  } as unknown as KVNamespace;
  return { kv, store, writes };
}

function makeCachedData(): CachedData {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);
  return {
    cachedAt: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
    result: {
      executionTime: now.toISOString(),
      successCount: 1,
      failedCount: 0,
      premiumFundCount: 1,
      mostCommonNavDate: '2026-12-15',
      arbitrageCosts: { premium: 0.16, discount: 0.51 },
      topPremiumFunds: [
        {
          code: '161125',
          name: '标普500LOF',
          marketPrice: 2.1,
          changePercent: 1.5,
          nav: 2.0,
          navDate: '2026-12-15',
          fundType: 'qdii',
          premiumRate: 5.0,
          navDelayDays: 1,
          netProfit: 4.84,
        },
      ],
      allFunds: [],
    },
  };
}

const PROTECTED_PATHS = [
  '/calculate',
  '/batch/start',
  '/batch/next',
  '/batch/reset',
  '/lof-admin-x7k9m2p4',
];

describe('write & admin endpoint protection', () => {
  test('GET and OPTIONS on all write/admin paths return 405 without ACAO or KV writes', async () => {
    const { kv, writes } = createMockKv();
    const env: Env = { LOF_CACHE: kv, ADMIN_TOKEN: 'secret-token-123' };

    for (const path of PROTECTED_PATHS) {
      for (const method of ['GET', 'OPTIONS', 'PUT']) {
        const res = await worker.fetch(new Request(`https://lof.example${path}`, { method }), env);
        expect(res.status).toBe(405);
        expect(res.headers.get('Allow')).toBe('POST');
        expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
        expect(res.headers.get('Cache-Control')).toBe('no-store');
      }
    }
    expect(writes.length).toBe(0);
  });

  test('POST on write/admin paths fails closed with 503 when ADMIN_TOKEN is not configured', async () => {
    const { kv, writes } = createMockKv();
    const env: Env = { LOF_CACHE: kv };

    for (const path of PROTECTED_PATHS) {
      const res = await worker.fetch(
        new Request(`https://lof.example${path}`, {
          method: 'POST',
          headers: { Authorization: 'Bearer anything' },
        }),
        env,
      );
      expect(res.status).toBe(503);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
      expect(res.headers.get('Cache-Control')).toBe('no-store');
    }
    expect(writes.length).toBe(0);
  });

  test('POST on write/admin paths rejects missing or wrong Bearer token with 401', async () => {
    const { kv, writes } = createMockKv();
    const env: Env = { LOF_CACHE: kv, ADMIN_TOKEN: 'correct-token' };

    for (const path of PROTECTED_PATHS) {
      for (const authHeader of [undefined, '', 'Basic abc', 'Bearer ', 'Bearer wrong-token']) {
        const headers: Record<string, string> = {};
        if (authHeader !== undefined) headers.Authorization = authHeader;
        const res = await worker.fetch(
          new Request(`https://lof.example${path}`, { method: 'POST', headers }),
          env,
        );
        expect(res.status).toBe(401);
        expect(res.headers.get('WWW-Authenticate')).toBe('Bearer');
        expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
      }
    }
    expect(writes.length).toBe(0);
  });

  test('POST with valid Bearer ADMIN_TOKEN succeeds on admin & batch/reset without ACAO *', async () => {
    const { kv, writes } = createMockKv({ 'batch-progress': JSON.stringify({ status: 'running' }) });
    const env: Env = { LOF_CACHE: kv, ADMIN_TOKEN: 'correct-token' };

    const resetRes = await worker.fetch(
      new Request('https://lof.example/batch/reset', {
        method: 'POST',
        headers: { Authorization: 'Bearer correct-token' },
      }),
      env,
    );
    expect(resetRes.status).toBe(200);
    expect(resetRes.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(resetRes.headers.get('Cache-Control')).toBe('no-store');
    expect(writes.some((w) => w.op === 'delete' && w.key === 'batch-progress')).toBe(true);

    const adminRes = await worker.fetch(
      new Request('https://lof.example/lof-admin-x7k9m2p4', {
        method: 'POST',
        headers: { Authorization: 'Bearer correct-token' },
      }),
      env,
    );
    expect(adminRes.status).toBe(200);
    expect(adminRes.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(adminRes.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
  });

  test('timingSafeEqual compares strings cleanly across different lengths', async () => {
    expect(await timingSafeEqual('abc', 'abc')).toBe(true);
    expect(await timingSafeEqual('abc', 'abd')).toBe(false);
    expect(await timingSafeEqual('short', 'much-longer-value')).toBe(false);
  });
});

describe('public read-only endpoints', () => {
  test('GET /, /api, /health, /batch/progress, /data return 200 with appropriate headers', async () => {
    const cached = makeCachedData();
    const { kv, writes } = createMockKv({ 'lof-premium-data': JSON.stringify(cached) });
    const env: Env = { LOF_CACHE: kv };

    const home = await worker.fetch(new Request('https://lof.example/'), env);
    expect(home.status).toBe(200);
    expect(home.headers.get('Content-Type')).toContain('text/html');
    expect(home.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(home.headers.get('X-Frame-Options')).toBe('DENY');

    const health = await worker.fetch(new Request('https://lof.example/health'), env);
    expect(health.status).toBe(200);
    expect(health.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect((await health.json() as { status: string }).status).toBe('ok');

    const api = await worker.fetch(new Request('https://lof.example/api'), env);
    expect(api.status).toBe(200);

    const progress = await worker.fetch(new Request('https://lof.example/batch/progress'), env);
    expect(progress.status).toBe(200);
    expect((await progress.json() as { status: string }).status).toBe('idle');

    const data = await worker.fetch(new Request('https://lof.example/data?top=1'), env);
    expect(data.status).toBe(200);
    expect(data.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const json = await data.json() as { topPremiumFunds: Array<{ code: string }> };
    expect(json.topPremiumFunds.length).toBe(1);
    expect(json.topPremiumFunds[0].code).toBe('161125');

    // Public read endpoints never write to KV
    expect(writes.length).toBe(0);
  });

  test('GET /data on cache miss returns 503 without triggering KV writes or upstream fetches', async () => {
    const { kv, writes } = createMockKv();
    const env: Env = { LOF_CACHE: kv };
    const origFetch = globalThis.fetch;
    let upstreamCalled = false;
    globalThis.fetch = (async () => {
      upstreamCalled = true;
      throw new Error('Should not fetch upstream on GET /data cache miss');
    }) as unknown as typeof fetch;

    try {
      const res = await worker.fetch(new Request('https://lof.example/data'), env);
      expect(res.status).toBe(503);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(writes.length).toBe(0);
      expect(upstreamCalled).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('fetcher timeout & scoped cache isolation', () => {
  test('all upstream fetches pass an AbortSignal and caches do not leak across FetchContexts', async () => {
    const origFetch = globalThis.fetch;
    const seenSignals: Array<AbortSignal | null | undefined> = [];
    let navCallCount = 0;
    let priceCallCount = 0;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      seenSignals.push(init?.signal);
      if (url.includes('getHQNodeStockCount')) {
        return new Response(JSON.stringify('1'), { status: 200 });
      }
      if (url.includes('getHQNodeData')) {
        return new Response(
          JSON.stringify([{ code: '161125', name: '标普500LOF', trade: '2.10', changepercent: '1.2' }]),
          { status: 200 },
        );
      }
      if (url.includes('lsjz')) {
        navCallCount++;
        return new Response(
          JSON.stringify({
            Data: {
              LSJZList: [{ FSRQ: '2026-12-15', DWJZ: navCallCount === 1 ? '2.00' : '2.05' }],
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('getKLineData')) {
        priceCallCount++;
        return new Response(
          JSON.stringify([{ day: '2026-12-15', close: priceCallCount === 1 ? '2.10' : '2.15' }]),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    try {
      const funds = await fetchLOFList();
      expect(funds.length).toBe(1);

      // Context 1 caches within its own scope
      const ctx1 = createFetchContext();
      const nav1 = await fetchFundNav('161125', ctx1);
      expect(nav1?.nav).toBe(2.0);
      const hist1 = await fetchFundNavHistory('161125', 1, ctx1);
      expect(hist1.get('2026-12-15')).toBe(2.0);
      expect(navCallCount).toBe(1); // reused within ctx1

      const price1 = await fetchHistoricalPrice('161125', '2026-12-15', ctx1);
      expect(price1).toBe(2.1);
      const price1Again = await fetchHistoricalPrice('161125', '2026-12-15', ctx1);
      expect(price1Again).toBe(2.1);
      expect(priceCallCount).toBe(1); // reused within ctx1

      // Context 2 is completely isolated from Context 1 (no cross-day stale module cache!)
      const ctx2 = createFetchContext();
      const nav2 = await fetchFundNav('161125', ctx2);
      expect(nav2?.nav).toBe(2.05);
      expect(navCallCount).toBe(2);

      const price2 = await fetchHistoricalPrice('161125', '2026-12-15', ctx2);
      expect(price2).toBe(2.15);
      expect(priceCallCount).toBe(2);

      // Every single fetch call passed a valid AbortSignal
      expect(seenSignals.length).toBeGreaterThanOrEqual(6);
      for (const sig of seenSignals) {
        expect(sig).toBeInstanceOf(AbortSignal);
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

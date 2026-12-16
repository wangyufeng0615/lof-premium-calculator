/**
 * LOF基金溢价率计算工具 - Cloudflare Workers
 *
 * 功能:
 * - GET  /            前端页面（只读）
 * - GET  /api         API 说明（只读）
 * - GET  /data        从缓存获取数据（只读，推荐）
 * - GET  /health      健康检查（只读）
 * - GET  /batch/progress  查询分批计算进度（只读）
 * - POST /calculate, /batch/start, /batch/next, /batch/reset, /lof-admin-*
 *                     管理与写操作，强制 Bearer ADMIN_TOKEN（未配置时 fail-closed 返回 503）
 *
 * 定时任务:
 * - 交易日北京时间 14:00–16:00 每 2 分钟一次（见 cloudflare.config.ts），推进分批计算；
 *   缓存超过 6 小时开新一轮，所以每个交易日只算一轮。Workers 免费版单次调用最多 50 个子请求，全量计算只能分批完成。
 */

import type { Env, CachedData } from './types';
import { formatReport } from './calculator';
import { HTML_PAGE, ADMIN_PAGE } from './frontend';
import { getProgress, startBatchCalculation, processNextBatch, resetProgress, runScheduledBatch } from './batch-calculator';

const ADMIN_PATH = '/lof-admin-x7k9m2p4';
const CACHE_KEY = 'lof-premium-data';

const PROTECTED_WRITE_PATHS = new Set([
  '/calculate',
  '/batch/start',
  '/batch/next',
  '/batch/reset',
  ADMIN_PATH,
]);

const PUBLIC_READ_API_PATHS = new Set([
  '/api',
  '/data',
  '/health',
  '/batch/progress',
]);

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

const PUBLIC_READ_CORS_HEADERS: Record<string, string> = {
  ...SECURITY_HEADERS,
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const PRIVATE_HEADERS: Record<string, string> = {
  ...SECURITY_HEADERS,
  'Cache-Control': 'no-store',
};

/**
 * 基于 SHA-256 摘要的恒定时间字符串比对（消除长度与内容侧信道）
 */
export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (x: ArrayBuffer, y: ArrayBuffer) => boolean;
  };
  if (typeof subtle.timingSafeEqual === 'function') {
    return subtle.timingSafeEqual(da, db);
  }
  const ua = new Uint8Array(da);
  const ub = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < ua.length; i++) {
    diff |= ua[i] ^ ub[i];
  }
  return diff === 0;
}

/**
 * 写操作与后台路径守卫：仅允许 POST 且强制校验 Bearer ADMIN_TOKEN；
 * 未配置 env.ADMIN_TOKEN 时 fail-closed 返回 503。
 */
async function requireAdminPost(request: Request, env: Env): Promise<Response | null> {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
      status: 405,
      headers: {
        ...PRIVATE_HEADERS,
        'Allow': 'POST',
        'Content-Type': 'application/json; charset=utf-8',
      },
    });
  }

  const expected = (env.ADMIN_TOKEN || '').trim();
  if (!expected) {
    return new Response(JSON.stringify({ error: 'Admin endpoint disabled: ADMIN_TOKEN not configured' }), {
      status: 503,
      headers: {
        ...PRIVATE_HEADERS,
        'Content-Type': 'application/json; charset=utf-8',
      },
    });
  }

  const auth = request.headers.get('Authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!match || !(await timingSafeEqual(match[1].trim(), expected))) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: {
        ...PRIVATE_HEADERS,
        'WWW-Authenticate': 'Bearer',
        'Content-Type': 'application/json; charset=utf-8',
      },
    });
  }

  return null;
}

/**
 * 获取缓存数据
 */
async function getCachedData(env: Env): Promise<CachedData | null> {
  const data = await env.LOF_CACHE.get(CACHE_KEY);
  if (!data) return null;

  try {
    const cached = JSON.parse(data) as CachedData;
    // 检查是否过期
    if (new Date(cached.expiresAt) < new Date()) {
      return null;
    }
    return cached;
  } catch {
    return null;
  }
}

/**
 * 处理 HTTP 请求
 */
async function handleFetch(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  // 写接口与后台路径：严格拒绝 CORS 预检与非 POST 请求，并强制 Bearer 鉴权（未配置令牌 fail-closed 503）
  if (PROTECTED_WRITE_PATHS.has(path)) {
    const denied = await requireAdminPost(request, env);
    if (denied) return denied;

    if (path === '/calculate') return handleCalculate(env, PRIVATE_HEADERS);
    if (path === ADMIN_PATH) return handleAdmin(PRIVATE_HEADERS);
    if (path === '/batch/start') return handleBatchStart(env, PRIVATE_HEADERS);
    if (path === '/batch/next') return handleBatchNext(env, PRIVATE_HEADERS);
    if (path === '/batch/reset') return handleBatchReset(env, PRIVATE_HEADERS);
  }

  // 仅对公开只读 API 保留 CORS 预检
  if (request.method === 'OPTIONS') {
    if (PUBLIC_READ_API_PATHS.has(path)) {
      return new Response(null, { status: 204, headers: PUBLIC_READ_CORS_HEADERS });
    }
    return new Response(null, { status: 405, headers: { ...PRIVATE_HEADERS, 'Allow': 'GET, HEAD' } });
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
      status: 405,
      headers: { ...PRIVATE_HEADERS, 'Allow': 'GET, HEAD', 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  // 公开只读路由
  if (path === '/' || path === '') {
    return handleIndex(SECURITY_HEADERS);
  }

  if (path === '/api') {
    return handleApiInfo(PUBLIC_READ_CORS_HEADERS);
  }

  if (path === '/data') {
    return handleData(url, env, PUBLIC_READ_CORS_HEADERS);
  }

  if (path === '/health') {
    return handleHealth(PUBLIC_READ_CORS_HEADERS);
  }

  if (path === '/batch/progress') {
    return handleBatchProgress(env, PUBLIC_READ_CORS_HEADERS);
  }

  return new Response(JSON.stringify({ error: 'Not Found' }), {
    status: 404,
    headers: { ...PRIVATE_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

/**
 * GET / - 前端页面
 */
function handleIndex(headers: Record<string, string>): Response {
  return new Response(HTML_PAGE, {
    headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' },
  });
}

/**
 * GET /api - API 说明
 */
function handleApiInfo(headers: Record<string, string>): Response {
  const info = {
    name: 'LOF基金溢价率计算器',
    version: '1.0.0',
    endpoints: {
      '/': '前端页面（只读）',
      '/api': 'API 说明（只读）',
      '/data': '从缓存获取数据（只读，推荐）',
      '/health': '健康检查（只读）',
      '/batch/progress': '查询分批计算进度（只读）',
      'POST /calculate': '触发一轮分批计算（需 Bearer ADMIN_TOKEN）',
    },
    params: {
      top: '返回前N只基金 (默认20)',
      format: '返回格式 json/text (默认json)',
    },
    cron: '交易日北京时间 14:00–16:00 每 2 分钟推进一批，每天自动算一轮',
  };

  return new Response(JSON.stringify(info, null, 2), {
    headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

/**
 * GET /calculate - 触发一轮分批计算
 *
 * Workers 免费版单次调用最多 50 个子请求，无法在一次请求里算完；
 * 这里只开新一轮（已有进行中的则直接返回进度），由定时任务逐批推进。
 */
async function handleCalculate(
  env: Env,
  headers: Record<string, string>
): Promise<Response> {
  try {
    let progress = await getProgress(env);
    if (progress.status !== 'running') {
      progress = await startBatchCalculation(env);
    }
    return new Response(JSON.stringify({
      message: `已开始分批计算，共 ${progress.totalBatches} 批，定时任务每 2 分钟推进一批，完成后 /data 自动更新`,
      progress,
    }, null, 2), {
      status: 202,
      headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return new Response(JSON.stringify({ error: message }), {
      status: 500,
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
  }
}

/**
 * GET /data - 从缓存获取
 */
async function handleData(
  url: URL,
  env: Env,
  headers: Record<string, string>
): Promise<Response> {
  const rawTop = parseInt(url.searchParams.get('top') || '20', 10);
  const topN = Number.isFinite(rawTop) && rawTop > 0 ? Math.min(rawTop, 1000) : 20;
  const format = url.searchParams.get('format') || 'json';

  const cached = await getCachedData(env);

  // 公开只读接口：缓存缺失/过期时绝不触发写操作，仅返回当前只读进度
  if (!cached) {
    const progress = await getProgress(env);
    const errorMsg = progress.status === 'running'
      ? `数据计算中（${progress.currentBatch}/${progress.totalBatches} 批），请稍后刷新`
      : '暂无有效缓存数据，请等待定时任务自动更新';
    return new Response(JSON.stringify({
      error: errorMsg,
      progress,
    }), {
      status: 503,
      headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  const result = cached.result;

  if (format === 'text') {
    const text = [
      formatReport(result, topN),
      '',
      `缓存时间: ${cached.cachedAt}`,
      `过期时间: ${cached.expiresAt}`,
    ].join('\n');

    return new Response(text, {
      headers: { ...headers, 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  return new Response(JSON.stringify({
    ...result,
    topPremiumFunds: result.topPremiumFunds.slice(0, topN),
    _cache: {
      cachedAt: cached.cachedAt,
      expiresAt: cached.expiresAt,
    },
  }, null, 2), {
    headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

/**
 * GET /health - 健康检查
 */
function handleHealth(headers: Record<string, string>): Response {
  return new Response(JSON.stringify({
    status: 'ok',
    time: new Date().toISOString(),
  }), {
    headers: { ...headers, 'Content-Type': 'application/json' },
  });
}

/**
 * POST /lof-admin-xxx - 管理页面（需 Bearer ADMIN_TOKEN）
 */
function handleAdmin(headers: Record<string, string>): Response {
  return new Response(ADMIN_PAGE, {
    headers: {
      ...headers,
      'Content-Type': 'text/html; charset=utf-8',
      'X-Robots-Tag': 'noindex, nofollow',
    },
  });
}

/**
 * POST /batch/start - 开始批量计算
 */
async function handleBatchStart(env: Env, headers: Record<string, string>): Promise<Response> {
  try {
    const progress = await startBatchCalculation(env);
    return new Response(JSON.stringify(progress), {
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: String(e) }), {
      status: 500,
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
  }
}

/**
 * POST /batch/next - 处理下一批
 */
async function handleBatchNext(env: Env, headers: Record<string, string>): Promise<Response> {
  try {
    const progress = await processNextBatch(env);
    return new Response(JSON.stringify(progress), {
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: String(e) }), {
      status: 500,
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
  }
}

/**
 * GET /batch/progress - 获取进度
 */
async function handleBatchProgress(env: Env, headers: Record<string, string>): Promise<Response> {
  const progress = await getProgress(env);
  return new Response(JSON.stringify(progress), {
    headers: { ...headers, 'Content-Type': 'application/json' },
  });
}

/**
 * POST /batch/reset - 重置进度
 */
async function handleBatchReset(env: Env, headers: Record<string, string>): Promise<Response> {
  await resetProgress(env);
  return new Response(JSON.stringify({ status: 'reset' }), {
    headers: { ...headers, 'Content-Type': 'application/json' },
  });
}

/**
 * 定时任务处理：推进分批计算
 */
async function handleScheduled(env: Env): Promise<void> {
  try {
    const progress = await runScheduledBatch(env);
    console.log(`分批计算: ${progress.status} ${progress.currentBatch}/${progress.totalBatches}, 成功 ${progress.successCount}`);
  } catch (error) {
    console.error('分批计算失败:', error);
  }
}

/**
 * Workers 入口
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleFetch(request, env);
  },

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(handleScheduled(env));
  },
};

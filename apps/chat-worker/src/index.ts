// 平台聊天自動匯入 Worker。
//
// cron（每分鐘）：
//   1. 從 D1 讀 platform_connections 裡已連線的 Twitch / YouTube 帳號。
//   2. Twitch 走 IRC over WebSocket，收集一小段視窗後關閉。
//   3. YouTube 走 liveChat/messages（有進行中的直播才抓）。
//   4. 訊息寫回 chat_messages（帶 platform / channel_name / source_message_id）。
//
// HTTP 入口（全部要 CHAT_WORKER_KEY）：
//   GET /        →  Worker 資訊
//   GET /run     →  立刻跑一輪，回傳摘要（可加 ?window=10 縮短 Twitch 視窗）
//
// 注意：cron 是「輪詢」，不是常駐連線。Twitch 只在收集視窗內收到訊息；
// 要 24 小時不漏需要 Durable Object 常駐 WebSocket（本次未做）。

import type { Env, ExecutionContextLike, ScheduledControllerLike } from './env';
import { errorMessage, log } from './log';
import { loadConnections } from './tokens';
import { importTwitch } from './twitch';
import { importYouTube } from './youtube';
import type { ConnectionResult, ImportSummary } from './types';

const DEFAULT_TWITCH_WINDOW_SECONDS = 45;
const MAX_TWITCH_WINDOW_SECONDS = 55;
const DEFAULT_MAX_MESSAGES = 50;

function intVar(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.floor(n), min), max);
}

async function runCycle(
  env: Env,
  trigger: 'cron' | 'http',
  overrides: { twitchWindowSeconds?: number } = {},
): Promise<ImportSummary> {
  const started = Date.now();
  const summary: ImportSummary = {
    ok: true,
    trigger,
    startedAt: new Date(started).toISOString(),
    inserted: 0,
    connections: [],
  };

  let connections;
  try {
    connections = await loadConnections(env);
  } catch (e) {
    summary.ok = false;
    summary.error = `讀取 platform_connections 失敗：${errorMessage(e)}`;
    summary.durationMs = Date.now() - started;
    log('load_connections_failed', { error: errorMessage(e) });
    return summary;
  }

  if (connections.length === 0) {
    summary.note = '沒有已連線且帶 token 的平台帳號，本輪跳過';
    summary.durationMs = Date.now() - started;
    log('cycle_skipped', { trigger, reason: 'no_connections' });
    return summary;
  }

  const maxMessages = intVar(env.MAX_MESSAGES_PER_RUN, DEFAULT_MAX_MESSAGES, 1, 200);
  const windowSeconds = intVar(
    overrides.twitchWindowSeconds != null ? String(overrides.twitchWindowSeconds) : env.TWITCH_WINDOW_SECONDS,
    DEFAULT_TWITCH_WINDOW_SECONDS,
    3,
    MAX_TWITCH_WINDOW_SECONDS,
  );
  // 多個頻道平分單輪額度，避免總寫入量失控。
  const perConnection = Math.max(5, Math.floor(maxMessages / connections.length));

  // 並行處理：Twitch 的等待時間不會因為頻道多而累加。
  const results = await Promise.allSettled(
    connections.map((conn): Promise<ConnectionResult> => {
      if (conn.platform === 'twitch') {
        return importTwitch(env, conn, { windowMs: windowSeconds * 1000, maxMessages: perConnection });
      }
      return importYouTube(env, conn, { maxMessages: perConnection });
    }),
  );

  results.forEach((result, i) => {
    const conn = connections[i];
    if (result.status === 'fulfilled') {
      summary.connections.push(result.value);
      summary.inserted += result.value.inserted;
    } else {
      // 單一連線出錯只記錄，不讓整輪（與 cron）失敗。
      const reason = errorMessage(result.reason);
      summary.connections.push({
        platform: conn.platform,
        channel: conn.channel_name || String(conn.channel_id || conn.id),
        status: 'error',
        collected: 0,
        inserted: 0,
        reason,
      });
      log('connection_failed', { platform: conn.platform, connection: conn.id, error: reason });
    }
  });

  summary.durationMs = Date.now() - started;
  log('cycle_done', {
    trigger,
    inserted: summary.inserted,
    durationMs: summary.durationMs,
    connections: summary.connections.map((c) => ({
      platform: c.platform,
      channel: c.channel,
      status: c.status,
      collected: c.collected,
      inserted: c.inserted,
      reason: c.reason,
    })),
  });
  return summary;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function authorize(request: Request, env: Env): { ok: true } | { ok: false; status: number; error: string } {
  const configured = env.CHAT_WORKER_KEY;
  if (!configured) return { ok: false, status: 503, error: 'CHAT_WORKER_KEY 未設定，HTTP 入口停用' };
  const header = request.headers.get('Authorization') || '';
  const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
  const given = bearer || request.headers.get('x-chat-worker-key') || '';
  if (!given || !constantTimeEqual(given, configured)) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }
  return { ok: true };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

export default {
  async scheduled(_controller: ScheduledControllerLike, env: Env, ctx: ExecutionContextLike): Promise<void> {
    // cron 不需要金鑰。runCycle 內部已吞掉單一連線的錯誤，
    // 這裡再包一層確保排程永遠不會因為未預期例外而 crash。
    ctx.waitUntil(
      runCycle(env, 'cron').catch((e) => log('cycle_crashed', { error: errorMessage(e) })),
    );
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const auth = authorize(request, env);
    if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status);

    const url = new URL(request.url);
    if (url.pathname === '/') {
      return json({ ok: true, worker: 'chitai-chat-worker', endpoints: ['/run'] });
    }
    if (url.pathname === '/run') {
      const windowParam = Number(url.searchParams.get('window'));
      const summary = await runCycle(env, 'http', {
        twitchWindowSeconds: Number.isFinite(windowParam) && windowParam > 0 ? windowParam : undefined,
      });
      return json(summary);
    }
    return json({ ok: false, error: 'Not found' }, 404);
  },
};

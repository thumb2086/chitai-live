/**
 * Console deposit system (儲值頁 + 多鏈確認自動入帳).
 *
 * Coins served (master addresses in D1 system_config):
 *   LTC         — LTC  on LfENhm8S2vSamihdLsDifXQWxZRC8WJ7zg  (SoChain v3, 2 confirms)
 *   DOGE        — DOGE on DRkDicKeyZnBN3vKb2hoitPZ88SQcaRH3p   (SoChain v3, 10 confirms)
 *   SOL         — SOL  on 4SbUiZH3cptdjt421Aq6Ad9BhZ3JPD9XxkbSceeL7deq (Solana RPC, "finalized")
 *   USDT_SOL    — SPL  USDT (mint Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8nPa) to same address
 *
 * Flow:
 *   POST /api/deposit/intent  → user picks coin + USD amount, gets address+amount to transfer
 *   scheduled() every minute  → watcher polls each chain, matches incoming tx to pending intent
 *                              by amount within tolerance, tracks confirmations, credits console points
 *
 * Credit: writes through store-web.setUsers() (blob + gr:credits per-key stay in sync)
 *         + ledger entry in gr:ledger:<token>.
 */

import * as store from './store-web';

// ========== Console session middlewares (shared with deposited page) ==========
export const consoleAuthMiddleware = async (c: any, next: any) => {
  const env = c.env;
  const h = c.req.header('authorization') || '';
  const tok = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (!tok) return c.json({ ok: false, error: { message: '未登入' } }, 401);
  const ADMIN_TOKEN = env.ADMIN_TOKEN;
  if (ADMIN_TOKEN && tok === ADMIN_TOKEN) { c.set('user', { token: 'ADMIN_TOKEN', role: 'admin', name: 'ADMIN_TOKEN' }); return next(); }
  const users = (await store.getUsers(env).catch(() => null)) || {};
  if (users[tok]) {
    const u = users[tok];
    if (u.disabled) return c.json({ ok: false, error: { message: '帳號已停用' } }, 403);
    c.set('user', { token: tok, ...u });
    return next();
  }
  if (tok.startsWith('ses_')) {
    const found = Object.entries(users).find(([, u]: [string, any]) => u.session === tok && !u.disabled);
    if (found) { c.set('user', { token: found[0], ...found[1] }); return next(); }
  }
  return c.json({ ok: false, error: { message: '未登入' } }, 401);
};
export const consoleAdminMiddleware = async (c: any, next: any) => {
  const env = c.env;
  const h = c.req.header('authorization') || '';
  const tok = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (env.ADMIN_TOKEN && tok === env.ADMIN_TOKEN) { await next(); return; }
  const users = (await store.getUsers(env).catch(() => null)) || {};
  if (tok.startsWith('ses_')) {
    const found = Object.entries(users).find(([, u]: [string, any]) => u.session === tok);
    if (found && (found[1].role === 'admin' || found[1].role === 'moderator')) { await next(); return; }
    return c.json({ ok: false, error: { message: '需要管理員權限' } }, 403);
  }
  const u = users[tok];
  if (u && u.role === 'admin') { await next(); return; }
  return c.json({ ok: false, error: { message: '需要管理員權限' } }, 403);
};

const USDT_SOL_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8nPa'; // USDT (SPL)
const USDC_SOL_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'; // USDC (SPL)
const SOCHAIN_LTC = 'https://sochain.com/api/v3/';
const SOCHAIN_DOGE = 'https://sochain.com/api/v3/';
const SOL_RPC = 'https://api.mainnet-beta.solana.com';
const WATCHER_SEEN_KEY = 'gr:deposit-watcher-seen';
const CONFIG_TTL_MS = 60_000;

export type DepositCoin = 'LTC' | 'DOGE' | 'SOL' | 'USDT_SOL' | 'USDC_SOL';

interface DepositCoinConfig {
  id: DepositCoin;
  label: string;
  short: string;
  address: string;
  rate: number;              // USD per 1 coin (from exchange_rates)
  minUsd: number;
  requiredConfirmations: number;
  matchDecimals: number;     // lamports / doge? used only for display
}

const BASE_COINS: Array<Omit<DepositCoinConfig, 'address' | 'rate'>> = [
  { id: 'LTC', label: 'Litecoin (LTC)', short: 'LTC', minUsd: 2, requiredConfirmations: 2, matchDecimals: 8 },
  { id: 'DOGE', label: 'Dogecoin (DOGE)', short: 'DOGE', minUsd: 2, requiredConfirmations: 10, matchDecimals: 8 },
  { id: 'SOL', label: 'Solana (SOL)', short: 'SOL', minUsd: 3, requiredConfirmations: 1, matchDecimals: 9 },
  { id: 'USDT_SOL', label: 'USDT (Solana)', short: 'USDT', minUsd: 3, requiredConfirmations: 1, matchDecimals: 6 },
  { id: 'USDC_SOL', label: 'USDC (Solana)', short: 'USDC', minUsd: 3, requiredConfirmations: 1, matchDecimals: 6 },
];

// ---------- rate sources (shared by 15-min cron and live info read) ----------
const CB_URL = 'https://api.coinbase.com/v2/exchange-rates?currency=USD';
const BIN_URL = 'https://api.binance.com/api/v3/ticker/price?symbols=["BTCUSDT","ETHUSDT","LTCUSDT","DOGEUSDT","SOLUSDT"]';
const CG_IDS: Record<string, string> = { BTC:'bitcoin', ETH:'ethereum', LTC:'litecoin', DOGE:'dogecoin', SOL:'solana', USDT:'tether', USDC:'usd-coin' };
const RATE_COINS = ['BTC','ETH','LTC','DOGE','SOL','USDT','USDC'] as const;

async function fetchRatesFromCoinbase(timeoutMs = 5000): Promise<Record<string, number> | null> {
  try {
    const r = await fetch(CB_URL, { signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': 'zixi-deposit-rates/1.0' } });
    if (!r.ok) return null;
    const j: any = await r.json();
    const ratesIn = j?.data?.rates;
    if (!ratesIn) return null;
    const out: Record<string, number> = {};
    for (const coin of RATE_COINS) {
      const perUsd = Number(ratesIn[coin]); // 1 USD = perUsd coin
      if (!Number.isFinite(perUsd) || perUsd <= 0) return null;
      out[coin] = Math.round((1 / perUsd) * 1e8) / 1e8;
    }
    return out;
  } catch { return null; }
}

async function fetchRatesFromBinance(timeoutMs = 5000): Promise<Record<string, number> | null> {
  try {
    const r = await fetch(BIN_URL, { signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': 'zixi-deposit-rates/1.0' } });
    if (!r.ok) return null;
    const arr: any[] = await r.json();
    const m = new Map<string, number>((Array.isArray(arr) ? arr : []).map(t => [String(t?.symbol), Number(t?.price)]));
    const out: Record<string, number> = { USDT: 1, USDC: 1 };
    const pairs: [string, string][] = [['BTC','BTCUSDT'], ['ETH','ETHUSDT'], ['LTC','LTCUSDT'], ['DOGE','DOGEUSDT'], ['SOL','SOLUSDT']];
    for (const [coin, sym] of pairs) {
      const p = Number(m.get(sym));
      if (!Number.isFinite(p) || p <= 0) return null;
      out[coin] = p;
    }
    return out;
  } catch { return null; }
}

async function fetchRatesFromCoinGecko(timeoutMs = 5000): Promise<Record<string, number> | null> {
  try {
    const ids = Object.values(CG_IDS).join(',');
    const r = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd`,
      { signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': 'zixi-deposit-rates/1.0' } });
    if (!r.ok) return null;
    const j: any = await r.json();
    const out: Record<string, number> = {};
    for (const [coin, id] of Object.entries(CG_IDS)) {
      const v = Number(j?.[id]?.usd);
      if (!Number.isFinite(v) || v <= 0) return null;
      out[coin] = v;
    }
    return out;
  } catch { return null; }
}

async function fetchRatesLive(timeoutMs = 5000): Promise<{ rates: Record<string, number>; source: string } | null> {
  for (const [source, fn] of [['coinbase', fetchRatesFromCoinbase], ['binance', fetchRatesFromBinance], ['coingecko', fetchRatesFromCoinGecko]] as const) {
    const rates = await (fn as typeof fetchRatesFromCoinbase)(timeoutMs);
    if (rates) return { rates, source };
  }
  return null;
}

// live read-through cache for /api/deposit/info (max 1 upstream call / minute / isolate)
let liveRateCache: { at: number; rates: Record<string, number>; source: string } | null = null;
const LIVE_TTL_MS = 60_000;
async function getLiveRates() {
  if (liveRateCache && Date.now() - liveRateCache.at < LIVE_TTL_MS) return liveRateCache;
  const live = await fetchRatesLive(5000);
  if (live) { liveRateCache = { at: Date.now(), ...live }; return liveRateCache; }
  return null;
}

// ---------- config cache ----------
let configCache: { at: number; coins: DepositCoinConfig[] } | null = null;
let configCache_meta: { at: number; rateUpdatedAt: string | null; rateStale: boolean; rateSource: string } = { at: 0, rateUpdatedAt: null, rateStale: true, rateSource: 'd1' };

async function loadDepositConfig(env: any): Promise<DepositCoinConfig[]> {
  if (configCache && Date.now() - configCache.at < CONFIG_TTL_MS) return configCache.coins;
  const rows = await env.DB.prepare(
    `SELECT key, value FROM system_config WHERE key IN ('deposit_address_LTC','deposit_address_DOGE','deposit_address_SOL')`
  ).all() as { results?: any[] };
  const addr: Record<string, string> = {};
  for (const r of rows?.results ?? []) addr[r.key] = String(r.value || '').trim();
  // rates: live (Coinbase → Binance → CoinGecko, 60s cache) with D1 snapshot fallback
  const live = await getLiveRates().catch(() => null);
  let rate: Record<string, number>;
  let rateAt: string | null = null;
  let rateSource = 'd1';
  if (live) {
    rate = live.rates;
    rateAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
    rateSource = live.source;
  } else {
    const rateRows = await env.DB.prepare(`SELECT coin, usd_rate, last_updated FROM exchange_rates WHERE is_active = 1`).all() as { results?: any[] };
    rate = {};
    for (const r of rateRows?.results ?? []) {
      const c = String(r.coin).toUpperCase();
      rate[c] = Number(r.usd_rate) || (c === 'USDT' || c === 'USDC' ? 1 : 0);
      if (!rateAt || String(r.last_updated) > rateAt) rateAt = String(r.last_updated);
    }
  }
  const rateStale = live ? false : (rateAt ? (Date.now() - Date.parse(rateAt.replace(' ', 'T') + 'Z')) > 30 * 60 * 1000 : true);
  const coins: DepositCoinConfig[] = [];
  for (const b of BASE_COINS) {
    let address = '', rateUsd = 0;
    if (b.id === 'LTC') { address = addr['deposit_address_LTC'] || ''; rateUsd = rate['LTC'] || 0; }
    else if (b.id === 'DOGE') { address = addr['deposit_address_DOGE'] || ''; rateUsd = rate['DOGE'] || 0; }
    else if (b.id === 'SOL') { address = addr['deposit_address_SOL'] || ''; rateUsd = rate['SOL'] || 0; }
    else if (b.id === 'USDT_SOL') { address = addr['deposit_address_SOL'] || ''; rateUsd = 1; }
    else if (b.id === 'USDC_SOL') { address = addr['deposit_address_SOL'] || ''; rateUsd = 1; }
    if (address && rateUsd > 0) coins.push({ ...b, address, rate: rateUsd });
  }
  configCache = { at: Date.now(), coins };
  configCache_meta = { at: Date.now(), rateUpdatedAt: rateAt, rateStale, rateSource };
  return coins;
}
export function getRateMeta() {
  // fresh enough for the UI (coins cache is contemporaneous with meta)
  return { rateUpdatedAt: configCache_meta.rateUpdatedAt, rateStale: configCache_meta.rateStale, rateSource: configCache_meta.rateSource };
}

// ---------- deposit info & intents ----------
export async function handleDepositInfo(c: any, env: any) {
  const coins = await loadDepositConfig(env);
  const meta = getRateMeta();
  return c.json({ ok: true, coins: coins.map(({ id, label, short, address, rate, minUsd, requiredConfirmations }) => ({ id, label, short, address, rate, minUsd, requiredConfirmations })), rateUpdatedAt: meta.rateUpdatedAt, rateStale: meta.rateStale, rateSource: meta.rateSource });
}

async function activeIntentCount(env: any, webToken: string): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM console_deposits WHERE web_token = ? AND status IN ('pending','confirming')`
  ).bind(webToken).first() as any;
  return Number(row?.n || 0);
}

export async function handleDepositIntent(c: any, env: any, auth: { user: { token: string } | undefined }) {
  const a = auth;
  if (!a.user) return c.json({ ok: false, error: { message: '需要登入' } }, 401);
  const body = await c.req.json().catch(() => ({}));
  const coinId = String(body.coin || '').toUpperCase();
  const usdAmount = Number(body.usdAmount);
  const coins = await loadDepositConfig(env);
  const coin = coins.find(x => x.id === coinId);
  if (!coin) return c.json({ ok: false, error: { message: '不支援的幣種' } }, 400);
  if (!Number.isFinite(usdAmount) || usdAmount < coin.minUsd) {
    return c.json({ ok: false, error: { message: `最低充值 $${coin.minUsd}` } }, 400);
  }
  if ((await activeIntentCount(env, a.user.token)) >= 5) {
    return c.json({ ok: false, error: { message: '你有太多待確認的充值單，請等確認完成再建立新的' } }, 429);
  }
  const amountCrypto = usdAmount / coin.rate;
  const r = await env.DB.prepare(
    `INSERT INTO console_deposits (web_token, coin, amount_usd, amount_crypto, required_confirmations, status)
     VALUES (?, ?, ?, ?, ?, 'pending') RETURNING id`
  ).bind(a.user.token, coin.id, usdAmount, Number(amountCrypto.toFixed(6)), coin.requiredConfirmations).first() as any;
  return c.json({ ok: true, intent: {
    id: r?.id, coin: coin.id, address: coin.address, rate: coin.rate,
    amount_usd: usdAmount, amount_crypto: Number(amountCrypto.toFixed(6)),
    requiredConfirmations: coin.requiredConfirmations,
    expiresAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
  } });
}

export async function handleDepositIntents(c: any, env: any, auth: { user: { token: string } | undefined }) {
  const a = auth;
  if (!a.user) return c.json({ ok: false, error: { message: '需要登入' } }, 401);
  const rows = await env.DB.prepare(
    `SELECT id, coin, amount_usd, amount_crypto, tx_id, tx_confirmations, required_confirmations, status, created_at, confirmed_at
     FROM console_deposits WHERE web_token = ? ORDER BY id DESC LIMIT 30`
  ).bind(a.user.token).all();
  return c.json({ ok: true, intents: rows.results });
}

// Admin: list all recent intents
export async function handleDepositAdminAll(c: any, env: any) {
  const rows = await env.DB.prepare(
    `SELECT d.id, d.web_token, d.coin, d.amount_usd, d.amount_crypto,
            d.tx_id, d.tx_confirmations, d.required_confirmations, d.status, d.created_at, d.confirmed_at
     FROM console_deposits d ORDER BY d.id DESC LIMIT 50`
  ).all();
  // hydrate console user names for the admin view
  const users = (await store.getUsers(env)) || {};
  const out = (rows?.results || []).map((r: any) => ({ ...r, user_name: ((users as any)[r.web_token] || {}).name || null }));
  return c.json({ ok: true, intents: out });
}

// Admin: force-credit a stuck intent (late payment / ambiguous match)
export async function handleDepositAdminForceCredit(c: any, env: any) {
  const body = await c.req.json().catch(() => ({}));
  const id = Number(body.id);
  if (!Number.isFinite(id)) return c.json({ ok: false, error: { message: '缺少 intent id' } }, 400);
  const intent = await env.DB.prepare(`SELECT * FROM console_deposits WHERE id = ?`).bind(id).first() as any;
  if (!intent) return c.json({ ok: false, error: { message: '找不到 intent' } }, 404);
  if (intent.status === 'confirmed') return c.json({ ok: false, error: { message: '已是 confirmed' } }, 409);
  const ok = await creditDeposit(env, intent);
  if (!ok) return c.json({ ok: false, error: { message: '入帳失敗（帳號不存在或 KV 錯誤）' } }, 500);
  await env.DB.prepare(
    `UPDATE console_deposits SET status='confirmed', confirmed_at=datetime('now'), tx_id = COALESCE(tx_id, ?), updated_at=datetime('now') WHERE id = ?`
  ).bind(typeof body.txId === 'string' && body.txId ? body.txId : null, id).run();
  return c.json({ ok: true, id });
}

// Admin: mark intent failed/orphan (no credit)
export async function handleDepositAdminFail(c: any, env: any) {
  const body = await c.req.json().catch(() => ({}));
  const id = Number(body.id);
  const reason = String(body.reason || 'admin');
  if (!Number.isFinite(id)) return c.json({ ok: false, error: { message: '缺少 intent id' } }, 400);
  await env.DB.prepare(
    `UPDATE console_deposits SET status='failed', tx_id = COALESCE(tx_id, 'failed:' || ?), updated_at=datetime('now') WHERE id = ?`
  ).bind(reason, id).run();
  return c.json({ ok: true, id });
}

// ---------- rates updater (runs on the 15-min cron; Coinbase → Binance → CoinGecko) ----------
export async function runUpdateRates(env: any): Promise<void> {
  if (!env.DB) return;
  try {
    const live = await fetchRatesLive(8000);
    if (!live) { console.error('rates cron: all sources failed, D1 kept as-is'); return; }
    const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
    let wrote = 0;
    for (const [coin, v] of Object.entries(live.rates)) {
      const res = await env.DB.prepare(
        `UPDATE exchange_rates SET usd_rate = ?, source = ?, last_updated = ?, updated_at = ? WHERE coin = ?`
      ).bind(v, live.source, now, now, coin).run();
      const changes = Number(res?.meta?.changes ?? res?.changes ?? 0);
      if (!changes) {
        await env.DB.prepare(
          `INSERT INTO exchange_rates (coin, usd_rate, spread_pct, source, last_updated, updated_at) VALUES (?, ?, 2.0, ?, ?, ?)`
        ).bind(coin, v, live.source, now, now).run();
      }
      wrote++;
    }
    // drop caches so the very next read sees fresh rates
    configCache = null;
    liveRateCache = null;
    console.log('rates cron ok via', live.source, '; wrote=' + wrote, now);
  } catch (e) { console.error('rates cron failed:', e); }
}

// ---------- deposit watcher ----------

async function creditDeposit(env: any, intent: any): Promise<boolean> {
  const token = String(intent.web_token);
  const usd = Number(intent.amount_usd) || 0;
  try {
    const users = (await store.getUsers(env)) || {};
    let u = (users as any)[token];
    if (!u) return false;
    // apply credit (unlimited stays -1)
    if (u.credits !== -1) u.credits = Math.round(((Number(u.credits) || 0) + usd) * 1e6) / 1e6;
    (users as any)[token] = u;
    await store.setUsers(env, users);
    await store.ledgerToUser(env, token, {
      kind: 'crypto_deposit', dir: 'in', amount: usd,
      label: `${intent.coin} 充值`, detail: `TX ${intent.tx_id || '(manual)'} · ${intent.amount_crypto} ${intent.coin}`,
      balanceAfter: u.credits,
    });
    return true;
  } catch (e) {
    console.error('creditDeposit failed:', e);
    return false;
  }
}

async function markStatus(env: any, id: number, status: string, txId: string | null, confirms: number): Promise<void> {
  await env.DB.prepare(
    `UPDATE console_deposits SET status = ?, tx_id = COALESCE(?, tx_id), tx_confirmations = ?, updated_at = datetime('now') WHERE id = ?`
  ).bind(status, txId, Math.max(0, Math.floor(confirms || 0)), id).run();
}

async function applyMatch(env: any, intent: any, txId: string, confirmations: number): Promise<void> {
  if (intent.status === 'pending') {
    await markStatus(env, intent.id, confirmations >= intent.required_confirmations ? 'confirming' : 'confirming', txId, confirmations);
  } else if (intent.status === 'confirming') {
    await markStatus(env, intent.id, 'confirming', txId, confirmations);
  }
  if (confirmations >= intent.required_confirmations && intent.status !== 'confirmed') {
    const ok = await creditDeposit(env, { ...intent, tx_id: txId });
    if (!ok) {
      // 入帳失敗就保持 confirming：使用者付了錢但還沒拿到點數，
      // 下一輪掃描會再試一次；無條件標 confirmed 會讓這筆錢永遠消失。
      await markStatus(env, intent.id, 'confirming', txId, confirmations);
      console.error('deposit credit failed, kept confirming:', intent.id, txId);
      return;
    }
    await env.DB.prepare(
      `UPDATE console_deposits SET status='confirmed', tx_id=?, tx_confirmations=?, confirmed_at=datetime('now'), updated_at=datetime('now') WHERE id=?`
    ).bind(txId, confirmations, intent.id).run();
    console.log('deposit confirmed:', intent.id, txId);
  }
}

function matchIntent(intents: any[], coin: string, amount: number): any | null {
  const cands = intents.filter(i => i.coin === coin && Math.abs(i.amount_crypto - amount) <= Math.max(i.amount_crypto * 0.015, 1e-8));
  if (cands.length === 1) return cands[0];
  if (cands.length > 1) {
    // 最早建立的單優先（同時間多筆只會確認最早的一筆；另一筆由 admin 手動處理）
    cands.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    return cands[0];
  }
  return null;
}

// ---- LTC / DOGE via SoChain v3 (keyless) ----
async function fetchSochainTxs(base: string, network: string, addr: string): Promise<Array<{ txid: string; value: number }>> {
  const r = await fetch(`${base}transactions/${network}/${addr}`, { headers: { 'User-Agent': 'zixi-deposit-watcher/1.0' } });
  if (!r.ok) { console.error('sochain HTTP', r.status, network); return []; }
  const j: any = await r.json();
  const out: Array<{ txid: string; value: number }> = [];
  for (const t of (j?.data?.transactions || [])) {
    const received = Number(t?.value_received || 0);
    if (!(received > 0)) continue;   // 只認收到的交易
    out.push({ txid: String(t.hash), value: received });
  }
  return out;
}
async function fetchSochainConfirmations(base: string, network: string, txid: string): Promise<number> {
  const r = await fetch(`${base}transaction/${network}/${txid}`, { headers: { 'User-Agent': 'zixi-deposit-watcher/1.0' } });
  if (!r.ok) { console.error('sochain confirmations HTTP', r.status, network, txid); return 0; }
  const j: any = await r.json();
  return Number(j?.data?.confirmations || 0);
}

async function solRpc(method: string, params: any[]): Promise<any> {
  const r = await fetch(SOL_RPC, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j: any = await r.json();
  return j?.result;
}

async function loadSeenSet(env: any): Promise<Set<string>> {
  const raw = await env.KV.get(WATCHER_SEEN_KEY);
  if (!raw) return new Set();
  try { return new Set(JSON.parse(raw) as string[]); } catch { return new Set(); }
}
async function saveSeenSet(env: any, s: Set<string>): Promise<void> {
  const arr = [...s].slice(-500);
  await env.KV.put(WATCHER_SEEN_KEY, JSON.stringify(arr), { expirationTtl: 30 * 86400 });
}

// SPL token watcher — shared for USDT and USDC on Solana
async function watchSplToken(env: any, intents: any[], mint: string, coinId: string, cfg: any, seen: Set<string>, markSeen: (k: string) => void): Promise<void> {
  const ataRes = await solRpc('getTokenAccountsByOwner', [cfg.address, { mint, encoding: 'jsonParsed' }]);
  const atas = (ataRes && Array.isArray(ataRes.value)) ? ataRes.value : [];
  for (const ata of atas) {
    const ataPubkey = ata.pubkey;
    const ataSigsRes = await solRpc('getSignaturesForAddress', [ataPubkey, { limit: 10 }]);
    const ataSigs = Array.isArray(ataSigsRes) ? ataSigsRes : [];
    for (const s of ataSigs) {
      const sig = s?.signature;
      if (!sig) continue;
      if (s?.confirmationStatus !== 'finalized') continue;
      const seenKey = `${coinId}:${sig}`;
      if (seen.has(seenKey)) continue;
      const tx = await solRpc('getTransaction', [sig, { encoding: 'jsonParsed' }]);
      if (!tx || !tx.meta) { markSeen(seenKey); continue; }
      const preT = tx.meta.preTokenBalances || [];
      const postT = tx.meta.postTokenBalances || [];
      const pre = preT.find((b: any) => b.mint === mint && b.owner === cfg.address);
      const post = postT.find((b: any) => b.mint === mint && b.owner === cfg.address);
      const delta = (post?.uiTokenAmount?.uiAmount ?? 0) - (pre?.uiTokenAmount?.uiAmount ?? 0);
      if (delta > 0) {
        const intent = matchIntent(intents, coinId, delta);
        if (intent) { markSeen(seenKey); await applyMatch(env, intent, sig, 1); continue; }
      }
      markSeen(seenKey);
    }
  }
}

export async function runDepositWatcher(env: any): Promise<void> {
  if (!env.DB || !env.KV) return;
  const now = Date.now();
  const coins = await loadDepositConfig(env);
  const coinById = Object.fromEntries(coins.map(c => [c.id, c])) as Record<string, DepositCoinConfig>;

  // expire stale intents
  await env.DB.prepare(
    `UPDATE console_deposits SET status='orphan', updated_at=datetime('now')
     WHERE status IN ('pending','confirming') AND datetime(created_at) < datetime('now', '-1 day')`
  ).run();

  const pendingRows = await env.DB.prepare(
    `SELECT * FROM console_deposits WHERE status IN ('pending','confirming')`
  ).all() as { results?: any[] };
  const intents = pendingRows?.results || [];
  if (!intents.length) return;

  const seen = await loadSeenSet(env);
  let seenDirty = false;
  const markSeen = (k: string) => { seen.add(k); seenDirty = true; };

  // ---- LTC / DOGE via SoChain v3 (keyless, no auth) ----
  // ---- LTC / DOGE via SoChain v3 (keyless) ----
  const chainMap: Array<[DepositCoin, string, string]> = [['LTC', SOCHAIN_LTC, 'LTC'], ['DOGE', SOCHAIN_DOGE, 'DOGE']];
  for (const [coinId, base, network] of chainMap) {
    const cfg = coinById[coinId];
    if (!cfg) continue;
    const txs = await fetchSochainTxs(base, network, cfg.address);
    for (const tx of txs) {
      const key = `${coinId}:${tx.txid}`;
      if (seen.has(key)) continue;
      const intent = matchIntent(intents, coinId, tx.value);
      if (!intent) { markSeen(key); continue; }
      // 只在真的匹配時才查一次 confirmations，省呼叫
      const confirmations = await fetchSochainConfirmations(base, network, tx.txid);
      // 先入帳、成功才 markSeen：入帳失敗若也標成看過，這筆交易就永遠不會再被處理。
      try {
        await applyMatch(env, intent, tx.txid, confirmations);
        markSeen(key);
      } catch (e) { console.error('applyMatch failed', e); }
    }
  }

  // ---- SOL native via Solana RPC (finalized = finality ~64 slots) ----
  const solCfg = coinById['SOL'];
  if (solCfg) {
    const sigsRes = await solRpc('getSignaturesForAddress', [solCfg.address, { limit: 10 }]);
    const sigs = Array.isArray(sigsRes) ? sigsRes : [];
    for (const s of sigs) {
      const sig = s?.signature;
      if (!sig) continue;
      if (s?.confirmationStatus !== 'finalized') continue;  // 未 finalized 下輪再看
      const seenKey = `SOL:${sig}`;
      if (seen.has(seenKey)) continue;
      const tx = await solRpc('getTransaction', [sig, { encoding: 'jsonParsed' }]);
      if (!tx || !tx.meta) { markSeen(seenKey); continue; }
      const keys = (tx.transaction?.message?.accountKeys || []).map((k: any) => (typeof k === 'string' ? k : k?.pubkey));
      const mi = keys.indexOf(solCfg.address);
      if (mi >= 0) {
        const delta = (tx.meta.postBalances?.[mi] ?? 0) - (tx.meta.preBalances?.[mi] ?? 0);
        if (delta > 0) {
          const amount = delta / 1e9;
          const intent = matchIntent(intents, 'SOL', amount);
          if (intent) { markSeen(seenKey); await applyMatch(env, intent, sig, 1); continue; }
        }
      }
      markSeen(seenKey);
    }
  }
  // ---- USDT / USDC SPL（同一個 SPL ATA 掃描器，只差 mint）----
  for (const [coinId, mint] of [['USDT_SOL', USDT_SOL_MINT], ['USDC_SOL', USDC_SOL_MINT]] as const) {
    const cfg = coinById[coinId];
    if (!cfg) continue;
    await watchSplToken(env, intents, mint, coinId, cfg, seen, markSeen);
  }
  if (!seenDirty) return;
  await saveSeenSet(env, seen);
}
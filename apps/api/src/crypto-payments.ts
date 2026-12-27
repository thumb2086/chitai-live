// chitai-live Crypto Payments Module
// Handles: Crypto deposits/withdrawals, user balances, exchange rates, spread/markup

import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { jwtVerify } from 'jose';
import type { Env, User } from './auth';

export interface CryptoEnv extends Env {
  DB: D1Database;
  KV: KVNamespace;
}

// ========== Types ==========

interface CryptoTransaction {
  id: number;
  user_id: number;
  type: 'deposit' | 'withdrawal' | 'payment' | 'refund' | 'fee';
  status: 'pending' | 'confirming' | 'confirmed' | 'completed' | 'failed' | 'cancelled' | 'expired';
  coin: 'BTC' | 'LTC' | 'DOGE' | 'SOL' | 'USDT' | 'USDC' | 'ETH';
  amount_crypto: number;
  amount_usd: number;
  usd_rate: number;
  spread_pct: number;
  spread_usd: number;
  network?: string;
  tx_hash?: string;
  address?: string;
  confirmations: number;
  required_confirmations: number;
  fee_crypto: number;
  fee_usd: number;
  provider?: string;
  provider_tx_id?: string;
  metadata?: string;
  completed_at?: string;
  created_at: string;
  updated_at: string;
}

interface ExchangeRate {
  coin: string;
  usd_rate: number;
  spread_pct: number;
  min_deposit_usd: number;
  max_deposit_usd: number;
  min_withdrawal_usd: number;
  max_withdrawal_usd: number;
  withdrawal_fee_usd: number;
  withdrawal_fee_pct: number;
  is_active: number;
  source: string;
  last_updated: string;
  updated_at: string;
}

interface UserBalance {
  user_id: number;
  balance_usd: number;
  locked_usd: number;
  total_deposited_usd: number;
  total_withdrawn_usd: number;
  total_spent_usd: number;
  last_deposit_at?: string;
  last_withdrawal_at?: string;
  updated_at: string;
}

interface DepositAddress {
  id: number;
  user_id: number;
  coin: 'BTC' | 'LTC' | 'DOGE' | 'SOL' | 'USDT' | 'USDC' | 'ETH';
  network: string;
  address: string;
  label?: string;
  is_active: number;
  created_at: string;
}

// ========== Helper Functions ==========

// R31 型別債：D1 .first() 補泛型（表結構對照 migrations/002_crypto_payments.sql）
interface ExchangeRateRow {
  coin: string;
  usd_rate: number;
  spread_pct: number;
  min_deposit_usd: number;
  max_deposit_usd: number;
  min_withdrawal_usd: number;
  max_withdrawal_usd: number;
  withdrawal_fee_usd: number;
  withdrawal_fee_pct: number;
  is_active: number;
  source: string;
  last_updated: string;
  updated_at: string;
}

interface UserBalanceRow {
  user_id: number;
  balance_usd: number;
  locked_usd: number;
  total_deposited_usd: number;
  total_withdrawn_usd: number;
  total_spent_usd: number;
  last_deposit_at: string | null;
  last_withdrawal_at: string | null;
  updated_at: string;
}

async function getExchangeRate(db: D1Database, coin: string) {
  const rate = await db.prepare('SELECT * FROM exchange_rates WHERE coin = ? AND is_active = 1').bind(coin).first<ExchangeRateRow>();
  return rate || null;
}

async function getUserBalance(db: D1Database, userId: number) {
  const balance = await db.prepare('SELECT * FROM user_balances WHERE user_id = ?').bind(userId).first<UserBalanceRow>();
  if (!balance) {
    await db.prepare('INSERT OR IGNORE INTO user_balances (user_id, balance_usd, locked_usd, total_deposited_usd, total_withdrawn_usd, total_spent_usd) VALUES (?, 0, 0, 0, 0, 0)').bind(userId).run();
    return { user_id: userId, balance_usd: 0, locked_usd: 0, total_deposited_usd: 0, total_withdrawn_usd: 0, total_spent_usd: 0, updated_at: new Date().toISOString() };
  }
  return balance;
}

function calculateDepositUsd(coin: string, amountCrypto: number, rate: number): number {
  return amountCrypto * rate;
}

function calculateCryptoFromUsd(coin: string, amountUsd: number, rate: number): number {
  return amountUsd / rate;
}

function calculateSpread(amountUsd: number, spreadPct: number): number {
  return amountUsd * (spreadPct / 100);
}

function calculateTotalCost(amountUsd: number, spreadPct: number): { totalUsd: number; spreadUsd: number } {
  const spreadUsd = calculateSpread(amountUsd, spreadPct);
  return { totalUsd: amountUsd + spreadUsd, spreadUsd };
}

// ========== Auth Middleware ==========

const authMiddleware = async (c: any, next: any) => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader?.startsWith('Bearer ')) return c.json({ ok: false, error: 'Unauthorized' }, 401);
  const token = authHeader.slice(7);
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(c.env.JWT_SECRET), {
      algorithms: ['HS256'],
      issuer: c.env.JWT_ISSUER,
      audience: c.env.JWT_AUDIENCE,
    });
    const user = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(payload.sub).first();
    if (!user) return c.json({ ok: false, error: 'User not found' }, 404);
    c.set('user', user);
    await next();
  } catch {
    return c.json({ ok: false, error: 'Invalid token' }, 401);
  }
};

// ========== User Routes ==========

// R31 型別債：直寫 bindings 改用 CryptoEnv（同一形狀），並補 Variables
// 讓 c.get('user') 有型別（authMiddleware 設置的 User）。
const cryptoPayments = new Hono<{ Bindings: CryptoEnv; Variables: { user: User } }>();

cryptoPayments.use('*', authMiddleware);

// Exchange Rates
cryptoPayments.get('/exchange/rates', async (c) => {
  const rates = await c.env.DB.prepare('SELECT * FROM exchange_rates WHERE is_active = 1').all();
  return c.json({ ok: true, rates: rates.results });
});

cryptoPayments.get('/exchange/rates/:coin', async (c) => {
  const coin = c.req.param('coin').toUpperCase();
  const rate = await c.env.DB.prepare('SELECT * FROM exchange_rates WHERE coin = ? AND is_active = 1').bind(coin).first();
  if (!rate) return c.json({ ok: false, error: 'Rate not found' }, 404);
  return c.json({ ok: true, rate });
});

// User Balance
cryptoPayments.get('/balance', async (c) => {
  const user = c.get('user');
  const balance = await c.env.DB.prepare('SELECT * FROM user_balances WHERE user_id = ?').bind(user.id).first<UserBalanceRow>();
  if (!balance) {
    await c.env.DB.prepare('INSERT OR IGNORE INTO user_balances (user_id, balance_usd, locked_usd, total_deposited_usd, total_withdrawn_usd, total_spent_usd) VALUES (?, 0, 0, 0, 0, 0)').bind(user.id).run();
    return c.json({ ok: true, balance: { balance_usd: 0, locked_usd: 0, available_usd: 0 } });
  }
  const available = balance.balance_usd - balance.locked_usd;
  return c.json({ ok: true, balance: { ...balance, available_usd: available } });
});

// Deposit Addresses
cryptoPayments.get('/deposit/addresses', async (c) => {
  const user = c.get('user');
  const addresses = await c.env.DB.prepare('SELECT * FROM user_deposit_addresses WHERE user_id = ? AND is_active = 1').bind(user.id).all();
  return c.json({ ok: true, addresses: addresses.results });
});

cryptoPayments.post('/deposit/addresses', async (c) => {
  const user = c.get('user');
  const body = await c.req.json();
  const { coin, network, label } = body;
  
  if (!['BTC', 'LTC', 'DOGE', 'SOL', 'USDT', 'USDC', 'ETH'].includes(coin)) {
    return c.json({ ok: false, error: 'Invalid coin' }, 400);
  }
  
  const existing = await c.env.DB.prepare('SELECT * FROM user_deposit_addresses WHERE user_id = ? AND coin = ? AND network = ? AND is_active = 1')
    .bind(user.id, coin, network).first();
  if (existing) return c.json({ ok: true, address: existing });
  
  const address = `DEPOSIT_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  
  await c.env.DB.prepare(
    'INSERT INTO user_deposit_addresses (user_id, coin, network, address, label, is_active) VALUES (?, ?, ?, ?, ?, 1)'
  ).bind(user.id, coin, network, address, label || null).run();
  
  return c.json({ ok: true, address: { coin, network, address, label } }, 201);
});

// Crypto Deposits
cryptoPayments.get('/deposits', async (c) => {
  const user = c.get('user');
  const { status, coin, limit = '50', offset = '0' } = c.req.query();
  
  let query = 'SELECT * FROM crypto_transactions WHERE user_id = ? AND type = ?';
  const params: any[] = [user.id, 'deposit'];
  
  if (status) params.push(status);
  if (coin) params.push(coin.toUpperCase());
  
  const lim = Math.min(parseInt(limit) || 50, 100);
  const off = parseInt(offset) || 0;
  
  query += ` ${status ? 'AND status = ?' : ''} ${coin ? 'AND coin = ?' : ''} ORDER BY created_at DESC LIMIT ? OFFSET ?`;
  params.push(lim, off);
  
  const result = await c.env.DB.prepare(query).bind(...params).all();
  return c.json({ ok: true, deposits: result.results });
});

cryptoPayments.post('/deposits/estimate', async (c) => {
  const body = await c.req.json();
  const { coin, amount_usd, amount_crypto } = body;
  
  if (!amount_usd && !amount_crypto) {
    return c.json({ ok: false, error: 'Either amount_usd or amount_crypto required' }, 400);
  }
  
  const rateData = await getExchangeRate(c.env.DB, coin);
  if (!rateData) return c.json({ ok: false, error: 'Rate not available for this coin' }, 400);
  
  if (amount_usd) {
    const cryptoAmount = amount_usd / rateData.usd_rate;
    const spread = amount_usd * (rateData.spread_pct / 100);
    return c.json({ ok: true, coin, amount_usd, amount_crypto: cryptoAmount, spread_usd: spread, rate: rateData.usd_rate, spread_pct: rateData.spread_pct });
  } else {
    const usdAmount = amount_crypto * rateData.usd_rate;
    const spread = usdAmount * (rateData.spread_pct / 100);
    return c.json({ ok: true, coin, amount_crypto, amount_usd: usdAmount, spread_usd: spread, rate: rateData.usd_rate, spread_pct: rateData.spread_pct });
  }
});

cryptoPayments.post('/deposits', async (c) => {
  const user = c.get('user');
  const body = await c.req.json();
  const { coin, network, amount_usd, amount_crypto, provider } = body;
  
  if (!amount_usd && !amount_crypto) {
    return c.json({ ok: false, error: 'Either amount_usd or amount_crypto required' }, 400);
  }
  
  const rateData = await getExchangeRate(c.env.DB, coin);
  if (!rateData) return c.json({ ok: false, error: 'Rate not available for this coin' }, 400);
  
  let amountUsd: number;
  let amountCrypto: number;
  
  if (amount_usd) {
    amountUsd = amount_usd;
    amountCrypto = amount_usd / rateData.usd_rate;
  } else {
    amountCrypto = amount_crypto!;
    amountUsd = amount_crypto! * rateData.usd_rate;
  }
  
  if (amountUsd < rateData.min_deposit_usd || amountUsd > rateData.max_deposit_usd) {
    return c.json({ ok: false, error: `Amount must be between $${rateData.min_deposit_usd} and $${rateData.max_deposit_usd}` }, 400);
  }
  
  const spreadUsd = amountUsd * (rateData.spread_pct / 100);
  const totalUsd = amountUsd + spreadUsd;
  
  const amountCryptoFinal = amountCrypto;
  const txResult = await c.env.DB.prepare(
    `INSERT INTO crypto_transactions (user_id, type, status, coin, amount_crypto, amount_usd, usd_rate, spread_pct, spread_usd, network, provider)
     VALUES (?, 'deposit', 'pending', ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING id`
  ).bind(user.id, coin, amountCryptoFinal, amountUsd, rateData.usd_rate, rateData.spread_pct, spreadUsd, network, provider || 'internal').first();
  
  const txId = txResult?.id;
  
  const address = `DEPOSIT_${txId}_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  
  await c.env.DB.prepare('UPDATE crypto_transactions SET address = ? WHERE id = ?').bind(address, txId).run();
  
  return c.json({
    ok: true,
    transaction_id: txId,
    coin,
    network,
    amount_crypto: amountCryptoFinal,
    amount_usd: amountUsd,
    spread_usd: spreadUsd,
    total_usd: totalUsd,
    address,
    qr_code: `${coin}:${address}?amount=${amountCryptoFinal}`,
    expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
  }, 201);
});

// Withdrawals
cryptoPayments.get('/withdrawals', async (c) => {
  const user = c.get('user');
  const { status, coin, limit = '50', offset = '0' } = c.req.query();
  
  let query = 'SELECT * FROM crypto_transactions WHERE user_id = ? AND type = ?';
  const params: any[] = [user.id, 'withdrawal'];
  
  if (status) params.push(status);
  if (coin) params.push(coin.toUpperCase());
  
  const lim = Math.min(parseInt(limit) || 50, 100);
  const off = parseInt(offset) || 0;
  
  query += ` ${status ? 'AND status = ?' : ''} ${coin ? 'AND coin = ?' : ''} ORDER BY created_at DESC LIMIT ? OFFSET ?`;
  params.push(lim, off);
  
  const result = await c.env.DB.prepare(query).bind(...params).all();
  return c.json({ ok: true, withdrawals: result.results });
});

cryptoPayments.post('/withdrawals/estimate', async (c) => {
  const body = await c.req.json();
  const { coin, network, amount_usd } = body;
  
  const rateData = await getExchangeRate(c.env.DB, coin);
  if (!rateData) return c.json({ ok: false, error: 'Rate not available' }, 400);
  
  if (amount_usd < rateData.min_withdrawal_usd || amount_usd > rateData.max_withdrawal_usd) {
    return c.json({ ok: false, error: `Amount must be between $${rateData.min_withdrawal_usd} and $${rateData.max_withdrawal_usd}` }, 400);
  }
  
  const feeUsd = rateData.withdrawal_fee_usd + (amount_usd * rateData.withdrawal_fee_pct / 100);
  const totalUsd = amount_usd + feeUsd;
  const amountCrypto = amount_usd / rateData.usd_rate;
  const feeCrypto = feeUsd / rateData.usd_rate;
  
  return c.json({ ok: true, coin, network, amount_usd, fee_usd: feeUsd, total_usd: totalUsd, amount_crypto: amountCrypto, fee_crypto: feeCrypto, rate: rateData.usd_rate });
});

cryptoPayments.post('/withdrawals', async (c) => {
  const user = c.get('user');
  const body = await c.req.json();
  const { coin, network, amount_usd, address, tag, provider } = body;
  
  const rateData = await getExchangeRate(c.env.DB, coin);
  if (!rateData) return c.json({ ok: false, error: 'Rate not available' }, 400);
  
  if (amount_usd < rateData.min_withdrawal_usd || amount_usd > rateData.max_withdrawal_usd) {
    return c.json({ ok: false, error: `Amount must be between $${rateData.min_withdrawal_usd} and $${rateData.max_withdrawal_usd}` }, 400);
  }
  
  const feeUsd = rateData.withdrawal_fee_usd + (amount_usd * rateData.withdrawal_fee_pct / 100);
  const totalUsd = amount_usd + feeUsd;
  
  const balance = await c.env.DB.prepare('SELECT balance_usd, locked_usd FROM user_balances WHERE user_id = ?').bind(user.id).first<{ balance_usd: number; locked_usd: number }>();
  const available = (balance?.balance_usd || 0) - (balance?.locked_usd || 0);
  
  if (available < totalUsd) {
    return c.json({ ok: false, error: 'Insufficient balance', available }, 400);
  }
  
  const amountCrypto = amount_usd / rateData.usd_rate;
  const feeCrypto = feeUsd / rateData.usd_rate;
  
  const txResult = await c.env.DB.prepare(
    `INSERT INTO crypto_transactions (user_id, type, status, coin, network, amount_crypto, amount_usd, usd_rate, spread_pct, spread_usd, address, fee_crypto, fee_usd, provider)
     VALUES (?, 'withdrawal', 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING id`
  ).bind(user.id, coin, network, amountCrypto, amount_usd, rateData.usd_rate, 0, 0, address, feeCrypto, feeUsd, provider || 'internal').first();
  
  const txId = txResult?.id;
  
  // 只鎖一次：兩個 UPDATE 疊加會把 locked_usd 加兩倍，可用餘額被多扣一倍。
  await c.env.DB.prepare('UPDATE user_balances SET balance_usd = balance_usd - ?, locked_usd = locked_usd + ? WHERE user_id = ?').bind(totalUsd, totalUsd, user.id).run();
  
  return c.json({ ok: true, transaction_id: txId, status: 'pending', estimated_completion: new Date(Date.now() + 30 * 60 * 1000).toISOString() }, 201);
});

// Payment (Spend Balance)
cryptoPayments.post('/pay', async (c) => {
  const user = c.get('user');
  const body = await c.req.json();
  const { amount_usd, description, metadata } = body;
  
  const balance = await c.env.DB.prepare('SELECT balance_usd, locked_usd FROM user_balances WHERE user_id = ?').bind(user.id).first<{ balance_usd: number; locked_usd: number }>();
  const available = (balance?.balance_usd || 0) - (balance?.locked_usd || 0);
  
  if (available < amount_usd) {
    return c.json({ ok: false, error: 'Insufficient balance', available }, 400);
  }
  
  // 先寫交易紀錄，成功後才扣餘額（扣款必須是最後一步）：
  // 原本先扣再插入，一旦插入失敗（coin CHECK、amount_crypto NOT NULL）錢就憑空消失。
  const tx = await c.env.DB.prepare(
    `INSERT INTO crypto_transactions (user_id, type, status, coin, amount_crypto, amount_usd, usd_rate, spread_pct, spread_usd, metadata)
     VALUES (?, 'payment', 'completed', 'USD', ?, ?, 1, 0, 0, ?)
     RETURNING id`
  ).bind(user.id, amount_usd, amount_usd, JSON.stringify({ description, metadata })).first();

  // 條件式扣款：並發時不會把餘額扣成負數。
  const upd = await c.env.DB.prepare(
    'UPDATE user_balances SET balance_usd = balance_usd - ?, total_spent_usd = total_spent_usd + ? WHERE user_id = ? AND balance_usd - locked_usd >= ?'
  ).bind(amount_usd, amount_usd, user.id, amount_usd).run();

  if (!upd.meta || upd.meta.changes === 0) {
    await c.env.DB.prepare("UPDATE crypto_transactions SET status='cancelled' WHERE id = ?").bind(tx?.id).run();
    return c.json({ ok: false, error: 'Insufficient balance' }, 400);
  }

  return c.json({ ok: true, message: 'Payment successful', amount_usd, transaction_id: tx?.id });
});

// ========== Admin Routes ==========

const adminAuthMiddleware = async (c: any, next: any) => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader?.startsWith('Bearer ')) return c.json({ ok: false, error: 'Unauthorized' }, 401);
  const token = authHeader.slice(7);
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(c.env.JWT_SECRET), {
      algorithms: ['HS256'],
      issuer: c.env.JWT_ISSUER,
      audience: c.env.JWT_AUDIENCE,
    });
    const user = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(payload.sub).first();
    if (!user || user.role !== 'admin') return c.json({ ok: false, error: 'Admin only' }, 403);
    c.set('user', user);
    await next();
  } catch {
    return c.json({ ok: false, error: 'Invalid token' }, 401);
  }
};

const adminCrypto = new Hono<{ Bindings: CryptoEnv }>();
adminCrypto.use('*', adminAuthMiddleware);

adminCrypto.get('/providers', async (c) => {
  const providers = await c.env.DB.prepare('SELECT * FROM payment_providers').all();
  return c.json({ ok: true, providers: providers.results });
});

adminCrypto.put('/providers/:id', async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const updates: string[] = [];
  const params: any[] = [];
  
  if (body.name !== undefined) { updates.push('name = ?'); params.push(body.name); }
  if (body.is_active !== undefined) { updates.push('is_active = ?'); params.push(body.is_active); }
  if (body.supported_coins !== undefined) { updates.push('supported_coins = ?'); params.push(JSON.stringify(body.supported_coins)); }
  if (body.fee_pct !== undefined) { updates.push('fee_pct = ?'); params.push(body.fee_pct); }
  if (body.fee_fixed_usd !== undefined) { updates.push('fee_fixed_usd = ?'); params.push(body.fee_fixed_usd); }
  if (body.api_config !== undefined) { updates.push('api_config = ?'); params.push(JSON.stringify(body.api_config)); }
  
  updates.push('updated_at = datetime("now")');
  params.push(id);
  
  await c.env.DB.prepare(`UPDATE payment_providers SET ${updates.join(', ')} WHERE id = ?`).bind(...params).run();
  return c.json({ ok: true, message: 'Provider updated' });
});

// Spread config
const spreadConfig = new Hono<{ Bindings: CryptoEnv }>();
spreadConfig.use('*', adminAuthMiddleware);

spreadConfig.get('/config', async (c) => {
  const config = await c.env.DB.prepare('SELECT * FROM spread_config WHERE id = 1').first();
  return c.json({ ok: true, config });
});

spreadConfig.put('/config', async (c) => {
  const body = await c.req.json();
  const updates: string[] = [];
  const params: any[] = [];
  
  if (body.default_spread_pct !== undefined) { updates.push('default_spread_pct = ?'); params.push(body.default_spread_pct); }
  if (body.min_spread_pct !== undefined) { updates.push('min_spread_pct = ?'); params.push(body.min_spread_pct); }
  if (body.max_spread_pct !== undefined) { updates.push('max_spread_pct = ?'); params.push(body.max_spread_pct); }
  if (body.free_model_surcharge_pct !== undefined) { updates.push('free_model_surcharge_pct = ?'); params.push(body.free_model_surcharge_pct); }
  if (body.vip_spread_discount_pct !== undefined) { updates.push('vip_spread_discount_pct = ?'); params.push(body.vip_spread_discount_pct); }
  if (body.volume_discount_thresholds !== undefined) { updates.push('volume_discount_thresholds = ?'); params.push(JSON.stringify(body.volume_discount_thresholds)); }
  
  updates.push('updated_at = datetime("now")');
  
  await c.env.DB.prepare(`UPDATE spread_config SET ${updates.join(', ')} WHERE id = 1`).bind(...params).run();
  return c.json({ ok: true, message: 'Spread config updated' });
});

// Mount routes
export function registerCryptoRoutes(app: Hono<{ Bindings: CryptoEnv }>) {
  app.route('/api/v1/crypto', cryptoPayments);
  app.route('/api/v1/admin/crypto', adminCrypto);
  app.route('/api/v1/admin/spread', spreadConfig);
}
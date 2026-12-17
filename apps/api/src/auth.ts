// Auth Middleware - Extracted for reuse across modules

import { Hono } from 'hono';
import { SignJWT, jwtVerify } from 'jose';

export interface Env {
  DB: D1Database;
  KV: KVNamespace;
  JWT_SECRET: string;
  ENVIRONMENT: string;
  JWT_ISSUER: string;
  JWT_AUDIENCE: string;
}

export interface User {
  id: number;
  email: string;
  password_hash: string;
  name: string;
  role: string;
  credits: number;
  avatar?: string;
  created_at: string;
  updated_at: string;
}

type JWTPayload = {
  sub: string;
  email: string;
  role: string;
  iat: number;
  exp: number;
  iss: string;
  aud: string;
};

const JWT_ALG = 'HS256';
const TOKEN_EXPIRY = 7 * 24 * 60 * 60; // 7 days
const REFRESH_EXPIRY = 30 * 24 * 60 * 60; // 30 days

export async function hashPassword(password: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(password);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  const hashed = await hashPassword(password);
  return hashed === hash;
}

export async function createJWT(user: User, env: Env): Promise<string> {
  const secret = new TextEncoder().encode(env.JWT_SECRET);
  const now = Math.floor(Date.now() / 1000);
  
  return new SignJWT({
    sub: user.id.toString(),
    email: user.email,
    role: user.role,
  })
    .setProtectedHeader({ alg: JWT_ALG })
    .setIssuedAt(now)
    .setIssuer(env.JWT_ISSUER)
    .setAudience(env.JWT_AUDIENCE)
    .setExpirationTime(now + TOKEN_EXPIRY)
    .sign(secret);
}

export async function verifyJWT(token: string, env: Env): Promise<JWTPayload | null> {
  try {
    const secret = new TextEncoder().encode(env.JWT_SECRET);
    const { payload } = await jwtVerify(token, secret, {
      algorithms: [JWT_ALG],
      issuer: env.JWT_ISSUER,
      audience: env.JWT_AUDIENCE,
    });
    return payload as unknown as JWTPayload;
  } catch {
    return null;
  }
}

export async function getUserFromToken(authHeader: string | undefined, env: Env): Promise<User | null> {
  if (!authHeader?.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7);
  const payload = await verifyJWT(token, env);
  if (!payload) return null;
  
  const user = await env.DB.prepare(
    'SELECT * FROM users WHERE id = ?'
  ).bind(payload.sub).first<User>();
  
  return user || null;
}

export const authMiddleware = async (c: any, next: any) => {
  const authHeader = c.req.header('Authorization');
  const user = await getUserFromToken(authHeader, c.env);
  if (!user) {
    return c.json({ success: false, error: 'Unauthorized' }, 401);
  }
  c.set('user', user);
  await next();
};
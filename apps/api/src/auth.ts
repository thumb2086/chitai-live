// 共用型別（Env / User）。
//
// ★ 2026-12-18 稽核修正：這裡原本還有一份執行期實作（hashPassword、
//   verifyPassword、createJWT、verifyJWT、getUserFromToken、authMiddleware），
//   但沒有任何地方使用它 —— apps/api/src/index.ts 自己有一份，而且那份是
//   PBKDF2 + 明確 algorithms:['HS256']，這份卻是無鹽 SHA-256。
//   兩份並存最危險的地方是「看起來一樣、其實不一樣」：誰 import 到哪份，
//   密碼雜湊的強度就不同。所以刪掉重複實作，只留型別。
//   （chat-completion.ts 與 crypto-payments.ts 只 import type { Env }。）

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
  username?: string | null;
  role: string;
  credits: number;
  avatar?: string | null;
  created_at: string;
  updated_at: string;
}

export type JWTPayload = {
  sub: string;
  email: string;
  role: string;
  iat: number;
  exp: number;
  iss: string;
  aud: string;
};

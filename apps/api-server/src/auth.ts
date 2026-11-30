import { execFileSync } from 'node:child_process';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

export const SESSION_COOKIE_NAME = 'ai_reimb_session';
export const SESSION_TTL_SECONDS = 12 * 3600; // 12 小时

export interface AuthSession {
  sessionId?: string;
  authType: 'dingtalk' | 'password';
  username?: string;
  employeeId?: string;
  dingtalkUserId?: string;
  displayName?: string;
  isAdmin: boolean;
  exp: number; // unix epoch seconds
}

export function generateSessionId(): string {
  return `SID-${randomUUID()}`;
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * 派生稳定的 HMAC 会话签名密钥（不打印、不落盘）。
 */
export function deriveSessionSecret(seeds: Array<string | undefined>): string {
  const material = seeds.filter(Boolean).join('|') || 'ai-reimbursement-local-ephemeral';
  return createHash('sha256').update(`ai-reimb-session-v1:${material}`).digest('hex');
}

export function signSessionToken(session: AuthSession, secret: string): string {
  const payloadB64 = Buffer.from(JSON.stringify(session), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sig}`;
}

export function verifySessionToken(
  token: string | undefined | null,
  secret: string
): AuthSession | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts;
  if (!payloadB64 || !sig) return null;

  const expectedSig = createHmac('sha256', secret).update(payloadB64).digest('base64url');
  if (!constantTimeEquals(sig, expectedSig)) return null;

  try {
    const parsed = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8')
    ) as AuthSession;
    if (!parsed || typeof parsed.exp !== 'number') return null;
    if (parsed.exp <= Math.floor(Date.now() / 1000)) return null;
    if (parsed.authType !== 'dingtalk' && parsed.authType !== 'password') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export function buildSetSessionCookieHeader(
  token: string,
  maxAgeSeconds = SESSION_TTL_SECONDS,
  options?: { secure?: boolean }
): string {
  const securePart = options?.secure ? '; Secure' : '';
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax${securePart}; Max-Age=${maxAgeSeconds}`;
}

export function buildClearSessionCookieHeader(options?: { secure?: boolean }): string {
  const securePart = options?.secure ? '; Secure' : '';
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax${securePart}; Max-Age=0`;
}

/**
 * 校验 .htpasswd 哈希：
 * - 支持 Linux SHA-512 crypt ($6$salt$hash) via `openssl passwd -6 -salt <salt> -stdin`（密码走 stdin，绝不进入 argv）
 * - 支持 SHA-256 crypt ($5$salt$hash) via `openssl passwd -5 -salt <salt> -stdin`
 * - 支持 Apache APR1 ($apr1$...) via `openssl passwd -apr1 -salt <salt> -stdin`
 * - 支持 Apache {SHA}base64(sha1(pw)) 纯 Node 原生校验
 */
export function verifyHtpasswdHash(password: string, storedHash: string): boolean {
  const hash = storedHash.trim();
  if (!hash) return false;

  // 1. {SHA} 纯 JS 校验
  if (hash.startsWith('{SHA}')) {
    const expected = `{SHA}${createHash('sha1').update(password, 'utf8').digest('base64')}`;
    return constantTimeEquals(expected, hash);
  }

  // 2. $6$ / $5$ / $apr1$ 经 openssl stdin 校验
  const cryptMatch = /^\$(6|5|apr1)\$([^$]+)\$/.exec(hash);
  if (cryptMatch) {
    const algo = cryptMatch[1]!;
    const salt = cryptMatch[2]!;
    const flag = algo === '6' ? '-6' : algo === '5' ? '-5' : '-apr1';
    try {
      const computed = execFileSync(
        'openssl',
        ['passwd', flag, '-salt', salt, '-stdin'],
        {
          input: `${password}\n`,
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
          timeout: 3000,
        }
      ).trim();
      return constantTimeEquals(computed, hash);
    } catch {
      return false;
    }
  }

  return false;
}

export function verifyHtpasswdCredentials(
  htpasswdPath: string,
  username: string,
  password: string
): boolean {
  if (!htpasswdPath || !existsSync(htpasswdPath)) return false;
  const userTrim = username.trim();
  if (!userTrim || !password) return false;

  const lines = readFileSync(htpasswdPath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const u = line.slice(0, idx).trim();
    const h = line.slice(idx + 1).trim();
    if (u === userTrim) {
      return verifyHtpasswdHash(password, h);
    }
  }
  return false;
}

export function parseBasicAuthHeader(
  authHeader: string | undefined
): { username: string; password: string } | null {
  if (!authHeader || !authHeader.startsWith('Basic ')) return null;
  try {
    const decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    if (idx < 0) return null;
    return {
      username: decoded.slice(0, idx),
      password: decoded.slice(idx + 1),
    };
  } catch {
    return null;
  }
}

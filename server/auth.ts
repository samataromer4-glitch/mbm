import type { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import type { AuthUserDTO, RoleKey } from '../src/domain/types.ts';
import { COMPANY_ID, verifyPassword, newId } from './db.ts';

export interface AuthenticatedRequest extends Request {
  authUser?: AuthUserDTO;
  authToken?: string;
  mfaVerified?: boolean;
}

const SESSION_TTL_MS = 12 * 3600_000;

export function hashSessionToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export function verifyConstantTimeToken(provided: string | undefined, expected: string | undefined): boolean {
  if (!provided || !expected) return false;
  const providedDigest = crypto.createHash('sha256').update(provided).digest();
  const expectedDigest = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

export function getClientIp(req: Request): string {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

export interface RateLimitOptions {
  maxAccountAttempts?: number;
  maxIpAttempts?: number;
  windowMs?: number;
  now?: () => number;
}

export class LoginRateLimiter {
  private readonly maxAccountAttempts: number;
  private readonly maxIpAttempts: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly accountAttempts = new Map<string, number[]>();
  private readonly ipAttempts = new Map<string, number[]>();

  constructor(options: RateLimitOptions = {}) {
    this.maxAccountAttempts = options.maxAccountAttempts ?? 5;
    this.maxIpAttempts = options.maxIpAttempts ?? 20;
    this.windowMs = options.windowMs ?? 15 * 60_000;
    this.now = options.now ?? (() => Date.now());
  }

  private prune(bucket: Map<string, number[]>, key: string, currentMs: number): number[] {
    const cutoff = currentMs - this.windowMs;
    const list = (bucket.get(key) ?? []).filter((ts) => ts > cutoff);
    if (list.length === 0) {
      bucket.delete(key);
    } else {
      bucket.set(key, list);
    }
    return list;
  }

  check(ip: string, email?: string): { allowed: boolean; retryAfterSeconds?: number } {
    const currentMs = this.now();
    const normIp = ip.trim() || 'unknown';
    const ipList = this.prune(this.ipAttempts, normIp, currentMs);
    if (ipList.length >= this.maxIpAttempts) {
      const retryMs = Math.max(1000, ipList[0] + this.windowMs - currentMs);
      return { allowed: false, retryAfterSeconds: Math.ceil(retryMs / 1000) };
    }

    if (email) {
      const acctKey = `${normIp}:${email.trim().toLowerCase()}`;
      const acctList = this.prune(this.accountAttempts, acctKey, currentMs);
      if (acctList.length >= this.maxAccountAttempts) {
        const retryMs = Math.max(1000, acctList[0] + this.windowMs - currentMs);
        return { allowed: false, retryAfterSeconds: Math.ceil(retryMs / 1000) };
      }
    }

    return { allowed: true };
  }

  recordFailure(ip: string, email?: string): void {
    const currentMs = this.now();
    const normIp = ip.trim() || 'unknown';
    const ipList = this.prune(this.ipAttempts, normIp, currentMs);
    ipList.push(currentMs);
    this.ipAttempts.set(normIp, ipList);

    if (email) {
      const acctKey = `${normIp}:${email.trim().toLowerCase()}`;
      const acctList = this.prune(this.accountAttempts, acctKey, currentMs);
      acctList.push(currentMs);
      this.accountAttempts.set(acctKey, acctList);
    }
  }

  resetAccount(ip: string, email?: string): void {
    if (!email) return;
    const normIp = ip.trim() || 'unknown';
    const acctKey = `${normIp}:${email.trim().toLowerCase()}`;
    this.accountAttempts.delete(acctKey);
  }
}

export function getAuthUserById(db: DatabaseSync, userId: string): AuthUserDTO | null {
  const userRow = db.prepare(`
    SELECT u.id, u.email, u.full_name, u.phone, u.mfa_enabled, u.customer_id, u.is_active,
           r.id as role_id, r.key as role_key, r.name as role_name
    FROM users u
    JOIN roles r ON r.id = u.role_id
    WHERE u.id = ?
  `).get(userId) as {
    id: string;
    email: string;
    full_name: string;
    phone: string | null;
    mfa_enabled: number;
    customer_id: string | null;
    is_active: number;
    role_id: string;
    role_key: RoleKey;
    role_name: string;
  } | undefined;

  if (!userRow || userRow.is_active !== 1) {
    return null;
  }

  const perms = db.prepare(`
    SELECT p.key
    FROM role_permissions rp
    JOIN permissions p ON p.id = rp.permission_id
    WHERE rp.role_id = ?
  `).all(userRow.role_id) as Array<{ key: string }>;

  const branches = db.prepare(`
    SELECT branch_id FROM user_branch_assignments WHERE user_id = ?
  `).all(userRow.id) as Array<{ branch_id: string }>;

  const terminals = db.prepare(`
    SELECT terminal_id FROM user_terminal_assignments WHERE user_id = ?
  `).all(userRow.id) as Array<{ terminal_id: string }>;

  return {
    id: userRow.id,
    email: userRow.email,
    fullName: userRow.full_name,
    phone: userRow.phone,
    role: userRow.role_key,
    roleName: userRow.role_name,
    permissions: perms.map((p) => p.key),
    branchIds: branches.map((b) => b.branch_id),
    terminalIds: terminals.map((t) => t.terminal_id),
    mfaEnabled: userRow.mfa_enabled === 1 || userRow.role_key === 'owner' || userRow.role_key === 'accountant',
    customerId: userRow.customer_id,
  };
}

export function loginWithCredentials(
  db: DatabaseSync,
  email: string,
  password: string,
  mfaPin?: string,
): { token: string; user: AuthUserDTO; mfaVerified: boolean } | { error: string; mfaRequired?: boolean } {
  const row = db.prepare(`
    SELECT u.id, u.password_hash, u.mfa_enabled, u.mfa_pin_hash, u.is_active, r.key as role_key
    FROM users u
    JOIN roles r ON r.id = u.role_id
    WHERE lower(u.email) = lower(?)
  `).get(email.trim()) as {
    id: string;
    password_hash: string;
    mfa_enabled: number;
    mfa_pin_hash: string | null;
    is_active: number;
    role_key: RoleKey;
  } | undefined;

  if (!row || row.is_active !== 1 || !verifyPassword(password, row.password_hash)) {
    return { error: 'Invalid email or password.' };
  }

  // NOTE: Password + static Secondary Verification PIN are both knowledge factors.
  // True multi-factor authentication (TOTP or WebAuthn) is still required for full MFA.
  const requiresSecondaryPin = row.mfa_enabled === 1 || row.role_key === 'owner' || row.role_key === 'accountant';
  if (requiresSecondaryPin) {
    if (!row.mfa_pin_hash) {
      return { error: 'Secondary PIN verification is required, but no Secondary Verification PIN is configured for this account.', mfaRequired: true };
    }
    if (!mfaPin || !mfaPin.trim()) {
      return { error: 'Secondary Verification PIN is required for this privileged role.', mfaRequired: true };
    }
    if (!verifyPassword(mfaPin.trim(), row.mfa_pin_hash)) {
      return { error: 'Invalid Secondary Verification PIN.', mfaRequired: true };
    }
  }

  const user = getAuthUserById(db, row.id);
  if (!user) {
    return { error: 'Account is inactive.' };
  }

  const mfaVerified = true;
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashSessionToken(rawToken);
  const now = new Date();
  const expires = new Date(now.getTime() + SESSION_TTL_MS).toISOString();

  db.prepare(`DELETE FROM auth_sessions WHERE expires_at <= ?`).run(now.toISOString());

  db.prepare(`
    INSERT INTO auth_sessions (token, user_id, mfa_verified, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(tokenHash, user.id, mfaVerified ? 1 : 0, expires, now.toISOString());

  db.prepare(`
    INSERT INTO audit_logs (id, company_id, actor_id, actor_name, action, record_type, record_id, after_json, created_at)
    VALUES (?, ?, ?, ?, 'USER_LOGIN', 'user', ?, ?, ?)
  `).run(newId(), COMPANY_ID, user.id, user.fullName, user.id, JSON.stringify({ role: user.role, mfaVerified }), now.toISOString());

  return { token: rawToken, user, mfaVerified };
}

export function invalidateSession(db: DatabaseSync, rawToken: string): void {
  const tokenHash = hashSessionToken(rawToken);
  db.prepare(`DELETE FROM auth_sessions WHERE token = ?`).run(tokenHash);
}

export function resolveSessionFromRequest(db: DatabaseSync, req: AuthenticatedRequest): AuthUserDTO | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return null;
  }
  const rawToken = header.slice(7).trim();
  if (!rawToken) return null;

  const tokenHash = hashSessionToken(rawToken);
  const sess = db.prepare(`
    SELECT user_id, mfa_verified, expires_at
    FROM auth_sessions
    WHERE token = ?
  `).get(tokenHash) as { user_id: string; mfa_verified: number; expires_at: string } | undefined;

  if (!sess) return null;
  if (new Date(sess.expires_at).getTime() <= Date.now()) {
    db.prepare('DELETE FROM auth_sessions WHERE token = ?').run(tokenHash);
    return null;
  }

  const user = getAuthUserById(db, sess.user_id);
  if (!user) return null;
  req.authUser = user;
  req.authToken = rawToken;
  req.mfaVerified = sess.mfa_verified === 1;
  return user;
}

export function attachAuthMiddleware(db: DatabaseSync) {
  return (req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
    resolveSessionFromRequest(db, req);
    next();
  };
}

export function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!req.authUser) {
    res.status(401).json({ code: 'UNAUTHORIZED', message: 'Authentication required.' });
    return;
  }
  if (req.authUser.mfaEnabled && !req.mfaVerified) {
    res.status(403).json({ code: 'MFA_REQUIRED', message: 'Secondary Verification PIN is required.' });
    return;
  }
  next();
}

export function requirePermission(permission: string) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!req.authUser) {
      res.status(401).json({ code: 'UNAUTHORIZED', message: 'Authentication required.' });
      return;
    }
    if (req.authUser.mfaEnabled && !req.mfaVerified) {
      res.status(403).json({ code: 'MFA_REQUIRED', message: 'Secondary Verification PIN is required.' });
      return;
    }
    if (req.authUser.role === 'customer') {
      res.status(403).json({ code: 'FORBIDDEN', message: 'Staff role required.' });
      return;
    }
    if (!req.authUser.permissions.includes(permission)) {
      res.status(403).json({ code: 'FORBIDDEN', message: `Missing permission: ${permission}` });
      return;
    }
    next();
  };
}

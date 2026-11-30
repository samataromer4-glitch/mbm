import type { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import type { AuthUserDTO, RoleKey } from '../src/domain/types.ts';
import { verifyPassword, newId } from './db.ts';

export interface AuthenticatedRequest extends Request {
  authUser?: AuthUserDTO;
  authToken?: string;
  mfaVerified?: boolean;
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
    mfaEnabled: userRow.mfa_enabled === 1,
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
    SELECT id, password_hash, mfa_enabled, mfa_pin_hash, is_active
    FROM users
    WHERE lower(email) = lower(?)
  `).get(email.trim()) as {
    id: string;
    password_hash: string;
    mfa_enabled: number;
    mfa_pin_hash: string | null;
    is_active: number;
  } | undefined;

  if (!row || row.is_active !== 1 || !verifyPassword(password, row.password_hash)) {
    return { error: 'Invalid email or password.' };
  }

  let mfaVerified = true;
  if (row.mfa_enabled === 1 && row.mfa_pin_hash) {
    if (!mfaPin) {
      return { error: 'MFA verification PIN is required for this privileged role.', mfaRequired: true };
    }
    if (!verifyPassword(mfaPin.trim(), row.mfa_pin_hash)) {
      return { error: 'Invalid MFA verification PIN.', mfaRequired: true };
    }
    mfaVerified = true;
  }

  const user = getAuthUserById(db, row.id);
  if (!user) {
    return { error: 'Account is inactive.' };
  }

  const token = crypto.randomBytes(32).toString('hex');
  const now = new Date();
  const expires = new Date(now.getTime() + 12 * 3600_000).toISOString();

  db.prepare(`
    INSERT INTO auth_sessions (token, user_id, mfa_verified, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(token, user.id, mfaVerified ? 1 : 0, expires, now.toISOString());

  db.prepare(`
    INSERT INTO audit_logs (id, company_id, actor_id, actor_name, action, record_type, record_id, after_json, created_at)
    VALUES (?, 'comp-dhismomart', ?, ?, 'USER_LOGIN', 'user', ?, ?, ?)
  `).run(newId(), user.id, user.fullName, user.id, JSON.stringify({ role: user.role, mfaVerified }), now.toISOString());

  return { token, user, mfaVerified };
}

export function resolveSessionFromRequest(db: DatabaseSync, req: AuthenticatedRequest): AuthUserDTO | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return null;
  }
  const token = header.slice(7).trim();
  if (!token) return null;

  const sess = db.prepare(`
    SELECT user_id, mfa_verified, expires_at
    FROM auth_sessions
    WHERE token = ?
  `).get(token) as { user_id: string; mfa_verified: number; expires_at: string } | undefined;

  if (!sess) return null;
  if (new Date(sess.expires_at).getTime() < Date.now()) {
    db.prepare('DELETE FROM auth_sessions WHERE token = ?').run(token);
    return null;
  }

  const user = getAuthUserById(db, sess.user_id);
  if (!user) return null;
  req.authUser = user;
  req.authToken = token;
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
  next();
}

export function requirePermission(permission: string) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!req.authUser) {
      res.status(401).json({ code: 'UNAUTHORIZED', message: 'Authentication required.' });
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

/**
 * Sign-in by email link, browser sessions and API tokens. The only module (with orgs.ts) that uses system
 * queries, because a token or session must be resolved before anyone knows which organization it belongs to.
 * Secrets are returned to the caller once and stored only as hashes.
 */
import type { Db } from './db.js';
import { hashSecret, newSecret, uuid } from './crypto.js';

export const LOGIN_TTL_MS = 15 * 60_000;
export const SESSION_TTL_MS = 30 * 86_400_000;
/** A session not used for this long ends, even before SESSION_TTL_MS. */
export const SESSION_IDLE_MS = 7 * 86_400_000;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/;

export function normalizeEmail(email: string): string | null {
  const e = email.trim().toLowerCase();
  return EMAIL.test(e) && e.length <= 254 ? e : null;
}

/** Creates a single-use sign-in link token. Returns the secret to put in the emailed link. */
export async function createLoginToken(db: Db, email: string, now = new Date()): Promise<string> {
  const secret = newSecret('mtl_');
  await db.system(async (tx) => {
    await tx.query('delete from login_tokens where expires_at < $1', [now]);
    await tx.query('insert into login_tokens (token_hash, email, expires_at) values ($1, $2, $3)', [hashSecret(secret), email, new Date(now.getTime() + LOGIN_TTL_MS)]);
  });
  return secret;
}

/** Uses a sign-in link: creates the user on first sign-in and returns a new session secret, or null. */
export async function redeemLoginToken(db: Db, secret: string, now = new Date()): Promise<{ session: string; userId: string } | null> {
  return db.system(async (tx) => {
    const rows = await tx.query<{ email: string }>(
      'update login_tokens set used_at = $2 where token_hash = $1 and used_at is null and expires_at > $2 returning email',
      [hashSecret(secret), now],
    );
    if (rows.length === 0) return null;
    const email = rows[0]!.email;
    const existing = await tx.query<{ id: string }>('select id from users where email = $1', [email]);
    const userId = existing[0]?.id ?? uuid();
    if (!existing[0]) await tx.query('insert into users (id, email) values ($1, $2)', [userId, email]);
    const session = newSecret('mts_');
    await tx.query('insert into sessions (token_hash, user_id, expires_at, last_seen_at) values ($1, $2, $3, $4)', [hashSecret(session), userId, new Date(now.getTime() + SESSION_TTL_MS), now]);
    return { session, userId };
  });
}

export interface SessionUser { userId: string; email: string }

export async function sessionUser(db: Db, secret: string, now = new Date()): Promise<SessionUser | null> {
  const rows = await db.system(async (tx) => {
    const hash = hashSecret(secret);
    const found = await tx.query<{ user_id: string; email: string; last_seen_at: Date }>(
      'select s.user_id, u.email, s.last_seen_at from sessions s join users u on u.id = s.user_id where s.token_hash = $1 and s.expires_at > $2 and s.last_seen_at > $3',
      [hash, now, new Date(now.getTime() - SESSION_IDLE_MS)],
    );
    // Seen: written at most once an hour, not on every request.
    if (found[0] && now.getTime() - new Date(found[0].last_seen_at).getTime() >= 3_600_000) await tx.query('update sessions set last_seen_at = $2 where token_hash = $1', [hash, now]);
    return found;
  });
  return rows[0] ? { userId: rows[0].user_id, email: rows[0].email } : null;
}

export async function endSession(db: Db, secret: string): Promise<void> {
  await db.system((tx) => tx.query('delete from sessions where token_hash = $1', [hashSecret(secret)]));
}

/** Signs the user out on every device (a lost laptop, a shared computer). Returns how many sessions ended. */
export async function endAllSessions(db: Db, userId: string): Promise<number> {
  return (await db.system((tx) => tx.query('delete from sessions where user_id = $1 returning 1', [userId]))).length;
}

export interface Membership { orgId: string; orgName: string; role: Role; plan: string }
/** auditor: reads like a viewer, plus the full audit log; may have an end date. */
export type Role = 'owner' | 'admin' | 'member' | 'viewer' | 'auditor';

export async function membershipsOf(db: Db, userId: string): Promise<Membership[]> {
  const rows = await db.system((tx) => tx.query<{ org_id: string; name: string; role: Role; plan: string }>(
    // Auditor access past its end date no longer opens the organization.
    'select m.org_id, o.name, m.role, o.plan from memberships m join organizations o on o.id = m.org_id where m.user_id = $1 and (m.access_until is null or m.access_until > now()) order by o.created_at',
    [userId],
  ));
  return rows.map((r) => ({ orgId: r.org_id, orgName: r.name, role: r.role, plan: r.plan }));
}

export const ROLE_RANK: Record<Role, number> = { viewer: 0, auditor: 0, member: 1, admin: 2, owner: 3 };

export interface TokenAuth { orgId: string; projectId: string; tokenId: string; scope: 'read' | 'write' }

/** Resolves an API token (Authorization: Bearer bck_...) to its organization and project. */
export async function authenticateApiToken(db: Db, secret: string, now = new Date()): Promise<TokenAuth | null> {
  if (!/^bck_[0-9A-Za-z]{43}$/.test(secret)) return null;
  // A read per request; "last used" is written at most once a minute per token, not on every call.
  const rows = await db.system(async (tx) => {
    const found = await tx.query<{ id: string; org_id: string; project_id: string; scope: 'read' | 'write'; last_used_at: Date | null }>(
      'select id, org_id, project_id, scope, last_used_at from api_tokens where token_hash = $1 and revoked_at is null', [hashSecret(secret)]);
    const t = found[0];
    if (t && (!t.last_used_at || now.getTime() - new Date(t.last_used_at).getTime() >= 60_000)) await tx.query('update api_tokens set last_used_at = $2 where id = $1', [t.id, now]);
    return found;
  });
  return rows[0] ? { orgId: rows[0].org_id, projectId: rows[0].project_id, tokenId: rows[0].id, scope: rows[0].scope } : null;
}

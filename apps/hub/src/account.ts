/**
 * A person's account, whatever organizations they are in: what happens after every sign-in (known devices, the
 * new-device email, the security history, the audit log of each organization), their sessions and linked
 * identities. System queries only: these rows belong to a person, not to an organization.
 */
import type { Db } from './db.js';
import { hashSecret } from './crypto.js';
import { membershipsOf, type SignInMethod } from './auth.js';
import { audit } from './orgs.js';
import type { Mailer } from './mail.js';
import type { Logger } from './log.js';

export const METHOD_LABEL: Record<SignInMethod, string> = { email: 'Email link', google: 'Google', microsoft: 'Microsoft', passkey: 'Passkey', sso: 'Single sign-on' };

/** "Firefox on Windows" from a User-Agent: enough for a person to recognise a device, nothing more is kept. */
export function describeAgent(ua: string | null | undefined): string {
  if (!ua) return 'Unknown browser';
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'A browser';
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux/.test(ua) ? 'Linux' : 'an unknown system';
  return `${browser} on ${os}`;
}

export async function securityEvent(db: Db, userId: string, action: string, detail: Record<string, unknown> = {}, now = new Date()): Promise<void> {
  await db.system((tx) => tx.query('insert into security_events (user_id, action, detail, at) values ($1, $2, $3, $4)', [userId, action, JSON.stringify(detail), now]));
}

/** Writes the same entry to the audit log of every organization the user belongs to. */
export async function auditEveryOrg(db: Db, userId: string, action: string, detail: Record<string, unknown> = {}): Promise<void> {
  for (const m of await membershipsOf(db, userId)) {
    await db.tenant(m.orgId, (tx) => audit(tx, m.orgId, { type: 'user', id: userId }, action, userId, detail), userId);
  }
}

export interface SignInContext { db: Db; mailer: Mailer; log: Logger; baseUrl: string }

/**
 * After a session opens: remember the device, record the sign-in for the person and in each organization's audit
 * log, and email the person when it is a device they have not signed in from before (not on their very first).
 */
export async function afterSignIn(ctx: SignInContext, userId: string, o: { method: SignInMethod; deviceHash: string; userAgent: string | null; created?: boolean }, now: Date): Promise<{ newDevice: boolean }> {
  const { db } = ctx;
  const { email, known, total } = await db.system(async (tx) => {
    const [u] = await tx.query<{ email: string }>('select email from users where id = $1', [userId]);
    const [k] = await tx.query<{ n: number; known: boolean }>('select count(*)::int as n, bool_or(device_hash = $2) as known from known_devices where user_id = $1', [userId, o.deviceHash]);
    await tx.query('insert into known_devices (user_id, device_hash, first_seen_at, last_seen_at) values ($1, $2, $3, $3) on conflict (user_id, device_hash) do update set last_seen_at = excluded.last_seen_at', [userId, o.deviceHash, now]);
    return { email: u!.email, known: Boolean(k?.known), total: k?.n ?? 0 };
  });
  const newDevice = !known && total > 0;
  await securityEvent(db, userId, 'signed_in', { method: o.method, device: describeAgent(o.userAgent), newDevice }, now);
  await auditEveryOrg(db, userId, 'member.signed_in', { method: o.method, newDevice });
  if (newDevice) {
    try {
      await ctx.mailer.send({
        to: email,
        subject: 'New sign-in to your Billconcile account',
        text: `Someone signed in to Billconcile as ${email} from a device you have not used before.\n\n`
          + `When: ${now.toISOString().replace('T', ' ').slice(0, 16)} UTC\nHow: ${METHOD_LABEL[o.method]}\nDevice: ${describeAgent(o.userAgent)}\n\n`
          + `If this was you, there is nothing to do. If it was not, end that session (or every session) now:\n${ctx.baseUrl}/account\n`,
      });
    } catch (err) {
      // The sign-in stands: an email provider outage must not lock people out.
      ctx.log.warn('new-device email failed', { error: (err as Error).name });
    }
  }
  return { newDevice };
}

export interface SessionRow { id: string; method: SignInMethod; created_at: Date; last_seen_at: Date; user_agent: string | null; current: boolean }

export async function listSessions(db: Db, userId: string, currentSecret: string | null, now: Date, idleMs: number): Promise<SessionRow[]> {
  return db.system((tx) => tx.query<SessionRow>(
    'select id, method, created_at, last_seen_at, user_agent, token_hash = $2 as current from sessions where user_id = $1 and expires_at > $3 and last_seen_at > $4 order by (token_hash = $2) desc, last_seen_at desc',
    [userId, currentSecret ? hashSecret(currentSecret) : '', now, new Date(now.getTime() - idleMs)]));
}

/** Ends one of the user's own sessions by its id. True when there was one. */
export async function endSessionById(db: Db, userId: string, id: string): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/.test(id)) return false;
  return (await db.system((tx) => tx.query('delete from sessions where id = $1 and user_id = $2 returning 1', [id, userId]))).length > 0;
}

export async function securityHistory(db: Db, userId: string, limit = 30): Promise<{ action: string; detail: Record<string, unknown>; at: Date }[]> {
  return db.system((tx) => tx.query('select action, detail, at from security_events where user_id = $1 order by id desc limit $2', [userId, limit]));
}

// ---------------------------------------------------------------- linked identities

export type IdentityProvider = 'google' | 'microsoft' | 'sso';
export interface IdentityRow { provider: IdentityProvider; subject: string; email: string | null; created_at: Date; last_used_at: Date | null }

export async function listIdentities(db: Db, userId: string): Promise<IdentityRow[]> {
  return db.system((tx) => tx.query<IdentityRow>('select provider, subject, email, created_at, last_used_at from user_identities where user_id = $1 order by created_at', [userId]));
}

export async function identityOwner(db: Db, provider: IdentityProvider, subject: string, now: Date): Promise<string | null> {
  const [row] = await db.system((tx) => tx.query<{ user_id: string }>('update user_identities set last_used_at = $3 where provider = $1 and subject = $2 returning user_id', [provider, subject, now]));
  return row?.user_id ?? null;
}

/** Links an identity to a user. Refuses one already linked to someone else. */
export async function linkIdentity(db: Db, userId: string, provider: IdentityProvider, subject: string, email: string | null, now: Date): Promise<void> {
  const [row] = await db.system(async (tx) => {
    await tx.query('insert into user_identities (provider, subject, user_id, email, created_at, last_used_at) values ($1, $2, $3, $4, $5, $5) on conflict (provider, subject) do nothing', [provider, subject, userId, email, now]);
    return tx.query<{ user_id: string }>('select user_id from user_identities where provider = $1 and subject = $2', [provider, subject]);
  });
  if (row?.user_id !== userId) throw new IdentityTakenError();
}

export class IdentityTakenError extends Error {
  constructor() { super('That account is already linked to another Billconcile user'); }
}

export async function unlinkIdentity(db: Db, userId: string, provider: IdentityProvider, subject: string): Promise<boolean> {
  return (await db.system((tx) => tx.query('delete from user_identities where user_id = $1 and provider = $2 and subject = $3 returning 1', [userId, provider, subject]))).length > 0;
}

/** Deleting an account would leave an organization without an owner: it must be deleted, or get another owner, first. */
export class SoleOwnerError extends Error {
  constructor(readonly orgNames: string[]) {
    super(`You are the only owner of ${orgNames.join(', ')}. Make someone else an owner there, or delete the organization, before deleting your account.`);
  }
}

/**
 * Deletes a person's account for good (a data-subject erasure request they can make themselves): their user row
 * and, with it, their memberships, sessions, passkeys, linked identities, known devices and security history; and
 * any sign-in links still addressed to their email. What they did inside organizations stays, without them: statuses,
 * comments and sign-offs keep their text with the author cleared, and the audit log keeps its entries (it is
 * append-only and hash-chained) under the account's random id, which no longer leads to an email address.
 * Refused while they are the only owner of an organization (SoleOwnerError).
 */
export async function deleteAccount(db: Db, userId: string): Promise<{ organizationsLeft: number }> {
  const memberships = await membershipsOf(db, userId);
  const soleOwned = await db.system((tx) => tx.query<{ name: string }>(
    `select o.name from memberships m join organizations o on o.id = m.org_id
      where m.user_id = $1 and m.role = 'owner'
        and not exists (select 1 from memberships x where x.org_id = m.org_id and x.role = 'owner' and x.user_id <> $1)
      order by o.name`, [userId]));
  if (soleOwned.length) throw new SoleOwnerError(soleOwned.map((r) => r.name));
  // Each organization records that the member left, before the row that names them goes.
  await auditEveryOrg(db, userId, 'member.account_deleted');
  await db.system(async (tx) => {
    const [u] = await tx.query<{ email: string }>('select email from users where id = $1', [userId]);
    if (!u) return;
    await tx.query('delete from login_tokens where email = $1', [u.email]);
    await tx.query('delete from users where id = $1', [userId]);
  });
  return { organizationsLeft: memberships.length };
}

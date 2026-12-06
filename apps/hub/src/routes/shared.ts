/** Shared by the hub's route modules (review R6): the context every module gets, and small helpers. */
import { Hono, type Context } from 'hono';
import { DbLimiter } from '../ratelimit.js';
import { getConnInfo } from '@hono/node-server/conninfo';
import { sha256 } from '../crypto.js';
import { membershipsOf, ROLE_RANK, type Membership, type Role, type SessionUser } from '../auth.js';
import { HubError, listProjects, projectBySlug, type Project } from '../orgs.js';
import { scanAlerts, type ScanDeps, type StripeAppConfig } from '../hosted-scan.js';
import { Notifier } from '../notify.js';
import { type Filters } from '../queries.js';
import { layout, type PageContext } from '../views/html.js';
import { RECOVERY_PATHS, type RecoveryPath } from '@billconcile/core';
import type { HubConfig } from '../app.js';

export const SESSION_COOKIE = 'bc_session';

export type Env = { Variables: { user: SessionUser | null; session: string | null; requestId: string } };

/** A path on this hub to return to after signing in, or null: organization pages only, no scheme, host or `//`. */
export function safeNext(p: string | undefined | null): string | null {
  if (!p || p.length > 300) return null;
  if (/\/\.{1,2}(\/|\?|$)/.test(p)) return null; // no . or .. segments
  return /^\/o\/[A-Za-z0-9-]+(\/[A-Za-z0-9_.-]+)*(\?[A-Za-z0-9_=&.-]*)?$/.test(p) ? p : null;
}

/** What every route module shares: configuration, services, and the session and access helpers. */
export function makeHubContext(app: Hono<Env>, cfg: HubConfig) {
  const { db, log } = cfg;
  const now = cfg.now ?? (() => new Date());
  const origin = new URL(cfg.baseUrl).origin;
  const perEmail = new DbLimiter(db, 'email', 5, 15 * 60_000);
  // And at most 20 a day per address: without it, many addresses sending 5 every 15 minutes could flood one inbox
  // with ~480 emails a day (and hurt this hub's sending reputation). The daily purge keeps 24 hours of hits.
  const perEmailDay = new DbLimiter(db, 'email-day', 20, 24 * 3_600_000);
  const perIp = new DbLimiter(db, 'ip', 30, 15 * 60_000);
  const notifier = new Notifier(db, cfg.mailer, log, cfg.encryptionKey, cfg.fetch);
  const stripeApp: StripeAppConfig | undefined = cfg.stripeApp ? { ...cfg.stripeApp, redirectUri: `${origin}/stripe/connected` } : undefined;
  const stripeAuthorizeOrigin = stripeApp ? new URL(stripeApp.authorizeUrl ?? 'https://marketplace.stripe.com/oauth/v2/authorize').origin : '';
  const scanDeps: ScanDeps = {
    db, encryptionKey: cfg.encryptionKey, now, ...(cfg.stripeFetch ? { stripeFetch: cfg.stripeFetch } : {}), ...(stripeApp ? { stripeApp } : {}),
    afterIngest: scanAlerts(db, notifier, cfg.baseUrl),
  };

  const csrfFor = (session: string) => sha256(`${session}:csrf`).slice(0, 32);

  const page = (c: Context<Env>, ctx: Omit<PageContext, 'user' | 'csrf'>, body: Parameters<typeof layout>[1], status: 200 | 400 | 403 | 404 = 200) => {
    const user = c.get('user');
    const session = c.get('session');
    return c.html(layout({ ...ctx, ...(user ? { user: { email: user.email } } : {}), ...(session ? { csrf: csrfFor(session) } : {}) }, body), status);
  };

  const requireUser = (c: Context<Env>): SessionUser => {
    const user = c.get('user');
    if (!user) throw new RedirectToLogin();
    return user;
  };

  /** The user's role in the organization in the URL, or 404 (not 403: do not reveal that it exists). */
  const orgAccess = async (c: Context<Env>, min: Role = 'viewer'): Promise<{ user: SessionUser; m: Membership; memberships: Membership[] }> => {
    const user = requireUser(c);
    const memberships = await membershipsOf(db, user.userId);
    const m = memberships.find((x) => x.orgId === c.req.param('org'));
    if (!m) throw new HubError('No such organization', 404);
    if (ROLE_RANK[m.role] < ROLE_RANK[min]) throw new HubError(`This needs the ${min} role`, 403);
    return { user, m, memberships };
  };

  const projectAccess = async (c: Context<Env>, min: Role = 'viewer') => {
    const a = await orgAccess(c, min);
    const { project, projects } = await db.tenant(a.m.orgId, async (tx) => ({ project: await projectBySlug(tx, c.req.param('project') ?? ''), projects: await listProjects(tx) }), a.user.userId);
    if (!project) throw new HubError('No such project', 404);
    const base = `/o/${a.m.orgId}/p/${project.slug}`;
    const ctx = (title: string, nav: PageContext['nav']): Omit<PageContext, 'user' | 'csrf'> => ({ title, nav, org: { id: a.m.orgId, name: a.m.orgName, role: a.m.role }, project, projects });
    return { ...a, project, base, ctx };
  };

  /** The project's materiality threshold in minor units (0: fold nothing). */
  const materialityOf = (p: Project) => Number(p.materiality_minor ?? 0);

  const filtersFrom = (c: Context<Env>): Filters => {
    const q = (k: string) => { const v = c.req.query(k); return v && v.length <= 300 ? v : undefined; };
    const f: Filters = {};
    for (const k of ['category', 'customer', 'confidence', 'status', 'period', 'group', 'provider', 'resolution'] as const) { const v = q(k); if (v) f[k] = v; }
    const path = q('path');
    if (path && (RECOVERY_PATHS as string[]).includes(path)) f.path = path as RecoveryPath;
    f.now = now();
    const assignee = q('assignee');
    if (assignee) f.assignee = assignee === 'me' ? (c.get('user')?.userId ?? '00000000-0000-0000-0000-000000000000') : assignee;
    if (q('active') === '1') f.active = true;
    if (q('pending') === '1') f.pending = true;
    return f;
  };

  return { app, cfg, db, log, now, origin, perEmail, perEmailDay, perIp, notifier, stripeApp, stripeAuthorizeOrigin, scanDeps, csrfFor, page, requireUser, orgAccess, projectAccess, materialityOf, filtersFrom };
}

export type HubContext = ReturnType<typeof makeHubContext>;

export class RedirectToLogin extends Error {}

/** The client's address for rate limits: the proxy's header only when a trusted proxy sets it. */
export function clientAddress(c: Parameters<typeof getConnInfo>[0], trustProxy: boolean): string {
  if (trustProxy) {
    // The last entry: the one the trusted proxy appended. Earlier entries came from the client, who can write anything.
    const forwarded = c.req.header('X-Forwarded-For')?.split(',').at(-1)?.trim();
    if (forwarded) return forwarded;
  }
  try {
    return getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    return 'unknown'; // not served by Node (tests call app.request directly)
  }
}


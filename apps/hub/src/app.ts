/**
 * The hub web app: dashboard (sessions) and the upload API (project tokens).
 *
 * Security:
 * - Every tenant read and write goes through db.tenant (row-level security), after checking the user's role.
 * - Cookies are HttpOnly, SameSite=Lax, Secure in production. Every form POST carries a CSRF token derived
 *   from the session, and must come from this origin.
 * - Strict Content-Security-Policy: no scripts; styles, fonts and images from this origin only. The pages that use passkeys (sign-in,
 *   Account, confirm) run one script, /static/passkey.js, from this origin; no other page may run any.
 * - Sign-in: email link, passkey, Google, Microsoft or single sign-on (routes/auth.ts, routes/account.ts).
 *   Sensitive actions need a confirmation in the last 10 minutes; organizations can require passkeys or single
 *   sign-on and a shorter session lifetime (routes/shared.ts).
 * - Logs carry request IDs, routes, statuses and durations; never secrets, emails or report contents.
 */
import type { EncryptionKey } from './secrets.js';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie } from 'hono/cookie';
import type { Db } from './db.js';
import { errorText, type Logger } from './log.js';
import type { Mailer } from './mail.js';
import { safeEqual, uuid } from './crypto.js';
import { CSS, FAVICON_SVG, FONTS, LACE_SVG } from './assets.js';
import { sessionUser } from './auth.js';
import { HubError } from './orgs.js';
import { type StripeAppConfig } from './hosted-scan.js';
import type { FetchLike as StripeFetch } from '@billconcile/stripe';
import { type FetchImpl } from './notify.js';
import { layout } from './views/html.js';
import { errorPage } from './views/pages.js';
import { makeHubContext, NeedsConfirmation, RedirectToLogin, safeNext, SESSION_COOKIE, SignInRequired, type Env } from './routes/shared.js';
import { registerAccountRoutes } from './routes/account.js';
import { signInRequiredPage } from './views/account.js';
import type { OidcClient, OidcFetch } from './oidc.js';
import type { Enterprise, WorkosConfig, WorkosFetch } from './enterprise.js';
import { registerApiRoutes } from './routes/api.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerCloseRoutes } from './routes/close.js';
import { registerDashboardRoutes } from './routes/dashboard.js';
import { registerSettingsRoutes } from './routes/settings.js';
import { MinorUnitRangeError } from '@billconcile/core';

export { safeNext } from './routes/shared.js';


export interface HubConfig {
  db: Db;
  mailer: Mailer;
  log: Logger;
  /** Public URL, e.g. https://hub.example.com. Used for links in emails and the origin check. */
  baseUrl: string;
  /** Secure cookies and HSTS. True in production. */
  secure: boolean;
  now?: () => Date;
  /**
   * Whether a reverse proxy in front of the hub sets X-Forwarded-For (HUB_TRUST_PROXY=1). Without one, a client
   * could write that header itself and dodge the per-address sign-in limit, so it is ignored by default.
   */
  trustProxy?: boolean;
  /** Encrypts stored credentials (Slack webhooks). Without it, Slack cannot be set up. */
  encryptionKey?: EncryptionKey;
  /** HTTP for Slack (tests inject a fake). */
  fetch?: FetchImpl;
  /** HUB_HOSTED_SCAN=1: admins may store a restricted Stripe key per project, and the hub scans Stripe itself. */
  hostedScan?: boolean;
  /** HTTP for the hosted scan's Stripe reads (tests inject a fake). */
  stripeFetch?: StripeFetch;
  /** The hub's Stripe App, for "Connect Stripe" (OAuth, read-only permissions). The redirect is <baseUrl>/stripe/connected. */
  stripeApp?: Omit<StripeAppConfig, 'redirectUri'>;
  /** "Continue with Google" / "Continue with Microsoft" (OpenID Connect). Redirects: <baseUrl>/auth/callback/google, …/microsoft. */
  google?: OidcClient;
  microsoft?: OidcClient;
  /** HTTP for Google and Microsoft (tests inject a fake). */
  oidcFetch?: OidcFetch;
  /** Single sign-on and directory sync through WorkOS. Redirect: <baseUrl>/sso/callback; webhook: <baseUrl>/api/webhooks/workos. */
  workos?: WorkosConfig;
  /** HTTP for WorkOS (tests inject a fake). */
  workosFetch?: WorkosFetch;
  /**
   * The Enterprise Edition (src/ee/, Business Source License 1.1), loaded by the entry point only when WorkOS is
   * configured. Without it single sign-on and directory sync are off (enterprise.ts).
   */
  enterprise?: Enterprise;
  /** HUB_SSO_EVERY_PLAN=1: single sign-on for every organization, whatever its plan (a self-hosted hub with an enterprise licence). */
  ssoEveryPlan?: boolean;
}

/** The first stack frame in the hub's own code, as file:line:column. */
function thrownAt(err: Error): string | undefined {
  const frame = err.stack?.split('\n').slice(1).find((l) => !l.includes('node_modules') && !l.includes('node:'));
  return /([^/\\(\s]+:\d+:\d+)\)?$/.exec(frame ?? '')?.[1];
}

const PASSKEY_JS = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'static', 'passkey.js'), 'utf8');

export function createHubApp(cfg: HubConfig): Hono<Env> {
  const app = new Hono<Env>();
  const h = makeHubContext(app, cfg);
  const { db, log, now, origin, stripeAuthorizeOrigin, csrfFor } = h;

  app.use('*', async (c, next) => {
    const requestId = uuid();
    c.set('requestId', requestId);
    const started = performance.now();
    await next();
    c.header('X-Request-Id', requestId);
    // form-action also allows Stripe's authorize page when Connect Stripe is set up: "Connect Stripe" is a form post
    // that redirects there, and browsers apply form-action to the redirect.
    // Single sign-on is not listed: WorkOS redirects on to each customer's identity provider, which no list can name,
    // so /sso/start answers with a page that moves on by meta refresh, which form-action does not govern.
    const formTargets = [stripeAuthorizeOrigin].filter(Boolean).map((o) => ` ${o}`).join('');
    const scripts = c.get('scripts') ? " script-src 'self'; connect-src 'self';" : '';
    c.header('Content-Security-Policy', `default-src 'none';${scripts} style-src 'self'; img-src 'self'; font-src 'self'; form-action 'self'${formTargets}; frame-ancestors 'none'; base-uri 'none'`);
    c.header('X-Content-Type-Options', 'nosniff');
    // No camera, microphone, location or payment APIs; and no cross-origin window or resource sharing (the hub loads
    // nothing from another origin, and Connect Stripe is a redirect, not a popup).
    c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()');
    c.header('Cross-Origin-Opener-Policy', 'same-origin');
    c.header('Cross-Origin-Embedder-Policy', 'require-corp');
    c.header('Cross-Origin-Resource-Policy', 'same-origin');
    // same-origin, not no-referrer: with no-referrer browsers send "Origin: null" on form posts, which the origin check refuses.
    c.header('Referrer-Policy', 'same-origin');
    if (cfg.secure) c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    if (!c.req.path.startsWith('/static/')) c.header('Cache-Control', 'no-store');
    if (c.req.path !== '/healthz') log.info('request', { id: requestId, method: c.req.method, route: c.req.routePath, status: c.res.status, ms: Math.round(performance.now() - started) });
  });

  // Health check for the host and the container: the process is up and the database answers. No session, no
  // details: a load balancer calls it every few seconds.
  app.get('/healthz', async (c) => {
    try {
      await db.system((tx) => tx.query('select 1'));
      return c.text('ok');
    } catch {
      return c.text('database unavailable', 503);
    }
  });

  // Sessions for everything but the API.
  app.use('*', async (c, next) => {
    c.set('user', null);
    c.set('session', null);
    c.set('sessionInfo', null);
    if (!c.req.path.startsWith('/api/')) {
      const secret = getCookie(c, SESSION_COOKIE);
      if (secret && /^bcs_[0-9A-Za-z]{43}$/.test(secret)) {
        const found = await sessionUser(db, secret, now());
        if (found) { c.set('user', { userId: found.userId, email: found.email }); c.set('session', secret); c.set('sessionInfo', found.session); }
      }
    }
    await next();
  });

  // Form posts are small (the largest, a bulk decision, is a few kilobytes): refuse big bodies before reading them.
  // API uploads set their own limits per route.
  const formLimit = bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.html(layout({ title: 'Too large' }, errorPage(413, 'That form is too large.')), 413) });
  app.use('*', async (c, next) => (c.req.method === 'POST' && !c.req.path.startsWith('/api/') ? formLimit(c, next) : next()));

  // Form posts must come from this site and carry the session's CSRF token.
  app.use('*', async (c, next) => {
    if (c.req.method === 'POST' && !c.req.path.startsWith('/api/')) {
      const o = c.req.header('Origin');
      if (o && o !== origin) return c.html(layout({ title: 'Not allowed' }, errorPage(403, 'This form was sent from another site.')), 403);
      const session = c.get('session');
      // Without a session there is no CSRF token to check (sign-in), so the post must show it came from this hub:
      // its Origin, or failing that its Referer (sent same-origin under our Referrer-Policy). Neither: refused, so a
      // page elsewhere cannot sign a visitor in to an account it chose.
      const referer = c.req.header('Referer');
      if (!session && !o && !(referer && (referer === origin || referer.startsWith(`${origin}/`)))) {
        return c.html(layout({ title: 'Not allowed' }, errorPage(403, 'This form was sent from another site.')), 403);
      }
      if (session) {
        // all: true, because Hono caches the first parse and the bulk form repeats its "id" field.
        const body = await c.req.parseBody({ all: true });
        if (typeof body.csrf !== 'string' || !safeEqual(body.csrf, csrfFor(session))) {
          return c.html(layout({ title: 'Not allowed' }, errorPage(403, 'The form expired. Go back, reload and try again.')), 403);
        }
      }
    }
    await next();
  });

  app.onError((err, c) => {
    if (err instanceof RedirectToLogin) {
      // Back to the page asked for after signing in (a link from an alert): only this hub's own pages.
      const next = c.req.method === 'GET' ? safeNext(new URL(c.req.url).pathname + new URL(c.req.url).search) : null;
      return c.redirect(next ? `/login?next=${encodeURIComponent(next)}` : '/login', 303);
    }
    if (err instanceof NeedsConfirmation) {
      return c.redirect(err.next ? `/confirm?next=${encodeURIComponent(err.next)}` : '/confirm', 303);
    }
    if (err instanceof SignInRequired) {
      c.set('scripts', true);
      const session = c.get('session');
      return c.html(layout({ title: 'Sign-in required', scripts: true, ...(c.get('user') ? { user: { email: c.get('user')!.email } } : {}), ...(session ? { csrf: h.csrfFor(session) } : {}) },
        signInRequiredPage({ orgName: err.orgName, orgId: err.orgId, policy: err.policy, owner: err.owner, sso: h.ssoAvailable && err.ssoIncluded, csrf: session ? h.csrfFor(session) : '' })), 403);
    }
    if (err instanceof HubError) {
      if (err.status === 401) c.header('WWW-Authenticate', 'Bearer');
      if (c.req.path.startsWith('/api/')) return c.json({ error: err.message }, err.status);
      return c.html(layout({ title: 'Error' }, errorPage(err.status, err.message)), err.status);
    }
    // The message with addresses and URLs taken out (errorText), and where it was thrown: enough to find the bug,
    // without report contents or secrets.
    log.error('unhandled', { id: c.get('requestId'), route: c.req.routePath, error: err.name, message: errorText(err), at: thrownAt(err) });
    // An amount or a total past what a JSON integer holds exactly (2^53 - 1 minor units): refused, with the reason,
    // instead of being returned rounded. Reports are checked for this on upload, so only sums across runs get here.
    if (err instanceof MinorUnitRangeError) {
      const message = `An amount on this page is larger than ${Number.MAX_SAFE_INTEGER} minor units and cannot be shown exactly, so it is not shown at all. Reference: ${c.get('requestId')}`;
      if (c.req.path.startsWith('/api/')) return c.json({ error: message, requestId: c.get('requestId') }, 500);
      return c.html(layout({ title: 'Error' }, errorPage(500, message)), 500);
    }
    if (c.req.path.startsWith('/api/')) return c.json({ error: 'internal error', requestId: c.get('requestId') }, 500);
    return c.html(layout({ title: 'Error' }, errorPage(500, `Something went wrong. Reference: ${c.get('requestId')}`)), 500);
  });

  app.get('/favicon.ico', (c) => {
    c.header('Content-Type', 'image/svg+xml');
    c.header('Cache-Control', 'public, max-age=86400');
    return c.body(FAVICON_SVG);
  });

  app.get('/static/passkey.js', (c) => { c.header('Content-Type', 'text/javascript; charset=utf-8'); c.header('Cache-Control', 'public, max-age=3600'); return c.body(PASSKEY_JS); });
  app.get('/static/hub.css', (c) => { c.header('Content-Type', 'text/css; charset=utf-8'); c.header('Cache-Control', 'public, max-age=3600'); return c.body(CSS); });
  app.get('/static/guilloche.svg', (c) => { c.header('Content-Type', 'image/svg+xml'); c.header('Cache-Control', 'public, max-age=604800'); return c.body(LACE_SVG); });
  app.get('/static/fonts/:file', (c) => {
    const font = FONTS.get(c.req.param('file'));
    if (!font) return c.notFound();
    c.header('Content-Type', 'font/woff2');
    c.header('Cache-Control', 'public, max-age=604800');
    return c.body(new Uint8Array(font));
  });


  registerApiRoutes(h);
  registerAuthRoutes(h);
  registerAccountRoutes(h);
  registerDashboardRoutes(h);
  registerCloseRoutes(h);
  registerSettingsRoutes(h);

  return app;
}

/** Sign-in by emailed link, and sign-out. Moved out of app.ts unchanged (review R6). */
import { deleteCookie, setCookie } from 'hono/cookie';
import { createLoginToken, endAllSessions, endSession, normalizeEmail, redeemLoginToken, SESSION_TTL_MS } from '../auth.js';
import { confirmSignInPage, loginPage } from '../views/pages.js';
import { type HubContext, SESSION_COOKIE, safeNext, clientAddress } from './shared.js';

export function registerAuthRoutes(h: HubContext): void {
  const { app, cfg, db, log, now, page, perEmail, perEmailDay, perIp } = h;

  app.get('/login', (c) => page(c, { title: 'Sign in' }, loginPage({ next: safeNext(c.req.query('next')) })));

  app.post('/login', async (c) => {
    const body = await c.req.parseBody();
    const email = normalizeEmail(typeof body.email === 'string' ? body.email : '');
    const next = safeNext(typeof body.next === 'string' ? body.next : undefined);
    if (!email) return page(c, { title: 'Sign in' }, loginPage({ error: 'Enter a valid email address.', next }), 400);
    const ip = clientAddress(c, Boolean(cfg.trustProxy));
    const t = now();
    // Same answer whether or not the address exists or was throttled: no account enumeration.
    if (await perEmail.allow(email, t) && await perEmailDay.allow(email, t) && await perIp.allow(ip, t)) {
      const secret = await createLoginToken(db, email, now());
      await cfg.mailer.send({
        to: email,
        subject: 'Your Billconcile sign-in link',
        text: `Sign in to Billconcile:\n\n${cfg.baseUrl}/auth/verify?token=${secret}${next ? `&next=${encodeURIComponent(next)}` : ''}\n\nThe link works once, for 15 minutes. If you did not ask for it, ignore this email.`,
      });
    } else {
      log.warn('sign-in throttled', { id: c.get('requestId') });
    }
    return page(c, { title: 'Check your email' }, loginPage({ sent: true }));
  });

  // Opening the link only shows a button; the POST signs in. Mail security scanners (Microsoft Safe Links, Mimecast,
  // Proofpoint) open every link in an email before the person does, and must not use up the one-time token.
  app.get('/auth/verify', (c) => {
    const token = c.req.query('token') ?? '';
    if (!/^mtl_[0-9A-Za-z]{43}$/.test(token)) return page(c, { title: 'Sign in' }, loginPage({ error: 'That link is not complete. Copy the whole link from the email, or ask for a new one.' }), 400);
    return page(c, { title: 'Sign in' }, confirmSignInPage(token, safeNext(c.req.query('next'))));
  });

  app.post('/auth/verify', async (c) => {
    const body = await c.req.parseBody();
    const token = String(body.token ?? '');
    const result = /^mtl_[0-9A-Za-z]{43}$/.test(token) ? await redeemLoginToken(db, token, now()) : null;
    if (!result) return page(c, { title: 'Sign in' }, loginPage({ error: 'That link has expired or was already used. Ask for a new one.' }), 400);
    setCookie(c, SESSION_COOKIE, result.session, { httpOnly: true, secure: cfg.secure, sameSite: 'Lax', path: '/', maxAge: SESSION_TTL_MS / 1000 });
    return c.redirect(safeNext(typeof body.next === 'string' ? body.next : undefined) ?? '/', 303);
  });

  app.post('/logout', async (c) => {
    const session = c.get('session');
    if (session) await endSession(db, session);
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.redirect('/login', 303);
  });

  // Every session of this user, on every device. The CSRF check (app.ts) applies: it is a form post with a session.
  app.post('/logout-all', async (c) => {
    const user = c.get('user');
    if (user) log.info('signed out everywhere', { id: c.get('requestId'), sessions: await endAllSessions(db, user.userId) });
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.redirect('/login', 303);
  });
}

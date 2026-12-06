/**
 * Entry point. Configuration from the environment:
 *   DATABASE_URL      Postgres connection string. Without it, an embedded database in HUB_DATA_DIR (local use).
 *   HUB_BASE_URL      Public URL (default http://localhost:8787).
 *   PORT              Default 8787.
 *   HUB_DATA_DIR      Where the embedded database lives without DATABASE_URL (default ./.hub-data).
 *   RESEND_API_KEY, HUB_EMAIL_FROM   Email via Resend. Without them, emails are printed (local use only).
 *   HUB_ENCRYPTION_KEY  32 bytes, base64 (openssl rand -base64 32): encrypts stored credentials (Slack webhooks, Stripe keys).
 *   HUB_HOSTED_SCAN   1 to turn on hosted Stripe scans (off by default): admins connect Stripe, or paste a test key.
 *   HUB_STRIPE_APP_CLIENT_ID  The Billconcile Stripe App's client id: offers "Connect Stripe" (OAuth, read-only).
 *   HUB_STRIPE_APP_KEY        The app developer account's key for the token exchange: a restricted key with Write
 *                             on "Connect OAuth" is enough. Allow <HUB_BASE_URL>/stripe/connected as a redirect.
 *   HUB_STRIPE_APP_AUTHORIZE_URL  Optional: another authorize URL (a test install link).
 *   HUB_SCHEDULER     0 to run no scheduled jobs in this process (they are claimed in the database, so any
 *                     number of processes may run them; see scheduler.ts).
 */
import { serve } from '@hono/node-server';
import { createHubApp } from './app.js';
import { runDueScans, scanAlerts } from './hosted-scan.js';
import { createPgliteDb, createPostgresDb, migrate } from './db.js';
import { jsonLogger } from './log.js';
import { ConsoleMailer, ResendMailer } from './mail.js';
import { checkAuditChain, purgeExpired } from './orgs.js';
import { purgeRateLimits } from './ratelimit.js';
import { checkMissedRuns } from './alerts.js';
import { sendWeeklyDigests } from './digest.js';
import { Notifier } from './notify.js';
import { parseKeyring, type Keyring } from './secrets.js';
import { startScheduler, type Job } from './scheduler.js';

const env = process.env;
const log = jsonLogger();
const baseUrl = (env.HUB_BASE_URL ?? 'http://localhost:8787').replace(/\/$/, '');
const production = baseUrl.startsWith('https://');
// HUB_DEV_EMAIL_TO_LOG=1: a public demo (e.g. behind a tunnel) with the embedded database, where emails,
// sign-in links included, go to this process's output only. Nobody else can sign in: they never get a link.
const devPublic = env.HUB_DEV_EMAIL_TO_LOG === '1';
if (production && !devPublic && (!env.DATABASE_URL || !env.RESEND_API_KEY || !env.HUB_EMAIL_FROM)) {
  log.error('refusing to start: an https HUB_BASE_URL needs DATABASE_URL, RESEND_API_KEY and HUB_EMAIL_FROM (or HUB_DEV_EMAIL_TO_LOG=1 for a demo)');
  process.exit(1);
}
let encryptionKey: Keyring | undefined;
try {
  encryptionKey = parseKeyring(env.HUB_ENCRYPTION_KEY, env.HUB_ENCRYPTION_KEYS_PREVIOUS);
} catch (err) {
  log.error((err as Error).message);
  process.exit(1);
}
if (production && !devPublic && !encryptionKey) {
  log.error('refusing to start: an https HUB_BASE_URL needs HUB_ENCRYPTION_KEY');
  process.exit(1);
}
if (!encryptionKey) log.warn('no HUB_ENCRYPTION_KEY: Slack alerts are unavailable');
if (devPublic) log.warn('demo mode: emails, including sign-in links, are printed to this output instead of sent');
const db = env.DATABASE_URL ? await createPostgresDb(env.DATABASE_URL, log) : await createPgliteDb(env.HUB_DATA_DIR ?? './.hub-data');
const applied = await migrate(db);
if (applied.length) log.info('migrations applied', { names: applied.join(',') });
const mailer = !devPublic && env.RESEND_API_KEY && env.HUB_EMAIL_FROM ? new ResendMailer(env.RESEND_API_KEY, env.HUB_EMAIL_FROM) : new ConsoleMailer();
const trustProxy = process.env.HUB_TRUST_PROXY === '1';
// HUB_HOSTED_SCAN=1: admins may connect Stripe (or paste a test key) per project and the hub scans Stripe itself (opt-in).
const hostedScan = env.HUB_HOSTED_SCAN === '1';
if (hostedScan && !encryptionKey) log.warn('HUB_HOSTED_SCAN=1 needs HUB_ENCRYPTION_KEY: hosted scans are unavailable');
const stripeApp = env.HUB_STRIPE_APP_CLIENT_ID && env.HUB_STRIPE_APP_KEY
  ? { clientId: env.HUB_STRIPE_APP_CLIENT_ID, appKey: env.HUB_STRIPE_APP_KEY, ...(env.HUB_STRIPE_APP_AUTHORIZE_URL ? { authorizeUrl: env.HUB_STRIPE_APP_AUTHORIZE_URL } : {}) }
  : undefined;
if (stripeApp && !/^(sk|rk)_(live|test)_[A-Za-z0-9]+$/.test(stripeApp.appKey)) {
  log.error('HUB_STRIPE_APP_KEY must be a Stripe secret or restricted key');
  process.exit(1);
}
if (stripeApp && hostedScan) log.info('Connect Stripe is available', { mode: /_live_/.test(stripeApp.appKey) ? 'live' : 'test' });
const app = createHubApp({ db, mailer, log, baseUrl, secure: production, trustProxy, hostedScan, ...(stripeApp ? { stripeApp } : {}), ...(encryptionKey ? { encryptionKey } : {}) });

const notifier = new Notifier(db, mailer, log, encryptionKey);

// Scheduled jobs, claimed in the database (scheduler.ts): each runs once per period however many hub processes are
// up, and a restart neither skips a due run nor repeats one that just finished. A failure is logged under the job's
// name and kept in scheduled_jobs.last_error.
const jobs: Job[] = [
  {
    name: 'missed-runs',
    everyMs: 15 * 60_000,
    run: async () => {
      const n = await checkMissedRuns(db, notifier, baseUrl, new Date());
      if (n) log.info('missing-run alerts sent', { projects: n });
    },
  },
  // The weekly digest goes out on Mondays after 08:00 UTC; checking hourly is enough.
  {
    name: 'weekly-digest',
    everyMs: 3_600_000,
    run: async () => {
      const n = await sendWeeklyDigests(db, mailer, log, baseUrl, new Date());
      if (n) log.info('weekly digests sent', { emails: n });
    },
  },
  {
    name: 'retention-purge',
    everyMs: 24 * 3_600_000,
    run: async () => {
      log.info('retention purge', await purgeExpired(db));
      log.info('rate limit hits purged', { rows: await purgeRateLimits(db, new Date()) });
      // Each organization's audit chain, checked from its first entry (page views check only what came after).
      const orgs = await db.system((tx) => tx.query<{ id: string }>('select id from organizations'));
      let broken = 0;
      for (const o of orgs) {
        const r = await db.tenant(o.id, (tx) => checkAuditChain(tx, o.id, true));
        if (r.broken) { broken++; log.error('audit chain broken', { org: o.id, entry: r.broken.id }); }
      }
      log.info('audit chains checked', { organizations: orgs.length, broken });
    },
  },
];
if (hostedScan && encryptionKey) {
  const key = encryptionKey;
  jobs.push({
    name: 'hosted-scans',
    everyMs: 15 * 60_000,
    run: async () => {
      const n = await runDueScans({ db, encryptionKey: key, ...(stripeApp ? { stripeApp: { ...stripeApp, redirectUri: `${new URL(baseUrl).origin}/stripe/connected` } } : {}), now: () => new Date(), afterIngest: scanAlerts(db, notifier, baseUrl) });
      if (n) log.info('hosted scans run', { projects: n });
    },
  });
}
// HUB_SCHEDULER=0 turns the jobs off in this process (for example, web-only processes next to one that runs them).
const scheduler = env.HUB_SCHEDULER === '0' ? undefined : startScheduler(db, jobs, log);

const port = Number(env.PORT ?? 8787);
const server = serve({ fetch: app.fetch, port }, () => log.info('listening', { port, baseUrl }));

// Containers and Render stop the hub with SIGTERM: stop taking requests, let those in flight finish, close the
// database, then exit. A second signal, or 10 seconds, exits at once.
let stopping = false;
const stop = (signal: string) => {
  if (stopping) process.exit(1);
  stopping = true;
  log.info('shutting down', { signal });
  setTimeout(() => process.exit(1), 10_000).unref();
  server.close(() => {
    (scheduler ? scheduler.stop() : Promise.resolve()).then(() => db.close()).catch(() => undefined).finally(() => process.exit(0));
  });
};
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));

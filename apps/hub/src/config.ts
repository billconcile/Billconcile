/**
 * The hub's configuration, read from the environment. Pure: it returns what it found, with the reasons the hub must
 * not start (`errors`) and what the operator should know (`warnings`); server.ts logs them and exits.
 *
 *   DATABASE_URL      Postgres connection string. Without it, an embedded database in HUB_DATA_DIR (local use).
 *   HUB_BASE_URL      Public URL (default http://localhost:8787).
 *   PORT              Default 8787.
 *   HUB_DATA_DIR      Where the embedded database lives without DATABASE_URL (default ./.hub-data).
 *   RESEND_API_KEY, HUB_EMAIL_FROM   Email via Resend. Without them, emails are printed (local use only).
 *   HUB_DEV_EMAIL_TO_LOG  1: print every email, sign-in links included, to this process's output instead of sending
 *                     it. For a private demo (for example behind a tunnel). Refused with NODE_ENV=production.
 *   HUB_ENCRYPTION_KEY  32 bytes, base64 (openssl rand -base64 32): encrypts stored credentials (Slack webhooks, Stripe keys).
 *   HUB_ENCRYPTION_KEYS_PREVIOUS  Earlier keys, comma-separated: used only to decrypt (secrets.ts).
 *   HUB_TRUST_PROXY   1 when exactly one reverse proxy in front of the hub appends X-Forwarded-For.
 *   HUB_HOSTED_SCAN   1 to turn on hosted Stripe scans (off by default): admins connect Stripe, or paste a test key.
 *   HUB_STRIPE_APP_CLIENT_ID  The Billconcile Stripe App's client id: offers "Connect Stripe" (OAuth, read-only).
 *   HUB_STRIPE_APP_KEY        The app developer account's key for the token exchange: a restricted key with Write
 *                             on "Connect OAuth" is enough. Allow <HUB_BASE_URL>/stripe/connected as a redirect.
 *   HUB_STRIPE_APP_AUTHORIZE_URL  Optional: another authorize URL (a test install link).
 *   HUB_GOOGLE_CLIENT_ID, HUB_GOOGLE_CLIENT_SECRET  "Continue with Google" (OpenID Connect). Authorized redirect URI:
 *                     <HUB_BASE_URL>/auth/callback/google.
 *   HUB_MICROSOFT_CLIENT_ID, HUB_MICROSOFT_CLIENT_SECRET  "Continue with Microsoft" (Entra app registration, any
 *                     organization's directory and personal accounts). Redirect URI <HUB_BASE_URL>/auth/callback/microsoft;
 *                     add the optional ID token claims "email" and "xms_edov", or work accounts must link from Account.
 *   HUB_WORKOS_API_KEY, HUB_WORKOS_CLIENT_ID  Single sign-on through WorkOS. Redirect URI <HUB_BASE_URL>/sso/callback.
 *                     Setting these loads the Enterprise Edition (src/ee/, Business Source License 1.1): production
 *                     use needs a commercial licence. Without them no code from src/ee/ is loaded.
 *   HUB_WORKOS_WEBHOOK_SECRET  Directory sync: the secret of a WorkOS webhook to <HUB_BASE_URL>/api/webhooks/workos.
 *   HUB_SSO_EVERY_PLAN  1: single sign-on and directory sync for every organization, not only plans that include them.
 *                     For a self-hosted hub with a commercial licence for src/ee/.
 *   HUB_SCHEDULER     0 to run no scheduled jobs in this process (they are claimed in the database, so any
 *                     number of processes may run them; see scheduler.ts).
 */
import type { WorkosConfig } from './enterprise.js';
import type { OidcClient } from './oidc.js';
import { parseKeyring, type Keyring } from './secrets.js';

export interface HubEnvConfig {
  baseUrl: string;
  /** The base URL is https: Secure cookies and HSTS, and a real database, mailer and encryption key are required. */
  https: boolean;
  /** HUB_DEV_EMAIL_TO_LOG=1. */
  emailToLog: boolean;
  port: number;
  databaseUrl?: string;
  dataDir: string;
  resend?: { apiKey: string; from: string };
  encryptionKey?: Keyring;
  trustProxy: boolean;
  hostedScan: boolean;
  stripeApp?: { clientId: string; appKey: string; authorizeUrl?: string };
  google?: OidcClient;
  microsoft?: OidcClient;
  workos?: WorkosConfig;
  ssoEveryPlan: boolean;
  scheduler: boolean;
  /** Each one is a reason not to start. */
  errors: string[];
  warnings: string[];
}

export function readConfig(env: Record<string, string | undefined>): HubEnvConfig {
  const errors: string[] = [];
  const warnings: string[] = [];
  const baseUrl = (env.HUB_BASE_URL ?? 'http://localhost:8787').replace(/\/$/, '');
  let hostname = '';
  try { hostname = new URL(baseUrl).hostname; } catch { errors.push('HUB_BASE_URL is not a URL'); }
  const https = baseUrl.startsWith('https://');
  const emailToLog = env.HUB_DEV_EMAIL_TO_LOG === '1';

  // NODE_ENV=production (the container image sets it) is a deployment: sign-in links must never reach a log (anyone
  // who reads the log could sign in as anyone), and a public address must be https (Secure cookies, HSTS).
  if (env.NODE_ENV === 'production') {
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
    if (emailToLog) errors.push('HUB_DEV_EMAIL_TO_LOG=1 writes sign-in links to the log, which is not allowed with NODE_ENV=production');
    if (!https && !local) errors.push('with NODE_ENV=production, HUB_BASE_URL must be https (session cookies are marked Secure, and HSTS sent, only on https)');
  }
  if (https && !emailToLog && (!env.DATABASE_URL || !env.RESEND_API_KEY || !env.HUB_EMAIL_FROM)) {
    errors.push('an https HUB_BASE_URL needs DATABASE_URL, RESEND_API_KEY and HUB_EMAIL_FROM (or HUB_DEV_EMAIL_TO_LOG=1 for a demo)');
  }

  let encryptionKey: Keyring | undefined;
  let keyUnreadable = false;
  try {
    encryptionKey = parseKeyring(env.HUB_ENCRYPTION_KEY, env.HUB_ENCRYPTION_KEYS_PREVIOUS);
  } catch (err) {
    keyUnreadable = true;
    errors.push((err as Error).message);
  }
  if (https && !emailToLog && !encryptionKey && !keyUnreadable) errors.push('an https HUB_BASE_URL needs HUB_ENCRYPTION_KEY');
  if (!encryptionKey) warnings.push('no HUB_ENCRYPTION_KEY: Slack alerts are unavailable');
  if (emailToLog) warnings.push('demo mode: emails, including sign-in links, are printed to this output instead of sent');

  const resend = !emailToLog && env.RESEND_API_KEY && env.HUB_EMAIL_FROM ? { apiKey: env.RESEND_API_KEY, from: env.HUB_EMAIL_FROM } : undefined;
  if (!resend) warnings.push('sign-in links are written to this process\'s output: anyone who can read it can sign in as anyone. For local development and private demos only.');

  const hostedScan = env.HUB_HOSTED_SCAN === '1';
  if (hostedScan && !encryptionKey) warnings.push('HUB_HOSTED_SCAN=1 needs HUB_ENCRYPTION_KEY: hosted scans are unavailable');
  const stripeApp = env.HUB_STRIPE_APP_CLIENT_ID && env.HUB_STRIPE_APP_KEY
    ? { clientId: env.HUB_STRIPE_APP_CLIENT_ID, appKey: env.HUB_STRIPE_APP_KEY, ...(env.HUB_STRIPE_APP_AUTHORIZE_URL ? { authorizeUrl: env.HUB_STRIPE_APP_AUTHORIZE_URL } : {}) }
    : undefined;
  if (stripeApp && !/^(sk|rk)_(live|test)_[A-Za-z0-9]+$/.test(stripeApp.appKey)) errors.push('HUB_STRIPE_APP_KEY must be a Stripe secret or restricted key');

  // Optional sign-in methods: each needs both of its values, or it is off (and a half-set pair is an error).
  const pair = (name: string, id: string | undefined, secret: string | undefined) => {
    if (Boolean(id) !== Boolean(secret)) errors.push(`${name}: set both the client id and the secret, or neither`);
    return id && secret ? { clientId: id, clientSecret: secret } : undefined;
  };
  const google = pair('Google sign-in', env.HUB_GOOGLE_CLIENT_ID, env.HUB_GOOGLE_CLIENT_SECRET);
  const microsoft = pair('Microsoft sign-in', env.HUB_MICROSOFT_CLIENT_ID, env.HUB_MICROSOFT_CLIENT_SECRET);
  const workosPair = pair('WorkOS single sign-on', env.HUB_WORKOS_CLIENT_ID, env.HUB_WORKOS_API_KEY);
  const workos = workosPair ? { clientId: workosPair.clientId, apiKey: workosPair.clientSecret, ...(env.HUB_WORKOS_WEBHOOK_SECRET ? { webhookSecret: env.HUB_WORKOS_WEBHOOK_SECRET } : {}) } : undefined;

  const port = Number(env.PORT ?? 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65535) errors.push('PORT must be a port number');

  return {
    baseUrl, https, emailToLog, port,
    ...(env.DATABASE_URL ? { databaseUrl: env.DATABASE_URL } : {}),
    dataDir: env.HUB_DATA_DIR ?? './.hub-data',
    ...(resend ? { resend } : {}),
    ...(encryptionKey ? { encryptionKey } : {}),
    trustProxy: env.HUB_TRUST_PROXY === '1',
    hostedScan,
    ...(stripeApp ? { stripeApp } : {}),
    ...(google ? { google } : {}), ...(microsoft ? { microsoft } : {}), ...(workos ? { workos } : {}),
    ssoEveryPlan: env.HUB_SSO_EVERY_PLAN === '1',
    scheduler: env.HUB_SCHEDULER !== '0',
    errors, warnings,
  };
}

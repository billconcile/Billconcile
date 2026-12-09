/** Stripe-only commands: `scan` and `drafts` (read-only, at the top level) and `stripe probe | webhooks | drift | import`. */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { Command } from 'commander';
import { ConfigError, loadTestFile } from '@billconcile/core';
import { checkStripeDrift, formatDrafts, formatDrift, formatProbe, formatScan, formatWebhookChecks, importStripePlans, listStripeDrafts, mergeImport, parseImportArg, runStripeProbe, runWebhookChecks, scanStripe, scanToReports, StripeApiError, StripeClient, StripeImportError, StripeSafetyError, WebhookTargetError, type ImportSpec, type PayloadKeys } from '@billconcile/stripe';
import { makeStripeClient, providerAddress } from './assure.js';
import { hubRequest, hubTarget } from './hub-client.js';
import { EXIT, nowOf, type Io } from './io.js';

/** `billconcile scan` and `billconcile drafts`. */
export function registerScanCommands(program: Command, io: Io, setCode: (c: number) => void): void {
  program
    .command('scan')
    .helpGroup('Start here:')
    .description('One command, no config: read a Stripe account (GET only) and find usage the meters counted but the invoices did not bill. Reads STRIPE_SECRET_KEY (test key, or a restricted rk_live_ key with --allow-live-read).')
    .option('--days <n>', 'scan invoices finalized in the last n days (default 365: a first scan covers the past year; use --days 35 for a daily or monthly run)', '365')
    .option('--max-invoices <n>', 'stop after this many invoices (default: no limit; every invoice in the window is read)')
    .option('--test-clock <id>', "test mode: scan the customers on this test clock, at the clock's time (Stripe leaves test-clock invoices out of its invoice list)")
    .option('--json', 'print the result as JSON')
    .option('--allow-live-read', 'allow a restricted LIVE key (rk_live_) for read-only access; nothing is ever written to a live account')
    .option('--upload', 'upload the findings to the Billconcile hub (BILLCONCILE_HUB_TOKEN), one report per currency. Never your keys')
    .option('--hub-url <url>', 'the hub (default: BILLCONCILE_HUB_URL)')
    .action(async (opts: { days: string; maxInvoices?: string; testClock?: string; json?: boolean; allowLiveRead?: boolean; upload?: boolean; hubUrl?: string }) => {
      const days = Number(opts.days), maxInvoices = opts.maxInvoices === undefined ? undefined : Number(opts.maxInvoices);
      if (!Number.isInteger(days) || days < 1 || days > 400) throw new ConfigError('--days must be a whole number from 1 to 400');
      if (maxInvoices !== undefined && (!Number.isInteger(maxInvoices) || maxInvoices < 1)) throw new ConfigError('--max-invoices must be a positive whole number');
      const client = makeStripeClient(io, Boolean(opts.allowLiveRead));
      const result = await scanStripe(client, { now: nowOf(io), days, ...(maxInvoices !== undefined ? { maxInvoices } : {}), ...(opts.testClock ? { testClock: opts.testClock } : {}) });
      io.stdout(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatScan(result));
      if (opts.upload) {
        const target = hubTarget(opts.hubUrl, io.env ?? process.env);
        for (const report of scanToReports(result, nowOf(io).toISOString())) {
          const up = await hubRequest(io, target, 'POST', '/api/v1/reports', JSON.stringify(report)) as { url?: string };
          io.stderr(`Uploaded the ${String(report.currency).toUpperCase()} findings${up.url ? `: ${up.url}` : ''}\n`);
        }
      }
      setCode(result.findings.some((f) => f.confidence === 'confirmed') ? EXIT.failed : EXIT.ok);
    });

  program
    .command('drafts')
    .description("List Stripe's draft invoices and the time left before Stripe finalizes each, from Stripe's own schedule (GET only). Until then, usage for the period can still be billed the normal way. Reads STRIPE_SECRET_KEY (test key, or a restricted rk_live_ key with --allow-live-read).")
    .option('--max-invoices <n>', 'stop after this many drafts (default 1000)', '1000')
    .option('--test-clock <id>', "test mode: the drafts of the customers on this test clock, at the clock's time")
    .option('--json', 'print the result as JSON')
    .option('--allow-live-read', 'allow a restricted LIVE key (rk_live_) for read-only access; nothing is ever written to a live account')
    .action(async (opts: { maxInvoices: string; testClock?: string; json?: boolean; allowLiveRead?: boolean }) => {
      const maxInvoices = Number(opts.maxInvoices);
      if (!Number.isInteger(maxInvoices) || maxInvoices < 1) throw new ConfigError('--max-invoices must be a positive whole number');
      const client = makeStripeClient(io, Boolean(opts.allowLiveRead));
      const result = await listStripeDrafts(client, { now: nowOf(io), maxInvoices, ...(opts.testClock ? { testClock: opts.testClock } : {}) });
      io.stdout(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatDrafts(result));
    });
}

/** `billconcile stripe …`. */
export function registerStripeCommands(program: Command, io: Io, defaultConfig: string, setCode: (c: number) => void): void {
  const stripe = program.command('stripe').helpGroup('Providers:').description('Stripe: probe (test mode only), import, drift and reconcile (read-only; live with --allow-live-read)');
  stripe
    .command('probe')
    .description('Send edge-case meter events to Stripe test mode and compare what Stripe records with Billconcile\'s prediction. Reads STRIPE_SECRET_KEY (sk_test_/rk_test_ only).')
    .option('--timeout <seconds>', 'how long to wait for Stripe to process events', '300')
    .option('--min-wait <seconds>', 'keep watching at least this long, to catch late double counts', '60')
    .option('--keep', 'keep the test customers and meter instead of cleaning up')
    .option('--json', 'print the result as JSON')
    .action(async (opts: { timeout: string; minWait: string; keep?: boolean; json?: boolean }) => {
      const env = io.env ?? process.env;
      const client = new StripeClient(env.STRIPE_SECRET_KEY ?? env.STRIPE_API_KEY, { ...(io.fetch ? { fetch: io.fetch } : {}), ...providerAddress(io, 'Stripe', 'STRIPE_API_URL') });
      const result = await runStripeProbe(client, {
        timeoutSeconds: Number(opts.timeout),
        minWaitSeconds: Number(opts.minWait),
        ...(opts.keep ? { keep: true } : {}),
        ...io.probe,
        log: (l) => io.stderr(`${l}\n`),
      });
      io.stdout(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatProbe(result));
      setCode(result.cases.every((c) => c.match) ? EXIT.ok : EXIT.failed);
    });

  stripe
    .command('webhooks')
    .description('Play Stripe against your webhook endpoint in a test environment: signatures, duplicates, redelivery after a timeout, out-of-order updates, unhandled types, speed. Reads STRIPE_WEBHOOK_SECRET (the endpoint\'s test whsec_).')
    .requiredOption('--url <url>', 'your webhook endpoint, e.g. http://localhost:4242/webhooks')
    .option('--state-url <url>', 'test-only endpoint returning JSON of what the handler did (enables the duplicate, redelivery and order checks)')
    .option('--reset-url <url>', 'test-only endpoint (POST) resetting that state')
    .option('--customer <id>', 'customer ID to put in the events (one your test environment knows)')
    .option('--subscription <id>', 'subscription ID to put in the events')
    .option('--timeout <seconds>', 'how long an answer may take', '10')
    .option('--test-environment', 'confirm a non-local URL is a test environment (signed events can trigger real side effects)')
    .option('--json', 'print the result as JSON')
    .action(async (opts: { url: string; stateUrl?: string; resetUrl?: string; customer?: string; subscription?: string; timeout: string; testEnvironment?: boolean; json?: boolean }) => {
      const env = io.env ?? process.env;
      const secret = env.STRIPE_WEBHOOK_SECRET;
      if (!secret) throw new WebhookTargetError('Set STRIPE_WEBHOOK_SECRET to the endpoint\'s test signing secret (whsec_...)');
      const result = await runWebhookChecks({
        url: opts.url, secret, timeoutMs: Number(opts.timeout) * 1000, allowRemote: Boolean(opts.testEnvironment),
        ...(opts.stateUrl ? { stateUrl: opts.stateUrl } : {}), ...(opts.resetUrl ? { resetUrl: opts.resetUrl } : {}),
        ...(opts.customer ? { customer: opts.customer } : {}), ...(opts.subscription ? { subscription: opts.subscription } : {}),
        ...(io.webhookFetch ? { fetch: io.webhookFetch } : {}),
      });
      io.stdout(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatWebhookChecks(result));
      setCode(result.ok ? EXIT.ok : EXIT.failed);
    });

  stripe
    .command('drift')
    .description('Check that the Stripe prices and meters your plans link to (plan.stripe) still match the scenario file. Read-only; reads STRIPE_SECRET_KEY (test key, or rk_live_ with --allow-live-read).')
    .argument('[file]', 'config with the plans', defaultConfig)
    .option('--plan <names...>', 'check only these plans')
    .option('--json', 'print the result as JSON')
    .option('--allow-live-read', 'allow a restricted LIVE key (rk_live_) for read-only access; nothing is ever written to a live account')
    .action(async (file: string, opts: { plan?: string[]; json?: boolean; allowLiveRead?: boolean }) => {
      const payloadKeys: PayloadKeys[] = [];
      const test = loadTestFile(file, {
        recordingsOptional: true,
        onEventsFile: (spec) => {
          const keys = { customerKey: spec.customerKey ?? 'stripe_customer_id', valueKey: spec.valueKey ?? 'value', source: `eventsFile ${spec.path}` };
          if (!payloadKeys.some((k) => k.customerKey === keys.customerKey && k.valueKey === keys.valueKey)) payloadKeys.push(keys);
        },
      });
      for (const p of opts.plan ?? []) if (!(p in test.plans)) throw new ConfigError(`Unknown plan "${p}". Defined plans: ${Object.keys(test.plans).join(', ')}`);
      const client = makeStripeClient(io, Boolean(opts.allowLiveRead));
      let result;
      try {
        result = await checkStripeDrift(client, test, { payloadKeys, ...(opts.plan ? { plans: opts.plan } : {}) });
      } catch (err) {
        if (err instanceof StripeApiError || err instanceof StripeSafetyError) throw err;
        if (err instanceof Error && /No plan is linked/.test(err.message)) throw new ConfigError(err.message);
        throw err;
      }
      io.stdout(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatDrift(result));
      setCode(result.ok ? EXIT.ok : EXIT.failed);
    });

  stripe
    .command('import')
    .description('Write plans into a scenario file from your Stripe prices (read-only). Creates the file if it does not exist. Reads STRIPE_SECRET_KEY (test key, or rk_live_ with --allow-live-read).')
    .argument('[file]', 'config to create or update', defaultConfig)
    .requiredOption('--plan <name=price...>', 'plan name and its metered price: name=price_... or name=<lookup key>')
    .option('--base-price <name=price...>', 'flat recurring price charging a plan\'s base fee: name=price_...')
    .option('--dry-run', 'print the resulting file instead of writing it')
    .option('--allow-live-read', 'allow a restricted LIVE key (rk_live_) for read-only access; nothing is ever written to a live account')
    .action(async (file: string, opts: { plan: string[]; basePrice?: string[]; dryRun?: boolean; allowLiveRead?: boolean }) => {
      const specs: ImportSpec[] = opts.plan.map((a) => { const { plan, ref } = parseImportArg(a, '--plan'); return { plan, ...ref }; });
      for (const a of opts.basePrice ?? []) {
        const { plan, ref } = parseImportArg(a, '--base-price');
        const spec = specs.find((s) => s.plan === plan);
        if (!spec) throw new StripeImportError(`--base-price ${plan}: no --plan ${plan}=...`);
        if (!ref.price) throw new StripeImportError(`--base-price ${plan}: give the price ID (price_...)`);
        spec.basePrice = ref.price;
      }
      const client = makeStripeClient(io, Boolean(opts.allowLiveRead));
      const existing = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
      const imported = await importStripePlans(client, specs);
      const merged = mergeImport(existing, imported, file);
      if (opts.dryRun) {
        io.stdout(merged.text);
        io.stderr(`${merged.changes.join('\n')}\n(dry run: ${file} not written)\n`);
        return;
      }
      writeFileSync(file, merged.text);
      io.stdout(`${merged.changes.join('\n')}\n`);
      io.stdout(existing === undefined
        ? `\nNext: run your app's tests under billconcile record --config ${file} and assert what each customer should owe (POST /__billconcile/expect), or add scenarios to the file.\n`
        : `\nReview the change, then run billconcile run ${file}: scenarios that expected the old prices will now fail.\n`);
    });
}

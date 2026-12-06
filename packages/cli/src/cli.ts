import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { Command, CommanderError, Option } from 'commander';
import { calculateInvoice, PricingError } from '@billconcile/pricing-engine';
import { compareBaseline, ConfigError, createBaseline, formatBaselineText, formatInvoice, formatJson, formatJunit, formatMarkdown, formatText, loadBaseline, loadTestFile, resolvePlan, resolvePeriod, checkLedger, formatLedgerCheck, ledgerSql, SQL_DIALECTS, resolveMeter, type SqlDialect, parseCustomerMap, aggregateLedger, checkRecordedEvents, formatReconcile, parseLedger, parseRecording, reconcileUsage, runTestFile, serializeBaseline, STARTER_TEMPLATE, METER_PROFILE_NAMES, PROVIDER_IDS, formatProviderMatrix, type ProviderId, type Baseline, type BaselineComparison } from '@billconcile/core';
import { FAULT_PRESET_NAMES, startRecordingServer, type FaultPreset, type Outage } from '@billconcile/recorder';
import { makeStripeClient, runAssure, type AssureCliOptions } from './assure.js';
import { assureCommanderOptions } from './assure-options.js';
import { GENERIC_PROVIDERS, PROVIDERS, isGenericProvider } from './providers.js';
import { HubUploadError, hubRequest, hubTarget } from './hub-client.js';
import { exportLedger, exportWarehouse, LedgerExportError } from './ledger-export.js';
import { registerPricingCommands } from './pricing-commands.js';
import { registerCustomersCommand } from './customers-command.js';
import { registerMigrateCommand } from './migrate-command.js';
import { defaultIo, EXIT, readText, VERSION, type Io } from './io.js';

export { EXIT, VERSION, type Io } from './io.js';
export { HubUploadError, redactSecrets, type HubFetch } from './hub-client.js';
import { ProviderApiError, ProviderSafetyError } from '@billconcile/providers';
import { MetronomeApiError, MetronomeReconcileError, MetronomeSafetyError } from '@billconcile/metronome';
import { checkStripeDrift, formatDrafts, listStripeDrafts, formatScan, scanStripe, scanToReports, formatWebhookChecks, runWebhookChecks, WebhookTargetError, fetchStripeMeterUsage, meterForPlan, StripeReconcileError, formatDrift, formatProbe, importStripePlans, mergeImport, parseImportArg, runStripeProbe, StripeImportError, type ImportSpec, type PayloadKeys, StripeApiError, StripeClient, StripeSafetyError } from '@billconcile/stripe';



/** Runs the CLI and resolves to an exit code. Never calls process.exit, so it is testable. */
export async function main(argv: string[], io: Io = defaultIo): Promise<number> {
  let code: number = EXIT.ok;
  // One config file: billconcile.yml, or the older billing-tests.yml when that is what this folder has.
  const defaultConfig = existsSync('billconcile.yml') || !existsSync('billing-tests.yml') ? 'billconcile.yml' : 'billing-tests.yml';
  const program = new Command()
    .name('billconcile')
    .description('Find the revenue your usage billing is losing, and test your integration so it stops. Start with `billconcile init`.')
    .version(VERSION)
    .exitOverride()
    .configureOutput({ writeOut: io.stdout, writeErr: io.stderr });

  program
    .command('run')
    .helpGroup('Test your integration:')
    .description('Run billing scenarios and report expected vs actual results')
    .argument('[file]', 'scenario file (YAML or JSON)', defaultConfig)
    .addOption(new Option('-f, --format <format>', 'report format for --output (or stdout if no --output)').choices(['text', 'json', 'junit', 'markdown']).default('text'))
    .option('-o, --output <path>', 'write the report to a file; a text summary still goes to stdout')
    .option('--only <names...>', 'run only scenarios with these names')
    .option('-v, --verbose', 'show invoice breakdowns for passing scenarios too')
    .option('--no-color', 'disable colored output')
    .option('-b, --baseline <file>', 'compare totals and usage against a saved baseline; changes fail the run')
    .option('-u, --update-baseline', 'write current results to --baseline (accepts changes)')
    .option('-t, --tolerance <percent>', 'allowed change vs baseline before failing, in percent', '0')
    .action((file: string, opts: RunOptions) => {
      code = runCommand(file, opts, io);
    });

  program
    .command('simulate')
    .helpGroup('Test your integration:')
    .description('Price a usage quantity with a plan from a scenario file')
    .argument('[file]', 'scenario file containing plans', defaultConfig)
    .requiredOption('-p, --plan <name>', 'plan name')
    .requiredOption('-u, --usage <quantity>', 'aggregated usage for the period')
    .option('-c, --credits <amount>', 'credit balance to apply')
    .option('--json', 'print the invoice as JSON')
    .action((file: string, opts: { plan: string; usage: string; credits?: string; json?: boolean }) => {
      const plan = resolvePlan(loadTestFile(file), opts.plan);
      const invoice = calculateInvoice(plan, opts.credits ? { usage: opts.usage, credits: opts.credits } : { usage: opts.usage });
      io.stdout(opts.json ? `${JSON.stringify(invoice, null, 2)}\n` : `Plan ${opts.plan}\n${formatInvoice(invoice)}\n`);
    });

  program
    .command('init')
    .helpGroup('Start here:')
    .description('Set up billconcile.yml for revenue assurance, asking a few questions (or give a file name, or --tests, for starter test scenarios)')
    .argument('[file]', 'write starter test scenarios to this file instead')
    .option('--tests', 'write starter test scenarios (billing-tests.yml)')
    .option('--provider <name>', `stripe, metronome, ${GENERIC_PROVIDERS.join(', ')}`)
    .option('--ledger <file>', 'your usage export')
    .option('--unit <name>', 'what you meter: tokens, API requests, GPU-hours...')
    .option('--customers <how>', 'how your usage names customers: provider (their IDs), map:<file.csv>, or stripe-metadata:<key>')
    .option('--force', 'overwrite an existing file')
    .action(async (fileArg: string | undefined, opts: { tests?: boolean; provider?: string; ledger?: string; unit?: string; customers?: string; force?: boolean }) => {
      if (fileArg || opts.tests) {
        const file = fileArg ?? 'billing-tests.yml';
        if (existsSync(file) && !opts.force) throw new ConfigError(`${file} already exists (use --force to overwrite)`);
        writeFileSync(file, STARTER_TEMPLATE);
        io.stdout(`Created ${file}. Run: npx billconcile run ${file}\n`);
        return;
      }
      const file = 'billconcile.yml';
      if (existsSync(file) && !opts.force) throw new ConfigError(`${file} already exists (use --force to overwrite)`);
      const ask = async (question: string, fallback: string, valid?: (a: string) => boolean): Promise<string> => {
        if (!io.prompt) return fallback;
        for (;;) {
          const a = (await io.prompt(`${question} [${fallback}] `)).trim() || fallback;
          if (!valid || valid(a)) return a;
          io.stdout('  Please answer with one of the choices.\n');
        }
      };
      const choices = ['stripe', 'metronome', ...GENERIC_PROVIDERS];
      const provider = opts.provider ?? await ask(`Billing provider (${choices.join(', ')})?`, 'stripe', (a) => choices.includes(a));
      if (!choices.includes(provider)) throw new ConfigError(`--provider must be one of ${choices.join(', ')}`);
      const generic = isGenericProvider(provider) ? PROVIDERS[provider] : null;
      // Event rules (deduplication, age limits) are known for these; the others use Billconcile's defaults.
      const hasProfile = (METER_PROFILE_NAMES as readonly string[]).includes(provider);
      const ledger = opts.ledger ?? await ask('Your usage export (CSV or JSON Lines)?', 'usage.csv');
      const unit = opts.unit ?? await ask('What do you meter (tokens, API requests, GPU-hours...)?', 'units');
      const customers = opts.customers ?? await ask(`How does your export name customers: provider (${provider === 'stripe' ? 'cus_...' : 'their IDs'}), map:<file.csv>, or stripe-metadata:<key>?`, 'provider',
        (a) => a === 'provider' || /^map:.+/.test(a) || /^stripe-metadata:.+/.test(a));
      const customersLine = customers.startsWith('map:') ? `  customers: { file: ${customers.slice(4)} }\n`
        : customers.startsWith('stripe-metadata:') ? `  customers: { stripeMetadata: ${customers.slice('stripe-metadata:'.length)} }\n` : '';
      const label = generic?.label ?? (provider === 'stripe' ? 'Stripe' : 'Metronome');
      // Where the plan's usage is counted, e.g. "lago: { billableMetric: <code> }" → "lago: { billableMetric: your_code }".
      const planLink = generic ? `    ${generic.linkName.replace(/<([a-z]+)>/g, 'your_$1')}   # where ${label} counts this plan's usage\n` : '';
      writeFileSync(file, `# Billconcile: revenue assurance. Docs: README, "Revenue assurance".
version: 1
meter:
  eventName: your_event_name          # the meter event name (Stripe event_name, Metronome event_type)
${hasProfile ? `  profile: ${provider}\n` : ''}${provider === 'openmeter' ? '  # dedupeWindowHours: 0              # self-hosted OpenMeter: deduplication is off unless you enable it\n' : ''}  unit: ${unit}
  aggregation: sum                    # sum, count or last
plans:
  # Your price. ${provider === 'stripe' ? 'Import it instead: npx billconcile stripe import --plan standard=price_...' : 'Copy it from your rate card.'}
  standard:
    currency: usd
    usage: { type: per_unit, unitPrice: "0.01" }
${planLink}assure:
  ledger: ${ledger}
  period: last-month
  usage: ${provider.padEnd(28)} # what ${label} counted (read-only)
  invoices: ${provider}
  allowLiveRead: true                 # consent to read live data, read-only; remove for test mode
${customersLine}  failOn: confirmed
`);
      io.stdout([
        `Created ${file}. Next:`,
        '  1. Set meter.eventName and your plan' + (provider === 'stripe' ? ' (npx billconcile stripe import --plan standard=price_...)' : ''),
        ...(generic ? [`     and where ${label} counts its usage: ${generic.linkName}`] : []),
        `  2. npx billconcile ledger check     # is ${ledger} ready?`,
        `  3. ${provider === 'stripe' ? 'STRIPE_SECRET_KEY=rk_live_... npx billconcile assure' : provider === 'metronome' ? 'METRONOME_API_TOKEN=... npx billconcile assure' : `set ${generic!.env}, then: npx billconcile assure`}`,
        '',
      ].join('\n'));
    });

  program
    .command('record')
    .helpGroup('Test your integration:')
    .description('Stand in for Stripe or Metronome while your app\'s tests run, in any language, and record the usage requests it sends. Point the SDK\'s base URL at the printed address; use the file as a scenario\'s eventsFile.')
    .argument('[command...]', 'run this command (after --) with the server up, then stop; it gets BILLCONCILE_RECORDER_URL')
    .requiredOption('-o, --output <file>', 'JSON Lines file to write (truncated unless --append)')
    .option('-p, --port <port>', 'port to listen on (0 = any free port)', '12111')
    .option('--host <host>', 'interface to listen on', '127.0.0.1')
    .option('--append', 'append to the file instead of truncating it')
    .option('--lose-responses <numbers>', 'usage-request numbers (1 = first, comma-separated) that are accepted and recorded, then the connection drops')
    .option('--fail-requests <numbers>', 'usage-request numbers that are answered 503 and not recorded')
    .option('--timeout-requests <numbers>', 'usage-request numbers that hang without reaching the provider, until the client times out')
    .option('--rate-limit-requests <numbers>', 'usage-request numbers answered 429 (Retry-After: 1) and not recorded')
    .option('--outage <from/to>', 'a window when the provider is down (ISO-8601 from/to, by the recorder\'s clock): every usage request in it gets 503 and is not recorded')
    .option('--faults <preset>', `a named set of faults: ${FAULT_PRESET_NAMES.join(', ')}`)
    .option('--delay-requests <n=seconds>', 'usage requests that reach the provider late, e.g. 2=3600 (comma-separated): out-of-order delivery and backfills')
    .option('-c, --config <file>', 'scenario file whose meter and plans price the recording, so tests can assert on /__billconcile/bill and /__billconcile/expect')
    .option('--customer-key <key>', 'Stripe payload key holding the customer (default stripe_customer_id)')
    .option('--value-key <key>', 'Stripe payload key holding the value (default value)')
    .option('--quantity-property <name>', 'Metronome property holding the quantity (default: count events)')
    .action(async (command: string[], opts: RecordOptions) => {
      code = await recordCommand(command, opts, io);
    });

  program
    .command('reconcile', { hidden: true })
    .description('Superseded by `billconcile assure`, which does the same with priced findings, causes and stable IDs. Compares a usage ledger with what would be billed for a recording.')
    .requiredOption('--ledger <file>', 'usage exported from your app: CSV with a header (customer, quantity, optional timestamp) or JSON Lines')
    .requiredOption('--recording <file>', 'JSON Lines recording of the usage requests (billconcile record)')
    .requiredOption('-c, --config <file>', 'scenario file with the meter and plans')
    .option('--plan <name>', 'plan to price with (default: the only plan)')
    .option('--start <iso>', 'period start (inclusive); needs timestamps in the ledger')
    .option('--end <iso>', 'period end (exclusive)')
    .option('--tolerance <units>', 'allowed difference per customer, in units', '0')
    .option('--customer-key <key>', 'Stripe payload key holding the customer (default stripe_customer_id)')
    .option('--value-key <key>', 'Stripe payload key holding the value (default value)')
    .option('--quantity-property <name>', 'Metronome property holding the quantity')
    .option('--json', 'print the result as JSON')
    .action((opts: ReconcileOptions) => {
      io.stderr('Note: `billconcile reconcile` is superseded by `billconcile assure` (priced findings, causes, stable IDs, the hub).\n');
      const file = loadTestFile(opts.config, { recordingsOptional: true });
      const period = reconcilePeriod(opts);
      const recordingOpts = {
        ...(opts.customerKey ? { customerKey: opts.customerKey } : {}),
        ...(opts.valueKey ? { valueKey: opts.valueKey } : {}),
        ...(opts.quantityProperty ? { quantityProperty: opts.quantityProperty } : {}),
      };
      const events = parseRecording(readText(opts.recording), opts.recording, recordingOpts);
      const checked = checkRecordedEvents(file, events, { ...(opts.plan ? { plan: opts.plan } : {}), ...(period ? { period } : {}) });
      const billed = Object.fromEntries(Object.entries(checked.customers).map(([c, b]) => [c, b.usage]));
      const reasons: Record<string, string[]> = {};
      for (const n of checked.notCounted.filter((x) => x.status !== 'outside_period' && x.status !== 'adjustment')) (reasons[n.customer] ??= []).push(`${n.id} ${n.status}: ${n.message}`);
      const ledger = aggregateLedger(parseLedger(readText(opts.ledger), opts.ledger, { ...(file.ledgerColumns ? { columns: file.ledgerColumns } : {}) }), file.meter.aggregation ?? 'sum', period);
      const result = reconcileUsage(ledger, billed, { tolerance: opts.tolerance, reasons });
      io.stdout(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatReconcile(result, 'billed'));
      code = result.ok ? EXIT.ok : EXIT.failed;
    });

  const assure = program
    .command('assure')
    .helpGroup('Start here:')
    .description('Revenue assurance: reconcile your usage ledger with what was sent, what the provider counted and what was invoiced. Every discrepancy gets an ID, a confidence, a priced impact and its evidence.');
  // Flags come from ASSURE_OPTIONS, which also drives merging with the config's assure: section.
  for (const option of assureCommanderOptions(defaultConfig)) assure.addOption(option);
  assure
    .addHelpText('after', `
Less common options (all but --start/--end can also live in billconcile.yml's assure: section):
  --start/--end <iso>  an exact period instead of --period     --plan <name>  default plan
  --previous <file>    carry statuses from an earlier report     --markdown <file>  write a Markdown summary
  --tolerance <units>  --critical-amount <amount>  --customer-plans <file>  --currency <code>  --meter <id>  --metronome-metric <id>
  --customer-key <key>  --value-key <key>  --quantity-property <name>  --hub-url <url>
  --stripe-usage --stripe-invoices --metronome-usage --metronome-invoices   older spellings of --usage-from/--invoices-from
  --stripe-meter-errors <file|stripe>  Stripe's reports of refused events
Start with \`billconcile init\`, then \`billconcile ledger check\`.`)
    .action(async (cliOpts: AssureCliOptions) => {
      code = await runAssure(cliOpts, io, defaultConfig);
    });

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
      const result = await scanStripe(client, { now: io.now?.() ?? new Date(), days, ...(maxInvoices !== undefined ? { maxInvoices } : {}), ...(opts.testClock ? { testClock: opts.testClock } : {}) });
      io.stdout(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatScan(result));
      if (opts.upload) {
        const target = hubTarget(opts.hubUrl, io.env ?? process.env);
        for (const report of scanToReports(result, (io.now?.() ?? new Date()).toISOString())) {
          const up = await hubRequest(io, target, 'POST', '/api/v1/reports', JSON.stringify(report)) as { url?: string };
          io.stderr(`Uploaded the ${String(report.currency).toUpperCase()} findings${up.url ? `: ${up.url}` : ''}\n`);
        }
      }
      code = result.findings.some((f) => f.confidence === 'confirmed') ? EXIT.failed : EXIT.ok;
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
      const result = await listStripeDrafts(client, { now: io.now?.() ?? new Date(), maxInvoices, ...(opts.testClock ? { testClock: opts.testClock } : {}) });
      io.stdout(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatDrafts(result));
    });

  const ledgerCmd = program
    .command('ledger')
    .helpGroup('Start here:')
    .description('Your usage export: check it before reconciling (ledger check), write the query that exports it (ledger sql), or run that query read-only against Postgres (ledger export)');
  ledgerCmd
    .command('check')
    .description('Check a usage export before reconciling: which columns are read, IDs, timestamps, the period, and (with a recording or a customer map) how well it matches the provider')
    .argument('[file]', 'the export (default: assure.ledger in the config)')
    .option('-c, --config <file>', 'config with an assure: section (optional)', defaultConfig)
    .option('--period <period>', 'last-month, this-month, 2026-01, 2026-01-01..2026-02-01, ...')
    .option('--recording <file>', 'what your app sent (billconcile record): checks that the ledger IDs are the identifiers sent')
    .option('--customer-map <file>', 'CSV mapping your customer IDs to the provider\'s: checks every customer is mapped')
    .option('--json', 'print the result as JSON')
    .action((fileArg: string | undefined, opts: { config: string; period?: string; recording?: string; customerMap?: string; json?: boolean }, cmd: Command) => {
      const configGiven = cmd.getOptionValueSource('config') === 'cli';
      const file = configGiven || existsSync(opts.config) ? loadTestFile(opts.config, { recordingsOptional: true }) : undefined;
      const a = file?.assure ?? {};
      const dir = dirname(opts.config);
      const rel = (p: string | undefined) => (p === undefined ? undefined : isAbsolute(p) ? p : join(dir, p));
      const spec = opts.period ?? a.period;
      const month = spec ? resolvePeriod(spec, io.now?.() ?? new Date()).start.slice(0, 7) : null;
      const path = fileArg ?? (month ? rel(a.ledger)?.replace('{month}', month) : rel(a.ledger));
      if (!path) throw new ConfigError('Which export? Pass the file, or set assure.ledger in the config');
      const recording = opts.recording ?? rel(a.recording);
      const mapPath = opts.customerMap ?? (a.customers && 'file' in a.customers ? rel(a.customers.file) : undefined);
      const provider = a.usage === 'stripe' || a.invoices === 'stripe' || (a.customers && 'stripeMetadata' in a.customers) ? 'stripe'
        : a.usage === 'metronome' || a.invoices === 'metronome' ? 'metronome' : undefined;
      const result = checkLedger(readText(path), basename(path), {
        ...(spec ? { period: resolvePeriod(spec, io.now?.() ?? new Date()) } : {}),
        ...(recording ? { sentIds: parseRecording(readText(recording), recording).filter((e) => !e.cancels).map((e) => e.idempotencyKey ?? e.id) } : {}),
        ...(mapPath ? { mappedCustomers: new Set(parseCustomerMap(readText(mapPath), basename(mapPath)).toProvider.keys()) } : {}),
        ...(provider && !mapPath && !(a.customers && 'stripeMetadata' in a.customers) ? { provider } : {}),
        ...(file?.dimension ? { dimension: { key: file.dimension.key, values: Object.keys(file.dimension.plans) } } : {}),
        ...(file?.ledgerColumns ? { columns: file.ledgerColumns } : {}),
        ...(provider === 'stripe' || file?.meter.profile === 'stripe' ? { stripeLimits: true } : {}),
      });
      io.stdout(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatLedgerCheck(result, basename(path)));
      code = result.ok ? EXIT.ok : EXIT.failed;
    });

  ledgerCmd
    .command('sql')
    .description('Write the query that exports your usage for one period, from the config\'s ledgerColumns: the columns it reads, the period in UTC, times as ISO-8601. Prints the query; runs nothing')
    .requiredOption('--dialect <dialect>', `your database: ${SQL_DIALECTS.join(', ')}`)
    .requiredOption('--table <name>', 'the usage table or view, as your database names it (schema.table, project.dataset.table)')
    .option('-c, --config <file>', 'config with ledgerColumns', defaultConfig)
    .option('--period <period>', 'closing, last-month, 2026-01, 2026-01-01..2026-02-01, ... (default: assure.period, else last-month)')
    .option('--where <condition>', 'your own extra condition, added as is, e.g. "not internal"')
    .action((opts: { dialect: string; table: string; config: string; period?: string; where?: string }) => {
      if (!(SQL_DIALECTS as readonly string[]).includes(opts.dialect)) throw new ConfigError(`--dialect must be one of ${SQL_DIALECTS.join(', ')}`);
      const file = loadTestFile(opts.config, { recordingsOptional: true });
      if (!file.ledgerColumns) throw new ConfigError(`${opts.config} has no ledgerColumns. Name the columns of your usage table there (customer, quantity, timestamp, id), or run \`billconcile ledger check\` on a sample export for a suggestion`);
      const spec = opts.period ?? file.assure?.period ?? 'last-month';
      const period = resolvePeriod(spec, io.now?.() ?? new Date(), { graceSeconds: resolveMeter(file, {} as never).lateArrivalGraceSeconds });
      const r = ledgerSql({
        dialect: opts.dialect as SqlDialect, table: opts.table, columns: file.ledgerColumns, period,
        ...(opts.where ? { where: opts.where } : {}),
        ...(file.dimension ? { extra: [file.dimension.key] } : {}),
      });
      io.stdout(r.sql);
      io.stderr(`Run it and save the result, for example:\n  ${r.run}\n${r.notes.map((n) => `Note: ${n}\n`).join('')}Then: billconcile ledger check usage.csv --period ${spec}\n`);
    });

  ledgerCmd
    .command('export')
    .description('Run the `ledger sql` query against Postgres, BigQuery or Snowflake, read-only, and save the usage as CSV. Credentials come from the environment, never the command line')
    .requiredOption('--table <name>', 'the usage table or view (schema.table)')
    .option('--dialect <dialect>', 'postgres, bigquery or snowflake (mysql: run `ledger sql` and the command it prints)', 'postgres')
    .option('--location <region>', 'BigQuery: the dataset location, e.g. EU (default: BIGQUERY_LOCATION)')
    .option('-c, --config <file>', 'config with ledgerColumns', defaultConfig)
    .option('--period <period>', 'closing, last-month, 2026-01, 2026-01-01..2026-02-01, ... (default: assure.period, else last-month)')
    .option('--where <condition>', 'your own extra condition, added as is, e.g. "not internal"')
    .option('--database-url-env <name>', 'the environment variable holding the connection string', 'BILLCONCILE_DATABASE_URL')
    .option('-o, --output <file>', 'where to save the CSV (default: assure.ledger in the config, else usage.csv)')
    .action(async (opts: { table: string; dialect: string; config: string; period?: string; where?: string; databaseUrlEnv: string; output?: string; location?: string }) => {
      if (!(SQL_DIALECTS as readonly string[]).includes(opts.dialect)) throw new ConfigError(`--dialect must be one of ${SQL_DIALECTS.join(', ')}`);
      const file = loadTestFile(opts.config, { recordingsOptional: true });
      if (!file.ledgerColumns) throw new ConfigError(`${opts.config} has no ledgerColumns. Name the columns of your usage table there (customer, quantity, timestamp, id), or run \`billconcile ledger check\` on a sample export for a suggestion`);
      const env = io.env ?? process.env;
      const warehouse = opts.dialect === 'bigquery' || opts.dialect === 'snowflake';
      if (opts.dialect === 'mysql') throw new ConfigError('ledger export does not run MySQL queries yet: run `billconcile ledger sql --dialect mysql` and the command it prints');
      const url = warehouse ? '' : env[opts.databaseUrlEnv];
      if (!warehouse && !url) throw new ConfigError(`Set ${opts.databaseUrlEnv} to the connection string of a read-only database user (SELECT on ${opts.table} only).`);
      const spec = opts.period ?? file.assure?.period ?? 'last-month';
      const period = resolvePeriod(spec, io.now?.() ?? new Date(), { graceSeconds: resolveMeter(file, {} as never).lateArrivalGraceSeconds });
      const q = ledgerSql({
        dialect: opts.dialect as SqlDialect, table: opts.table, columns: file.ledgerColumns, period,
        ...(opts.where ? { where: opts.where } : {}),
        ...(file.dimension ? { extra: [file.dimension.key] } : {}),
      });
      const dir = dirname(opts.config);
      const out = opts.output ?? (file.assure?.ledger ? (isAbsolute(file.assure.ledger) ? file.assure.ledger : join(dir, file.assure.ledger)) : 'usage.csv');
      writeFileSync(out, '');
      const write = (csv: string) => appendFileSync(out, csv);
      const r = warehouse
        ? await exportWarehouse({ dialect: opts.dialect as 'bigquery' | 'snowflake', sql: q.select, env, write, note: io.stderr, ...(opts.location ? { location: opts.location } : {}), ...(io.bigquery ? { bigquery: io.bigquery } : {}), ...(io.snowflake ? { snowflake: io.snowflake } : {}) })
        : await exportLedger({ dialect: opts.dialect as SqlDialect, sql: q.select, connectionString: url!, write, ...(io.pg ? { pg: io.pg } : {}) });
      const how = opts.dialect === 'bigquery' ? 'checked by a dry run to be a single SELECT' : opts.dialect === 'snowflake' ? 'one SELECT statement' : 'read-only transaction, rolled back';
      io.stderr(`Exported ${r.rows} ${r.rows === 1 ? 'row' : 'rows'} for ${period.start} – ${period.end} to ${out} (${how}).\nThen: billconcile ledger check ${out} --period ${spec}\n`);
    });

  registerPricingCommands(program, io, defaultConfig, (c) => { code = c; });
  registerCustomersCommand(program, io, defaultConfig, (c) => { code = c; });
  registerMigrateCommand(program, io, defaultConfig, (c) => { code = c; });

  program
    .command('providers')
    .helpGroup('Providers:')
    .argument('[name]', `one of ${PROVIDER_IDS.join(', ')}`)
    .description('What Billconcile knows about each provider (duplicates, time limits, batches, invoice close, what it reads), and whether each fact is verified, from source, from docs, set per account or unknown')
    .action((name?: string) => {
      if (name && !(PROVIDER_IDS as readonly string[]).includes(name)) {
        io.stderr(`Unknown provider "${name}". One of: ${PROVIDER_IDS.join(', ')}\n`);
        code = EXIT.usage;
        return;
      }
      io.stdout(formatProviderMatrix(name as ProviderId | undefined));
    });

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
      const client = new StripeClient(env.STRIPE_SECRET_KEY ?? env.STRIPE_API_KEY, io.fetch ? { fetch: io.fetch } : {});
      const result = await runStripeProbe(client, {
        timeoutSeconds: Number(opts.timeout),
        minWaitSeconds: Number(opts.minWait),
        ...(opts.keep ? { keep: true } : {}),
        ...io.probe,
        log: (l) => io.stderr(`${l}\n`),
      });
      io.stdout(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatProbe(result));
      code = result.cases.every((c) => c.match) ? EXIT.ok : EXIT.failed;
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
      code = result.ok ? EXIT.ok : EXIT.failed;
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
      code = result.ok ? EXIT.ok : EXIT.failed;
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

  stripe
    .command('reconcile')
    .description('Superseded by `billconcile assure --stripe-usage`. Compares a usage ledger with what a Stripe meter counted per customer (read-only).')
    .requiredOption('--ledger <file>', 'usage exported from your app: CSV with a header (customer, quantity, timestamp) or JSON Lines; customers are Stripe customer IDs')
    .requiredOption('--start <iso>', 'period start (inclusive, on a whole minute)')
    .requiredOption('--end <iso>', 'period end (exclusive, on a whole minute)')
    .option('--meter <id>', 'Stripe meter ID (mtr_...); default: the meter of the plan linked in --config')
    .option('-c, --config <file>', 'config whose linked plan names the meter', defaultConfig)
    .option('--plan <name>', 'linked plan to take the meter from')
    .option('--tolerance <units>', 'allowed difference per customer, in units', '0')
    .option('--json', 'print the result as JSON')
    .option('--allow-live-read', 'allow a restricted LIVE key (rk_live_) for read-only access; nothing is ever written to a live account')
    .action(async (opts: ReconcileOptions & { meter?: string; allowLiveRead?: boolean }) => {
      io.stderr('Note: `billconcile stripe reconcile` is superseded by `billconcile assure --stripe-usage`.\n');
      const client = makeStripeClient(io, Boolean(opts.allowLiveRead));
      const period = reconcilePeriod(opts)!;
      const columns = existsSync(opts.config) ? loadTestFile(opts.config, { recordingsOptional: true }).ledgerColumns : undefined;
      const ledger = aggregateLedger(parseLedger(readText(opts.ledger), opts.ledger, { ...(columns ? { columns } : {}) }), 'sum', period);
      const meterId = opts.meter ?? await meterForPlan(client, loadTestFile(opts.config, { recordingsOptional: true }), opts.plan);
      const billed = await fetchStripeMeterUsage(client, meterId, Object.keys(ledger), period.start, period.end);
      const result = reconcileUsage(ledger, billed, { tolerance: opts.tolerance });
      io.stdout(opts.json ? `${JSON.stringify({ meter: meterId, ...result }, null, 2)}\n` : `Meter ${meterId}, ${period.start} to ${period.end}. Only customers in the ledger are checked.\n\n${formatReconcile(result, 'Stripe')}`);
      code = result.ok ? EXIT.ok : EXIT.failed;
    });

  // Help lists "Start here" first, whatever order the commands were defined in.
  const groupOrder = ['Start here:', 'Test your integration:', 'Providers:'];
  const rank = (c: Command) => { const i = groupOrder.indexOf(c.helpGroup()); return i < 0 ? groupOrder.length : i; };
  (program.commands as Command[]).sort((a, b) => rank(a) - rank(b));

  try {
    await program.parseAsync(argv, { from: 'user' });
    return code;
  } catch (err) {
    if (err instanceof CommanderError) {
      // --help / --version exit with code 0; argument errors were already printed by commander.
      return err.exitCode === 0 ? EXIT.ok : EXIT.usage;
    }
    if (err instanceof StripeSafetyError || err instanceof StripeApiError || err instanceof StripeImportError || err instanceof StripeReconcileError
      || err instanceof MetronomeSafetyError || err instanceof MetronomeApiError || err instanceof MetronomeReconcileError || err instanceof ProviderSafetyError || err instanceof ProviderApiError || err instanceof HubUploadError
      || err instanceof WebhookTargetError || err instanceof LedgerExportError) {
      io.stderr(`billconcile: ${err.message}\n`);
      return EXIT.usage;
    }
    if (err instanceof ConfigError || err instanceof PricingError) {
      const missing = /^Cannot read (\S+?\.(?:ya?ml|json)): ENOENT/.exec(err.message);
      if (missing) {
        io.stderr(`billconcile: there is no ${missing[1]} here. Create one with \`npx billconcile init\`, or point to yours with -c <file>.\n`);
        return EXIT.usage;
      }
      io.stderr(`billconcile: ${err.message}\n`);
      return EXIT.usage;
    }
    throw err;
  }
}





interface ReconcileOptions {
  ledger: string;
  recording: string;
  config: string;
  plan?: string;
  start?: string;
  end?: string;
  tolerance: string;
  customerKey?: string;
  valueKey?: string;
  quantityProperty?: string;
  json?: boolean;
}



function reconcilePeriod(opts: { start?: string; end?: string }): { start: string; end: string } | undefined {
  if (!opts.start && !opts.end) return undefined;
  if (!opts.start || !opts.end) throw new ConfigError('--start and --end go together');
  return { start: opts.start, end: opts.end };
}

interface RecordOptions {
  output: string;
  port: string;
  host: string;
  append?: boolean;
  loseResponses?: string;
  failRequests?: string;
  delayRequests?: string;
  timeoutRequests?: string;
  rateLimitRequests?: string;
  outage?: string;
  faults?: string;
  config?: string;
  customerKey?: string;
  valueKey?: string;
  quantityProperty?: string;
}

function requestNumbers(flag: string, value: string | undefined): number[] {
  if (value === undefined) return [];
  if (!/^\d+(,\d+)*$/.test(value.replace(/\s/g, ''))) throw new ConfigError(`${flag} expects comma-separated request numbers, e.g. 2,5 (got "${value}")`);
  return value.replace(/\s/g, '').split(',').map(Number);
}

async function recordCommand(command: string[], opts: RecordOptions, io: Io): Promise<number> {
  const port = Number(opts.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError(`--port must be 0-65535 (got "${opts.port}")`);
  const loseResponses = requestNumbers('--lose-responses', opts.loseResponses);
  const failRequests = requestNumbers('--fail-requests', opts.failRequests);
  const delayRequests: Record<number, number> = {};
  for (const part of (opts.delayRequests ?? '').split(',').map((p) => p.trim()).filter(Boolean)) {
    const m = /^([1-9]\d*)=(\d+(?:\.\d+)?)$/.exec(part);
    if (!m) throw new ConfigError(`--delay-requests expects request=seconds pairs, e.g. 2=3600 (got "${part}")`);
    delayRequests[Number(m[1])] = Number(m[2]);
  }
  const timeoutRequests = requestNumbers('--timeout-requests', opts.timeoutRequests);
  const rateLimitRequests = requestNumbers('--rate-limit-requests', opts.rateLimitRequests);
  const outages: Outage[] = [];
  if (opts.outage) {
    const [from, to] = opts.outage.split('/');
    if (!from || !to || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to)) || Date.parse(to) <= Date.parse(from)) {
      throw new ConfigError(`--outage expects from/to as ISO-8601 times, e.g. 2026-01-31T21:00:00Z/2026-02-01T00:00:00Z (got "${opts.outage}")`);
    }
    outages.push({ from, to });
  }
  if (opts.faults && !(FAULT_PRESET_NAMES as string[]).includes(opts.faults)) throw new ConfigError(`--faults must be one of ${FAULT_PRESET_NAMES.join(', ')} (got "${opts.faults}")`);
  if (!['127.0.0.1', 'localhost', '::1'].includes(opts.host)) {
    io.stderr(`billconcile: warning: listening on ${opts.host}; the recording server accepts any request, keep it off untrusted networks\n`);
  }
  const billing = opts.config
    ? {
        file: loadTestFile(opts.config, { recordingsOptional: true }),
        recording: {
          ...(opts.customerKey ? { customerKey: opts.customerKey } : {}),
          ...(opts.valueKey ? { valueKey: opts.valueKey } : {}),
          ...(opts.quantityProperty ? { quantityProperty: opts.quantityProperty } : {}),
        },
      }
    : undefined;
  let server;
  try {
    server = await startRecordingServer({
      file: opts.output, port, host: opts.host, loseResponses, failRequests, delayRequests, timeoutRequests, rateLimitRequests, outages,
      ...(opts.faults ? { preset: opts.faults as FaultPreset } : {}),
      ...(billing ? { billing } : {}),
      ...(opts.append ? { append: true } : {}),
      onUnexpected: (method, path) => io.stderr(`billconcile record: ${method} ${path} is not a usage request; answered 404\n`),
    });
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'EADDRINUSE') throw new ConfigError(`port ${port} is in use (pick another with --port, or --port 0 for any free one)`);
    throw err;
  }
  io.stdout(`${server.url}\n`);
  io.stderr(`Recording usage requests to ${opts.output}. Point your Stripe or Metronome SDK at ${server.url}\n`);
  if (billing) io.stderr(`Billing checks enabled with ${opts.config}: GET ${server.url}/__billconcile/bill, POST ${server.url}/__billconcile/expect\n`);
  io.record?.onListening?.(server.url);

  let exit: number = EXIT.ok;
  try {
    if (command.length > 0) {
      exit = await runChild(command, { ...(io.env ?? process.env), BILLCONCILE_RECORDER_URL: server.url });
    } else {
      await waitForStop(io.record?.signal);
    }
  } finally {
    await server.close();
  }
  io.stderr(`Recorded ${server.recorded} of ${server.requests} usage request${server.requests === 1 ? '' : 's'} to ${opts.output}` +
    (server.unexpected.length ? `; ${server.unexpected.length} other request(s) answered 404` : '') + '\n');
  return exit;
}

function runChild(command: string[], env: Record<string, string | undefined>): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command[0]!, command.slice(1), { stdio: 'inherit', env, shell: process.platform === 'win32' });
    child.on('error', (err) => reject(new ConfigError(`cannot run ${command[0]}: ${err.message}`)));
    child.on('exit', (status, signal) => resolve(status ?? (signal ? 1 : 0)));
  });
}

function waitForStop(signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal) {
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', () => resolve(), { once: true });
      return;
    }
    const stop = () => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      resolve();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}

interface RunOptions {
  format: 'text' | 'json' | 'junit' | 'markdown';
  output?: string;
  only?: string[];
  verbose?: boolean;
  color: boolean;
  baseline?: string;
  updateBaseline?: boolean;
  tolerance: string;
}

function runCommand(file: string, opts: RunOptions, io: Io): number {
  if (opts.updateBaseline && !opts.baseline) throw new ConfigError('--update-baseline requires --baseline <file>');
  const tolerancePercent = Number(opts.tolerance);
  if (!Number.isFinite(tolerancePercent) || tolerancePercent < 0) {
    throw new ConfigError(`--tolerance must be a non-negative number of percent, got "${opts.tolerance}"`);
  }
  const config = loadTestFile(file);
  const run = runTestFile(config, opts.only ? { only: opts.only } : {});
  if (opts.only && run.scenarios.length === 0) {
    throw new ConfigError(`--only matched no scenarios. Available: ${config.scenarios.map((s) => `"${s.name}"`).join(', ')}`);
  }

  let comparison: BaselineComparison | undefined;
  let baselineNote = '';
  if (opts.baseline) {
    const configScenarios = config.scenarios.map((s) => s.name);
    const exists = existsSync(opts.baseline);
    if (!exists && !opts.updateBaseline) {
      throw new ConfigError(`Baseline ${opts.baseline} not found. Create it with: billconcile run ${file} --baseline ${opts.baseline} --update-baseline`);
    }
    const previous = exists ? loadBaseline(opts.baseline) : undefined;
    if (previous) comparison = compareBaseline(previous, run, { tolerancePercent, configScenarios });
    if (opts.updateBaseline) {
      // Keep entries for scenarios that were not run (--only) or errored; drop scenarios deleted from the config.
      const kept: Baseline | undefined = previous && {
        ...previous,
        scenarios: Object.fromEntries(Object.entries(previous.scenarios).filter(([name]) => configScenarios.includes(name))),
      };
      const next = createBaseline(run, kept);
      writeFileSync(opts.baseline, serializeBaseline(next));
      baselineNote = `Baseline ${exists ? 'updated' : 'created'}: ${opts.baseline} (${Object.keys(next.scenarios).length} scenarios)\n`;
    }
  }

  const color = io.color && opts.color;
  const verbose = opts.verbose ?? false;
  const baselineText = comparison ? formatBaselineText(comparison, { color, source: opts.baseline! }) : '';
  const text = `${formatText(run, { color, verbose })}${baselineText ? `\n${baselineText}` : ''}${baselineNote}`;
  const report =
    opts.format === 'json'
      ? formatJson(run, comparison)
      : opts.format === 'junit'
        ? formatJunit(run, 'billconcile', comparison)
        : opts.format === 'markdown'
          ? formatMarkdown(run, comparison, { title: file })
          : `${formatText(run, { verbose })}${comparison ? `\n${formatBaselineText(comparison, { source: opts.baseline! })}` : ''}`;
  if (opts.output) {
    writeFileSync(opts.output, report);
    io.stdout(text);
    io.stdout(`Report written to ${opts.output}\n`);
  } else {
    io.stdout(opts.format === 'text' ? text : report);
    if (opts.format !== 'text' && baselineNote) io.stderr(baselineNote);
  }
  const regressions = comparison && !opts.updateBaseline ? comparison.regressions : 0;
  return run.failed || run.errored || regressions ? EXIT.failed : EXIT.ok;
}

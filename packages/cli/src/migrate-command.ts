/**
 * `billconcile migrate compare`: the parallel-run check before switching billing providers. Reads one period's invoices
 * from the old provider and the new one (or from saved files), compares them customer by customer, and writes a
 * report finance can sign off. Read-only on both providers. Exit code 1 when the gate fails.
 */
import { PROVIDER_NAMES } from '@billconcile/core';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Command } from 'commander';
import {
  compareMigration, ConfigError, formatMigrationCsv, formatMigrationMarkdown, formatMigrationText, formatPairing, loadTestFile, pairCustomers, pairingCsv,
  parseInvoices, parseMigrationMap, resolvePeriod, toAppCustomers, type MigrationMap, type NormalizedInvoice, type ProviderCustomer, type TestFile,
} from '@billconcile/core';
import { fetchMetronomeInvoices, listMetronomeCustomersForMapping, MetronomeClient, metronomePlanLinks, resolveMetronomeCustomers } from '@billconcile/metronome';
import { fetchStripeInvoices, listStripeCustomersForMapping, resolvePlanLinks } from '@billconcile/stripe';
import { makeStripeClient } from './assure.js';
import { EXIT, readText, VERSION, type Io } from './io.js';
import { isGenericProvider, PROVIDERS } from './providers.js';

const NAMED = ['stripe', 'metronome', 'lago', 'orb', 'openmeter', 'polar', 'chargebee', 'threescale'];
const labelOf = (side: string) => PROVIDER_NAMES[side] ?? (isGenericProvider(side) ? PROVIDERS[side].label : basename(side));

interface Opts {
  from: string; to: string; map?: string; period?: string; start?: string; end?: string; config: string;
  tolerance?: string; toleranceMinor?: string; includeTax?: boolean; format: string; output?: string; saveInvoices?: string; allowLiveRead?: boolean;
  fromName?: string; toName?: string;
}

export function registerMigrateCommand(program: Command, io: Io, defaultConfig: string, setCode: (c: number) => void): void {
  const migrate = program.command('migrate').description('Switching billing providers: compare both providers\' invoices before cutting over (migrate compare)');
  migrate
    .command('map')
    .description('Pair your customers between the old and new provider (the CSV migrate compare --map reads): finds which field on one side matches which on the other, exact and one-to-one. Read-only; prints field names and counts, never emails or names')
    .requiredOption('--from <provider>', 'the old provider: stripe or metronome')
    .requiredOption('--to <provider>', 'the new provider: stripe or metronome')
    .option('--by <fields>', 'the fields to pair by, <from field>=<to field> (e.g. metadata.account_id=ingest_alias); default: the pair with the most matches')
    .option('-o, --output <file>', 'write the map CSV (customer,from,to)', 'migration-map.csv')
    .option('--include-unpaired', 'also list customers found on one side only, with the other side empty')
    .option('--allow-live-read', 'consent to read live accounts, read-only')
    .action(async (opts: { from: string; to: string; by?: string; output: string; includeUnpaired?: boolean; allowLiveRead?: boolean }) => {
      const LISTED = ['stripe', 'metronome'];
      for (const side of [opts.from, opts.to]) {
        if (!LISTED.includes(side)) throw new ConfigError(`${side}: customers can be listed from stripe and metronome. Lago, Orb, OpenMeter, Polar and Chargebee keep your own customer IDs, so write the map with those (customer,from,to).`);
      }
      if (opts.from === opts.to) throw new ConfigError('--from and --to are the same provider');
      let fromField: string | undefined, toField: string | undefined;
      if (opts.by) {
        const m = /^([^=]+)=([^=]+)$/.exec(opts.by);
        if (!m) throw new ConfigError('--by is <from field>=<to field>, for example metadata.account_id=ingest_alias');
        [fromField, toField] = [m[1]!.trim(), m[2]!.trim()];
      }
      const env = io.env ?? process.env;
      const list = async (p: string): Promise<ProviderCustomer[]> => {
        if (p === 'stripe') return listStripeCustomersForMapping(makeStripeClient(io, Boolean(opts.allowLiveRead)));
        io.stderr('Reading Metronome customers, read-only (Billconcile cannot tell a sandbox token from a production one).\n');
        return listMetronomeCustomersForMapping(new MetronomeClient(env.METRONOME_API_TOKEN ?? env.METRONOME_BEARER_TOKEN, { ...(io.metronomeFetch ? { fetch: io.metronomeFetch } : {}), allowLiveRead: Boolean(opts.allowLiveRead) }));
      };
      const pairing = pairCustomers(await list(opts.from), await list(opts.to), { ...(fromField ? { fromField } : {}), ...(toField ? { toField } : {}) });
      io.stdout(formatPairing(pairing, labelOf(opts.from), labelOf(opts.to)));
      if (!pairing.best) { setCode(EXIT.failed); return; }
      writeFileSync(opts.output, pairingCsv(pairing, { includeUnpaired: Boolean(opts.includeUnpaired) }));
      io.stdout(`Map written to ${opts.output}${opts.includeUnpaired ? ', with customers on one side only' : ''}. Next: billconcile migrate compare --from ${opts.from} --to ${opts.to} --map ${opts.output}\n`);
      setCode(EXIT.ok);
    });

  migrate
    .command('compare')
    .description('Compare one period\'s invoices from the old billing provider and the new one, customer by customer, and write a parity report. Read-only on both. Exit 1 if any customer differs beyond the tolerance or is billed by only one provider')
    .requiredOption('--from <source>', `the old provider (${NAMED.join(', ')}) or an invoices JSON file`)
    .requiredOption('--to <source>', 'the new provider, or an invoices JSON file')
    .option('--map <file>', 'CSV with customer,from,to (your ID, the old provider\'s, the new one\'s), and optionally name. Needed to read a provider; a side left empty means "not on that provider"')
    .option('--period <period>', 'YYYY-MM, last-month, this-month (default: last-month)')
    .option('--start <iso>', 'period start (with --end, instead of --period)')
    .option('--end <iso>', 'period end, exclusive')
    .option('-c, --config <file>', 'optional config: its plans label invoice lines as usage or base fee', defaultConfig)
    .option('--tolerance <percent>', 'allowed difference per customer, as a percentage of the old amount (default 0: exact)')
    .option('--tolerance-minor <n>', 'allowed difference per customer in minor units, e.g. 1 for a cent of rounding (default 0)')
    .option('--include-tax', 'compare tax too (default: shown, not compared)')
    .option('-f, --format <format>', 'text, markdown, json or csv', 'text')
    .option('-o, --output <file>', 'write the report to a file (the text summary still prints)')
    .option('--from-name <name>', 'what to call the old side in the report (default: the provider, or the file name)')
    .option('--to-name <name>', 'what to call the new side in the report')
    .option('--save-invoices <dir>', 'save both sides\' normalized invoices, the exact inputs behind the report\'s fingerprints')
    .option('--allow-live-read', 'consent to read live accounts, read-only')
    .action(async (opts: Opts) => {
      if (!['text', 'markdown', 'json', 'csv'].includes(opts.format)) throw new ConfigError('--format must be text, markdown, json or csv');
      const sideKind = (s: string) => (NAMED.includes(s) ? s : 'file');
      const fromKind = sideKind(opts.from), toKind = sideKind(opts.to);
      if (fromKind !== 'file' && fromKind === toKind) throw new ConfigError(`--from and --to are both ${fromKind}: credentials come from one environment, so read one side first and pass it as a file (--save-invoices, then --from <file>)`);
      for (const [kind, raw] of [[fromKind, opts.from], [toKind, opts.to]] as const) {
        if (kind === 'file' && !existsSync(raw)) throw new ConfigError(`${raw} is neither a provider (${NAMED.join(', ')}) nor a file`);
      }
      if ((opts.start === undefined) !== (opts.end === undefined)) throw new ConfigError('--start and --end go together');
      if (opts.start && opts.period) throw new ConfigError('use --period or --start/--end, not both');
      const period = opts.start ? { start: opts.start, end: opts.end! } : resolvePeriod(opts.period ?? 'last-month', io.now?.() ?? new Date());
      const map: MigrationMap | undefined = opts.map ? parseMigrationMap(readText(opts.map), basename(opts.map)) : undefined;
      if (!map && (fromKind !== 'file' || toKind !== 'file')) throw new ConfigError('Reading a provider needs --map: a CSV with customer,from,to (your customer ID, the old provider\'s ID, the new provider\'s ID)');
      // The config is optional here: without it, Stripe lines are classified from their prices, other providers' as they come.
      const file: TestFile = existsSync(opts.config) ? loadTestFile(opts.config, { recordingsOptional: true }) : ({ version: 1, meter: { eventName: 'usage' }, plans: {} } as unknown as TestFile);
      const pct = opts.tolerance?.replace(/%$/, '');
      if (pct !== undefined && !/^\d+(\.\d+)?$/.test(pct)) throw new ConfigError('--tolerance is a percentage, e.g. 1 or 0.5');
      const tolMinor = opts.toleranceMinor === undefined ? 0 : Number(opts.toleranceMinor);
      if (!Number.isInteger(tolMinor) || tolMinor < 0) throw new ConfigError('--tolerance-minor is a whole number of minor units');

      const warnings: string[] = [];
      const read = async (kind: string, raw: string, ids: string[]): Promise<NormalizedInvoice[]> => {
        if (kind === 'file') return parseInvoices(readText(raw), basename(raw));
        if (ids.length === 0) return [];
        if (kind === 'stripe') {
          const client = makeStripeClient(io, Boolean(opts.allowLiveRead));
          io.stderr(`Reading Stripe invoices (${client.mode === 'live-read' ? 'LIVE, read-only' : 'test mode'}).\n`);
          const links = Object.values(file.plans).some((p) => p.stripe) ? await resolvePlanLinks(client, file) : [];
          const got = await fetchStripeInvoices(client, ids, period, links, { classifyPrices: true, dimensions: true });
          warnings.push(...got.warnings.filter((w) => !/still a draft/.test(w)));
          return got.invoices;
        }
        if (kind === 'metronome') {
          const env = io.env ?? process.env;
          const client = new MetronomeClient(env.METRONOME_API_TOKEN ?? env.METRONOME_BEARER_TOKEN, { ...(io.metronomeFetch ? { fetch: io.metronomeFetch } : {}), allowLiveRead: Boolean(opts.allowLiveRead) });
          io.stderr('Reading Metronome invoices, read-only (Billconcile cannot tell a sandbox token from a production one).\n');
          const resolved = await resolveMetronomeCustomers(client, ids);
          warnings.push(...resolved.warnings);
          const got = await fetchMetronomeInvoices(client, resolved.map, period, metronomePlanLinks(file), { fixedAsBaseFee: true });
          // Both notes are about pricing against a plan in the config, which a migration check does not do.
          warnings.push(...got.warnings.filter((w) => !/No plan has metronome.product|fixed charges \(scheduled, subscription\)/.test(w)));
          return got.invoices;
        }
        if (!isGenericProvider(kind)) throw new ConfigError(`unknown provider ${kind}`);
        const env = io.env ?? process.env;
        const client = PROVIDERS[kind].client(env, { ...(io.providerFetch ? { fetch: io.providerFetch } : {}), allowLiveRead: Boolean(opts.allowLiveRead) });
        io.stderr(`Reading ${PROVIDERS[kind].label} invoices${client.mode === 'test' ? ' (test data)' : ''}, read-only.\n`);
        const got = await PROVIDERS[kind].invoices(client, ids, period, file, {});
        warnings.push(...got.warnings);
        return got.invoices;
      };
      // Metronome invoices come back keyed by the ID asked for (an ingest alias or a Metronome ID); others by provider ID.
      const oldRaw = await read(fromKind, opts.from, map?.fromIds ?? []);
      const newRaw = await read(toKind, opts.to, map?.toIds ?? []);
      if (opts.saveInvoices) {
        mkdirSync(opts.saveInvoices, { recursive: true });
        writeFileSync(join(opts.saveInvoices, 'from-invoices.json'), `${JSON.stringify(oldRaw, null, 2)}\n`);
        writeFileSync(join(opts.saveInvoices, 'to-invoices.json'), `${JSON.stringify(newRaw, null, 2)}\n`);
      }
      const parity = compareMigration(toAppCustomers(oldRaw, map?.fromToApp), toAppCustomers(newRaw, map?.toToApp), {
        period, from: opts.fromName ?? labelOf(opts.from), to: opts.toName ?? labelOf(opts.to),
        ...(map ? { customers: map.customers } : {}), ...(map?.names ? { names: map.names } : {}),
        ...(pct !== undefined ? { tolerancePercent: pct } : {}), toleranceMinor: tolMinor, includeTax: Boolean(opts.includeTax),
      });
      parity.warnings.push(...warnings);
      const meta = { generatedAt: (io.now?.() ?? new Date()).toISOString(), version: VERSION };
      const body = opts.format === 'markdown' ? formatMigrationMarkdown(parity, meta)
        : opts.format === 'json' ? `${JSON.stringify({ ...parity, generatedAt: meta.generatedAt, billconcileVersion: meta.version }, null, 2)}\n`
        : opts.format === 'csv' ? formatMigrationCsv(parity) : formatMigrationText(parity);
      if (opts.output) {
        writeFileSync(opts.output, body);
        io.stdout(formatMigrationText(parity));
        io.stdout(`Report written to ${opts.output}.\n`);
      } else io.stdout(body);
      setCode(parity.summary.pass ? EXIT.ok : EXIT.failed);
    });
}

/**
 * `billconcile customers suggest`: which field on the provider's customers holds your customer IDs, and the mapping it
 * gives. Reads the ledger's customer IDs and the provider's customers (GET only); prints field names, counts and
 * IDs, never emails or names; writes a customer map CSV only with -o.
 */
import { writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { Command } from 'commander';
import { ConfigError, formatCustomerSuggestion, loadTestFile, parseLedger, resolvePeriod, suggestCustomerMapping, type ProviderCustomer } from '@billconcile/core';
import { listMetronomeCustomersForMapping, MetronomeClient } from '@billconcile/metronome';
import { listStripeCustomersForMapping } from '@billconcile/stripe';
import { makeStripeClient } from './assure.js';
import { EXIT, readText, type Io } from './io.js';

export function registerCustomersCommand(program: Command, io: Io, defaultConfig: string, setCode: (c: number) => void): void {
  const customers = program.command('customers').description('Your customer IDs and the provider\'s: suggest the mapping (customers suggest)');
  customers
    .command('suggest')
    .description('Find which field on the provider\'s customers (metadata, email, ingest alias, ...) holds your customer IDs, and write the customer map. Read-only')
    .argument('[ledger]', 'your usage export (default: assure.ledger)')
    .option('-c, --config <file>', 'config', defaultConfig)
    .option('--from <provider>', 'stripe or metronome (default: meter.profile)')
    .option('--period <period>', 'for a ledger path with {month} (default: assure.period, else last-month)')
    .option('-o, --output <file>', 'write the suggested map as CSV (your_id,provider_id)')
    .option('--allow-live-read', 'consent to read a live account, read-only')
    .action(async (ledgerArg: string | undefined, opts: { config: string; from?: string; period?: string; output?: string; allowLiveRead?: boolean }) => {
      const file = loadTestFile(opts.config, { recordingsOptional: true });
      const provider = opts.from ?? file.meter.profile ?? 'stripe';
      if (provider !== 'stripe' && provider !== 'metronome') {
        throw new ConfigError(`${provider} keeps your own customer IDs (Lago external_id, Orb external_customer_id, ...), so no map is needed. Suggestions are for stripe and metronome.`);
      }
      const a = file.assure ?? {};
      const spec = opts.period ?? a.period ?? 'last-month';
      const month = resolvePeriod(spec, io.now?.() ?? new Date()).start.slice(0, 7);
      const rel = (p: string) => (isAbsolute(p) ? p : join(dirname(opts.config), p));
      const path = ledgerArg ?? (a.ledger ? rel(a.ledger).replace('{month}', month) : undefined);
      if (!path) throw new ConfigError('Which ledger? Pass the file, or set assure.ledger in the config');
      const ids = [...new Set(parseLedger(readText(path), basename(path), file.ledgerColumns ? { columns: file.ledgerColumns } : {}).map((r) => r.customer))];
      const env = io.env ?? process.env;
      let list: ProviderCustomer[];
      if (provider === 'stripe') list = await listStripeCustomersForMapping(makeStripeClient(io, Boolean(opts.allowLiveRead)));
      else list = await listMetronomeCustomersForMapping(new MetronomeClient(env.METRONOME_API_TOKEN ?? env.METRONOME_BEARER_TOKEN, { ...(io.metronomeFetch ? { fetch: io.metronomeFetch } : {}), allowLiveRead: Boolean(opts.allowLiveRead) }));
      const s = suggestCustomerMapping(ids, list);
      const name = provider === 'stripe' ? 'Stripe' : 'Metronome';
      io.stdout(formatCustomerSuggestion(s, name));
      const best = s.best?.field;
      if (best && provider === 'stripe' && best.startsWith('metadata.')) {
        io.stdout(`\nStripe can map through it directly. In billconcile.yml:\n  assure:\n    customers: { stripeMetadata: ${best.slice('metadata.'.length)} }\n`);
      } else if (best && provider === 'metronome' && best === 'ingest_alias') {
        io.stdout('\nNo map needed: Billconcile finds Metronome customers by ingest alias.\n');
      } else if (best === 'id') {
        io.stdout(`\nYour ledger already uses ${name}'s customer IDs: no map needed.\n`);
      } else if (best) {
        io.stdout(`\n${opts.output ? `Map written to ${opts.output}.` : 'Write the map with -o customers.csv,'} then set assure.customers: { file: ${opts.output ?? 'customers.csv'} }.\n`);
      }
      if (opts.output && s.map.length) writeFileSync(opts.output, `customer,${provider}_customer_id\n${s.map.map(([a2, b]) => `${a2},${b}`).join('\n')}\n`);
      setCode(s.best && s.unmatched.length === 0 ? EXIT.ok : EXIT.failed);
    });
}

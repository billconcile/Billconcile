/**
 * `billconcile drift` and `billconcile import` for any provider with a price reader: Stripe (the `stripe drift` and
 * `stripe import` commands, unchanged), Metronome (rate cards) and Lago (plans). Read-only: every request is a GET or
 * one of Metronome's named pricing queries.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import type { Command } from 'commander';
import { ConfigError, formatDrift, providerName, loadTestFile, mergePlans, type DriftResult } from '@billconcile/core';
import { checkMetronomeDrift, importMetronomePlan, MetronomeClient } from '@billconcile/metronome';
import { checkLagoDrift, importLagoPlan } from '@billconcile/providers';
import { checkStripeDrift } from '@billconcile/stripe';
import { makeStripeClient } from './assure.js';
import { PROVIDERS } from './providers.js';
import { EXIT, type Io } from './io.js';

export const PRICE_PROVIDERS = ['stripe', 'metronome', 'lago'] as const;
type PriceProvider = (typeof PRICE_PROVIDERS)[number];

function providerOf(from: string | undefined, file: { meter: { profile?: string } }): PriceProvider {
  const p = from ?? file.meter.profile ?? 'stripe';
  if (!(PRICE_PROVIDERS as readonly string[]).includes(p)) throw new ConfigError(`--from must be one of ${PRICE_PROVIDERS.join(', ')} (prices are not read from ${p} yet)`);
  return p as PriceProvider;
}

const metronome = (io: Io, allowLiveRead: boolean) => {
  const env = io.env ?? process.env;
  return new MetronomeClient(env.METRONOME_API_TOKEN ?? env.METRONOME_BEARER_TOKEN, { ...(io.metronomeFetch ? { fetch: io.metronomeFetch } : {}), allowLiveRead });
};
const lago = (io: Io, allowLiveRead: boolean) => PROVIDERS.lago.client(io.env ?? process.env, { ...(io.providerFetch ? { fetch: io.providerFetch } : {}), allowLiveRead });

export function registerPricingCommands(program: Command, io: Io, defaultConfig: string, setCode: (c: number) => void): void {
  program
    .command('drift')
    .description('Check that the prices your plans link to (in Stripe, Metronome or Lago) still charge what the config says, at every tier boundary. Read-only')
    .argument('[file]', 'config with the plans', defaultConfig)
    .option('--from <provider>', `${PRICE_PROVIDERS.join(', ')} (default: meter.profile)`)
    .option('--plan <names...>', 'check only these plans')
    .option('--at <iso>', 'Metronome: the rates in force at this time (default: now)')
    .option('--json', 'print the result as JSON')
    .option('--allow-live-read', 'consent to read a live account, read-only (Stripe needs a restricted rk_live_ key)')
    .action(async (path: string, opts: { from?: string; plan?: string[]; at?: string; json?: boolean; allowLiveRead?: boolean }) => {
      const file = loadTestFile(path, { recordingsOptional: true });
      for (const p of opts.plan ?? []) if (!(p in file.plans)) throw new ConfigError(`Unknown plan "${p}". Defined plans: ${Object.keys(file.plans).join(', ')}`);
      const provider = providerOf(opts.from, file);
      const plans = opts.plan ? { plans: opts.plan } : {};
      let result: DriftResult;
      try {
        if (provider === 'stripe') result = await checkStripeDrift(makeStripeClient(io, Boolean(opts.allowLiveRead)), file, plans);
        else if (provider === 'metronome') result = await checkMetronomeDrift(metronome(io, Boolean(opts.allowLiveRead)), file, { at: opts.at ?? (io.now?.() ?? new Date()).toISOString(), ...plans });
        else result = await checkLagoDrift(lago(io, Boolean(opts.allowLiveRead)), file, plans);
      } catch (err) {
        if (err instanceof Error && /^No plan is linked/.test(err.message)) throw new ConfigError(err.message);
        throw err;
      }
      io.stdout(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatDrift(result, providerName(provider)));
      setCode(result.ok ? EXIT.ok : EXIT.failed);
    });

  program
    .command('import')
    .description('Write plans into the config from Metronome rate cards or Lago plans (Stripe: `billconcile stripe import`). Read-only against the provider')
    .argument('[file]', 'config to write the plans into', defaultConfig)
    .requiredOption('--from <provider>', 'metronome or lago')
    .requiredOption('--plan <name=ref...>', 'Metronome: name=<rate card id>:<product id>. Lago: name=<plan code>[:<billable metric code>]')
    .option('--at <iso>', 'Metronome: the rates in force at this time (default: now)')
    .option('--dry-run', 'print the resulting file instead of writing it')
    .option('--allow-live-read', 'consent to read a live account, read-only')
    .action(async (path: string, opts: { from: string; plan: string[]; at?: string; dryRun?: boolean; allowLiveRead?: boolean }) => {
      if (opts.from === 'stripe') throw new ConfigError('For Stripe, use `billconcile stripe import --plan name=price_...`');
      if (opts.from !== 'metronome' && opts.from !== 'lago') throw new ConfigError('--from must be metronome or lago');
      if (!existsSync(path)) throw new ConfigError(`There is no ${path} here. Create one with \`npx billconcile init\` first.`);
      const imported: Record<string, Record<string, unknown>> = {};
      for (const arg of opts.plan) {
        const m = /^([^=]+)=(.+)$/.exec(arg);
        if (!m) throw new ConfigError(`--plan ${arg}: expected name=${opts.from === 'metronome' ? '<rate card id>:<product id>' : '<plan code>[:<billable metric>]'}`);
        const [, name, ref] = m as unknown as [string, string, string];
        const [a, b] = ref.split(':');
        if (opts.from === 'metronome' && (!a || !b)) throw new ConfigError(`--plan ${arg}: Metronome needs <rate card id>:<product id>`);
        try {
          imported[name] = opts.from === 'metronome'
            ? await importMetronomePlan(metronome(io, Boolean(opts.allowLiveRead)), a!, b!, opts.at ?? (io.now?.() ?? new Date()).toISOString())
            : await importLagoPlan(lago(io, Boolean(opts.allowLiveRead)), a!, b);
        } catch (err) {
          // A price Billconcile cannot express, or one that is missing: say so plainly. API and safety errors pass.
          if (err instanceof Error && err.constructor === Error) throw new ConfigError(`--plan ${arg}: ${err.message}`);
          throw err;
        }
      }
      const r = mergePlans(readFileSync(path, 'utf8'), path, imported, opts.from === 'metronome' ? 'Metronome' : 'Lago');
      if (opts.dryRun) io.stdout(r.text);
      else writeFileSync(path, r.text);
      io.stderr(`${r.changes.join('\n')}\n${opts.dryRun ? '(dry run: nothing written)' : `Wrote ${path}.`} Check it with \`billconcile drift --from ${opts.from}\`.\n`);
    });
}

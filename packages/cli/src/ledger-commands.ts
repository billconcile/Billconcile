/** `billconcile ledger`: check a usage export, write the query that exports it, or run that query read-only. */
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { Command } from 'commander';
import { checkLedger, ConfigError, formatLedgerCheck, ledgerSql, loadTestFile, parseCustomerMap, parseRecording, resolveMeter, resolvePeriod, SQL_DIALECTS, type SqlDialect } from '@billconcile/core';
import { exportLedger, exportWarehouse } from './ledger-export.js';
import { EXIT, nowOf, readText, type Io } from './io.js';

export function registerLedgerCommands(program: Command, io: Io, defaultConfig: string, setCode: (c: number) => void): void {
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
      const month = spec ? resolvePeriod(spec, nowOf(io)).start.slice(0, 7) : null;
      const path = fileArg ?? (month ? rel(a.ledger)?.replace('{month}', month) : rel(a.ledger));
      if (!path) throw new ConfigError('Which export? Pass the file, or set assure.ledger in the config');
      const recording = opts.recording ?? rel(a.recording);
      const mapPath = opts.customerMap ?? (a.customers && 'file' in a.customers ? rel(a.customers.file) : undefined);
      const provider = a.usage === 'stripe' || a.invoices === 'stripe' || (a.customers && 'stripeMetadata' in a.customers) ? 'stripe'
        : a.usage === 'metronome' || a.invoices === 'metronome' ? 'metronome' : undefined;
      const result = checkLedger(readText(path), basename(path), {
        ...(spec ? { period: resolvePeriod(spec, nowOf(io)) } : {}),
        ...(recording ? { sentIds: parseRecording(readText(recording), recording).filter((e) => !e.cancels).map((e) => e.idempotencyKey ?? e.id) } : {}),
        ...(mapPath ? { mappedCustomers: new Set(parseCustomerMap(readText(mapPath), basename(mapPath)).toProvider.keys()) } : {}),
        ...(provider && !mapPath && !(a.customers && 'stripeMetadata' in a.customers) ? { provider } : {}),
        ...(file?.dimension ? { dimension: { key: file.dimension.key, values: Object.keys(file.dimension.plans) } } : {}),
        ...(file?.ledgerColumns ? { columns: file.ledgerColumns } : {}),
        ...(provider === 'stripe' || file?.meter.profile === 'stripe' ? { stripeLimits: true } : {}),
      });
      io.stdout(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatLedgerCheck(result, basename(path)));
      setCode(result.ok ? EXIT.ok : EXIT.failed);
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
      const period = resolvePeriod(spec, nowOf(io), { graceSeconds: resolveMeter(file).lateArrivalGraceSeconds });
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
      const period = resolvePeriod(spec, nowOf(io), { graceSeconds: resolveMeter(file).lateArrivalGraceSeconds });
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
}

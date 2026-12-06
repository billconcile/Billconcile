/**
 * Writes the export query for a usage table, from the config's ledgerColumns, for one billing period.
 *
 * The query selects the raw columns the mapping reads, under their own names, so the same mapping reads the
 * export: arithmetic, joined text and JSON fields stay in Billconcile, where they are exact and tested, rather than
 * being rewritten in four SQL dialects. Only two things happen in SQL: the period filter (half-open, in UTC, with
 * literal bounds), and the time written as ISO-8601 in UTC so no row is ever ambiguous.
 *
 * Nothing is run: this prints a query for you to read and run with your own client.
 */
import { ConfigError } from './config.js';
import { columnRefs, compileLedgerColumns, isPlainColumn, type ColumnExpr, type LedgerColumns } from './ledger-columns.js';

export const SQL_DIALECTS = ['postgres', 'bigquery', 'snowflake', 'mysql'] as const;
export type SqlDialect = (typeof SQL_DIALECTS)[number];

export interface LedgerSqlOptions {
  dialect: SqlDialect;
  /** The table or view, as you would write it in that database (schema.table, project.dataset.table). */
  table: string;
  columns: LedgerColumns;
  period: { start: string; end: string };
  /** Your own extra condition, appended as is, e.g. "not internal". */
  where?: string;
  /** Other columns to export as they are: a pricing dimension, a customer name. */
  extra?: string[];
}

export interface LedgerSql {
  sql: string;
  /** The bare SELECT, with no comment, wrapper or trailing semicolon: what `ledger export` runs. */
  select: string;
  /** How to run it and save CSV, for this dialect. */
  run: string;
  notes: string[];
}

// Simple names stay unquoted, so each database applies its own case rules (Postgres folds to lower case,
// Snowflake to upper); Billconcile matches the exported header ignoring case. Only names that need quoting get it.
const SIMPLE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED = new Set(['user', 'order', 'group', 'select', 'from', 'where', 'table', 'end', 'default', 'limit', 'to', 'column', 'case', 'when', 'all', 'and', 'or', 'not', 'null', 'check', 'primary', 'references', 'union', 'with', 'window', 'current_user', 'current_date', 'current_time', 'current_timestamp']);
function ident(d: SqlDialect, name: string): string {
  if (SIMPLE.test(name) && !RESERVED.has(name.toLowerCase())) return name;
  if (d === 'bigquery' || d === 'mysql') return `\`${name.replace(/`/g, '``')}\``;
  return `"${name.replace(/"/g, '""')}"`;
}
const tableRef = (d: SqlDialect, t: string) => {
  if (!/^[A-Za-z0-9_.$-]+$/.test(t)) throw new ConfigError(`--table "${t}" has characters a table name cannot have: give the name as your database knows it (schema.table)`);
  return d === 'bigquery' ? `\`${t}\`` : t;
};
const sqlString = (v: string) => `'${v.replace(/'/g, "''")}'`;

function isoUtc(d: SqlDialect, col: string): string {
  switch (d) {
    case 'postgres': return `to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
    case 'bigquery': return `format_timestamp('%Y-%m-%dT%H:%M:%E3SZ', ${col})`;
    case 'snowflake': return `to_varchar(convert_timezone('UTC', ${col}), 'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"')`;
    case 'mysql': return `date_format(${col}, '%Y-%m-%dT%H:%i:%s.%fZ')`;
  }
}
function timeLiteral(d: SqlDialect, iso: string): string {
  const plain = iso.replace(/\.\d+Z$/, 'Z');
  switch (d) {
    case 'postgres': return `timestamptz ${sqlString(plain)}`;
    case 'bigquery': return `timestamp ${sqlString(plain)}`;
    case 'snowflake': return `${sqlString(plain)}::timestamp_tz`;
    case 'mysql': return sqlString(plain.replace('T', ' ').replace('Z', ''));
  }
}
const jsonText = (d: SqlDialect, col: string) => (d === 'bigquery' ? `to_json_string(${col})` : d === 'snowflake' ? `to_json(${col})` : col);

const RUN: Record<SqlDialect, string> = {
  postgres: 'PGTZ=UTC psql "$DATABASE_URL" -X -q -f usage.sql > usage.csv',
  bigquery: 'bq query --format=csv --use_legacy_sql=false --max_rows=100000000 "$(cat usage.sql)" > usage.csv',
  snowflake: 'snowsql -f usage.sql -o output_format=csv -o header=true -o timing=false -o friendly=false > usage.csv',
  mysql: 'mysql --batch < usage.sql > usage.tsv   (tab-separated: billconcile reads it as it is)',
};

export function ledgerSql(o: LedgerSqlOptions): LedgerSql {
  const d = o.dialect;
  if (!SQL_DIALECTS.includes(d)) throw new ConfigError(`--dialect must be one of ${SQL_DIALECTS.join(', ')}`);
  const c = compileLedgerColumns(o.columns)!;
  for (const f of ['customer', 'quantity', 'timestamp'] as const) {
    if (!c.exprs[f]) throw new ConfigError(`ledgerColumns.${f} is not set: name the column that holds the ${f === 'timestamp' ? 'time the usage happened' : f} (run \`billconcile ledger check\` on a sample export for a suggestion)`);
  }
  const t = c.exprs.timestamp!;
  // The time: a plain column (a timestamp type), or ms()/seconds() of a plain column (a number).
  let timeCol: string;
  let epoch: 'ms' | 'seconds' | null = null;
  if (isPlainColumn(t)) timeCol = t.name;
  else if (t.k === 'fn' && (t.name === 'ms' || t.name === 'seconds') && isPlainColumn(t.arg)) { timeCol = t.arg.name; epoch = t.name; }
  else throw new ConfigError(`ledgerColumns.timestamp (${o.columns.timestamp}) must be one column, or ms(column) or seconds(column), for the query to filter the period on it`);

  // Every column the mapping reads, plus the extras, in a stable order.
  const cols: string[] = [];
  const jsonCols = new Set<string>();
  const visit = (e: ColumnExpr) => {
    if (e.k === 'col') { if (e.path.length) jsonCols.add(e.name); }
    else if (e.k === 'bin') { visit(e.l); visit(e.r); }
    else if (e.k === 'fn') visit(e.arg);
  };
  for (const f of ['id', 'customer', 'quantity', 'timestamp', 'billable', 'name'] as const) {
    const e = c.exprs[f];
    if (!e) continue;
    visit(e);
    for (const n of columnRefs(e)) if (!cols.includes(n)) cols.push(n);
  }
  for (const n of o.extra ?? []) if (!cols.includes(n)) cols.push(n);

  // Columns are qualified with the table's alias: a select alias with the column's own name (the formatted time)
  // then never shadows the stored column in WHERE, in any dialect.
  const q = (n: string) => `u.${ident(d, n)}`;
  const select = cols.map((n) => {
    const expr = n === timeCol && !epoch ? isoUtc(d, q(n)) : jsonCols.has(n) ? jsonText(d, q(n)) : q(n);
    return expr === q(n) ? expr : `${expr} as ${ident(d, n)}`;
  });
  const tref = q(timeCol);
  const bound = (iso: string) => {
    if (!epoch) return timeLiteral(d, iso);
    const ms = Date.parse(iso);
    return String(epoch === 'ms' ? ms : Math.floor(ms / 1000));
  };
  const where = [`${tref} >= ${bound(o.period.start)}`, `${tref} < ${bound(o.period.end)}`, ...(o.where ? [`(${o.where})`] : [])];
  const lines = [
    `-- Usage for ${o.period.start} to ${o.period.end} (UTC), for billconcile. Written by \`billconcile ledger sql\`.`,
    ...(d === 'mysql' && !epoch ? ['set time_zone = \'+00:00\';'] : []),
    ...(d === 'postgres' ? ['copy (', 'select'] : ['select']),
    select.map((s) => `  ${s}`).join(',\n'),
    `from ${tableRef(d, o.table)} as u`,
    `where ${where.join('\n  and ')}`,
    ...(d === 'postgres' ? [') to stdout with csv header'] : []),
  ];
  const notes: string[] = [];
  if (!epoch) {
    if (d === 'postgres') notes.push(`${timeCol} is written in UTC. For a timestamptz column this is exact; for a timestamp without time zone, run with PGTZ=UTC so its values are taken as UTC.`);
    if (d === 'mysql') notes.push(`set time_zone makes a TIMESTAMP column come out in UTC; a DATETIME column is written as stored, so it must already hold UTC.`);
    if (d === 'bigquery') notes.push(`${timeCol} must be a TIMESTAMP; for a DATETIME holding UTC, wrap it: timestamp(${timeCol}).`);
  }
  if (jsonCols.size) notes.push(`${[...jsonCols].join(', ')} ${jsonCols.size === 1 ? 'is' : 'are'} exported whole, as JSON; Billconcile reads the fields from it.`);
  if (o.columns.quantity && /\+|-|\*|\//.test(o.columns.quantity)) notes.push(`The quantity (${o.columns.quantity}) is computed by Billconcile from the exported columns, exactly; an empty cell leaves the row without a quantity, so coalesce nullable columns in your table or view.`);
  const select_ = ['select', select.map((s) => `  ${s}`).join(',\n'), `from ${tableRef(d, o.table)} as u`, `where ${where.join('\n  and ')}`].join('\n');
  return { sql: `${lines.join('\n')};\n`, select: select_, run: RUN[d], notes };
}

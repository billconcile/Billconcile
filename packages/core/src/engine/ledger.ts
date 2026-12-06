/** Layer 1: the application's own records, the billable rows in the period, totalled per customer. */
import type { AppUsageRecord } from '../assurance.js';
import { ConfigError } from '../config.js';
import { D, ledgerTime, pushTo, type EngineContext } from './context.js';
import type { Decimal } from 'decimal.js';

export function readLedger(ctx: EngineContext) {
  const { input, start, end, aggregation, warnings, rowUnits } = ctx;
  let noTime = 0;
  const ledgerRows = input.usage.filter((r) => {
    if (r.billable === false) return false;
    // A compact read's placeholder for a customer seen only outside the period (count 0): it stands for no row in
    // the period, so the run reads as it would from every row. (It is there so the CLI asks the provider about them.)
    if (r.count === 0) return false;
    if (r.timestamp === undefined) { noTime += r.count ?? 1; return true; }
    const t = ledgerTime(r.timestamp);
    if (t === null) throw new ConfigError(`ledger timestamp "${r.timestamp}" is neither ISO-8601 with a timezone nor unix seconds`);
    return t >= start && t < end;
  });
  if (noTime > 0) warnings.push(`${noTime} ledger rows have no timestamp and were assumed to fall in the period.`);
  const unmapped = new Set(input.unmapped?.customers ?? []);
  const unmappedRows = new Map<string, AppUsageRecord[]>();
  if (unmapped.size > 0) {
    // One pass, keeping order: splicing rows out one at a time is quadratic on a large export.
    let kept = 0;
    for (const r of ledgerRows) {
      if (unmapped.has(r.customer)) pushTo(unmappedRows, r.customer, r);
      else ledgerRows[kept++] = r;
    }
    ledgerRows.length = kept;
  }
  const ledger = new Map<string, Decimal>();
  const lastSeen = new Map<string, { t: number; q: Decimal }>();
  ledgerRows.forEach((r, i) => {
    if (aggregation === 'last') {
      const t = r.timestamp === undefined ? i : ledgerTime(r.timestamp)!;
      const prev = lastSeen.get(r.customer);
      if (!prev || t >= prev.t) lastSeen.set(r.customer, { t, q: new D(r.quantity) });
    } else ledger.set(r.customer, (ledger.get(r.customer) ?? new D(0)).plus(rowUnits(r)));
  });
  if (aggregation === 'last') for (const [c, v] of lastSeen) ledger.set(c, v.q);
  return { ledgerRows, unmappedRows, ledger };
}

/** The overview, runs and run pages, with their sections. */
import { html, raw, type Raw } from './html.js';
import { trendChart } from './chart.js';
import type { TrendRow } from '../queries.js';
import { money } from '../money.js';
import type { Overview, RunRow } from '../queries.js';
import { categoryLabel, type Exposure } from '@billconcile/core';
import { day, when, period, impact, csrfField, PATHS, until, COVERAGE_MARK, PROVIDER, secs } from './parts.js';


/**
 * Revenue at risk: what the open findings are worth, and how each can be recovered (core exposure.ts, the same
 * numbers as the CLI report). Every number links to the findings behind it.
 */
export function riskSection(base: string, e: Exposure, digits: number, now: Date): Raw {
  const c = e.currency;
  const m = (minor: number) => money(minor, digits, c);
  const link = (q: string, label: string | Raw) => html`<a href="${base}/discrepancies?active=1${raw(q ? `&amp;${q}` : '')}">${label}</a>`;
  const both = (x: { underMinor: number; overMinor: number }) => html`${x.underMinor ? html`<span class="under">${m(x.underMinor)}</span> not billed` : ''}${x.underMinor && x.overMinor ? ', ' : ''}${x.overMinor ? html`<span class="over">${m(x.overMinor)}</span> over-billed` : ''}${!x.underMinor && !x.overMinor ? html`<span class="muted">no money</span>` : ''}`;
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  return html`<section class="risk" aria-labelledby="risk-title">
<h2 id="risk-title">Revenue at risk</h2>
<div class="tiles">
  <div class="tile big"><span class="label">Confirmed, not billed</span><strong class="under">${m(e.revenueAtRisk.confirmedMinor)}</strong><small>${link('confidence=confirmed', n(e.confirmed.count, 'confirmed finding', 'confirmed findings'))}, proven by the data</small></div>
  <div class="tile big"><span class="label">Potential, not billed</span><strong>${m(e.revenueAtRisk.potentialMinor)}</strong><small>${link('confidence=potential', 'Not yet confirmed')}: never added to the confirmed amount</small></div>
  <div class="tile"><span class="label">Confirmed, over-billed</span><strong class="over">${m(e.confirmed.overMinor)}</strong><small>refund and dispute exposure${e.potential.overMinor ? `; ${m(e.potential.overMinor)} more potential` : ''}</small></div>
  <div class="tile"><span class="label">Recovered</span><strong class="ok-text">${m(e.recoveredMinor)}</strong><small>billed after all${e.refundedMinor ? `; ${m(e.refundedMinor)} credited back` : ''}${e.unevidencedMinor ? `; ${m(e.unevidencedMinor)} recorded without a provider document, not counted` : ''}</small></div>
</div>
<p class="muted">${link('', n(e.openCount, 'open finding', 'open findings'))} across <a href="${base}/customers">${n(e.customers, 'customer', 'customers')}</a> and ${n(e.periods, 'billing period', 'billing periods')}${e.investigateCount ? html`; ${link('confidence=investigate', `${e.investigateCount} unexplained`)}, with no money counted` : ''}.</p>
<h2>How it can be recovered</h2>
<div class="paths">${PATHS.map((p) => {
    const t = e.paths[p.key];
    return html`<a class="path${t.count ? '' : ' empty'}${p.key === 'before_close' && t.count ? ' urgent' : ''}" href="${base}/discrepancies?active=1&amp;path=${p.key}">
  <span class="label">${p.title}</span>
  <strong>${both(t)}</strong>
  <small>${n(t.count, 'finding', 'findings')}${t.nextDeadline ? html` · first deadline ${when(t.nextDeadline)}, <b>${until(t.nextDeadline, now)}</b>` : ''}</small>
  <small class="muted">${p.how}</small>
</a>`;
  })}</div>
${e.byCategory.length ? html`<h2>Where the money is</h2>
<div class="scroll"><table>
<thead><tr><th>Category</th><th class="num">Confirmed, not billed</th><th class="num">Confirmed, over-billed</th><th class="num">Potential</th><th class="num">Findings</th></tr></thead>
<tbody>${e.byCategory.map((k) => html`<tr>
  <td>${link(`category=${encodeURIComponent(k.category)}`, categoryLabel(k.category))}</td>
  <td class="num">${k.confirmed.underMinor ? html`<span class="under">${m(k.confirmed.underMinor)}</span>` : ''}</td>
  <td class="num">${k.confirmed.overMinor ? html`<span class="over">${m(k.confirmed.overMinor)}</span>` : ''}</td>
  <td class="num muted">${k.potential.underMinor || k.potential.overMinor ? both(k.potential) : ''}</td>
  <td class="num">${k.confirmed.count + k.potential.count}</td>
</tr>`)}</tbody></table></div>` : ''}
${e.byProvider.length > 1 ? html`<h2>By provider</h2>
<div class="scroll"><table><thead><tr><th>Provider</th><th class="num">Confirmed</th><th class="num">Potential</th></tr></thead>
<tbody>${e.byProvider.map((p) => html`<tr><td>${p.provider === 'unknown' ? 'unknown' : link(`provider=${encodeURIComponent(p.provider)}`, PROVIDER[p.provider] ?? p.provider)}</td><td class="num">${both(p.confirmed)}</td><td class="num muted">${both(p.potential)}</td></tr>`)}</tbody></table></div>` : ''}
${outcomesSection(base, e, m)}
<details class="defs"><summary>How these numbers are counted</summary>
<ul>
  <li><b>Confirmed</b> findings are proven by your data: an event no request carried, a total the provider itself reports, an invoice that disagrees with your plan. Only they count as confirmed money.</li>
  <li><b>Potential</b> findings rest on Billconcile's model of the provider's rules or a heuristic match. They are shown beside the confirmed amount and never added to it. Unexplained differences carry no money at all.</li>
  <li>Each finding is counted once, however many runs report it, and each sits on exactly one recovery path. Amounts are priced at the margin, so a customer's findings add up to their difference exactly.</li>
  <li>A deadline comes from the provider's rules: when the invoice closes, and the provider's age and cancellation limits. Past it, the finding moves to billing by hand or a credit.</li>
  <li><b>Outcomes</b> are what people recorded when settling findings. Prevented, billed after and credited are the amounts entered as actually recovered; written off counts the impact of confirmed findings only.</li>
</ul></details>
</section>`;
}

/** Settled findings by outcome: the numbers a revenue-assurance team reports upward. Each links to its findings. */
function outcomesSection(base: string, e: Exposure, m: (minor: number) => string): Raw {
  const o = e.outcomes;
  if (!o) return html``;
  const settled = o.prevented.count + o.billedAfter.count + o.credited.count + o.writtenOff.count + o.falsePositive + o.ignored;
  if (settled === 0) return html``;
  const n = (k: number) => `${k} ${k === 1 ? 'finding' : 'findings'}`;
  const tile = (resolution: string, label: string, x: { minor: number; count: number }, note: string, cls = '') => html`<a class="path${x.count ? '' : ' empty'}" href="${base}/discrepancies?resolution=${resolution}">
  <span class="label">${label}</span><strong class="${cls}">${m(x.minor)}</strong><small>${n(x.count)} · ${note}</small></a>`;
  return html`<h2>Outcomes</h2>
<div class="paths">
  ${tile('usage_corrected', 'Prevented', o.prevented, 'fixed in the provider before the invoice', 'ok-text')}
  ${tile('invoiced', 'Billed after the invoice', o.billedAfter, 'invoice items, one-off charges', 'ok-text')}
  ${tile('credited', 'Credited back', o.credited, 'over-billing returned')}
  ${tile('written_off', 'Written off', o.writtenOff, 'confirmed findings\' impact')}
</div>
${o.falsePositive || o.ignored ? html`<p class="muted">${o.falsePositive ? html`<a href="${base}/discrepancies?resolution=not_an_issue">${o.falsePositive} not an issue</a>` : ''}${o.falsePositive && o.ignored ? '; ' : ''}${o.ignored ? html`<a href="${base}/discrepancies?status=ignored">${o.ignored} ignored</a>` : ''}.</p>` : ''}`;
}

/** Which links of the billing chain the latest run checked: a clean report means only as much as this. */
function coverageSection(r: RunRow, orgHref?: string): Raw {
  const c = r.coverage;
  if (!c) return html``;
  return html`<section aria-labelledby="coverage-title">
<h2 id="coverage-title">Chain coverage, latest run: ${c.checked} of ${c.of} links checked${c.partial ? `, ${c.partial} in part` : ''}</h2>
${orgHref ? html`<p class="muted"><a href="${orgHref}">Coverage across all projects</a></p>` : ''}
<ul class="coverage">${c.checks.map((k) => html`<li class="cov-${k.state}"><span class="cov-mark" aria-hidden="true">${COVERAGE_MARK[k.state]?.mark ?? ''}</span><b>${k.label}</b> <span class="cov-state">${COVERAGE_MARK[k.state]?.word ?? k.state}</span><br><small>${k.detail}</small></li>`)}</ul>
</section>`;
}

/** The latest period's path from usage to invoice, with the close time and how fast events arrive. */
function closeTimeline(r: RunRow, now: Date): Raw {
  const c = r.close;
  if (!c) return html``;
  const P = PROVIDER[c.provider ?? ''] ?? 'The provider';
  const closed = c.state === 'closed' || Date.parse(c.closesAt) <= now.getTime();
  const d = c.delivery;
  const slow = d && d.p95Seconds > c.graceSeconds;
  return html`<section class="timeline-wrap" aria-label="Invoice close for the latest period">
<h2>Invoice close, ${period(r.period_start, r.period_end)}</h2>
<ol class="timeline">
  <li><span class="label">Usage happens</span><strong>${day(r.period_start)} → ${day(r.period_end)}</strong><small>${r.summary.ledgerUnits} units recorded</small></li>
  <li class="${slow ? 'warn' : ''}"><span class="label">Sent to ${P}</span><strong>${d ? `median ${secs(d.p50Seconds)}` : '—'}</strong><small>${d ? `95% within ${secs(d.p95Seconds)}${slow ? ', longer than the grace period' : ''}` : 'needs a send log'}</small></li>
  <li><span class="label">Counted by ${P}</span><strong>${r.summary.billedUnits ?? '—'}</strong><small>units billed, from the provider's totals</small></li>
  <li class="${closed ? 'done' : 'urgent'}"><span class="label">Invoice finalized</span><strong>${when(c.closesAt)}</strong><small>${closed ? 'closed: what is still wrong is billed or credited by hand' : `${until(c.closesAt, now)}; grace ${secs(c.graceSeconds)} after the period`}</small></li>
</ol>
${!closed && (c.fixable.length || c.notYetSent.events) ? html`<p>${c.fixable.length ? `${c.fixable.length} finding${c.fixable.length === 1 ? '' : 's'} can still be fixed the normal way${c.fixableUnderMinor ? ` (${money(c.fixableUnderMinor, r.minor_unit_digits, r.currency)} not billed, confirmed)` : ''}. ` : ''}${c.notYetSent.events ? `${c.notYetSent.events} event${c.notYetSent.events === 1 ? ' is' : 's are'} not in the send log yet and may still be on ${c.notYetSent.events === 1 ? 'its' : 'their'} way.` : ''}</p>` : ''}
</section>`;
}

/**
 * Reports: where the money is across periods, how it can be recovered, what was recovered, trends, coverage, exports.
 * The overview links here for depth; finance reads it for the numbers it reports upward.
 */
export function reportsPage(base: string, o: Overview, extra: { exposure: Exposure | null; trend: TrendRow[]; now: Date; runs: RunRow[]; orgCoverageHref: string; auditHref: string | null }): Raw {
  const d = o.minorUnitDigits;
  const c = o.currency;
  if (!o.lastRun) return html`<header class="page-head"><h1>Reports</h1><p class="sub">Revenue exposure, recovery and trends, across billing periods.</p></header><p class="empty-note">Reports fill in once the first reconciliation is uploaded. <a href="${base}">See how to start</a>.</p>`;
  return html`<header class="page-head"><h1>Reports</h1><p class="sub">Revenue exposure, recovery and trends across billing periods, as of the latest reconciliation (${period(o.lastRun.period_start, o.lastRun.period_end)}). Amounts in ${(c ?? '').toUpperCase()}.</p></header>
<div class="toolbar no-print"><span class="muted">Download:</span>
  <a class="btn ghost" href="${base}/discrepancies.csv">All findings (CSV)</a>
  <a class="btn ghost" href="${base}/charges.csv" title="Open, confirmed findings, proposed to bill or credit by hand after checking each against the contract">Charges to bill (CSV)</a>
  <a class="btn ghost" href="${base}/close">Month-end close</a>
  ${extra.auditHref ? html`<a class="btn ghost" href="${extra.auditHref}">Audit log</a>` : ''}
</div>
${extra.exposure ? riskSection(base, extra.exposure, d, extra.now) : ''}
${trendChart(extra.trend, d, c)}
${closeTimeline(o.lastRun, extra.now)}
${coverageSection(o.lastRun, extra.orgCoverageHref)}
<h2>Recent reconciliations</h2>
${runsTable(base, extra.runs.slice(0, 10))}`;
}

function runsTable(base: string, runs: RunRow[]): Raw {
  if (runs.length === 0) return html`<p class="empty-note">No reconciliations yet. Each one appears here when <code>billconcile assure --upload</code> runs, or the Stripe scan does.</p>`;
  return html`<div class="scroll"><table>
<thead><tr><th>Uploaded</th><th>Billing period</th><th>Result</th><th class="num">Customers</th><th class="num">Confirmed, not billed</th><th class="num">Confirmed, over-billed</th></tr></thead>
<tbody>${runs.map((r) => html`<tr>
  <td class="nowrap"><a href="${base}/runs/${r.id}">${when(r.uploaded_at)}</a></td><td class="nowrap">${period(r.period_start, r.period_end)}</td>
  <td>${r.summary.discrepancies === 0 ? html`<span class="tag ok">No discrepancies</span>` : html`${r.summary.discrepancies} finding${r.summary.discrepancies === 1 ? '' : 's'}${r.new_count ? html`, <b>${r.new_count} new</b>` : ''}`}</td>
  <td class="num">${r.summary.customers}</td>
  <td class="num">${impact(r.summary.confirmedUnderBilledMinor, r.minor_unit_digits, r.currency)}</td>
  <td class="num">${impact(-r.summary.confirmedOverBilledMinor, r.minor_unit_digits, r.currency)}</td>
</tr>`)}</tbody></table></div>`;
}

export interface FailureRow { id: string; reported_at: Date; period_start: Date | null; period_end: Date | null; message: string; cli_version: string | null }

export function runsPage(base: string, runs: RunRow[], failures: FailureRow[] = []): Raw {
  const latest = runs[0];
  const failedSince = latest ? failures.filter((f) => new Date(f.reported_at) > new Date(latest.uploaded_at)) : failures;
  return html`<header class="page-head"><h1>Reconciliations</h1><p class="sub">Each time Billconcile compared your usage records with what your billing provider counted and invoiced: when, for which period, and what it found. A reconciliation with no discrepancies means everything it checked was billed.</p></header>
${failedSince.length ? html`<p class="status-line fail" role="status"><b>${failedSince.length} run${failedSince.length === 1 ? '' : 's'} failed since the last successful upload.</b> <span class="mono">${failedSince[0]!.message}</span> <a href="${base}/connect">Integrations</a></p>` : ''}
${runsTable(base, runs)}
${failures.length ? html`<h2>Failed runs</h2>
<p class="muted">Runs that stopped before they could upload a report, as reported by the CLI.</p>
<div class="scroll"><table><thead><tr><th>When</th><th>Period</th><th>Error</th></tr></thead>
<tbody>${failures.map((f) => html`<tr><td>${when(f.reported_at)}</td><td>${f.period_start && f.period_end ? period(f.period_start, f.period_end) : '—'}</td><td class="mono">${f.message}</td></tr>`)}</tbody></table></div>` : ''}`;
}

export interface AnomalyRow {
  customer: string; kind: string; previous: string; current: string; change_pct: number | null; period_start: Date; period_end: Date;
  baseline_periods?: number; review?: 'problem' | 'expected' | null; review_note?: string | null; reviewed_at?: Date | null;
}

/** The columns every anomaly list selects. */
export const ANOMALY_COLUMNS = 'customer, kind, previous, current, change_pct, period_start, period_end, baseline_periods, review, review_note, reviewed_at';

export function anomaliesTable(rows: AnomalyRow[], review?: { base: string; csrf: string; back?: string }): Raw {
  const what: Record<string, string> = { stopped: 'stopped', dropped: 'fell', spiked: 'jumped', submitted_stopped: 'stopped reaching the provider', submitted_dropped: 'fell at the provider' };
  const reviewed = (a: AnomalyRow) => html`<span class="chip">${a.review === 'problem' ? 'A problem' : 'Expected'}</span>${a.reviewed_at ? html` <span class="muted">${when(a.reviewed_at)}</span>` : ''}${a.review_note ? html`<br><span class="muted">${a.review_note}</span>` : ''}`;
  const form = (a: AnomalyRow) => html`<form method="post" action="${review!.base}/anomalies/review" class="inline">${csrfField(review!.csrf)}
${review!.back ? html`<input type="hidden" name="back" value="${review!.back}">` : ''}<input type="hidden" name="customer" value="${a.customer}"><input type="hidden" name="kind" value="${a.kind}">
<input type="hidden" name="period_start" value="${new Date(a.period_start).toISOString()}"><input type="hidden" name="period_end" value="${new Date(a.period_end).toISOString()}">
<input name="note" size="16" maxlength="1000" placeholder="Why (optional)" aria-label="Why, for ${a.customer}">
<button class="link" name="review" value="problem">A problem</button> <button class="link" name="review" value="expected">Expected</button></form>`;
  return html`<div class="scroll"><table><thead><tr><th>Customer</th><th>Change</th><th class="num">Usual</th><th class="num">This period</th><th>Review</th></tr></thead>
<tbody>${rows.map((a) => html`<tr><td class="mono">${a.customer}</td><td><span class="${a.kind === 'spiked' ? 'over' : 'under'}">${what[a.kind] ?? a.kind}${a.change_pct === null ? '' : ` ${a.change_pct > 0 ? '+' : ''}${a.change_pct}%`}</span></td><td class="num">${a.previous}</td><td class="num">${a.current}</td>
<td>${a.review ? reviewed(a) : review ? form(a) : html`<span class="muted">Not reviewed</span>`}</td></tr>`)}</tbody></table></div>
<p class="muted">Recorded usage, against each customer's usual: the median of up to six earlier periods${rows[0]?.baseline_periods ? ` (here ${rows[0].baseline_periods})` : ''}. A real change, or usage no longer recorded (or recorded twice): your records and the provider can agree while both are wrong. Mark each one a problem or expected, so the next person knows; the thresholds are in Settings.</p>`;
}

/** The run's close window: when the invoice closes, what could be fixed before it, how fast events arrived. */
function closeSection(r: RunRow): Raw {
  const c = r.close;
  if (!c) return html``;
  const P = PROVIDER[c.provider ?? ''] ?? 'The provider';
  const d = r.minor_unit_digits;
  return html`<h2>Invoice close</h2>
<p>${c.state === 'closed' ? `${P} had closed this period's invoice (${when(c.closesAt)}) when this run was made: corrections are by hand.` : `${P} closes this period's invoice at ${when(c.closesAt)}.`}
${c.state !== 'closed' ? (c.fixable.length ? ` ${c.fixable.length} finding${c.fixable.length === 1 ? '' : 's'} could be fixed the normal way before then${c.fixableUnderMinor ? ` (${money(c.fixableUnderMinor, d, r.currency)} not billed, confirmed)` : ''}.` : ' Nothing needed fixing before then.') : ''}
${c.notYetSent.events ? ` ${c.notYetSent.events} event${c.notYetSent.events === 1 ? ' was' : 's were'} not in the send log yet.` : ''}</p>
${c.state !== 'closed' && c.fixable.length ? html`<table><thead><tr><th>By</th><th>Customer</th><th>Do</th><th class="num">Amount</th></tr></thead><tbody>
${c.fixable.slice(0, 50).map((f) => html`<tr><td>${when(f.deadline)}</td><td>${f.customer}</td><td>${f.action === 'cancel' ? 'Cancel the duplicate' : 'Send the usage'}${f.confidence === 'potential' ? ' (potential)' : ''}</td><td class="num">${impact(f.amountMinor, d, r.currency)}</td></tr>`)}
</tbody></table>` : ''}
${c.delivery ? html`<p>Delivery to ${P === 'The provider' ? 'the provider' : P}: ${c.delivery.events} event${c.delivery.events === 1 ? '' : 's'} · median ${secs(c.delivery.p50Seconds)} · 95% within ${secs(c.delivery.p95Seconds)} · slowest ${secs(c.delivery.maxSeconds)}${c.delivery.afterClose ? ` · ${c.delivery.afterClose} arrived after the close` : ''}</p>` : ''}
${c.notes.length ? html`<ul>${c.notes.map((n) => html`<li>${n}</li>`)}</ul>` : ''}`;
}

/** On the overview, while the latest run's invoice is still open. */
export function closeBanner(base: string, r: RunRow, now: Date): Raw {
  const c = r.close;
  if (!c || c.state === 'closed' || Date.parse(c.closesAt) <= now.getTime() || c.fixable.length === 0) return html``;
  const P = PROVIDER[c.provider ?? ''] ?? 'The provider';
  return html`<div class="flash banner warn"><span><strong>${P} closes the invoice for ${period(r.period_start, r.period_end)} at ${when(c.closesAt)}.</strong>
${c.fixable.length} finding${c.fixable.length === 1 ? '' : 's'}${c.fixableUnderMinor ? ` (${money(c.fixableUnderMinor, r.minor_unit_digits, r.currency)} not billed, confirmed)` : ''} can still be fixed the normal way until then, as of the run at ${when(r.generated_at)}.
<a href="${base}/runs/${r.id}">See what to send</a></span></div>`;
}

export function runPage(base: string, r: RunRow & { warnings: string[]; not_checked: string[] }, anomalies: AnomalyRow[] = [], review?: { csrf: string }): Raw {
  const s = r.summary;
  return html`<header class="page-head"><h1>Reconciliation for ${period(r.period_start, r.period_end)}</h1><p class="sub">Uploaded ${when(r.uploaded_at)}. ${s.discrepancies === 0 ? 'No discrepancies: everything this run compared was billed as recorded.' : `${s.discrepancies} finding${s.discrepancies === 1 ? '' : 's'}, ${r.new_count} new.`}</p></header>
<dl class="facts">
  <dt>Period</dt><dd>${period(r.period_start, r.period_end)}</dd>
  <dt>Generated</dt><dd>${when(r.generated_at)}${r.cli_version ? ` · CLI ${r.cli_version}` : ''}</dd>
  <dt>Plan</dt><dd>${r.plan}</dd>
  ${Object.entries(r.sources).map(([k, v]) => html`<dt>${k}</dt><dd>${v}</dd>`)}
  <dt>Ledger</dt><dd>${s.ledgerRecords} records, ${s.ledgerUnits} units${s.billedUnits === null ? '' : `, ${s.billedUnits} billed`}</dd>
  <dt>Findings</dt><dd>${s.discrepancies}, ${r.new_count} new</dd>
  <dt>Confirmed</dt><dd>${impact(s.confirmedUnderBilledMinor, r.minor_unit_digits, r.currency)} not billed · ${impact(-s.confirmedOverBilledMinor, r.minor_unit_digits, r.currency)} over-billed</dd>
</dl>
<p><a href="${base}/discrepancies?period=${encodeURIComponent(`${new Date(r.period_start).toISOString()}/${new Date(r.period_end).toISOString()}`)}">Findings for this period</a></p>
${closeSection(r)}
${anomalies.length ? html`<h2>Unusual usage</h2>${anomaliesTable(anomalies, review ? { base, csrf: review.csrf, back: `runs/${r.id}` } : undefined)}` : ''}
${r.warnings.length ? html`<h2>Warnings</h2><ul>${r.warnings.map((w) => html`<li>${w}</li>`)}</ul>` : ''}
${(r as RunRow & { compared?: string[] }).compared?.length ? html`<h2>Compared</h2><ul>${(r as RunRow & { compared?: string[] }).compared!.map((w) => html`<li>${w}</li>`)}</ul>` : ''}
<h2>Not compared</h2><ul>${r.not_checked.map((w) => html`<li>${w}</li>`)}</ul>`;
}

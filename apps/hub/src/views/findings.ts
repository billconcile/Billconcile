/** Findings: the list, one finding and its decisions, customers, evidence packs. Split out of pages.ts (review R6). */
import { email, html, raw, type Raw } from './html.js';
import { isStripeDashboardUrl } from '@billconcile/core';
import type { CustomerPeriod } from '../queries.js';
import { money } from '../money.js';
import type { CustomerRow, DiscrepancyRow, Filters, RunRow } from '../queries.js';
import { RESOLUTION_LABELS, WORKFLOW, WORKFLOW_HELP, WORKFLOW_LABELS, isActiveStatus, workflowOf, type CauseRow } from '../queries.js';
import { categoryLabel, causeInfo } from '@billconcile/core';
import type { EvidenceRow } from '../evidence.js';
import { day, when, period, printHint, csrfField, impact, chip, confidenceChip, statusChip, isSmall, isSmallCause, smallLine, evidenceLabel, workflowOptions, causeTitle, causeMoney, resolutionFields, PATHS } from './parts.js';


export function discrepanciesPage(base: string, rows: DiscrepancyRow[], f: Filters, facets: { categories: string[]; customers: string[]; periods: { start: Date; end: Date }[] }, digits: number, query: string,
  extra: { causes: CauseRow[]; csrf: string; canEdit: boolean; materialityMinor?: number; showSmall?: boolean } = { causes: [], csrf: '', canEdit: false }): Raw {
  const currency = rows[0]?.currency ?? null;
  // The waiting-for-approval view is a queue of decisions to make: nothing in it is folded away as small.
  const mat = extra.showSmall || f.pending ? 0 : (extra.materialityMinor ?? 0);
  const small = rows.filter((d) => isSmall(d, mat));
  const shown = mat ? rows.filter((d) => !isSmall(d, mat)) : rows;
  const smallCauses = extra.causes.filter((g) => isSmallCause(g, mat));
  const causesShown = mat && !f.group ? extra.causes.filter((g) => !isSmallCause(g, mat)) : extra.causes;
  const showSmallHref = `${base}/discrepancies?${query ? `${query}&` : ''}small=1`;
  const opt = (v: string, cur: string | undefined, label = v) => html`<option value="${v}"${v === (cur ?? '') ? raw(' selected') : ''}>${label}</option>`;
  return html`<h1>Discrepancies</h1>
<form class="filters" method="get">
  <label>Status <select name="status">${opt('', f.status, 'any')}${WORKFLOW.map((w) => opt(w, f.status, WORKFLOW_LABELS[w]))}</select></label>
  <label>Confidence <select name="confidence">${opt('', f.confidence, 'any')}${['confirmed', 'potential', 'investigate'].map((s) => opt(s, f.confidence))}</select></label>
  <label>Category <select name="category">${opt('', f.category, 'any')}${facets.categories.map((s) => opt(s, f.category, categoryLabel(s)))}</select></label>
  <label>Customer <select name="customer">${opt('', f.customer, 'any')}${facets.customers.map((s) => opt(s, f.customer))}</select></label>
  <label>Recovery <select name="path">${opt('', f.path, 'any')}${PATHS.map((p) => opt(p.key, f.path, p.title))}${opt('other', f.path, 'Setup fixes, no money')}</select></label>
  ${f.provider ? html`<input type="hidden" name="provider" value="${f.provider}">` : ''}
  <label>Period <select name="period">${opt('', f.period, 'any')}${facets.periods.map((p) => opt(`${new Date(p.start).toISOString()}/${new Date(p.end).toISOString()}`, f.period, period(p.start, p.end)))}</select></label>
  <label class="check"><input type="checkbox" name="active" value="1"${f.active ? raw(' checked') : ''}> Only open and still detected</label>
  <label class="check"><input type="checkbox" name="assignee" value="me"${f.assignee ? raw(' checked') : ''}> Assigned to me</label>
  <label class="check"><input type="checkbox" name="pending" value="1"${f.pending ? raw(' checked') : ''}> Waiting for approval</label>
  <button>Filter</button>
  <a class="btn ghost" href="${base}/discrepancies.csv${query ? `?${query}` : ''}">Export CSV</a>
  <a class="btn ghost" href="${base}/charges.csv${f.period ? `?period=${encodeURIComponent(f.period)}` : ''}" title="Open, confirmed findings to bill or credit by hand">Charges to bill (CSV)</a>
  ${f.group ? html`<input type="hidden" name="group" value="${f.group}"><a href="${base}/discrepancies?active=1">Show all causes</a>` : ''}
  ${extra.showSmall ? html`<input type="hidden" name="small" value="1">` : ''}
</form>
${extra.causes.length ? html`<h2>${f.group ? 'Cause' : 'Open findings by cause'}</h2>
<div class="cause-list">${causesShown.map((g) => html`<section class="cause">
  <h3><a href="${base}/discrepancies?active=1&amp;group=${g.group_id}">${causeTitle(g)}</a></h3>
  <p>${causeMoney(g, digits, currency)}</p>
  ${causeInfo(g.cause).advice ? html`<p class="muted">${causeInfo(g.cause).advice}</p>` : ''}
  ${extra.canEdit ? html`<details><summary>Decide for all ${g.findings} open findings</summary>
  <form method="post" action="${base}/discrepancies/bulk" class="inline"><input type="hidden" name="csrf" value="${extra.csrf}"><input type="hidden" name="group" value="${g.group_id}">
    <select name="status" aria-label="Status">${workflowOptions(undefined, false)}</select>
    ${resolutionFields(`g${g.group_id}`)}
    <input name="note" maxlength="2000" placeholder="Note" aria-label="Note"><button>Apply</button>
  </form><p class="muted">Findings already recovered, accepted or marked false positive are left as they are. Recovered records each finding's own amount.</p></details>` : ''}
</section>`)}${smallCauses.length && !f.group ? html`<p class="muted folded">${smallLine(smallCauses.length, smallCauses.reduce((t, g) => t + Math.abs(Number(g.confirmed)) + Math.abs(Number(g.potential)), 0), mat, digits, currency, null, 'smaller cause')} Their findings are folded below.</p>` : ''}</div>` : ''}
${rows.length === 0 ? html`<p class="muted">No discrepancies match.</p>` : html`<h2>Findings</h2>
<form method="post" action="${base}/discrepancies/bulk"><input type="hidden" name="csrf" value="${extra.csrf}">
<div class="scroll"><table>
<thead><tr>${extra.canEdit ? html`<th><span class="sr">Select</span></th>` : ''}<th>Impact</th><th>Confidence</th><th>Category</th><th>Customer</th><th>Finding</th><th>Period</th><th>Status</th></tr></thead>
<tbody>${shown.map((d) => html`<tr class="${d.still_detected ? '' : 'gone'}">
  ${extra.canEdit ? html`<td><input type="checkbox" name="id" value="${d.id}" aria-label="Select ${d.id}"${isActiveStatus(d.status) ? '' : raw(' disabled')}></td>` : ''}
  <td class="num">${impact(d.impact_minor, digits, d.currency)}</td><td>${confidenceChip(d.confidence)}</td><td>${categoryLabel(d.category)}</td>
  <td class="mono"><a href="${base}/customers/${encodeURIComponent(d.customer)}">${d.customer_name ? html`${d.customer_name}<br><span class="muted">${d.customer}</span>` : d.customer}</a>${d.dimension ? html`<br><span class="muted">${d.dimension}</span>` : ''}</td><td><a href="${base}/discrepancies/${d.id}">${d.title}</a>${d.still_detected ? '' : html` <span class="muted">(no longer detected)</span>`}</td>
  <td>${period(d.period_start, d.period_end)}</td><td>${statusChip(d.status, d.resolution)}${d.pending ? html`<br>${chip(`${WORKFLOW_LABELS[workflowOf(d.pending.status, d.pending.resolution)]}: waiting for approval`, 'warn')}` : ''}${d.recovery_deadline && isActiveStatus(d.status) && new Date(d.recovery_deadline) > new Date() ? html`<br><span class="deadline">${d.recovery_action === 'cancel' ? 'cancel' : 'send'} by ${day(d.recovery_deadline)}</span>` : ''}${d.assignee_email ? html`<br><span class="muted">${email(d.assignee_email)}</span>` : ''}</td>
</tr>`)}${small.length ? html`<tr class="folded"><td colspan="${extra.canEdit ? 8 : 7}">${smallLine(small.length, small.reduce((t, d) => t + Math.abs(Number(d.impact_minor)), 0), mat, digits, currency, showSmallHref)}</td></tr>` : ''}</tbody></table></div>
${extra.showSmall && (extra.materialityMinor ?? 0) > 0 ? html`<p class="muted">Showing every finding, small ones included. <a href="${base}/discrepancies${query ? `?${query.replace(/(^|&)small=1/, '').replace(/^&/, '')}` : ''}">Fold the small ones</a>.</p>` : ''}
${extra.canEdit ? html`<div class="inline bulk"><span>Selected findings:</span>
  <select name="status" aria-label="Status">${workflowOptions(undefined, false)}</select>
  ${resolutionFields('sel')}
  <input name="note" maxlength="2000" placeholder="Note" aria-label="Note"><button>Apply to selected</button></div>` : ''}
</form>
<p class="muted">+ is revenue not billed, − is billed in excess. Investigate items are sized in their findings but never counted as exposure.</p>`}`;
}

/** A quantity in its unit, or an amount in money (findings measured in minor units). */
const measured = (v: string, d: DiscrepancyRow, digits: number) => (d.measure === 'amount_minor' && /^-?\d+$/.test(v) ? money(v, digits, d.currency) : `${v} units`);

/** How the amount was worked out, in words; the formula itself stays under Technical detail. */
function plainMethod(d: DiscrepancyRow, digits: number): Raw {
  const conf = d.confidence === 'confirmed' ? 'Your data proves this difference.' : d.confidence === 'potential' ? "This rests on Billconcile's model of the provider's rules, so it is not counted as confirmed until checked." : 'Billconcile cannot explain this difference, so no amount is counted.';
  if (d.impact_minor === null) return html`Not priced. ${conf}`;
  const amt = money(BigInt(d.impact_minor) < 0n ? -BigInt(d.impact_minor) : BigInt(d.impact_minor), digits, d.currency);
  const dir = BigInt(d.impact_minor) > 0n ? 'not billed' : BigInt(d.impact_minor) < 0n ? 'billed too much' : 'no money either way';
  if (d.measure === 'amount_minor') return html`The charge should have been ${measured(d.expected, d, digits)} and was ${measured(d.actual, d, digits)}: ${amt} ${dir}. ${conf}`;
  return html`Should have been ${measured(d.expected, d, digits)}, was ${measured(d.actual, d, digits)}. The difference is priced with your plan, at the tier where those units fall: ${amt} ${dir}. ${conf}`;
}

/** A settling decision proposed and waiting for a second person: what it would record, and approve / reject. */
function pendingDecision(base: string, d: DiscrepancyRow, digits: number, csrf: string, canEdit: boolean, meId: string | undefined): Raw {
  const p = d.pending!;
  const w = workflowOf(p.status, p.resolution);
  const amount = p.recovered_minor !== null ? BigInt(p.recovered_minor) : (BigInt(p.impact_minor) < 0n ? -BigInt(p.impact_minor) : BigInt(p.impact_minor));
  const how = w === 'recovered' ? html` (${RESOLUTION_LABELS[p.resolution as keyof typeof RESOLUTION_LABELS] ?? p.resolution}, ${money(amount, digits, d.currency)}${p.reference ? html`, document <span class="mono">${p.reference}</span>` : ''})` : '';
  const mine = meId !== undefined && d.pending_by === meId;
  const field = csrfField(csrf);
  return html`<section class="pending" aria-labelledby="pending-h">
  <h3 id="pending-h">Waiting for a second approval</h3>
  <p>${p.rule === 'materiality' ? "The project's materiality rule" : p.source === 'upload' ? 'An uploaded report' : d.pending_by_email ? email(d.pending_by_email) : 'A former member'} proposed <b>${WORKFLOW_LABELS[w]}</b>${how}${d.pending_at ? html` ${when(d.pending_at)}` : ''}. Until a different member approves it, the finding stays ${WORKFLOW_LABELS[workflowOf(d.status, d.resolution)]} and counts as open.</p>
  ${p.note ? html`<blockquote>${p.note}</blockquote>` : ''}
  ${!canEdit ? '' : mine ? html`<p class="muted">You proposed this, so a different member approves it.</p>
  <form method="post" action="${base}/discrepancies/${d.id}/reject" class="inline">${field}<button class="btn ghost">Withdraw the proposal</button></form>`
    : html`<form method="post" action="${base}/discrepancies/${d.id}/approve" class="stack narrow">${field}
    <label for="ap-note">Note, optional</label><textarea id="ap-note" name="note" maxlength="2000" rows="2"></textarea>
    <p class="muted">Approving applies it as proposed and records your name with it. Nothing is sent to the billing provider.</p>
    <button>Approve</button>
  </form>
  <form method="post" action="${base}/discrepancies/${d.id}/reject" class="inline">${field}<input name="note" maxlength="2000" placeholder="Why, optional" aria-label="Reason for rejecting"><button class="btn ghost">Reject</button></form>`}
</section>`;
}

export function discrepancyPage(base: string, d: DiscrepancyRow, history: { run_id: string; uploaded_at: Date; confidence: string; impact_minor: string | number | null; is_new: boolean }[], digits: number, csrf: string, canEdit: boolean,
  assignees: { id: string; email: string }[] = [], comments: { id: string; body: string; created_at: Date; email: string | null }[] = [],
  quick: { action: 'acknowledge' | 'assign-me' | null; userId?: string; requireSecond?: boolean; evidenceId?: string } = { action: null }): Raw {
  const confirm = !canEdit || !quick.action ? ''
    : quick.action === 'acknowledge'
      ? html`<form method="post" action="${base}/discrepancies/${d.id}/status" class="flash banner">${csrfField(csrf)}<input type="hidden" name="status" value="acknowledged"><input type="hidden" name="note" value="${d.status_note ?? ''}"><span>Mark this finding as acknowledged?</span> <button>Acknowledge</button></form>`
      : html`<form method="post" action="${base}/discrepancies/${d.id}/assign" class="flash banner">${csrfField(csrf)}<input type="hidden" name="assignee" value="${quick.userId ?? ''}"><span>Assign this finding to yourself?</span> <button>Assign to me</button></form>`;
  return html`<p><a href="${base}/discrepancies">← Discrepancies</a></p>
${confirm}
<h1>${d.title}</h1>
${printHint}
<p>${confidenceChip(d.confidence)} ${chip(d.severity, 'neutral')} ${statusChip(d.status, d.resolution)} ${d.still_detected ? '' : chip('no longer detected', 'ok')}</p>
<dl class="facts">
  <dt>Impact</dt><dd>${impact(d.impact_minor, digits, d.currency)}</dd>
  <dt>How it was worked out</dt><dd>${plainMethod(d, digits)}<details class="tech"><summary>Technical detail</summary><p class="mono">${d.method}</p><p class="muted">Category <span class="mono">${d.category}</span>${d.cause ? html` · cause <span class="mono">${d.cause}</span>` : ''} · severity ${d.severity}</p></details></dd>
  <dt>Customer</dt><dd><a class="mono" href="${base}/customers/${encodeURIComponent(d.customer)}">${d.customer_name ? `${d.customer_name} (${d.customer})` : d.customer}</a></dd>
  ${d.dimension ? html`<dt>Priced by</dt><dd class="mono">${d.dimension}</dd>` : ''}
  <dt>Type</dt><dd>${categoryLabel(d.category)}</dd>
  <dt>Period</dt><dd>${period(d.period_start, d.period_end)}</dd>
  <dt>Should have been</dt><dd>${measured(d.expected, d, digits)}</dd>
  <dt>Was</dt><dd>${measured(d.actual, d, digits)}</dd>
  <dt>First detected</dt><dd>${when(d.first_detected_at)}</dd>
  <dt>Last seen</dt><dd>${when(d.last_seen_at)}</dd>
  <dt>ID</dt><dd class="mono">${d.id}</dd>
</dl>
${d.recovery_text ? html`<h2>How to recover</h2><p class="recover">${d.recovery_text}${d.recovery_deadline && new Date(d.recovery_deadline) > new Date() ? html` <span class="deadline">Deadline ${when(d.recovery_deadline)}</span>` : ''}</p>` : ''}
<h2>Evidence</h2>
<ul class="evidence">${d.evidence.map((e) => html`<li><b>${evidenceLabel(e.kind)}</b> <span class="mono muted">${e.ref}</span>${isStripeDashboardUrl(e.url) ? html` · <a href="${e.url}" rel="noopener noreferrer" target="_blank">Open in Stripe</a>` : ''}<br>${e.detail}</li>`)}</ul>
${quick.evidenceId ? html`<p><a href="${base}/evidence/${quick.evidenceId}">Open the evidence pack</a> for ${d.customer_name ?? d.customer} in this period: usage by day, every event, what was sent, counted and invoiced.</p>` : ''}
<h2>Assigned to</h2>
${canEdit ? html`<form method="post" action="${base}/discrepancies/${d.id}/assign" class="inline">${csrfField(csrf)}
  <select name="assignee" aria-label="Assignee"><option value="">Nobody</option>${assignees.map((m) => html`<option value="${m.id}"${m.id === d.assignee_id ? raw(' selected') : ''}>${email(m.email)}</option>`)}</select><button>Assign</button>
</form>` : html`<p>${d.assignee_email ? email(d.assignee_email) : 'Nobody'}</p>`}
<h2>Status</h2>
${d.status_at ? html`<p class="muted">Set to ${WORKFLOW_LABELS[workflowOf(d.status, d.resolution)]} ${when(d.status_at)}${d.status_by_email ? html` by ${email(d.status_by_email)}` : d.accepted_by_rule ? " by the project's materiality rule" : ''}${d.approved_at ? html`, approved ${when(d.approved_at)}${d.approved_by_email ? html` by ${email(d.approved_by_email)}` : ''}` : ''}.</p>` : ''}
${d.status_note ? html`<blockquote>${d.status_note}</blockquote>` : ''}
${d.status === 'resolved' && d.resolution && workflowOf(d.status, d.resolution) === 'recovered' ? html`<p>How: <b>${RESOLUTION_LABELS[d.resolution as keyof typeof RESOLUTION_LABELS] ?? d.resolution}</b>${d.recovered_minor !== null ? html` · recovered ${money(d.recovered_minor, digits, d.currency)}` : ''}${d.recovered_ref ? html` · document <span class="mono">${d.recovered_ref}</span>` : (d.resolution === 'invoiced' || d.resolution === 'credited') ? html` · <span class="under">no document recorded: not counted as recovered</span>` : ''}</p>` : ''}
${d.pending ? pendingDecision(base, d, digits, csrf, canEdit, quick.userId) : ''}
${canEdit ? html`<form method="post" action="${base}/discrepancies/${d.id}/status" class="stack narrow">${csrfField(csrf)}
  <label for="status">Status</label>
  <select id="status" name="status">${workflowOptions(workflowOf(d.status, d.resolution))}</select>
  <ul class="muted workflow-help">${WORKFLOW.map((w) => html`<li><b>${WORKFLOW_LABELS[w]}</b>: ${WORKFLOW_HELP[w]}</li>`)}</ul>
  ${resolutionFields('d', d.resolution, d.recovered_ref)}
  <label for="recovered">If recovered, the amount (${d.currency.toUpperCase()})</label>
  <input id="recovered" name="recovered" inputmode="decimal" placeholder="${d.impact_minor === null ? '' : money(BigInt(d.impact_minor) < 0n ? -BigInt(d.impact_minor) : BigInt(d.impact_minor), digits, null)}">
  <p class="muted">Empty: the finding's own amount when it was billed, credited or corrected; nothing otherwise.</p>
  <label for="note">Note</label><textarea id="note" name="note" maxlength="2000" rows="3">${d.status_note ?? ''}</textarea>
  ${quick.requireSecond && d.impact_minor !== null && BigInt(d.impact_minor) !== 0n ? html`<p class="muted">Your organization requires a second approval: recovered, accepted risk and false positive are proposed here and apply once a different member approves.</p>` : ''}
  <button>Save</button>
  <p class="muted">The next <code>billconcile assure --upload</code> run reads these statuses, so recovered, accepted and false-positive findings stop failing your job.</p>
</form>` : html`<p class="muted">Viewers cannot change statuses.</p>`}
<h2 id="comments">Comments</h2>
${comments.length ? html`<ol class="comments">${comments.map((k) => html`<li><p class="muted">${k.email ? email(k.email) : 'A former member'}, ${when(k.created_at)}</p><blockquote>${k.body}</blockquote></li>`)}</ol>` : html`<p class="muted">No comments yet.</p>`}
${canEdit ? html`<form method="post" action="${base}/discrepancies/${d.id}/comments" class="stack narrow">${csrfField(csrf)}
  <label for="comment">Add a comment</label><textarea id="comment" name="body" maxlength="4000" rows="3" required></textarea>
  <button>Comment</button>
  <p class="muted">The assignee and earlier commenters get an email with a link, not the comment.</p>
</form>` : ''}
<h2>History</h2>
<div class="scroll"><table><thead><tr><th>Run</th><th>Confidence</th><th class="num">Impact</th><th></th></tr></thead>
<tbody>${history.map((h) => html`<tr><td><a href="${base}/runs/${h.run_id}">${when(h.uploaded_at)}</a></td><td>${h.confidence}</td><td class="num">${impact(h.impact_minor, digits, d.currency)}</td><td>${h.is_new ? 'first found' : ''}</td></tr>`)}</tbody></table></div>`;
}

export function customersPage(base: string, run: RunRow | null, rows: CustomerRow[]): Raw {
  if (!run) return html`<h1>Customers</h1><p class="muted">No runs yet.</p>`;
  const d = run.minor_unit_digits;
  return html`<h1>Customers</h1>
<p class="muted">As of the latest run for ${period(run.period_start, run.period_end)}, uploaded ${when(run.uploaded_at)}.</p>
<div class="scroll"><table>
<thead><tr><th>Customer</th><th>Plan</th><th class="num">Ledger usage</th><th class="num">Billed usage</th><th class="num">Invoiced usage</th><th class="num">Expected charge</th><th class="num">Invoiced</th><th class="num">Open findings</th><th class="num">Open impact</th></tr></thead>
<tbody>${rows.map((c) => html`<tr>
  <td class="mono"><a href="${base}/customers/${encodeURIComponent(c.customer)}">${(c as { customerName?: string }).customerName ? `${(c as { customerName?: string }).customerName} (${c.customer})` : c.customer}</a></td><td>${c.plan ?? run.plan}</td>
  <td class="num">${c.ledgerUsage}</td><td class="num">${c.billedUsage ?? '—'}</td><td class="num">${c.invoicedUsage ?? '—'}</td>
  <td class="num">${money(c.expectedChargeMinor, d, null)}</td><td class="num">${c.invoicedTotalMinor === null ? '—' : money(c.invoicedTotalMinor, d, null)}</td>
  <td class="num">${c.open || ''}</td><td class="num">${c.open ? impact(c.openImpactMinor, d, null) : ''}</td>
</tr>`)}</tbody></table></div>`;
}

export function customerPage(base: string, customer: string, x: { periods: CustomerPeriod[]; findings: DiscrepancyRow[]; name: string | null; recoveredMinor: number; currency: string | null; digits: number },
  opts: { materialityMinor?: number; showSmall?: boolean; evidence?: EvidenceRow[] } = {}): Raw {
  const d = x.digits;
  const c = x.currency;
  const open = x.findings.filter((f) => isActiveStatus(f.status) && f.still_detected);
  const sum = (rows: DiscrepancyRow[], pred: (n: number) => boolean) => rows.reduce((t, f) => (f.impact_minor !== null && pred(Number(f.impact_minor)) ? t + Number(f.impact_minor) : t), 0);
  const confirmed = open.filter((f) => f.confidence === 'confirmed');
  const potential = open.filter((f) => f.confidence === 'potential');
  const under = sum(confirmed, (n) => n > 0);
  const over = -sum(confirmed, (n) => n < 0);
  const potUnder = sum(potential, (n) => n > 0);
  const potOver = -sum(potential, (n) => n < 0);
  const mat = opts.showSmall ? 0 : (opts.materialityMinor ?? 0);
  const small = x.findings.filter((f) => isSmall(f, mat));
  const shown = mat ? x.findings.filter((f) => !isSmall(f, mat)) : x.findings;
  const noInvoices = x.periods.some((p) => p.invoicedTotalMinor === null);
  const self = `${base}/customers/${encodeURIComponent(customer)}`;
  return html`<p><a href="${base}/customers">← Customers</a></p>
<h1>${x.name ?? customer}</h1>
${x.name ? html`<p class="muted mono">${customer}</p>` : ''}
<div class="tiles">
  <div class="tile"><span class="label">Confirmed, not billed</span><strong class="${under ? 'under' : ''}">${money(under, d, c)}</strong><small>open, proven by the data</small></div>
  <div class="tile"><span class="label">Confirmed, over-billed</span><strong class="${over ? 'over' : ''}">${money(over, d, c)}</strong><small>open: refund and dispute exposure</small></div>
  <div class="tile"><span class="label">Potential</span><strong>${potUnder || potOver ? html`${potUnder ? money(potUnder, d, c) : ''}${potUnder && potOver ? ' / ' : ''}${potOver ? html`<span class="over">${money(potOver, d, c)}</span>` : ''}` : money(0, d, c)}</strong><small>${potential.length} open, not yet confirmed${potUnder && potOver ? ': not billed / over-billed' : potOver ? ', over-billed' : potUnder ? ', not billed' : ''}; never added to confirmed</small></div>
  <div class="tile"><span class="label">Recovered</span><strong class="ok-text">${money(x.recoveredMinor, d, c)}</strong><small>billed after all, with the provider's invoice</small></div>
</div>
<p class="muted">${open.length} open finding${open.length === 1 ? '' : 's'}, ${x.findings.length} in all.</p>
<h2>Usage and charges by period</h2>
${x.periods.length ? html`<div class="scroll"><table><thead><tr><th>Period</th><th class="num">Your records</th><th class="num">Billed by the provider</th><th class="num">On the invoice</th><th class="num">Expected charge</th><th class="num">Invoiced</th><th class="num">Difference</th></tr></thead>
<tbody>${x.periods.map((p) => html`<tr><td>${period(p.period_start, p.period_end)}</td><td class="num">${p.ledgerUsage}</td><td class="num">${p.billedUsage ?? '—'}</td><td class="num">${p.invoicedUsage ?? '—'}</td>
<td class="num">${money(p.expectedChargeMinor, d, null)}</td><td class="num">${p.invoicedTotalMinor === null ? '—' : money(p.invoicedTotalMinor, d, null)}</td>
<td class="num">${p.invoicedTotalMinor === null ? '' : p.invoicedTotalMinor === p.expectedChargeMinor ? html`<span class="muted">0</span>` : html`<span class="${p.invoicedTotalMinor < p.expectedChargeMinor ? 'under' : 'over'}">${p.invoicedTotalMinor > p.expectedChargeMinor ? '+' : ''}${money(p.invoicedTotalMinor - p.expectedChargeMinor, d, null)}</span>`}</td></tr>`)}</tbody></table></div>
<p class="muted">Charges in ${(c ?? '').toUpperCase()}. Expected is your plan's price of the usage in your records. Difference is invoiced minus expected.${noInvoices ? ' A dash means the run did not read invoices for that period, so only usage was compared; add invoices to the config to compare charges.' : ''}</p>` : html`<p class="muted">No runs include this customer.</p>`}
<h2>Findings</h2>
${x.findings.length ? html`<div class="scroll"><table><thead><tr><th>Impact</th><th>Confidence</th><th>Finding</th><th>Period</th><th>Status</th></tr></thead>
<tbody>${shown.map((f) => html`<tr class="${f.still_detected ? '' : 'gone'}"><td class="num">${impact(f.impact_minor, d, f.currency)}</td><td>${confidenceChip(f.confidence)}</td>
<td><a href="${base}/discrepancies/${f.id}">${f.title}</a>${f.recovery_text && isActiveStatus(f.status) ? html`<br><span class="muted">${f.recovery_text}</span>` : ''}</td>
<td>${period(f.period_start, f.period_end)}</td><td>${statusChip(f.status, f.resolution)}</td></tr>`)}${small.length ? html`<tr class="folded"><td colspan="5">${smallLine(small.length, small.reduce((t, f) => t + Math.abs(Number(f.impact_minor)), 0), mat, d, c, `${self}?small=1`)}</td></tr>` : ''}</tbody></table></div>` : html`<p class="muted">No findings for this customer.</p>`}
<h2>Evidence packs</h2>
${opts.evidence?.length ? html`<div class="scroll"><table><thead><tr><th>Period</th><th>Stored</th><th>Events CSV SHA-256</th><th></th></tr></thead>
<tbody>${opts.evidence.map((e) => html`<tr><td>${period(e.period_start, e.period_end)}</td><td>${when(e.uploaded_at)}</td><td class="mono hash">${e.events_sha256}</td><td><a href="${base}/evidence/${e.id}">Open</a></td></tr>`)}</tbody></table></div>
<p class="muted">What this customer used and was billed, from the run's own inputs: for a dispute or an audit. Each pack holds this customer's data only.</p>`
  : html`<p class="muted">None stored. Packs are kept here when the CLI runs with <code>--upload --evidence &lt;dir&gt; --upload-evidence</code>; without that flag no usage data is sent to the hub.</p>`}`;
}

/** One evidence pack: its Markdown as text, its hashes, and the two files to download. */
export function evidencePage(base: string, e: EvidenceRow & { markdown: string; intact: boolean }): Raw {
  return html`<p><a href="${base}/customers/${encodeURIComponent(e.customer)}">← ${e.customer}</a></p>
<h1>Evidence pack · ${period(e.period_start, e.period_end)}</h1>
${printHint}
${e.intact ? html`<p class="flash banner ok"><span>Both files match the SHA-256 hashes stored with them when they were uploaded.</span></p>` : html`<p class="flash warn">These files no longer match the hashes stored when they were uploaded. Do not rely on them; tell your administrator.</p>`}
<dl class="facts">
  <dt>Customer</dt><dd class="mono">${e.customer}</dd>
  <dt>Run</dt><dd><a href="${base}/runs/${e.run_id}">${e.run_id}</a></dd>
  <dt>Stored</dt><dd>${when(e.uploaded_at)}</dd>
  <dt>Events CSV</dt><dd class="mono hash">${e.events_sha256}</dd>
  <dt>Summary</dt><dd class="mono hash">${e.markdown_sha256}</dd>
</dl>
<p class="inline"><a class="btn" href="${base}/evidence/${e.id}/pack.md">Download the summary (.md)</a> <a class="btn ghost" href="${base}/evidence/${e.id}/events.csv">Download the events (.csv)</a></p>
<p class="muted">Opening and downloading packs is recorded in the audit log. Stored packs cannot be changed; they are deleted with their run when it passes the organization's retention.</p>
<pre class="evidence-md">${e.markdown}</pre>`;
}

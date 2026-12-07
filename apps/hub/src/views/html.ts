/**
 * Server-rendered HTML with escaping by default. Report contents (customer IDs, titles, evidence) come from
 * uploaded files, so every interpolated value is escaped unless it is a Raw built by this module.
 */
import { CSS_VERSION } from '../assets.js';

export class Raw {
  constructor(readonly value: string) {}
  toString(): string { return this.value; }
}

export function esc(v: unknown): string {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

type Part = Raw | string | number | boolean | null | undefined | Part[];

function render(v: Part): string {
  if (v instanceof Raw) return v.value;
  if (Array.isArray(v)) return v.map(render).join('');
  if (v === null || v === undefined || v === false) return '';
  return esc(v);
}

export function html(strings: TemplateStringsArray, ...values: Part[]): Raw {
  let out = strings[0]!;
  values.forEach((v, i) => { out += render(v) + strings[i + 1]!; });
  return new Raw(out);
}

export const raw = (s: string) => new Raw(s);

/** An email address Cloudflare must not rewrite: its "email obfuscation" needs a script our CSP refuses. */
export const email = (address: string) => html`${raw('<!--email_off-->')}${address}${raw('<!--/email_off-->')}`;

export interface PageContext {
  title: string;
  user?: { email: string };
  orgs?: { orgId: string; orgName: string }[];
  org?: { id: string; name: string; role: string };
  project?: { slug: string; name: string };
  projects?: { slug: string; name: string }[];
  nav?: 'overview' | 'close' | 'discrepancies' | 'audit' | 'customers' | 'runs' | 'connect' | 'settings' | 'reports';
  /** Counts for the navigation (open issues, fixable before the invoice closes), and whether data is arriving. */
  counts?: { open: number; beforeClose: number };
  integrations?: 'not_connected' | 'awaiting_first_run' | 'failing' | 'overdue' | 'healthy';
  /** Where a deep page sits: links shown above its heading, the page itself last (not a link). */
  trail?: { href?: string; label: string }[];
  csrf?: string;
  flash?: string;
  /** Move on to this address at once (meta refresh): used to leave a form post for another site; see /sso/start. */
  refresh?: string;
  /** Load /static/passkey.js (the route must also set c.set('scripts', true), which opens the CSP for it). */
  scripts?: boolean;
}

/** The mark: a tile with the trace of a number that drops and is found again. */
const MARK = raw('<svg class="brand-mark" width="24" height="24" viewBox="0 0 28 28" aria-hidden="true"><rect width="28" height="28" rx="7"/><path d="M6.5 18.5 11 12l3.2 4.2 3.2-7.4 4.1 9.7" fill="none" stroke="#fff" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/></svg>');

const icon = (paths: string) => raw(`<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`);
const ICONS: Record<NonNullable<PageContext['nav']>, Raw> = {
  overview: icon('<rect x="2" y="2" width="5" height="5" rx="1.2"/><rect x="9" y="2" width="5" height="5" rx="1.2"/><rect x="2" y="9" width="5" height="5" rx="1.2"/><rect x="9" y="9" width="5" height="5" rx="1.2"/>'),
  close: icon('<rect x="2.5" y="2" width="11" height="12" rx="1.8"/><path d="m5.6 8.4 1.7 1.7 3.1-3.5"/>'),
  discrepancies: icon('<path d="M8 2.4 14.2 13H1.8L8 2.4Z"/><path d="M8 6.6v2.8M8 11.3v.1"/>'),
  customers: icon('<circle cx="6" cy="5.4" r="2.4"/><path d="M1.6 13.4c.4-2.3 2.1-3.7 4.4-3.7s4 1.4 4.4 3.7M10.6 3.2a2.4 2.4 0 0 1 0 4.4M12.3 9.9c1.2.6 1.9 1.8 2.2 3.5"/>'),
  runs: icon('<circle cx="8" cy="8" r="6"/><path d="M8 4.6V8l2.4 1.5"/>'),
  connect: icon('<path d="M6.6 9.4a3 3 0 0 0 4.2 0l2.2-2.2A3 3 0 0 0 8.8 3l-.9.9"/><path d="M9.4 6.6a3 3 0 0 0-4.2 0L3 8.8A3 3 0 0 0 7.2 13l.9-.9"/>'),
  settings: icon('<path d="M2 4.5h6.5M12 4.5h2M2 11.5h2M7.5 11.5H14"/><circle cx="10.2" cy="4.5" r="1.7"/><circle cx="5.8" cy="11.5" r="1.7"/>'),
  audit: icon('<path d="M4 2h5.4l3.1 3.1V14H4z"/><path d="M9.2 2v3.3h3.3M6.3 8.4h3.9M6.3 10.9h3.9"/>'),
  reports: icon('<path d="M2.5 13.5h11"/><path d="M4.5 11V7.5M8 11V4M11.5 11V9"/>'),
};

/** The navigation's word for each health state of the project's data sources (shown beside Integrations). */
const HEALTH_NOTE: Record<NonNullable<PageContext['integrations']>, { text: string; kind: string } | null> = {
  not_connected: { text: 'Not connected', kind: 'info' },
  awaiting_first_run: { text: 'Waiting for data', kind: 'info' },
  failing: { text: 'Failing', kind: 'fail' },
  overdue: { text: 'Overdue', kind: 'warn' },
  healthy: null,
};

/**
 * Every page. Inside a project the header is the sidebar: organization and project, the main navigation, the account.
 * Elsewhere (sign-in, set-up, the Account page, errors) it is a plain bar across the top.
 */
export function layout(ctx: PageContext, body: Raw): string {
  const org = ctx.org;
  const project = ctx.project;
  const base = org && project ? `/o/${org.id}/p/${project.slug}` : '';
  // The label stays the link's only content, so it reads the same to tests and assistive technology; the icon sits
  // beside it and the link's ::after makes the whole row the target.
  const link = (key: NonNullable<PageContext['nav']>, href: string, label: string, after: Raw | string = '') => html`<span class="nav-item${ctx.nav === key ? ' current' : ''}">${ICONS[key]}<a href="${href}"${ctx.nav === key ? raw(' aria-current="page"') : ''}>${label}</a>${after}</span>`;
  const open = ctx.counts?.open ?? 0;
  const issuesBadge = open ? html`<span class="nav-count${ctx.counts?.beforeClose ? ' urgent' : ''}" title="${ctx.counts?.beforeClose ? `${open} open, ${ctx.counts.beforeClose} fixable before the invoice closes` : `${open} open`}"><span class="sr">: </span>${open}<span class="sr"> open${ctx.counts?.beforeClose ? `, ${ctx.counts.beforeClose} before the invoice closes` : ''}</span></span>` : '';
  const health = ctx.integrations ? HEALTH_NOTE[ctx.integrations] : null;
  const healthBadge = health ? html`<span class="nav-note ${health.kind}"><span class="sr">: </span>${health.text}</span>` : '';
  const projects = ctx.projects ?? [];
  return `<!doctype html>${html`<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${ctx.title} · Billconcile</title>
<link rel="preload" href="/static/fonts/ibm-plex-sans-latin-wght-normal.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/static/hub.css?v=${CSS_VERSION}">
${ctx.scripts ? raw('<script src="/static/passkey.js" defer></script>') : ''}
${ctx.refresh ? html`<meta http-equiv="refresh" content="0;url=${ctx.refresh}">` : ''}
</head><body class="${org && project ? 'app' : 'plain'}${ctx.nav ? ` at-${ctx.nav}` : ''}">
<a class="skip" href="#main">Skip to content</a>
<header class="top">
  <a class="brand" href="/">${MARK}Billconcile</a>
  ${org && project ? html`<div class="crumbs"><span class="org">${org.name}</span>${projects.length > 1 ? html`<span class="projects">${projects.map((p) => html`<a href="/o/${org.id}/p/${p.slug}"${p.slug === project.slug ? raw(' aria-current="page"') : ''}>${p.name}</a>`)}</span>` : html`<span class="project">${project.name}</span>`}</div>
  <nav class="main" aria-label="Main">
    ${link('overview', base, 'Overview')}${link('discrepancies', `${base}/discrepancies?active=1`, 'Issues', issuesBadge)}${link('customers', `${base}/customers`, 'Customers')}
    ${link('runs', `${base}/runs`, 'Reconciliations')}${link('close', `${base}/close`, 'Month-end close')}${link('reports', `${base}/reports`, 'Reports')}
    <span class="nav-rule" aria-hidden="true"></span>
    ${link('connect', `${base}/connect`, 'Integrations', healthBadge)}${link('settings', `/o/${org.id}/settings`, 'Settings')}${['owner', 'admin', 'auditor'].includes(org.role) ? link('audit', `/o/${org.id}/audit`, 'Audit log') : ''}
  </nav>` : ''}
  ${ctx.user ? html`<form class="who" method="post" action="/logout"><input type="hidden" name="csrf" value="${ctx.csrf ?? ''}"><a href="/account" title="Your account: sessions, passkeys, sign-in methods">${email(ctx.user.email)}</a><button class="link">Sign out</button> <button class="link" formaction="/logout-all" title="Ends every session of yours, on every device">Sign out everywhere</button></form>` : ''}
</header>
<main class="wrap" id="main">
${ctx.trail?.length ? html`<nav class="trail" aria-label="Breadcrumb"><ol>${ctx.trail.map((t, i) => html`<li>${t.href && i < ctx.trail!.length - 1 ? html`<a href="${t.href}">${t.label}</a>` : html`<span aria-current="page">${t.label}</span>`}</li>`)}</ol></nav>` : ''}
${ctx.flash ? html`<p class="flash" role="status">${ctx.flash}</p>` : ''}
${body}
</main>
</body></html>`}`;
}

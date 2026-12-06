/**
 * Server-rendered HTML with escaping by default. Report contents (customer IDs, titles, evidence) come from
 * uploaded files, so every interpolated value is escaped unless it is a Raw built by this module.
 */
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
  nav?: 'overview' | 'close' | 'discrepancies' | 'audit' | 'customers' | 'runs' | 'connect' | 'settings';
  csrf?: string;
  flash?: string;
}

export function layout(ctx: PageContext, body: Raw): string {
  const base = ctx.org && ctx.project ? `/o/${ctx.org.id}/p/${ctx.project.slug}` : '';
  const link = (key: PageContext['nav'], href: string, label: string) => html`<a href="${href}"${ctx.nav === key ? raw(' aria-current="page"') : ''}>${label}</a>`;
  return `<!doctype html>${html`<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${ctx.title} · Billconcile</title>
<link rel="stylesheet" href="/static/hub.css">
</head><body>
<header class="top"><div class="wrap">
  <a class="brand" href="/">Billconcile</a>
  ${ctx.org && ctx.project ? html`<nav class="main" aria-label="Main">
    ${link('overview', base, 'Overview')}${link('close', `${base}/close`, 'Close')}${link('discrepancies', `${base}/discrepancies`, 'Discrepancies')}${link('customers', `${base}/customers`, 'Customers')}${link('runs', `${base}/runs`, 'Runs')}${link('connect', `${base}/connect`, 'Connect')}${link('settings', `/o/${ctx.org.id}/settings`, 'Settings')}
  </nav>` : ''}
  ${ctx.user ? html`<form class="who" method="post" action="/logout"><input type="hidden" name="csrf" value="${ctx.csrf ?? ''}"><span>${email(ctx.user.email)}</span><button class="link">Sign out</button> <button class="link" formaction="/logout-all" title="Ends every session of yours, on every device">Sign out everywhere</button></form>` : ''}
</div></header>
${ctx.org && ctx.project ? html`<div class="wrap crumbs">${ctx.org.name} · ${(ctx.projects ?? []).length > 1 ? html`<span class="projects">${(ctx.projects ?? []).map((p) => html`<a href="/o/${ctx.org!.id}/p/${p.slug}"${p.slug === ctx.project!.slug ? raw(' aria-current="page"') : ''}>${p.name}</a>`)}</span>` : ctx.project.name}</div>` : ''}
<main class="wrap">
${ctx.flash ? html`<p class="flash" role="status">${ctx.flash}</p>` : ''}
${body}
</main>
</body></html>`}`;
}

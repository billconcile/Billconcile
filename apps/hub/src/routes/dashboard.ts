/** The project pages: overview, findings and decisions, customers, evidence packs, runs, and connecting a project. Moved out of app.ts unchanged (review R6). */
import { type Context } from 'hono';
import { membershipsOf, ROLE_RANK } from '../auth.js';
import { createOrganization, createToken, HubError, listMembers, listProjects } from '../orgs.js';
import { ingestReport } from '../reports.js';
import { reviewAnomaly } from '../anomalies.js';
import { evidenceFor, evidenceForPeriod, readEvidence } from '../evidence.js';
import { assign, bulkSetStatus, customerDetail, removeSample, trend, causes, customers, discrepanciesCsv, chargesToBillCsv, facets, getDiscrepancy, listComments, addComment, getRun, listDiscrepancies, listRuns, overview, exposure, setStatus, approveDecision, rejectDecision, pendingCount } from '../queries.js';
import { parseMajorToMinor } from '../money.js';
import { sampleReport } from '../sample.js';
import { ANOMALY_COLUMNS, type AnomalyRow, type FailureRow, connectPage, customerPage, customersPage, evidencePage, discrepanciesPage, discrepancyPage, onboardingPage, overviewPage, runPage, runsPage } from '../views/pages.js';
import { type HubContext, type Env } from './shared.js';
import { errorText } from '../log.js';

export function registerDashboardRoutes(h: HubContext): void {
  const { app, cfg, db, log, now, csrfFor, page, requireUser, projectAccess, materialityOf, filtersFrom } = h;

  app.get('/', async (c) => {
    const user = c.get('user');
    if (!user) return c.redirect('/login', 303);
    const memberships = await membershipsOf(db, user.userId);
    if (memberships.length === 0) return c.redirect('/onboarding', 303);
    const first = memberships[0]!;
    const projects = await db.tenant(first.orgId, (tx) => listProjects(tx), user.userId);
    return c.redirect(`/o/${first.orgId}/p/${projects[0]!.slug}`, 303);
  });

  app.get('/onboarding', (c) => {
    requireUser(c);
    return page(c, { title: 'Set up' }, onboardingPage(csrfFor(c.get('session')!)));
  });

  app.post('/onboarding', async (c) => {
    const user = requireUser(c);
    const body = await c.req.parseBody();
    try {
      const { orgId, projectSlug } = await createOrganization(db, user.userId, String(body.org ?? ''), String(body.project ?? ''));
      return c.redirect(`/o/${orgId}/p/${projectSlug}`, 303);
    } catch (err) {
      if (err instanceof HubError) return page(c, { title: 'Set up' }, onboardingPage(csrfFor(c.get('session')!), err.message), 400);
      throw err;
    }
  });

  app.get('/o/:org/p/:project', async (c) => {
    const a = await projectAccess(c);
    const at = now();
    const { o, runs, top, anomalies, trendRows, sample, exp, pending } = await db.tenant(a.m.orgId, async (tx) => {
      const ov = await overview(tx, a.project.id);
      return {
      o: ov, exp: await exposure(tx, a.project.id, ov.currency, at), runs: await listRuns(tx, a.project.id, 10), top: await causes(tx, a.project.id),
      trendRows: await trend(tx, a.project.id), pending: await pendingCount(tx, a.project.id),
      sample: (await tx.query('select 1 from runs where project_id = $1 and sample limit 1', [a.project.id])).length > 0,
      anomalies: await tx.query<AnomalyRow>(
        `select ${ANOMALY_COLUMNS} from usage_anomalies
         where project_id = $1 and period_end = (select max(period_end) from usage_anomalies where project_id = $1) order by customer limit 50`, [a.project.id]),
      };
    }, a.user.userId);
    return page(c, a.ctx('Overview', 'overview'), overviewPage(a.base, o, runs, ROLE_RANK[a.m.role] >= ROLE_RANK.admin, top, anomalies, { trend: trendRows, sample, csrf: csrfFor(c.get('session')!), now: at, exposure: exp, materialityMinor: materialityOf(a.project), pending, canReview: ROLE_RANK[a.m.role] >= ROLE_RANK.member }));
  });

  // Sample data: the repository's example, so a new project shows causes, recovery advice and alerts at once.
  app.post('/o/:org/p/:project/sample', async (c) => {
    const a = await projectAccess(c, 'admin');
    await ingestReport(db, { orgId: a.m.orgId, projectId: a.project.id, actor: { type: 'user', id: a.user.userId } }, JSON.stringify(sampleReport(now())), { now: now(), sample: true });
    return c.redirect(a.base, 303);
  });

  app.post('/o/:org/p/:project/sample/remove', async (c) => {
    const a = await projectAccess(c, 'admin');
    await db.tenant(a.m.orgId, (tx) => removeSample(tx, a.m.orgId, a.project.id, a.user.userId), a.user.userId);
    return c.redirect(a.base, 303);
  });

  app.get('/o/:org/p/:project/customers/:customer', async (c) => {
    const a = await projectAccess(c);
    const customer = decodeURIComponent(c.req.param('customer'));
    const x = await db.tenant(a.m.orgId, (tx) => customerDetail(tx, a.project.id, customer), a.user.userId);
    if (x.periods.length === 0 && x.findings.length === 0) throw new HubError('No such customer in this project', 404);
    const evidence = await db.tenant(a.m.orgId, (tx) => evidenceFor(tx, a.project.id, customer), a.user.userId);
    return page(c, a.ctx(x.name ?? customer, 'customers'), customerPage(a.base, customer, x, { materialityMinor: materialityOf(a.project), showSmall: c.req.query('small') === '1', evidence }));
  });

  app.get('/o/:org/p/:project/discrepancies', async (c) => {
    const a = await projectAccess(c);
    const f = filtersFrom(c);
    const { rows, fac, digits, groups } = await db.tenant(a.m.orgId, async (tx) => ({
      rows: await listDiscrepancies(tx, a.project.id, f), fac: await facets(tx, a.project.id), digits: (await overview(tx, a.project.id)).minorUnitDigits,
      groups: await causes(tx, a.project.id, f),
    }), a.user.userId);
    const query = new URL(c.req.url).search.slice(1);
    return page(c, a.ctx('Discrepancies', 'discrepancies'), discrepanciesPage(a.base, rows, f, fac, digits, query, {
      // Causes group open findings; the waiting-for-approval view is a list of decisions, so it shows none.
      causes: f.pending ? [] : f.group ? groups.filter((g) => g.group_id === f.group) : groups, csrf: csrfFor(c.get('session')!), canEdit: ROLE_RANK[a.m.role] >= ROLE_RANK.member,
      materialityMinor: materialityOf(a.project), showSmall: c.req.query('small') === '1',
    }));
  });

  app.get('/o/:org/p/:project/discrepancies.csv', async (c) => {
    const a = await projectAccess(c);
    const f = filtersFrom(c);
    const csv = await db.tenant(a.m.orgId, async (tx) => discrepanciesCsv(await listDiscrepancies(tx, a.project.id, f, 50_000), (await overview(tx, a.project.id)).minorUnitDigits), a.user.userId);
    c.header('Content-Type', 'text/csv; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="discrepancies-${a.project.slug}.csv"`);
    return c.body(csv);
  });

  // Confirmed findings to bill or credit by hand, for finance (the period filter applies; the rest is fixed).
  app.get('/o/:org/p/:project/charges.csv', async (c) => {
    const a = await projectAccess(c);
    const f = filtersFrom(c);
    const csv = await db.tenant(a.m.orgId, async (tx) => chargesToBillCsv(
      await listDiscrepancies(tx, a.project.id, { confidence: 'confirmed', active: true, ...(f.period ? { period: f.period } : {}) }, 50_000),
      (await overview(tx, a.project.id)).minorUnitDigits,
    ), a.user.userId);
    c.header('Content-Type', 'text/csv; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="charges-${a.project.slug}.csv"`);
    return c.body(csv);
  });

  // Evidence packs: a page, and the two files as stored. Every read is audited.
  app.get('/o/:org/p/:project/evidence/:id', async (c) => {
    const a = await projectAccess(c);
    const e = await db.tenant(a.m.orgId, (tx) => readEvidence(tx, a.m.orgId, a.project.id, c.req.param('id'), { type: 'user', id: a.user.userId }, 'page'), a.user.userId);
    return page(c, a.ctx('Evidence pack', 'customers'), evidencePage(a.base, e));
  });

  app.get('/o/:org/p/:project/evidence/:id/:file{pack\\.md|events\\.csv}', async (c) => {
    const a = await projectAccess(c);
    const csv = c.req.param('file') === 'events.csv';
    const e = await db.tenant(a.m.orgId, (tx) => readEvidence(tx, a.m.orgId, a.project.id, c.req.param('id'), { type: 'user', id: a.user.userId }, csv ? 'csv' : 'markdown'), a.user.userId);
    const name = `${e.customer.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80)}-${new Date(e.period_start).toISOString().slice(0, 10)}`;
    c.header('Content-Type', csv ? 'text/csv; charset=utf-8' : 'text/markdown; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="${name}${csv ? '-events.csv' : '.md'}"`);
    return c.body(csv ? e.events_csv : e.markdown);
  });

  app.get('/o/:org/p/:project/discrepancies/:id', async (c) => {
    const a = await projectAccess(c);
    const found = await db.tenant(a.m.orgId, async (tx) => ({ x: await getDiscrepancy(tx, a.project.id, c.req.param('id')), comments: await listComments(tx, a.project.id, c.req.param('id')), digits: (await overview(tx, a.project.id)).minorUnitDigits, members: await listMembers(tx),
      requireSecond: (await tx.query<{ r: boolean }>('select require_second_approval as r from organizations'))[0]?.r ?? false }), a.user.userId);
    const pack = found.x ? await db.tenant(a.m.orgId, (tx) => evidenceForPeriod(tx, a.project.id, found.x!.d.customer, found.x!.d.period_start, found.x!.d.period_end), a.user.userId) : null;
    if (!found.x) throw new HubError('No such discrepancy', 404);
    return page(c, a.ctx('Discrepancy', 'discrepancies'), discrepancyPage(a.base, found.x.d, found.x.history, found.digits, csrfFor(c.get('session')!), ROLE_RANK[a.m.role] >= ROLE_RANK.member,
      found.members.filter((m) => m.role !== 'viewer' && m.role !== 'auditor').map((m) => ({ id: m.user_id, email: m.email })), found.comments,
      // From an alert's link: one click to confirm, never a change on GET.
      { action: c.req.query('do') === 'acknowledge' || c.req.query('do') === 'assign-me' ? c.req.query('do') as 'acknowledge' | 'assign-me' : null, userId: a.user.userId, requireSecond: found.requireSecond, ...(pack ? { evidenceId: pack.id } : {}) }));
  });

  app.post('/o/:org/p/:project/discrepancies/:id/comments', async (c) => {
    const a = await projectAccess(c, 'member');
    const body = await c.req.parseBody();
    const id = c.req.param('id');
    const followers = await db.tenant(a.m.orgId, (tx) => addComment(tx, a.m.orgId, a.project.id, a.user.userId, id, String(body.body ?? '')), a.user.userId);
    const url = `${cfg.baseUrl}${a.base}/discrepancies/${id}`;
    // Followers hear that there is a new comment and where; the comment itself stays in the hub.
    for (const to of followers) {
      await cfg.mailer.send({ to, subject: `${a.user.email} commented on a billing finding in ${a.project.name}`, text: `${a.user.email} added a comment to a finding you follow in ${a.project.name}:\n\n${url}` })
        .catch((err: Error) => log.error('comment email failed', { error: errorText(err) }));
    }
    return c.redirect(`${a.base}/discrepancies/${id}#comments`, 303);
  });

  app.post('/o/:org/p/:project/discrepancies/:id/assign', async (c) => {
    const a = await projectAccess(c, 'member');
    const body = await c.req.parseBody();
    const target = String(body.assignee ?? '');
    const notify = await db.tenant(a.m.orgId, (tx) => assign(tx, a.m.orgId, a.project.id, a.user.userId, c.req.param('id'), target ? target : null), a.user.userId);
    if (notify && notify !== a.user.email) {
      const url = `${cfg.baseUrl}${a.base}/discrepancies/${c.req.param('id')}`;
      await cfg.mailer.send({ to: notify, subject: `${a.user.email} assigned you a billing discrepancy in ${a.project.name}`, text: `${a.user.email} asked you to look into a finding in ${a.project.name}:\n\n${url}` })
        .catch((err: Error) => log.error('assignment email failed', { error: errorText(err) }));
    }
    return c.redirect(`${a.base}/discrepancies/${c.req.param('id')}`, 303);
  });

  app.post('/o/:org/p/:project/discrepancies/:id/status', async (c) => {
    const a = await projectAccess(c, 'member');
    const body = await c.req.parseBody();
    await db.tenant(a.m.orgId, async (tx) => {
      const digits = (await overview(tx, a.project.id)).minorUnitDigits;
      const raw = String(body.recovered ?? '').trim();
      const recovered = raw === '' ? undefined : parseMajorToMinor(raw, digits);
      if (recovered === null) throw new HubError(`Enter the amount recovered as a number with at most ${digits} decimals`);
      await setStatus(tx, a.m.orgId, a.project.id, a.user.userId, c.req.param('id'), {
        status: String(body.status ?? ''), note: String(body.note ?? ''),
        ...(body.resolution ? { resolution: String(body.resolution) } : {}),
        ...(recovered !== undefined ? { recovered } : {}),
        ...(body.reference ? { reference: String(body.reference) } : {}),
      });
    }, a.user.userId);
    return c.redirect(`${a.base}/discrepancies/${c.req.param('id')}`, 303);
  });

  // Second approval of a decision on a finding: a different member approves (or rejects); the proposer may withdraw.
  app.post('/o/:org/p/:project/discrepancies/:id/approve', async (c) => {
    const a = await projectAccess(c, 'member');
    const body = await c.req.parseBody();
    await db.tenant(a.m.orgId, (tx) => approveDecision(tx, a.m.orgId, a.project.id, a.user.userId, c.req.param('id'), String(body.note ?? '')), a.user.userId);
    return c.redirect(`${a.base}/discrepancies/${c.req.param('id')}`, 303);
  });

  app.post('/o/:org/p/:project/discrepancies/:id/reject', async (c) => {
    const a = await projectAccess(c, 'member');
    const body = await c.req.parseBody();
    await db.tenant(a.m.orgId, (tx) => rejectDecision(tx, a.m.orgId, a.project.id, a.user.userId, c.req.param('id'), String(body.note ?? '')), a.user.userId);
    return c.redirect(`${a.base}/discrepancies/${c.req.param('id')}`, 303);
  });

  // One decision for a whole cause, or for the findings ticked in the list.
  app.post('/o/:org/p/:project/discrepancies/bulk', async (c) => {
    const a = await projectAccess(c, 'member');
    const body = await c.req.parseBody({ all: true });
    const ids = ([] as unknown[]).concat(body.id ?? []).map(String);
    const group = typeof body.group === 'string' && /^grp_[0-9a-f]{16}$/.test(body.group) ? body.group : undefined;
    const n = await db.tenant(a.m.orgId, (tx) => bulkSetStatus(tx, a.m.orgId, a.project.id, a.user.userId, { ...(group ? { group } : {}), ...(ids.length ? { ids } : {}) }, {
      status: String(body.status ?? ''), note: String(body.note ?? ''), ...(body.resolution ? { resolution: String(body.resolution) } : {}),
      ...(typeof body.reference === 'string' && body.reference ? { reference: body.reference } : {}),
    }), a.user.userId);
    log.info('bulk status change', { id: c.get('requestId'), applied: n.applied, proposed: n.proposed });
    return c.redirect(`${a.base}/discrepancies?active=1`, 303);
  });

  const renderConnect = async (c: Context<Env>, token?: string) => {
    const a = await projectAccess(c);
    return page(c, a.ctx('Connect', 'connect'), connectPage({
      base: a.base, baseUrl: cfg.baseUrl, projectName: a.project.name, canCreateToken: ROLE_RANK[a.m.role] >= ROLE_RANK.admin,
      csrf: csrfFor(c.get('session')!), settingsUrl: `/o/${a.m.orgId}/settings`, ...(token ? { token } : {}),
    }));
  };

  app.get('/o/:org/p/:project/connect', (c) => renderConnect(c));

  app.post('/o/:org/p/:project/connect/token', async (c) => {
    const a = await projectAccess(c, 'admin');
    const body = await c.req.parseBody();
    const secret = await createToken(db, a.m.orgId, a.user.userId, a.project.id, String(body.name ?? 'GitHub Actions'));
    return renderConnect(c, secret);
  });

  app.get('/o/:org/p/:project/customers', async (c) => {
    const a = await projectAccess(c);
    const r = await db.tenant(a.m.orgId, (tx) => customers(tx, a.project.id), a.user.userId);
    return page(c, a.ctx('Customers', 'customers'), customersPage(a.base, r.run, r.rows));
  });

  app.get('/o/:org/p/:project/runs', async (c) => {
    const a = await projectAccess(c);
    const { runs, failures } = await db.tenant(a.m.orgId, async (tx) => ({
      runs: await listRuns(tx, a.project.id, 200),
      failures: await tx.query<FailureRow>('select id, reported_at, period_start, period_end, message, cli_version from run_failures where project_id = $1 order by reported_at desc limit 50', [a.project.id]),
    }), a.user.userId);
    return page(c, a.ctx('Runs', 'runs'), runsPage(a.base, runs, failures));
  });

  app.get('/o/:org/p/:project/runs/:run', async (c) => {
    const a = await projectAccess(c);
    const { run, anomalies } = await db.tenant(a.m.orgId, async (tx) => {
      const run = await getRun(tx, a.project.id, c.req.param('run'));
      return { run, anomalies: run ? await tx.query<AnomalyRow>(`select ${ANOMALY_COLUMNS} from usage_anomalies where project_id = $1 and period_start = $2 and period_end = $3 order by customer`, [a.project.id, run.period_start, run.period_end]) : [] };
    }, a.user.userId);
    if (!run) throw new HubError('No such run', 404);
    return page(c, a.ctx('Run', 'runs'), runPage(a.base, run, anomalies, ROLE_RANK[a.m.role] >= ROLE_RANK.member ? { csrf: csrfFor(c.get('session')!) } : undefined));
  });

  // A person's review of one unusual-usage flag: a problem, or an expected change. Once, audited.
  app.post('/o/:org/p/:project/anomalies/review', async (c) => {
    const a = await projectAccess(c, 'member');
    const body = await c.req.parseBody();
    const review = String(body.review ?? '');
    if (review !== 'problem' && review !== 'expected') throw new HubError('Choose a problem or expected');
    const key = { customer: String(body.customer ?? ''), kind: String(body.kind ?? ''), periodStart: String(body.period_start ?? ''), periodEnd: String(body.period_end ?? '') };
    if (!key.customer || Number.isNaN(Date.parse(key.periodStart)) || Number.isNaN(Date.parse(key.periodEnd))) throw new HubError('Unknown unusual usage', 404);
    await db.tenant(a.m.orgId, (tx) => reviewAnomaly(tx, a.m.orgId, a.project.id, a.user.userId, key, review, String(body.note ?? ''), now()), a.user.userId);
    // Back to the page the review was made on (the overview or a run), never outside this project.
    const back = String(body.back ?? '');
    return c.redirect(/^runs\/[0-9a-f-]{36}$/.test(back) ? `${a.base}/${back}` : a.base, 303);
  });

}

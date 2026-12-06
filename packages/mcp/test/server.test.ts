/**
 * The read-only MCP server, driven by a real MCP client over an in-memory transport: tools listed as read-only,
 * findings from a report file and from the hub (GET requests only, the token never shown), explanations written by
 * Billconcile.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { explainFinding, explainInputOf, parseLedger, reconcileRevenue } from '@billconcile/core';
import { createServer, hubAddress, hubSource, reportSource, type FindingSource, type HubFetch } from '../src/index.js';

const plan = { name: 'std', model: { currency: 'usd', usage: { type: 'per_unit' as const, unitPrice: '0.10' } } };
const report = reconcileRevenue({
  period: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' }, plan, aggregation: 'sum',
  usage: parseLedger('customer,quantity,timestamp,id\ncus_a,100,2026-01-05T00:00:00Z,e1\ncus_b,30,2026-01-06T00:00:00Z,e2\ncus_c,10,2026-01-06T00:00:00Z,e3\n'),
  providerTotals: { cus_a: '40', cus_b: '50', cus_c: '10' }, detectedAt: '2026-02-03T00:00:00Z',
});
const dir = mkdtempSync(join(tmpdir(), 'mt-mcp-'));
const reportPath = join(dir, 'report.json');
writeFileSync(reportPath, JSON.stringify(report));

async function connect(source: FindingSource) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(source).connect(a);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args }) as { content: { text: string }[]; isError?: boolean };
    return { error: Boolean(r.isError), text: r.content[0]!.text, json: (() => { try { return JSON.parse(r.content[0]!.text) as Record<string, unknown>; } catch { return null; } })() };
  };
  return { client, call };
}

describe('the MCP server over a report file', () => {
  it('lists four tools, every one read-only, with instructions about confidence', async () => {
    const { client } = await connect(reportSource(reportPath));
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual(['explain_finding', 'findings_summary', 'get_finding', 'list_findings']);
    for (const t of tools) expect(t.annotations, t.name).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(client.getInstructions()).toContain('Potential: it rests on Billconcile\'s model of the provider and is not a confirmed loss');
  });

  it('summarizes: open findings by confidence, and the report\'s own revenue at risk', async () => {
    const { call } = await connect(reportSource(reportPath));
    const s = (await call('findings_summary')).json!;
    const byConfidence = { confirmed: 0, potential: 0, investigate: 0 };
    for (const d of report.discrepancies) byConfidence[d.confidence]++;
    expect(s).toMatchObject({ source: 'report for 2026-01-01T00:00:00Z to 2026-02-01T00:00:00Z', currency: 'usd', findings: { total: report.discrepancies.length, open: report.discrepancies.length, byConfidence } });
    expect(s.revenueAtRisk).toEqual(report.exposure ?? null);
    expect(s.rules).toHaveLength(2);
  });

  it('lists findings with amounts as Billconcile priced them, and filters them', async () => {
    const { call } = await connect(reportSource(reportPath));
    const all = (await call('list_findings')).json!.findings as { id: string; customer: string; confidence: string; amount: string | null }[];
    expect(all.map((f) => f.id).sort()).toEqual(report.discrepancies.map((d) => d.id).sort());
    const a = report.discrepancies.find((d) => d.customer === 'cus_a')!;
    expect(all.find((f) => f.id === a.id)).toMatchObject({ customer: 'cus_a', confidence: a.confidence, amount: '6.00 USD' });
    expect(((await call('list_findings', { customer: 'cus_b' })).json!.findings as unknown[]).length).toBe(report.discrepancies.filter((d) => d.customer === 'cus_b').length);
    expect(((await call('list_findings', { confidence: 'potential' })).json!.findings as unknown[]).length).toBe(report.discrepancies.filter((d) => d.confidence === 'potential').length);
    expect(((await call('list_findings', { limit: 1 })).json!.findings as unknown[]).length).toBe(1);
    expect(((await call('list_findings', { status: 'recovered' })).json!.findings as unknown[]).length).toBe(0);
    expect((await call('list_findings', { limit: 9999 })).error).toBe(true);
  });

  it('explains a finding with Billconcile\'s own sentences, and returns it whole', async () => {
    const { call } = await connect(reportSource(reportPath));
    const d = report.discrepancies[0]!;
    expect((await call('explain_finding', { id: d.id })).json).toEqual(explainFinding(explainInputOf(d, report.minorUnitDigits)));
    expect((await call('get_finding', { id: d.id })).json).toEqual({ finding: d, rules: expect.any(Array) });
    const missing = await call('explain_finding', { id: 'disc_0000000000000000' });
    expect([missing.error, missing.text]).toEqual([true, 'No finding disc_0000000000000000 in this source. List findings to see their IDs.']);
  });

  it('refuses a file that is not a report', () => {
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{"hello": 1}');
    expect(() => reportSource(bad)).toThrow('bad.json is not a Billconcile report');
    expect(() => reportSource(join(dir, 'missing.json'))).toThrow(/Could not read the report/);
  });
});

describe('the MCP server over the hub', () => {
  const token = `bck_${'A'.repeat(43)}`;
  const d = report.discrepancies.find((x) => x.customer === 'cus_a')!;
  const api = { id: d.id, periodStart: d.period.start, periodEnd: d.period.end, customer: d.customer, customerName: 'Acme', category: d.category, confidence: d.confidence, title: d.title,
    impactMinor: d.impact.amountMinor, currency: 'usd', evidence: d.evidence, workflow: 'investigating', recovery: { action: 'resend', text: 'Send it.', deadline: '2026-02-01T00:00:00.000Z' } };
  function fakeHub() {
    const requests: { url: string; method: string; auth: string }[] = [];
    const fetchImpl: HubFetch = async (url, init) => {
      requests.push({ url, method: init.method, auth: init.headers.Authorization! });
      const path = new URL(url).pathname;
      const body = path === '/api/v1/exposure' ? { currency: 'usd', confirmedUnderMinor: 600 }
        : path === `/api/v1/discrepancies/${d.id}` ? { data: api, minorUnitDigits: 2 }
          : path.startsWith('/api/v1/discrepancies/') ? { error: 'No such discrepancy' }
            : { data: [api, { ...api, id: 'disc_00000000000000ff', workflow: 'recovered' }], minorUnitDigits: 2 };
      return { status: path.startsWith('/api/v1/discrepancies/') && path !== `/api/v1/discrepancies/${d.id}` ? 404 : 200, text: async () => JSON.stringify(body) };
    };
    return { requests, fetchImpl };
  }

  it('reads with GET requests only, sends the token as a bearer, and explains hub findings', async () => {
    const hub = fakeHub();
    const { call } = await connect(hubSource('https://hub.example.com/', token, hub.fetchImpl));
    const s = (await call('findings_summary')).json!;
    expect(s).toMatchObject({ source: 'hub hub.example.com', currency: 'usd', findings: { total: 2, open: 1 }, revenueAtRisk: { confirmedUnderMinor: 600 } });
    const listed = (await call('list_findings', { confidence: d.confidence, customer: 'cus_a' })).json!.findings as { id: string; status: string; amount: string }[];
    expect(listed).toEqual([expect.objectContaining({ id: d.id, status: 'investigating', amount: '6.00 USD', customerName: 'Acme' })]);
    const e = (await call('explain_finding', { id: d.id })).json!;
    expect(e).toMatchObject({ next: 'Send it. Deadline: 2026-02-01T00:00:00.000Z.', certainty: expect.stringContaining('It is being investigated.') });
    expect((await call('get_finding', { id: 'disc_0000000000000001' })).error).toBe(true);
    expect((await call('get_finding', { id: 'not-an-id' })).error).toBe(true);
    expect(new Set(hub.requests.map((r) => r.method))).toEqual(new Set(['GET']));
    expect(hub.requests.every((r) => r.auth === `Bearer ${token}` && r.url.startsWith('https://hub.example.com/api/v1/'))).toBe(true);
    expect(hub.requests.find((r) => r.url.includes('confidence='))!.url).toContain('customer=cus_a');
  });

  it('never shows the token, and requires https except on localhost', async () => {
    const failing: HubFetch = async () => { throw new Error(`connect failed for ${token}`); };
    const { call } = await connect(hubSource('https://hub.example.com', token, failing));
    const r = await call('findings_summary');
    expect(r.error).toBe(true);
    expect(r.text).not.toContain(token);
    expect(r.text).toContain('[REDACTED]');
    expect(hubAddress('http://localhost:8787/')).toBe('http://localhost:8787');
    expect(() => hubAddress('http://hub.example.com')).toThrow('must use https');
    expect(() => hubAddress(undefined)).toThrow('BILLCONCILE_HUB_URL');
    expect(() => hubAddress('not a url')).toThrow('is not a URL');
    expect(() => hubSource('https://hub.example.com', 'sk_test_nope')).toThrow('must be a hub API token');
  });

  it('says when the hub returned as many findings as it can: the counts are then lower bounds', async () => {
    const many: HubFetch = async (url) => {
      const path = new URL(url).pathname;
      const body = path === '/api/v1/exposure' ? {} : { data: Array.from({ length: 5000 }, (_, i) => ({ ...api, id: `disc_${String(i).padStart(16, '0')}` })), minorUnitDigits: 2 };
      return { status: 200, text: async () => JSON.stringify(body) };
    };
    const s = (await (await connect(hubSource('https://hub.example.com', token, many))).call('findings_summary')).json!;
    expect(s.findings).toMatchObject({ total: 5000, truncated: true });
    const few = (await (await connect(hubSource('https://hub.example.com', token, fakeHub().fetchImpl))).call('findings_summary')).json!;
    expect(few.findings).not.toHaveProperty('truncated');
  });

  it('passes on what the hub refused, briefly', async () => {
    const refusing: HubFetch = async () => ({ status: 403, text: async () => JSON.stringify({ error: 'Missing or invalid API token' }) });
    const { call } = await connect(hubSource('https://hub.example.com', token, refusing));
    expect((await call('list_findings')).text).toContain('The hub refused the request (HTTP 403): Missing or invalid API token');
    const html: HubFetch = async () => ({ status: 502, text: async () => '<html>bad gateway</html>' });
    expect((await (await connect(hubSource('https://hub.example.com', token, html))).call('list_findings')).text).toContain('The hub answered HTTP 502 without JSON');
  });
});

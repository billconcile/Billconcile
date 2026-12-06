import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { compareBaseline, createBaseline, formatMarkdown, parseTestFile, runTestFile, serializeBaseline } from '@billconcile/core';
import { runAction } from '../src/main.js';
import { annotation, getBooleanInput, setOutput } from '../src/workflow.js';
import type { FetchLike } from '../src/comment.js';

const scenarioFile = (price: string, expectTotal = '10.00') => `
version: 1
meter: { eventName: api_call }
plans: { p: { currency: usd, usage: { type: per_unit, unitPrice: "${price}" } } }
scenarios:
  - name: s1
    plan: p
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    defaults: { customer: cus_a }
    events: [{ id: e1, quantity: 1000, timestamp: "2026-01-02T00:00:00Z" }]
    expect: { total: "${expectTotal}" }
`;

interface Call { method: string; url: string; body?: { body: string } }
function fakeGitHub(existing: { id: number; body: string }[] = [], failWith?: number) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ method: init.method, url, ...(init.body ? { body: JSON.parse(init.body) } : {}) });
    if (failWith && init.method !== 'GET') return { ok: false, status: failWith, json: async () => ({}), text: async () => 'Resource not accessible by integration' };
    return { ok: true, status: 200, json: async () => (init.method === 'GET' ? existing : {}), text: async () => '' };
  };
  return { fetch, calls };
}

let ws: string;
let logs: string[];
let env: Record<string, string>;

function setup(opts: { price?: string; expectTotal?: string; baselinePrice?: string; pr?: boolean; inputs?: Record<string, string> } = {}) {
  writeFileSync(join(ws, 'billing-tests.yml'), scenarioFile(opts.price ?? '0.01', opts.expectTotal));
  if (opts.baselinePrice) {
    const b = createBaseline(runTestFile(parseTestFile(require_yaml(scenarioFile(opts.baselinePrice, opts.expectTotal)))));
    writeFileSync(join(ws, 'baseline.json'), serializeBaseline(b));
  }
  writeFileSync(join(ws, 'event.json'), JSON.stringify({ pull_request: { number: 42 } }));
  writeFileSync(join(ws, 'out.txt'), '');
  writeFileSync(join(ws, 'summary.md'), '');
  env = {
    GITHUB_WORKSPACE: ws,
    GITHUB_OUTPUT: join(ws, 'out.txt'),
    GITHUB_STEP_SUMMARY: join(ws, 'summary.md'),
    GITHUB_REPOSITORY: 'acme/api',
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_RUN_ID: '7',
    GITHUB_API_URL: 'https://api.github.test',
    GITHUB_EVENT_NAME: opts.pr === false ? 'push' : 'pull_request',
    GITHUB_EVENT_PATH: join(ws, 'event.json'),
    'INPUT_GITHUB-TOKEN': 'ghs_secret',
    INPUT_CONFIG: 'billing-tests.yml',
    'INPUT_JUNIT-PATH': 'billconcile-results.xml',
    INPUT_TOLERANCE: '0',
    INPUT_COMMENT: 'true',
    ...(opts.baselinePrice ? { INPUT_BASELINE: 'baseline.json' } : {}),
    ...Object.fromEntries(Object.entries(opts.inputs ?? {}).map(([k, v]) => [`INPUT_${k.toUpperCase()}`, v])),
  };
}
import { parse as require_yaml } from 'yaml';

const outputs = () => {
  const text = readFileSync(join(ws, 'out.txt'), 'utf8');
  return Object.fromEntries([...text.matchAll(/^(.+?)<<(ghadelim_[\w-]+)\n([\s\S]*?)\n\2$/gm)].map((m) => [m[1], m[3]]));
};
const act = (fetch: FetchLike) => runAction({ env, fetch, log: (l) => logs.push(l), cwd: ws });

beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), 'billconcile-action-'));
  logs = [];
});

describe('workflow protocol helpers', () => {
  it('escapes annotation data and properties', () => {
    expect(annotation('error', '50% off\nnext', { title: 'a: b, c', file: 'x.yml' })).toBe('::error title=a%3A b%2C c,file=x.yml::50%25 off%0Anext');
  });
  it('parses boolean inputs strictly', () => {
    expect(getBooleanInput({ INPUT_COMMENT: 'false' }, 'comment', true)).toBe(false);
    expect(getBooleanInput({}, 'comment', true)).toBe(true);
    expect(() => getBooleanInput({ INPUT_COMMENT: 'maybe' }, 'comment', true)).toThrow(/true or false/);
  });
  it('writes multiline-safe outputs', () => {
    const f = join(mkdtempSync(join(tmpdir(), 'o-')), 'o');
    writeFileSync(f, '');
    setOutput({ GITHUB_OUTPUT: f }, 'x', 'a\nb');
    expect(readFileSync(f, 'utf8')).toMatch(/^x<<(ghadelim_[\w-]+)\na\nb\n\1\n$/);
  });
});

describe('runAction', () => {
  it('passes, writes summary/outputs/junit, and does not comment when nothing is noteworthy', async () => {
    setup({ baselinePrice: '0.01' });
    const gh = fakeGitHub();
    expect(await act(gh.fetch)).toBe(0);
    expect(outputs()).toMatchObject({ passed: '1', failed: '0', regressions: '0', 'invoices-changed': '0', 'largest-change': '' });
    expect(readFileSync(join(ws, 'summary.md'), 'utf8')).toMatch(/✅ Billconcile — billing-tests\.yml[\s\S]*no invoice changes/);
    expect(readFileSync(join(ws, 'billconcile-results.xml'), 'utf8')).toContain('<testsuites');
    expect(gh.calls.map((c) => c.method)).toEqual(['GET']); // looked for an existing comment, created none
  });

  it('fails on a baseline regression and comments with the largest change', async () => {
    setup({ price: '0.0115', expectTotal: '11.50', baselinePrice: '0.01' });
    const gh = fakeGitHub();
    expect(await act(gh.fetch)).toBe(1);
    expect(outputs()).toMatchObject({ passed: '1', regressions: '1', 'invoices-changed': '1', 'largest-change': '+15.00%' });
    expect(logs.join('\n')).toContain('::error title=Billconcile%3A invoice changed vs baseline,file=billing-tests.yml::s1 › cus_a total: 10.00 → 11.50 (+1.50, +15.00%25)');
    const post = gh.calls.find((c) => c.method === 'POST')!;
    expect(post.url).toBe('https://api.github.test/repos/acme/api/issues/42/comments');
    expect(post.body!.body).toMatch(/^<!-- billconcile-report:billing-tests\.yml -->\n### ❌ Billconcile/);
    expect(post.body!.body).toContain('1 invoice changed (largest +15.00%)');
    expect(post.body!.body).toContain('| ❌ | s1 | cus_a | total | 10.00 | 11.50 | +1.50 (+15.00%) |');
    expect(post.body!.body).toContain('[View run](https://github.com/acme/api/actions/runs/7)');
  });

  it('updates an existing comment instead of posting a new one, even when all is well', async () => {
    setup({ baselinePrice: '0.01' });
    const gh = fakeGitHub([{ id: 1, body: 'unrelated' }, { id: 99, body: '<!-- billconcile-report:billing-tests.yml -->\nold' }]);
    expect(await act(gh.fetch)).toBe(0);
    const patch = gh.calls.find((c) => c.method === 'PATCH')!;
    expect(patch.url).toBe('https://api.github.test/repos/acme/api/issues/comments/99');
    expect(patch.body!.body).toContain('✅ Billconcile');
  });

  it('annotates failing scenarios with hints', async () => {
    setup({ expectTotal: '9.00' });
    const gh = fakeGitHub();
    expect(await act(gh.fetch)).toBe(1);
    expect(logs.join('\n')).toMatch(/::error title=Billconcile%3A s1,file=billing-tests\.yml::total: expected 9\.00, got 10\.00/);
    expect(gh.calls.some((c) => c.method === 'POST')).toBe(true);
  });

  it('warns but does not fail the check when the comment cannot be posted (fork PR)', async () => {
    setup({ baselinePrice: '0.01', price: '0.02', expectTotal: '20.00' });
    env.INPUT_TOLERANCE = '200';
    const gh = fakeGitHub([], 403);
    expect(await act(gh.fetch)).toBe(0);
    expect(logs.join('\n')).toMatch(/::warning title=Billconcile::Could not post PR comment \(creating comment failed: HTTP 403/);
  });

  it('never comments outside pull requests or when disabled, and never logs the token', async () => {
    setup({ expectTotal: '9.00', pr: false });
    const gh = fakeGitHub();
    await act(gh.fetch);
    setup({ expectTotal: '9.00', inputs: { comment: 'false' } });
    await act(gh.fetch);
    expect(gh.calls).toEqual([]);
    expect(logs.join('\n')).not.toContain('ghs_secret');
  });

  it('reports config problems as an error annotation', async () => {
    setup({ inputs: { baseline: 'missing.json' } });
    expect(await act(fakeGitHub().fetch)).toBe(1);
    expect(logs.join('\n')).toMatch(/::error title=Billconcile::Baseline missing\.json not found.*--update-baseline/);
    setup({ inputs: { config: 'nope.yml' } });
    expect(await act(fakeGitHub().fetch)).toBe(1);
    expect(logs.join('\n')).toMatch(/Cannot read .*nope\.yml/);
  });

  it('resolves paths relative to working-directory', async () => {
    setup();
    const sub = mkdtempSync(join(ws, 'billing-'));
    writeFileSync(join(sub, 'billing-tests.yml'), scenarioFile('0.01'));
    env['INPUT_WORKING-DIRECTORY'] = sub.slice(ws.length + 1);
    expect(await act(fakeGitHub().fetch)).toBe(0);
    expect(outputs()['junit-path']).toBe(join(sub, 'billconcile-results.xml'));
  });
});

describe('markdown report', () => {
  it('escapes table cells and HTML in summaries', () => {
    const file = parseTestFile(require_yaml(scenarioFile('0.01').replace('name: s1', 'name: "a|b <i>"').replace('total: "10.00"', 'total: "1"')));
    const run = runTestFile(file);
    const md = formatMarkdown(run, compareBaseline(createBaseline(runTestFile(parseTestFile(require_yaml(scenarioFile('0.02').replace('name: s1', 'name: "a|b <i>"'))))), run));
    expect(md).toContain('| ❌ | a\\|b <i> | cus_a |');
    expect(md).toContain('<b>a|b &lt;i&gt;</b>');
  });
});

import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';

const tmp = () => join(mkdtempSync(join(tmpdir(), 'billconcile-rec-cli-')), 'usage.jsonl');
function io(extra: Record<string, unknown> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { stdout: (s: string) => out.push(s), stderr: (s: string) => err.push(s), color: false, ...extra } };
}
const node = (code: string) => ['--', process.execPath, '-e', code];

describe('billconcile record', () => {
  it('without a command, records until stopped and prints the URL on stdout', async () => {
    const file = tmp();
    const stop = new AbortController();
    const t = io({
      record: {
        signal: stop.signal,
        onListening: async (url: string) => {
          await fetch(`${url}/v1/billing/meter_events`, { method: 'POST', body: new URLSearchParams({ event_name: 'e', identifier: 'i', 'payload[stripe_customer_id]': 'c', 'payload[value]': '1' }) });
          stop.abort();
        },
      },
    });
    expect(await main(['record', '-o', file, '--port', '0'], t.io)).toBe(0);
    expect(t.out.join('')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\n$/);
    expect(t.err.join('')).toContain('Recorded 1 of 1 usage request to');
    expect(readFileSync(file, 'utf8')).toContain('"identifier":"i"');
  });

  it('runs a command with BILLCONCILE_RECORDER_URL set and returns its exit code', async () => {
    const file = tmp();
    const script = `fetch(process.env.BILLCONCILE_RECORDER_URL + '/v1/ingest', { method: 'POST', body: '[]' }).then(() => process.exit(7))`;
    const t = io();
    expect(await main(['record', '-o', file, '--port', '0', ...node(script)], t.io)).toBe(7);
    expect(readFileSync(file, 'utf8')).toContain('"provider":"metronome"');
  });

  it('rejects bad options with exit code 2', async () => {
    for (const args of [['--lose-responses', '2,x'], ['--fail-requests', 'first'], ['--port', '70000']]) {
      const t = io();
      expect(await main(['record', '-o', tmp(), ...args], t.io)).toBe(2);
      expect(t.err.join('')).toMatch(/expects comma-separated|--port must be/);
    }
    const t = io();
    expect(await main(['record', '--port', '0'], t.io)).toBe(2); // -o is required
  });

  it('explains a port that is already in use', async () => {
    const busy = createServer().listen(0, '127.0.0.1');
    await new Promise((r) => busy.once('listening', r));
    const port = (busy.address() as { port: number }).port;
    const t = io();
    expect(await main(['record', '-o', tmp(), '--port', String(port), ...node('0')], t.io)).toBe(2);
    expect(t.err.join('')).toMatch(/port \d+ is in use/);
    busy.close();
  });

  it('reports a command that cannot be started', async () => {
    const t = io();
    expect(await main(['record', '-o', tmp(), '--port', '0', '--', 'definitely-not-a-command-xyz'], t.io)).toBe(2);
    expect(t.err.join('')).toMatch(/cannot run definitely-not-a-command-xyz/);
  });
});

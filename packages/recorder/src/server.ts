/**
 * The recording server: a local HTTP server that stands in for Stripe or Metronome while an application's
 * tests run, in any language. Point the provider SDK's base URL at it:
 *
 *   Python  stripe.api_base = "http://127.0.0.1:12111"           Metronome(base_url="http://127.0.0.1:12111")
 *   Ruby    Stripe.api_base = "http://127.0.0.1:12111"
 *   Go      stripe.SetBackend(stripe.APIBackend, stripe.GetBackendWithConfig(stripe.APIBackend,
 *               &stripe.BackendConfig{URL: stripe.String("http://127.0.0.1:12111")}))
 *   Java    Stripe.overrideApiBase("http://127.0.0.1:12111")
 *   PHP     new \Stripe\StripeClient(['api_key' => ..., 'api_base' => 'http://127.0.0.1:12111'])
 *
 * Usage requests are recorded exactly like @billconcile/recorder records them. A lost response is simulated by
 * closing the connection after recording, which SDKs see as a network error. Every other request gets a 404
 * naming the request, so nothing is silently faked.
 *
 * Control endpoints (for test fixtures):
 *   GET  /__billconcile/health  -> {"ok":true,"requests":n,"recorded":n}
 *   PUT  /__billconcile/clock   body {"now":"<ISO>"}: sentAt continues from this instant (for tests that freeze
 *                             or fake time, so arrival times line up with the timestamps the app sends).
 *   POST /__billconcile/reset   body {"loseResponses":[2],"failRequests":[],"delayRequests":{"3":3600}} (optional): starts a new session,
 *                             as if against a fresh account. Fault numbers count from the session's first
 *                             usage request. The file keeps every session.
 *
 * Billing assertions, when started with a scenario file (`billing`): the current session's requests are
 * evaluated with its meter and plans, exactly like a scenario with eventsFile.
 *   GET  /__billconcile/bill?plan=&start=&end=   -> what the provider would bill each customer, and why
 *                                                  any event was not counted
 *   POST /__billconcile/expect  body {"expect":{...scenario expect...},"plan"?,"period"?,"name"?}
 *                             -> {"passed":bool,"mismatches":[...],"hints":[...],"report":"..."} (HTTP 200
 *                             either way; assert on passed and print report)
 *
 * Binds to 127.0.0.1 by default: the server accepts anything and must not be reachable from the network.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { checkRecordedEvents, parseRecording, type RecordingOptions, type TestFile } from '@billconcile/core';
import { classify, createUsageLog, type FaultPreset, type Outage, type UsageLogOptions } from './log.js';

export interface RecordingServerOptions extends Omit<UsageLogOptions, 'now'> {
  /** Default 0 (any free port); the CLI uses 12111. */
  port?: number;
  /** Default 127.0.0.1. */
  host?: string;
  /** Base clock (default the real time). PUT /__billconcile/clock shifts it. */
  now?: () => Date;
  /** Enables /__billconcile/bill and /__billconcile/expect: the scenario file's meter and plans. */
  billing?: { file: TestFile; recording?: RecordingOptions };
  /** Called for each request that is not a usage request (it is answered 404). */
  onUnexpected?: (method: string, path: string) => void;
}

export interface RecordingServer {
  /** Base URL to give the SDK, e.g. http://127.0.0.1:12111 */
  readonly url: string;
  readonly port: number;
  readonly requests: number;
  readonly recorded: number;
  /** Requests that were not usage requests, as "METHOD /path". */
  readonly unexpected: readonly string[];
  close(): Promise<void>;
}

const MAX_BODY = 5 * 1024 * 1024;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) reject(new Error('request body too large'));
      else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (body === undefined) {
    res.writeHead(status);
    res.end();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

export async function startRecordingServer(opts: RecordingServerOptions): Promise<RecordingServer> {
  const base = opts.now ?? (() => new Date());
  let offsetMs = 0;
  const log = createUsageLog({ ...opts, now: () => new Date(base().getTime() + offsetMs) });
  const unexpected: string[] = [];

  const server = createServer((req, res) => {
    void (async () => {
      const method = (req.method ?? 'GET').toUpperCase();
      const path = new URL(req.url ?? '/', 'http://recorder').pathname;
      const text = await readBody(req);

      if (path === '/__billconcile/health' && method === 'GET') {
        return send(res, 200, { ok: true, requests: log.requests, recorded: log.recorded });
      }
      if (path === '/__billconcile/clock' && method === 'PUT') {
        let instant: number;
        try {
          instant = Date.parse(String((JSON.parse(text) as { now?: unknown }).now));
        } catch {
          instant = NaN;
        }
        if (Number.isNaN(instant)) return send(res, 400, { error: { message: 'expected {"now":"<ISO-8601 time>"}' } });
        offsetMs = instant - base().getTime();
        return send(res, 200, { now: new Date(instant).toISOString() });
      }

      if (path === '/__billconcile/reset' && method === 'POST') {
        let faults: { loseResponses?: unknown; failRequests?: unknown; delayRequests?: unknown; timeoutRequests?: unknown; rateLimitRequests?: unknown; outages?: unknown; preset?: unknown } = {};
        try {
          faults = text.trim() ? (JSON.parse(text) as typeof faults) : {};
        } catch {
          return send(res, 400, { error: { message: 'expected a JSON body such as {"loseResponses":[2]}, or no body' } });
        }
        const nums = (v: unknown) => (v === undefined ? [] : Array.isArray(v) && v.every((n) => Number.isInteger(n) && n > 0) ? (v as number[]) : null);
        const lose = nums(faults.loseResponses);
        const fail = nums(faults.failRequests);
        const hang = nums(faults.timeoutRequests);
        const limited = nums(faults.rateLimitRequests);
        if (!lose || !fail || !hang || !limited) return send(res, 400, { error: { message: 'loseResponses, failRequests, timeoutRequests and rateLimitRequests must be lists of request numbers (1 = first)' } });
        const outages = faults.outages ?? [];
        if (!Array.isArray(outages) || !outages.every((o) => o && typeof o === 'object' && typeof o.from === 'string' && typeof o.to === 'string' && (o.status === undefined || (Number.isInteger(o.status) && o.status >= 400 && o.status <= 599)))) {
          return send(res, 400, { error: { message: 'outages must be a list of {"from":"<ISO>","to":"<ISO>","status":503}' } });
        }
        const d = faults.delayRequests ?? {};
        const delayOk = typeof d === 'object' && d !== null && !Array.isArray(d) &&
          Object.entries(d).every(([k, v]) => /^[1-9]\d*$/.test(k) && typeof v === 'number' && Number.isFinite(v) && v >= 0);
        if (!delayOk) return send(res, 400, { error: { message: 'delayRequests must map request numbers to seconds, e.g. {"2": 3600}' } });
        try {
          log.reset({ loseResponses: lose, failRequests: fail, timeoutRequests: hang, rateLimitRequests: limited, delayRequests: d as Record<number, number>, outages: outages as Outage[],
            ...(faults.preset !== undefined ? { preset: String(faults.preset) as FaultPreset } : {}) });
        } catch (err) {
          return send(res, 400, { error: { message: (err as Error).message } });
        }
        return send(res, 200, { ok: true });
      }
      if ((path === '/__billconcile/bill' && method === 'GET') || (path === '/__billconcile/expect' && method === 'POST')) {
        if (!opts.billing) {
          return send(res, 400, { error: { message: 'Billing checks need the scenario file: start the recorder with --config billing-tests.yml' } });
        }
        try {
          const q = new URL(req.url ?? '/', 'http://recorder').searchParams;
          const body = path.endsWith('/expect') ? (JSON.parse(text || '{}') as Record<string, unknown>) : {};
          const start = q.get('start');
          const end = q.get('end');
          const period = (body.period as { start: string; end: string } | undefined) ?? (start && end ? { start, end } : undefined);
          const plan = (body.plan as string | undefined) ?? q.get('plan') ?? undefined;
          const events = parseRecording(log.sessionText(), 'recording', opts.billing.recording);
          const result = checkRecordedEvents(opts.billing.file, events, {
            ...(plan ? { plan } : {}),
            ...(period ? { period } : {}),
            ...(body.expect !== undefined ? { expect: body.expect } : {}),
            ...(typeof body.name === 'string' ? { name: body.name } : {}),
          });
          return send(res, 200, result);
        } catch (err) {
          return send(res, 400, { error: { message: (err as Error).message } });
        }
      }

      const provider = classify(method, path);
      if (!provider) {
        unexpected.push(`${method} ${path}`);
        opts.onUnexpected?.(method, path);
        return send(res, 404, {
          error: {
            type: 'invalid_request_error',
            message: `Billconcile recording server: ${method} ${path} is not a usage request. Recorded: POST /v1/billing/meter_events (Stripe), /v1/ingest (Metronome, Orb), /api/v1/events (Lago, OpenMeter), /api/v1/events/batch (Lago) and /v1/events/ingest (Polar).`,
          },
        });
      }
      const outcome = log.handle(provider, text);
      if (outcome.kind === 'lose') {
        // Accepted and recorded; the client never gets an answer.
        req.socket.destroy();
        return;
      }
      if (outcome.kind === 'timeout') {
        // Never reached the provider: hold the connection until the client gives up (at most a minute).
        const t = setTimeout(() => req.socket.destroy(), 60_000);
        req.socket.once('close', () => clearTimeout(t));
        return;
      }
      if (outcome.headers) for (const [k, v] of Object.entries(outcome.headers)) res.setHeader(k, v);
      send(res, outcome.status, outcome.body);
    })().catch((err: unknown) => {
      if (!res.headersSent) send(res, 400, { error: { message: `Billconcile recording server: ${(err as Error).message}` } });
    });
  });

  const host = opts.host ?? '127.0.0.1';
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  const urlHost = host.includes(':') ? `[${host}]` : host;

  return {
    url: `http://${urlHost}:${port}`,
    port,
    get requests() { return log.requests; },
    get recorded() { return log.recorded; },
    unexpected,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

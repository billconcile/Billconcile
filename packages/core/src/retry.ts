/**
 * Retries for read requests to billing providers. A run over thousands of customers meets rate limits (429)
 * and brief outages (502, 503, 504); one such answer should not fail a nightly job. Only reads are retried:
 * a write is never sent twice. Retry-After is honoured; otherwise the wait doubles (0.5 s, 1 s, 2 s, 4 s).
 */
export interface RetryResponse { status: number; headers?: { get(name: string): string | null } }

export const RETRYABLE = new Set([429, 502, 503, 504]);

export async function withRetries<R extends RetryResponse>(
  send: () => Promise<R>,
  opts: { retries?: number; sleep?: (ms: number) => Promise<void>; maxWaitMs?: number } = {},
): Promise<R> {
  const retries = opts.retries ?? 4;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    const res = await send();
    if (!RETRYABLE.has(res.status) || attempt >= retries) return res;
    const after = Number(res.headers?.get('retry-after'));
    const wait = Number.isFinite(after) && after > 0 ? after * 1000 : 500 * 2 ** attempt;
    await sleep(Math.min(wait, opts.maxWaitMs ?? 30_000));
  }
}

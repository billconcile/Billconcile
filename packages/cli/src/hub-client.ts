/** The CLI side of the hub: where to upload, and requests that never show the token. */
import { VERSION, type Io } from './io.js';
import { boundedFetch } from '@billconcile/core';

/** A report can be 10 MB over a slow link: two minutes for the upload and its answer, then the run fails clearly. */
const hubFetch = boundedFetch(120_000);

export type HubFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{ status: number; text: () => Promise<string> }>;

export class HubUploadError extends Error {
  override name = 'HubUploadError';
}

/** The hub to upload to: https only, except a local development hub. The token never appears in output. */
export function hubTarget(urlOpt: string | undefined, env: Record<string, string | undefined>): { url: string; token: string } {
  const raw = urlOpt ?? env.BILLCONCILE_HUB_URL;
  if (!raw) throw new HubUploadError('--upload needs the hub address: --hub-url or BILLCONCILE_HUB_URL');
  let u: URL;
  try { u = new URL(raw); } catch { throw new HubUploadError(`hub address "${raw}" is not a URL`); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) throw new HubUploadError('the hub address must use https (plain http is allowed only for localhost)');
  const token = env.BILLCONCILE_HUB_TOKEN?.trim();
  if (!token || !/^bck_[0-9A-Za-z]{43}$/.test(token)) throw new HubUploadError('--upload needs BILLCONCILE_HUB_TOKEN set to a hub API token (bck_...)');
  return { url: u.origin + u.pathname.replace(/\/$/, ''), token };
}

/** Removes anything shaped like a provider key or hub token before an error message leaves the machine. */
export function redactSecrets(text: string): string {
  return text
    .replace(/\b(sk|rk|pk)_(test|live)_[A-Za-z0-9]+/g, '$1_$2_[REDACTED]')
    .replace(/\bmt[kls]_[0-9A-Za-z]{20,}/g, '[REDACTED]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    // Local paths say nothing the hub needs: keep the file name only.
    .replace(/(?:[A-Za-z]:)?(?:[\\/][^\s\\/:'"]+)+[\\/]([^\s\\/:'"]+)/g, '…/$1');
}

export async function hubRequest(io: Io, target: { url: string; token: string }, method: 'GET' | 'POST', path: string, body?: string): Promise<unknown> {
  const f: HubFetch = io.hubFetch ?? hubFetch;
  const headers: Record<string, string> = { Authorization: `Bearer ${target.token}`, 'X-Billconcile-CLI': VERSION, Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await f(`${target.url}${path}`, body === undefined ? { method, headers } : { method, headers, body });
  } catch (err) {
    throw new HubUploadError(`could not reach the hub: ${(err as Error).message.split(target.token).join('[REDACTED]')}`);
  }
  const text = await res.text();
  let json: unknown;
  try { json = JSON.parse(text); } catch { throw new HubUploadError(`the hub answered HTTP ${res.status} without JSON`); }
  if (res.status >= 300) throw new HubUploadError(`the hub refused the request (HTTP ${res.status}): ${String((json as { error?: string }).error ?? '').slice(0, 500)}`);
  return json;
}

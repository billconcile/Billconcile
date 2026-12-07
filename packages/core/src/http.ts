/**
 * The platform's fetch, typed as the little of it Billconcile uses. Each client declares the narrower shape it needs
 * (the provider clients, for instance, only ever send GET), so tests can pass a small fake; this is what they all
 * default to, with no cast.
 */
export interface HttpResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  json(): Promise<unknown>;
}
export type HttpFetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<HttpResponse>;

export const globalFetch: HttpFetch = (url, init) => globalThis.fetch(url, init);

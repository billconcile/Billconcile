import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** 256 bits of randomness as base62, with a prefix that says what the secret is (helps secret scanners). */
export function newSecret(prefix: string): string {
  const bytes = randomBytes(43);
  let out = '';
  for (const b of bytes) out += ALPHABET[b % 62];
  return `${prefix}${out}`;
}

/** Secrets are stored only as this hash. They are high-entropy, so a plain SHA-256 cannot be brute-forced. */
export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export const uuid = (): string => randomUUID();

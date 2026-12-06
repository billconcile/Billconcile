/**
 * Sliding-window rate limits in Postgres (review R5): every hub process sees the same counts, a restart forgets
 * nothing, and a flood of new keys cannot clear the table the way it could clear an in-memory map. Keys are hashed.
 */
import type { Db } from './db.js';
import { sha256 } from './crypto.js';

export class DbLimiter {
  constructor(private readonly db: Db, readonly name: string, readonly max: number, readonly windowMs: number) {}

  /** True, and the hit recorded, when the key is under its limit in the window ending at `now`. */
  async allow(key: string, now: Date): Promise<boolean> {
    const keyHash = sha256(`${this.name}:${key}`);
    const since = new Date(now.getTime() - this.windowMs);
    return this.db.system(async (tx) => {
      // One key at a time: two processes cannot both see room for the last hit.
      await tx.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`rate:${keyHash}`]);
      const [{ n }] = await tx.query<{ n: number }>('select count(*)::int as n from rate_limit_hits where key_hash = $1 and at > $2', [keyHash, since]) as [{ n: number }];
      if (n >= this.max) return false;
      await tx.query('insert into rate_limit_hits (key_hash, at) values ($1, $2)', [keyHash, now]);
      return true;
    });
  }
}

/** Removes hits older than any window (the daily maintenance job). */
export async function purgeRateLimits(db: Db, now: Date, olderThanMs = 24 * 3_600_000): Promise<number> {
  return (await db.system((tx) => tx.query('delete from rate_limit_hits where at < $1 returning 1', [new Date(now.getTime() - olderThanMs)]))).length;
}

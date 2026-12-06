/** Sign-in limits in Postgres (review R5): shared by every hub process, kept as hashes, purged when old. */
import { describe, expect, it } from 'vitest';
import { createHubApp } from '../src/app.js';
import { createPgliteDb, migrate } from '../src/db.js';
import { silentLogger } from '../src/log.js';
import { MemoryMailer } from '../src/mail.js';
import { purgeRateLimits } from '../src/ratelimit.js';

describe('sign-in limits across hub processes', () => {
  it('two processes on one database share the per-address limit, and store no address', async () => {
    const db = await createPgliteDb();
    await migrate(db);
    const mailer = new MemoryMailer();
    const apps = [0, 1].map(() => createHubApp({ db, mailer, log: silentLogger, baseUrl: 'http://hub.test' }));
    for (let i = 0; i < 8; i++) {
      await apps[i % 2]!.request('http://hub.test/login', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'http://hub.test' }, body: 'email=shared%40example.com' });
    }
    expect(mailer.sent.filter((m) => m.to === 'shared@example.com')).toHaveLength(5);
    const rows = await db.system((tx) => tx.query<{ key_hash: string }>('select key_hash from rate_limit_hits'));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => /^[0-9a-f]{64}$/.test(r.key_hash))).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('example.com');
    expect(await purgeRateLimits(db, new Date(Date.now() + 2 * 86_400_000))).toBe(rows.length);
  }, 60_000);
});

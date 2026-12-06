/** Scheduled jobs claimed in Postgres: once per period across processes, kept across restarts, taken over when a lease expires. */
import { describe, expect, it } from 'vitest';
import { migrate } from '../src/db.js';
import { testDb } from './helpers.js';
import { silentLogger } from '../src/log.js';
import { claimJob, tick, type Job } from '../src/scheduler.js';

const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 0, min));

async function freshDb() {
  const db = await testDb(); // PGlite, or a real Postgres with HUB_TEST_DATABASE_URL (CI's hub-postgres job)
  await migrate(db);
  return db;
}

describe('scheduler', () => {
  it('runs a job once per period, however many processes tick', async () => {
    const db = await freshDb();
    let runs = 0;
    const job: Job = { name: 'count', everyMs: 15 * 60_000, run: async () => { runs++; } };
    // Three processes tick at the same moment, then again a minute later: one run.
    await Promise.all([0, 1, 2].map(() => tick(db, [job], silentLogger, () => at(0))));
    await Promise.all([0, 1, 2].map(() => tick(db, [job], silentLogger, () => at(1))));
    expect(runs).toBe(1);
    // A period later, one more.
    await Promise.all([0, 1, 2].map(() => tick(db, [job], silentLogger, () => at(15))));
    expect(runs).toBe(2);
  }, 60_000);

  it('keeps the schedule across a restart: a new process does not repeat a run that just finished', async () => {
    const db = await freshDb();
    let runs = 0;
    const job: Job = { name: 'purge', everyMs: 24 * 3_600_000, run: async () => { runs++; } };
    await tick(db, [job], silentLogger, () => at(0));
    await tick(db, [{ ...job }], silentLogger, () => at(5)); // "restarted" process, same database
    expect(runs).toBe(1);
  }, 60_000);

  it('waits one period first with runAtStart false', async () => {
    const db = await freshDb();
    let runs = 0;
    const job: Job = { name: 'later', everyMs: 60 * 60_000, runAtStart: false, run: async () => { runs++; } };
    await tick(db, [job], silentLogger, () => at(0));
    expect(runs).toBe(0);
    await tick(db, [job], silentLogger, () => at(60));
    expect(runs).toBe(1);
  }, 60_000);

  it('records a failure and runs the next job anyway', async () => {
    const db = await freshDb();
    const ran: string[] = [];
    const jobs: Job[] = [
      { name: 'bad', everyMs: 60_000, run: async () => { throw new TypeError('boom'); } },
      { name: 'good', everyMs: 60_000, run: async () => { ran.push('good'); } },
    ];
    expect(await tick(db, jobs, silentLogger, () => at(0))).toEqual(['bad', 'good']);
    expect(ran).toEqual(['good']);
    const rows = await db.system((tx) => tx.query<{ name: string; last_error: string | null; locked_until: unknown }>('select name, last_error, locked_until from scheduled_jobs order by name'));
    expect(rows).toEqual([
      { name: 'bad', last_error: 'TypeError', locked_until: null },
      { name: 'good', last_error: null, locked_until: null },
    ]);
  }, 60_000);

  it('lets another process take a job over when the one that claimed it died', async () => {
    const db = await freshDb();
    const job: Job = { name: 'scan', everyMs: 15 * 60_000, leaseMs: 5 * 60_000, run: async () => undefined };
    expect(await claimJob(db, job, at(0))).toBe(true); // claimed, then the process dies: never finished
    expect(await claimJob(db, job, at(15))).toBe(true); // due again and the lease has expired
    // A held lease blocks even a due job.
    const long: Job = { name: 'long', everyMs: 60_000, leaseMs: 30 * 60_000, run: async () => undefined };
    expect(await claimJob(db, long, at(0))).toBe(true);
    expect(await claimJob(db, long, at(2))).toBe(false);
    expect(await claimJob(db, long, at(30))).toBe(true);
  }, 60_000);
});

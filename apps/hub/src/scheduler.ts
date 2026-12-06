/**
 * Scheduled jobs, claimed in Postgres (migration 028). Every hub process ticks; for each job that is due, one
 * atomic `update … returning` decides which process runs it. The table is the whole queue: it works the same on the
 * embedded PGlite and on a real Postgres, and needs no worker process or extra service.
 */
import type { Db } from './db.js';
import type { Logger } from './log.js';

export interface Job {
  name: string;
  /** Time between runs, in milliseconds. */
  everyMs: number;
  /** How long a claim holds before another process may take the job over (default: the period, at most 1 hour). */
  leaseMs?: number;
  /** Run at the first tick after the job is first seen (default true); false waits one period. */
  runAtStart?: boolean;
  run: () => Promise<void>;
}

/** Claims the job if it is due and not held; true means this process must run it now. */
export async function claimJob(db: Db, job: Job, now: Date): Promise<boolean> {
  const lease = job.leaseMs ?? Math.min(job.everyMs, 3_600_000);
  const first = job.runAtStart === false ? new Date(now.getTime() + job.everyMs) : now;
  return db.system(async (tx) => {
    await tx.query('insert into scheduled_jobs (name, next_run_at) values ($1, $2) on conflict (name) do nothing', [job.name, first]);
    const rows = await tx.query(
      `update scheduled_jobs set next_run_at = $2::timestamptz + ($3::bigint * interval '1 millisecond'),
         locked_until = $2::timestamptz + ($4::bigint * interval '1 millisecond'), last_started_at = $2
       where name = $1 and next_run_at <= $2 and (locked_until is null or locked_until <= $2)
       returning name`,
      [job.name, now, job.everyMs, lease],
    );
    return rows.length === 1;
  });
}

async function finishJob(db: Db, name: string, now: Date, error: string | null): Promise<void> {
  await db.system((tx) => tx.query('update scheduled_jobs set locked_until = null, last_finished_at = $2, last_error = $3 where name = $1', [name, now, error]));
}

/** One pass over the jobs: runs, one after another, those this process claims. Returns the names it ran. */
export async function tick(db: Db, jobs: Job[], log: Logger, now: () => Date = () => new Date()): Promise<string[]> {
  const ran: string[] = [];
  for (const job of jobs) {
    let claimed = false;
    try {
      claimed = await claimJob(db, job, now());
    } catch (err) {
      log.error('job claim failed', { job: job.name, error: (err as Error).name });
      continue;
    }
    if (!claimed) continue;
    let error: string | null = null;
    try {
      await job.run();
    } catch (err) {
      error = (err as Error).name || 'Error';
      log.error('job failed', { job: job.name, error });
    }
    ran.push(job.name);
    try { await finishJob(db, job.name, now(), error); } catch { /* the lease expires on its own */ }
  }
  return ran;
}

/** Ticks every `everyMs` (default one minute) until stopped; a tick never overlaps the previous one. */
export function startScheduler(db: Db, jobs: Job[], log: Logger, everyMs = 60_000): { stop: () => Promise<void> } {
  let running: Promise<unknown> | null = null;
  let stopped = false;
  const go = () => {
    if (stopped || running) return; // still busy with the last tick: skip this one
    running = tick(db, jobs, log).catch(() => undefined).finally(() => { running = null; });
  };
  go();
  const timer = setInterval(go, everyMs);
  timer.unref();
  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}

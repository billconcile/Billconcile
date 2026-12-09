/**
 * Backup and restore (docs/security/BACKUP_AND_RECOVERY.md).
 *
 * Always: verify-restore catches what a bad restore looks like (missing rows, a broken audit chain, row-level
 * security off, credentials the keys cannot read), on the embedded database.
 *
 * The drill, with a real Postgres server (HUB_TEST_DATABASE_URL), gpg, and pg_dump (installed, or
 * BACKUP_DRILL_PG_TOOLS_IMAGE: a postgres image of the server's major version, run with Docker), and the hub built
 * (npm run build): backup.sh, restore.sh into a new database, verify-restore, then the hub serving the restored data,
 * plus a changed backup, a wrong passphrase, a non-empty target and expired backups. BACKUP_DRILL=1 makes a missing
 * prerequisite a failure instead of a skip (the CI job sets it).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { snapshotManifest, verifyRestore } from '../src/backup-verify.js';
import { createHubApp } from '../src/app.js';
import { createPgliteDb, createPostgresDb, migrate } from '../src/db.js';
import { silentLogger } from '../src/log.js';
import { MemoryMailer } from '../src/mail.js';
import { addSlackChannel } from '../src/orgs.js';
import { startHub, testDatabaseUrl } from './helpers.js';

const ROOT = join(__dirname, '../../..');
const KEY = randomBytes(32);

describe('verify-restore finds a bad restore', () => {
  let hub: Awaited<ReturnType<typeof startHub>>;
  let manifest: Awaited<ReturnType<typeof snapshotManifest>>;
  let orgId: string;
  beforeAll(async () => {
    hub = await startHub({ encryptionKey: KEY }, { db: await createPgliteDb() });
    const owner = await new hub.Browser().signIn('owner@restore.test');
    const a = await owner.setUp('Restore Co');
    orgId = a.orgId;
    await hub.assure(a.token);
    const userId = (await hub.db.system((tx) => tx.query<{ id: string }>("select id from users where email = 'owner@restore.test'")))[0]!.id;
    await addSlackChannel(hub.db, orgId, userId, 'Billing', 'https://hooks.slack.com/services/T0/B0/RestoreTest', KEY);
    manifest = await snapshotManifest(hub.db);
  }, 120_000);

  it('an intact database matches its manifest', async () => {
    const r = await verifyRestore(hub.db, { manifest, key: { current: KEY, previous: [] } });
    expect(r.problems).toEqual([]);
    expect(r).toMatchObject({ ok: true, pendingMigrations: [], auditChains: { organizations: 1, broken: 0 }, secrets: { stored: 1, undecryptable: 0 } });
    expect(manifest.tables.discrepancies).toBeGreaterThan(0);
  });

  it('reports missing rows, a changed audit log, row-level security off and the wrong key', async () => {
    await hub.db.system(async (tx) => {
      await tx.query('delete from run_findings where ctid in (select ctid from run_findings limit 1)');
      await tx.query("update audit_log set detail = '{\"changed\": true}' where id = (select min(id) from audit_log where org_id = $1)", [orgId]);
      await tx.query('alter table discrepancies disable row level security');
    });
    const r = await verifyRestore(hub.db, { manifest, key: { current: randomBytes(32), previous: [] } });
    expect(r.ok).toBe(false);
    const said = r.problems.join('\n');
    expect(said).toMatch(/table run_findings has \d+ rows, the manifest says \d+/);
    expect(said).toMatch(/audit chain broken at entry/);
    expect(said).toMatch(/row-level security is off on: discrepancies/);
    expect(said).toMatch(/1 stored credentials do not decrypt/);
    await hub.db.system((tx) => tx.query('alter table discrepancies enable row level security'));
  });

  it('a database that is not a hub\'s is refused', async () => {
    const empty = await createPgliteDb();
    expect((await verifyRestore(empty)).problems).toEqual(['no schema_migrations table: this is not a restored hub database']);
    await empty.close();
  });
});

// ---------------------------------------------------------------- the drill, end to end on Postgres

const tools = process.env.BACKUP_DRILL_PG_TOOLS_IMAGE;
const has = (cmd: string) => spawnSync('sh', ['-c', `command -v ${cmd}`]).status === 0;
const ready = Boolean(process.env.HUB_TEST_DATABASE_URL) && has('gpg') && (has('pg_dump') || Boolean(tools)) && existsSync(join(ROOT, 'apps/hub/dist/verify-restore.js'));
if (process.env.BACKUP_DRILL === '1' && !ready) {
  throw new Error('BACKUP_DRILL=1 but a prerequisite is missing: HUB_TEST_DATABASE_URL, gpg, pg_dump (or BACKUP_DRILL_PG_TOOLS_IMAGE) and a built hub (npm run build)');
}

describe.skipIf(!ready)('backup drill on Postgres', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bc-backup-'));
  const pass = join(dir, 'passphrase');
  const out = join(dir, 'backups');
  let source: string;
  let token: string;
  let orgId: string;

  const run = (script: string, args: string[], env: Record<string, string>) => spawnSync('bash', [join(ROOT, 'scripts/backup', script), ...args], {
    env: { PATH: process.env.PATH ?? '', HOME: dir, GNUPGHOME: join(dir, 'gnupg'), ...(tools ? { PG_TOOLS_IMAGE: tools } : {}), ...env }, encoding: 'utf8', timeout: 180_000,
  });
  const latest = () => join(out, readdirSync(out).filter((f) => f.endsWith('.dump.gpg')).sort().at(-1)!);

  beforeAll(async () => {
    execFileSync('mkdir', ['-p', join(dir, 'gnupg')]);
    execFileSync('chmod', ['700', join(dir, 'gnupg')]);
    writeFileSync(pass, randomBytes(24).toString('base64'), { mode: 0o600 });
    source = (await testDatabaseUrl())!;
    const db = await createPostgresDb(source);
    const hub = await startHub({ encryptionKey: KEY }, { db });
    const owner = await new hub.Browser().signIn('owner@drill.test');
    const a = await owner.setUp('Drill Co');
    ({ token, orgId } = a);
    await hub.assure(token);
    const userId = (await db.system((tx) => tx.query<{ id: string }>("select id from users where email = 'owner@drill.test'")))[0]!.id;
    await addSlackChannel(db, orgId, userId, 'Billing', 'https://hooks.slack.com/services/T0/B0/DrillSecret', KEY);
    await db.close();
  }, 180_000);

  it('backs up encrypted, restores into a new database, verifies it, and the hub serves the restored data', async () => {
    const b = run('backup.sh', [out], { DATABASE_URL: source, BACKUP_PASSPHRASE_FILE: pass });
    expect(b.status, b.stderr).toBe(0);
    const file = latest();
    // Encrypted: no table name, email or webhook in the file.
    const bytes = readFileSync(file);
    for (const plain of ['discrepancies', 'owner@drill.test', 'hooks.slack.com', 'DrillSecret']) expect(bytes.includes(plain), plain).toBe(false);
    expect(readFileSync(file.replace('.dump.gpg', '.manifest.json'), 'utf8')).not.toContain('owner@drill.test');

    const target = (await testDatabaseUrl())!;
    const r = run('restore.sh', [file], { RESTORE_DATABASE_URL: target, BACKUP_PASSPHRASE_FILE: pass, HUB_ENCRYPTION_KEY: KEY.toString('base64') });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    const report = JSON.parse(r.stdout.slice(r.stdout.indexOf('{'))) as { ok: boolean; problems: string[]; secrets: { undecryptable: number } };
    expect(report).toMatchObject({ ok: true, problems: [], secrets: { stored: 1, undecryptable: 0 } });

    // The hub on the restored database: migrations are current, the old API token reads the old runs.
    const restored = await createPostgresDb(target);
    expect(await migrate(restored)).toEqual([]);
    const app = createHubApp({ db: restored, mailer: new MemoryMailer(), log: silentLogger, baseUrl: 'http://hub.test', secure: false });
    const runs = await (await app.request('http://hub.test/api/v1/runs', { headers: { Authorization: `Bearer ${token}` } })).json() as { data: unknown[] };
    expect(runs.data.length).toBeGreaterThan(0);
    await restored.close();
  }, 300_000);

  it('refuses a changed backup, a wrong passphrase and a database that is not empty, and changes nothing', async () => {
    const file = latest();
    // A byte changed (and the checksum file updated to match, as an attacker would): gpg's integrity check refuses it.
    const changed = join(dir, 'changed.dump.gpg');
    const bytes = readFileSync(file);
    bytes[Math.floor(bytes.length / 2)]! ^= 0xff;
    writeFileSync(changed, bytes);
    writeFileSync(changed.replace('.dump.gpg', '.manifest.json'), readFileSync(file.replace('.dump.gpg', '.manifest.json')));
    const target = (await testDatabaseUrl())!;
    const tampered = run('restore.sh', [changed], { RESTORE_DATABASE_URL: target, BACKUP_PASSPHRASE_FILE: pass });
    expect(tampered.status).not.toBe(0);
    const wrongPass = join(dir, 'wrong');
    writeFileSync(wrongPass, 'not-the-passphrase-at-all-0000', { mode: 0o600 });
    expect(run('restore.sh', [file], { RESTORE_DATABASE_URL: target, BACKUP_PASSPHRASE_FILE: wrongPass }).status).not.toBe(0);
    // Nothing was restored by either attempt (single transaction, and pipefail).
    const db = await createPostgresDb(target);
    expect(await db.system((tx) => tx.query("select tablename from pg_tables where schemaname = 'public'"))).toEqual([]);
    await db.close();
    // A database with tables is refused before anything is written.
    const refused = run('restore.sh', [file], { RESTORE_DATABASE_URL: source, BACKUP_PASSPHRASE_FILE: pass });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('the target database is not empty');
  }, 300_000);

  it('deletes backups past their retention, keeps recent ones', () => {
    const old = join(out, 'billconcile-20200101T000000Z.dump.gpg');
    writeFileSync(old, 'old');
    const past = new Date(Date.now() - 40 * 86_400_000);
    utimesSync(old, past, past);
    const b = run('backup.sh', [out], { DATABASE_URL: source, BACKUP_PASSPHRASE_FILE: pass, BACKUP_RETENTION_DAYS: '30' });
    expect(b.status, b.stderr).toBe(0);
    expect(existsSync(old)).toBe(false);
    expect(readdirSync(out).filter((f) => f.endsWith('.dump.gpg')).length).toBe(2);
  }, 300_000);
});

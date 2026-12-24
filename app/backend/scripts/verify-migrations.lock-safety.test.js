'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  lintMigrationSql,
  hasBoundedLockTimeout,
  assertLockContract,
  createLockTracker,
} = require('./verify-migrations.js');

function lint(sql, filename = '20990101000000_test.sql', options = {}) {
  return lintMigrationSql(sql, filename, options);
}

test('safe: concurrent index with lock_timeout passes', () => {
  const sql = `
SET lock_timeout = '5s';
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_users_email ON users(email);
`;
  const issues = lint(sql);
  assert.deepEqual(issues, []);
});

test('unsafe: non-concurrent CREATE INDEX on existing table fails with actionable guidance', () => {
  const sql = `
SET lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
`;
  const issues = lint(sql);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].rule, 'index-concurrently');
  assert.match(issues[0].message, /CREATE INDEX CONCURRENTLY/);
  assert.match(issues[0].message, /lock-safety-override/);
});

test('safe: non-concurrent index allowed with explicit override reason', () => {
  const sql = `
SET lock_timeout = '5s';
-- lock-safety-override: table is empty during bootstrap and migration runs outside peak traffic
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
`;
  const issues = lint(sql);
  assert.deepEqual(issues, []);
});

test('unsafe: ADD COLUMN NOT NULL without DEFAULT fails', () => {
  const sql = `
SET lock_timeout = '5s';
ALTER TABLE users ADD COLUMN email TEXT NOT NULL;
`;
  const issues = lint(sql);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].rule, 'add-column-not-null-no-default');
  assert.match(issues[0].message, /backfill/i);
});

test('safe: ADD COLUMN NOT NULL with DEFAULT passes', () => {
  const sql = `
SET lock_timeout = '5s';
ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
`;
  const issues = lint(sql);
  assert.deepEqual(issues, []);
});

test('unsafe: ADD COLUMN NOT NULL with volatile DEFAULT fails', () => {
  const sql = `
SET lock_timeout = '5s';
ALTER TABLE users ADD COLUMN created_at TIMESTAMPTZ NOT NULL DEFAULT now();
`;
  const issues = lint(sql);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].rule, 'add-column-volatile-default');
  assert.match(issues[0].message, /volatile DEFAULT/i);
});

test('safe: nullable ADD COLUMN passes', () => {
  const sql = `
SET lock_timeout = '5s';
ALTER TABLE users ADD COLUMN email TEXT;
`;
  const issues = lint(sql);
  assert.deepEqual(issues, []);
});

test('unsafe: ALTER COLUMN TYPE fails', () => {
  const sql = `
SET lock_timeout = '5s';
ALTER TABLE users ALTER COLUMN age TYPE bigint;
`;
  const issues = lint(sql);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].rule, 'alter-column-type');
  assert.match(issues[0].message, /rewrite/i);
});

test('unsafe: SET NOT NULL fails with staged-migration guidance', () => {
  const sql = `
SET lock_timeout = '5s';
ALTER TABLE users ALTER COLUMN email SET NOT NULL;
`;
  const issues = lint(sql);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].rule, 'set-not-null');
  assert.match(issues[0].message, /NOT VALID/);
});

test('unsafe: missing lock_timeout guard fails for new migrations', () => {
  const sql = `
CREATE TABLE IF NOT EXISTS users(id uuid primary key);
`;
  const issues = lint(sql);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].rule, 'lock-timeout-guard');
  assert.match(issues[0].message, /SET lock_timeout = '5s'/);
});

test('baseline migration is exempt from legacy lock-safety violations', () => {
  const sql = `CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);`;
  const baseline = { migrations: { '20200101000000_legacy.sql': { reason: 'legacy' } } };
  const issues = lint(sql, '20200101000000_legacy.sql', { baseline });
  assert.deepEqual(issues, []);
});

test('hasBoundedLockTimeout accepts bounded values and rejects missing/zero', () => {
  assert.equal(hasBoundedLockTimeout("SET lock_timeout = '5s';"), true);
  assert.equal(hasBoundedLockTimeout("SET LOCAL lock_timeout = '500ms';"), true);
  assert.equal(hasBoundedLockTimeout("SET lock_timeout = '0';"), false);
  assert.equal(hasBoundedLockTimeout("SELECT 1;"), false);
});

test('verify-migrations fails when a paired rollback file is missing', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qx-migrations-'));
  const migrationsDir = path.join(tmp, 'migrations');
  const rollbackDir = path.join(migrationsDir, 'rollback');
  fs.mkdirSync(rollbackDir, { recursive: true });

  const forward = `SET lock_timeout = '5s';\nCREATE TABLE IF NOT EXISTS t1(id uuid primary key);\n`;
  fs.writeFileSync(path.join(migrationsDir, '20990101000000_create_t1.sql'), forward);

  // Run a copy of the script in an isolated cwd by invoking node on a temp harness
  // that points MIGRATIONS_DIR via env-less monkeypatch isn't possible; instead
  // invoke the real script against a temp project layout.
  const project = path.join(tmp, 'app', 'backend', 'scripts');
  const mig = path.join(tmp, 'app', 'backend', 'supabase', 'migrations');
  const rb = path.join(mig, 'rollback');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(rb, { recursive: true });

  // copy script
  const src = path.resolve(__dirname, 'verify-migrations.js');
  const baselineSrc = path.resolve(__dirname, 'migration-safety-baseline.json');
  fs.copyFileSync(src, path.join(project, 'verify-migrations.js'));
  fs.copyFileSync(baselineSrc, path.join(project, 'migration-safety-baseline.json'));
  fs.writeFileSync(path.join(mig, '20990101000000_create_t1.sql'), forward);
  // intentionally no rollback file

  const res = spawnSync(process.execPath, [path.join(project, 'verify-migrations.js')], {
    cwd: tmp,
    encoding: 'utf8',
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr + res.stdout, /Missing paired rollback migration file/);
  assert.match(res.stderr + res.stdout, /20990101000000_down_create_t1.sql/);
});

test('lock contract requires acquire before phases and release after', () => {
  const lock = createLockTracker();
  const events = [];
  lock.acquire('pre-forward');
  events.push({ type: 'acquire', phase: 'pre-forward' });
  events.push({ type: 'phase', phase: 'version-ordering' });
  events.push({ type: 'phase', phase: 'forward' });
  lock.release('post-idempotency');
  events.push({ type: 'release', phase: 'post-idempotency' });
  assert.doesNotThrow(() => assertLockContract(events, ['version-ordering', 'forward']));
});

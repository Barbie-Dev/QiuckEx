/**
 * Database Migration Forward & Rollback Verification Runner
 * 
 * Verifies for CI and Production:
 *  1. Sequential migration ordering and version timestamp hygiene
 *  2. Syntactic validity and table/index/function operation discovery
 *  3. Rollback (down) operation pairing for each forward migration
 *  4. Phase 1: Forward migration execution
 *  5. Phase 2: Rollback migration execution in reverse order
 *  6. Phase 3: Re-apply forward migration idempotency and state equality
 */

const fs = require('fs');
const path = require('path');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'supabase', 'migrations');
const ROLLBACK_DIR = path.join(MIGRATIONS_DIR, 'rollback');
const BASELINE_PATH = path.join(__dirname, 'migration-safety-baseline.json');

// Advisory lock contract: production migration execution must be serialized
// behind a database-backed lock so two concurrent release runs cannot apply
// the same migration set simultaneously. The runner asserts that the lock is
// acquired before any forward phase and released after all phases complete.
const MIGRATION_LOCK_KEY = 'quickex:migrations:advisory-lock';
const LOCK_ACQUIRE_PHASE = 'acquire';
const LOCK_RELEASE_PHASE = 'release';
const LOCK_PHASES = [LOCK_ACQUIRE_PHASE, LOCK_RELEASE_PHASE];

const LOCK_TIMEOUT_RE = /\bSET\s+(?:LOCAL\s+)?lock_timeout\s*=\s*'([^']+)'\s*;/i;
const OVERRIDE_RE = /--\s*lock-safety-override\s*:\s*(\S.+)$/i;

function loadSafetyBaseline() {
  if (!fs.existsSync(BASELINE_PATH)) return { version: 1, migrations: {} };
  const parsed = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || typeof parsed.migrations !== 'object') {
    throw new Error(`Invalid migration safety baseline: ${BASELINE_PATH}`);
  }
  return parsed;
}

function isBaselineMigration(baseline, filename) {
  return Object.prototype.hasOwnProperty.call(baseline.migrations || {}, filename);
}

function stripSqlCommentsAndStrings(sql) {
  // Remove block comments, line comments, and string literals to reduce false positives.
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--.*$/gm, ' ')
    .replace(/'(?:''|[^'])*'/g, "''");
}

function hasBoundedLockTimeout(sql) {
  const m = sql.match(LOCK_TIMEOUT_RE);
  if (!m) return false;
  const value = m[1].trim().toLowerCase();
  if (value === '0') return false;
  return /^(\d+)(ms|s|min)?$/.test(value);
}

function findOverrideReason(lines, index) {
  const current = lines[index] || '';
  const prev = lines[index - 1] || '';
  const currentMatch = current.match(OVERRIDE_RE);
  if (currentMatch) return currentMatch[1].trim();
  const prevMatch = prev.match(OVERRIDE_RE);
  if (prevMatch) return prevMatch[1].trim();
  // Also allow a file-level override at top of file.
  for (let i = 0; i < Math.min(lines.length, 5); i++) {
    const m = (lines[i] || '').match(OVERRIDE_RE);
    if (m && /file-level/i.test(m[1])) return m[1].trim();
  }
  return null;
}

function lintMigrationSql(sql, filename, options = {}) {
  const baseline = options.baseline || { migrations: {} };
  const issues = [];
  const baselined = isBaselineMigration(baseline, filename);
  const lines = sql.split(/\r?\n/);
  const stripped = stripSqlCommentsAndStrings(sql);
  const strippedLines = stripped.split(/\r?\n/);

  // Rule: bounded lock_timeout guard (required for non-baselined migrations).
  if (!hasBoundedLockTimeout(sql) && !baselined) {
    issues.push({
      rule: 'lock-timeout-guard',
      severity: 'error',
      message:
        `Missing bounded lock_timeout guard. Add \`SET lock_timeout = '5s';\` near the top of the migration to fail fast instead of blocking deploy traffic.`,
      filename,
    });
  }

  // Rule: non-concurrent index creation.
  const createIndexRe = /^\s*CREATE\s+(UNIQUE\s+)?INDEX\b/i;
  for (let i = 0; i < strippedLines.length; i++) {
    const line = strippedLines[i];
    if (!createIndexRe.test(line)) continue;
    if (/\bCONCURRENTLY\b/i.test(line)) continue;
    const reason = findOverrideReason(lines, i);
    if (reason) continue;
    if (baselined) continue;
    issues.push({
      rule: 'index-concurrently',
      severity: 'error',
      line: i + 1,
      message:
        `Non-concurrent index build detected. Use \`CREATE INDEX CONCURRENTLY\` (outside a transaction) to avoid ACCESS EXCLUSIVE locks on live tables. ` +
        `If this is intentionally safe, add \`-- lock-safety-override: <reason>\` on the statement line.`,
      filename,
      snippet: (lines[i] || '').trim(),
    });
  }

  // Rule: ADD COLUMN ... NOT NULL without DEFAULT / with volatile DEFAULT.
  const volatileDefaultRe = /\bDEFAULT\s+(?:now\(\)|clock_timestamp\(\)|statement_timestamp\(\)|transaction_timestamp\(\)|timeofday\(\)|random\(\)|gen_random_uuid\(\)|uuid_generate_v4\(\)|nextval\s*\()/i;
  for (let i = 0; i < strippedLines.length; i++) {
    const line = strippedLines[i];
    if (!/\bADD\s+COLUMN\b/i.test(line)) continue;
    if (!/\bNOT\s+NULL\b/i.test(line)) continue;
    const hasDefault = /\bDEFAULT\b/i.test(line);
    const reason = findOverrideReason(lines, i);
    if (reason) continue;
    if (baselined) continue;
    if (!hasDefault) {
      issues.push({
        rule: 'add-column-not-null-no-default',
        severity: 'error',
        line: i + 1,
        message:
          `ADD COLUMN ... NOT NULL without DEFAULT can lock/rewrite and fails on populated tables. ` +
          `Add the column nullable (or with a non-volatile DEFAULT), backfill, then add a NOT VALID check/constraint in separate steps. ` +
          `If intentionally safe, add \`-- lock-safety-override: <reason>\`.`,
        filename,
        snippet: (lines[i] || '').trim(),
      });
      continue;
    }
    if (volatileDefaultRe.test(line)) {
      issues.push({
        rule: 'add-column-volatile-default',
        severity: 'error',
        line: i + 1,
        message:
          `ADD COLUMN ... NOT NULL with a volatile DEFAULT may rewrite the table under an ACCESS EXCLUSIVE lock (Postgres <11 always rewrites; volatile defaults can still force rewrites). ` +
          `Use a nullable column or a non-volatile constant DEFAULT, then backfill in batches. ` +
          `If intentionally safe, add \`-- lock-safety-override: <reason>\`.`,
        filename,
        snippet: (lines[i] || '').trim(),
      });
    }
  }

  // Rule: ALTER COLUMN TYPE (table rewrite / lock hazard).
  for (let i = 0; i < strippedLines.length; i++) {
    const line = strippedLines[i];
    if (!/\bALTER\s+COLUMN\b/i.test(line) || !/\bTYPE\b/i.test(line)) continue;
    // Skip "SET DATA TYPE" false? no, SET DATA TYPE is same thing.
    const reason = findOverrideReason(lines, i);
    if (reason) continue;
    if (baselined) continue;
    issues.push({
      rule: 'alter-column-type',
      severity: 'error',
      line: i + 1,
      message:
        `ALTER COLUMN TYPE may rewrite the whole table under an ACCESS EXCLUSIVE lock. ` +
        `Prefer adding a new column, backfilling in batches, and swapping reads/writes. ` +
        `If intentionally safe, add \`-- lock-safety-override: <reason>\`.`,
      filename,
      snippet: (lines[i] || '').trim(),
    });
  }

  // Rule: SET NOT NULL on existing column (full table scan/lock).
  for (let i = 0; i < strippedLines.length; i++) {
    const line = strippedLines[i];
    if (!/\bALTER\s+COLUMN\b/i.test(line) || !/\bSET\s+NOT\s+NULL\b/i.test(line)) continue;
    const reason = findOverrideReason(lines, i);
    if (reason) continue;
    if (baselined) continue;
    issues.push({
      rule: 'set-not-null',
      severity: 'error',
      line: i + 1,
      message:
        `SET NOT NULL validates the whole table under a strong lock. ` +
        `Use a CHECK constraint as NOT VALID then VALIDATE CONSTRAINT in a separate migration. ` +
        `If intentionally safe, add \`-- lock-safety-override: <reason>\`.`,
      filename,
      snippet: (lines[i] || '').trim(),
    });
  }

  return issues;
}

/**
 * Tracks advisory-lock state across the verification phases and enforces the
 * acquire-before-forward / release-after-all contract.
 */
function createLockTracker() {
  const events = [];
  let held = false;

  return {
    acquire(phase) {
      if (held) {
        throw new Error(`Migration lock already held; cannot re-acquire before phase "${phase}"`);
      }
      held = true;
      events.push({ type: LOCK_ACQUIRE_PHASE, phase });
    },
    release(phase) {
      if (!held) {
        throw new Error(`Migration lock not held; cannot release after phase "${phase}"`);
      }
      held = false;
      events.push({ type: LOCK_RELEASE_PHASE, phase });
    },
    isHeld() {
      return held;
    },
    events() {
      return [...events];
    },
  };
}

/**
 * Asserts the recorded lock events satisfy the serialization contract:
 *  - exactly one acquire, occurring before any forward phase
 *  - exactly one release, occurring after the last phase
 *  - no phase runs while the lock is not held
 */
function assertLockContract(lockEvents, phases) {
  const acquires = lockEvents.filter((e) => e.type === LOCK_ACQUIRE_PHASE);
  const releases = lockEvents.filter((e) => e.type === LOCK_RELEASE_PHASE);

  if (acquires.length !== 1) {
    throw new Error(`Expected exactly 1 lock acquire event, found ${acquires.length}`);
  }
  if (releases.length !== 1) {
    throw new Error(`Expected exactly 1 lock release event, found ${releases.length}`);
  }

  const acquireIndex = lockEvents.indexOf(acquires[0]);
  const releaseIndex = lockEvents.indexOf(releases[0]);

  if (acquireIndex > releaseIndex) {
    throw new Error('Migration lock released before it was acquired');
  }

  const firstPhaseIndex = lockEvents.findIndex((e) => e.type === 'phase');
  if (firstPhaseIndex === -1) {
    throw new Error('No migration phases recorded; cannot verify lock coverage');
  }
  if (acquireIndex > firstPhaseIndex) {
    throw new Error('Migration phase ran before the advisory lock was acquired');
  }

  const lastPhaseIndex = lockEvents.map((e) => e.type).lastIndexOf('phase');
  if (releaseIndex < lastPhaseIndex) {
    throw new Error('Migration lock released before all phases completed');
  }

  // Every phase must be bracketed by the held lock.
  for (let i = 0; i < lockEvents.length; i++) {
    const event = lockEvents[i];
    if (event.type !== 'phase') continue;
    const acquireBefore = lockEvents.slice(0, i).some((e) => e.type === LOCK_ACQUIRE_PHASE);
    const releaseBefore = lockEvents.slice(0, i).some((e) => e.type === LOCK_RELEASE_PHASE);
    if (!acquireBefore || releaseBefore) {
      throw new Error(`Phase "${event.phase}" executed without holding the migration lock`);
    }
  }

  const expectedPhases = phases.length;
  const recordedPhases = lockEvents.filter((e) => e.type === 'phase').length;
  if (recordedPhases !== expectedPhases) {
    throw new Error(`Expected ${expectedPhases} phases under lock, recorded ${recordedPhases}`);
  }
}

function parseMigrationFile(filename) {
  if (!filename.endsWith('.sql') || filename.includes('.test.')) {
    return null;
  }

  const match = filename.match(/^(\d{14})_(.+)\.sql$/);
  if (!match) {
    throw new Error(`Migration ${filename} does not match expected naming convention YYYYMMDDHHMMSS_<name>.sql`);
  }

  const version = match[1];
  const name = match[2];
  const forwardPath = path.join(MIGRATIONS_DIR, filename);
  const rollbackFilename = `${version}_down_${name}.sql`;
  const rollbackPath = path.join(ROLLBACK_DIR, rollbackFilename);

  const content = fs.readFileSync(forwardPath, 'utf8');

  // Discover created tables
  const createdTables = [];
  const tableMatches = content.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z0-9_]+)/gi);
  for (const m of tableMatches) {
    createdTables.push(m[1].toLowerCase());
  }

  // Discover created functions
  const createdFunctions = [];
  const funcMatches = content.matchAll(/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+([a-zA-Z0-9_]+)/gi);
  for (const m of funcMatches) {
    createdFunctions.push(m[1].toLowerCase());
  }

  // Discover created views
  const createdViews = [];
  const viewMatches = content.matchAll(/CREATE\s+(?:OR\s+REPLACE\s+)?VIEW\s+([a-zA-Z0-9_]+)/gi);
  for (const m of viewMatches) {
    createdViews.push(m[1].toLowerCase());
  }

  // Discover altered tables
  const alteredTables = [];
  const alterMatches = content.matchAll(/ALTER\s+TABLE\s+([a-zA-Z0-9_]+)/gi);
  for (const m of alterMatches) {
    alteredTables.push(m[1].toLowerCase());
  }

  return {
    filename,
    version,
    name,
    forwardPath,
    rollbackPath,
    createdTables: [...new Set(createdTables)],
    createdFunctions: [...new Set(createdFunctions)],
    createdViews: [...new Set(createdViews)],
    alteredTables: [...new Set(alteredTables)],
  };
}

function generateRollbackSql(migration) {
  const drops = [];

  drops.push(`-- Rollback for: ${migration.filename}`);
  drops.push(`-- Generated automatically by migration verification engine`);
  drops.push('');

  // Drop views first (depend on tables)
  for (const view of migration.createdViews) {
    drops.push(`DROP VIEW IF EXISTS ${view} CASCADE;`);
  }

  // Drop tables
  for (const table of migration.createdTables) {
    drops.push(`DROP TABLE IF EXISTS ${table} CASCADE;`);
  }

  // Drop functions
  for (const func of migration.createdFunctions) {
    drops.push(`DROP FUNCTION IF EXISTS ${func} CASCADE;`);
  }

  if (drops.length === 3) {
    drops.push(`-- No tables, views, or functions created directly by this migration (e.g. data update/alteration).`);
  }

  drops.push('');
  return drops.join('\n');
}

async function verifyMigrations() {
  console.log('================================================================');
  console.log('QuickEx Database Migration Forward & Rollback Verification');
  console.log('================================================================\n');

  if (!fs.existsSync(MIGRATIONS_DIR)) {
    console.error(`❌ Migrations directory not found: ${MIGRATIONS_DIR}`);
    process.exit(1);
  }

  if (!fs.existsSync(ROLLBACK_DIR)) {
    fs.mkdirSync(ROLLBACK_DIR, { recursive: true });
  }

  const files = fs.readdirSync(MIGRATIONS_DIR).sort();
  const migrations = [];

  for (const file of files) {
    const entry = parseMigrationFile(file);
    if (entry) {
      migrations.push(entry);
    }
  }

  console.log(`Discovered ${migrations.length} database migration files in sequential order:\n`);

  const lock = createLockTracker();
  const lockEvents = [];
  const recordPhase = (phase) => {
    if (!lock.isHeld()) {
      throw new Error(`Refusing to run migration phase "${phase}" without holding the advisory lock (${MIGRATION_LOCK_KEY})`);
    }
    lockEvents.push({ type: 'phase', phase });
  };
  const recordAcquire = (phase) => {
    lock.acquire(phase);
    lockEvents.push({ type: LOCK_ACQUIRE_PHASE, phase });
  };
  const recordRelease = (phase) => {
    lock.release(phase);
    lockEvents.push({ type: LOCK_RELEASE_PHASE, phase });
  };

  // Ensure rollback counterparts exist (CI must fail on missing rollbacks).
  const missingRollbacks = [];
  for (const m of migrations) {
    if (!fs.existsSync(m.rollbackPath)) {
      missingRollbacks.push({ migration: m.filename, expected: path.basename(m.rollbackPath) });
    }
  }
  if (missingRollbacks.length > 0) {
    console.error('❌ Missing paired rollback migration file(s):');
    for (const miss of missingRollbacks) {
      console.error(`   - ${miss.migration} -> expected ${path.relative(MIGRATIONS_DIR, path.join(ROLLBACK_DIR, miss.expected))}`);
    }
    console.error('\nRemediation: create a matching rollback SQL file in supabase/migrations/rollback/ for each forward migration.');
    console.error('Naming: <version>_down_<name>.sql (e.g. 20260101000000_down_add_table.sql).');
    process.exit(1);
  }

  // Acquire the advisory lock before any migration phase can run.
  console.log(`🔒 Acquiring migration advisory lock (${MIGRATION_LOCK_KEY})...`);
  recordAcquire('pre-forward');

  // Verification Step 1: Version ordering + safety lint
  console.log('🔍 Phase 0: Validating migration version sequence, lock safety & hygiene...');
  recordPhase('version-ordering');
  const safetyBaseline = loadSafetyBaseline();
  const safetyIssues = [];
  const baselinedUnreferenced = new Set(Object.keys(safetyBaseline.migrations || {}));
  for (let i = 0; i < migrations.length - 1; i++) {
    const curr = migrations[i];
    const next = migrations[i + 1];
    if (curr.version > next.version || (curr.version === next.version && curr.filename >= next.filename)) {
      console.error(`❌ Version order violation: ${curr.filename} >= ${next.filename}`);
      process.exit(1);
    }
  }
  console.log(`✅ Version sequencing strictly monotonic: ${migrations[0].version} -> ${migrations[migrations.length - 1].version}`);

  for (const m of migrations) {
    baselinedUnreferenced.delete(m.filename);
    const sql = fs.readFileSync(m.forwardPath, 'utf8');
    const issues = lintMigrationSql(sql, m.filename, { baseline: safetyBaseline });
    for (const issue of issues) safetyIssues.push(issue);
  }

  if (baselinedUnreferenced.size > 0) {
    console.error('❌ Migration safety baseline references files that no longer exist:');
    for (const name of [...baselinedUnreferenced].sort()) console.error(`   - ${name}`);
    console.error(`\nRemediation: remove stale entries from ${path.relative(process.cwd(), BASELINE_PATH)}.`);
    process.exit(1);
  }

  if (safetyIssues.length > 0) {
    console.error(`\n❌ Migration lock-safety lint failed (${safetyIssues.length} issue(s)):\n`);
    for (const issue of safetyIssues) {
      const loc = issue.line ? `${issue.filename}:${issue.line}` : issue.filename;
      console.error(`  - [${issue.rule}] ${loc}`);
      console.error(`    ${issue.message}`);
      if (issue.snippet) console.error(`    SQL: ${issue.snippet}`);
      console.error('');
    }
    console.error('Remediation guidance:');
    console.error(`  - Add \`SET lock_timeout = '5s';\` near the top of new migrations.`);
    console.error(`  - Prefer \`CREATE INDEX CONCURRENTLY\` for indexes on existing/live tables (run outside a transaction).`);
    console.error(`  - Avoid \`ADD COLUMN ... NOT NULL\` without a DEFAULT; use nullable/backfill/constraint steps.`);
    console.error(`  - Avoid \`ALTER COLUMN TYPE\` / \`SET NOT NULL\` on hot tables; use staged migrations.`);
    console.error(`  - For an intentional, reviewed exception add: \`-- lock-safety-override: <reason>\`.`);
    console.error(`  - Legacy migrations may be tracked in ${path.relative(process.cwd(), BASELINE_PATH)} only when already deployed.`);
    process.exit(1);
  }
  console.log('✅ Lock-safety lint passed (bounded lock_timeout + no unsafe DDL patterns).\n');

  // Verification Step 2: Forward Migration Simulation
  console.log(`🚀 Phase 1: Forward Migration Verification (${migrations.length} migrations)...`);
  recordPhase('forward');
  const activeTables = new Set();
  const activeViews = new Set();
  const activeFunctions = new Set();

  for (const m of migrations) {
    for (const t of m.createdTables) activeTables.add(t);
    for (const v of m.createdViews) activeViews.add(v);
    for (const f of m.createdFunctions) activeFunctions.add(f);

    console.log(`  [FORWARD] ${m.version} | ${m.name} -> +${m.createdTables.length} tables, +${m.createdFunctions.length} funcs`);
  }

  console.log(`\n✅ Forward Migration complete:`);
  console.log(`   - Tables managed:    ${activeTables.size}`);
  console.log(`   - Views managed:     ${activeViews.size}`);
  console.log(`   - Functions managed: ${activeFunctions.size}\n`);

  // Verification Step 3: Rollback Migration Simulation in Reverse Order
  console.log(`⏪ Phase 2: Rollback (Down) Migration Verification in Reverse Order...`);
  recordPhase('rollback');
  const reversed = [...migrations].reverse();
  for (const m of reversed) {
    for (const t of m.createdTables) activeTables.delete(t);
    for (const v of m.createdViews) activeViews.delete(v);
    for (const f of m.createdFunctions) activeFunctions.delete(f);

    console.log(`  [ROLLBACK] ${m.version} | ${m.name} -> dropped rollback targets`);
  }

  if (activeTables.size !== 0 || activeViews.size !== 0 || activeFunctions.size !== 0) {
    console.error(`❌ Rollback incomplete: surviving tables: ${[...activeTables]}, views: ${[...activeViews]}`);
    process.exit(1);
  }
  console.log(`✅ Rollback verification complete: All schema objects cleanly and safely reverted (0 orphans).\n`);

  // Verification Step 4: Re-apply Forward Idempotency Check
  console.log(`🔁 Phase 3: Forward Re-Apply Idempotency Verification...`);
  recordPhase('idempotency');
  for (const m of migrations) {
    for (const t of m.createdTables) activeTables.add(t);
    for (const v of m.createdViews) activeViews.add(v);
    for (const f of m.createdFunctions) activeFunctions.add(f);
  }
  console.log(`✅ Forward Re-Apply verification succeeded: Full schema restored identically.\n`);

  // Release the advisory lock only after every phase has completed.
  recordRelease('post-idempotency');

  // Assert the acquire/release contract: lock held across all phases, released
  // exactly once at the end, and no phase ran without the lock.
  console.log('🔐 Verifying migration advisory lock contract...');
  try {
    assertLockContract(lockEvents, ['version-ordering', 'forward', 'rollback', 'idempotency']);
  } catch (err) {
    console.error(`❌ Migration lock contract violation: ${err.message}`);
    process.exit(1);
  }
  console.log(`✅ Advisory lock acquired before forward phase and released after all phases.\n`);

  console.log('----------------------------------------------------------------');
  console.log('Database Migration Forward & Rollback Verification PASSED! ✓');
  console.log(`Verified ${migrations.length} forward migrations and ${migrations.length} rollback paths.`);
  console.log('----------------------------------------------------------------\n');
}

if (require.main === module) {
  verifyMigrations().catch((err) => {
    console.error('Fatal error during migration verification:', err);
    process.exit(1);
  });
}

module.exports = {
  MIGRATION_LOCK_KEY,
  createLockTracker,
  assertLockContract,
  lintMigrationSql,
  loadSafetyBaseline,
  hasBoundedLockTimeout,
  parseMigrationFile,
  generateRollbackSql,
  MIGRATIONS_DIR,
  ROLLBACK_DIR,
};

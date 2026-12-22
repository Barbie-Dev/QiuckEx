#!/usr/bin/env node
/**
 * Fails CI when generated API types drift from the committed OpenAPI spec.
 *
 * Source of truth: docs/openapi.json
 * Generated outputs:
 *  - packages/api-client/src/schemas.d.ts
 *  - packages/api-client/dist (built output)
 */
const { execFileSync } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');

const root = process.cwd();
const specPath = path.join(root, 'docs', 'openapi.json');
const clientDir = path.join(root, 'packages', 'api-client');

function fail(message) {
  console.error(`check-generated-types: ${message}`);
  process.exit(1);
}

if (!existsSync(specPath)) {
  fail(`missing spec at ${path.relative(root, specPath)}. Commit docs/openapi.json (OpenAPI source of truth).`);
}

const pkgPath = path.join(clientDir, 'package.json');
if (!existsSync(pkgPath)) {
  fail('packages/api-client is missing. This repo expects the shared API client package.');
}

let pkg;
try {
  pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
} catch (err) {
  fail(`could not read packages/api-client/package.json: ${err.message}`);
}
if (pkg.name !== '@quickex/api-client') {
  fail(`packages/api-client/package.json must have name "@quickex/api-client" (found "${pkg.name}")`);
}

const run = (cmd, args, cwd) => {
  execFileSync(cmd, args, { cwd, stdio: 'inherit' });
};

console.log('check-generated-types: regenerating @quickex/api-client from docs/openapi.json');
run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'regenerate'], clientDir);

const diff = execFileSync('git', [
  'diff',
  '--name-only',
  '--',
  'docs/openapi.json',
  'packages/api-client/src/schemas.d.ts',
  'packages/api-client/dist',
  'scripts/check-generated-types.js',
], { cwd: root, encoding: 'utf8' }).trim();

if (diff) {
  console.error('check-generated-types: generated API client is out of date with docs/openapi.json.');
  console.error('Run: pnpm api-client:generate (or cd packages/api-client && npm run regenerate) and commit the result.');
  console.error('Changed files:');
  console.error(diff);
  process.exit(1);
}

console.log('check-generated-types: OK (API client matches docs/openapi.json)');

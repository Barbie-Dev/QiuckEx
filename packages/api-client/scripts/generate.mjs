import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(root, '../..');
const jsonSpecPath = resolve(repoRoot, 'docs/openapi.json');
const yamlSpecPath = resolve(repoRoot, 'app/backend/docs/openapi.yaml');
const outPath = resolve(root, 'src/schemas.d.ts');

// Prefer committed JSON spec (source of truth for the generated client).
// If only YAML exists, fail with a clear message.
let specPath = jsonSpecPath;
if (!existsSync(jsonSpecPath)) {
  if (existsSync(yamlSpecPath)) {
    throw new Error(
      `Missing ${jsonSpecPath}. Generate it from ${yamlSpecPath} and commit docs/openapi.json.`,
    );
  }
  throw new Error(`OpenAPI spec not found at ${jsonSpecPath}`);
}

mkdirSync(dirname(outPath), { recursive: true });

execFileSync(
  process.platform === 'win32' ? 'npx.cmd' : 'npx',
  ['openapi-typescript', specPath, '--output', outPath],
  { stdio: 'inherit', cwd: root },
);

console.log(`Generated typed client schemas -> ${outPath} (from ${specPath})`);

#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const canonicalPath = resolve(root, 'packages/starter/src/spec9.ts');
const canonical = readFileSync(canonicalPath, 'utf8');

const copies = [
  'packages/turso/src/spec9.ts',
  'packages/mongodb/src/spec9.ts',
  'packages/redis/src/spec9.ts',
];

const mismatched = [];
for (const rel of copies) {
  const full = resolve(root, rel);
  let contents;
  try {
    contents = readFileSync(full, 'utf8');
  } catch {
    mismatched.push(`${rel} (missing)`);
    continue;
  }
  if (contents !== canonical) {
    mismatched.push(rel);
  }
}

if (mismatched.length > 0) {
  console.error('spec9.ts copies differ from packages/starter/src/spec9.ts:');
  for (const item of mismatched) {
    console.error(`  - ${item}`);
  }
  process.exit(1);
}

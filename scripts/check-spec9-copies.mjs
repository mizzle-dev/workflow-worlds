#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sharedFiles = ['spec9.ts', 'spec10.ts', 'hook-claim.ts', 'queue-auth.ts', 'start-hook.ts'];
const worlds = ['turso', 'mongodb', 'redis'];

const mismatched = [];
for (const file of sharedFiles) {
  const canonical = readFileSync(resolve(root, 'packages/starter/src', file), 'utf8');
  for (const world of worlds) {
    const rel = `packages/${world}/src/${file}`;
    let contents;
    try {
      contents = readFileSync(resolve(root, rel), 'utf8');
    } catch {
      mismatched.push(`${rel} (missing)`);
      continue;
    }
    if (contents !== canonical) {
      mismatched.push(rel);
    }
  }
}

if (mismatched.length > 0) {
  console.error('Shared rule files differ from their copies in packages/starter/src:');
  for (const item of mismatched) {
    console.error(`  - ${item}`);
  }
  process.exit(1);
}

#!/usr/bin/env node
// Each World keeps its own copy of these files, so a World package has no
// runtime dependency on another. The starter's copy is the reference.
import { readFileSync } from 'node:fs';

const SHARED = ['hook-claim.ts', 'start-hook.ts'];
const WORLDS = ['turso', 'mongodb', 'redis'];

let drifted = 0;
for (const file of SHARED) {
  const reference = readFileSync(`packages/starter/src/${file}`, 'utf8');
  for (const world of WORLDS) {
    const path = `packages/${world}/src/${file}`;
    if (readFileSync(path, 'utf8') !== reference) {
      console.error(`${path} differs from packages/starter/src/${file}; copy the starter's file over it.`);
      drifted++;
    }
  }
}
process.exit(drifted ? 1 : 0);

/**
 * Run Retention Tests for Starter World
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SPEC_VERSION_SINGLE_ORCHESTRATOR } from '@workflow/world';
import { retentionTests } from '@workflow-worlds/testing';

const __dirname = dirname(fileURLToPath(import.meta.url));

const createWorld = async () => {
  const mod = await import(join(__dirname, '..', 'dist', 'index.js'));
  return { world: mod.createWorld() };
};

retentionTests({ createWorld });
retentionTests({ createWorld, specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR });

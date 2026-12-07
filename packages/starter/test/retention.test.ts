/**
 * Run Retention Tests for Starter World
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { retentionTests } from '@workflow-worlds/testing';

const __dirname = dirname(fileURLToPath(import.meta.url));

const createWorld = async () => {
  const mod = await import(join(__dirname, '..', 'dist', 'index.js'));
  return { world: mod.createWorld() };
};

retentionTests({ createWorld });

/**
 * Hook Capability Tests for MongoDB World
 */

import { MongoClient } from 'mongodb';
import { expect, test } from 'vitest';
import { hookCapabilityTests } from '@workflow-worlds/testing';
import { createWorld } from '../dist/index.js';
import { createStorage, databaseName, ensureMongo } from './setup.js';

await ensureMongo();
const mongoUrl = process.env.WORKFLOW_MONGODB_URI!;

const probe = new MongoClient(mongoUrl);
const hello = await probe.db('admin').command({ hello: 1 });
await probe.close();
const transactional = Boolean(hello.setName) || hello.msg === 'isdbgrid';

const world = createWorld({ mongoUrl, databaseName });
const beforeInit = world.capabilities;
await world.hooks.list({});
const { capabilities } = world;

test('declares no force claim before it has seen the topology', () => {
  expect(beforeInit).toEqual({ hookRetention: { active: true } });
});

test(`declares the capabilities a ${transactional ? 'transactional' : 'standalone'} server supports`, () => {
  expect(capabilities).toEqual(
    transactional
      ? { hookRetention: { active: true }, hookForceClaim: true, atomicStartHook: { active: true } }
      : { hookRetention: { active: true } }
  );
});

hookCapabilityTests({ createStorage, capabilities });

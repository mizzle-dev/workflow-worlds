/**
 * Slot Identity Tests for Redis World
 */

import { slotIdentityTests } from '@workflow-worlds/testing';
import { createStorage, setRunSpecVersion } from './setup.js';

slotIdentityTests({ createStorage, setRunSpecVersion });

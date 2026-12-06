/**
 * Slot Identity Tests for MongoDB World
 */

import { slotIdentityTests } from '@workflow-worlds/testing';
import { createStorage, setRunSpecVersion } from './setup.js';

slotIdentityTests({ createStorage, setRunSpecVersion });

/**
 * Streamer Tests for Turso World
 */

import { streamerTests } from '@workflow-worlds/testing';
import { createStreamer } from './setup.js';

streamerTests({ createStreamer, createSecondStreamer: createStreamer });

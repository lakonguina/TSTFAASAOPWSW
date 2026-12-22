/**
 * @fileoverview Unit tests for the 3-state Self-Commitment Switch decision logic.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {resolveCommitmentSwitchAction} from './commitment.ts';

test('resolveCommitmentSwitchAction handles unlocked, solid locked, pending, and busy states', () => {
  // Unlocked -> lock immediately
  assert.equal(resolveCommitmentSwitchAction(false, undefined, false), 'lock');

  // Solidly locked -> request unlock (triggers reflection delay when delay > 0)
  assert.equal(resolveCommitmentSwitchAction(true, undefined, false), 'unlock');

  // Locked with active pending unlock countdown -> re-lock to cancel pending timer
  assert.equal(
    resolveCommitmentSwitchAction(true, Date.now() + 30_000, false),
    'lock',
  );

  // Busy in-flight IPC/RPC guard -> ignore rapid duplicate clicks
  assert.equal(resolveCommitmentSwitchAction(false, undefined, true), 'noop');
  assert.equal(resolveCommitmentSwitchAction(true, undefined, true), 'noop');
  assert.equal(
    resolveCommitmentSwitchAction(true, Date.now() + 15_000, true),
    'noop',
  );
});

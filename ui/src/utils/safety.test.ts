/**
 * @fileoverview Unit tests for system-utility safety classification and
 * governing reflection wait-time resolution.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import type {Snapshot} from '../model/types.ts';
import {effectiveDelayForFacet, isSystemUtilityApp} from './format.ts';

test('isSystemUtilityApp hides OS configuration utilities while keeping user apps visible', () => {
  // Dangerous Linux utilities -> hidden by default
  assert.equal(
    isSystemUtilityApp(
      'nm-connection-editor',
      'Advanced Network Configuration',
      'desktop',
    ),
    true,
  );
  assert.equal(
    isSystemUtilityApp('gnome-control-center', 'Settings', 'desktop'),
    true,
  );
  assert.equal(
    isSystemUtilityApp('gnome-terminal', 'Terminal', 'desktop'),
    true,
  );

  // User desktop apps -> visible by default
  assert.equal(
    isSystemUtilityApp(
      'beeper-4.3.366-x86_64.appimage',
      'Beeper',
      'desktop',
    ),
    false,
  );
  assert.equal(
    isSystemUtilityApp('brave-browser-stable', 'Brave Web Browser', 'desktop'),
    false,
  );
  assert.equal(isSystemUtilityApp('discord', 'Discord', 'desktop'), false);

  // Android system apps vs user apps
  assert.equal(
    isSystemUtilityApp('com.android.settings', 'Settings', 'android'),
    true,
  );
  assert.equal(
    isSystemUtilityApp('com.google.android.dialer', 'Phone', 'android'),
    true,
  );
  assert.equal(
    isSystemUtilityApp('com.twitter.android', 'X', 'android'),
    false,
  );
  assert.equal(
    isSystemUtilityApp('com.beeper.android', 'Beeper', 'android'),
    false,
  );
});

test('effectiveDelayForFacet resolves list override or inherits global delay', () => {
  const mockSnap = {
    delay_minutes: 1440,
    list_members: {
      default: ['web:x.com'],
      work: ['app:discord'],
      quick: ['web:reddit.com'],
    },
    list_delays: {
      work: 60,
    },
  } as unknown as Snapshot;

  assert.equal(effectiveDelayForFacet('web:x.com', mockSnap), 1440);
  assert.equal(effectiveDelayForFacet('app:discord', mockSnap), 60);
  assert.equal(effectiveDelayForFacet('web:reddit.com', mockSnap), 1440);
  assert.equal(effectiveDelayForFacet('app:unassigned', mockSnap), 1440);
});

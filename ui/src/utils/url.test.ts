/**
 * @fileoverview Unit tests for pure URL and schedule formatting utilities.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  formatCountdown,
  formatDelay,
  formatScheduleSummary,
  hhMmToMinutes,
  minutesToHhMm,
} from './format.ts';
import {
  hostOf,
  looksLikeUrl,
  matchesDomain,
  NEW_TAB_URL,
  normalizeOmniboxInput,
  parseInternalPage,
  pathOf,
  SETTINGS_URL,
} from './url.ts';

test('normalizeOmniboxInput maps internal pages, domains, and search queries', () => {
  assert.equal(normalizeOmniboxInput(''), NEW_TAB_URL);
  assert.equal(normalizeOmniboxInput('chrome://settings'), SETTINGS_URL);
  assert.equal(normalizeOmniboxInput('tst://settings'), SETTINGS_URL);
  assert.equal(normalizeOmniboxInput('youtube.com'), 'https://youtube.com');
  assert.equal(
    normalizeOmniboxInput('localhost:5173/test'),
    'http://localhost:5173/test',
  );
  assert.equal(
    normalizeOmniboxInput('how to focus'),
    'https://www.google.com/search?q=how%20to%20focus',
  );
});

test('hostOf, pathOf, and matchesDomain align with tst_core semantics', () => {
  assert.equal(hostOf('https://www.YouTube.com/shorts/abc?x=1'), 'youtube.com');
  assert.equal(pathOf('https://www.youtube.com/shorts/'), '/shorts');
  assert.equal(pathOf('https://www.youtube.com/'), '');
  assert.equal(matchesDomain('m.youtube.com', 'youtube.com'), true);
  assert.equal(matchesDomain('twitter.com', 'x.com'), true);
  assert.equal(matchesDomain('notyoutube.com', 'youtube.com'), false);
  assert.equal(looksLikeUrl('x.com/explore'), true);
  assert.equal(looksLikeUrl('search terms'), false);
  assert.equal(parseInternalPage(NEW_TAB_URL), 'newtab');
  assert.equal(parseInternalPage(SETTINGS_URL), 'settings');
});

test('schedule and delay formatters produce crisp Chrome labels', () => {
  assert.equal(formatDelay(0), 'Off');
  assert.equal(formatDelay(60, true), '30 sec (DEV)');
  assert.equal(formatDelay(90, false), '1 h 30 min');
  assert.equal(formatDelay(1440, false), '24 hours');
  assert.equal(minutesToHhMm(9 * 60 + 5), '09:05');
  assert.equal(hhMmToMinutes('22:30'), 22 * 60 + 30);
  assert.equal(formatCountdown(10_000, 0), '10s');
  assert.equal(
    formatScheduleSummary({start_min: 540, end_min: 1080}, 30, 600),
    'Allowed 09:00–18:00 · 30m/day (20 min left)',
  );
});

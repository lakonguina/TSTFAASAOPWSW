/**
 * @fileoverview Unit tests for pure URL and schedule formatting utilities.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  exportBookmarksToNetscapeHtml,
  parseNetscapeBookmarksHtml,
} from './bookmarks_io.ts';
import {
  formatBytes,
  formatCountdown,
  formatDelay,
  formatScheduleSummary,
  groupHistoryByDay,
  hasApplicableWebQuota,
  hasDuePendingAction,
  hhMmToMinutes,
  minutesToHhMm,
} from './format.ts';
import {
  ACTIVITY_URL,
  BLOCKING_URL,
  BOOKMARKS_URL,
  defaultTitleForUrl,
  DOWNLOADS_URL,
  EXTENSIONS_URL,
  extractChromeWebStoreId,
  formatPermissionLabel,
  formatPermissionPromptQuestion,
  HISTORY_URL,
  hostOf,
  isNavigableWebUrl,
  looksLikeUrl,
  matchesDomain,
  NEW_TAB_URL,
  normalizeOmniboxInput,
  parseInternalPage,
  pathOf,
  SETTINGS_URL,
  unwrapViewSource,
} from './url.ts';

test('normalizeOmniboxInput maps internal pages, domains, and search queries', () => {
  assert.equal(normalizeOmniboxInput(''), NEW_TAB_URL);
  assert.equal(normalizeOmniboxInput('chrome://settings'), SETTINGS_URL);
  assert.equal(normalizeOmniboxInput('tst://settings'), SETTINGS_URL);
  assert.equal(normalizeOmniboxInput('tst://blocking'), BLOCKING_URL);
  assert.equal(normalizeOmniboxInput('tst://activity'), ACTIVITY_URL);
  assert.equal(normalizeOmniboxInput('chrome://activity'), ACTIVITY_URL);
  assert.equal(normalizeOmniboxInput('chrome://extensions'), EXTENSIONS_URL);
  assert.equal(normalizeOmniboxInput('tst://extensions'), EXTENSIONS_URL);
  assert.equal(normalizeOmniboxInput('chrome://bookmarks'), BOOKMARKS_URL);
  assert.equal(normalizeOmniboxInput('chrome://history'), HISTORY_URL);
  assert.equal(normalizeOmniboxInput('chrome://downloads'), DOWNLOADS_URL);
  assert.equal(normalizeOmniboxInput('youtube.com'), 'https://youtube.com');
  assert.equal(
    normalizeOmniboxInput('view-source:example.com/a'),
    'view-source:https://example.com/a',
  );
  assert.equal(
    unwrapViewSource('view-source:https://x.com/explore'),
    'https://x.com/explore',
  );
  assert.equal(isNavigableWebUrl('view-source:https://x.com'), true);
  assert.equal(isNavigableWebUrl('file:///home/user/doc.pdf'), true);
  assert.equal(hostOf('view-source:https://www.x.com/home'), 'x.com');
  assert.equal(
    normalizeOmniboxInput('localhost:5173/test'),
    'http://localhost:5173/test',
  );
  assert.equal(
    normalizeOmniboxInput('how to focus'),
    'https://www.google.com/search?q=how%20to%20focus',
  );
  assert.equal(
    normalizeOmniboxInput('how to focus', 'duckduckgo'),
    'https://duckduckgo.com/?q=how%20to%20focus',
  );
  assert.equal(
    normalizeOmniboxInput('how to focus', 'brave'),
    'https://search.brave.com/search?q=how%20to%20focus',
  );
  assert.equal(
    extractChromeWebStoreId(
      'https://chromewebstore.google.com/detail/ublock-origin-lite/ddkjiahejlhfcafbddmgiahcphecmpfh?hl=fr',
    ),
    'ddkjiahejlhfcafbddmgiahcphecmpfh',
  );
  assert.equal(extractChromeWebStoreId('https://example.com/detail/abc'), null);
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
  assert.equal(parseInternalPage(BLOCKING_URL), 'blocking');
  assert.equal(parseInternalPage(ACTIVITY_URL), 'activity');
  assert.equal(parseInternalPage(BOOKMARKS_URL), 'bookmarks');
  assert.equal(parseInternalPage(HISTORY_URL), 'history');
  assert.equal(parseInternalPage(DOWNLOADS_URL), 'downloads');
  assert.equal(parseInternalPage(EXTENSIONS_URL), 'extensions');
  assert.equal(parseInternalPage(SETTINGS_URL), 'settings');
  assert.equal(
    normalizeOmniboxInput('chrome-extension://abcdefghijklmnopabcdefghijklmnop/options.html'),
    'chrome-extension://abcdefghijklmnopabcdefghijklmnop/options.html',
  );
  assert.equal(defaultTitleForUrl(BLOCKING_URL), 'Blocking');
  assert.equal(defaultTitleForUrl(ACTIVITY_URL), 'Activity');
  assert.equal(defaultTitleForUrl(BOOKMARKS_URL), 'Bookmarks');
  assert.equal(defaultTitleForUrl(HISTORY_URL), 'History');
  assert.equal(defaultTitleForUrl(DOWNLOADS_URL), 'Downloads');
  assert.equal(defaultTitleForUrl(EXTENSIONS_URL), 'Extensions');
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
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(10 * 1024 * 1024), '10.0 MB');
});

test('Netscape bookmarks HTML export and import preserve root and folders', () => {
  const original = [
    {url: 'https://news.ycombinator.com', title: 'Hacker News', folder: ''},
    {url: 'https://rust-lang.org', title: 'Rust & Cargo', folder: 'Dev'},
    {url: 'https://lit.dev', title: 'Lit 3', folder: 'Dev'},
  ];
  const htmlDoc = exportBookmarksToNetscapeHtml(original);
  assert.ok(htmlDoc.includes('<!DOCTYPE NETSCAPE-Bookmark-file-1>'));
  const parsed = parseNetscapeBookmarksHtml(htmlDoc);
  assert.deepEqual(parsed, original);
});

test('hasApplicableWebQuota and hasDuePendingAction prevent idle media tick storms', () => {
  const emptyQuotaSnap = {
    quotas: {},
    list_members: {},
    pending_delay: null,
    pending_unblocks: {},
    pending_web_removals: {},
    pending_elements: {},
    pending_list_removals: {},
    pending_list_delays: {},
    pending_schedules: {},
  };
  assert.equal(
    hasApplicableWebQuota(
      'https://music.youtube.com/watch?v=123',
      emptyQuotaSnap as never,
    ),
    false,
  );
  assert.equal(hasDuePendingAction(emptyQuotaSnap as never, 1_000), false);

  const activeQuotaSnap = {
    ...emptyQuotaSnap,
    quotas: {'list:focus': 30},
    list_members: {focus: ['web:youtube.com']},
    pending_web_removals: {'x.com': 5_000},
  };
  assert.equal(
    hasApplicableWebQuota(
      'https://music.youtube.com/watch?v=123',
      activeQuotaSnap as never,
    ),
    true,
  );
  assert.equal(
    hasApplicableWebQuota(
      'https://open.spotify.com/track/1',
      activeQuotaSnap as never,
    ),
    false,
  );
  assert.equal(hasDuePendingAction(activeQuotaSnap as never, 4_000), false);
  assert.equal(hasDuePendingAction(activeQuotaSnap as never, 5_000), true);
});

test('groupHistoryByDay buckets Today and Yesterday and filters queries', () => {
  const now = new Date(2026, 11, 22, 18, 0, 0).getTime();
  const entries = [
    {url: 'https://lit.dev', title: 'Lit Web Components', visited_ms: now - 60_000},
    {
      url: 'https://rust-lang.org',
      title: 'Rust Programming',
      visited_ms: now - 26 * 3_600_000,
    },
  ];
  const groups = groupHistoryByDay(entries, [], '', now);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].dayLabel, 'Today');
  assert.equal(groups[1].dayLabel, 'Yesterday');

  const filtered = groupHistoryByDay(entries, [], 'rust', now);
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].items[0].url, 'https://rust-lang.org');
});

test('permission formatters cover popups and unknown future Chromium permissions', () => {
  assert.equal(formatPermissionLabel('popups'), 'Popups & redirects');
  assert.equal(formatPermissionPromptQuestion('popups'), 'Popup blocked');
  assert.equal(formatPermissionLabel('local-fonts'), 'Local fonts');
  assert.equal(
    formatPermissionPromptQuestion('window-management'),
    'Allow window management?',
  );
});

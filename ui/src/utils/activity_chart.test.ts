import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildDailySeries,
  buildHourlySeries,
  formatAxisDuration,
  formatDuration,
  niceDurationScale,
  pickAxisTickIndices,
} from './activity_chart.ts';

test('niceDurationScale and formatters return clean human durations', () => {
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(42), '42s');
  assert.equal(formatDuration(125), '2m');
  assert.equal(formatDuration(3665), '1h 01m');

  assert.equal(formatAxisDuration(0), '0');
  assert.equal(formatAxisDuration(1800), '30m');
  assert.equal(formatAxisDuration(7200), '2h');

  assert.equal(niceDurationScale(0), 3600);
  assert.equal(niceDurationScale(400), 600);
  assert.equal(niceDurationScale(4200), 7200);
  assert.equal(niceDurationScale(90000), 90000);
});

test('pickAxisTickIndices prevents crowded or truncated x-axis labels', () => {
  assert.deepEqual(pickAxisTickIndices(1, 6), [0]);
  assert.deepEqual(pickAxisTickIndices(5, 6), [0, 1, 2, 3, 4]);
  const thirty = pickAxisTickIndices(30, 6);
  assert.equal(thirty.length <= 6, true);
  assert.equal(thirty[0], 0);
  assert.equal(thirty[thirty.length - 1], 29);

  const hourly = pickAxisTickIndices(24, 7);
  assert.equal(hourly[0], 0);
  assert.equal(hourly[hourly.length - 1], 23);
  assert.equal(hourly.length <= 7, true);
});

test('buildDailySeries fills missing days continuously across selected window', () => {
  const now = new Date(2026, 11, 23, 18, 0, 0);
  const series = buildDailySeries(
    [{day: '2026-12-23', linuxSec: 3600, androidSec: 1800, totalSec: 5000}],
    7,
    now,
    'en-US',
  );
  assert.equal(series.length, 7);
  assert.equal(series[0].key, '2026-12-17');
  assert.equal(series[0].total, 0);
  assert.equal(series[6].key, '2026-12-23');
  assert.equal(series[6].total, 5000);
  assert.equal(series[6].a, 3600);
  assert.equal(series[6].b, 1800);
});

test('buildHourlySeries always emits 24 labeled hour slots', () => {
  const series = buildHourlySeries([
    {hour: 18, webSec: 1200, appSec: 600, totalSec: 1800},
  ]);
  assert.equal(series.length, 24);
  assert.equal(series[0].shortLabel, '00h');
  assert.equal(series[18].fullLabel, '18:00 – 19:00');
  assert.equal(series[18].total, 1800);
  assert.equal(series[23].fullLabel, '23:00 – 00:00');
});

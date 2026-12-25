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

test('pickAxisTickIndices prevents crowded or overlapping x-axis labels', () => {
  assert.deepEqual(pickAxisTickIndices(1, 4), [0]);
  assert.deepEqual(pickAxisTickIndices(4, 4), [0, 1, 2, 3]);
  assert.deepEqual(pickAxisTickIndices(7, 4), [0, 2, 4, 6]);

  for (const span of [7, 14, 30, 90]) {
    const ticks = pickAxisTickIndices(span, 4);
    assert.equal(ticks[0], 0);
    assert.equal(ticks[ticks.length - 1], span - 1);
    assert.equal(ticks.length <= 4, true);
    for (let i = 1; i < ticks.length; i++) {
      assert.equal(
        ticks[i] - ticks[i - 1] >= 2,
        true,
        `expected >=2 gap for span=${span}, got ${JSON.stringify(ticks)}`,
      );
    }
  }

  const hourly = pickAxisTickIndices(24, 7);
  assert.equal(hourly[0], 0);
  assert.equal(hourly[hourly.length - 1], 23);
  assert.equal(hourly.length <= 7, true);
  for (let i = 1; i < hourly.length; i++) {
    assert.equal(hourly[i] - hourly[i - 1] >= 3, true);
  }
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

/**
 * @fileoverview Pure data-shaping, scaling, and axis-tick helpers for the
 * cross-device Activity charts.
 */

export interface ActivityChartBar {
  readonly key: string;
  readonly shortLabel: string;
  readonly fullLabel: string;
  readonly total: number;
  readonly a: number;
  readonly b: number;
}

export interface DailyPointInput {
  readonly day: string;
  readonly linuxSec: number;
  readonly androidSec: number;
  readonly totalSec: number;
}

export interface HourlyPointInput {
  readonly hour: number;
  readonly webSec: number;
  readonly appSec: number;
  readonly totalSec: number;
}

const NICE_SCALE_STEPS_SEC: readonly number[] = [
  60,
  300,
  600,
  900,
  1_800,
  3_600,
  7_200,
  10_800,
  14_400,
  21_600,
  28_800,
  43_200,
  57_600,
  72_000,
  86_400,
];

/** Formats seconds into a readable duration (`0s`, `45s`, `12m`, `2h 05m`). */
export function formatDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec || 0));
  if (s < 60) return `${s}s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}

/** Compact Y-axis label (`0`, `15m`, `1h`, `2h 30m`). */
export function formatAxisDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec || 0));
  if (s === 0) return '0';
  if (s < 60) return `${s}s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h === 0) return `${m}m`;
  return m === 0 ? `${h}h` : `${h}h${String(m).padStart(2, '0')}`;
}

/** Picks a clean rounded Y-axis ceiling >= maxSec. */
export function niceDurationScale(maxSec: number): number {
  const clean = Math.max(0, Math.ceil(maxSec || 0));
  if (clean <= 0) return 3_600;
  for (const step of NICE_SCALE_STEPS_SEC) {
    if (clean <= step) return step;
  }
  return Math.ceil(clean / 3_600) * 3_600;
}

/**
 * Picks at most `maxTicks` evenly spaced indices in `[0, count - 1]`,
 * enforcing a uniform integer stride (`>= 2` when downsampling) and a minimum
 * final-tick gap so X-axis date/hour labels never collide or overlap.
 */
export function pickAxisTickIndices(count: number, maxTicks = 6): number[] {
  if (count <= 0) return [];
  if (count === 1) return [0];
  const limit = Math.max(2, maxTicks);
  if (count <= limit) {
    return Array.from({length: count}, (_, i) => i);
  }
  const step = Math.max(2, Math.ceil((count - 1) / (limit - 1)));
  const indices: number[] = [];
  for (let idx = 0; idx < count - 1; idx += step) {
    indices.push(idx);
  }
  const lastTarget = count - 1;
  const prev = indices[indices.length - 1] ?? 0;
  const minEndGap = Math.max(2, Math.ceil(step * 0.65));
  if (lastTarget - prev < minEndGap && indices.length > 1) {
    indices[indices.length - 1] = lastTarget;
  } else {
    indices.push(lastTarget);
  }
  return indices;
}

function localDateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function parseIsoDay(isoDay: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDay.trim());
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0);
}

/** Formats `YYYY-MM-DD` into a clean short day (`23 déc.`) and full day (`mer. 23 déc.`). */
export function formatDayLabels(
  isoDay: string,
  locale?: string,
): {readonly shortLabel: string; readonly fullLabel: string} {
  const d = parseIsoDay(isoDay);
  if (!d) return {shortLabel: isoDay, fullLabel: isoDay};
  try {
    const shortLabel = new Intl.DateTimeFormat(locale, {
      day: 'numeric',
      month: 'short',
    }).format(d);
    const fullLabel = new Intl.DateTimeFormat(locale, {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
    }).format(d);
    return {shortLabel, fullLabel};
  } catch {
    const fallback = isoDay.slice(5);
    return {shortLabel: fallback, fullLabel: isoDay};
  }
}

/**
 * Builds a continuous calendar-day series covering the requested window (`days`),
 * zero-filling days with no activity so bar spacing and dates stay readable.
 */
export function buildDailySeries(
  rows: readonly DailyPointInput[],
  days: number,
  now = new Date(),
  locale?: string,
): ActivityChartBar[] {
  const byDay = new Map(rows.map((r) => [r.day, r]));
  const span = Math.max(1, Math.min(90, Math.round(days || 7)));
  const anchor = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    12,
    0,
    0,
  );
  const out: ActivityChartBar[] = [];
  for (let offset = span - 1; offset >= 0; offset--) {
    const d = new Date(anchor.getTime() - offset * 86_400_000);
    const iso = localDateKey(d);
    const entry = byDay.get(iso);
    const labels = formatDayLabels(iso, locale);
    out.push({
      key: iso,
      shortLabel: labels.shortLabel,
      fullLabel: labels.fullLabel,
      total: entry?.totalSec ?? 0,
      a: entry?.linuxSec ?? 0,
      b: entry?.androidSec ?? 0,
    });
  }
  return out;
}

/** Builds a full 24-hour series (`00h`..`23h`) with clear range labels. */
export function buildHourlySeries(
  rows: readonly HourlyPointInput[],
): ActivityChartBar[] {
  const byHour = new Map(rows.map((h) => [h.hour, h]));
  return Array.from({length: 24}, (_, h) => {
    const entry = byHour.get(h);
    const hh = String(h).padStart(2, '0');
    const nextHh = String((h + 1) % 24).padStart(2, '0');
    return {
      key: String(h),
      shortLabel: `${hh}h`,
      fullLabel: `${hh}:00 – ${nextHh}:00`,
      total: entry?.totalSec ?? 0,
      a: entry?.webSec ?? 0,
      b: entry?.appSec ?? 0,
    };
  });
}

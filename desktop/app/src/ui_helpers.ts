/**
 * @fileoverview Pure formatting, URL, and Android-parity UiKit HTML helpers.
 */

/** Exact 6 gradient brushes from Android `UiKit.kt`. */
const AVATAR_GRADIENTS: readonly string[] = [
  'linear-gradient(135deg, #FF2D55, #FF375F)',
  'linear-gradient(135deg, #30D158, #34C759)',
  'linear-gradient(135deg, #0A84FF, #64D2FF)',
  'linear-gradient(135deg, #BF5AF2, #0A84FF)',
  'linear-gradient(135deg, #FF9F0A, #FF375F)',
  'linear-gradient(135deg, #64D2FF, #30D158)',
];

/** Escapes HTML special characters for safe template interpolation. */
export function escapeHtml(text: string): string {
  return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
}

/**
 * Formats a reflection delay:
 * - In production (`inSeconds = false`), values are minutes (matching Android `Config`).
 * - In DEV sandbox (`inSeconds = true`), values are seconds capped at 30s.
 */
export function formatDelay(val: number, inSeconds = false): string {
  if (val <= 0) {
    return 'none';
  }
  if (inSeconds) {
    return `${Math.min(30, val)} sec`;
  }
  if (val === 1) {
    return '1 min (test)';
  }
  if (val < 60) {
    return `${val} min`;
  }
  if (val % 60 === 0) {
    return `${val / 60} h`;
  }
  return `${Math.floor(val / 60)} h ${val % 60}`;
}

/** Formats a live countdown until an epoch-ms maturation timestamp. */
export function formatCountdown(targetMs: number): string {
  const diffSec = Math.max(0, Math.ceil((targetMs - Date.now()) / 1000));
  if (diffSec < 60) {
    return `in ${diffSec}s`;
  }
  const min = Math.floor(diffSec / 60);
  const sec = diffSec % 60;
  if (min < 60) {
    return `in ${min}m ${sec}s`;
  }
  const hours = Math.floor(min / 60);
  return `in ${hours}h ${min % 60}m`;
}

/** Formats minutes-of-day (`0..1440`) as `HH:MM` (matching Android `ScheduleUi.hhmm`). */
export function formatHhmm(minutes: number): string {
  const h = Math.floor(minutes / 60) % 24;
  const m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** Extracts a clean lowercase hostname from a URL or domain string. */
export function hostOf(raw: string): string {
  const lower = raw.trim().toLowerCase();
  const afterScheme = lower.includes('://') ? lower.split('://')[1] : lower;
  return (afterScheme ?? '')
      .split('/')[0]
      .split('?')[0]
      .split('#')[0]
      .split(':')[0];
}

/** Normalizes omnibox input into a navigable URL (Google search by default). */
export function normalizeOmniboxInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return '';
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.includes('.') && !trimmed.includes(' ')) {
    return `https://${trimmed}`;
  }
  return `https://www.google.com/search?q=${encodeURIComponent(trimmed)}`;
}

/** Returns a crisp Google S2 favicon URL for a domain. */
export function faviconUrl(domain: string): string {
  const clean = hostOf(domain);
  return `https://www.google.com/s2/favicons?sz=64&domain=${encodeURIComponent(clean)}`;
}

/** Renders an Android-parity `Avatar` gradient tile with initial. */
export function avatarHtml(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = (hash * 31 + name.charCodeAt(i)) | 0;
  }
  const idx = (hash & 0x7fffffff) % AVATAR_GRADIENTS.length;
  const initial = escapeHtml((name.trim()[0] ?? '?').toUpperCase());
  return `<span class="avatar" style="background:${AVATAR_GRADIENTS[idx]}">` +
      `${initial}</span>`;
}

/**
 * @fileoverview Pure URL parsing, normalization, and internal `tst://` routing
 * helpers aligned with `tst_core::url_rules` and Google Chrome omnibox UX.
 */

import type {InternalPageKind} from '../model/types.ts';

export const NEW_TAB_URL = 'tst://newtab';
export const SETTINGS_URL = 'tst://settings';
export const GOOGLE_SEARCH_PREFIX = 'https://www.google.com/search?q=';

/** Returns the internal page kind when `url` is a `tst://` URI, else `null`. */
export function parseInternalPage(url: string): InternalPageKind | null {
  const trimmed = url.trim().toLowerCase();
  if (!trimmed || trimmed === NEW_TAB_URL || trimmed === 'about:blank') {
    return 'newtab';
  }
  if (trimmed === SETTINGS_URL || trimmed.startsWith(`${SETTINGS_URL}/`)) {
    return 'settings';
  }
  return null;
}

/** Returns true when `url` is an `http://` or `https://` web address. */
export function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url.trim());
}

/** Extracts the lowercased hostname without `www.` or port, matching `tst_core`. */
export function hostOf(rawUrl: string): string {
  const trimmed = rawUrl.trim().toLowerCase();
  if (!trimmed || trimmed.startsWith('tst://') || trimmed.startsWith('about:')) {
    return '';
  }
  const withoutScheme = trimmed.includes('://')
    ? (trimmed.split('://')[1] ?? '')
    : trimmed;
  const hostPort = withoutScheme
    .split('/')[0]
    .split('?')[0]
    .split('#')[0];
  const host = hostPort.split(':')[0] ?? '';
  return host.startsWith('www.') ? host.slice(4) : host;
}

/** Extracts the normalized URL path (`""` for root `/`), matching `tst_core`. */
export function pathOf(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!isHttpUrl(trimmed)) {
    return '';
  }
  try {
    const parsed = new URL(trimmed);
    const cleaned = parsed.pathname.replace(/\/+$/, '');
    return cleaned === '' ? '' : cleaned;
  } catch {
    return '';
  }
}

/** True when `candidateHost` equals `domain` or is a subdomain of `domain`. */
export function matchesDomain(candidateHost: string, domain: string): boolean {
  const h = hostOf(candidateHost);
  const d = hostOf(domain);
  if (!h || !d) {
    return false;
  }
  if (h === d || h.endsWith(`.${d}`)) {
    return true;
  }
  if (d === 'x.com' && (h === 'twitter.com' || h.endsWith('.twitter.com'))) {
    return true;
  }
  return false;
}

/** True when `input` looks like a URL or domain rather than a search query. */
export function looksLikeUrl(input: string): boolean {
  const s = input.trim();
  if (!s || /\s/.test(s)) {
    return false;
  }
  if (/^(https?:\/\/|tst:\/\/|about:)/i.test(s)) {
    return true;
  }
  if (/^localhost(:\d+)?(\/.*)?$/i.test(s)) {
    return true;
  }
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/.*)?$/i.test(s);
}

/** Normalizes user omnibox text into a navigable URL or `tst://` address. */
export function normalizeOmniboxInput(raw: string): string {
  const s = raw.trim();
  if (!s) {
    return NEW_TAB_URL;
  }
  const lower = s.toLowerCase();
  if (lower === 'chrome://newtab' || lower === NEW_TAB_URL) {
    return NEW_TAB_URL;
  }
  if (
    lower === 'chrome://settings' ||
    lower === SETTINGS_URL ||
    lower.startsWith(`${SETTINGS_URL}/`)
  ) {
    return SETTINGS_URL;
  }
  if (/^https?:\/\//i.test(s)) {
    return s;
  }
  if (/^localhost(:\d+)?(\/.*)?$/i.test(s)) {
    return `http://${s}`;
  }
  if (looksLikeUrl(s)) {
    return `https://${s}`;
  }
  return `${GOOGLE_SEARCH_PREFIX}${encodeURIComponent(s)}`;
}

/** Human-friendly tab title fallback before `<title>` arrives. */
export function defaultTitleForUrl(url: string): string {
  const internal = parseInternalPage(url);
  if (internal === 'newtab') {
    return 'New Tab';
  }
  if (internal === 'settings') {
    return 'Settings';
  }
  return hostOf(url) || url;
}

/** Formats the URL shown inside the resting Chrome Omnibox (`""` on New Tab). */
export function displayOmniboxUrl(url: string): string {
  if (parseInternalPage(url) === 'newtab') {
    return '';
  }
  return url;
}

/** Returns a Google S2 favicon URL for an HTTP(S) domain. */
export function faviconUrl(urlOrDomain: string): string {
  const host = hostOf(urlOrDomain);
  if (!host) {
    return '';
  }
  return `https://www.google.com/s2/favicons?sz=64&domain=${encodeURIComponent(host)}`;
}

/**
 * @fileoverview Pure URL parsing, normalization, and internal `dorabora://` routing
 * helpers aligned with `dorabora_core::url_rules` and Google Chrome omnibox UX.
 */

import type {
  InternalPageKind,
  SearchEngineId,
  SitePermissionDef,
} from '../model/types.ts';

export const NEW_TAB_URL = 'dorabora://newtab';
export const BLOCKING_URL = 'dorabora://blocking';
export const ACTIVITY_URL = 'dorabora://activity';
export const BOOKMARKS_URL = 'dorabora://bookmarks';
export const HISTORY_URL = 'dorabora://history';
export const DOWNLOADS_URL = 'dorabora://downloads';
export const SETTINGS_URL = 'dorabora://settings';
export const GOOGLE_SEARCH_PREFIX = 'https://www.google.com/search?q=';

/** Supported Omnibox search engine definitions. */
export const SEARCH_ENGINES: Readonly<
  Record<SearchEngineId, {readonly label: string; readonly prefix: string}>
> = {
  google: {label: 'Google', prefix: GOOGLE_SEARCH_PREFIX},
  duckduckgo: {label: 'DuckDuckGo', prefix: 'https://duckduckgo.com/?q='},
  brave: {
    label: 'Brave Search',
    prefix: 'https://search.brave.com/search?q=',
  },
  ecosia: {label: 'Ecosia', prefix: 'https://www.ecosia.org/search?q='},
  startpage: {
    label: 'Startpage',
    prefix: 'https://www.startpage.com/sp/search?query=',
  },
};

/** Canonical Chrome Site Permissions catalog (extensible to any future Chromium permission). */
export const CORE_SITE_PERMISSIONS: readonly SitePermissionDef[] = [
  {id: 'popups', label: 'Popups & redirects', defaultDecision: 'allow'},
  {id: 'geolocation', label: 'Location', defaultDecision: 'ask'},
  {id: 'media', label: 'Camera & microphone', defaultDecision: 'ask'},
  {id: 'notifications', label: 'Notifications', defaultDecision: 'ask'},
  {id: 'clipboard-read', label: 'Clipboard', defaultDecision: 'ask'},
  {id: 'automatic-downloads', label: 'Automatic downloads', defaultDecision: 'allow'},
  {id: 'storage-access', label: 'Embedded sign-in', defaultDecision: 'ask'},
  {id: 'midi', label: 'MIDI devices', defaultDecision: 'ask'},
  {id: 'usb', label: 'USB / HID / Serial', defaultDecision: 'ask'},
];

/** Formats any known or future Chromium permission identifier into a crisp Chrome label. */
export function formatPermissionLabel(permission: string): string {
  const known = CORE_SITE_PERMISSIONS.find((p) => p.id === permission);
  if (known) return known.label;
  const cleaned = permission
    .replace(/[-_]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .trim();
  return cleaned
    ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1)
    : 'Permission';
}

/** Formats the concise Omnibox chip prompt for any known or future permission. */
export function formatPermissionPromptQuestion(permission: string): string {
  switch (permission) {
    case 'popups':
      return 'Popup blocked';
    case 'geolocation':
      return 'Use location?';
    case 'media':
      return 'Use camera/mic?';
    case 'notifications':
      return 'Allow notifications?';
    case 'clipboard-read':
      return 'Read clipboard?';
    case 'storage-access':
      return 'Allow embedded sign-in?';
    default:
      return `Allow ${formatPermissionLabel(permission).toLowerCase()}?`;
  }
}

/** Returns the internal page kind when `url` is a `dorabora://` URI, else `null`. */
export function parseInternalPage(url: string): InternalPageKind | null {
  const trimmed = url.trim().toLowerCase();
  if (!trimmed || trimmed === NEW_TAB_URL || trimmed === 'about:blank') {
    return 'newtab';
  }
  if (trimmed === BLOCKING_URL || trimmed.startsWith(`${BLOCKING_URL}/`)) {
    return 'blocking';
  }
  if (trimmed === ACTIVITY_URL || trimmed.startsWith(`${ACTIVITY_URL}/`)) {
    return 'activity';
  }
  if (trimmed === BOOKMARKS_URL || trimmed.startsWith(`${BOOKMARKS_URL}/`)) {
    return 'bookmarks';
  }
  if (trimmed === HISTORY_URL || trimmed.startsWith(`${HISTORY_URL}/`)) {
    return 'history';
  }
  if (trimmed === DOWNLOADS_URL || trimmed.startsWith(`${DOWNLOADS_URL}/`)) {
    return 'downloads';
  }
  if (trimmed === SETTINGS_URL || trimmed.startsWith(`${SETTINGS_URL}/`)) {
    return 'settings';
  }
  return null;
}

/** Strips a leading `view-source:` prefix so security/host checks inspect the real URL. */
export function unwrapViewSource(url: string): string {
  const trimmed = url.trim();
  return /^view-source:/i.test(trimmed) ? trimmed.slice(12).trim() : trimmed;
}

/** Returns true when `url` is an `http://` or `https://` web address. */
export function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url.trim());
}

/**
 * Returns true when `url` should be rendered by the native browser tab engine
 * (`http://`, `https://`, `view-source:http(s)://`, or local `file://` documents).
 */
export function isNavigableWebUrl(url: string): boolean {
  const trimmed = url.trim();
  if (/^file:\/\//i.test(trimmed)) {
    return true;
  }
  return /^https?:\/\//i.test(unwrapViewSource(trimmed));
}

/** Extracts the lowercased hostname without `www.` or port, matching `dorabora_core`. */
export function hostOf(rawUrl: string): string {
  const trimmed = unwrapViewSource(rawUrl).toLowerCase();
  if (
    !trimmed ||
    trimmed.startsWith('dorabora://') ||
    trimmed.startsWith('about:') ||
    trimmed.startsWith('file://')
  ) {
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

/** Extracts the normalized URL path (`""` for root `/`), matching `dorabora_core`. */
export function pathOf(rawUrl: string): string {
  const trimmed = unwrapViewSource(rawUrl);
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
  if (/^(https?:\/\/|view-source:|file:\/\/|tst:\/\/|about:)/i.test(s)) {
    return true;
  }
  if (/^localhost(:\d+)?(\/.*)?$/i.test(s)) {
    return true;
  }
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/.*)?$/i.test(s);
}

/** Normalizes user omnibox text into a navigable URL or `dorabora://` address. */
export function normalizeOmniboxInput(
  raw: string,
  searchEngine: SearchEngineId = 'google',
): string {
  const s = raw.trim();
  if (!s) {
    return NEW_TAB_URL;
  }
  const lower = s.toLowerCase();
  if (lower === 'chrome://newtab' || lower === NEW_TAB_URL) {
    return NEW_TAB_URL;
  }
  if (
    lower === 'chrome://blocking' ||
    lower === BLOCKING_URL ||
    lower.startsWith(`${BLOCKING_URL}/`)
  ) {
    return BLOCKING_URL;
  }
  if (
    lower === 'chrome://activity' ||
    lower === ACTIVITY_URL ||
    lower.startsWith(`${ACTIVITY_URL}/`)
  ) {
    return ACTIVITY_URL;
  }
  if (
    lower === 'chrome://bookmarks' ||
    lower === BOOKMARKS_URL ||
    lower.startsWith(`${BOOKMARKS_URL}/`)
  ) {
    return BOOKMARKS_URL;
  }
  if (
    lower === 'chrome://history' ||
    lower === HISTORY_URL ||
    lower.startsWith(`${HISTORY_URL}/`)
  ) {
    return HISTORY_URL;
  }
  if (
    lower === 'chrome://downloads' ||
    lower === DOWNLOADS_URL ||
    lower.startsWith(`${DOWNLOADS_URL}/`)
  ) {
    return DOWNLOADS_URL;
  }
  if (
    lower === 'chrome://settings' ||
    lower === SETTINGS_URL ||
    lower.startsWith(`${SETTINGS_URL}/`)
  ) {
    return SETTINGS_URL;
  }
  if (lower === 'about:blank' || lower.startsWith('about:') || lower.startsWith('dorabora://')) {
    return NEW_TAB_URL;
  }
  if (/^view-source:/i.test(s)) {
    const inner = unwrapViewSource(s);
    const normalizedInner = /^https?:\/\//i.test(inner)
      ? inner
      : /^localhost(:\d+)?(\/.*)?$/i.test(inner)
        ? `http://${inner}`
        : `https://${inner}`;
    return `view-source:${normalizedInner}`;
  }
  if (/^(https?:\/\/|file:\/\/)/i.test(s)) {
    return s;
  }
  if (/^localhost(:\d+)?(\/.*)?$/i.test(s)) {
    return `http://${s}`;
  }
  if (looksLikeUrl(s)) {
    return `https://${s}`;
  }
  const engine = SEARCH_ENGINES[searchEngine] ?? SEARCH_ENGINES.google;
  return `${engine.prefix}${encodeURIComponent(s)}`;
}

/** Human-friendly tab title fallback before `<title>` arrives. */
export function defaultTitleForUrl(url: string): string {
  const internal = parseInternalPage(url);
  if (internal === 'newtab') {
    return 'New Tab';
  }
  if (internal === 'blocking') {
    return 'Blocking';
  }
  if (internal === 'activity') {
    return 'Activity';
  }
  if (internal === 'bookmarks') {
    return 'Bookmarks';
  }
  if (internal === 'history') {
    return 'History';
  }
  if (internal === 'downloads') {
    return 'Downloads';
  }
  if (internal === 'settings') {
    return 'Settings';
  }
  if (/^view-source:/i.test(url)) {
    return `view-source:${hostOf(url) || unwrapViewSource(url)}`;
  }
  if (/^file:\/\//i.test(url)) {
    let decoded = url;
    try {
      decoded = decodeURIComponent(url);
    } catch {}
    const parts = decoded.split('/');
    return parts[parts.length - 1] || url;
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

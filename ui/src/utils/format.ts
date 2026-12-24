/**
 * @fileoverview Pure formatting, system-utility safety classification, and
 * unified catalog helpers shared across Desktop and Android.
 */

import type {
  HistoryEntry,
  HostPlatform,
  InstalledApp,
  ServiceDef,
  Snapshot,
  WindowRule,
} from '../model/types.ts';
import {hostOf, matchesDomain} from './url.ts';

/** Formats a reflection wait time in minutes (respecting 30s local DEV sandbox). */
export function formatDelay(minutes: number, isDevSandbox = false): string {
  if (minutes <= 0) {
    return 'Off';
  }
  if (isDevSandbox) {
    return `${Math.min(30, minutes)} sec (DEV)`;
  }
  if (minutes === 1) {
    return '1 min';
  }
  if (minutes < 60) {
    return `${minutes} min`;
  }
  if (minutes === 1440) {
    return '24 hours';
  }
  if (minutes % 60 === 0) {
    return `${minutes / 60} h`;
  }
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** Formats a future epoch millisecond timestamp into a live relative countdown. */
export function formatCountdown(effectiveMs: number, nowMs = Date.now()): string {
  const totalSec = Math.max(0, Math.ceil((effectiveMs - nowMs) / 1000));
  if (totalSec < 60) {
    return `${totalSec}s`;
  }
  const totalMin = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (totalMin < 60) {
    return `${totalMin}m ${String(sec).padStart(2, '0')}s`;
  }
  const hours = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  return `${hours}h ${min}m`;
}

/** Converts minutes since midnight (`0..1440`) into `"HH:MM"`. */
export function minutesToHhMm(totalMinutes: number): string {
  const clamped = ((totalMinutes % 1440) + 1440) % 1440;
  const hh = Math.floor(clamped / 60);
  const mm = clamped % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

/** Parses `"HH:MM"` into minutes since midnight (`0..1439`). */
export function hhMmToMinutes(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) {
    return null;
  }
  const hh = Number(match[1]);
  const mm = Number(match[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return null;
  }
  return hh * 60 + mm;
}

/** Summarizes an optional allowed-hours window + daily quota + usage today. */
export function formatScheduleSummary(
  windowRule: WindowRule | undefined,
  quotaMinutes: number | undefined,
  usedSeconds = 0,
): string {
  const hoursLabel = windowRule
    ? `Allowed ${minutesToHhMm(windowRule.start_min)}–${minutesToHhMm(windowRule.end_min)}`
    : 'Anytime';
  if (quotaMinutes === undefined) {
    return windowRule ? hoursLabel : 'No time limit';
  }
  const remainingSec = Math.max(0, quotaMinutes * 60 - usedSeconds);
  let remainingLabel = '';
  if (remainingSec <= 0) {
    remainingLabel = '0 min left';
  } else if (remainingSec < 60) {
    remainingLabel = '<1 min left';
  } else {
    remainingLabel = `${Math.ceil(remainingSec / 60)} min left`;
  }
  return windowRule
    ? `${hoursLabel} · ${quotaMinutes}m/day (${remainingLabel})`
    : `${quotaMinutes} min/day (${remainingLabel})`;
}

/** Returns remaining quota seconds for a domain (checking direct + list quota). */
export function domainRemainingQuotaSeconds(
  domain: string,
  snap: Snapshot,
): {readonly limitMinutes: number; readonly remainingSeconds: number} | null {
  if (!domain) {
    return null;
  }
  const webKey = `web:${domain}`;
  const directQuota = snap.quotas[webKey];
  if (directQuota !== undefined) {
    const used = snap.usage_seconds[webKey] ?? 0;
    return {
      limitMinutes: directQuota,
      remainingSeconds: Math.max(0, directQuota * 60 - used),
    };
  }
  const listId = assignedListForFacet(webKey, snap);
  if (listId) {
    const listQuota = snap.quotas[`list:${listId}`];
    if (listQuota !== undefined) {
      const members = snap.list_members[listId] ?? [];
      let used = 0;
      for (const m of members) {
        used += snap.usage_seconds[m] ?? 0;
      }
      return {
        limitMinutes: listQuota,
        remainingSeconds: Math.max(0, listQuota * 60 - used),
      };
    }
  }
  return null;
}

/** Finds the list ID currently owning `facet` (`"default"` fallback). */
export function assignedListForFacet(facet: string, snap: Snapshot): string {
  for (const [listId, members] of Object.entries(snap.list_members)) {
    if (members.includes(facet)) {
      return listId;
    }
  }
  return 'default';
}

/** Returns the human display name of a RuleList (`"Default"` for built-in default). */
export function displayListName(list: {
  readonly is_default: boolean;
  readonly name: string;
}): string {
  if (list.is_default && list.name.toLowerCase() === 'my rules') {
    return 'Default';
  }
  return list.name;
}

/** Computes the exact wait time in minutes governing `facet` (`dorabora_core` parity). */
export function effectiveDelayForFacet(facet: string, snap: Snapshot): number {
  const listId = facet.startsWith('list:')
    ? facet.slice(5)
    : assignedListForFacet(facet, snap);
  const override = snap.list_delays[listId];
  return override !== undefined ? override : snap.delay_minutes;
}

/** Returns true when `facet` (`app:..`, `web:..`, `elem:..`, `import:..`) is locked. */
export function isFacetActive(facet: string, snap: Snapshot): boolean {
  if (facet.startsWith('app:')) {
    return snap.blocked_apps.includes(facet.slice(4));
  }
  if (facet.startsWith('web:')) {
    return snap.blocked_web.includes(facet.slice(4));
  }
  if (facet.startsWith('elem:')) {
    return snap.enabled_elements.includes(facet.slice(5));
  }
  if (facet.startsWith('import:')) {
    const id = facet.slice(7);
    return snap.rule_lists.some((l) => l.id === id && l.source_url !== null);
  }
  return false;
}

/** Human-readable label for a facet key (`app:..`, `web:..`, `elem:..`, `import:..`). */
export function formatFacetLabel(
  facet: string,
  snap: Snapshot,
  installedApps: readonly InstalledApp[],
): {
  readonly kind: 'App' | 'Website' | 'Filter' | 'Blocklist';
  readonly label: string;
} {
  if (facet.startsWith('import:')) {
    const importId = facet.slice(7);
    const found = snap.rule_lists.find((l) => l.id === importId);
    return {
      kind: 'Blocklist',
      label: found ? found.name : 'Imported blocklist',
    };
  }
  if (facet.startsWith('app:')) {
    const appId = facet.slice(4);
    const installed = installedApps.find((a) => a.app_id === appId);
    if (installed) {
      return {kind: 'App', label: installed.label};
    }
    const svc = snap.services.find(
      (s) => s.packages.includes(appId) || s.linux_apps.includes(appId),
    );
    return {kind: 'App', label: svc ? svc.label : appId};
  }
  if (facet.startsWith('web:')) {
    return {kind: 'Website', label: facet.slice(4)};
  }
  if (facet.startsWith('elem:')) {
    const raw = facet.slice(5);
    const [site, name] = raw.split('|');
    return {
      kind: 'Filter',
      label: name ? `${site} · Hide ${name}` : raw,
    };
  }
  return {kind: 'Website', label: facet};
}

const LINUX_SYSTEM_APP_IDS: ReadonlySet<string> = new Set([
  'nm-connection-editor',
  'gnome-control-center',
  'systemsettings',
  'systemsettings5',
  'systemsettings6',
  'gnome-disks',
  'gparted',
  'baobab',
  'gnome-system-monitor',
  'ksysguard',
  'plasma-systemmonitor',
  'gnome-terminal',
  'kgx',
  'konsole',
  'xfce4-terminal',
  'xterm',
  'uxterm',
  'nautilus',
  'dolphin',
  'thunar',
  'nemo',
  'pcmanfm',
  'ibus-setup',
  'im-config',
  'malcontent-control',
  'seahorse',
  'gnome-tweaks',
  'gnome-logs',
  'dconf-editor',
  'pavucontrol',
  'blueman-manager',
  'timeshift-gtk',
  'software-properties-gtk',
  'gnome-software',
  'discover',
  'synaptic',
  'yelp',
  'evince',
  'okular',
  'loupe',
  'eog',
  'file-roller',
  'ark',
  'simple-scan',
  'gnome-calculator',
  'kcalc',
  'gnome-calendar',
  'gnome-characters',
  'gnome-clocks',
  'gnome-connections',
  'gnome-contacts',
  'gnome-font-viewer',
  'gnome-maps',
  'gnome-tour',
  'gnome-weather',
  'snapshot',
  'cheese',
]);

const LINUX_SYSTEM_LABEL_PATTERNS: readonly RegExp[] = [
  /^advanced network configuration$/i,
  /^(gnome |kde )?system (settings|monitor)$/i,
  /^settings$/i,
  /^parental controls$/i,
  /^input method$/i,
  /^ibus preferences$/i,
  /^passwords and keys$/i,
  /^disks?$/i,
  /^disk usage analyzer$/i,
  /^terminal$/i,
  /^files$/i,
  /^help$/i,
  /^software$/i,
  /^tweaks$/i,
  /^logs$/i,
];

const ANDROID_SYSTEM_PACKAGES: ReadonlySet<string> = new Set([
  'com.android.settings',
  'com.android.dialer',
  'com.google.android.dialer',
  'com.android.contacts',
  'com.google.android.contacts',
  'com.android.documentsui',
  'com.google.android.documentsui',
  'com.google.android.apps.nbu.files',
  'com.android.packageinstaller',
  'com.google.android.packageinstaller',
  'com.google.android.permissioncontroller',
  'com.android.permissioncontroller',
  'com.google.android.apps.safetyhub',
  'com.google.android.gms',
  'com.android.vending',
  'com.google.android.deskclock',
  'com.google.android.calculator',
  'com.google.android.calendar',
  'com.google.android.googlecamera',
  'com.google.android.inputmethod.latin',
  'com.google.android.apps.restore',
  'com.google.android.apps.pixel.support',
  'com.google.android.apps.wallpaper',
  'com.google.android.apps.wellbeing',
  'com.android.stk',
]);

/**
 * Classifies OS configuration / administrative utilities so they stay hidden
 * by default behind "Show system tools", preventing dangerous accidental locks.
 */
export function isSystemUtilityApp(
  appId: string,
  label: string,
  platform: HostPlatform,
): boolean {
  const id = appId.trim().toLowerCase();
  const cleanLabel = label.trim();
  if (platform === 'android') {
    if (ANDROID_SYSTEM_PACKAGES.has(id)) {
      return true;
    }
    return (
      id.startsWith('com.android.') &&
      id !== 'com.android.chrome' &&
      !id.includes('browser')
    );
  }
  if (LINUX_SYSTEM_APP_IDS.has(id)) {
    return true;
  }
  return LINUX_SYSTEM_LABEL_PATTERNS.some((re) => re.test(cleanLabel));
}

/** Unified service row combining catalog services, OS apps, and custom domains. */
export interface UnifiedServiceItem {
  readonly id: string;
  readonly label: string;
  readonly domain: string | null;
  readonly appIds: readonly string[];
  readonly customPathRules: readonly string[];
  readonly isSystemTool: boolean;
}

/** Builds the sorted website/service catalog for the list rule picker. */
export function buildUnifiedServices(
  snap: Snapshot,
  installedApps: readonly InstalledApp[],
  platform: HostPlatform,
  searchQuery = '',
): UnifiedServiceItem[] {
  const coveredApps = new Set<string>();
  const coveredDomains = new Set<string>();
  const items: UnifiedServiceItem[] = [];

  const pathRulesFor = (domain: string): string[] =>
    snap.user_rules.filter((r) => hostOf(r) === domain && r.includes('/'));

  for (const svc of snap.services) {
    const baseApps =
      platform === 'android' ? [...svc.packages] : [...svc.linux_apps];
    const matchedInstalled = installedApps
      .filter(
        (a) =>
          baseApps.includes(a.app_id) ||
          a.label.toLowerCase() === svc.label.toLowerCase(),
      )
      .map((a) => a.app_id);
    const mergedApps = Array.from(new Set([...baseApps, ...matchedInstalled]));
    for (const a of svc.packages) coveredApps.add(a);
    for (const a of svc.linux_apps) coveredApps.add(a);
    for (const a of mergedApps) coveredApps.add(a);
    if (svc.domain) {
      coveredDomains.add(svc.domain);
    }
    items.push({
      id: svc.id,
      label: svc.label,
      domain: svc.domain,
      appIds: mergedApps,
      customPathRules: svc.domain ? pathRulesFor(svc.domain) : [],
      isSystemTool: false,
    });
  }

  for (const app of installedApps) {
    if (!coveredApps.has(app.app_id)) {
      coveredApps.add(app.app_id);
      items.push({
        id: `app:${app.app_id}`,
        label: app.label,
        domain: null,
        appIds: [app.app_id],
        customPathRules: [],
        isSystemTool: isSystemUtilityApp(app.app_id, app.label, platform),
      });
    }
  }

  for (const blockedId of snap.blocked_apps) {
    if (!coveredApps.has(blockedId)) {
      coveredApps.add(blockedId);
      items.push({
        id: `app:${blockedId}`,
        label: blockedId,
        domain: null,
        appIds: [blockedId],
        customPathRules: [],
        isSystemTool: isSystemUtilityApp(blockedId, blockedId, platform),
      });
    }
  }

  const orphanDomains = new Set<string>();
  for (const pattern of [...snap.blocked_web, ...snap.user_rules]) {
    const h = hostOf(pattern);
    if (h && !coveredDomains.has(h)) {
      orphanDomains.add(h);
    }
  }
  for (const domain of orphanDomains) {
    items.push({
      id: `web:${domain}`,
      label: domain,
      domain,
      appIds: [],
      customPathRules: pathRulesFor(domain),
      isSystemTool: false,
    });
  }

  items.sort((a, b) =>
    a.label.toLowerCase().localeCompare(b.label.toLowerCase()),
  );

  const q = searchQuery.trim().toLowerCase();
  if (!q) {
    return items;
  }

  const filtered = items.filter(
    (item) =>
      item.label.toLowerCase().includes(q) ||
      (item.domain !== null && item.domain.toLowerCase().includes(q)) ||
      item.appIds.some((a) => a.toLowerCase().includes(q)),
  );

  const candidateDomain = hostOf(q);
  if (
    candidateDomain &&
    candidateDomain.includes('.') &&
    !q.includes(' ') &&
    !filtered.some((i) => i.domain === candidateDomain)
  ) {
    filtered.unshift({
      id: `web:${candidateDomain}`,
      label: candidateDomain,
      domain: candidateDomain,
      appIds: [],
      customPathRules: pathRulesFor(candidateDomain),
      isSystemTool: false,
    });
  }
  return filtered;
}

/** Returns true when `snap` currently has any pending loosening countdown. */
export function hasAnyPendingAction(snap: Snapshot | null): boolean {
  if (!snap) {
    return false;
  }
  return (
    snap.pending_delay !== null ||
    Object.keys(snap.pending_unblocks).length > 0 ||
    Object.keys(snap.pending_web_removals).length > 0 ||
    Object.keys(snap.pending_elements).length > 0 ||
    Object.keys(snap.pending_list_removals).length > 0 ||
    Object.keys(snap.pending_list_delays).length > 0 ||
    Object.keys(snap.pending_schedules).length > 0
  );
}

/** Returns true only when at least one pending timer has reached `<= nowMs`. */
export function hasDuePendingAction(
  snap: Snapshot | null,
  nowMs = Date.now(),
): boolean {
  if (!snap) {
    return false;
  }
  if (snap.pending_delay !== null && snap.pending_delay[1] <= nowMs) {
    return true;
  }
  const maps = [
    snap.pending_unblocks,
    snap.pending_web_removals,
    snap.pending_elements,
    snap.pending_list_removals,
    snap.pending_list_delays,
    snap.pending_schedules,
  ];
  for (const record of maps) {
    for (const effectiveMs of Object.values(record)) {
      if (effectiveMs <= nowMs) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Returns true when `url` is subject to at least one active daily time quota
 * (direct `web:`, `elem:`, or owning `list:` quota). Avoids per-second `tick_usage`
 * RPC traffic during media playback on sites with no daily quota.
 */
export function hasApplicableWebQuota(
  url: string,
  snap: Snapshot | null,
): boolean {
  if (!snap) {
    return false;
  }
  const quotaKeys = Object.keys(snap.quotas);
  if (quotaKeys.length === 0) {
    return false;
  }
  const domain = hostOf(url);
  if (!domain) {
    return false;
  }
  for (const key of quotaKeys) {
    if (key.startsWith('web:') && matchesDomain(domain, key.slice(4))) {
      return true;
    }
    if (key.startsWith('elem:')) {
      const elemSite = key.slice(5).split('|')[0] ?? '';
      if (elemSite && matchesDomain(domain, elemSite)) {
        return true;
      }
    }
    if (key.startsWith('list:')) {
      const listId = key.slice(5);
      const members = snap.list_members[listId] ?? [];
      for (const member of members) {
        if (
          member.startsWith('web:') &&
          matchesDomain(domain, member.slice(4))
        ) {
          return true;
        }
        if (member.startsWith('elem:')) {
          const elemSite = member.slice(5).split('|')[0] ?? '';
          if (elemSite && matchesDomain(domain, elemSite)) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

/** Formats byte counts (`B`, `KB`, `MB`, `GB`) for live download progress rows. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** Formats a visit epoch timestamp into `"HH:MM"` (`""` when legacy `0`). */
export function formatVisitTime(visitedMs: number): string {
  if (!visitedMs || visitedMs <= 0) {
    return '';
  }
  const d = new Date(visitedMs);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** Groups timestamped browsing history entries by local calendar day. */
export function groupHistoryByDay(
  entries: readonly HistoryEntry[] | undefined,
  fallbackUrls: readonly string[],
  searchQuery = '',
  nowMs = Date.now(),
): ReadonlyArray<{
  readonly dayLabel: string;
  readonly items: readonly HistoryEntry[];
}> {
  const source: readonly HistoryEntry[] =
    entries && entries.length > 0
      ? entries
      : fallbackUrls.map((url) => ({url, title: '', visited_ms: 0}));

  const q = searchQuery.trim().toLowerCase();
  const filtered = q
    ? source.filter(
        (e) =>
          e.url.toLowerCase().includes(q) || e.title.toLowerCase().includes(q),
      )
    : source;

  if (filtered.length === 0) {
    return [];
  }

  const now = new Date(nowMs);
  const todayStart = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
  const yesterdayStart = todayStart - 86_400_000;
  const dateFmt = new Intl.DateTimeFormat(undefined, {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });

  const groups: Array<{dayLabel: string; items: HistoryEntry[]}> = [];
  for (const item of filtered) {
    let label = 'Earlier';
    if (item.visited_ms > 0) {
      if (item.visited_ms >= todayStart) {
        label = 'Today';
      } else if (item.visited_ms >= yesterdayStart) {
        label = 'Yesterday';
      } else {
        const d = new Date(item.visited_ms);
        label = dateFmt.format(d);
      }
    }
    const last = groups[groups.length - 1];
    if (last && last.dayLabel === label) {
      last.items.push(item);
    } else {
      groups.push({dayLabel: label, items: [item]});
    }
  }
  return groups;
}

/** Resolves a service definition helper for custom domain/app additions. */
export function makeCustomServiceDef(
  label: string,
  domain: string | null,
): ServiceDef {
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return {
    id: `custom-${slug || Date.now()}`,
    label: label.trim(),
    packages: [],
    linux_apps: [],
    domain: domain ? hostOf(domain) : null,
  };
}

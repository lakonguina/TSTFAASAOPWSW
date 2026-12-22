/**
 * @fileoverview Android-parity blocking views (`Lists`, `ListDetail`,
 * `General`) and frosted-glass modal sheets (`NewList` + blocklist import,
 * `RenameList`, `AddRule`, `SiteOptions`, `RuleSchedule`, `ListSchedule`,
 * `BrowserMenu`), strictly aligned to the phone app.
 */

import type {
  AppInfo,
  BackendMode,
  BlocklistPreset,
  ElementRule,
  InstalledApp,
  RuleList,
  ServiceDef,
  Snapshot,
  WindowRule,
} from './api';
import {ICONS} from './icons';
import {
  avatarHtml,
  escapeHtml,
  faviconUrl,
  formatCountdown,
  formatDelay,
  formatHhmm,
  hostOf,
} from './ui_helpers';

/** Modal sheet state shared with the root UI controller. */
export type SheetState =
  | {readonly kind: 'none'}
  | {
      readonly kind: 'new-list';
      readonly importMode: boolean;
      readonly name: string;
      readonly url: string;
      readonly busy: boolean;
      readonly error: string | null;
    }
  | {
      readonly kind: 'rename-list';
      readonly listId: string;
      readonly name: string;
    }
  | {readonly kind: 'add-rule'; readonly listId: string; readonly query: string}
  | {
      readonly kind: 'site-options';
      readonly listId: string;
      readonly service: ServiceDef;
    }
  | {
      readonly kind: 'rule-schedule';
      readonly key: string;
      readonly title: string;
      readonly hasHours: boolean;
      readonly startHour: number;
      readonly endHour: number;
      readonly quotaText: string;
    }
  | {
      readonly kind: 'list-schedule';
      readonly listId: string;
      readonly hasHours: boolean;
      readonly startHour: number;
      readonly endHour: number;
      readonly quotaText: string;
    }
  | {readonly kind: 'browser-menu'}
  | {readonly kind: 'dev-panel'};

export interface BlockingViewContext {
  readonly snap: Snapshot;
  readonly appInfo: AppInfo;
  readonly updateStatus: string;
  readonly backendMode: BackendMode;
  readonly elementCatalog: readonly ElementRule[];
  readonly delayChoices: readonly number[];
  readonly blocklistPresets: readonly BlocklistPreset[];
  readonly installedApps: readonly InstalledApp[];
  readonly expandedGroups: ReadonlyMap<string, boolean>;
}

/** Resolves a Linux app binary name to its human-readable `.desktop` label. */
export function resolveAppLabel(
    appId: string,
    snap: Snapshot,
    installedApps: readonly InstalledApp[],
): string {
  const installed = installedApps.find((a) => a.app_id === appId);
  if (installed) {
    return installed.label;
  }
  const catalog = snap.services.find(
      (s) => s.linux_apps.includes(appId) || s.packages.includes(appId),
  );
  return catalog ? catalog.label : appId;
}

/**
 * Builds the unified service/app list mirroring Android's `Services.loadServices`:
 * catalog services + installed launchable desktop apps + blocked apps + orphan web hosts,
 * sorted alphabetically by label.
 */
export function buildAllServices(
    snap: Snapshot,
    installedApps: readonly InstalledApp[],
    query = '',
): ServiceDef[] {
  const coveredApps = new Set<string>();
  const coveredDomains = new Set<string>();

  const fromDefs: ServiceDef[] = snap.services.map((svc) => {
    const matchedInstalled = installedApps
        .filter(
            (a) =>
              svc.linux_apps.includes(a.app_id) ||
              a.label.toLowerCase() === svc.label.toLowerCase(),
        )
        .map((a) => a.app_id);
    const mergedLinuxApps = Array.from(
        new Set([...svc.linux_apps, ...matchedInstalled]),
    );
    for (const app of mergedLinuxApps) {
      coveredApps.add(app);
    }
    for (const pkg of svc.packages) {
      coveredApps.add(pkg);
    }
    if (svc.domain) {
      coveredDomains.add(svc.domain);
    }
    return {
      ...svc,
      linux_apps: mergedLinuxApps,
    };
  });

  const fromApps: ServiceDef[] = [];
  for (const app of installedApps) {
    if (coveredApps.has(app.app_id)) {
      continue;
    }
    coveredApps.add(app.app_id);
    fromApps.push({
      id: `app:${app.app_id}`,
      label: app.label,
      packages: [],
      linux_apps: [app.app_id],
      domain: null,
    });
  }
  for (const blockedApp of snap.blocked_apps) {
    if (coveredApps.has(blockedApp)) {
      continue;
    }
    coveredApps.add(blockedApp);
    fromApps.push({
      id: `app:${blockedApp}`,
      label: blockedApp,
      packages: [],
      linux_apps: [blockedApp],
      domain: null,
    });
  }

  const orphanHosts = new Set<string>();
  for (const pattern of [...snap.blocked_web, ...snap.user_rules]) {
    const h = hostOf(pattern);
    if (h && !coveredDomains.has(h)) {
      orphanHosts.add(h);
    }
  }
  const fromWeb: ServiceDef[] = Array.from(orphanHosts).map((host) => ({
    id: host,
    label: host,
    packages: [],
    linux_apps: [],
    domain: host,
  }));

  const combined = [...fromDefs, ...fromApps, ...fromWeb].sort((a, b) =>
    a.label.toLowerCase().localeCompare(b.label.toLowerCase()),
  );

  const qHost = hostOf(query);
  if (
    qHost &&
    qHost.includes('.') &&
    !query.trim().includes(' ') &&
    !combined.some((s) => s.domain === qHost)
  ) {
    combined.unshift({
      id: qHost,
      label: qHost,
      packages: [],
      linux_apps: [],
      domain: qHost,
    });
  }

  return combined;
}

function summarizeSchedule(
    windowRule: WindowRule | undefined,
    quotaMin: number | undefined,
    usedSec: number,
): string {
  const hours = windowRule
    ? `${formatHhmm(windowRule.start_min)}–${formatHhmm(windowRule.end_min)}`
    : 'Always';
  if (quotaMin === undefined) {
    return `${hours} · no daily limit`;
  }
  const remSec = Math.max(0, quotaMin * 60 - usedSec);
  let left = '';
  if (remSec <= 0) {
    left = ' · used up';
  } else if (remSec < 60) {
    left = ' · <1 min left';
  } else {
    left = ` · ${Math.ceil(remSec / 60)} min left`;
  }
  return `${hours} · ${quotaMin} min/day${left}`;
}

function isFacetActive(facet: string, snap: Snapshot): boolean {
  if (facet.startsWith('app:')) {
    return snap.blocked_apps.includes(facet.slice(4));
  }
  if (facet.startsWith('web:')) {
    return snap.blocked_web.includes(facet.slice(4));
  }
  if (facet.startsWith('elem:')) {
    return snap.enabled_elements.includes(facet.slice(5));
  }
  return false;
}

/** Matches Android `ListsScreen.ListHomeRow`: count chip + daily quota chip only. */
function renderListHomeRow(list: RuleList, snap: Snapshot): string {
  const isImported = list.source_url !== null;
  const count = isImported
    ? (snap.list_import_counts[list.id] ?? 0)
    : (snap.list_members[list.id]?.length ?? 0);
  const quota = snap.quotas[`list:${list.id}`];
  const countLabel = isImported
    ? `${count} domains`
    : `${count} ${count === 1 ? 'rule' : 'rules'}`;

  return `
    <button type="button" class="cell clickable"
            data-open-list="${escapeHtml(list.id)}">
      ${avatarHtml(list.name)}
      <div class="cell-body">
        <div class="cell-title">${escapeHtml(list.name)}</div>
        <div class="chip-row">
          <span class="chip-pill">${countLabel}</span>
          ${quota ? `<span class="chip-pill warn">${quota} min/day</span>` : ''}
        </div>
      </div>
      <span class="chevron">${ICONS.chevronRight}</span>
    </button>
  `;
}

/** Renders the Lists overview screen (exact Android `ListsScreen`). */
export function renderListsScreen(ctx: BlockingViewContext): string {
  const {snap} = ctx;
  const userLists = snap.rule_lists.filter((l) => l.source_url === null);
  const importedLists = snap.rule_lists.filter((l) => l.source_url !== null);

  const userRows = userLists
      .map(
          (l, idx) =>
            (idx > 0 ? '<div class="cell-divider"></div>' : '') +
            renderListHomeRow(l, snap),
      )
      .join('');

  const importedBlock = importedLists.length
    ? `<div class="section-header">Imported blocklists</div>
       <div class="group-card">
         ${
        importedLists
            .map(
                (l, idx) =>
                  (idx > 0 ? '<div class="cell-divider"></div>' : '') +
                  renderListHomeRow(l, snap),
            )
            .join('')
    }
       </div>`
    : '';

  return `
    <div class="ambient-backdrop">
      <div class="glass-scene">
        <div class="scene-column">
          <div class="large-title-row">
            <h1 class="large-title">Lists</h1>
            <button type="button" class="tonal-circle-btn"
                    id="new-list-btn" title="New list">
              ${ICONS.plus}
            </button>
          </div>
          <div class="group-card">${userRows}</div>
          ${importedBlock}
        </div>
      </div>
    </div>
  `;
}

function renderMemberRow(
    facet: string,
    snap: Snapshot,
    installedApps: readonly InstalledApp[],
): string {
  let title = facet;
  let checked = false;
  let pendingAt: number | undefined;
  let pendingVerb = 'Unblock';

  if (facet.startsWith('app:')) {
    const pkg = facet.slice(4);
    title = resolveAppLabel(pkg, snap, installedApps);
    pendingAt = snap.pending_unblocks[pkg];
    checked = snap.blocked_apps.includes(pkg) && pendingAt === undefined;
  } else if (facet.startsWith('web:')) {
    const pattern = facet.slice(4);
    title = pattern;
    pendingAt = snap.pending_web_removals[pattern];
    checked = snap.blocked_web.includes(pattern) && pendingAt === undefined;
  } else if (facet.startsWith('elem:')) {
    const id = facet.slice(5);
    title = id.includes('|') ? id.split('|')[1] : id;
    pendingAt = snap.pending_elements[id];
    pendingVerb = 'Show again';
    checked = snap.enabled_elements.includes(id) && pendingAt === undefined;
  } else {
    return '';
  }

  const win = snap.windows[facet];
  const quota = snap.quotas[facet];
  const used = snap.usage_seconds[facet] ?? 0;
  const schedPending = snap.pending_schedules[facet];

  let subtitle = summarizeSchedule(win, quota, used);
  let highlight = false;
  if (pendingAt !== undefined) {
    subtitle = `${pendingVerb} ${formatCountdown(pendingAt)}`;
    highlight = true;
  } else if (schedPending !== undefined) {
    subtitle = `${subtitle} · new hours ${formatCountdown(schedPending)}`;
    highlight = true;
  }

  return `
    <div class="cell indented">
      <div class="cell-body">
        <div class="cell-title">${escapeHtml(title)}</div>
        <div class="cell-subtitle"
             style="${highlight ? 'color:var(--primary);font-weight:600' : ''}">
          ${escapeHtml(subtitle)}
        </div>
      </div>
      <button type="button" class="icon-btn" title="Delete rule"
              data-delete-facet="${escapeHtml(facet)}">
        ${ICONS.trash}
      </button>
      <button type="button" class="icon-btn" title="Limit access"
              data-schedule-facet="${escapeHtml(facet)}"
              data-schedule-title="${escapeHtml(title)}">
        ${ICONS.clock}
      </button>
      <button type="button" class="app-switch ${checked ? 'on' : ''}"
              data-toggle-facet="${escapeHtml(facet)}"
              data-checked="${checked}"
              aria-label="Toggle ${escapeHtml(title)}"></button>
    </div>
  `;
}

/** Renders a list's detail screen (exact Android `ListDetailScreen`). */
export function renderListDetailScreen(
    list: RuleList,
    ctx: BlockingViewContext,
): string {
  const {snap, installedApps, expandedGroups} = ctx;

  if (list.source_url !== null) {
    const count = snap.list_import_counts[list.id] ?? 0;
    const pendingAt = snap.pending_list_removals[list.id];
    const actionHtml = pendingAt !== undefined
      ? `<p class="section-caption" style="color:var(--primary)">
           Removal pending — unlocks ${formatCountdown(pendingAt)}.
           The list stays active until then.
         </p>`
      : `<button type="button" class="pill-btn primary full"
                 data-remove-imported="${escapeHtml(list.id)}">
           Remove this blocklist
         </button>`;

    return `
      <div class="ambient-backdrop">
        <div class="glass-scene">
          <div class="scene-column">
            <div class="large-title-row">
              <button type="button" class="icon-btn" id="detail-back-btn">
                ${ICONS.back}
              </button>
              <h1 class="large-title">${escapeHtml(list.name)}</h1>
            </div>
            <div class="group-card" style="padding:20px">
              <div class="cell-title">Imported blocklist</div>
              <div class="cell-subtitle" style="margin-top:4px">
                ${count} domain(s) blocked everywhere
              </div>
              <div class="cell-subtitle" style="margin:6px 0 18px">
                ${escapeHtml(list.source_url)}
              </div>
              ${actionHtml}
            </div>
          </div>
        </div>
      </div>
    `;
  }

  const allServices = buildAllServices(snap, installedApps);
  const members = snap.list_members[list.id] ?? [];
  const listKey = `list:${list.id}`;
  const listWindow = snap.windows[listKey];
  const listQuota = snap.quotas[listKey];
  const listUsedSec = members.reduce(
      (sum, f) => sum + (snap.usage_seconds[f] ?? 0),
      0,
  );

  const groups = new Map<
      string,
      {service: ServiceDef | null; label: string; facets: string[]}
  >();
  for (const facet of members) {
    let svc: ServiceDef | null = null;
    let key = facet;
    let label = facet;
    if (facet.startsWith('app:')) {
      const appName = facet.slice(4);
      svc =
          allServices.find(
              (s) =>
                s.packages.includes(appName) || s.linux_apps.includes(appName),
          ) ?? null;
      key = svc ? svc.id : facet;
      label = svc ? svc.label : resolveAppLabel(appName, snap, installedApps);
    } else {
      const raw = facet.slice(facet.indexOf(':') + 1).split('|')[0];
      const host = hostOf(raw);
      svc = allServices.find((s) => s.domain === host) ?? null;
      key = svc ? svc.id : `host:${host}`;
      label = svc ? svc.label : host || raw;
    }
    const existing = groups.get(key);
    if (existing) {
      existing.facets.push(facet);
    } else {
      groups.set(key, {service: svc, label, facets: [facet]});
    }
  }

  const groupList = Array.from(groups.entries());
  const scheduleChips: string[] = [];
  if (!listWindow && listQuota === undefined) {
    scheduleChips.push('<span class="chip-pill">No limits yet</span>');
  } else {
    if (listWindow) {
      scheduleChips.push(
          `<span class="chip-pill primary">` +
              `${formatHhmm(listWindow.start_min)}–` +
              `${formatHhmm(listWindow.end_min)}</span>`,
      );
    }
    if (listQuota !== undefined) {
      const remMin = Math.ceil(Math.max(0, listQuota * 60 - listUsedSec) / 60);
      scheduleChips.push(
          `<span class="chip-pill warn">` +
              `${listQuota} min/day · ${remMin}m left</span>`,
      );
    }
  }

  let bodyHtml = '';
  if (groupList.length === 0) {
    bodyHtml = `
      <div class="group-card" style="padding:28px;text-align:center">
        <div class="cell-subtitle">
          No rules yet. Tap + to add an app or a site.
        </div>
      </div>
    `;
  } else {
    const cards = groupList
        .map(([gKey, group], gi) => {
          const isOpen =
              expandedGroups.get(gKey) ?? groupList.length === 1;
          const activeCount =
              group.facets.filter((f) => isFacetActive(f, snap)).length;
          const leading = group.service?.domain
            ? `<img class="service-favicon" ` +
                `src="${faviconUrl(group.service.domain)}" alt="" />`
            : avatarHtml(group.label);
          const rowsHtml = isOpen
            ? group.facets
                  .map(
                      (f) =>
                        '<div class="cell-divider"></div>' +
                        renderMemberRow(f, snap, installedApps),
                  )
                  .join('')
            : '';

          return `
            ${gi > 0 ? '<div class="cell-divider full"></div>' : ''}
            <button type="button" class="cell clickable"
                    data-toggle-group="${escapeHtml(gKey)}">
              ${leading}
              <div class="cell-body">
                <div class="cell-title">${escapeHtml(group.label)}</div>
                <div class="cell-subtitle">
                  ${group.facets.length}
                  rule${group.facets.length > 1 ? 's' : ''} · ${activeCount} on
                </div>
              </div>
              <span class="chevron">
                ${isOpen ? ICONS.chevronDown : ICONS.chevronRight}
              </span>
            </button>
            ${rowsHtml}
          `;
        })
        .join('');
    bodyHtml = `<div class="group-card">${cards}</div>`;
  }

  const renameBtn = !list.is_default
    ? `<button type="button" class="icon-btn" id="rename-list-btn"
               title="Rename">${ICONS.edit}</button>`
    : '';
  const deleteBtn = !list.is_default
    ? `<button type="button" class="icon-btn" style="color:var(--danger)"
               data-delete-list="${escapeHtml(list.id)}" title="Delete list">
         ${ICONS.trash}
       </button>`
    : '';

  return `
    <div class="ambient-backdrop">
      <div class="glass-scene">
        <div class="scene-column">
          <div class="large-title-row">
            <button type="button" class="icon-btn" id="detail-back-btn">
              ${ICONS.back}
            </button>
            <h1 class="large-title">${escapeHtml(list.name)}</h1>
            <button type="button" class="icon-btn" id="list-schedule-btn"
                    title="List schedule">${ICONS.clock}</button>
            ${renameBtn}
            ${deleteBtn}
            <button type="button" class="tonal-circle-btn"
                    id="add-rule-btn" title="Add rule">${ICONS.plus}</button>
          </div>
          <div class="chip-row" style="padding:0 12px 14px">
            ${scheduleChips.join('')}
          </div>
          ${bodyHtml}
        </div>
      </div>
    </div>
  `;
}

/** Shared delay picker matching Android `DelayPicker.kt` (preset pills + Custom input). */
function renderDelayPicker(
    currentValue: number,
    delayChoices: readonly number[],
    pillAttr: string,
    customFormId: string,
    customInputId: string,
    inDevSeconds: boolean,
    devSystemDaemon: boolean,
): string {
  const pills = delayChoices
      .map((val) => {
        const selected = currentValue === val ? 'selected' : '';
        return `<button type="button" class="delay-chip ${selected}" ` +
            `${pillAttr}="${val}">${formatDelay(val, inDevSeconds)}</button>`;
      })
      .join('');

  if (devSystemDaemon) {
    return `
      <div class="delay-grid">${pills}</div>
      <div class="cell-subtitle" style="padding:0 16px 14px;color:var(--warn)">
        DEV relié au bloqueur PC : délai verrouillé à 0 s pour éviter tout blocage accidentel.
      </div>
    `;
  }

  const placeholder = inDevSeconds ? 'Custom (sec, max 30)' : 'Custom (min)';
  const maxAttr = inDevSeconds ? 'max="30"' : '';

  return `
    <div class="delay-grid">${pills}</div>
    <form id="${customFormId}"
          style="display:flex;gap:8px;padding:0 16px 14px;align-items:center">
      <input id="${customInputId}" class="glass-field" type="number" min="0" ${maxAttr}
             placeholder="${placeholder}" autocomplete="off" style="flex:1" />
      <button type="submit" class="pill-btn primary">Apply</button>
    </form>
  `;
}

/** Renders the General settings screen (exact Android `SettingsScreen`). */
export function renderGeneralScreen(ctx: BlockingViewContext): string {
  const {snap, appInfo, updateStatus, backendMode, delayChoices} = ctx;
  const inDevSeconds = appInfo.is_dev && !appInfo.dev_system_daemon;
  const isDaemon = backendMode === 'daemon';
  const heroTitle = appInfo.is_dev
    ? appInfo.dev_system_daemon
      ? 'DEV · Relié au bloqueur PC système'
      : 'DEV · Bac à sable local (délai max 30 s)'
    : isDaemon
      ? 'Daemon systemd active'
      : 'Standalone mode (dev / AppImage)';
  const heroSub =
      `${snap.blocked_apps.length} apps · ${snap.blocked_web.length} sites · ` +
      `${snap.enabled_elements.length} feeds blocked`;

  const pendingDelayRow = snap.pending_delay
    ? `<div style="padding:0 16px 10px">
         <span class="chip-pill primary">
           Changes to ${formatDelay(snap.pending_delay[0], inDevSeconds)}
           ${formatCountdown(snap.pending_delay[1])}
         </span>
       </div>`
    : '';

  return `
    <div class="ambient-backdrop">
      <div class="glass-scene">
        <div class="scene-column">
          <div class="large-title-row">
            <h1 class="large-title">General</h1>
          </div>

          <div class="status-hero ${isDaemon ? '' : 'local'}">
            <div class="status-circle">${ICONS.check}</div>
            <div class="cell-body">
              <div class="cell-title">${heroTitle}</div>
              <div class="cell-subtitle">${heroSub}</div>
            </div>
          </div>

          <div class="section-header">Reflection delay</div>
          <div class="group-card">
            <div class="cell">
              <div class="cell-body">
                <div class="cell-title">Current delay</div>
              </div>
              <span style="color:var(--primary);font-weight:600;font-size:15px">
                ${formatDelay(snap.delay_minutes, inDevSeconds)}
              </span>
            </div>
            ${pendingDelayRow}
            <div class="cell-divider full"></div>
            ${renderDelayPicker(
                snap.delay_minutes,
                delayChoices,
                'data-set-delay',
                'general-custom-delay-form',
                'general-custom-delay-input',
                inDevSeconds,
                appInfo.is_dev && appInfo.dev_system_daemon,
            )}
          </div>
          <p class="section-caption">
            ${
      appInfo.is_dev
        ? 'Mode DEV : le délai de réflexion est plafonné à 30 secondes maximum pour tester sans risque.'
        : 'Raising the delay (or blocking an app) takes effect immediately. Lowering it — or unblocking — only takes effect after the current delay: until then, it stays locked.'
  }
          </p>

          <div class="section-header">Cosmetic rules</div>
          <div class="group-card">
            <div class="cell">
              <div class="cell-body">
                <div class="cell-title">Community rules</div>
              </div>
              <button type="button"
                      class="app-switch ${
                  snap.remote_cosmetics_enabled ? 'on' : ''
              }"
                      id="toggle-remote-btn"
                      aria-label="Toggle community cosmetic rules"></button>
            </div>
          </div>
          <p class="section-caption">
            Hide feeds and clutter using a curated rule list fetched from the
            project, so new site rules arrive without an app update. Takes
            effect on the next page load.
          </p>

          <div class="section-header">Firewall</div>
          <div class="group-card">
            <div class="cell">
              <div class="cell-body">
                <div class="cell-title">Lockdown mode</div>
              </div>
              <button type="button"
                      class="app-switch ${snap.firewall_lockdown ? 'on' : ''}"
                      id="toggle-lockdown-btn"
                      aria-label="Toggle firewall lockdown mode"></button>
            </div>
          </div>
          <p class="section-caption">
            The domain filter intercepts system DNS through nftables. Lockdown
            also blocks encrypted DNS-over-TLS (port 853) so other browsers
            cannot bypass the filter.
          </p>

          <div class="section-header">About</div>
          <div class="group-card">
            <div class="cell">
              <div class="cell-body">
                <div class="cell-title">Version</div>
              </div>
              <span style="color:var(--on-surface-variant);font-size:15px">
                v${escapeHtml(appInfo.app_version)}
              </span>
            </div>
            <div class="cell-divider full"></div>
            <div class="cell">
              <div class="cell-body">
                <div class="cell-title">Core engine</div>
              </div>
              <span style="color:var(--primary);font-weight:600;font-size:15px">
                Rust ${escapeHtml(appInfo.core_version)}
              </span>
            </div>
            <div class="cell-divider full"></div>
            <button type="button" class="cell clickable" id="check-updates-btn">
              <div class="cell-body">
                <div class="cell-title">Automatic updates</div>
                <div class="cell-subtitle">${escapeHtml(updateStatus)}</div>
              </div>
              <span style="color:var(--primary);font-weight:600;font-size:14px">
                Check now
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderScheduleControls(
    hasHours: boolean,
    hasSavedWindow: boolean,
    startHour: number,
    endHour: number,
    quotaText: string,
): string {
  const steppersHtml = hasHours
    ? `
      <div class="group-card" style="padding:8px 14px;margin:0">
        <div class="stepper-row">
          <span>From</span>
          <div class="stepper-controls">
            <button type="button" class="icon-btn" data-step-hour="start:-1">
              ${ICONS.chevronDown}
            </button>
            <span class="stepper-val">${formatHhmm(startHour * 60)}</span>
            <button type="button" class="icon-btn" data-step-hour="start:1">
              ${ICONS.chevronUp}
            </button>
          </div>
        </div>
        <div class="cell-divider full"></div>
        <div class="stepper-row">
          <span>To</span>
          <div class="stepper-controls">
            <button type="button" class="icon-btn" data-step-hour="end:-1">
              ${ICONS.chevronDown}
            </button>
            <span class="stepper-val">${formatHhmm(endHour * 60)}</span>
            <button type="button" class="icon-btn" data-step-hour="end:1">
              ${ICONS.chevronUp}
            </button>
          </div>
        </div>
      </div>
      ${
        hasSavedWindow
          ? `<button type="button" class="text-btn" id="sheet-remove-hours-btn"
                     style="align-self:flex-start">
               Remove allowed hours
             </button>`
          : ''
      }
    `
    : '';

  return `
    <div style="display:flex;align-items:center;justify-content:space-between;padding:0 4px">
      <div class="cell-body">
        <div class="cell-title">Allowed hours</div>
        ${
      !hasHours
        ? '<div class="cell-subtitle">Always allowed</div>'
        : ''
  }
      </div>
      <button type="button" class="app-switch ${hasHours ? 'on' : ''}"
              id="sheet-toggle-hours-btn"
              aria-label="Toggle allowed hours"></button>
    </div>
    ${steppersHtml}
    <div class="section-header" style="margin:4px 4px 0">
      Daily limit (minutes, blank = none)
    </div>
    <input id="sheet-quota-input" class="glass-field" type="number" min="0"
           value="${escapeHtml(quotaText)}" placeholder="No daily limit" />
    <div style="display:flex;gap:8px;margin-top:4px">
      <button type="button" class="pill-btn" id="sheet-clear-schedule-btn"
              style="flex:1">No limit</button>
      <button type="button" class="pill-btn primary" id="sheet-save-schedule-btn"
              style="flex:1">Save</button>
    </div>
  `;
}

/** Renders the active frosted-glass modal sheet or browser menu. */
export function renderSheet(
    sheet: SheetState,
    ctx: BlockingViewContext,
    browserMenuInfo: {
      readonly isBookmarked: boolean;
      readonly mobileMode: boolean;
      readonly zoomPercent: number;
      readonly activeUrl: string;
    },
): string {
  if (sheet.kind === 'none') {
    return '';
  }

  const {snap, elementCatalog, delayChoices, blocklistPresets, installedApps} =
      ctx;
  let title = '';
  let content = '';

  if (sheet.kind === 'new-list') {
    title = sheet.importMode ? 'Import a blocklist' : 'New list';
    if (!sheet.importMode) {
      content = `
        <form id="sheet-create-list-form"
              style="display:flex;flex-direction:column;gap:12px">
          <input id="sheet-list-name" class="glass-field" type="text"
                 value="${escapeHtml(sheet.name)}"
                 placeholder="List name (e.g. Social, Deep Work)"
                 autocomplete="off" />
          <button type="submit" class="pill-btn primary full">Create</button>
          <button type="button" class="text-btn" id="sheet-switch-import-btn">
            Import a blocklist instead
          </button>
        </form>
      `;
    } else {
      const presetBtns = blocklistPresets
          .map(
              (p) => `
                <button type="button" class="text-btn"
                        style="text-align:left;width:100%"
                        data-pick-preset-label="${escapeHtml(p.label)}"
                        data-pick-preset-url="${escapeHtml(p.url)}">
                  Use preset: ${escapeHtml(p.label)}
                </button>
              `,
          )
          .join('');
      const errHtml = sheet.error
        ? `<div style="color:var(--danger);font-size:12.5px">` +
            `${escapeHtml(sheet.error)}</div>`
        : '';
      content = `
        <form id="sheet-import-list-form"
              style="display:flex;flex-direction:column;gap:10px">
          <input id="sheet-list-name" class="glass-field" type="text"
                 value="${escapeHtml(sheet.name)}"
                 placeholder="List name" autocomplete="off"
                 ${sheet.busy ? 'disabled' : ''} />
          <input id="sheet-import-url" class="glass-field" type="text"
                 value="${escapeHtml(sheet.url)}"
                 placeholder="Blocklist URL (hosts file)" autocomplete="off"
                 ${sheet.busy ? 'disabled' : ''} />
          <div>${presetBtns}</div>
          ${errHtml}
          <button type="submit" class="pill-btn primary full"
                  ${sheet.busy ? 'disabled' : ''}>
            ${sheet.busy ? 'Importing…' : 'Import'}
          </button>
        </form>
      `;
    }
  } else if (sheet.kind === 'rename-list') {
    title = 'Rename list';
    content = `
      <form id="sheet-rename-list-form"
            style="display:flex;flex-direction:column;gap:12px">
        <input id="sheet-rename-input" class="glass-field" type="text"
               value="${escapeHtml(sheet.name)}" autocomplete="off" />
        <button type="submit" class="pill-btn primary full">Save</button>
      </form>
    `;
  } else if (sheet.kind === 'add-rule') {
    title = 'Add an app or site';
    const q = sheet.query.trim().toLowerCase();
    const allServices = buildAllServices(snap, installedApps, sheet.query);
    const filtered = allServices
        .filter(
            (s) =>
              !q ||
              s.label.toLowerCase().includes(q) ||
              (s.domain?.toLowerCase().includes(q) ?? false) ||
              s.linux_apps.some((a) => a.toLowerCase().includes(q)),
        )
        .slice(0, 60);

    const serviceRows = filtered
        .map((svc, idx) => {
          const leading = svc.domain
            ? `<img class="service-favicon" ` +
                `src="${faviconUrl(svc.domain)}" alt="" />`
            : avatarHtml(svc.label);
          const sub = svc.domain
            ? `<div class="cell-subtitle">${escapeHtml(svc.domain)}</div>`
            : '';
          return `
            ${idx > 0 ? '<div class="cell-divider"></div>' : ''}
            <button type="button" class="cell clickable"
                    data-pick-service="${escapeHtml(svc.id)}">
              ${leading}
              <div class="cell-body">
                <div class="cell-title">${escapeHtml(svc.label)}</div>
                ${sub}
              </div>
              <span class="chevron">${ICONS.chevronRight}</span>
            </button>
          `;
        })
        .join('');

    const emptyRow =
        '<div class="cell"><span class="cell-subtitle">No match</span></div>';
    content = `
      <input id="sheet-service-search" class="glass-field" type="text"
             value="${escapeHtml(sheet.query)}"
             placeholder="Search" autocomplete="off" />
      <div class="group-card" style="margin:0;max-height:360px;overflow-y:auto">
        ${serviceRows || emptyRow}
      </div>
    `;
  } else if (sheet.kind === 'site-options') {
    const svc = sheet.service;
    title = svc.label;
    const domain = svc.domain;
    const elems = domain
      ? elementCatalog.filter((e) => e.site === domain)
      : [];

    const actionRows: string[] = [];
    if (svc.linux_apps.length > 0) {
      actionRows.push(`
        <button type="button" class="cell clickable"
                data-add-apps="${escapeHtml(svc.linux_apps.join(','))}">
          <span class="omnibox-icon">${ICONS.lock}</span>
          <div class="cell-body">
            <div class="cell-title">Block the app</div>
          </div>
        </button>
      `);
    }
    if (domain) {
      actionRows.push(`
        <button type="button" class="cell clickable"
                data-add-site="${escapeHtml(domain)}">
          <span class="omnibox-icon">${ICONS.globe}</span>
          <div class="cell-body">
            <div class="cell-title">Block the whole site</div>
          </div>
        </button>
      `);
      for (const el of elems) {
        actionRows.push(`
          <button type="button" class="cell clickable"
                  data-add-elem="${escapeHtml(`${el.site}|${el.name}`)}">
            <span class="omnibox-icon">${ICONS.eyeOff}</span>
            <div class="cell-body">
              <div class="cell-title">Hide ${escapeHtml(el.name)}</div>
            </div>
          </button>
        `);
      }
    }

    content = `
      ${
        actionRows.length > 0
          ? `<div class="group-card" style="margin:0">${actionRows.join(
              '<div class="cell-divider full"></div>',
            )}</div>`
          : ''
    }
      ${
        domain
          ? `<form id="sheet-site-url-form"
                   style="display:flex;flex-direction:column;gap:8px;` +
              `margin-top:4px">
               <div class="section-header" style="margin:2px 4px 0">
                 Block a URL (e.g. ${escapeHtml(domain)}/settings)
               </div>
               <input id="sheet-site-url" class="glass-field" type="text"
                      value="https://${escapeHtml(domain)}/" />
               <button type="submit" class="pill-btn primary full">
                 Block this URL
               </button>
             </form>`
          : ''
    }
    `;
  } else if (sheet.kind === 'rule-schedule') {
    title = `Limit access — ${sheet.title}`;
    const hasSavedWindow = snap.windows[sheet.key] !== undefined;
    content = renderScheduleControls(
        sheet.hasHours,
        hasSavedWindow,
        sheet.startHour,
        sheet.endHour,
        sheet.quotaText,
    );
  } else if (sheet.kind === 'list-schedule') {
    const lid = sheet.listId;
    const list = snap.rule_lists.find((l) => l.id === lid);
    title = `List schedule — ${list?.name ?? ''}`;
    const inDevSeconds = ctx.appInfo.is_dev && !ctx.appInfo.dev_system_daemon;
    const ownDelay = snap.list_delays[lid];
    const currentDelay = ownDelay ?? snap.delay_minutes;
    const pendingDelayAt = snap.pending_list_delays[lid];
    const hasSavedWindow = snap.windows[`list:${lid}`] !== undefined;
    const delayExplain = ownDelay !== undefined
      ? `This list's rules wait ${formatDelay(ownDelay, inDevSeconds)} instead of the general delay.`
      : `Using the general delay (${formatDelay(snap.delay_minutes, inDevSeconds)}). Set a delay just for this list.`;

    content = `
      ${renderScheduleControls(
          sheet.hasHours,
          hasSavedWindow,
          sheet.startHour,
          sheet.endHour,
          sheet.quotaText,
      )}
      <div class="cell-title" style="margin:10px 4px 0">List delay</div>
      <div class="cell-subtitle" style="margin:0 4px">${escapeHtml(delayExplain)}</div>
      ${
        pendingDelayAt !== undefined
          ? `<span class="chip-pill primary">Lower delay takes effect ` +
              `${formatCountdown(pendingDelayAt)} — current delay holds until then</span>`
          : ''
    }
      <div class="group-card" style="margin:0">
        ${renderDelayPicker(
            currentDelay,
            delayChoices,
            'data-set-list-delay',
            'list-custom-delay-form',
            'list-custom-delay-input',
            inDevSeconds,
            ctx.appInfo.is_dev && ctx.appInfo.dev_system_daemon,
        )}
      </div>
      ${
        ownDelay !== undefined
          ? '<button type="button" class="text-btn" ' +
              'id="clear-list-delay-btn">Use the general delay</button>'
          : ''
    }
    `;
  } else if (sheet.kind === 'browser-menu') {
    title = 'More';
    const hasUrl = Boolean(browserMenuInfo.activeUrl);
    const bmLabel = browserMenuInfo.isBookmarked
      ? 'Remove bookmark'
      : 'Add bookmark';
    const bmIcon = browserMenuInfo.isBookmarked
      ? ICONS.starFilled
      : ICONS.star;
    const uaLabel = browserMenuInfo.mobileMode ? 'Desktop site' : 'Mobile site';
    const uaIcon = browserMenuInfo.mobileMode
      ? ICONS.desktop
      : ICONS.smartphone;

    content = `
      <div class="group-card" style="margin:0">
        <button type="button" class="cell clickable" data-menu-action="forward">
          <span class="omnibox-icon">${ICONS.forward}</span>
          <span class="cell-body"><span class="cell-title">Forward</span></span>
        </button>
        <div class="cell-divider full"></div>
        <button type="button" class="cell clickable" data-menu-action="reload">
          <span class="omnibox-icon">${ICONS.reload}</span>
          <span class="cell-body"><span class="cell-title">Reload</span></span>
        </button>
        <div class="cell-divider full"></div>
        <button type="button" class="cell clickable"
                data-menu-action="toggle-bookmark"
                ${hasUrl ? '' : 'disabled style="opacity:0.45"'}>
          <span class="omnibox-icon">${bmIcon}</span>
          <span class="cell-body">
            <span class="cell-title">${bmLabel}</span>
          </span>
        </button>
        <div class="cell-divider full"></div>
        <button type="button" class="cell clickable"
                data-menu-action="bookmarks">
          <span class="omnibox-icon">${ICONS.bookmarks}</span>
          <span class="cell-body">
            <span class="cell-title">Bookmarks</span>
          </span>
        </button>
        <div class="cell-divider full"></div>
        <button type="button" class="cell clickable" data-menu-action="history">
          <span class="omnibox-icon">${ICONS.history}</span>
          <span class="cell-body"><span class="cell-title">History</span></span>
        </button>
        <div class="cell-divider full"></div>
        <button type="button" class="cell clickable"
                data-menu-action="downloads">
          <span class="omnibox-icon">${ICONS.download}</span>
          <span class="cell-body">
            <span class="cell-title">Downloads</span>
          </span>
        </button>
        <div class="cell-divider full"></div>
        <button type="button" class="cell clickable" data-menu-action="copy-url"
                ${hasUrl ? '' : 'disabled style="opacity:0.45"'}>
          <span class="omnibox-icon">${ICONS.copy}</span>
          <span class="cell-body">
            <span class="cell-title">Copy address</span>
          </span>
        </button>
        <div class="cell-divider full"></div>
        <button type="button" class="cell clickable" data-menu-action="find"
                ${hasUrl ? '' : 'disabled style="opacity:0.45"'}>
          <span class="omnibox-icon">${ICONS.search}</span>
          <span class="cell-body">
            <span class="cell-title">Find in page</span>
          </span>
        </button>
        <div class="cell-divider full"></div>
        <button type="button" class="cell clickable"
                data-menu-action="toggle-mobile">
          <span class="omnibox-icon">${uaIcon}</span>
          <span class="cell-body">
            <span class="cell-title">${uaLabel}</span>
          </span>
        </button>
        <div class="cell-divider full"></div>
        <div class="menu-zoom-row">
          <span style="font-weight:500">Zoom</span>
          <div style="display:flex;align-items:center;gap:6px">
            <button type="button" class="icon-btn" data-menu-action="zoom-out">
              ${ICONS.zoomOut}
            </button>
            <button type="button" class="zoom-badge"
                    data-menu-action="zoom-reset">
              ${browserMenuInfo.zoomPercent}%
            </button>
            <button type="button" class="icon-btn" data-menu-action="zoom-in">
              ${ICONS.zoomIn}
            </button>
          </div>
        </div>
      </div>
    `;
  } else if (sheet.kind === 'dev-panel' && ctx.appInfo.is_dev) {
    title = 'Mode DEV (absent en prod)';
    const usingSys = ctx.appInfo.dev_system_daemon;
    const pendingCount =
        (snap.pending_delay ? 1 : 0) +
        Object.keys(snap.pending_unblocks).length +
        Object.keys(snap.pending_web_removals).length +
        Object.keys(snap.pending_elements).length +
        Object.keys(snap.pending_list_removals).length +
        Object.keys(snap.pending_list_delays).length +
        Object.keys(snap.pending_schedules).length;

    content = `
      <div class="group-card" style="margin:0">
        <div class="cell">
          <div class="cell-body">
            <div class="cell-title">Tester sur le vrai bloqueur PC</div>
            <div class="cell-subtitle">
              ${
        usingSys
          ? 'Actif : pilote Chrome/Firefox et la fermeture des apps PC (délai forcé à 0 s)'
          : 'Désactivé : bac à sable local isolé de ta vraie app (délai max 30 s)'
    }
            </div>
          </div>
          <button type="button" class="app-switch ${usingSys ? 'on' : ''}"
                  id="dev-toggle-daemon-btn"
                  aria-label="Toggle system PC blocker"></button>
        </div>
      </div>
      ${
        !usingSys
          ? `<div style="display:flex;flex-direction:column;gap:8px;margin-top:4px">
               <button type="button" class="pill-btn primary full"
                       id="dev-fast-forward-btn"
                       ${pendingCount === 0 ? 'disabled style="opacity:0.5"' : ''}>
                 Terminer les comptes à rebours (${pendingCount})
               </button>
               <button type="button" class="pill-btn full"
                       id="dev-reset-state-btn">
                 Réinitialiser le bac à sable DEV
               </button>
             </div>`
          : `<div class="cell-subtitle" style="padding:2px 4px;color:var(--warn)">
               Attention : tu es relié au bloqueur système du PC. Repasse le bouton ci-dessus sur OFF dès que ton test système est fini.
             </div>`
    }
      <div class="cell-subtitle" style="padding:2px 4px">
        Tout ce panneau, le badge DEV et la limite de 30 s sont supprimés à la compilation en version de production (.deb / .AppImage).
      </div>
    `;
  }

  return `
    <div class="sheet-backdrop" id="sheet-backdrop">
      <div class="sheet-card">
        <div class="sheet-header">
          <h3>${escapeHtml(title)}</h3>
          <button type="button" class="icon-btn" id="sheet-close-btn">
            ${ICONS.close}
          </button>
        </div>
        ${content}
      </div>
    </div>
  `;
}

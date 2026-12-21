/**
 * @fileoverview Android-parity blocking views (`Lists`, `ListDetail`,
 * `General`) and frosted-glass modal sheets (`NewList` + blocklist import,
 * `RenameList`, `AddRule`, `SiteOptions`, `RuleSchedule`, `ListSchedule`).
 */

import type {
  AppInfo,
  BackendMode,
  BlocklistPreset,
  ElementRule,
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
      readonly startHour: number;
      readonly endHour: number;
      readonly quotaText: string;
    }
  | {
      readonly kind: 'list-schedule';
      readonly listId: string;
      readonly startHour: number;
      readonly endHour: number;
      readonly quotaText: string;
    }
  | {readonly kind: 'browser-menu'};

export interface BlockingViewContext {
  readonly snap: Snapshot;
  readonly appInfo: AppInfo;
  readonly updateStatus: string;
  readonly backendMode: BackendMode;
  readonly elementCatalog: readonly ElementRule[];
  readonly delayChoices: readonly number[];
  readonly blocklistPresets: readonly BlocklistPreset[];
  readonly expandedGroups: ReadonlyMap<string, boolean>;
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

function renderListHomeRow(list: RuleList, snap: Snapshot): string {
  const isImported = list.source_url !== null;
  const count = isImported
    ? (snap.list_import_counts[list.id] ?? 0)
    : (snap.list_members[list.id]?.length ?? 0);
  const quota = snap.quotas[`list:${list.id}`];
  const listWin = snap.windows[`list:${list.id}`];
  const ownDelay = snap.list_delays[list.id];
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
          ${
      listWin
        ? `<span class="chip-pill primary">` +
            `${formatHhmm(listWin.start_min)}–${formatHhmm(listWin.end_min)}` +
            `</span>`
        : ''
  }
          ${quota ? `<span class="chip-pill warn">${quota} min/day</span>` : ''}
          ${
      ownDelay !== undefined
        ? `<span class="chip-pill primary">${formatDelay(ownDelay)}</span>`
        : ''
  }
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
                    id="new-list-btn" title="New list or import blocklist">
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

function renderMemberRow(facet: string, snap: Snapshot): string {
  let title = facet;
  let checked = false;
  let pendingAt: number | undefined;
  let pendingVerb = 'Unblock';

  if (facet.startsWith('app:')) {
    const pkg = facet.slice(4);
    title = pkg;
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
      <button type="button" class="icon-btn" title="Allowed hours & daily limit"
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
  const {snap, expandedGroups} = ctx;

  if (list.source_url !== null) {
    const count = snap.list_import_counts[list.id] ?? 0;
    const pendingAt = snap.pending_list_removals[list.id];
    const actionHtml = pendingAt !== undefined
      ? `<p class="section-caption" style="color:var(--primary)">
           Removal pending — unlocks ${formatCountdown(pendingAt)}.
           The list stays active until then.
         </p>`
      : `<button type="button" class="pill-btn danger full"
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

  const members = snap.list_members[list.id] ?? [];
  const listKey = `list:${list.id}`;
  const listWindow = snap.windows[listKey];
  const listQuota = snap.quotas[listKey];
  const ownDelay = snap.list_delays[list.id];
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
          snap.services.find(
              (s) =>
                s.packages.includes(appName) || s.linux_apps.includes(appName),
          ) ?? null;
      key = svc ? svc.id : facet;
      label = svc ? svc.label : appName;
    } else {
      const raw = facet.slice(facet.indexOf(':') + 1).split('|')[0];
      const host = hostOf(raw);
      svc = snap.services.find((s) => s.domain === host) ?? null;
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
  if (ownDelay !== undefined) {
    scheduleChips.push(
        `<span class="chip-pill primary">` +
            `Delay: ${formatDelay(ownDelay)}</span>`,
    );
  }
  if (scheduleChips.length === 0) {
    scheduleChips.push('<span class="chip-pill">No limits yet</span>');
  }

  let bodyHtml = '';
  if (groupList.length === 0) {
    bodyHtml = `
      <div class="group-card" style="padding:28px;text-align:center">
        <div class="cell-subtitle">
          No rules yet. Click + to block a site, hide a feed, or block an app.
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
                        renderMemberRow(f, snap),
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
               title="Rename list">${ICONS.edit}</button>`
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
                    title="List schedule & delay">${ICONS.clock}</button>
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

/** Renders the General settings screen (exact Android `SettingsScreen`). */
export function renderGeneralScreen(ctx: BlockingViewContext): string {
  const {snap, appInfo, updateStatus, backendMode, delayChoices} = ctx;
  const isDaemon = backendMode === 'daemon';
  const heroTitle = isDaemon
    ? 'Daemon systemd active'
    : 'Standalone mode (dev / AppImage)';
  const heroSub =
      `${snap.blocked_apps.length} apps · ${snap.blocked_web.length} sites · ` +
      `${snap.enabled_elements.length} feeds blocked`;

  const delayPills = delayChoices
      .map((min) => {
        const selected = snap.delay_minutes === min ? 'selected' : '';
        return `<button type="button" class="delay-chip ${selected}" ` +
            `data-set-delay="${min}">${formatDelay(min)}</button>`;
      })
      .join('');

  const pendingDelayRow = snap.pending_delay
    ? `<div style="padding:0 16px 10px">
         <span class="chip-pill primary">
           Changes to ${formatDelay(snap.pending_delay[0])}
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
                ${formatDelay(snap.delay_minutes)}
              </span>
            </div>
            ${pendingDelayRow}
            <div class="cell-divider full"></div>
            <div class="delay-grid">${delayPills}</div>
          </div>
          <p class="section-caption">
            Raising the delay (or blocking a site/app) takes effect immediately.
            Lowering it — or unblocking — waits for the current delay while
            staying locked.
          </p>

          <div class="section-header">Cosmetic rules</div>
          <div class="group-card">
            <div class="cell">
              <div class="cell-body">
                <div class="cell-title">Community rules</div>
                <div class="cell-subtitle">
                  Fetches curated selectors from cosmetics.json
                </div>
              </div>
              <button type="button"
                      class="app-switch ${
                  snap.remote_cosmetics_enabled ? 'on' : ''
              }"
                      id="toggle-remote-btn"
                      aria-label="Toggle community cosmetic rules"></button>
            </div>
          </div>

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
    startHour: number,
    endHour: number,
    quotaText: string,
): string {
  return `
    <div class="section-header" style="margin:0 4px">Allowed hours</div>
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
          <span class="stepper-val">${formatHhmm((endHour % 24) * 60)}</span>
          <button type="button" class="icon-btn" data-step-hour="end:1">
            ${ICONS.chevronUp}
          </button>
        </div>
      </div>
    </div>
    <div class="section-header" style="margin:4px 4px 0">
      Daily limit (minutes, blank = unlimited)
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
      readonly compactMode: boolean;
      readonly showBookmarksBar: boolean;
      readonly zoomPercent: number;
      readonly activeUrl: string;
    },
): string {
  if (sheet.kind === 'none') {
    return '';
  }

  const {snap, elementCatalog, delayChoices, blocklistPresets} = ctx;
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
    const filtered = snap.services.filter(
        (s) =>
          !q ||
          s.label.toLowerCase().includes(q) ||
          (s.domain?.toLowerCase().includes(q) ?? false),
    );
    const serviceRows = filtered
        .map((svc, idx) => {
          const leading = svc.domain
            ? `<img class="service-favicon" ` +
                `src="${faviconUrl(svc.domain)}" alt="" />`
            : avatarHtml(svc.label);
          const domainSub = svc.domain
            ? `<div class="cell-subtitle">${escapeHtml(svc.domain)}</div>`
            : '';
          return `
            ${idx > 0 ? '<div class="cell-divider"></div>' : ''}
            <button type="button" class="cell clickable"
                    data-pick-service="${escapeHtml(svc.id)}">
              ${leading}
              <div class="cell-body">
                <div class="cell-title">${escapeHtml(svc.label)}</div>
                ${domainSub}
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
             placeholder="Search services..." autocomplete="off" />
      <div class="group-card" style="margin:0;max-height:230px;overflow-y:auto">
        ${serviceRows || emptyRow}
      </div>
      <div class="section-header" style="margin:6px 4px 0">
        Custom URL or Linux app
      </div>
      <form id="sheet-custom-url-form" style="display:flex;gap:8px">
        <input id="sheet-custom-url" class="glass-field" type="text"
               placeholder="e.g. x.com/explore" autocomplete="off" />
        <button type="submit" class="pill-btn primary">URL</button>
      </form>
      <form id="sheet-custom-app-form" style="display:flex;gap:8px">
        <input id="sheet-custom-app" class="glass-field" type="text"
               placeholder="Linux process (e.g. discord, steam)"
               autocomplete="off" />
        <button type="submit" class="pill-btn">App</button>
      </form>
    `;
  } else if (sheet.kind === 'site-options') {
    const svc = sheet.service;
    title = svc.label;
    const domain = svc.domain;
    const elems = domain
      ? elementCatalog.filter((e) => e.site === domain)
      : [];

    const elemBtns = elems
        .map(
            (el) => `
              <button type="button" class="cell clickable"
                      data-add-elem="${escapeHtml(`${el.site}|${el.name}`)}">
                <span class="omnibox-icon">${ICONS.eyeOff}</span>
                <div class="cell-body">
                  <div class="cell-title">Hide ${escapeHtml(el.name)}</div>
                </div>
              </button>
            `,
        )
        .join('<div class="cell-divider full"></div>');

    content = `
      <div class="group-card" style="margin:0">
        ${
        domain
          ? `<button type="button" class="cell clickable"
                     data-add-site="${escapeHtml(domain)}">
               <span class="omnibox-icon">${ICONS.globe}</span>
               <div class="cell-body">
                 <div class="cell-title">
                   Block the whole site (${escapeHtml(domain)})
                 </div>
               </div>
             </button>`
          : ''
    }
        ${elemBtns ? '<div class="cell-divider full"></div>' + elemBtns : ''}
      </div>
      ${
        domain
          ? `<form id="sheet-site-url-form"
                   style="display:flex;flex-direction:column;gap:8px;` +
              `margin-top:4px">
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
    content = renderScheduleControls(
        sheet.startHour,
        sheet.endHour,
        sheet.quotaText,
    );
  } else if (sheet.kind === 'list-schedule') {
    const lid = sheet.listId;
    const list = snap.rule_lists.find((l) => l.id === lid);
    title = `List schedule — ${list?.name ?? ''}`;
    const ownDelay = snap.list_delays[lid];
    const currentDelay = ownDelay ?? snap.delay_minutes;
    const pendingDelayAt = snap.pending_list_delays[lid];

    const delayPills = delayChoices
        .map((min) => {
          const selected = currentDelay === min ? 'selected' : '';
          return `<button type="button" class="delay-chip ${selected}" ` +
              `data-set-list-delay="${min}">${formatDelay(min)}</button>`;
        })
        .join('');

    content = `
      ${renderScheduleControls(sheet.startHour, sheet.endHour, sheet.quotaText)}
      <div class="section-header" style="margin:8px 4px 0">
        Per-list reflection delay
      </div>
      ${
        pendingDelayAt !== undefined
          ? `<span class="chip-pill primary">Lower delay takes effect ` +
              `${formatCountdown(pendingDelayAt)}</span>`
          : ''
    }
      <div class="delay-grid" style="padding:4px 0">${delayPills}</div>
      ${
        ownDelay !== undefined
          ? '<button type="button" class="text-btn" ' +
              'id="clear-list-delay-btn">Use the general delay</button>'
          : ''
    }
    `;
  } else if (sheet.kind === 'browser-menu') {
    title = 'Browser menu';
    const hasUrl = Boolean(browserMenuInfo.activeUrl);
    const bmBarLabel = browserMenuInfo.showBookmarksBar
      ? 'Hide bookmarks bar'
      : 'Show bookmarks bar';
    const compactLabel = browserMenuInfo.compactMode
      ? 'Show toolbar'
      : 'Focus mode (hide toolbar)';
    const blockHost = escapeHtml(hostOf(browserMenuInfo.activeUrl));
    content = `
      <div class="group-card" style="margin:0">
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
        <div class="cell-divider full"></div>
        <button type="button" class="cell clickable" data-menu-action="new-tab">
          <span class="omnibox-icon">${ICONS.plus}</span>
          <span class="cell-body"><span class="cell-title">New tab</span></span>
          <span class="cell-subtitle">Ctrl+T</span>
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
          <span class="cell-subtitle">Ctrl+H</span>
        </button>
        <div class="cell-divider full"></div>
        <button type="button" class="cell clickable"
                data-menu-action="toggle-bookmarks-bar">
          <span class="omnibox-icon">${ICONS.star}</span>
          <span class="cell-body">
            <span class="cell-title">${bmBarLabel}</span>
          </span>
          <span class="cell-subtitle">Ctrl+Shift+B</span>
        </button>
        <div class="cell-divider full"></div>
        <button type="button" class="cell clickable"
                data-menu-action="toggle-compact">
          <span class="omnibox-icon">${ICONS.panelTop}</span>
          <span class="cell-body">
            <span class="cell-title">${compactLabel}</span>
          </span>
        </button>
        <div class="cell-divider full"></div>
        <button type="button" class="cell clickable" data-menu-action="find"
                ${hasUrl ? '' : 'disabled style="opacity:0.45"'}>
          <span class="omnibox-icon">${ICONS.search}</span>
          <span class="cell-body">
            <span class="cell-title">Find in page</span>
          </span>
          <span class="cell-subtitle">Ctrl+F</span>
        </button>
        <div class="cell-divider full"></div>
        <button type="button" class="cell clickable" data-menu-action="copy-url"
                ${hasUrl ? '' : 'disabled style="opacity:0.45"'}>
          <span class="omnibox-icon">${ICONS.copy}</span>
          <span class="cell-body">
            <span class="cell-title">Copy address</span>
          </span>
        </button>
        ${
        hasUrl
          ? `<div class="cell-divider full"></div>
             <button type="button" class="cell clickable"
                     style="color:var(--danger)"
                     data-menu-action="block-current">
               <span class="omnibox-icon" style="color:var(--danger)">
                 ${ICONS.shieldBan}
               </span>
               <span class="cell-body">
                 <span class="cell-title">Block ${blockHost}</span>
               </span>
             </button>`
          : ''
    }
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

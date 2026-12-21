/**
 * @fileoverview Conventional desktop browser + Android-faithful Liquid Glass
 * blocking screens (`Lists`, `ListDetail`, `General`) for TSTFAASAOPWSW.
 */

import './styles.css';

import {
  api,
  type BackendMode,
  type BrowserNavAction,
  type ElementRule,
  type RuleList,
  type ServiceDef,
  type Snapshot,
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
  normalizeOmniboxInput,
} from './ui_helpers';

type AppView = 'web' | 'lists' | 'general';

type SheetState =
  | {readonly kind: 'none'}
  | {readonly kind: 'new-list'}
  | {readonly kind: 'add-rule'; readonly listId: string; readonly query: string}
  | {
      readonly kind: 'site-options';
      readonly listId: string;
      readonly service: ServiceDef;
    }
  | {readonly kind: 'list-schedule'; readonly listId: string};

interface BrowserTab {
  readonly id: string;
  url: string;
  title: string;
  blockedUrl: string | null;
  loaded: boolean;
}

interface QuickTile {
  readonly label: string;
  readonly url: string;
  readonly domain: string;
}

const DEFAULT_DELAY_CHOICES: readonly number[] = [
  0, 5, 10, 20, 30, 60, 120, 360, 720, 1440,
];
const REFRESH_INTERVAL_MS = 5_000;
const MIN_VIEWPORT_PX = 20;

const NEW_TAB_SHORTCUTS: readonly QuickTile[] = [
  {label: 'Google', url: 'https://www.google.com', domain: 'google.com'},
  {label: 'YouTube', url: 'https://www.youtube.com', domain: 'youtube.com'},
  {label: 'X', url: 'https://x.com/home', domain: 'x.com'},
  {label: 'Reddit', url: 'https://www.reddit.com', domain: 'reddit.com'},
  {label: 'GitHub', url: 'https://github.com', domain: 'github.com'},
  {
    label: 'Wikipedia',
    url: 'https://www.wikipedia.org',
    domain: 'wikipedia.org',
  },
];

let nextTabCounter = 1;
const tabs: BrowserTab[] = [
  {
    id: String(nextTabCounter++),
    url: '',
    title: 'New Tab',
    blockedUrl: null,
    loaded: false,
  },
];
let activeTabId = tabs[0].id;

let currentView: AppView = 'web';
let openedListId: string | null = null;
let sheet: SheetState = {kind: 'none'};
const expandedGroups = new Map<string, boolean>();

let backendMode: BackendMode = 'local';
let snapshot: Snapshot | null = null;
let elementCatalog: ElementRule[] = [];
let delayChoices: readonly number[] = DEFAULT_DELAY_CHOICES;

function getActiveTab(): BrowserTab {
  const found = tabs.find((t) => t.id === activeTabId);
  if (found) {
    return found;
  }
  activeTabId = tabs[0].id;
  return tabs[0];
}

function getViewportRect(): {
  x: number;
  y: number;
  width: number;
  height: number;
} | null {
  const el = document.getElementById('browser-viewport');
  if (!el) {
    return null;
  }
  const rect = el.getBoundingClientRect();
  if (rect.width <= MIN_VIEWPORT_PX || rect.height <= MIN_VIEWPORT_PX) {
    return null;
  }
  return {
    x: Math.round(rect.left),
    y: Math.round(rect.top),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

async function syncBrowserSurface(): Promise<void> {
  const tab = getActiveTab();
  if (
    currentView !== 'web' ||
    sheet.kind !== 'none' ||
    !tab.url ||
    tab.blockedUrl !== null
  ) {
    await api.browserHide().catch(() => {});
    return;
  }
  const rect = getViewportRect();
  if (!rect) {
    return;
  }
  if (tab.loaded) {
    const shown = await api.browserTabShow(tab.id, rect).catch(() => false);
    if (!shown) {
      const allowed = await api
          .browserTabOpen(tab.id, tab.url, rect)
          .catch(() => true);
      if (!allowed) {
        tab.blockedUrl = tab.url;
        render();
      }
    }
  } else {
    const allowed = await api
        .browserTabOpen(tab.id, tab.url, rect)
        .catch(() => true);
    if (!allowed) {
      tab.blockedUrl = tab.url;
      render();
    } else {
      tab.loaded = true;
    }
  }
}

async function navigateActiveTab(rawInput: string): Promise<void> {
  const url = normalizeOmniboxInput(rawInput);
  if (!url) {
    return;
  }
  const tab = getActiveTab();
  tab.url = url;
  tab.title = hostOf(url) || url;
  tab.blockedUrl = null;
  tab.loaded = false;
  currentView = 'web';
  render();
  const rect = getViewportRect();
  if (!rect) {
    return;
  }
  const allowed = await api.browserTabOpen(tab.id, url, rect);
  if (!allowed) {
    tab.blockedUrl = url;
    render();
  } else {
    tab.loaded = true;
  }
}

function createNewTab(initialUrl = ''): void {
  const tab: BrowserTab = {
    id: String(nextTabCounter++),
    url: initialUrl,
    title: initialUrl ? hostOf(initialUrl) : 'New Tab',
    blockedUrl: null,
    loaded: false,
  };
  tabs.push(tab);
  activeTabId = tab.id;
  currentView = 'web';
  render();
  if (initialUrl) {
    void navigateActiveTab(initialUrl);
  } else {
    void api.browserHide().catch(() => {});
    const search = document.getElementById('ntp-input') as HTMLInputElement | null;
    if (search) {
      search.focus();
    }
  }
}

async function closeTab(tabId: string): Promise<void> {
  await api.browserTabClose(tabId).catch(() => {});
  const idx = tabs.findIndex((t) => t.id === tabId);
  if (idx < 0) {
    return;
  }
  tabs.splice(idx, 1);
  if (tabs.length === 0) {
    createNewTab();
    return;
  }
  if (activeTabId === tabId) {
    const nextIdx = Math.min(idx, tabs.length - 1);
    activeTabId = tabs[nextIdx].id;
  }
  render();
}

function invalidateOpenTabs(): void {
  for (const tab of tabs) {
    tab.loaded = false;
  }
}

async function refreshSnapshot(): Promise<void> {
  snapshot = await api.getSnapshot();
  render();
}

// =============================================================================
// 1. Conventional Desktop Browser Rendering
// =============================================================================

function renderBrowserView(snap: Snapshot): string {
  const active = getActiveTab();
  const tabHtml = tabs
      .map((t) => {
        const isCurrent = t.id === active.id;
        const iconHtml = t.url
          ? `<img class="tab-favicon" src="${faviconUrl(t.url)}" alt="" />`
          : `<span class="omnibox-icon">${ICONS.globe}</span>`;
        return `
          <div class="tab-pill ${isCurrent ? 'active' : ''}"
               data-select-tab="${t.id}" role="tab" aria-selected="${isCurrent}">
            ${iconHtml}
            <span class="tab-title">${escapeHtml(t.title)}</span>
            <button type="button" class="tab-close" data-close-tab="${t.id}"
                    title="Close tab">${ICONS.close}</button>
          </div>
        `;
      })
      .join('');

  const blockedCount =
      snap.effective_blocked_web.length +
      snap.effective_enabled_elements.length;

  let viewportInner = '';
  if (active.blockedUrl) {
    viewportInner = `
      <div class="ambient-backdrop">
        <div class="blocked-wrap">
          <div class="blocked-card">
            <div class="blocked-icon">${ICONS.lock}</div>
            <h2>Site blocked</h2>
            <p class="blocked-url">${escapeHtml(active.blockedUrl)}</p>
            <p class="section-caption" style="margin:0">
              This page is in your block list.
            </p>
            <button type="button" class="pill-btn" id="blocked-back-btn">
              Back
            </button>
          </div>
        </div>
      </div>
    `;
  } else if (!active.url) {
    const tilesHtml = NEW_TAB_SHORTCUTS.map(
        (tile) => `
          <button type="button" class="ntp-tile"
                  data-quick-url="${escapeHtml(tile.url)}">
            <img src="${faviconUrl(tile.domain)}" alt="" />
            <span>${escapeHtml(tile.label)}</span>
          </button>
        `,
    ).join('');

    const dotClass = backendMode === 'daemon' ? '' : 'local';
    const modeText =
        backendMode === 'daemon' ? 'Daemon active' : 'Standalone mode';

    viewportInner = `
      <div class="ambient-backdrop">
        <div class="ntp-center">
          <h1 class="ntp-wordmark">Google</h1>
          <form class="ntp-search" id="ntp-form">
            <span class="omnibox-icon">${ICONS.search}</span>
            <input id="ntp-input" type="text"
                   placeholder="Search Google or type a URL"
                   autocomplete="off" />
          </form>
          <div class="ntp-shortcuts">${tilesHtml}</div>
          <div class="ntp-status-pill">
            <span class="shield-dot ${dotClass}"></span>
            <span>${modeText} · ${blockedCount} active rules · delay ${formatDelay(snap.delay_minutes)}</span>
          </div>
        </div>
      </div>
    `;
  }

  const omniboxIcon = active.url ? ICONS.lock : ICONS.search;
  const dotClass = backendMode === 'daemon' ? '' : 'local';

  return `
    <div class="browser-shell">
      <header class="browser-chrome">
        <div class="tab-strip">
          ${tabHtml}
          <button type="button" class="new-tab-btn" id="new-tab-btn"
                  title="New tab (Ctrl+T)">${ICONS.plus}</button>
        </div>
        <div class="nav-bar">
          <div class="nav-actions">
            <button type="button" class="icon-btn" data-nav="back"
                    title="Back (Alt+Left)">${ICONS.back}</button>
            <button type="button" class="icon-btn" data-nav="forward"
                    title="Forward (Alt+Right)">${ICONS.forward}</button>
            <button type="button" class="icon-btn" data-nav="reload"
                    title="Reload (Ctrl+R)">${ICONS.reload}</button>
          </div>
          <form class="omnibox-form" id="omnibox-form">
            <span class="omnibox-icon">${omniboxIcon}</span>
            <input id="omnibox-input" class="omnibox-input" type="text"
                   value="${escapeHtml(active.url)}"
                   placeholder="Search Google or type a URL"
                   autocomplete="off" />
          </form>
          <button type="button" class="shield-pill" id="open-lists-btn"
                  title="Open Lists & blocking rules">
            <span class="shield-dot ${dotClass}"></span>
            <span>Rules (${blockedCount})</span>
          </button>
          <button type="button" class="icon-btn" id="open-general-btn"
                  title="General settings">${ICONS.settings}</button>
        </div>
      </header>
      <main class="browser-viewport" id="browser-viewport">
        ${viewportInner}
      </main>
    </div>
  `;
}

// =============================================================================
// 2. Android-Faithful Blocking Screens (Lists · ListDetail · General)
// =============================================================================

function renderFloatingNav(): string {
  if (openedListId !== null) {
    return '';
  }
  return `
    <div class="floating-nav-wrap">
      <nav class="glass-segmented-bar" aria-label="Main navigation">
        <button type="button"
                class="seg-tab ${currentView === 'web' ? 'selected' : ''}"
                data-view="web">
          ${ICONS.home}
          <span>Web</span>
        </button>
        <button type="button"
                class="seg-tab ${currentView === 'lists' ? 'selected' : ''}"
                data-view="lists">
          ${ICONS.lists}
          <span>Lists</span>
        </button>
        <button type="button"
                class="seg-tab ${currentView === 'general' ? 'selected' : ''}"
                data-view="general">
          ${ICONS.settings}
          <span>General</span>
        </button>
      </nav>
    </div>
  `;
}

function renderListHomeRow(list: RuleList, snap: Snapshot): string {
  const isImported = list.source_url !== null;
  const count = isImported
    ? (snap.list_import_counts[list.id] ?? 0)
    : (snap.list_members[list.id]?.length ?? 0);
  const quota = snap.quotas[`list:${list.id}`];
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

function renderListsScreen(snap: Snapshot): string {
  const userLists = snap.rule_lists.filter((l) => l.source_url === null);
  const importedLists = snap.rule_lists.filter((l) => l.source_url !== null);

  const userRows = userLists
      .map((l, idx) =>
        (idx > 0 ? '<div class="cell-divider"></div>' : '') +
        renderListHomeRow(l, snap),
      )
      .join('');

  const importedBlock = importedLists.length
    ? `<div class="section-header">Imported blocklists</div>
       <div class="group-card">
         ${
        importedLists
            .map((l, idx) =>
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

function renderMemberRow(facet: string, snap: Snapshot): string {
  if (facet.startsWith('app:')) {
    const pkg = facet.slice(4);
    const pendingAt = snap.pending_unblocks[pkg];
    const checked = snap.blocked_apps.includes(pkg) && pendingAt === undefined;
    const sub = pendingAt !== undefined
      ? `<div class="chip-row"><span class="chip-pill warn">Unblock ${formatCountdown(pendingAt)}</span></div>`
      : '<div class="cell-subtitle">Linux app process</div>';
    return `
      <div class="cell">
        <div class="cell-body">
          <div class="cell-title">${escapeHtml(pkg)}</div>
          ${sub}
        </div>
        <button type="button" class="app-switch ${checked ? 'on' : ''}"
                data-toggle-facet="${escapeHtml(facet)}"
                data-checked="${checked}"
                aria-label="Toggle ${escapeHtml(pkg)}"></button>
      </div>
    `;
  }
  if (facet.startsWith('web:')) {
    const pattern = facet.slice(4);
    const pendingAt = snap.pending_web_removals[pattern];
    const checked =
        snap.blocked_web.includes(pattern) && pendingAt === undefined;
    const sub = pendingAt !== undefined
      ? `<div class="chip-row"><span class="chip-pill warn">Unblock ${formatCountdown(pendingAt)}</span></div>`
      : '';
    return `
      <div class="cell">
        <div class="cell-body">
          <div class="cell-title">${escapeHtml(pattern)}</div>
          ${sub}
        </div>
        <button type="button" class="app-switch ${checked ? 'on' : ''}"
                data-toggle-facet="${escapeHtml(facet)}"
                data-checked="${checked}"
                aria-label="Toggle ${escapeHtml(pattern)}"></button>
      </div>
    `;
  }
  if (facet.startsWith('elem:')) {
    const id = facet.slice(5);
    const label = id.includes('|') ? id.split('|')[1] : id;
    const pendingAt = snap.pending_elements[id];
    const checked =
        snap.enabled_elements.includes(id) && pendingAt === undefined;
    const sub = pendingAt !== undefined
      ? `<div class="chip-row"><span class="chip-pill warn">Show again ${formatCountdown(pendingAt)}</span></div>`
      : '<div class="cell-subtitle">Hidden surface</div>';
    return `
      <div class="cell">
        <div class="cell-body">
          <div class="cell-title">${escapeHtml(label)}</div>
          ${sub}
        </div>
        <button type="button" class="app-switch ${checked ? 'on' : ''}"
                data-toggle-facet="${escapeHtml(facet)}"
                data-checked="${checked}"
                aria-label="Toggle ${escapeHtml(label)}"></button>
      </div>
    `;
  }
  return '';
}

function renderListDetailScreen(list: RuleList, snap: Snapshot): string {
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

  // Group facets by service/host exactly like Android `ListsScreen.groupFacets`.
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
            `${formatHhmm(listWindow.start_min)}–${formatHhmm(listWindow.end_min)}` +
            `</span>`,
    );
  }
  if (listQuota) {
    scheduleChips.push(
        `<span class="chip-pill warn">${listQuota} min/day</span>`,
    );
  }
  if (ownDelay !== undefined) {
    scheduleChips.push(
        `<span class="chip-pill primary">Delay: ${formatDelay(ownDelay)}</span>`,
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
            ? `<img class="service-favicon" src="${faviconUrl(group.service.domain)}" alt="" />`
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
                  ${group.facets.length} rule${group.facets.length > 1 ? 's' : ''}
                  · ${activeCount} on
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

function renderGeneralScreen(snap: Snapshot): string {
  const isDaemon = backendMode === 'daemon';
  const heroTitle = isDaemon
    ? 'Daemon systemd active'
    : 'Standalone mode (AppImage / dev)';
  const heroSub =
      `${snap.blocked_apps.length} apps, ${snap.blocked_web.length} sites, ` +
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
                      class="app-switch ${snap.remote_cosmetics_enabled ? 'on' : ''}"
                      id="toggle-remote-btn"
                      aria-label="Toggle community cosmetic rules"></button>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;
}

// =============================================================================
// 3. Frosted Glass Modal Sheets (New List, Add Rule, List Schedule/Delay)
// =============================================================================

function renderSheet(snap: Snapshot): string {
  if (sheet.kind === 'none') {
    return '';
  }

  let title = '';
  let content = '';

  if (sheet.kind === 'new-list') {
    title = 'New list';
    content = `
      <form id="sheet-create-list-form"
            style="display:flex;flex-direction:column;gap:12px">
        <input id="sheet-list-name" class="glass-field" type="text"
               placeholder="List name (e.g. Social, Deep Work)"
               autocomplete="off" />
        <button type="submit" class="pill-btn primary full">Create</button>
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
            ? `<img class="service-favicon" src="${faviconUrl(svc.domain)}" alt="" />`
            : avatarHtml(svc.label);
          return `
            ${idx > 0 ? '<div class="cell-divider"></div>' : ''}
            <button type="button" class="cell clickable"
                    data-pick-service="${escapeHtml(svc.id)}">
              ${leading}
              <div class="cell-body">
                <div class="cell-title">${escapeHtml(svc.label)}</div>
                ${svc.domain ? `<div class="cell-subtitle">${escapeHtml(svc.domain)}</div>` : ''}
              </div>
              <span class="chevron">${ICONS.chevronRight}</span>
            </button>
          `;
        })
        .join('');

    content = `
      <input id="sheet-service-search" class="glass-field" type="text"
             value="${escapeHtml(sheet.query)}"
             placeholder="Search services..." autocomplete="off" />
      <div class="group-card" style="margin:0;max-height:240px;overflow-y:auto">
        ${serviceRows || '<div class="cell"><span class="cell-subtitle">No match</span></div>'}
      </div>
      <div class="section-header" style="margin:8px 4px 0">Custom URL or Linux app</div>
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
                 <div class="cell-title">Block the whole site (${escapeHtml(domain)})</div>
               </div>
             </button>`
          : ''
    }
        ${elemBtns ? '<div class="cell-divider full"></div>' + elemBtns : ''}
      </div>
      ${
        domain
          ? `<form id="sheet-site-url-form"
                   style="display:flex;flex-direction:column;gap:8px;margin-top:4px">
               <input id="sheet-site-url" class="glass-field" type="text"
                      value="https://${escapeHtml(domain)}/" />
               <button type="submit" class="pill-btn primary full">
                 Block this URL
               </button>
             </form>`
          : ''
    }
    `;
  } else if (sheet.kind === 'list-schedule') {
    const lid = sheet.listId;
    const list = snap.rule_lists.find((l) => l.id === lid);
    title = `List schedule — ${list?.name ?? ''}`;
    const ownDelay = snap.list_delays[lid];
    const currentDelay = ownDelay ?? snap.delay_minutes;
    const pendingDelayAt = snap.pending_list_delays[lid];
    const currentQuota = snap.quotas[`list:${lid}`];

    const delayPills = delayChoices
        .map((min) => {
          const selected = currentDelay === min ? 'selected' : '';
          return `<button type="button" class="delay-chip ${selected}" ` +
              `data-set-list-delay="${min}">${formatDelay(min)}</button>`;
        })
        .join('');

    content = `
      <div class="section-header" style="margin:0 4px">Daily shared quota (minutes)</div>
      <form id="sheet-quota-form" style="display:flex;gap:8px">
        <input id="sheet-quota-input" class="glass-field" type="number" min="0"
               value="${currentQuota ?? ''}"
               placeholder="Unlimited (leave empty)" />
        <button type="submit" class="pill-btn primary">Save</button>
      </form>
      <div class="section-header" style="margin:8px 4px 0">Per-list reflection delay</div>
      ${
        pendingDelayAt !== undefined
          ? `<span class="chip-pill primary">Lower delay takes effect ${formatCountdown(pendingDelayAt)}</span>`
          : ''
    }
      <div class="delay-grid" style="padding:4px 0">${delayPills}</div>
      ${
        ownDelay !== undefined
          ? '<button type="button" class="text-btn" id="clear-list-delay-btn">Use the general delay</button>'
          : ''
    }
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

// =============================================================================
// 4. Root Render & Event Wiring
// =============================================================================

function render(): void {
  const root = document.getElementById('app');
  if (!root || !snapshot) {
    return;
  }

  let body = '';
  if (currentView === 'web') {
    body = renderBrowserView(snapshot);
  } else if (currentView === 'lists') {
    const opened = openedListId
      ? snapshot.rule_lists.find((l) => l.id === openedListId) ?? null
      : null;
    body = opened
      ? renderListDetailScreen(opened, snapshot)
      : renderListsScreen(snapshot);
  } else {
    body = renderGeneralScreen(snapshot);
  }

  root.innerHTML =
      body +
      (currentView === 'web' ? '' : renderFloatingNav()) +
      renderSheet(snapshot);

  bindEvents();
  void syncBrowserSurface();
}

function bindEvents(): void {
  // --- Browser chrome events ---
  document.querySelectorAll<HTMLElement>('[data-select-tab]').forEach((el) => {
    el.onclick = () => {
      const id = el.dataset.selectTab;
      if (!id) {
        return;
      }
      activeTabId = id;
      render();
    };
  });

  document
      .querySelectorAll<HTMLButtonElement>('[data-close-tab]')
      .forEach((btn) => {
        btn.onclick = (e) => {
          e.stopPropagation();
          const id = btn.dataset.closeTab;
          if (id) {
            void closeTab(id);
          }
        };
      });

  const newTabBtn = document.getElementById('new-tab-btn');
  if (newTabBtn) {
    newTabBtn.onclick = () => {
      createNewTab();
    };
  }

  const omniboxInput =
      document.getElementById('omnibox-input') as HTMLInputElement | null;
  if (omniboxInput) {
    omniboxInput.onfocus = () => {
      omniboxInput.select();
    };
  }

  const omniboxForm = document.getElementById('omnibox-form');
  if (omniboxForm) {
    omniboxForm.onsubmit = (e) => {
      e.preventDefault();
      const input =
          document.getElementById('omnibox-input') as HTMLInputElement | null;
      if (input) {
        void navigateActiveTab(input.value);
      }
    };
  }

  const ntpForm = document.getElementById('ntp-form');
  if (ntpForm) {
    ntpForm.onsubmit = (e) => {
      e.preventDefault();
      const input =
          document.getElementById('ntp-input') as HTMLInputElement | null;
      if (input) {
        void navigateActiveTab(input.value);
      }
    };
  }

  document
      .querySelectorAll<HTMLButtonElement>('[data-quick-url]')
      .forEach((btn) => {
        btn.onclick = () => {
          const url = btn.dataset.quickUrl;
          if (url) {
            void navigateActiveTab(url);
          }
        };
      });

  document.querySelectorAll<HTMLButtonElement>('[data-nav]').forEach((btn) => {
    btn.onclick = () => {
      const action = btn.dataset.nav as BrowserNavAction | undefined;
      if (!action) {
        return;
      }
      const tab = getActiveTab();
      if (action === 'reload' && tab.url) {
        void navigateActiveTab(tab.url);
      } else {
        void api.browserNavAction(tab.id, action);
      }
    };
  });

  const blockedBackBtn = document.getElementById('blocked-back-btn');
  if (blockedBackBtn) {
    blockedBackBtn.onclick = () => {
      const tab = getActiveTab();
      tab.blockedUrl = null;
      tab.url = '';
      tab.title = 'New Tab';
      tab.loaded = false;
      render();
    };
  }

  const openListsBtn = document.getElementById('open-lists-btn');
  if (openListsBtn) {
    openListsBtn.onclick = () => {
      currentView = 'lists';
      openedListId = null;
      render();
    };
  }

  const openGeneralBtn = document.getElementById('open-general-btn');
  if (openGeneralBtn) {
    openGeneralBtn.onclick = () => {
      currentView = 'general';
      openedListId = null;
      render();
    };
  }

  // --- Floating segmented bar ---
  document.querySelectorAll<HTMLButtonElement>('[data-view]').forEach((btn) => {
    btn.onclick = () => {
      const view = btn.dataset.view as AppView | undefined;
      if (!view) {
        return;
      }
      currentView = view;
      openedListId = null;
      render();
    };
  });

  // --- Lists & List Detail ---
  const newListBtn = document.getElementById('new-list-btn');
  if (newListBtn) {
    newListBtn.onclick = () => {
      sheet = {kind: 'new-list'};
      render();
    };
  }

  document
      .querySelectorAll<HTMLButtonElement>('[data-open-list]')
      .forEach((btn) => {
        btn.onclick = () => {
          const id = btn.dataset.openList;
          if (id) {
            openedListId = id;
            render();
          }
        };
      });

  const detailBackBtn = document.getElementById('detail-back-btn');
  if (detailBackBtn) {
    detailBackBtn.onclick = () => {
      openedListId = null;
      render();
    };
  }

  const addRuleBtn = document.getElementById('add-rule-btn');
  if (addRuleBtn && openedListId) {
    const lid = openedListId;
    addRuleBtn.onclick = () => {
      sheet = {kind: 'add-rule', listId: lid, query: ''};
      render();
    };
  }

  const scheduleBtn = document.getElementById('list-schedule-btn');
  if (scheduleBtn && openedListId) {
    const lid = openedListId;
    scheduleBtn.onclick = () => {
      sheet = {kind: 'list-schedule', listId: lid};
      render();
    };
  }

  document
      .querySelectorAll<HTMLButtonElement>('[data-delete-list]')
      .forEach((btn) => {
        btn.onclick = async () => {
          const id = btn.dataset.deleteList;
          if (!id) {
            return;
          }
          snapshot = await api.deleteList(id);
          openedListId = null;
          render();
        };
      });

  document
      .querySelectorAll<HTMLButtonElement>('[data-remove-imported]')
      .forEach((btn) => {
        btn.onclick = async () => {
          const id = btn.dataset.removeImported;
          if (!id) {
            return;
          }
          snapshot = await api.removeImportedList(id);
          if (!snapshot.rule_lists.some((l) => l.id === id)) {
            openedListId = null;
          }
          render();
        };
      });

  document
      .querySelectorAll<HTMLButtonElement>('[data-toggle-group]')
      .forEach((btn) => {
        btn.onclick = () => {
          const key = btn.dataset.toggleGroup;
          if (!key) {
            return;
          }
          const current = expandedGroups.get(key) ?? false;
          expandedGroups.set(key, !current);
          render();
        };
      });

  document
      .querySelectorAll<HTMLButtonElement>('[data-toggle-facet]')
      .forEach((btn) => {
        btn.onclick = async () => {
          const facet = btn.dataset.toggleFacet;
          if (!facet) {
            return;
          }
          const isChecked = btn.dataset.checked === 'true';
          if (facet.startsWith('app:')) {
            const pkg = facet.slice(4);
            snapshot = isChecked
              ? await api.unblockApp(pkg)
              : await api.blockApp(pkg);
          } else if (facet.startsWith('web:')) {
            const pattern = facet.slice(4);
            snapshot = isChecked
              ? await api.unblockWeb(pattern)
              : await api.blockWeb(pattern);
          } else if (facet.startsWith('elem:')) {
            const id = facet.slice(5);
            snapshot = isChecked
              ? await api.disableElement(id)
              : await api.enableElement(id);
          }
          invalidateOpenTabs();
          render();
        };
      });

  // --- General screen ---
  document
      .querySelectorAll<HTMLButtonElement>('[data-set-delay]')
      .forEach((btn) => {
        btn.onclick = async () => {
          const raw = btn.dataset.setDelay;
          if (raw === undefined) {
            return;
          }
          snapshot = await api.requestDelay(Number(raw));
          render();
        };
      });

  const remoteBtn = document.getElementById('toggle-remote-btn');
  if (remoteBtn && snapshot) {
    const current = snapshot.remote_cosmetics_enabled;
    remoteBtn.onclick = async () => {
      snapshot = await api.setRemoteCosmetics(!current);
      invalidateOpenTabs();
      render();
    };
  }

  // --- Modal Sheet events ---
  const sheetBackdrop = document.getElementById('sheet-backdrop');
  if (sheetBackdrop) {
    sheetBackdrop.onclick = (e) => {
      if (e.target === sheetBackdrop) {
        sheet = {kind: 'none'};
        render();
      }
    };
  }

  const sheetClose = document.getElementById('sheet-close-btn');
  if (sheetClose) {
    sheetClose.onclick = () => {
      sheet = {kind: 'none'};
      render();
    };
  }

  const createListForm = document.getElementById('sheet-create-list-form');
  if (createListForm) {
    createListForm.onsubmit = async (e) => {
      e.preventDefault();
      const input =
          document.getElementById('sheet-list-name') as HTMLInputElement | null;
      const name = input?.value.trim();
      if (!name) {
        return;
      }
      snapshot = await api.createList(name);
      sheet = {kind: 'none'};
      render();
    };
  }

  const serviceSearch =
      document.getElementById('sheet-service-search') as HTMLInputElement | null;
  if (serviceSearch && sheet.kind === 'add-rule') {
    const lid = sheet.listId;
    serviceSearch.oninput = () => {
      sheet = {kind: 'add-rule', listId: lid, query: serviceSearch.value};
      render();
      const next = document.getElementById(
          'sheet-service-search',
      ) as HTMLInputElement | null;
      if (next) {
        next.focus();
        next.setSelectionRange(next.value.length, next.value.length);
      }
    };
  }

  document
      .querySelectorAll<HTMLButtonElement>('[data-pick-service]')
      .forEach((btn) => {
        btn.onclick = () => {
          const svcId = btn.dataset.pickService;
          if (!svcId || !snapshot || sheet.kind !== 'add-rule') {
            return;
          }
          const svc = snapshot.services.find((s) => s.id === svcId);
          if (!svc) {
            return;
          }
          sheet = {kind: 'site-options', listId: sheet.listId, service: svc};
          render();
        };
      });

  const customUrlForm = document.getElementById('sheet-custom-url-form');
  if (customUrlForm && sheet.kind === 'add-rule') {
    const lid = sheet.listId;
    customUrlForm.onsubmit = async (e) => {
      e.preventDefault();
      const input =
          document.getElementById('sheet-custom-url') as HTMLInputElement | null;
      const pattern = input?.value.trim();
      if (!pattern) {
        return;
      }
      await api.addUserRule(pattern);
      snapshot = await api.assignToList(`web:${pattern}`, lid);
      invalidateOpenTabs();
      sheet = {kind: 'none'};
      render();
    };
  }

  const customAppForm = document.getElementById('sheet-custom-app-form');
  if (customAppForm && sheet.kind === 'add-rule') {
    const lid = sheet.listId;
    customAppForm.onsubmit = async (e) => {
      e.preventDefault();
      const input =
          document.getElementById('sheet-custom-app') as HTMLInputElement | null;
      const appName = input?.value.trim();
      if (!appName) {
        return;
      }
      await api.blockApp(appName);
      snapshot = await api.assignToList(`app:${appName}`, lid);
      sheet = {kind: 'none'};
      render();
    };
  }

  document
      .querySelectorAll<HTMLButtonElement>('[data-add-site]')
      .forEach((btn) => {
        btn.onclick = async () => {
          const domain = btn.dataset.addSite;
          if (!domain || sheet.kind !== 'site-options') {
            return;
          }
          const lid = sheet.listId;
          await api.blockWeb(domain);
          snapshot = await api.assignToList(`web:${domain}`, lid);
          invalidateOpenTabs();
          sheet = {kind: 'none'};
          render();
        };
      });

  document
      .querySelectorAll<HTMLButtonElement>('[data-add-elem]')
      .forEach((btn) => {
        btn.onclick = async () => {
          const id = btn.dataset.addElem;
          if (!id || sheet.kind !== 'site-options') {
            return;
          }
          const lid = sheet.listId;
          await api.enableElement(id);
          snapshot = await api.assignToList(`elem:${id}`, lid);
          invalidateOpenTabs();
          sheet = {kind: 'none'};
          render();
        };
      });

  const siteUrlForm = document.getElementById('sheet-site-url-form');
  if (siteUrlForm && sheet.kind === 'site-options') {
    const lid = sheet.listId;
    siteUrlForm.onsubmit = async (e) => {
      e.preventDefault();
      const input =
          document.getElementById('sheet-site-url') as HTMLInputElement | null;
      const pattern = input?.value.trim();
      if (!pattern) {
        return;
      }
      await api.addUserRule(pattern);
      snapshot = await api.assignToList(`web:${pattern}`, lid);
      invalidateOpenTabs();
      sheet = {kind: 'none'};
      render();
    };
  }

  const quotaForm = document.getElementById('sheet-quota-form');
  if (quotaForm && sheet.kind === 'list-schedule') {
    const lid = sheet.listId;
    quotaForm.onsubmit = async (e) => {
      e.preventDefault();
      const input =
          document.getElementById('sheet-quota-input') as HTMLInputElement | null;
      const val = input?.value.trim() ?? '';
      const minutes = val ? Number(val) : null;
      snapshot = await api.requestQuota(`list:${lid}`, minutes);
      sheet = {kind: 'none'};
      render();
    };
  }

  document
      .querySelectorAll<HTMLButtonElement>('[data-set-list-delay]')
      .forEach((btn) => {
        btn.onclick = async () => {
          const raw = btn.dataset.setListDelay;
          if (raw === undefined || sheet.kind !== 'list-schedule') {
            return;
          }
          snapshot = await api.requestListDelay(sheet.listId, Number(raw));
          render();
        };
      });

  const clearListDelayBtn = document.getElementById('clear-list-delay-btn');
  if (clearListDelayBtn && sheet.kind === 'list-schedule') {
    const lid = sheet.listId;
    clearListDelayBtn.onclick = async () => {
      snapshot = await api.requestListDelay(lid, null);
      render();
    };
  }
}

function bindGlobalShortcuts(): void {
  window.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 't') {
      e.preventDefault();
      createNewTab();
    } else if (mod && e.key.toLowerCase() === 'w') {
      e.preventDefault();
      void closeTab(activeTabId);
    } else if (mod && e.key.toLowerCase() === 'l') {
      e.preventDefault();
      currentView = 'web';
      render();
      const input =
          document.getElementById('omnibox-input') as HTMLInputElement | null;
      if (input) {
        input.focus();
        input.select();
      }
    } else if ((mod && e.key.toLowerCase() === 'r') || e.key === 'F5') {
      if (currentView === 'web') {
        e.preventDefault();
        const tab = getActiveTab();
        if (tab.url) {
          void navigateActiveTab(tab.url);
        }
      }
    } else if (e.altKey && e.key === 'ArrowLeft' && currentView === 'web') {
      e.preventDefault();
      void api.browserNavAction(activeTabId, 'back');
    } else if (e.altKey && e.key === 'ArrowRight' && currentView === 'web') {
      e.preventDefault();
      void api.browserNavAction(activeTabId, 'forward');
    } else if (e.key === 'Escape' && sheet.kind !== 'none') {
      sheet = {kind: 'none'};
      render();
    }
  });
}

async function init(): Promise<void> {
  [backendMode, snapshot, elementCatalog, delayChoices] = await Promise.all([
    api.getBackendMode().catch((): BackendMode => 'local'),
    api.getSnapshot(),
    api.getElementCatalog(),
    api.getDelayChoices(),
  ]);

  await api.onBlockedNav(({tab_id, url}) => {
    const tab = tabs.find((t) => t.id === tab_id);
    if (tab) {
      tab.blockedUrl = url;
      tab.loaded = false;
      render();
    }
  });

  await api.onUrlChanged(({tab_id, url}) => {
    const tab = tabs.find((t) => t.id === tab_id);
    if (!tab) {
      return;
    }
    tab.url = url;
    tab.title = hostOf(url) || url;
    tab.blockedUrl = null;
    const titleEl = document.querySelector<HTMLElement>(
        `[data-select-tab="${tab_id}"] .tab-title`,
    );
    if (titleEl) {
      titleEl.textContent = tab.title;
    }
    if (tab.id === activeTabId && currentView === 'web') {
      const input =
          document.getElementById('omnibox-input') as HTMLInputElement | null;
      if (input && document.activeElement !== input) {
        input.value = url;
      }
    }
  });

  window.addEventListener('resize', () => {
    void syncBrowserSurface();
  });

  bindGlobalShortcuts();

  setInterval(() => {
    if (currentView !== 'web' && sheet.kind === 'none') {
      void refreshSnapshot();
    }
  }, REFRESH_INTERVAL_MS);

  render();
}

void init();

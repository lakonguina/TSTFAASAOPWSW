/**
 * @fileoverview Full frameless desktop browser + Android-parity blocking app
 * controller for TSTFAASAOPWSW (Tauri v2).
 */

import './styles.css';

import {
  api,
  type AppInfo,
  type BackendMode,
  type BlocklistPreset,
  type BrowserNavAction,
  type ElementRule,
  type Snapshot,
} from './api';
import {
  type BlockingViewContext,
  renderGeneralScreen,
  renderListDetailScreen,
  renderListsScreen,
  renderSheet,
  type SheetState,
} from './blocking_views';
import {ICONS} from './icons';
import {
  escapeHtml,
  faviconUrl,
  formatDelay,
  hostOf,
  normalizeOmniboxInput,
} from './ui_helpers';

type AppView = 'web' | 'bookmarks' | 'history' | 'lists' | 'general';

interface BrowserTab {
  readonly id: string;
  url: string;
  title: string;
  blockedUrl: string | null;
  loaded: boolean;
  zoom: number;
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
const QUOTA_TICK_MS = 1_000;
const MIN_VIEWPORT_PX = 20;
const TOAST_MS = 2_200;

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
    zoom: 1,
  },
];
let activeTabId = tabs[0].id;

let currentView: AppView = 'web';
let openedListId: string | null = null;
let sheet: SheetState = {kind: 'none'};
const expandedGroups = new Map<string, boolean>();

let compactMode = false;
let showBookmarksBar = false;
let findOpen = false;
let findQuery = '';
let omniboxEditing = false;
let omniboxDraft = '';
let toastMessage: string | null = null;
let toastTimer: number | null = null;

let appInfo: AppInfo = {app_version: '0.3.1', core_version: '0.1.0'};
let updateStatus = 'Enabled · checks GitHub Releases every 6 h';
let backendMode: BackendMode = 'local';
let snapshot: Snapshot | null = null;
let elementCatalog: ElementRule[] = [];
let delayChoices: readonly number[] = DEFAULT_DELAY_CHOICES;
let blocklistPresets: BlocklistPreset[] = [];
let viewportObserver: ResizeObserver | null = null;

function getActiveTab(): BrowserTab {
  const found = tabs.find((t) => t.id === activeTabId);
  if (found) {
    return found;
  }
  activeTabId = tabs[0].id;
  return tabs[0];
}

function showToast(message: string): void {
  toastMessage = message;
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
  }
  renderToastOnly();
  toastTimer = window.setTimeout(() => {
    toastMessage = null;
    renderToastOnly();
  }, TOAST_MS);
}

function renderToastOnly(): void {
  const existing = document.getElementById('tst-toast');
  if (existing) {
    existing.remove();
  }
  if (!toastMessage) {
    return;
  }
  const el = document.createElement('div');
  el.id = 'tst-toast';
  el.className = 'toast';
  el.textContent = toastMessage;
  document.body.appendChild(el);
}

function invalidateOpenTabs(): void {
  for (const tab of tabs) {
    tab.loaded = false;
  }
}

function persistTabs(): void {
  const urls = tabs.map((t) => t.url);
  const idx = Math.max(
      0,
      tabs.findIndex((t) => t.id === activeTabId),
  );
  void api.saveTabs(urls, idx).catch(() => {});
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
  const hasOverlay =
      currentView !== 'web' || sheet.kind !== 'none' || omniboxEditing;
  if (hasOverlay || !tab.url || tab.blockedUrl !== null) {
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
      } else if (tab.zoom !== 1) {
        void api.browserSetZoom(tab.id, tab.zoom).catch(() => {});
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
      if (tab.zoom !== 1) {
        void api.browserSetZoom(tab.id, tab.zoom).catch(() => {});
      }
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
  omniboxEditing = false;
  omniboxDraft = url;
  currentView = 'web';
  persistTabs();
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
    if (tab.zoom !== 1) {
      void api.browserSetZoom(tab.id, tab.zoom).catch(() => {});
    }
  }
}

function createNewTab(initialUrl = ''): void {
  const tab: BrowserTab = {
    id: String(nextTabCounter++),
    url: initialUrl,
    title: initialUrl ? hostOf(initialUrl) : 'New Tab',
    blockedUrl: null,
    loaded: false,
    zoom: 1,
  };
  tabs.push(tab);
  activeTabId = tab.id;
  currentView = 'web';
  omniboxEditing = false;
  omniboxDraft = initialUrl;
  persistTabs();
  render();
  if (initialUrl) {
    void navigateActiveTab(initialUrl);
  } else {
    void api.browserHide().catch(() => {});
    const search =
        document.getElementById('ntp-input') as HTMLInputElement | null;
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
  persistTabs();
  render();
}

function adjustZoom(delta: number | 'reset'): void {
  const tab = getActiveTab();
  if (!tab.url) {
    return;
  }
  tab.zoom =
      delta === 'reset'
        ? 1
        : Math.round(Math.min(2.5, Math.max(0.5, tab.zoom + delta)) * 10) / 10;
  void api.browserSetZoom(tab.id, tab.zoom).catch(() => {});
  showToast(`Zoom ${Math.round(tab.zoom * 100)}%`);
  render();
}

async function refreshSnapshot(): Promise<void> {
  snapshot = await api.getSnapshot();
  render();
}

// =============================================================================
// 1. Frameless Browser Chrome, Suggestions, Bookmarks Bar, Overlays
// =============================================================================

function renderOmniboxSuggestions(snap: Snapshot): string {
  if (!omniboxEditing || !omniboxDraft.trim()) {
    return '';
  }
  const q = omniboxDraft.trim();
  const qLower = q.toLowerCase();
  const urlLike =
      q.includes('://') || (q.includes('.') && !q.includes(' '));

  const seen = new Set<string>();
  const matches: Array<{title: string; url: string; isBookmark: boolean}> = [];
  for (const bm of snap.bookmarks) {
    if (
      bm.url.toLowerCase().includes(qLower) ||
      bm.title.toLowerCase().includes(qLower)
    ) {
      if (!seen.has(bm.url)) {
        seen.add(bm.url);
        matches.push({
          title: bm.title || bm.url,
          url: bm.url,
          isBookmark: true,
        });
      }
    }
  }
  for (const h of snap.history) {
    if (h.toLowerCase().includes(qLower) && !seen.has(h)) {
      seen.add(h);
      matches.push({title: hostOf(h) || h, url: h, isBookmark: false});
    }
    if (matches.length >= 6) {
      break;
    }
  }

  const rows = matches
      .slice(0, 6)
      .map(
          (m) => `
            <button type="button" class="suggestion-row"
                    data-pick-suggestion="${escapeHtml(m.url)}">
              <span class="omnibox-icon">
                ${m.isBookmark ? ICONS.starFilled : ICONS.history}
              </span>
              <div class="cell-body">
                <div>${escapeHtml(m.title)}</div>
                <div class="suggestion-sub">${escapeHtml(m.url)}</div>
              </div>
            </button>
          `,
      )
      .join('');

  const primaryLabel = urlLike
    ? escapeHtml(q)
    : `Search Google for “${escapeHtml(q)}”`;
  return `
    <div class="suggestions-panel" id="suggestions-panel">
      <button type="button" class="suggestion-row"
              data-pick-suggestion="${escapeHtml(q)}">
        <span class="omnibox-icon">
          ${urlLike ? ICONS.globe : ICONS.search}
        </span>
        <div class="cell-body">
          <div>${primaryLabel}</div>
        </div>
      </button>
      ${rows}
    </div>
  `;
}

function renderTopChrome(snap: Snapshot, showBrowserBars: boolean): string {
  const active = getActiveTab();
  const tabHtml = tabs
      .map((t) => {
        const isCurrent = t.id === active.id && currentView === 'web';
        const iconHtml = t.url
          ? `<img class="tab-favicon" src="${faviconUrl(t.url)}" alt="" />`
          : `<span class="omnibox-icon">${ICONS.globe}</span>`;
        return `
          <div class="tab-pill ${isCurrent ? 'active' : ''}"
               data-select-tab="${t.id}" role="tab" aria-selected="${isCurrent}">
            ${iconHtml}
            <span class="tab-title">${escapeHtml(t.title)}</span>
            <button type="button" class="tab-close" data-close-tab="${t.id}"
                    title="Close tab (Ctrl+W)">${ICONS.close}</button>
          </div>
        `;
      })
      .join('');

  const isBookmarked =
      Boolean(active.url) && snap.bookmarks.some((b) => b.url === active.url);
  const blockedCount =
      snap.effective_blocked_web.length +
      snap.effective_enabled_elements.length;
  const dotClass = backendMode === 'daemon' ? '' : 'local';

  const bmTitle = isBookmarked
    ? 'Remove bookmark'
    : 'Bookmark this page (Ctrl+D)';
  const bmClass = isBookmarked ? 'bookmarked' : '';
  const compactTitle = compactMode
    ? 'Show navigation bar'
    : 'Hide toolbar (Focus mode)';

  let navBarHtml = '';
  if (showBrowserBars && !compactMode) {
    const omniboxValue = omniboxEditing ? omniboxDraft : active.url;
    const omniboxIcon = active.url ? ICONS.lock : ICONS.search;
    const zoomBtn = active.zoom !== 1
      ? `<button type="button" class="zoom-badge" id="zoom-reset-btn"
                 title="Reset zoom (Ctrl+0)">
           ${Math.round(active.zoom * 100)}%
         </button>`
      : '';

    navBarHtml = `
      <div class="nav-bar">
        <div class="nav-actions">
          <button type="button" class="icon-btn" data-nav="back"
                  title="Back (Alt+Left)">${ICONS.back}</button>
          <button type="button" class="icon-btn" data-nav="forward"
                  title="Forward (Alt+Right)">${ICONS.forward}</button>
          <button type="button" class="icon-btn" data-nav="reload"
                  title="Reload (Ctrl+R)">${ICONS.reload}</button>
          <button type="button" class="icon-btn" id="home-btn"
                  title="New Tab home">${ICONS.home}</button>
        </div>

        <div class="omnibox-wrap">
          <form class="omnibox-form" id="omnibox-form">
            <span class="omnibox-icon">${omniboxIcon}</span>
            <input id="omnibox-input" class="omnibox-input" type="text"
                   value="${escapeHtml(omniboxValue)}"
                   placeholder="Search Google or type a URL"
                   autocomplete="off" />
            ${
        omniboxEditing && omniboxDraft
          ? `<button type="button" class="omnibox-inline-btn" id="omnibox-clear-btn"
                     title="Clear">${ICONS.close}</button>`
          : ''
    }
            ${
        active.url && !omniboxEditing
          ? `<button type="button" class="omnibox-inline-btn"
                     id="quick-block-btn" title="Block this site">
               ${ICONS.shieldBan}
             </button>
             <button type="button"
                     class="omnibox-inline-btn ${bmClass}"
                     id="toggle-bookmark-btn"
                     title="${bmTitle}">
               ${isBookmarked ? ICONS.starFilled : ICONS.star}
             </button>`
          : ''
    }
          </form>
          ${renderOmniboxSuggestions(snap)}
        </div>

        ${zoomBtn}
        <button type="button"
                class="icon-btn ${showBookmarksBar ? 'active' : ''}"
                id="toggle-bm-bar-btn"
                title="Toggle bookmarks bar (Ctrl+Shift+B)">
          ${ICONS.bookmarks}
        </button>
        <button type="button" class="icon-btn" id="open-history-btn"
                title="History (Ctrl+H)">${ICONS.history}</button>
        <button type="button" class="shield-pill" id="open-lists-btn"
                title="Lists & blocking rules">
          <span class="shield-dot ${dotClass}"></span>
          <span>Rules (${blockedCount})</span>
        </button>
        <button type="button" class="icon-btn" id="open-menu-btn"
                title="Browser menu">${ICONS.moreVert}</button>
      </div>
    `;
  }

  let bookmarksBarHtml = '';
  if (showBrowserBars && !compactMode && showBookmarksBar) {
    const bmChips = snap.bookmarks.length
      ? snap.bookmarks
            .map(
                (b) => `
                  <button type="button" class="bookmark-chip"
                          data-quick-url="${escapeHtml(b.url)}"
                          title="${escapeHtml(b.url)}">
                    <img src="${faviconUrl(b.url)}" alt="" />
                    <span>${escapeHtml(b.title || hostOf(b.url))}</span>
                  </button>
                `,
            )
            .join('')
      : '<span class="cell-subtitle" style="padding:0 8px">' +
          'No bookmarks yet — press Ctrl+D on any page to add one.</span>';
    bookmarksBarHtml = `<div class="bookmarks-bar">${bmChips}</div>`;
  }

  let findBarHtml = '';
  if (showBrowserBars && findOpen) {
    findBarHtml = `
      <form class="find-bar" id="find-form">
        <span class="omnibox-icon">${ICONS.search}</span>
        <input id="find-input" class="find-input" type="text"
               value="${escapeHtml(findQuery)}"
               placeholder="Find in page..." autocomplete="off" />
        <button type="button" class="icon-btn" id="find-prev-btn"
                title="Previous match">${ICONS.chevronUp}</button>
        <button type="button" class="icon-btn" id="find-next-btn"
                title="Next match">${ICONS.chevronDown}</button>
        <button type="button" class="icon-btn" id="find-close-btn"
                title="Close (Esc)">${ICONS.close}</button>
      </form>
    `;
  }

  return `
    <header class="browser-chrome">
      <div class="tab-strip">
        <div class="tabs-scroll">${tabHtml}</div>
        <button type="button" class="new-tab-btn" id="new-tab-btn"
                title="New tab (Ctrl+T)">${ICONS.plus}</button>
        <div class="tab-drag-spacer" id="window-drag-region"></div>
        <div class="win-controls">
          ${
      showBrowserBars
        ? `<button type="button" class="win-btn ${compactMode ? 'active' : ''}"
                   id="toggle-compact-btn"
                   title="${compactTitle}">
             ${ICONS.panelTop}
           </button>`
        : ''
  }
          <button type="button" class="win-btn" id="win-min-btn"
                  title="Minimize">${ICONS.minimize}</button>
          <button type="button" class="win-btn" id="win-max-btn"
                  title="Maximize">${ICONS.maximize}</button>
          <button type="button" class="win-btn close" id="win-close-btn"
                  title="Close">${ICONS.close}</button>
        </div>
      </div>
      ${navBarHtml}
      ${bookmarksBarHtml}
      ${findBarHtml}
    </header>
  `;
}

function renderBrowserViewport(snap: Snapshot): string {
  const active = getActiveTab();
  const blockedCount =
      snap.effective_blocked_web.length +
      snap.effective_enabled_elements.length;

  let inner = '';
  if (active.blockedUrl) {
    inner = `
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

    inner = `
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
            <span>
              ${modeText} · ${blockedCount} active rules · delay
              ${formatDelay(snap.delay_minutes)}
            </span>
          </div>
        </div>
      </div>
    `;
  }

  return `<main class="browser-viewport" id="browser-viewport">${inner}</main>`;
}

function renderBookmarksView(snap: Snapshot): string {
  const rows = snap.bookmarks.length
    ? snap.bookmarks
          .map(
              (b, idx) => `
                ${idx > 0 ? '<div class="cell-divider"></div>' : ''}
                <div class="cell">
                  <img class="service-favicon"
                       src="${faviconUrl(b.url)}" alt="" />
                  <button type="button" class="cell-body"
                          style="background:none;border:none;text-align:left;` +
                    `cursor:pointer;padding:0"
                          data-quick-url="${escapeHtml(b.url)}">
                    <div class="cell-title">
                      ${escapeHtml(b.title || hostOf(b.url))}
                    </div>
                    <div class="cell-subtitle">${escapeHtml(b.url)}</div>
                  </button>
                  <button type="button" class="icon-btn" title="Remove bookmark"
                          data-remove-bm="${escapeHtml(b.url)}">
                    ${ICONS.trash}
                  </button>
                </div>
              `,
          )
          .join('')
    : '<div class="cell"><span class="cell-subtitle">' +
        'No bookmarks saved yet. Press Ctrl+D on any page to add one.' +
        '</span></div>';

  return `
    <div class="ambient-backdrop">
      <div class="glass-scene">
        <div class="scene-column">
          <div class="large-title-row">
            <button type="button" class="icon-btn" data-view="web">
              ${ICONS.back}
            </button>
            <h1 class="large-title">Bookmarks</h1>
          </div>
          <div class="group-card">${rows}</div>
        </div>
      </div>
    </div>
  `;
}

function renderHistoryView(snap: Snapshot): string {
  const rows = snap.history.length
    ? snap.history
          .map(
              (url, idx) => `
                ${idx > 0 ? '<div class="cell-divider"></div>' : ''}
                <button type="button" class="cell clickable"
                        data-quick-url="${escapeHtml(url)}">
                  <img class="service-favicon"
                       src="${faviconUrl(url)}" alt="" />
                  <div class="cell-body">
                    <div class="cell-title">
                      ${escapeHtml(hostOf(url) || url)}
                    </div>
                    <div class="cell-subtitle">${escapeHtml(url)}</div>
                  </div>
                </button>
              `,
          )
          .join('')
    : '<div class="cell"><span class="cell-subtitle">' +
        'No browsing history yet.</span></div>';

  return `
    <div class="ambient-backdrop">
      <div class="glass-scene">
        <div class="scene-column">
          <div class="large-title-row">
            <button type="button" class="icon-btn" data-view="web">
              ${ICONS.back}
            </button>
            <h1 class="large-title">History</h1>
            ${
      snap.history.length
        ? `<button type="button" class="icon-btn" id="clear-history-btn"
                   title="Clear history">${ICONS.trash}</button>`
        : ''
  }
          </div>
          <div class="group-card">${rows}</div>
        </div>
      </div>
    </div>
  `;
}

function renderFloatingNav(): string {
  if (
    currentView === 'web' ||
    currentView === 'bookmarks' ||
    currentView === 'history' ||
    openedListId !== null
  ) {
    return '';
  }
  return `
    <div class="floating-nav-wrap">
      <nav class="glass-segmented-bar" aria-label="Main navigation">
        <button type="button" class="seg-tab" data-view="web">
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

// =============================================================================
// 2. Root Render & Event Wiring
// =============================================================================

function render(): void {
  const root = document.getElementById('app');
  if (!root || !snapshot) {
    return;
  }

  const ctx: BlockingViewContext = {
    snap: snapshot,
    appInfo,
    updateStatus,
    backendMode,
    elementCatalog,
    delayChoices,
    blocklistPresets,
    expandedGroups,
  };

  let mainBody = '';
  if (currentView === 'web') {
    mainBody = renderBrowserViewport(snapshot);
  } else if (currentView === 'bookmarks') {
    mainBody = renderBookmarksView(snapshot);
  } else if (currentView === 'history') {
    mainBody = renderHistoryView(snapshot);
  } else if (currentView === 'lists') {
    const opened = openedListId
      ? snapshot.rule_lists.find((l) => l.id === openedListId) ?? null
      : null;
    mainBody = opened
      ? renderListDetailScreen(opened, ctx)
      : renderListsScreen(ctx);
  } else {
    mainBody = renderGeneralScreen(ctx);
  }

  const active = getActiveTab();
  const topChrome = renderTopChrome(snapshot, currentView === 'web');

  root.innerHTML = `
    <div class="browser-shell">
      ${topChrome}
      ${mainBody}
    </div>
    ${renderFloatingNav()}
    ${
      renderSheet(sheet, ctx, {
        compactMode,
        showBookmarksBar,
        zoomPercent: Math.round(active.zoom * 100),
        activeUrl: active.url,
      })
  }
  `;

  bindEvents();
  observeBrowserViewport();
  void syncBrowserSurface();
}

function observeBrowserViewport(): void {
  viewportObserver?.disconnect();
  const el = document.getElementById('browser-viewport');
  if (!el) {
    return;
  }
  viewportObserver = new ResizeObserver(() => {
    const rect = getViewportRect();
    const tab = getActiveTab();
    if (
      currentView === 'web' &&
      sheet.kind === 'none' &&
      !omniboxEditing &&
      tab.url &&
      tab.blockedUrl === null &&
      rect
    ) {
      void api.browserResize(rect).catch(() => {});
    }
  });
  viewportObserver.observe(el);
}

function bindEvents(): void {
  // --- Frameless window drag & controls ---
  const dragRegion = document.getElementById('window-drag-region');
  if (dragRegion) {
    dragRegion.onmousedown = (e) => {
      if (e.button === 0 && e.detail === 1) {
        void api.windowStartDragging().catch(() => {});
      }
    };
    dragRegion.ondblclick = () => {
      void api.windowToggleMaximize().catch(() => {});
    };
  }

  const minBtn = document.getElementById('win-min-btn');
  if (minBtn) {
    minBtn.onclick = () => {
      void api.windowMinimize().catch(() => {});
    };
  }

  const maxBtn = document.getElementById('win-max-btn');
  if (maxBtn) {
    maxBtn.onclick = () => {
      void api.windowToggleMaximize().catch(() => {});
    };
  }

  const closeBtn = document.getElementById('win-close-btn');
  if (closeBtn) {
    closeBtn.onclick = () => {
      void api.windowClose().catch(() => {});
    };
  }

  const compactBtn = document.getElementById('toggle-compact-btn');
  if (compactBtn) {
    compactBtn.onclick = () => {
      compactMode = !compactMode;
      render();
    };
  }

  // --- Tabs & Browser Chrome ---
  document.querySelectorAll<HTMLElement>('[data-select-tab]').forEach((el) => {
    el.onclick = () => {
      const id = el.dataset.selectTab;
      if (!id) {
        return;
      }
      activeTabId = id;
      currentView = 'web';
      omniboxEditing = false;
      persistTabs();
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

  const homeBtn = document.getElementById('home-btn');
  if (homeBtn) {
    homeBtn.onclick = () => {
      const tab = getActiveTab();
      tab.url = '';
      tab.title = 'New Tab';
      tab.blockedUrl = null;
      tab.loaded = false;
      persistTabs();
      render();
    };
  }

  const omniboxInput =
      document.getElementById('omnibox-input') as HTMLInputElement | null;
  if (omniboxInput) {
    omniboxInput.onfocus = () => {
      if (!omniboxEditing) {
        omniboxEditing = true;
        omniboxDraft = getActiveTab().url;
        render();
        const next = document.getElementById(
            'omnibox-input',
        ) as HTMLInputElement | null;
        if (next) {
          next.focus();
          next.select();
        }
      }
    };
    omniboxInput.oninput = () => {
      omniboxDraft = omniboxInput.value;
      const panel = document.getElementById('suggestions-panel');
      if (snapshot) {
        const html = renderOmniboxSuggestions(snapshot);
        if (panel) {
          panel.outerHTML = html;
        } else if (html) {
          omniboxInput.closest('.omnibox-wrap')?.insertAdjacentHTML(
              'beforeend',
              html,
          );
        }
        bindSuggestionClicks();
      }
    };
    omniboxInput.onblur = () => {
      window.setTimeout(() => {
        if (omniboxEditing) {
          omniboxEditing = false;
          render();
        }
      }, 150);
    };
  }
  bindSuggestionClicks();

  const omniboxClearBtn = document.getElementById('omnibox-clear-btn');
  if (omniboxClearBtn) {
    omniboxClearBtn.onmousedown = (e) => {
      e.preventDefault();
      omniboxDraft = '';
      const input =
          document.getElementById('omnibox-input') as HTMLInputElement | null;
      if (input) {
        input.value = '';
        input.focus();
      }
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

  const toggleBmBtn = document.getElementById('toggle-bookmark-btn');
  if (toggleBmBtn && snapshot) {
    toggleBmBtn.onclick = async () => {
      const tab = getActiveTab();
      if (!tab.url) {
        return;
      }
      const exists = snapshot?.bookmarks.some((b) => b.url === tab.url);
      snapshot = exists
        ? await api.removeBookmark(tab.url)
        : await api.addBookmark(tab.url, tab.title);
      showToast(exists ? 'Bookmark removed' : 'Bookmarked');
      render();
    };
  }

  const quickBlockBtn = document.getElementById('quick-block-btn');
  if (quickBlockBtn) {
    quickBlockBtn.onclick = async () => {
      const tab = getActiveTab();
      const domain = hostOf(tab.url);
      if (!domain) {
        return;
      }
      snapshot = await api.blockWeb(domain);
      invalidateOpenTabs();
      tab.blockedUrl = tab.url;
      showToast(`Blocked ${domain}`);
      render();
    };
  }

  const zoomResetBtn = document.getElementById('zoom-reset-btn');
  if (zoomResetBtn) {
    zoomResetBtn.onclick = () => {
      adjustZoom('reset');
    };
  }

  const toggleBmBarBtn = document.getElementById('toggle-bm-bar-btn');
  if (toggleBmBarBtn) {
    toggleBmBarBtn.onclick = () => {
      showBookmarksBar = !showBookmarksBar;
      render();
    };
  }

  const openHistoryBtn = document.getElementById('open-history-btn');
  if (openHistoryBtn) {
    openHistoryBtn.onclick = () => {
      currentView = 'history';
      render();
    };
  }

  const openMenuBtn = document.getElementById('open-menu-btn');
  if (openMenuBtn) {
    openMenuBtn.onclick = () => {
      sheet = {kind: 'browser-menu'};
      render();
    };
  }

  const findForm = document.getElementById('find-form');
  const findInput =
      document.getElementById('find-input') as HTMLInputElement | null;
  if (findInput) {
    findInput.oninput = () => {
      findQuery = findInput.value;
      if (findQuery) {
        void api.browserFind(activeTabId, findQuery, false).catch(() => {});
      }
    };
  }
  if (findForm) {
    findForm.onsubmit = (e) => {
      e.preventDefault();
      if (findQuery) {
        void api.browserFind(activeTabId, findQuery, false).catch(() => {});
      }
    };
  }

  const findPrevBtn = document.getElementById('find-prev-btn');
  if (findPrevBtn) {
    findPrevBtn.onclick = () => {
      if (findQuery) {
        void api.browserFind(activeTabId, findQuery, true).catch(() => {});
      }
    };
  }

  const findNextBtn = document.getElementById('find-next-btn');
  if (findNextBtn) {
    findNextBtn.onclick = () => {
      if (findQuery) {
        void api.browserFind(activeTabId, findQuery, false).catch(() => {});
      }
    };
  }

  const findCloseBtn = document.getElementById('find-close-btn');
  if (findCloseBtn) {
    findCloseBtn.onclick = () => {
      findOpen = false;
      render();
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
      .querySelectorAll<HTMLElement>('[data-quick-url]')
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
      persistTabs();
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

  // --- Bookmarks & History overlay actions ---
  document
      .querySelectorAll<HTMLButtonElement>('[data-remove-bm]')
      .forEach((btn) => {
        btn.onclick = async () => {
          const url = btn.dataset.removeBm;
          if (!url) {
            return;
          }
          snapshot = await api.removeBookmark(url);
          render();
        };
      });

  const clearHistoryBtn = document.getElementById('clear-history-btn');
  if (clearHistoryBtn) {
    clearHistoryBtn.onclick = async () => {
      snapshot = await api.clearHistory();
      showToast('History cleared');
      render();
    };
  }

  // --- View switcher (floating bar & back buttons) ---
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
      sheet = {
        kind: 'new-list',
        importMode: false,
        name: '',
        url: '',
        busy: false,
        error: null,
      };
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

  const renameListBtn = document.getElementById('rename-list-btn');
  if (renameListBtn && openedListId && snapshot) {
    const list = snapshot.rule_lists.find((l) => l.id === openedListId);
    if (list) {
      renameListBtn.onclick = () => {
        sheet = {kind: 'rename-list', listId: list.id, name: list.name};
        render();
      };
    }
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
  if (scheduleBtn && openedListId && snapshot) {
    const lid = openedListId;
    const win = snapshot.windows[`list:${lid}`];
    const quota = snapshot.quotas[`list:${lid}`];
    scheduleBtn.onclick = () => {
      sheet = {
        kind: 'list-schedule',
        listId: lid,
        startHour: Math.floor((win?.start_min ?? 480) / 60),
        endHour: Math.floor((win?.end_min ?? 1320) / 60) || 24,
        quotaText: quota !== undefined ? String(quota) : '',
      };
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
          invalidateOpenTabs();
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
          invalidateOpenTabs();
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

  document
      .querySelectorAll<HTMLButtonElement>('[data-delete-facet]')
      .forEach((btn) => {
        btn.onclick = async () => {
          const facet = btn.dataset.deleteFacet;
          if (!facet || !snapshot) {
            return;
          }
          if (facet.startsWith('app:')) {
            await api.unblockApp(facet.slice(4));
          } else if (facet.startsWith('web:')) {
            const pattern = facet.slice(4);
            if (snapshot.user_rules.includes(pattern)) {
              await api.deleteUserRule(pattern);
            } else {
              await api.unblockWeb(pattern);
            }
          } else if (facet.startsWith('elem:')) {
            await api.disableElement(facet.slice(5));
          }
          snapshot = await api.unassignFacet(facet);
          invalidateOpenTabs();
          render();
        };
      });

  document
      .querySelectorAll<HTMLButtonElement>('[data-schedule-facet]')
      .forEach((btn) => {
        btn.onclick = () => {
          const key = btn.dataset.scheduleFacet;
          const title = btn.dataset.scheduleTitle ?? key;
          if (!key || !snapshot) {
            return;
          }
          const win = snapshot.windows[key];
          const quota = snapshot.quotas[key];
          sheet = {
            kind: 'rule-schedule',
            key,
            title: title ?? key,
            startHour: Math.floor((win?.start_min ?? 480) / 60),
            endHour: Math.floor((win?.end_min ?? 1320) / 60) || 24,
            quotaText: quota !== undefined ? String(quota) : '',
          };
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

  const checkUpdatesBtn = document.getElementById('check-updates-btn');
  if (checkUpdatesBtn) {
    checkUpdatesBtn.onclick = async () => {
      updateStatus = 'Checking GitHub Releases…';
      render();
      try {
        updateStatus = await api.checkForUpdates();
      } catch (err) {
        updateStatus = `Update check failed: ${String(err)}`;
      }
      showToast(updateStatus);
      render();
    };
  }

  // --- Modal Sheets ---
  bindSheetEvents();
}

function bindSuggestionClicks(): void {
  document
      .querySelectorAll<HTMLButtonElement>('[data-pick-suggestion]')
      .forEach((btn) => {
        btn.onmousedown = (e) => {
          e.preventDefault();
          const val = btn.dataset.pickSuggestion;
          if (val) {
            void navigateActiveTab(val);
          }
        };
      });
}

function bindSheetEvents(): void {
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

  // Browser overflow menu actions
  document
      .querySelectorAll<HTMLButtonElement>('[data-menu-action]')
      .forEach((btn) => {
        btn.onclick = async () => {
          const action = btn.dataset.menuAction;
          if (!action) {
            return;
          }
          if (action === 'zoom-in') {
            adjustZoom(0.1);
            return;
          }
          if (action === 'zoom-out') {
            adjustZoom(-0.1);
            return;
          }
          if (action === 'zoom-reset') {
            adjustZoom('reset');
            return;
          }
          sheet = {kind: 'none'};
          if (action === 'new-tab') {
            createNewTab();
          } else if (action === 'bookmarks') {
            currentView = 'bookmarks';
            render();
          } else if (action === 'history') {
            currentView = 'history';
            render();
          } else if (action === 'toggle-bookmarks-bar') {
            showBookmarksBar = !showBookmarksBar;
            render();
          } else if (action === 'toggle-compact') {
            compactMode = !compactMode;
            render();
          } else if (action === 'find') {
            findOpen = true;
            render();
            const fi = document.getElementById(
                'find-input',
            ) as HTMLInputElement | null;
            fi?.focus();
          } else if (action === 'copy-url') {
            const url = getActiveTab().url;
            if (url) {
              await navigator.clipboard.writeText(url).catch(() => {});
              showToast('Address copied');
            }
            render();
          } else if (action === 'block-current') {
            const tab = getActiveTab();
            const domain = hostOf(tab.url);
            if (domain) {
              snapshot = await api.blockWeb(domain);
              invalidateOpenTabs();
              tab.blockedUrl = tab.url;
              showToast(`Blocked ${domain}`);
            }
            render();
          }
        };
      });

  // New list / Import blocklist sheet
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

  const switchImportBtn = document.getElementById('sheet-switch-import-btn');
  if (switchImportBtn && sheet.kind === 'new-list') {
    const input =
        document.getElementById('sheet-list-name') as HTMLInputElement | null;
    switchImportBtn.onclick = () => {
      sheet = {
        kind: 'new-list',
        importMode: true,
        name: input?.value ?? '',
        url: '',
        busy: false,
        error: null,
      };
      render();
    };
  }

  document
      .querySelectorAll<HTMLButtonElement>('[data-pick-preset-url]')
      .forEach((btn) => {
        btn.onclick = () => {
          if (sheet.kind !== 'new-list') {
            return;
          }
          const nameInput = document.getElementById(
              'sheet-list-name',
          ) as HTMLInputElement | null;
          const label = btn.dataset.pickPresetLabel ?? '';
          const url = btn.dataset.pickPresetUrl ?? '';
          sheet = {
            ...sheet,
            name: nameInput?.value.trim() || label,
            url,
            error: null,
          };
          render();
        };
      });

  const importListForm = document.getElementById('sheet-import-list-form');
  if (importListForm && sheet.kind === 'new-list') {
    importListForm.onsubmit = async (e) => {
      e.preventDefault();
      const nameEl =
          document.getElementById('sheet-list-name') as HTMLInputElement | null;
      const urlEl = document.getElementById(
          'sheet-import-url',
      ) as HTMLInputElement | null;
      const name = nameEl?.value.trim() ?? '';
      const url = urlEl?.value.trim() ?? '';
      if (!url) {
        return;
      }
      sheet = {
        kind: 'new-list',
        importMode: true,
        name,
        url,
        busy: true,
        error: null,
      };
      render();
      try {
        snapshot = await api.importBlocklistUrl(name || 'Imported list', url);
        invalidateOpenTabs();
        sheet = {kind: 'none'};
        showToast('Blocklist imported');
        render();
      } catch (err) {
        sheet = {
          kind: 'new-list',
          importMode: true,
          name,
          url,
          busy: false,
          error: String(err),
        };
        render();
      }
    };
  }

  // Rename list sheet
  const renameListForm = document.getElementById('sheet-rename-list-form');
  if (renameListForm && sheet.kind === 'rename-list') {
    const lid = sheet.listId;
    renameListForm.onsubmit = async (e) => {
      e.preventDefault();
      const input = document.getElementById(
          'sheet-rename-input',
      ) as HTMLInputElement | null;
      const name = input?.value.trim();
      if (!name) {
        return;
      }
      snapshot = await api.renameList(lid, name);
      sheet = {kind: 'none'};
      render();
    };
  }

  // Add rule / service picker
  const serviceSearch = document.getElementById(
      'sheet-service-search',
  ) as HTMLInputElement | null;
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
      const input = document.getElementById(
          'sheet-custom-url',
      ) as HTMLInputElement | null;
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
      const input = document.getElementById(
          'sheet-custom-app',
      ) as HTMLInputElement | null;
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

  // Schedule steppers & save (both per-rule and per-list)
  document
      .querySelectorAll<HTMLButtonElement>('[data-step-hour]')
      .forEach((btn) => {
        btn.onclick = () => {
          if (
            sheet.kind !== 'rule-schedule' &&
            sheet.kind !== 'list-schedule'
          ) {
            return;
          }
          const spec = btn.dataset.stepHour ?? '';
          const [which, deltaStr] = spec.split(':');
          const delta = Number(deltaStr);
          const qInput = document.getElementById(
              'sheet-quota-input',
          ) as HTMLInputElement | null;
          const quotaText = qInput?.value ?? sheet.quotaText;
          if (which === 'start') {
            sheet = {
              ...sheet,
              startHour: Math.max(0, Math.min(23, sheet.startHour + delta)),
              quotaText,
            };
          } else {
            sheet = {
              ...sheet,
              endHour: Math.max(1, Math.min(24, sheet.endHour + delta)),
              quotaText,
            };
          }
          render();
        };
      });

  const clearSchedBtn = document.getElementById('sheet-clear-schedule-btn');
  if (
    clearSchedBtn &&
    (sheet.kind === 'rule-schedule' || sheet.kind === 'list-schedule')
  ) {
    const targetKey =
        sheet.kind === 'rule-schedule' ? sheet.key : `list:${sheet.listId}`;
    clearSchedBtn.onclick = async () => {
      await api.requestWindow(targetKey, null);
      snapshot = await api.requestQuota(targetKey, null);
      invalidateOpenTabs();
      sheet = {kind: 'none'};
      render();
    };
  }

  const saveSchedBtn = document.getElementById('sheet-save-schedule-btn');
  if (
    saveSchedBtn &&
    (sheet.kind === 'rule-schedule' || sheet.kind === 'list-schedule')
  ) {
    const currentSheet = sheet;
    const targetKey =
        currentSheet.kind === 'rule-schedule'
          ? currentSheet.key
          : `list:${currentSheet.listId}`;
    saveSchedBtn.onclick = async () => {
      const qInput = document.getElementById(
          'sheet-quota-input',
      ) as HTMLInputElement | null;
      const qRaw = qInput?.value.trim() ?? '';
      const minutes = qRaw ? Number(qRaw) : null;
      await api.requestWindow(targetKey, {
        start_min: currentSheet.startHour * 60,
        end_min: (currentSheet.endHour % 24) * 60,
      });
      snapshot = await api.requestQuota(targetKey, minutes);
      invalidateOpenTabs();
      sheet = {kind: 'none'};
      render();
    };
  }

  // Per-list reflection delay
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

// =============================================================================
// 3. Global Keyboard Shortcuts & Live Quota Ticker
// =============================================================================

function bindGlobalShortcuts(): void {
  window.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();

    if (mod && key === 't') {
      e.preventDefault();
      createNewTab();
    } else if (mod && key === 'w') {
      e.preventDefault();
      void closeTab(activeTabId);
    } else if (mod && key === 'l') {
      e.preventDefault();
      currentView = 'web';
      compactMode = false;
      omniboxEditing = true;
      omniboxDraft = getActiveTab().url;
      render();
      const input =
          document.getElementById('omnibox-input') as HTMLInputElement | null;
      if (input) {
        input.focus();
        input.select();
      }
    } else if ((mod && key === 'r') || e.key === 'F5') {
      if (currentView === 'web') {
        e.preventDefault();
        const tab = getActiveTab();
        if (tab.url) {
          void navigateActiveTab(tab.url);
        }
      }
    } else if (mod && key === 'f') {
      if (currentView === 'web' && getActiveTab().url) {
        e.preventDefault();
        findOpen = true;
        render();
        const fi =
            document.getElementById('find-input') as HTMLInputElement | null;
        fi?.focus();
      }
    } else if (mod && key === 'h') {
      e.preventDefault();
      currentView = currentView === 'history' ? 'web' : 'history';
      render();
    } else if (mod && key === 'd') {
      const tab = getActiveTab();
      if (currentView === 'web' && tab.url && snapshot) {
        e.preventDefault();
        const exists = snapshot.bookmarks.some((b) => b.url === tab.url);
        void (exists
          ? api.removeBookmark(tab.url)
          : api.addBookmark(tab.url, tab.title)
        ).then((s) => {
          snapshot = s;
          showToast(exists ? 'Bookmark removed' : 'Bookmarked');
          render();
        });
      }
    } else if (mod && e.shiftKey && key === 'b') {
      e.preventDefault();
      showBookmarksBar = !showBookmarksBar;
      render();
    } else if (mod && (e.key === '+' || e.key === '=')) {
      e.preventDefault();
      adjustZoom(0.1);
    } else if (mod && e.key === '-') {
      e.preventDefault();
      adjustZoom(-0.1);
    } else if (mod && e.key === '0') {
      e.preventDefault();
      adjustZoom('reset');
    } else if (e.altKey && e.key === 'ArrowLeft' && currentView === 'web') {
      e.preventDefault();
      void api.browserNavAction(activeTabId, 'back');
    } else if (e.altKey && e.key === 'ArrowRight' && currentView === 'web') {
      e.preventDefault();
      void api.browserNavAction(activeTabId, 'forward');
    } else if (e.key === 'Escape') {
      if (sheet.kind !== 'none') {
        sheet = {kind: 'none'};
        render();
      } else if (findOpen) {
        findOpen = false;
        render();
      } else if (omniboxEditing) {
        omniboxEditing = false;
        render();
      }
    }
  });
}

async function init(): Promise<void> {
  [
    appInfo,
    backendMode,
    snapshot,
    elementCatalog,
    delayChoices,
    blocklistPresets,
  ] = await Promise.all([
    api
        .getAppInfo()
        .catch((): AppInfo => ({app_version: '0.3.1', core_version: '0.1.0'})),
    api.getBackendMode().catch((): BackendMode => 'local'),
    api.getSnapshot(),
    api.getElementCatalog(),
    api.getDelayChoices(),
    api.getBlocklistPresets(),
  ]);

  // Restore saved tabs if any exist in the core store (Android parity).
  if (snapshot.saved_tabs.length > 0) {
    tabs.length = 0;
    for (const url of snapshot.saved_tabs) {
      tabs.push({
        id: String(nextTabCounter++),
        url,
        title: url ? hostOf(url) || url : 'New Tab',
        blockedUrl: null,
        loaded: false,
        zoom: 1,
      });
    }
    const idx = Math.min(snapshot.saved_tab_index, tabs.length - 1);
    activeTabId = tabs[Math.max(0, idx)].id;
  }

  await api.onBlockedNav(({tab_id, url}) => {
    const tab = tabs.find((t) => t.id === tab_id);
    if (tab) {
      tab.blockedUrl = url;
      tab.loaded = false;
      render();
    }
  });

  await api.onUrlChanged(({tab_id, url}) => {
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      return;
    }
    const tab = tabs.find((t) => t.id === tab_id);
    if (!tab) {
      return;
    }
    tab.url = url;
    if (!tab.title || tab.title === 'New Tab' || tab.title === 'about:blank') {
      tab.title = hostOf(url) || url;
    }
    tab.blockedUrl = null;
    persistTabs();
    const titleEl = document.querySelector<HTMLElement>(
        `[data-select-tab="${tab_id}"] .tab-title`,
    );
    if (titleEl) {
      titleEl.textContent = tab.title;
    }
    if (tab.id === activeTabId && currentView === 'web' && !omniboxEditing) {
      const input =
          document.getElementById('omnibox-input') as HTMLInputElement | null;
      if (input && document.activeElement !== input) {
        input.value = url;
      }
    }
  });

  await api.onTitleChanged(({tab_id, title}) => {
    const tab = tabs.find((t) => t.id === tab_id);
    if (!tab || !title || title === 'about:blank') {
      return;
    }
    tab.title = title;
    const titleEl = document.querySelector<HTMLElement>(
        `[data-select-tab="${tab_id}"] .tab-title`,
    );
    if (titleEl) {
      titleEl.textContent = title;
    }
  });

  window.addEventListener('resize', () => {
    void syncBrowserSurface();
  });

  bindGlobalShortcuts();

  // Live 1-second quota metering while browsing (Android BrowserScreen parity).
  setInterval(() => {
    const tab = getActiveTab();
    if (
      currentView !== 'web' ||
      sheet.kind !== 'none' ||
      !tab.url ||
      tab.blockedUrl !== null ||
      document.hidden
    ) {
      return;
    }
    void api
        .tickUsage(tab.url, 1)
        .then((res) => {
          if (res.url_now_blocked) {
            tab.blockedUrl = tab.url;
            tab.loaded = false;
            void refreshSnapshot();
          } else if (res.newly_hidden_elements.length > 0) {
            void navigateActiveTab(tab.url);
          }
        })
        .catch(() => {});
  }, QUOTA_TICK_MS);

  // Periodic snapshot refresh on Lists/General screens for live countdowns.
  setInterval(() => {
    if (currentView !== 'web' && sheet.kind === 'none') {
      void refreshSnapshot();
    }
  }, REFRESH_INTERVAL_MS);

  render();
}

void init();

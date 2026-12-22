/**
 * @fileoverview Central reactive StoreController driving the Lit Chrome WebUI.
 *
 * Implements a unidirectional data flow:
 *   1. Components invoke semantic action methods on `StoreController`.
 *   2. `StoreController` updates tab/UI state or calls `HostBridge`.
 *   3. Subscribers (`Lit` root shell) re-render surgically on the next microtask,
 *      eliminating full-DOM teardown, scroll resets, and favicon flicker.
 */

import type {HostBridge, NativeTabEvent} from '../bridge/host_bridge.ts';
import type {
  BrowserTab,
  CoreMeta,
  FocusSubTab,
  HostInfo,
  InstalledApp,
  ModalDialogState,
  OmniboxSuggestion,
  ServiceDef,
  SettingsSection,
  SidePanelSection,
  Snapshot,
  WindowRule,
} from '../model/types.ts';
import {hasAnyPendingAction} from '../utils/format.ts';
import {
  defaultTitleForUrl,
  displayOmniboxUrl,
  hostOf,
  isHttpUrl,
  looksLikeUrl,
  matchesDomain,
  NEW_TAB_URL,
  normalizeOmniboxInput,
  parseInternalPage,
  SETTINGS_URL,
} from '../utils/url.ts';

/** Interface exposed by `<tst-app>` to drive inline Electron `<webview>` tags. */
export interface InlineWebviewDriver {
  navigate(tabId: string, url: string): void;
  navAction(tabId: string, action: 'back' | 'forward' | 'reload' | 'stop'): void;
  setZoom(tabId: string, factor: number): void;
  setDesktopMode(tabId: string, desktopMode: boolean): void;
  findInPage(tabId: string, query: string, forward: boolean): void;
  clearFind(tabId: string): void;
  reloadMatchingDomains(domains: readonly string[] | 'all'): void;
}

export type StateListener = () => void;

export class StoreController {
  readonly bridge: HostBridge;

  hostInfo: HostInfo = {
    platform: 'desktop',
    inlineWebview: true,
    appVersion: '0.3.2',
    coreVersion: '0.1.0',
    isDev: false,
    devSystemDaemon: false,
    enforcementActive: true,
    enforcementSummary: '',
    webviewPartition: 'persist:tst-chromium',
  };

  meta: CoreMeta = {
    core_version: '0.1.0',
    element_catalog: [],
    delay_choices: [0, 5, 10, 20, 30, 60, 120, 360, 720, 1440],
    blocklist_presets: [],
  };

  snapshot: Snapshot | null = null;
  installedApps: readonly InstalledApp[] = [];

  tabs: BrowserTab[] = [];
  activeTabId = '';
  private nextTabId = 1;
  private readonly closedTabUrls: string[] = [];

  // Chrome Omnibox state
  omniboxFocused = false;
  omniboxDraft = '';
  omniboxSuggestions: readonly OmniboxSuggestion[] = [];
  omniboxSelectedIndex = 0;
  private suggestionSeq = 0;

  // Chrome Popovers, Side Panel & Dialogs
  sitePopoverOpen = false;
  appMenuOpen = false;
  sidePanelOpen = false;
  sidePanelSection: SidePanelSection = 'focus';
  focusSubTab: FocusSubTab = 'lists';
  openedListId: string | null = null;
  focusSearchQuery = '';
  expandedServiceIds = new Set<string>();

  // Chrome Mobile Tab Grid
  mobileTabsOpen = false;

  // Chrome Find-in-page bar
  findBarOpen = false;
  findQuery = '';
  findMatchInfo: {readonly active: number; readonly total: number} | null =
    null;

  // Chrome `tst://settings` state
  settingsSection: SettingsSection = 'commitment';
  settingsSearchQuery = '';
  updateStatus = '';

  // Modal dialog & ephemeral feedback
  dialog: ModalDialogState = {kind: 'none'};
  hoverUrl = '';
  toastMessage = '';
  nowMs = Date.now();

  private inlineDriver: InlineWebviewDriver | null = null;
  private readonly listeners = new Set<StateListener>();
  private notifyScheduled = false;
  private toastTimer: number | null = null;
  private unlistenHost: (() => void) | null = null;

  constructor(bridge: HostBridge) {
    this.bridge = bridge;
  }

  attachInlineDriver(driver: InlineWebviewDriver | null): void {
    this.inlineDriver = driver;
  }

  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    this.syncAndroidOverlayBounds();
    if (this.notifyScheduled) {
      return;
    }
    this.notifyScheduled = true;
    queueMicrotask(() => {
      this.notifyScheduled = false;
      for (const listener of this.listeners) {
        listener();
      }
    });
  }

  async init(): Promise<void> {
    const [hostInfo, meta, snapshot, installedApps] = await Promise.all([
      this.bridge.getHostInfo(),
      this.bridge.getMeta(),
      this.bridge.getSnapshot(),
      this.bridge.getInstalledApps().catch((): InstalledApp[] => []),
    ]);

    this.hostInfo = hostInfo;
    this.meta = meta;
    this.snapshot = snapshot;
    this.installedApps = installedApps;

    this.unlistenHost = this.bridge.subscribe({
      onTabEvent: (ev) => this.applyNativeTabEvent(ev),
      onNewTabRequested: (url) => {
        if (url) {
          void this.openTab(url, true);
        }
      },
      onDownloadStarted: (_url, name) => {
        this.showToast(`Downloading ${name}`);
        void this.refreshSnapshot();
      },
      onCosmeticScriptUpdated: () => {},
      onSnapshotPushed: (snap) => {
        this.snapshot = snap;
        this.notify();
      },
    });

    // Restore persisted tabs or open a crisp `tst://newtab`.
    const initialUrls =
      snapshot.saved_tabs.length > 0 ? snapshot.saved_tabs : [NEW_TAB_URL];
    this.tabs = initialUrls.map((rawUrl) => {
      const url = rawUrl || NEW_TAB_URL;
      return this.makeTabRecord(url, hostInfo.platform === 'desktop');
    });
    const clampedIdx = Math.max(
      0,
      Math.min(snapshot.saved_tab_index, this.tabs.length - 1),
    );
    this.activeTabId = this.tabs[clampedIdx]?.id ?? this.tabs[0].id;
    this.omniboxDraft = displayOmniboxUrl(this.activeTab.url);

    // Boot native tabs on Android.
    if (!this.hostInfo.inlineWebview) {
      for (const t of this.tabs) {
        if (isHttpUrl(t.url)) {
          this.bridge.nativeTabOpen(t.id, t.url);
        }
      }
      this.syncAndroidActiveTab();
    }

    window.__tstHandleSystemBack = () => this.handleSystemBack();

    // 1-second quota & live countdown ticker.
    window.setInterval(() => {
      this.onSecondTick();
    }, 1000);

    this.notify();
  }

  dispose(): void {
    this.unlistenHost?.();
  }

  get activeTab(): BrowserTab {
    return (
      this.tabs.find((t) => t.id === this.activeTabId) ??
      this.tabs[0] ??
      this.makeTabRecord(NEW_TAB_URL, true)
    );
  }

  get isDevSandbox(): boolean {
    return this.hostInfo.isDev && !this.hostInfo.devSystemDaemon;
  }

  showToast(msg: string): void {
    this.toastMessage = msg;
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
    }
    this.toastTimer = window.setTimeout(() => {
      this.toastMessage = '';
      this.notify();
    }, 2600);
    this.notify();
  }

  // ---------------------------------------------------------------------------
  // Tab & Navigation Operations
  // ---------------------------------------------------------------------------

  private makeTabRecord(url: string, desktopDefault: boolean): BrowserTab {
    const id = String(this.nextTabId++);
    return {
      id,
      url,
      title: defaultTitleForUrl(url),
      loading: isHttpUrl(url),
      progress: isHttpUrl(url) ? 15 : 100,
      canGoBack: false,
      canGoForward: false,
      blockedUrl: null,
      zoom: 1,
      desktopMode: desktopDefault,
      internalHistory: [url],
      internalIndex: 0,
    };
  }

  private updateTab(
    tabId: string,
    patch: Partial<BrowserTab> | ((prev: BrowserTab) => BrowserTab),
  ): void {
    const idx = this.tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) {
      return;
    }
    const prev = this.tabs[idx];
    const next = typeof patch === 'function' ? patch(prev) : {...prev, ...patch};
    this.tabs = [
      ...this.tabs.slice(0, idx),
      next,
      ...this.tabs.slice(idx + 1),
    ];
  }

  private persistTabs(): void {
    const urls = this.tabs.map((t) => t.url || NEW_TAB_URL);
    const current = Math.max(
      0,
      this.tabs.findIndex((t) => t.id === this.activeTabId),
    );
    void this.bridge
      .saveTabs(urls, current)
      .then((snap) => {
        this.snapshot = snap;
      })
      .catch(() => {});
  }

  async openTab(rawUrl = NEW_TAB_URL, activate = true): Promise<void> {
    const url = normalizeOmniboxInput(rawUrl);
    const tab = this.makeTabRecord(url, this.hostInfo.platform === 'desktop');
    this.tabs = [...this.tabs, tab];
    if (activate) {
      this.activeTabId = tab.id;
      this.mobileTabsOpen = false;
      this.closeTransientMenus();
      this.omniboxDraft = displayOmniboxUrl(url);
    }
    this.persistTabs();
    this.notify();

    if (isHttpUrl(url)) {
      const blocked = await this.bridge.checkUrlBlocked(url).catch(() => false);
      if (blocked) {
        this.updateTab(tab.id, {
          blockedUrl: url,
          loading: false,
          progress: 100,
        });
        this.syncAndroidActiveTab();
        this.notify();
        return;
      }
      if (!this.hostInfo.inlineWebview) {
        this.bridge.nativeTabOpen(tab.id, url);
        if (activate) {
          this.syncAndroidActiveTab();
        }
      }
    } else {
      this.syncAndroidActiveTab();
    }
  }

  selectTab(tabId: string): void {
    if (!this.tabs.some((t) => t.id === tabId)) {
      return;
    }
    this.activeTabId = tabId;
    this.mobileTabsOpen = false;
    this.closeTransientMenus();
    this.hoverUrl = '';
    this.findMatchInfo = null;
    this.omniboxDraft = displayOmniboxUrl(this.activeTab.url);
    this.persistTabs();
    this.syncAndroidActiveTab();
    this.notify();
  }

  closeTab(tabId: string): void {
    const idx = this.tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) {
      return;
    }
    const closing = this.tabs[idx];
    if (isHttpUrl(closing.url)) {
      this.closedTabUrls.push(closing.url);
      if (this.closedTabUrls.length > 20) {
        this.closedTabUrls.shift();
      }
    }
    if (!this.hostInfo.inlineWebview) {
      this.bridge.nativeTabClose(tabId);
    }

    const remaining = this.tabs.filter((t) => t.id !== tabId);
    if (remaining.length === 0) {
      this.tabs = [];
      void this.openTab(NEW_TAB_URL, true);
      return;
    }
    this.tabs = remaining;
    if (this.activeTabId === tabId) {
      const nextIdx = Math.min(idx, remaining.length - 1);
      this.activeTabId = remaining[nextIdx].id;
      this.omniboxDraft = displayOmniboxUrl(this.activeTab.url);
    }
    this.persistTabs();
    this.syncAndroidActiveTab();
    this.notify();
  }

  reopenClosedTab(): void {
    const last = this.closedTabUrls.pop();
    if (last) {
      void this.openTab(last, true);
    }
  }

  cycleTab(delta: 1 | -1): void {
    if (this.tabs.length <= 1) {
      return;
    }
    const idx = this.tabs.findIndex((t) => t.id === this.activeTabId);
    const next = (idx + delta + this.tabs.length) % this.tabs.length;
    this.selectTab(this.tabs[next].id);
  }

  async navigateActiveTab(rawInput: string): Promise<void> {
    const url = normalizeOmniboxInput(rawInput);
    const tab = this.activeTab;
    this.closeTransientMenus();
    this.omniboxFocused = false;
    this.omniboxSuggestions = [];
    this.omniboxDraft = displayOmniboxUrl(url);

    // Push into tab-level internal history stack when moving between `tst://` and `https://`.
    const trimmedStack = tab.internalHistory.slice(0, tab.internalIndex + 1);
    if (trimmedStack[trimmedStack.length - 1] !== url) {
      trimmedStack.push(url);
    }
    const nextIndex = trimmedStack.length - 1;

    if (parseInternalPage(url) !== null) {
      this.updateTab(tab.id, {
        url,
        title: defaultTitleForUrl(url),
        loading: false,
        progress: 100,
        blockedUrl: null,
        internalHistory: trimmedStack,
        internalIndex: nextIndex,
      });
      this.persistTabs();
      this.syncAndroidActiveTab();
      this.notify();
      return;
    }

    const blocked = await this.bridge.checkUrlBlocked(url).catch(() => false);
    this.updateTab(tab.id, {
      url,
      title: defaultTitleForUrl(url),
      loading: !blocked,
      progress: blocked ? 100 : 15,
      blockedUrl: blocked ? url : null,
      internalHistory: trimmedStack,
      internalIndex: nextIndex,
    });
    this.persistTabs();
    this.notify();

    if (blocked) {
      this.syncAndroidActiveTab();
      return;
    }

    if (this.hostInfo.inlineWebview) {
      this.inlineDriver?.navigate(tab.id, url);
    } else {
      this.bridge.nativeTabOpen(tab.id, url);
      this.syncAndroidActiveTab();
    }
  }

  openSettingsTab(section: SettingsSection = 'commitment'): void {
    this.settingsSection = section;
    this.closeTransientMenus();
    const existing = this.tabs.find(
      (t) => parseInternalPage(t.url) === 'settings',
    );
    if (existing) {
      this.selectTab(existing.id);
      return;
    }
    if (parseInternalPage(this.activeTab.url) === 'newtab') {
      void this.navigateActiveTab(SETTINGS_URL);
      return;
    }
    void this.openTab(SETTINGS_URL, true);
  }

  goBack(): void {
    const tab = this.activeTab;
    if (tab.blockedUrl !== null) {
      this.leaveBlockedPage();
      return;
    }
    if (parseInternalPage(tab.url) === null && tab.canGoBack) {
      if (this.hostInfo.inlineWebview) {
        this.inlineDriver?.navAction(tab.id, 'back');
      } else {
        this.bridge.nativeTabNav(tab.id, 'back');
      }
      return;
    }
    if (tab.internalIndex > 0) {
      const targetIndex = tab.internalIndex - 1;
      const targetUrl = tab.internalHistory[targetIndex];
      this.updateTab(tab.id, {internalIndex: targetIndex});
      void this.restoreTabHistoryEntry(tab.id, targetUrl);
    }
  }

  goForward(): void {
    const tab = this.activeTab;
    if (parseInternalPage(tab.url) === null && tab.canGoForward) {
      if (this.hostInfo.inlineWebview) {
        this.inlineDriver?.navAction(tab.id, 'forward');
      } else {
        this.bridge.nativeTabNav(tab.id, 'forward');
      }
      return;
    }
    if (tab.internalIndex < tab.internalHistory.length - 1) {
      const targetIndex = tab.internalIndex + 1;
      const targetUrl = tab.internalHistory[targetIndex];
      this.updateTab(tab.id, {internalIndex: targetIndex});
      void this.restoreTabHistoryEntry(tab.id, targetUrl);
    }
  }

  private async restoreTabHistoryEntry(
    tabId: string,
    targetUrl: string,
  ): Promise<void> {
    this.omniboxDraft = displayOmniboxUrl(targetUrl);
    if (parseInternalPage(targetUrl) !== null) {
      this.updateTab(tabId, {
        url: targetUrl,
        title: defaultTitleForUrl(targetUrl),
        loading: false,
        progress: 100,
        blockedUrl: null,
      });
      this.syncAndroidActiveTab();
      this.notify();
      return;
    }
    const blocked = await this.bridge
      .checkUrlBlocked(targetUrl)
      .catch(() => false);
    this.updateTab(tabId, {
      url: targetUrl,
      title: defaultTitleForUrl(targetUrl),
      loading: !blocked,
      progress: blocked ? 100 : 20,
      blockedUrl: blocked ? targetUrl : null,
    });
    if (!blocked) {
      if (this.hostInfo.inlineWebview) {
        this.inlineDriver?.navigate(tabId, targetUrl);
      } else {
        this.bridge.nativeTabOpen(tabId, targetUrl);
      }
    }
    this.syncAndroidActiveTab();
    this.notify();
  }

  reloadOrStop(): void {
    const tab = this.activeTab;
    if (parseInternalPage(tab.url) !== null) {
      void this.refreshSnapshot();
      return;
    }
    const action = tab.loading ? 'stop' : 'reload';
    if (this.hostInfo.inlineWebview) {
      this.inlineDriver?.navAction(tab.id, action);
    } else {
      this.bridge.nativeTabNav(tab.id, action);
    }
  }

  leaveBlockedPage(): void {
    const tab = this.activeTab;
    if (tab.canGoBack) {
      this.updateTab(tab.id, {blockedUrl: null});
      this.syncAndroidActiveTab();
      if (this.hostInfo.inlineWebview) {
        this.inlineDriver?.navAction(tab.id, 'back');
      } else {
        this.bridge.nativeTabNav(tab.id, 'back');
      }
      this.notify();
      return;
    }
    void this.navigateActiveTab(NEW_TAB_URL);
  }

  adjustZoom(delta: number | 'reset'): void {
    const tab = this.activeTab;
    if (!isHttpUrl(tab.url)) {
      return;
    }
    const nextZoom =
      delta === 'reset'
        ? 1
        : Math.round(Math.min(2.5, Math.max(0.5, tab.zoom + delta)) * 10) / 10;
    this.updateTab(tab.id, {zoom: nextZoom});
    this.inlineDriver?.setZoom(tab.id, nextZoom);
    this.showToast(`Zoom ${Math.round(nextZoom * 100)}%`);
  }

  toggleDesktopMode(): void {
    const tab = this.activeTab;
    const next = !tab.desktopMode;
    this.updateTab(tab.id, {desktopMode: next});
    this.closeTransientMenus();
    if (this.hostInfo.inlineWebview) {
      this.inlineDriver?.setDesktopMode(tab.id, next);
    } else {
      this.bridge.nativeTabSetDesktopMode(tab.id, next);
    }
    this.showToast(next ? 'Desktop site on' : 'Mobile site on');
  }

  applyNativeTabEvent(ev: NativeTabEvent): void {
    const existing = this.tabs.find((t) => t.id === ev.tabId);
    if (!existing) {
      return;
    }
    let nextUrl = existing.url;
    let urlChanged = false;
    if (ev.url && isHttpUrl(ev.url) && parseInternalPage(existing.url) === null) {
      urlChanged = ev.url !== existing.url;
      nextUrl = ev.url;
    }
    const nextTitle =
      ev.title && ev.title !== 'about:blank'
        ? ev.title
        : urlChanged
          ? defaultTitleForUrl(nextUrl)
          : existing.title;

    this.updateTab(ev.tabId, {
      url: nextUrl,
      title: nextTitle,
      loading: ev.loading ?? existing.loading,
      progress: ev.progress ?? existing.progress,
      canGoBack: ev.canGoBack ?? existing.canGoBack,
      canGoForward: ev.canGoForward ?? existing.canGoForward,
      blockedUrl:
        ev.blockedUrl !== undefined ? ev.blockedUrl : existing.blockedUrl,
    });

    if (ev.tabId === this.activeTabId) {
      if (urlChanged && !this.omniboxFocused) {
        this.omniboxDraft = displayOmniboxUrl(nextUrl);
      }
      if (ev.hoverUrl !== undefined) {
        this.hoverUrl = ev.hoverUrl;
      }
      if (
        ev.findActiveMatch !== undefined &&
        ev.findTotalMatches !== undefined
      ) {
        this.findMatchInfo = {
          active: ev.findActiveMatch,
          total: ev.findTotalMatches,
        };
      }
      if (ev.blockedUrl) {
        this.syncAndroidActiveTab();
      }
    }

    if (urlChanged) {
      this.persistTabs();
    }
    this.notify();
  }

  // ---------------------------------------------------------------------------
  // Omnibox Autocomplete (Instant Local + Live Google Chrome Suggestions)
  // ---------------------------------------------------------------------------

  setOmniboxFocus(focused: boolean): void {
    this.omniboxFocused = focused;
    if (focused) {
      this.sitePopoverOpen = false;
      this.appMenuOpen = false;
      this.omniboxDraft = displayOmniboxUrl(this.activeTab.url);
      void this.updateOmniboxSuggestions(this.omniboxDraft);
    } else {
      this.omniboxSuggestions = [];
      this.omniboxDraft = displayOmniboxUrl(this.activeTab.url);
    }
    this.notify();
  }

  setOmniboxDraft(value: string): void {
    this.omniboxDraft = value;
    this.omniboxSelectedIndex = 0;
    void this.updateOmniboxSuggestions(value);
    this.notify();
  }

  moveOmniboxSelection(delta: 1 | -1): void {
    const count = this.omniboxSuggestions.length;
    if (count === 0) {
      return;
    }
    this.omniboxSelectedIndex =
      (this.omniboxSelectedIndex + delta + count) % count;
    const picked = this.omniboxSuggestions[this.omniboxSelectedIndex];
    if (picked) {
      this.omniboxDraft = picked.value;
    }
    this.notify();
  }

  private async updateOmniboxSuggestions(rawQuery: string): Promise<void> {
    const q = rawQuery.trim();
    const seq = ++this.suggestionSeq;
    if (!q) {
      this.omniboxSuggestions = [];
      this.notify();
      return;
    }

    const lower = q.toLowerCase();
    const localItems: OmniboxSuggestion[] = [];
    const seen = new Set<string>();

    const isUrl = looksLikeUrl(q);
    localItems.push({
      kind: isUrl ? 'navigate' : 'search',
      label: q,
      secondary: isUrl ? 'Open address' : 'Google Search',
      value: q,
    });
    seen.add(q.toLowerCase());

    if ('tst://settings'.includes(lower) || 'settings'.startsWith(lower)) {
      localItems.push({
        kind: 'internal',
        label: 'Settings',
        secondary: SETTINGS_URL,
        value: SETTINGS_URL,
      });
      seen.add(SETTINGS_URL);
    }

    if (this.snapshot) {
      for (const bm of this.snapshot.bookmarks) {
        if (
          (bm.url.toLowerCase().includes(lower) ||
            bm.title.toLowerCase().includes(lower)) &&
          !seen.has(bm.url.toLowerCase())
        ) {
          seen.add(bm.url.toLowerCase());
          localItems.push({
            kind: 'bookmark',
            label: bm.title || bm.url,
            secondary: bm.url,
            value: bm.url,
          });
        }
        if (localItems.length >= 4) break;
      }

      for (const h of this.snapshot.history) {
        if (h.toLowerCase().includes(lower) && !seen.has(h.toLowerCase())) {
          seen.add(h.toLowerCase());
          localItems.push({
            kind: 'history',
            label: h,
            value: h,
          });
        }
        if (localItems.length >= 6) break;
      }
    }

    this.omniboxSuggestions = localItems;
    this.notify();

    if (isUrl || q.length < 2) {
      return;
    }
    const remote = await this.bridge
      .fetchSearchSuggestions(q)
      .catch((): string[] => []);
    if (seq !== this.suggestionSeq || !this.omniboxFocused) {
      return;
    }
    const merged = [...localItems];
    for (const term of remote) {
      const clean = term.trim();
      if (clean && !seen.has(clean.toLowerCase())) {
        seen.add(clean.toLowerCase());
        merged.push({
          kind: 'search',
          label: clean,
          secondary: 'Google Search',
          value: clean,
        });
      }
      if (merged.length >= 8) break;
    }
    this.omniboxSuggestions = merged;
    this.notify();
  }

  // ---------------------------------------------------------------------------
  // Popovers, Side Panel, Find-in-page, Mobile Overlays
  // ---------------------------------------------------------------------------

  closeTransientMenus(): void {
    this.sitePopoverOpen = false;
    this.appMenuOpen = false;
    this.omniboxFocused = false;
    this.omniboxSuggestions = [];
  }

  toggleSitePopover(): void {
    const next = !this.sitePopoverOpen;
    this.closeTransientMenus();
    this.sitePopoverOpen = next;
    this.notify();
  }

  toggleAppMenu(): void {
    const next = !this.appMenuOpen;
    this.closeTransientMenus();
    this.appMenuOpen = next;
    this.notify();
  }

  openSidePanel(section: SidePanelSection = 'focus', listId?: string): void {
    this.closeTransientMenus();
    this.sidePanelOpen = true;
    this.sidePanelSection = section;
    if (listId !== undefined) {
      this.openedListId = listId;
    }
    this.notify();
  }

  toggleSidePanel(section: SidePanelSection = 'focus'): void {
    if (this.sidePanelOpen && this.sidePanelSection === section) {
      this.sidePanelOpen = false;
      this.notify();
      return;
    }
    this.openSidePanel(section);
  }

  closeSidePanel(): void {
    this.sidePanelOpen = false;
    this.notify();
  }

  openFindBar(): void {
    this.closeTransientMenus();
    this.findBarOpen = true;
    this.notify();
  }

  closeFindBar(): void {
    this.findBarOpen = false;
    this.findQuery = '';
    this.findMatchInfo = null;
    const tab = this.activeTab;
    if (this.hostInfo.inlineWebview) {
      this.inlineDriver?.clearFind(tab.id);
    } else {
      this.bridge.nativeTabClearFind(tab.id);
    }
    this.notify();
  }

  runFind(query: string, forward = true): void {
    this.findQuery = query;
    const tab = this.activeTab;
    if (!query) {
      this.findMatchInfo = null;
      if (this.hostInfo.inlineWebview) {
        this.inlineDriver?.clearFind(tab.id);
      } else {
        this.bridge.nativeTabClearFind(tab.id);
      }
      this.notify();
      return;
    }
    if (this.hostInfo.inlineWebview) {
      this.inlineDriver?.findInPage(tab.id, query, forward);
    } else {
      this.bridge.nativeTabFind(tab.id, query, forward);
    }
    this.notify();
  }

  openDialog(dialog: ModalDialogState): void {
    this.closeTransientMenus();
    this.dialog = dialog;
    this.notify();
  }

  closeDialog(): void {
    this.dialog = {kind: 'none'};
    this.notify();
  }

  toggleServiceExpanded(id: string): void {
    if (this.expandedServiceIds.has(id)) {
      this.expandedServiceIds.delete(id);
    } else {
      this.expandedServiceIds.add(id);
    }
    this.notify();
  }

  setFocusSearchQuery(query: string): void {
    this.focusSearchQuery = query;
    this.notify();
  }

  setFocusSubTab(subTab: FocusSubTab): void {
    this.focusSubTab = subTab;
    this.openedListId = null;
    this.focusSearchQuery = '';
    this.notify();
  }

  setSettingsSection(section: SettingsSection): void {
    this.settingsSection = section;
    this.notify();
  }

  setSettingsSearchQuery(query: string): void {
    this.settingsSearchQuery = query;
    this.notify();
  }

  setMobileTabsOpen(open: boolean): void {
    if (open) {
      this.closeTransientMenus();
    }
    this.mobileTabsOpen = open;
    this.notify();
  }

  private syncAndroidActiveTab(): void {
    if (this.hostInfo.inlineWebview) {
      return;
    }
    const tab = this.activeTab;
    const showNativeWeb =
      isHttpUrl(tab.url) &&
      parseInternalPage(tab.url) === null &&
      tab.blockedUrl === null;
    this.bridge.nativeTabSelect(showNativeWeb ? tab.id : null);
    this.syncAndroidOverlayBounds();
  }

  private syncAndroidOverlayBounds(): void {
    if (this.hostInfo.inlineWebview) {
      return;
    }
    const tab = this.activeTab;
    const needsFullScreenUi =
      parseInternalPage(tab.url) !== null ||
      tab.blockedUrl !== null ||
      this.omniboxFocused ||
      this.sitePopoverOpen ||
      this.appMenuOpen ||
      this.sidePanelOpen ||
      this.mobileTabsOpen ||
      this.findBarOpen ||
      this.dialog.kind !== 'none';
    this.bridge.setOverlayExpanded(needsFullScreenUi);
  }

  handleSystemBack(): boolean {
    if (this.dialog.kind !== 'none') {
      this.closeDialog();
      return true;
    }
    if (this.sitePopoverOpen || this.appMenuOpen || this.omniboxFocused) {
      this.closeTransientMenus();
      this.notify();
      return true;
    }
    if (this.findBarOpen) {
      this.closeFindBar();
      return true;
    }
    if (this.mobileTabsOpen) {
      this.mobileTabsOpen = false;
      this.notify();
      return true;
    }
    if (this.sidePanelOpen) {
      if (this.openedListId !== null) {
        this.openedListId = null;
      } else {
        this.sidePanelOpen = false;
      }
      this.notify();
      return true;
    }
    const tab = this.activeTab;
    if (tab.blockedUrl !== null) {
      this.leaveBlockedPage();
      return true;
    }
    if (tab.canGoBack || tab.internalIndex > 0) {
      this.goBack();
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Domain & Self-Commitment Mutations
  // ---------------------------------------------------------------------------

  async refreshSnapshot(): Promise<void> {
    const snap = await this.bridge.getSnapshot();
    this.applySnapshot(snap);
  }

  private applySnapshot(
    snap: Snapshot,
    cosmeticSiteChanged?: string | 'all',
  ): void {
    this.snapshot = snap;
    // Re-evaluate open tabs against newly tightened web blocks.
    for (const t of this.tabs) {
      if (!isHttpUrl(t.url)) continue;
      void this.bridge.checkUrlBlocked(t.url).then((blocked) => {
        if (blocked && t.blockedUrl === null) {
          this.updateTab(t.id, {blockedUrl: t.url, loading: false});
          this.syncAndroidActiveTab();
          this.notify();
        } else if (!blocked && t.blockedUrl !== null) {
          this.updateTab(t.id, {blockedUrl: null});
          if (this.hostInfo.inlineWebview) {
            this.inlineDriver?.navigate(t.id, t.url);
          } else {
            this.bridge.nativeTabOpen(t.id, t.url);
          }
          this.syncAndroidActiveTab();
          this.notify();
        }
      });
    }

    if (cosmeticSiteChanged) {
      if (this.hostInfo.inlineWebview) {
        this.inlineDriver?.reloadMatchingDomains(
          cosmeticSiteChanged === 'all' ? 'all' : [cosmeticSiteChanged],
        );
      } else {
        for (const t of this.tabs) {
          if (!isHttpUrl(t.url) || t.blockedUrl !== null) continue;
          if (
            cosmeticSiteChanged === 'all' ||
            matchesDomain(t.url, cosmeticSiteChanged)
          ) {
            this.bridge.nativeTabNav(t.id, 'reload');
          }
        }
      }
    }
    this.notify();
  }

  async toggleBookmarkActiveTab(): Promise<void> {
    const tab = this.activeTab;
    if (!isHttpUrl(tab.url) || !this.snapshot) {
      return;
    }
    const exists = this.snapshot.bookmarks.some((b) => b.url === tab.url);
    const snap = exists
      ? await this.bridge.removeBookmark(tab.url)
      : await this.bridge.addBookmark(tab.url, tab.title || hostOf(tab.url));
    this.applySnapshot(snap);
    this.showToast(exists ? 'Bookmark removed' : 'Added to bookmarks');
  }

  async removeBookmark(url: string): Promise<void> {
    const snap = await this.bridge.removeBookmark(url);
    this.applySnapshot(snap);
  }

  async clearHistory(): Promise<void> {
    const snap = await this.bridge.clearHistory();
    this.applySnapshot(snap);
    this.showToast('Browsing history cleared');
  }

  async clearDownloads(): Promise<void> {
    const snap = await this.bridge.clearDownloads();
    this.applySnapshot(snap);
  }

  async setWebBlocked(pattern: string, blocked: boolean): Promise<void> {
    const snap = blocked
      ? await this.bridge.blockWeb(pattern)
      : await this.bridge.unblockWeb(pattern);
    this.applySnapshot(snap);
  }

  async addPathRule(pattern: string): Promise<void> {
    const clean = pattern
      .trim()
      .replace(/^https?:\/\//i, '')
      .replace(/^www\./i, '')
      .replace(/\/+$/, '');
    if (!clean) {
      return;
    }
    const snap = await this.bridge.addUserRule(clean);
    this.applySnapshot(snap);
    this.showToast(`Blocked ${clean}`);
  }

  async deletePathRule(pattern: string): Promise<void> {
    const snap = await this.bridge.deleteUserRule(pattern);
    this.applySnapshot(snap);
  }

  async setAppBlocked(appId: string, blocked: boolean): Promise<void> {
    const snap = blocked
      ? await this.bridge.blockApp(appId)
      : await this.bridge.unblockApp(appId);
    this.applySnapshot(snap);
  }

  async setElementEnabled(id: string, enabled: boolean): Promise<void> {
    const site = id.split('|')[0] ?? '';
    const snap = enabled
      ? await this.bridge.enableElement(id)
      : await this.bridge.disableElement(id);
    this.applySnapshot(snap, site || 'all');
  }

  async setRemoteCosmetics(enabled: boolean): Promise<void> {
    const snap = await this.bridge.setRemoteCosmetics(enabled);
    this.applySnapshot(snap, 'all');
  }

  async setFirewallLockdown(enabled: boolean): Promise<void> {
    const snap = await this.bridge.setFirewallLockdown(enabled);
    this.applySnapshot(snap);
  }

  async requestDelay(minutes: number): Promise<void> {
    const snap = await this.bridge.requestDelay(minutes);
    this.applySnapshot(snap);
    this.closeDialog();
  }

  async requestListDelay(listId: string, minutes: number | null): Promise<void> {
    const snap = await this.bridge.requestListDelay(listId, minutes);
    this.applySnapshot(snap);
    this.closeDialog();
  }

  async requestSchedule(
    key: string,
    windowRule: WindowRule | null,
    quotaMinutes: number | null,
  ): Promise<void> {
    await this.bridge.requestWindow(key, windowRule);
    const snap = await this.bridge.requestQuota(key, quotaMinutes);
    this.applySnapshot(snap);
    this.closeDialog();
  }

  async createList(name: string): Promise<void> {
    const trimmed = name.trim();
    if (!trimmed) return;
    const snap = await this.bridge.createList(trimmed);
    this.applySnapshot(snap);
    this.closeDialog();
  }

  async renameList(listId: string, name: string): Promise<void> {
    const trimmed = name.trim();
    if (!trimmed) return;
    const snap = await this.bridge.renameList(listId, trimmed);
    this.applySnapshot(snap);
    this.closeDialog();
  }

  async deleteList(listId: string): Promise<void> {
    const snap = await this.bridge.deleteList(listId);
    if (this.openedListId === listId) {
      this.openedListId = null;
    }
    this.applySnapshot(snap);
  }

  async importBlocklist(name: string, url: string): Promise<void> {
    this.showToast('Downloading blocklist…');
    try {
      const snap = await this.bridge.importBlocklistUrl(name, url);
      this.applySnapshot(snap);
      this.closeDialog();
      this.showToast('Blocklist imported');
    } catch (err) {
      this.showToast(
        err instanceof Error ? err.message : 'Blocklist import failed',
      );
    }
  }

  async removeImportedList(listId: string): Promise<void> {
    const snap = await this.bridge.removeImportedList(listId);
    if (this.openedListId === listId) {
      this.openedListId = null;
    }
    this.applySnapshot(snap);
  }

  async assignFacetToList(facet: string, listId: string): Promise<void> {
    const snap =
      listId === 'default'
        ? await this.bridge.unassignFacet(facet)
        : await this.bridge.assignToList(facet, listId);
    this.applySnapshot(snap);
  }

  async upsertService(service: ServiceDef): Promise<void> {
    const snap = await this.bridge.upsertService(service);
    this.applySnapshot(snap);
  }

  async checkForUpdates(): Promise<void> {
    this.updateStatus = 'Checking GitHub Releases…';
    this.notify();
    try {
      this.updateStatus = await this.bridge.checkForUpdates();
    } catch (err) {
      this.updateStatus =
        err instanceof Error ? err.message : 'Update check failed';
    }
    this.notify();
  }

  async devSetSystemDaemon(enabled: boolean): Promise<void> {
    this.hostInfo = await this.bridge.devSetSystemDaemon(enabled);
    await this.refreshSnapshot();
  }

  async devFastForwardPending(): Promise<void> {
    const snap = await this.bridge.devFastForwardPending();
    this.applySnapshot(snap, 'all');
    this.showToast('Pending timers fast-forwarded');
  }

  async devResetState(): Promise<void> {
    const snap = await this.bridge.devResetState();
    this.applySnapshot(snap, 'all');
    this.showToast('Local DEV state reset');
  }

  // ---------------------------------------------------------------------------
  // 1-second Ticker (Quota Metering + Pending Countdown Refresh)
  // ---------------------------------------------------------------------------

  private tickCounter = 0;

  private onSecondTick(): void {
    this.nowMs = Date.now();
    this.tickCounter++;

    const tab = this.activeTab;
    if (
      !document.hidden &&
      isHttpUrl(tab.url) &&
      tab.blockedUrl === null &&
      parseInternalPage(tab.url) === null
    ) {
      void this.bridge
        .tickUsage(tab.url, 1)
        .then((res) => {
          if (res.url_now_blocked) {
            void this.refreshSnapshot();
          } else if (res.newly_hidden_elements.length > 0) {
            void this.refreshSnapshot().then(() => {
              const domain = hostOf(tab.url);
              if (this.hostInfo.inlineWebview) {
                this.inlineDriver?.reloadMatchingDomains(
                  domain ? [domain] : 'all',
                );
              } else {
                this.bridge.nativeTabNav(tab.id, 'reload');
              }
            });
          } else if (this.tickCounter % 5 === 0) {
            void this.refreshSnapshot();
          }
        })
        .catch(() => {});
    }

    if (hasAnyPendingAction(this.snapshot)) {
      if (this.tickCounter % 2 === 0) {
        void this.refreshSnapshot();
      } else {
        this.notify();
      }
    }
  }
}

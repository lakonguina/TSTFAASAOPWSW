/**
 * @fileoverview Central reactive StoreController driving the Lit Chrome WebUI
 * across Pure Chromium MV3 Extension (PC) and GeckoView + WebUI (Android).
 */

import type {HostBridge, NativeTabEvent} from '../bridge/host_bridge.ts';
import type {
  BrowserTab,
  CloudAccountStatus,
  CloudActivityOverview,
  ColorMode,
  CoreMeta,
  HostInfo,
  InstalledApp,
  LockActionSpec,
  ModalDialogState,
  NavHistoryPopoverState,
  OmniboxSuggestion,
  SearchEngineId,
  ServiceDef,
  SettingsSection,
  SitePermissionDecision,
  SitePermissionsSnapshot,
  Snapshot,
  StartupMode,
  ThemeSeed,
  WindowRule,
} from '../model/types.ts';
import {
  exportBookmarksToNetscapeHtml,
  parseNetscapeBookmarksHtml,
} from '../utils/bookmarks_io.ts';
import {
  hasAnyPendingAction,
  hasApplicableWebQuota,
  hasDuePendingAction,
} from '../utils/format.ts';
import {
  ACTIVITY_URL,
  BLOCKING_URL,
  BOOKMARKS_URL,
  CORE_SITE_PERMISSIONS,
  defaultTitleForUrl,
  displayOmniboxUrl,
  DOWNLOADS_URL,
  HISTORY_URL,
  hostOf,
  isHttpUrl,
  isNavigableWebUrl,
  looksLikeUrl,
  matchesDomain,
  NEW_TAB_URL,
  normalizeOmniboxInput,
  parseInternalPage,
  SEARCH_ENGINES,
  SETTINGS_URL,
  unwrapViewSource,
} from '../utils/url.ts';
import {
  commitDraftListChangesAction,
  executeConfirmedLockAction,
  importBlocklistAction,
  requestLockAppAction,
  requestLockElementAction,
  requestLockPathRuleAction,
  requestLockWebAction,
  requestScheduleAction,
} from './blocking_actions.ts';
import {
  cloudAcceptTermsAction,
  cloudEnableDesktopFocusAction,
  cloudSignInWithGoogleAction,
  cloudSignOutAction,
  cloudSyncNowAction,
  cloudUpdatePrefsAction,
  computeOnboardingGateStep,
  loadActivityOverviewAction,
  reportOpenTabsForTelemetry,
  requestDefaultBrowserAction,
  type OnboardingGateStep,
} from './cloud_actions.ts';

export type StateListener = () => void;

const STORAGE_THEME_SEED = 'dorabora.themeSeed';
const STORAGE_COLOR_MODE = 'dorabora.colorMode';
const STORAGE_SEARCH_ENGINE = 'dorabora.searchEngine';
const STORAGE_STARTUP_MODE = 'dorabora.startupMode';

const VALID_SEEDS: ReadonlySet<string> = new Set([
  'sage',
  'cobalt',
  'lavender',
  'terracotta',
]);
const VALID_COLOR_MODES: ReadonlySet<string> = new Set([
  'system',
  'light',
  'dark',
]);
const VALID_SEARCH_ENGINES: ReadonlySet<string> = new Set([
  'google',
  'duckduckgo',
  'brave',
  'ecosia',
  'startpage',
]);

export class StoreController {
  readonly bridge: HostBridge;

  hostInfo: HostInfo = {
    platform: 'desktop',
    appVersion: '0.8.8',
    coreVersion: '0.8.8',
    isDev: false,
    enforcementActive: true,
    enforcementSummary: '',
  };

  meta: CoreMeta = {
    core_version: '0.8.8',
    element_catalog: [],
    delay_choices: [0, 5, 10, 20, 30, 60, 120, 360, 720, 1440],
    blocklist_presets: [],
  };

  snapshot: Snapshot | null = null;
  installedApps: readonly InstalledApp[] = [];
  sitePermissions: SitePermissionsSnapshot = {defaults: {}, overrides: {}};
  initialized = false;

  // Material You Appearance & Browser preferences
  themeSeed: ThemeSeed = 'terracotta';
  colorMode: ColorMode = 'system';
  searchEngine: SearchEngineId = 'google';
  startupMode: StartupMode = 'restore';
  private readonly darkMediaQuery = window.matchMedia(
    '(prefers-color-scheme: dark)',
  );

  tabs: BrowserTab[] = [];
  activeTabId = '';
  private nextTabId = 1;
  navHistoryPopover: NavHistoryPopoverState | null = null;

  // Chrome Omnibox state
  omniboxFocused = false;
  omniboxDraft = '';
  omniboxSuggestions: readonly OmniboxSuggestion[] = [];
  omniboxSelectedIndex = 0;
  private suggestionSeq = 0;
  private readonly tabNavSeq = new Map<string, number>();

  // Chrome Popovers & Full-Screen Internal Pages
  sitePopoverOpen = false;
  appMenuOpen = false;
  bookmarkFolderFilter = '';
  showSystemApps = false;
  openedListId: string | null = null;
  blockingTab: 'rules' | 'activity' | 'account' = 'rules';
  listRulePickerOpen = false;
  listRulePickerTab: 'websites' | 'apps' | 'blocklists' = 'websites';
  listRulePickerQuery = '';
  listDraftMembers = new Set<string>();
  pageSearchQuery = '';
  private utilityReturnTabId: string | null = null;

  // Chrome Mobile Tab Grid, Standalone Blocking Space & HTML5 Fullscreen state
  mobileTabsOpen = false;
  mobileActiveSpace: 'browser' | 'blocking' = 'browser';
  htmlFullscreen = false;

  // Chrome Find-in-page bar
  findBarOpen = false;
  findQuery = '';
  findMatchInfo: {readonly active: number; readonly total: number} | null =
    null;

  // Chrome `dorabora://settings` state
  settingsSection: SettingsSection = 'account';
  settingsSubpage: SettingsSection | null = null;
  updateStatus = '';

  // Cloud Account (Google Sign-In) & Cross-Device Activity Telemetry state
  cloudStatus: CloudAccountStatus | null = null;
  cloudBusy = false;
  cloudError = '';
  termsCheckboxChecked = false;
  contextPromptDismissed = false;
  activityOverview: CloudActivityOverview | null = null;
  activityLoading = false;
  activityError = '';
  activityDays = 7;
  activityPlatform: 'all' | 'linux' | 'android' = 'all';
  activityState: 'active' | 'all' = 'active';
  activityFilter = '';
  activityPage = 1;
  hoveredDailyIndex: number | null = null;
  hoveredHourlyIndex: number | null = null;
  private activityLoadSeq = 0;

  // Modal dialog & ephemeral feedback
  dialog: ModalDialogState = {kind: 'none'};
  dialogScheduleHoursEnabled = false;
  dialogDelayDraft: number | null = 0;
  dialogDelayCustomText = '';
  dialogDelayConfirming = false;
  blockingRefreshing = false;
  toastMessage = '';
  nowMs = Date.now();

  private readonly busyRuleKeys = new Set<string>();
  private readonly listeners = new Set<StateListener>();
  private notifyScheduled = false;
  private toastTimer: number | null = null;
  private secondTickTimer: number | null = null;
  private telemetryTimer: number | null = null;
  private unlistenHost: (() => void) | null = null;
  private readonly onDarkMediaChange = (): void => {
    this.applyThemeAttributes();
    this.emitChange();
  };

  constructor(bridge: HostBridge) {
    this.bridge = bridge;
    const isChromeExt = Boolean(
      (globalThis as unknown as {chrome?: {runtime?: {id?: string}}}).chrome
        ?.runtime?.id,
    );
    if (isChromeExt) {
      this.hostInfo = {
        ...this.hostInfo,
        chromeExtension: true,
      };
    }
    this.loadStoredTheme();
    this.applyThemeAttributes();
    this.darkMediaQuery.addEventListener('change', this.onDarkMediaChange);
  }

  private loadStoredTheme(): void {
    try {
      const savedSeed = window.localStorage.getItem(STORAGE_THEME_SEED);
      if (savedSeed && VALID_SEEDS.has(savedSeed)) {
        this.themeSeed = savedSeed as ThemeSeed;
      }
      const savedMode = window.localStorage.getItem(STORAGE_COLOR_MODE);
      if (savedMode && VALID_COLOR_MODES.has(savedMode)) {
        this.colorMode = savedMode as ColorMode;
      }
      const savedEngine = window.localStorage.getItem(STORAGE_SEARCH_ENGINE);
      if (savedEngine && VALID_SEARCH_ENGINES.has(savedEngine)) {
        this.searchEngine = savedEngine as SearchEngineId;
      }
      const savedStartup = window.localStorage.getItem(STORAGE_STARTUP_MODE);
      if (savedStartup === 'restore' || savedStartup === 'newtab') {
        this.startupMode = savedStartup;
      }
    } catch {}
  }

  private applyThemeAttributes(): void {
    const resolved =
      this.colorMode === 'system'
        ? this.darkMediaQuery.matches
          ? 'dark'
          : 'light'
        : this.colorMode;
    document.documentElement.setAttribute('data-theme-seed', this.themeSeed);
    document.documentElement.setAttribute('data-resolved-scheme', resolved);
    try {
      const cr = (globalThis as unknown as {
        chrome?: {
          storage?: {
            local?: {set?: (v: Record<string, unknown>) => Promise<void>};
          };
        };
      }).chrome;
      void cr?.storage?.local
        ?.set?.({resolvedScheme: resolved})
        ?.catch?.(() => {});
    } catch {}
    queueMicrotask(() => {
      const surface = window
        .getComputedStyle(document.documentElement)
        .getPropertyValue('--cr-surface')
        .trim();
      if (surface) {
        this.bridge.setThemeSurface(surface, resolved === 'dark');
      }
    });
  }

  setThemeSeed(seed: ThemeSeed): void {
    this.themeSeed = seed;
    try {
      window.localStorage.setItem(STORAGE_THEME_SEED, seed);
    } catch {}
    this.applyThemeAttributes();
    this.emitChange();
  }

  setColorMode(mode: ColorMode): void {
    this.colorMode = mode;
    try {
      window.localStorage.setItem(STORAGE_COLOR_MODE, mode);
    } catch {}
    this.applyThemeAttributes();
    this.emitChange();
  }

  setSearchEngine(engine: SearchEngineId): void {
    this.searchEngine = engine;
    try {
      window.localStorage.setItem(STORAGE_SEARCH_ENGINE, engine);
    } catch {}
    this.emitChange();
  }

  setStartupMode(mode: StartupMode): void {
    this.startupMode = mode;
    try {
      window.localStorage.setItem(STORAGE_STARTUP_MODE, mode);
    } catch {}
    this.emitChange();
  }

  setBlockingTab(tab: 'rules' | 'activity' | 'account'): void {
    if (this.blockingTab === tab) return;
    this.blockingTab = tab;
    if (tab === 'activity' && !this.activityOverview && !this.activityLoading) {
      void this.loadActivityOverview({flush: false});
    }
    this.emitChange();
  }

  setActivityPage(page: number): void {
    const next = Math.max(1, Math.floor(page));
    if (this.activityPage === next) return;
    this.activityPage = next;
    this.emitChange();
  }

  switchSpace(space: 'browser' | 'blocking' | 'settings'): void {
    this.closeTransientMenus();
    if (this.hostInfo.chromeExtension) {
      const cr = (globalThis as unknown as {
        chrome?: {
          runtime?: {sendMessage?: (msg: unknown) => Promise<unknown>};
        };
      }).chrome;
      if (space === 'browser') {
        void cr?.runtime
          ?.sendMessage?.({type: 'switch_space', space: 'browser'})
          .catch(() => {});
        return;
      }
      if (window.location.pathname.endsWith('/newtab.html')) {
        void cr?.runtime
          ?.sendMessage?.({type: 'switch_space', space})
          .catch(() => {});
        return;
      }
      this.openedListId = null;
      if (space === 'settings') {
        this.blockingTab = 'account';
      }
      window.location.hash = '#blocking';
      this.openInternalPage(BLOCKING_URL);
      return;
    }

    if (space === 'browser') {
      if (this.mobileActiveSpace !== 'browser') {
        this.mobileActiveSpace = 'browser';
        this.syncAndroidActiveTab();
        this.emitChange();
      } else {
        const kind = parseInternalPage(this.activeTab.url);
        if (kind === 'blocking' || kind === 'activity') {
          this.leaveInternalPage();
        }
      }
      return;
    }

    this.mobileTabsOpen = false;
    this.openedListId = null;
    this.listRulePickerOpen = false;
    this.listDraftMembers.clear();
    if (space === 'settings') {
      this.blockingTab = 'account';
    }
    this.mobileActiveSpace = 'blocking';
    void this.refreshInstalledApps();
    if (
      this.blockingTab === 'activity' &&
      this.cloudStatus?.signedIn &&
      !this.activityOverview &&
      !this.activityLoading
    ) {
      void this.loadActivityOverview({flush: false});
    }
    this.syncAndroidActiveTab();
    this.emitChange();
  }

  syncFromChromeHash(): void {
    if (!this.hostInfo.chromeExtension) return;
    const rawHash = window.location.hash.replace(/^#/, '');
    const [route, queryStr] = rawHash.split('?');
    if (route === 'blocked') {
      const params = new URLSearchParams(queryStr ?? '');
      const target = params.get('url') ?? '';
      this.tabs = this.tabs.map((t) =>
        t.id === this.activeTabId
          ? {
              ...t,
              url: target || BLOCKING_URL,
              blockedUrl: target || 'this site',
            }
          : t,
      );
      this.emitChange();
      return;
    }
    this.tabs = this.tabs.map((t) =>
      t.id === this.activeTabId ? {...t, blockedUrl: null} : t,
    );
    if (route === 'settings') {
      this.openedListId = null;
      this.blockingTab = 'account';
      this.openInternalPage(BLOCKING_URL);
    } else if (route === 'blocking') {
      this.openedListId = null;
      this.openInternalPage(BLOCKING_URL);
    } else {
      this.openInternalPage(NEW_TAB_URL);
    }
  }

  defaultPermissionDecision(permission: string): SitePermissionDecision {
    const explicit = this.sitePermissions.defaults[permission];
    if (explicit) return explicit;
    const def = CORE_SITE_PERMISSIONS.find((p) => p.id === permission);
    return def ? def.defaultDecision : 'ask';
  }

  async setSitePermission(
    origin: string,
    permission: string,
    setting: SitePermissionDecision,
  ): Promise<void> {
    this.sitePermissions = await this.bridge.setSitePermission(
      origin,
      permission,
      setting,
    );
    this.emitChange();
  }

  async setDefaultPermission(
    permission: string,
    setting: SitePermissionDecision,
  ): Promise<void> {
    this.sitePermissions = await this.bridge.setDefaultPermission(
      permission,
      setting,
    );
    this.emitChange();
  }

  async resetSitePermissions(origin?: string): Promise<void> {
    this.sitePermissions = await this.bridge.resetSitePermissions(origin);
    this.showToast(
      origin ? 'Site permissions reset' : 'All site permissions reset',
    );
    this.emitChange();
  }

  isRuleBusy(key: string): boolean {
    return this.busyRuleKeys.has(key);
  }

  private async withBusyKey(
    key: string,
    fn: () => Promise<void>,
  ): Promise<void> {
    if (this.busyRuleKeys.has(key)) {
      return;
    }
    this.busyRuleKeys.add(key);
    this.emitChange();
    try {
      await fn();
    } finally {
      this.busyRuleKeys.delete(key);
      this.emitChange();
    }
  }

  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emitChange(): void {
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
    const params = new URLSearchParams(window.location.search);
    const launchUrlParam = params.get('initialUrl');

    const withStartupRetry = async <T>(fn: () => Promise<T>): Promise<T> => {
      let lastErr: unknown;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          return await fn();
        } catch (err) {
          lastErr = err;
          if (attempt < 3) {
            await new Promise((r) => window.setTimeout(r, 250));
          }
        }
      }
      throw lastErr;
    };

    const [hostInfo, meta, snapshot, installedApps, sitePerms, cloudStatus] =
      await Promise.all([
        this.bridge.getHostInfo(),
        withStartupRetry(() => this.bridge.getMeta()).catch(
          (): CoreMeta => this.meta,
        ),
        withStartupRetry(() => this.bridge.getSnapshot()).catch(
          (): Snapshot | null => this.snapshot,
        ),
        this.bridge.getInstalledApps().catch((): InstalledApp[] => []),
        this.bridge
          .getSitePermissions()
          .catch((): SitePermissionsSnapshot => ({defaults: {}, overrides: {}})),
        this.bridge.cloudGetStatus().catch((): CloudAccountStatus | null => null),
      ]);

    this.hostInfo = hostInfo;
    this.meta = meta;
    this.snapshot = snapshot;
    this.installedApps = installedApps;
    this.sitePermissions = sitePerms;
    this.applyCloudStatus(cloudStatus);

    this.unlistenHost = this.bridge.subscribe({
      onTabEvent: (ev) => this.applyNativeTabEvent(ev),
      onNewTabRequested: (url, incog) => {
        if (url) {
          this.mobileActiveSpace = 'browser';
          void this.openTab(
            url,
            true,
            undefined,
            incog ?? this.activeTab.incognito,
          );
        }
      },
      onCloseTabRequested: (tabId) => {
        if (this.tabs.some((t) => t.id === tabId)) {
          this.closeTab(tabId);
        }
      },
      onDownloadStarted: (_url, name) => {
        this.showToast(`Downloading ${name}`);
        void this.refreshSnapshot();
      },
      onSnapshotPushed: (snap) => {
        this.applySnapshot(snap);
      },
      onUpdateStatus: (status) => {
        this.updateStatus = status;
        this.emitChange();
      },
      onHtmlFullscreenChanged: (fullscreen) => {
        this.htmlFullscreen = fullscreen;
        this.emitChange();
      },
      onCloudStatusChanged: (status) => {
        this.applyCloudStatus(status);
        this.emitChange();
      },
    });

    const cleanedSavedTabs =
      hostInfo.platform === 'android'
        ? (snapshot?.saved_tabs ?? []).filter((u) => {
            const k = parseInternalPage(u);
            return k !== 'blocking' && k !== 'activity';
          })
        : (snapshot?.saved_tabs ?? []);
    const baseSavedTabs =
      !this.hostInfo.chromeExtension &&
      this.startupMode === 'restore' &&
      cleanedSavedTabs.length > 0
        ? cleanedSavedTabs
        : [NEW_TAB_URL];
    const normalizedLaunch = launchUrlParam
      ? normalizeOmniboxInput(launchUrlParam, this.searchEngine)
      : null;
    const initialUrls = normalizedLaunch
      ? [...baseSavedTabs, normalizedLaunch]
      : baseSavedTabs;

    this.tabs = initialUrls.map((rawUrl) => {
      const url = rawUrl || NEW_TAB_URL;
      return this.makeTabRecord(url, hostInfo.platform === 'desktop', false);
    });
    const clampedIdx =
      this.startupMode === 'newtab' || this.hostInfo.chromeExtension
        ? normalizedLaunch
          ? this.tabs.length - 1
          : 0
        : normalizedLaunch
          ? this.tabs.length - 1
          : Math.max(
              0,
              Math.min(snapshot?.saved_tab_index ?? 0, this.tabs.length - 1),
            );
    this.activeTabId = this.tabs[clampedIdx]?.id ?? this.tabs[0].id;
    this.omniboxDraft = displayOmniboxUrl(this.activeTab.url);

    if (!this.hostInfo.chromeExtension) {
      for (const t of this.tabs) {
        if (isNavigableWebUrl(t.url)) {
          this.bridge.nativeTabOpen(t.id, t.url);
        }
      }
      this.syncAndroidActiveTab();
    }

    window.__doraboraHandleSystemBack = () => this.handleSystemBack();
    this.applyThemeAttributes();

    this.secondTickTimer = window.setInterval(() => {
      this.onSecondTick();
    }, 1000);

    if (!this.hostInfo.chromeExtension) {
      this.telemetryTimer = window.setInterval(() => {
        reportOpenTabsForTelemetry(this);
      }, 15_000);
    }

    this.initialized = true;
    this.emitChange();
  }

  // ---------------------------------------------------------------------------
  // Cloud Account & Activity Delegates
  // ---------------------------------------------------------------------------

  applyCloudStatus(status: CloudAccountStatus | null): void {
    this.cloudStatus = status;
    this.syncAndroidActiveTab();
  }

  get onboardingGateStep(): OnboardingGateStep {
    return computeOnboardingGateStep(this);
  }

  get currentActivityLoadSeq(): number {
    return this.activityLoadSeq;
  }

  nextActivityLoadSeq(): number {
    return ++this.activityLoadSeq;
  }

  dismissContextOnboarding(): void {
    this.contextPromptDismissed = true;
    this.emitChange();
  }

  async openNotificationAccessSettings(): Promise<void> {
    await this.bridge.openNotificationAccessSettings();
  }

  async requestLocationPermission(): Promise<void> {
    await this.bridge.requestLocationPermission();
  }

  async openUsageAccessSettings(): Promise<void> {
    await this.bridge.openUsageAccessSettings();
  }

  setTermsCheckboxChecked(checked: boolean): void {
    this.termsCheckboxChecked = checked;
    this.emitChange();
  }

  cloudAcceptTerms(): Promise<void> {
    return cloudAcceptTermsAction(this);
  }

  cloudEnableDesktopFocus(): Promise<void> {
    return cloudEnableDesktopFocusAction(this);
  }

  cloudSignInWithGoogle(): Promise<void> {
    return cloudSignInWithGoogleAction(this);
  }

  requestDefaultBrowser(): Promise<void> {
    return requestDefaultBrowserAction(this);
  }

  cloudSignOut(): Promise<void> {
    return cloudSignOutAction(this);
  }

  cloudUpdatePrefs(patch: {
    readonly apiUrl?: string;
    readonly telemetryEnabled?: boolean;
    readonly capturePageTitles?: boolean;
    readonly excludedDomains?: readonly string[];
  }): Promise<void> {
    return cloudUpdatePrefsAction(this, patch);
  }

  cloudSyncNow(): Promise<void> {
    return cloudSyncNowAction(this);
  }

  loadActivityOverview(options?: {readonly flush?: boolean}): Promise<void> {
    return loadActivityOverviewAction(this, options);
  }

  setActivityFilter(query: string): void {
    this.activityFilter = query;
    this.emitChange();
  }

  setHoveredChartBar(chart: 'daily' | 'hourly', index: number | null): void {
    if (chart === 'daily') {
      if (this.hoveredDailyIndex === index) return;
      this.hoveredDailyIndex = index;
    } else {
      if (this.hoveredHourlyIndex === index) return;
      this.hoveredHourlyIndex = index;
    }
    this.emitChange();
  }

  dispose(): void {
    this.unlistenHost?.();
    this.unlistenHost = null;
    if (this.secondTickTimer !== null) {
      window.clearInterval(this.secondTickTimer);
      this.secondTickTimer = null;
    }
    if (this.telemetryTimer !== null) {
      window.clearInterval(this.telemetryTimer);
      this.telemetryTimer = null;
    }
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    this.darkMediaQuery.removeEventListener('change', this.onDarkMediaChange);
  }

  get activeTab(): BrowserTab {
    return (
      this.tabs.find((t) => t.id === this.activeTabId) ??
      this.tabs[0] ??
      this.makeTabRecord(NEW_TAB_URL, false)
    );
  }

  get isDevSandbox(): boolean {
    return this.hostInfo.isDev;
  }

  showToast(msg: string): void {
    this.toastMessage = msg;
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
    }
    this.toastTimer = window.setTimeout(() => {
      this.toastMessage = '';
      this.emitChange();
    }, 2600);
    this.emitChange();
  }

  // ---------------------------------------------------------------------------
  // Android Native Tab Pool & Internal Routing Operations
  // ---------------------------------------------------------------------------

  private makeTabRecord(
    url: string,
    desktopDefault: boolean,
    incognito = false,
  ): BrowserTab {
    const id = String(this.nextTabId++);
    const navigable = isNavigableWebUrl(url);
    return {
      id,
      url,
      title: defaultTitleForUrl(url),
      loading: navigable,
      progress: navigable ? 15 : 100,
      canGoBack: false,
      canGoForward: false,
      blockedUrl: null,
      networkError: null,
      sslErrorHost: null,
      desktopMode: desktopDefault,
      audible: false,
      incognito,
      referrerHost: 'direct',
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
    if (this.hostInfo.chromeExtension) {
      return;
    }
    const normalTabs = this.tabs.filter((t) => !t.incognito);
    const urls =
      normalTabs.length > 0
        ? normalTabs.map((t) => t.url || NEW_TAB_URL)
        : [NEW_TAB_URL];
    const current = Math.max(
      0,
      normalTabs.findIndex((t) => t.id === this.activeTabId),
    );
    void this.bridge
      .saveTabs(urls, current)
      .then((snap) => {
        this.snapshot = snap;
      })
      .catch(() => {});
  }

  openIncognitoTab(rawUrl = NEW_TAB_URL): Promise<void> {
    return this.openTab(rawUrl, true, undefined, true);
  }

  async openTab(
    rawUrl = NEW_TAB_URL,
    activate = true,
    insertAfterTabId?: string,
    incognito = false,
  ): Promise<void> {
    const url = normalizeOmniboxInput(rawUrl, this.searchEngine);
    if (this.hostInfo.chromeExtension && isNavigableWebUrl(url)) {
      window.open(url, activate ? '_self' : '_blank', 'noopener');
      return;
    }
    const tab = this.makeTabRecord(
      url,
      this.hostInfo.platform === 'desktop',
      incognito,
    );
    if (insertAfterTabId) {
      const idx = this.tabs.findIndex((t) => t.id === insertAfterTabId);
      if (idx !== -1) {
        this.tabs = [
          ...this.tabs.slice(0, idx + 1),
          tab,
          ...this.tabs.slice(idx + 1),
        ];
      } else {
        this.tabs = [...this.tabs, tab];
      }
    } else {
      this.tabs = [...this.tabs, tab];
    }
    if (activate) {
      this.activeTabId = tab.id;
      this.mobileTabsOpen = false;
      this.closeTransientMenus();
      this.omniboxDraft = displayOmniboxUrl(url);
    }
    this.persistTabs();
    reportOpenTabsForTelemetry(this);
    this.emitChange();

    if (isNavigableWebUrl(url)) {
      const navSeq = (this.tabNavSeq.get(tab.id) ?? 0) + 1;
      this.tabNavSeq.set(tab.id, navSeq);
      const blocked = await this.bridge
        .checkUrlBlocked(url, !incognito)
        .catch(() => false);
      const live = this.tabs.find((t) => t.id === tab.id);
      if (!live || this.tabNavSeq.get(tab.id) !== navSeq) {
        return;
      }
      if (blocked) {
        this.updateTab(tab.id, {
          blockedUrl: unwrapViewSource(url),
          loading: false,
          progress: 100,
        });
        this.syncAndroidActiveTab();
        this.emitChange();
        return;
      }
      this.bridge.nativeTabOpen(tab.id, url, incognito);
      if (activate) {
        this.syncAndroidActiveTab();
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
    this.findMatchInfo = null;
    this.omniboxDraft = displayOmniboxUrl(this.activeTab.url);
    this.persistTabs();
    this.syncAndroidActiveTab();
    reportOpenTabsForTelemetry(this);
    this.emitChange();
  }

  closeTab(tabId: string): void {
    const idx = this.tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) {
      return;
    }
    const closing = this.tabs[idx];
    this.bridge.nativeTabClose(tabId);

    const remaining = this.tabs.filter((t) => t.id !== tabId);
    if (closing.incognito && !remaining.some((t) => t.incognito)) {
      void this.bridge.clearIncognitoData();
      this.showToast('Incognito session cleared');
    }
    if (remaining.length === 0) {
      this.tabs = [];
      this.emitChange();
      void this.bridge.saveTabs([NEW_TAB_URL], 0).catch(() => {});
      void this.bridge.windowClose();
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
    reportOpenTabsForTelemetry(this);
    this.emitChange();
  }

  goHome(): void {
    void this.navigateActiveTab(NEW_TAB_URL);
  }

  commitOmniboxSuggestion(suggestion: OmniboxSuggestion): void {
    if (suggestion.kind === 'tab' && suggestion.tabId) {
      this.selectTab(suggestion.tabId);
      return;
    }
    void this.navigateActiveTab(suggestion.value);
  }

  async navigateActiveTab(rawInput: string): Promise<void> {
    const url = normalizeOmniboxInput(rawInput, this.searchEngine);
    const tab = this.activeTab;
    const targetTabId = tab.id;
    const navSeq = (this.tabNavSeq.get(targetTabId) ?? 0) + 1;
    this.tabNavSeq.set(targetTabId, navSeq);

    this.closeTransientMenus();
    this.omniboxFocused = false;
    this.omniboxSuggestions = [];
    this.omniboxSelectedIndex = 0;
    this.omniboxDraft = displayOmniboxUrl(url);

    const trimmedStack = tab.internalHistory.slice(0, tab.internalIndex + 1);
    if (trimmedStack[trimmedStack.length - 1] !== url) {
      trimmedStack.push(url);
    }
    const nextIndex = trimmedStack.length - 1;

    if (parseInternalPage(url) !== null) {
      this.updateTab(targetTabId, {
        url,
        title: defaultTitleForUrl(url),
        loading: false,
        progress: 100,
        blockedUrl: null,
        networkError: null,
        sslErrorHost: null,
        audible: false,
        internalHistory: trimmedStack,
        internalIndex: nextIndex,
      });
      this.persistTabs();
      this.syncAndroidActiveTab();
      this.emitChange();
      return;
    }

    if (this.hostInfo.chromeExtension) {
      window.location.href = url;
      return;
    }

    this.updateTab(targetTabId, {
      url,
      title: defaultTitleForUrl(url),
      loading: true,
      progress: 15,
      blockedUrl: null,
      networkError: null,
      sslErrorHost: null,
      audible: false,
      referrerHost: 'direct',
      internalHistory: trimmedStack,
      internalIndex: nextIndex,
    });
    this.emitChange();

    const blocked = await this.bridge
      .checkUrlBlocked(url, !tab.incognito)
      .catch(() => false);
    const live = this.tabs.find((t) => t.id === targetTabId);
    if (!live || this.tabNavSeq.get(targetTabId) !== navSeq) {
      return;
    }
    if (blocked) {
      this.updateTab(targetTabId, {
        url,
        loading: false,
        progress: 100,
        blockedUrl: unwrapViewSource(url),
      });
    }
    this.persistTabs();
    reportOpenTabsForTelemetry(this);
    this.emitChange();

    if (blocked) {
      this.syncAndroidActiveTab();
      return;
    }

    this.bridge.nativeTabOpen(targetTabId, url, live.incognito);
    this.syncAndroidActiveTab();
  }

  openInternalPage(
    targetUrl: string,
    options?: {
      readonly listId?: string | null;
      readonly section?: SettingsSection;
    },
  ): void {
    const targetKind = parseInternalPage(targetUrl);
    if (!targetKind) {
      void this.navigateActiveTab(targetUrl);
      return;
    }
    this.closeTransientMenus();
    this.mobileTabsOpen = false;
    this.pageSearchQuery = '';

    if (
      this.hostInfo.platform === 'android' &&
      (targetKind === 'blocking' || targetKind === 'activity')
    ) {
      if (targetKind === 'activity') {
        this.blockingTab = 'activity';
      }
      if (options?.listId !== undefined) {
        this.openedListId = options.listId;
      } else if (this.mobileActiveSpace !== 'blocking') {
        this.openedListId = null;
      }
      this.listRulePickerOpen = false;
      this.listRulePickerQuery = '';
      this.listDraftMembers.clear();
      this.mobileActiveSpace = 'blocking';
      void this.refreshInstalledApps();
      if (this.blockingTab === 'activity' && this.cloudStatus?.signedIn) {
        void this.loadActivityOverview({flush: true});
      }
      this.syncAndroidActiveTab();
      this.emitChange();
      return;
    }
    this.mobileActiveSpace = 'browser';

    if (options?.section) {
      this.settingsSection = options.section;
    }
    if (targetKind === 'blocking') {
      if (options?.listId !== undefined) {
        this.openedListId = options.listId;
        this.listRulePickerOpen = false;
        this.listRulePickerQuery = '';
        this.listDraftMembers.clear();
      } else if (parseInternalPage(this.activeTab.url) !== 'blocking') {
        this.openedListId = null;
        this.listRulePickerOpen = false;
        this.listRulePickerQuery = '';
        this.listDraftMembers.clear();
      }
    }

    const currentKind = parseInternalPage(this.activeTab.url);
    const existing = this.tabs.find(
      (t) => parseInternalPage(t.url) === targetKind,
    );
    if (existing) {
      if (existing.id !== this.activeTabId) {
        if (currentKind === null) {
          this.utilityReturnTabId = this.activeTabId;
        }
        this.selectTab(existing.id);
      } else {
        this.emitChange();
      }
    } else if (currentKind === 'newtab') {
      void this.navigateActiveTab(targetUrl);
    } else {
      if (currentKind === null) {
        this.utilityReturnTabId = this.activeTabId;
      }
      void this.openTab(targetUrl, true);
    }

    if (targetKind === 'blocking') {
      void this.refreshInstalledApps();
    }
    if (targetKind === 'activity' && this.cloudStatus?.signedIn) {
      void this.loadActivityOverview({flush: true});
    }
    if (targetKind === 'settings') {
      this.settingsSubpage = options?.section ?? null;
      if (this.settingsSubpage === 'account' && this.cloudStatus?.signedIn) {
        void this.loadActivityOverview({flush: true});
      }
    }
  }

  openSettingsSubpage(section: SettingsSection | null): void {
    this.settingsSubpage = section;
    if (section === 'account' && this.cloudStatus?.signedIn) {
      void this.loadActivityOverview({flush: true});
    }
    this.emitChange();
  }

  leaveInternalPage(): void {
    const tab = this.activeTab;
    if (tab.internalIndex > 0) {
      this.goBack();
      return;
    }
    if (this.tabs.length > 1) {
      const returnId = this.utilityReturnTabId;
      this.utilityReturnTabId = null;
      const closingId = tab.id;
      this.closeTab(closingId);
      if (returnId && this.tabs.some((t) => t.id === returnId)) {
        this.selectTab(returnId);
      }
      return;
    }
    void this.navigateActiveTab(NEW_TAB_URL);
  }

  openSettingsTab(section?: SettingsSection): void {
    this.openInternalPage(SETTINGS_URL, section ? {section} : undefined);
  }

  goBack(): void {
    const tab = this.activeTab;
    if (tab.blockedUrl !== null) {
      this.leaveBlockedPage();
      return;
    }
    if (parseInternalPage(tab.url) === null && tab.canGoBack) {
      this.bridge.nativeTabNav(tab.id, 'back');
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
      this.bridge.nativeTabNav(tab.id, 'forward');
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
        networkError: null,
        sslErrorHost: null,
        audible: false,
      });
      this.syncAndroidActiveTab();
      this.emitChange();
      return;
    }
    const currentTab = this.tabs.find((t) => t.id === tabId);
    if (!currentTab) return;
    const expectedIndex = currentTab.internalIndex;
    const blocked = await this.bridge
      .checkUrlBlocked(targetUrl, !currentTab.incognito)
      .catch(() => false);
    const live = this.tabs.find((t) => t.id === tabId);
    if (!live || live.internalIndex !== expectedIndex) {
      return;
    }
    this.updateTab(tabId, {
      url: targetUrl,
      title: defaultTitleForUrl(targetUrl),
      loading: !blocked,
      progress: blocked ? 100 : 20,
      blockedUrl: blocked ? unwrapViewSource(targetUrl) : null,
      networkError: null,
      sslErrorHost: null,
      audible: false,
    });
    if (!blocked) {
      this.bridge.nativeTabOpen(tabId, targetUrl, live.incognito);
    }
    this.syncAndroidActiveTab();
    this.emitChange();
  }

  openNavHistoryPopover(x: number, y: number): void {
    const tab = this.activeTab;
    if (tab.internalHistory.length <= 1) {
      return;
    }
    this.closeTransientMenus();
    this.navHistoryPopover = {
      x: Math.max(8, Math.min(x, window.innerWidth - 280)),
      y: Math.max(46, Math.min(y, window.innerHeight - 300)),
    };
    this.emitChange();
  }

  jumpToTabHistoryIndex(targetIndex: number): void {
    const tab = this.activeTab;
    this.closeTransientMenus();
    if (
      targetIndex < 0 ||
      targetIndex >= tab.internalHistory.length ||
      targetIndex === tab.internalIndex
    ) {
      this.emitChange();
      return;
    }
    const targetUrl = tab.internalHistory[targetIndex];
    this.updateTab(tab.id, {internalIndex: targetIndex});
    void this.restoreTabHistoryEntry(tab.id, targetUrl);
  }

  async refreshInstalledApps(): Promise<void> {
    try {
      this.installedApps = await this.bridge.getInstalledApps();
      this.emitChange();
    } catch {}
  }

  async refreshBlockingPage(showToast = false): Promise<void> {
    if (this.blockingRefreshing) return;
    this.blockingRefreshing = true;
    this.emitChange();
    try {
      const [snap, apps] = await Promise.all([
        this.bridge.getSnapshot(),
        this.bridge
          .getInstalledApps()
          .catch((): readonly InstalledApp[] => this.installedApps),
      ]);
      this.installedApps = apps;
      this.applySnapshot(snap);
      if (showToast) {
        this.showToast('Apps & rules refreshed');
      }
    } finally {
      this.blockingRefreshing = false;
      this.emitChange();
    }
  }

  reloadOrStop(): void {
    const tab = this.activeTab;
    const internalKind = parseInternalPage(tab.url);
    if (internalKind !== null) {
      if (internalKind === 'blocking') {
        void this.refreshBlockingPage(true);
      } else if (internalKind === 'activity' && this.cloudStatus?.signedIn) {
        void this.loadActivityOverview({flush: true});
      } else {
        void this.refreshSnapshot();
      }
      return;
    }
    if (tab.networkError !== null || tab.sslErrorHost !== null) {
      this.updateTab(tab.id, {
        networkError: null,
        sslErrorHost: null,
        loading: true,
        progress: 20,
      });
      this.syncAndroidActiveTab();
      this.bridge.nativeTabOpen(tab.id, tab.url, tab.incognito);
      this.emitChange();
      return;
    }
    this.bridge.nativeTabNav(tab.id, tab.loading ? 'stop' : 'reload');
  }

  leaveBlockedPage(): void {
    if (this.hostInfo.chromeExtension) {
      if (window.history.length > 1) {
        window.history.back();
      } else {
        window.location.href = 'https://www.google.com';
      }
      return;
    }
    const tab = this.activeTab;
    if (tab.canGoBack) {
      this.updateTab(tab.id, {
        blockedUrl: null,
        networkError: null,
        sslErrorHost: null,
      });
      this.syncAndroidActiveTab();
      this.bridge.nativeTabNav(tab.id, 'back');
      this.emitChange();
      return;
    }
    void this.navigateActiveTab(NEW_TAB_URL);
  }

  viewPageSource(targetUrl = this.activeTab.url): void {
    this.closeTransientMenus();
    const inner = unwrapViewSource(targetUrl);
    if (!isHttpUrl(inner)) {
      return;
    }
    void this.openTab(`view-source:${inner}`, true, this.activeTabId);
  }

  printActiveTab(): void {
    const tab = this.activeTab;
    this.closeTransientMenus();
    if (parseInternalPage(tab.url) !== null) {
      window.print();
      return;
    }
    this.bridge.nativeTabPrint(tab.id);
  }

  saveActiveTab(): void {
    const tab = this.activeTab;
    this.closeTransientMenus();
    if (!isHttpUrl(unwrapViewSource(tab.url))) {
      return;
    }
    this.bridge.nativeTabSavePage(tab.id);
  }

  async clearActiveSiteData(): Promise<void> {
    const tab = this.activeTab;
    this.closeTransientMenus();
    if (!isHttpUrl(unwrapViewSource(tab.url))) {
      return;
    }
    await this.bridge.clearSiteData(tab.url, tab.incognito).catch(() => {});
    this.showToast('Cookies and site data cleared');
    this.reloadOrStop();
  }

  async proceedPastSslWarning(): Promise<void> {
    const tab = this.activeTab;
    if (!tab.sslErrorHost) {
      return;
    }
    await this.bridge.allowInsecureHost(tab.sslErrorHost);
    this.updateTab(tab.id, {
      sslErrorHost: null,
      networkError: null,
      loading: true,
      progress: 25,
    });
    this.syncAndroidActiveTab();
    this.bridge.nativeTabOpen(tab.id, tab.url, tab.incognito);
    this.emitChange();
  }

  async pasteAndGo(): Promise<void> {
    const text = (await this.bridge.readClipboardText().catch(() => '')).trim();
    if (!text) {
      this.showToast('Clipboard is empty');
      return;
    }
    await this.navigateActiveTab(text);
  }

  toggleDesktopMode(): void {
    const tab = this.activeTab;
    const next = !tab.desktopMode;
    this.updateTab(tab.id, {desktopMode: next});
    this.closeTransientMenus();
    this.bridge.nativeTabSetDesktopMode(tab.id, next);
    this.showToast(next ? 'Desktop site on' : 'Mobile site on');
  }

  applyNativeTabEvent(ev: NativeTabEvent): void {
    const existing = this.tabs.find((t) => t.id === ev.tabId);
    if (!existing) {
      return;
    }
    const isInternalOrBlocked =
      parseInternalPage(existing.url) !== null || existing.blockedUrl !== null;
    if (isInternalOrBlocked && ev.blockedUrl === undefined) {
      return;
    }
    let nextUrl = existing.url;
    let urlChanged = false;
    if (
      ev.url &&
      isNavigableWebUrl(ev.url) &&
      parseInternalPage(existing.url) === null
    ) {
      urlChanged = ev.url !== existing.url;
      nextUrl = ev.url;
    }
    const sameHost = urlChanged && hostOf(nextUrl) === hostOf(existing.url);
    const fallbackForUrl = defaultTitleForUrl(nextUrl);
    const hasRichExistingTitle =
      existing.title !== '' &&
      existing.title !== defaultTitleForUrl(existing.url) &&
      existing.title !== existing.url;
    const nextTitle =
      ev.title && ev.title !== 'about:blank'
        ? ev.title
        : urlChanged
          ? sameHost && hasRichExistingTitle
            ? existing.title
            : fallbackForUrl
          : existing.title;

    let nextHistory = existing.internalHistory;
    let nextIndex = existing.internalIndex;
    if (urlChanged) {
      const currentAtIdx = existing.internalHistory[existing.internalIndex];
      if (currentAtIdx !== nextUrl) {
        const prevIdx = existing.internalHistory.lastIndexOf(
          nextUrl,
          existing.internalIndex,
        );
        if (prevIdx !== -1 && existing.internalIndex - prevIdx <= 2) {
          nextIndex = prevIdx;
        } else {
          const trimmed = existing.internalHistory.slice(
            0,
            existing.internalIndex + 1,
          );
          trimmed.push(nextUrl);
          nextHistory = trimmed.slice(-30);
          nextIndex = nextHistory.length - 1;
        }
      }
    }

    let nextReferrerHost = existing.referrerHost || 'direct';
    if (urlChanged && isNavigableWebUrl(nextUrl)) {
      const prevHost = isNavigableWebUrl(existing.url)
        ? hostOf(existing.url)
        : '';
      const destHost = hostOf(nextUrl);
      if (destHost && destHost !== prevHost) {
        nextReferrerHost = prevHost || 'direct';
      }
    }

    this.updateTab(ev.tabId, {
      url: nextUrl,
      title: nextTitle,
      loading: ev.loading ?? existing.loading,
      progress: ev.progress ?? existing.progress,
      canGoBack: ev.canGoBack ?? existing.canGoBack,
      canGoForward: ev.canGoForward ?? existing.canGoForward,
      audible: ev.audible ?? existing.audible,
      referrerHost: nextReferrerHost,
      internalHistory: nextHistory,
      internalIndex: nextIndex,
      blockedUrl:
        ev.blockedUrl !== undefined ? ev.blockedUrl : existing.blockedUrl,
      networkError:
        ev.networkError !== undefined ? ev.networkError : existing.networkError,
      sslErrorHost:
        ev.sslErrorHost !== undefined ? ev.sslErrorHost : existing.sslErrorHost,
    });

    if (ev.tabId === this.activeTabId) {
      if (urlChanged && !this.omniboxFocused) {
        this.omniboxDraft = displayOmniboxUrl(nextUrl);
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
      if (
        ev.blockedUrl !== undefined ||
        ev.networkError !== undefined ||
        ev.sslErrorHost !== undefined
      ) {
        this.syncAndroidActiveTab();
      }
    }

    if (urlChanged || ev.audible !== undefined) {
      if (urlChanged) {
        this.persistTabs();
      }
      reportOpenTabsForTelemetry(this);
    }
    this.emitChange();
  }

  // ---------------------------------------------------------------------------
  // Omnibox Autocomplete (Android Chrome Toolbar)
  // ---------------------------------------------------------------------------

  setOmniboxFocus(focused: boolean): void {
    this.omniboxFocused = focused;
    this.omniboxSelectedIndex = 0;
    if (focused) {
      this.sitePopoverOpen = false;
      this.appMenuOpen = false;
      this.omniboxDraft = displayOmniboxUrl(this.activeTab.url);
      void this.updateOmniboxSuggestions(this.omniboxDraft);
    } else {
      this.omniboxSuggestions = [];
      this.omniboxDraft = displayOmniboxUrl(this.activeTab.url);
    }
    this.emitChange();
  }

  setOmniboxDraft(value: string): void {
    this.omniboxDraft = value;
    this.omniboxSelectedIndex = 0;
    void this.updateOmniboxSuggestions(value);
    this.emitChange();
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
    this.emitChange();
  }

  private async updateOmniboxSuggestions(rawQuery: string): Promise<void> {
    const q = rawQuery.trim();
    const seq = ++this.suggestionSeq;
    if (!q) {
      this.omniboxSuggestions = [];
      this.emitChange();
      return;
    }

    const lower = q.toLowerCase();
    const localItems: OmniboxSuggestion[] = [];
    const seen = new Set<string>();
    const seenHosts = new Set<string>();

    const searchLabel = `${SEARCH_ENGINES[this.searchEngine].label} Search`;
    const isUrl = looksLikeUrl(q);
    const directHost = isUrl ? hostOf(q) : '';
    localItems.push({
      kind: isUrl ? 'navigate' : 'search',
      label: q,
      secondary: isUrl ? directHost || 'Open website' : searchLabel,
      value: q,
      faviconDomain: directHost || undefined,
    });
    seen.add(q.toLowerCase());
    if (directHost) {
      seenHosts.add(directHost);
    }

    const formatCleanSecondary = (rawUrl: string): string =>
      displayOmniboxUrl(rawUrl).replace(/^https?:\/\//i, '').replace(/\/$/, '');

    for (const openTab of this.tabs) {
      if (
        openTab.id === this.activeTabId ||
        parseInternalPage(openTab.url) !== null ||
        !isHttpUrl(openTab.url)
      ) {
        continue;
      }
      const tabKey = openTab.url.toLowerCase();
      const tabHost = hostOf(openTab.url);
      if (
        !seen.has(tabKey) &&
        (tabKey.includes(lower) ||
          openTab.title.toLowerCase().includes(lower) ||
          tabHost.startsWith(lower))
      ) {
        seen.add(tabKey);
        const cleanUrl = formatCleanSecondary(openTab.url);
        localItems.push({
          kind: 'tab',
          label: openTab.title.trim() || cleanUrl,
          secondary: cleanUrl,
          value: openTab.url,
          faviconDomain: tabHost || undefined,
          tabId: openTab.id,
        });
        if (localItems.length >= 3) break;
      }
    }

    const internalRoutes: ReadonlyArray<{
      readonly label: string;
      readonly url: string;
      readonly keywords: readonly string[];
    }> = [
      {
        label: 'Blocking',
        url: BLOCKING_URL,
        keywords: ['blocking', 'lists', 'block', 'dorabora://blocking'],
      },
      {
        label: 'Activity',
        url: ACTIVITY_URL,
        keywords: [
          'activity',
          'stats',
          'screen time',
          'dorabora://activity',
          'chrome://activity',
        ],
      },
      {
        label: 'Bookmarks',
        url: BOOKMARKS_URL,
        keywords: ['bookmarks', 'dorabora://bookmarks', 'chrome://bookmarks'],
      },
      {
        label: 'History',
        url: HISTORY_URL,
        keywords: ['history', 'dorabora://history', 'chrome://history'],
      },
      {
        label: 'Downloads',
        url: DOWNLOADS_URL,
        keywords: ['downloads', 'dorabora://downloads', 'chrome://downloads'],
      },
      {
        label: 'Settings',
        url: SETTINGS_URL,
        keywords: ['settings', 'dorabora://settings', 'chrome://settings'],
      },
    ];
    for (const route of internalRoutes) {
      if (
        route.keywords.some(
          (kw) => kw.startsWith(lower) || route.url.includes(lower),
        ) &&
        !seen.has(route.url)
      ) {
        localItems.push({
          kind: 'internal',
          label: route.label,
          secondary: route.url,
          value: route.url,
        });
        seen.add(route.url);
      }
    }

    if (this.snapshot) {
      const sortedBookmarks = [...this.snapshot.bookmarks].sort((a, b) => {
        const aHost = hostOf(a.url).startsWith(lower) ? 0 : 1;
        const bHost = hostOf(b.url).startsWith(lower) ? 0 : 1;
        return aHost - bHost;
      });
      for (const bm of sortedBookmarks) {
        if (
          (bm.url.toLowerCase().includes(lower) ||
            bm.title.toLowerCase().includes(lower)) &&
          !seen.has(bm.url.toLowerCase())
        ) {
          seen.add(bm.url.toLowerCase());
          const bmHost = hostOf(bm.url);
          if (bmHost) seenHosts.add(bmHost);
          const cleanUrl = formatCleanSecondary(bm.url);
          localItems.push({
            kind: 'bookmark',
            label: bm.title || cleanUrl,
            secondary: cleanUrl,
            value: bm.url,
            faviconDomain: bmHost || undefined,
          });
        }
        if (localItems.length >= 5) break;
      }

      const historyEntries =
        this.snapshot.history_entries &&
        this.snapshot.history_entries.length > 0
          ? this.snapshot.history_entries
          : this.snapshot.history.map((url) => ({
              url,
              title: '',
              visited_ms: 0,
            }));
      const sortedHistory = [...historyEntries].sort((a, b) => {
        const aHost = hostOf(a.url).startsWith(lower) ? 0 : 1;
        const bHost = hostOf(b.url).startsWith(lower) ? 0 : 1;
        return aHost - bHost;
      });
      for (const entry of sortedHistory) {
        const key = entry.url.toLowerCase();
        if (
          !seen.has(key) &&
          (key.includes(lower) || entry.title.toLowerCase().includes(lower))
        ) {
          seen.add(key);
          const hHost = hostOf(entry.url);
          if (hHost) seenHosts.add(hHost);
          const cleanUrl = formatCleanSecondary(entry.url);
          localItems.push({
            kind: 'history',
            label: entry.title.trim() || cleanUrl,
            secondary: entry.title.trim() ? cleanUrl : undefined,
            value: entry.url,
            faviconDomain: hHost || undefined,
          });
        }
        if (localItems.length >= 6) break;
      }
    }

    const popularSites: Array<{
      readonly label: string;
      readonly domain: string;
      readonly aliases?: readonly string[];
    }> = [
      {label: 'YouTube', domain: 'youtube.com', aliases: ['yt']},
      {
        label: 'YouTube Music',
        domain: 'music.youtube.com',
        aliases: ['yt music'],
      },
      {
        label: 'Google Docs',
        domain: 'docs.google.com',
        aliases: ['docs', 'gdocs'],
      },
      {
        label: 'Google Drive',
        domain: 'drive.google.com',
        aliases: ['drive', 'gdrive'],
      },
      {label: 'Google Sheets', domain: 'sheets.google.com', aliases: ['sheets']},
      {label: 'Gmail', domain: 'mail.google.com', aliases: ['gmail', 'mail']},
      {
        label: 'Google Calendar',
        domain: 'calendar.google.com',
        aliases: ['calendar'],
      },
      {label: 'Google Maps', domain: 'maps.google.com', aliases: ['maps']},
      {label: 'GitHub', domain: 'github.com'},
      {label: 'ChatGPT', domain: 'chatgpt.com', aliases: ['openai']},
      {label: 'Claude', domain: 'claude.ai', aliases: ['anthropic']},
      {label: 'Wikipedia', domain: 'wikipedia.org', aliases: ['wiki']},
      {label: 'Notion', domain: 'notion.so'},
      {label: 'Figma', domain: 'figma.com'},
      {label: 'Stack Overflow', domain: 'stackoverflow.com'},
      {label: 'Amazon', domain: 'amazon.fr'},
      {label: 'Le Monde', domain: 'lemonde.fr'},
      {label: 'Hacker News', domain: 'news.ycombinator.com'},
    ];
    if (this.snapshot) {
      for (const svc of this.snapshot.services) {
        if (
          svc.domain &&
          !popularSites.some((p) => p.domain === svc.domain)
        ) {
          popularSites.push({label: svc.label, domain: svc.domain});
        }
      }
    }
    const blockedSet = new Set(this.snapshot?.effective_blocked_web ?? []);
    const matchedSites = popularSites
      .filter((site) => {
        if (seenHosts.has(site.domain) || blockedSet.has(site.domain)) {
          return false;
        }
        const labelLow = site.label.toLowerCase();
        const domLow = site.domain.toLowerCase();
        return (
          domLow.startsWith(lower) ||
          labelLow.startsWith(lower) ||
          labelLow.split(/\s+/).some((w) => w.startsWith(lower)) ||
          (site.aliases?.some((a) => a.startsWith(lower)) ?? false)
        );
      })
      .sort((a, b) => {
        const aDom = a.domain.startsWith(lower) ? 0 : 1;
        const bDom = b.domain.startsWith(lower) ? 0 : 1;
        return aDom - bDom;
      });
    for (const site of matchedSites.slice(0, 2)) {
      const siteUrl = `https://${site.domain}`;
      if (!seen.has(siteUrl)) {
        seen.add(siteUrl);
        seen.add(site.domain);
        seenHosts.add(site.domain);
        localItems.push({
          kind: 'navigate',
          label: site.label,
          secondary: site.domain,
          value: siteUrl,
          faviconDomain: site.domain,
        });
      }
    }

    this.omniboxSuggestions = localItems;
    this.emitChange();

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
      const cleanLow = clean.toLowerCase();
      if (clean && !seen.has(cleanLow)) {
        seen.add(cleanLow);
        const remoteIsUrl = looksLikeUrl(clean);
        const remoteHost = remoteIsUrl ? hostOf(clean) : '';
        merged.push({
          kind: remoteIsUrl ? 'navigate' : 'search',
          label: clean,
          secondary: remoteIsUrl ? remoteHost || clean : searchLabel,
          value: remoteIsUrl ? `https://${remoteHost || clean}` : clean,
          faviconDomain: remoteHost || undefined,
        });
      }
      if (merged.length >= 8) break;
    }
    this.omniboxSuggestions = merged;
    this.emitChange();
  }

  // ---------------------------------------------------------------------------
  // Popovers, Draft Multi-Select List Editor, Dialogs & Find Bar
  // ---------------------------------------------------------------------------

  closeTransientMenus(): void {
    const hadAny =
      this.sitePopoverOpen ||
      this.appMenuOpen ||
      this.navHistoryPopover !== null ||
      this.omniboxFocused;
    this.sitePopoverOpen = false;
    this.appMenuOpen = false;
    this.navHistoryPopover = null;
    this.omniboxFocused = false;
    this.omniboxSuggestions = [];
    this.omniboxSelectedIndex = 0;
    if (hadAny) {
      this.emitChange();
    }
  }

  toggleSitePopover(): void {
    const next = !this.sitePopoverOpen;
    this.closeTransientMenus();
    this.sitePopoverOpen = next;
    this.emitChange();
  }

  toggleAppMenu(): void {
    const next = !this.appMenuOpen;
    this.closeTransientMenus();
    this.appMenuOpen = next;
    this.emitChange();
  }

  openListDetail(listId: string): void {
    this.openedListId = listId;
    this.listRulePickerOpen = false;
    this.listRulePickerQuery = '';
    this.listDraftMembers.clear();
    this.emitChange();
  }

  closeOpenedList(): void {
    this.openedListId = null;
    this.listRulePickerOpen = false;
    this.listRulePickerQuery = '';
    this.listDraftMembers.clear();
    this.emitChange();
  }

  openListRulePicker(_listId: string): void {
    this.listDraftMembers = new Set();
    this.listRulePickerQuery = '';
    this.listRulePickerOpen = true;
    void this.refreshInstalledApps();
    this.emitChange();
  }

  cancelListRulePicker(): void {
    this.listRulePickerOpen = false;
    this.listRulePickerQuery = '';
    this.listDraftMembers.clear();
    this.emitChange();
  }

  toggleDraftListFacet(facet: string): void {
    if (this.listDraftMembers.has(facet)) {
      this.listDraftMembers.delete(facet);
    } else {
      this.listDraftMembers.add(facet);
    }
    this.emitChange();
  }

  commitDraftListChanges(listId: string): Promise<void> {
    return commitDraftListChangesAction(this, listId);
  }

  setListRulePickerTab(tab: 'websites' | 'apps' | 'blocklists'): void {
    this.listRulePickerTab = tab;
    this.emitChange();
  }

  setListRulePickerQuery(query: string): void {
    this.listRulePickerQuery = query;
    this.emitChange();
  }

  setPageSearchQuery(query: string): void {
    this.pageSearchQuery = query;
    this.emitChange();
  }

  toggleShowSystemApps(): void {
    this.showSystemApps = !this.showSystemApps;
    this.emitChange();
  }

  openFindBar(): void {
    this.closeTransientMenus();
    this.findBarOpen = true;
    this.emitChange();
  }

  closeFindBar(): void {
    this.findBarOpen = false;
    this.findQuery = '';
    this.findMatchInfo = null;
    this.bridge.nativeTabClearFind(this.activeTab.id);
    this.emitChange();
  }

  runFind(query: string, forward = true): void {
    this.findQuery = query;
    const tab = this.activeTab;
    if (!query) {
      this.findMatchInfo = null;
      this.bridge.nativeTabClearFind(tab.id);
      this.emitChange();
      return;
    }
    this.bridge.nativeTabFind(tab.id, query, forward);
    this.emitChange();
  }

  openDialog(dialog: ModalDialogState): void {
    this.closeTransientMenus();
    this.dialog = dialog;
    if (dialog.kind === 'schedule') {
      this.dialogScheduleHoursEnabled = Boolean(
        this.snapshot?.windows[dialog.key],
      );
    } else if (dialog.kind === 'delay') {
      this.dialogDelayDraft =
        dialog.listId !== null
          ? (this.snapshot?.list_delays[dialog.listId] ?? null)
          : (this.snapshot?.delay_minutes ?? 0);
      this.dialogDelayCustomText = '';
      this.dialogDelayConfirming = false;
    }
    this.emitChange();
  }

  selectDialogDelayDraft(minutes: number | null): void {
    this.dialogDelayDraft = minutes;
    this.dialogDelayCustomText = '';
    this.dialogDelayConfirming = false;
    this.emitChange();
  }

  setDialogDelayCustomText(raw: string): void {
    this.dialogDelayCustomText = raw;
    this.dialogDelayConfirming = false;
    const trimmed = raw.trim();
    if (trimmed === '') {
      if (this.dialog.kind === 'delay') {
        this.dialogDelayDraft =
          this.dialog.listId !== null
            ? (this.snapshot?.list_delays[this.dialog.listId] ?? null)
            : (this.snapshot?.delay_minutes ?? 0);
      }
    } else {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed >= 0) {
        this.dialogDelayDraft = Math.round(parsed);
      }
    }
    this.emitChange();
  }

  cancelDialogDelayConfirm(): void {
    this.dialogDelayConfirming = false;
    this.emitChange();
  }

  async stageOrApplyDialogDelay(): Promise<void> {
    if (this.dialog.kind !== 'delay' || !this.snapshot) {
      return;
    }
    const currentRaw =
      this.dialog.listId !== null
        ? (this.snapshot.list_delays[this.dialog.listId] ?? null)
        : this.snapshot.delay_minutes;
    if (this.dialogDelayDraft === currentRaw) {
      this.closeDialog();
      return;
    }
    const targetEffective =
      this.dialogDelayDraft ?? this.snapshot.delay_minutes;
    if (targetEffective > 0) {
      this.dialogDelayConfirming = true;
      this.emitChange();
      return;
    }
    await this.confirmDialogDelay();
  }

  async confirmDialogDelay(): Promise<void> {
    if (this.dialog.kind !== 'delay') {
      return;
    }
    this.dialogDelayConfirming = false;
    if (this.dialog.listId !== null) {
      await this.requestListDelay(this.dialog.listId, this.dialogDelayDraft);
    } else {
      await this.requestDelay(this.dialogDelayDraft ?? 0);
    }
  }

  setDialogScheduleHoursEnabled(enabled: boolean): void {
    this.dialogScheduleHoursEnabled = enabled;
    this.emitChange();
  }

  closeDialog(): void {
    this.dialog = {kind: 'none'};
    this.emitChange();
  }

  setMobileTabsOpen(open: boolean): void {
    if (open) {
      this.closeTransientMenus();
    }
    this.mobileTabsOpen = open;
    this.emitChange();
  }

  syncAndroidActiveTab(): void {
    if (this.hostInfo.chromeExtension) {
      return;
    }
    const tab = this.activeTab;
    const showNativeWeb =
      this.mobileActiveSpace === 'browser' &&
      !this.mobileTabsOpen &&
      isNavigableWebUrl(tab.url) &&
      parseInternalPage(tab.url) === null &&
      tab.blockedUrl === null &&
      tab.networkError === null &&
      tab.sslErrorHost === null;
    this.bridge.nativeTabSelect(showNativeWeb ? tab.id : null);
    this.syncAndroidOverlayBounds();
  }

  private syncAndroidOverlayBounds(): void {
    if (this.hostInfo.chromeExtension) {
      return;
    }
    const tab = this.activeTab;
    const needsFullScreenUi =
      this.mobileActiveSpace === 'blocking' ||
      parseInternalPage(tab.url) !== null ||
      tab.blockedUrl !== null ||
      tab.networkError !== null ||
      tab.sslErrorHost !== null ||
      this.omniboxFocused ||
      this.sitePopoverOpen ||
      this.appMenuOpen ||
      this.navHistoryPopover !== null ||
      this.mobileTabsOpen ||
      this.findBarOpen ||
      this.dialog.kind !== 'none' ||
      this.onboardingGateStep !== null;
    this.bridge.setOverlayExpanded(needsFullScreenUi);
  }

  handleSystemBack(): boolean {
    if (this.onboardingGateStep !== null) {
      return true;
    }
    if (this.dialog.kind !== 'none') {
      this.closeDialog();
      return true;
    }
    if (
      parseInternalPage(this.activeTab.url) === 'settings' &&
      this.settingsSubpage !== null
    ) {
      this.settingsSubpage = null;
      this.emitChange();
      return true;
    }
    if (
      this.sitePopoverOpen ||
      this.appMenuOpen ||
      this.navHistoryPopover !== null ||
      this.omniboxFocused
    ) {
      this.closeTransientMenus();
      this.emitChange();
      return true;
    }
    if (this.findBarOpen) {
      this.closeFindBar();
      return true;
    }
    if (this.mobileTabsOpen) {
      this.mobileTabsOpen = false;
      this.emitChange();
      return true;
    }
    if (
      this.hostInfo.platform === 'android' &&
      this.mobileActiveSpace === 'blocking'
    ) {
      if (this.listRulePickerOpen) {
        this.cancelListRulePicker();
      } else if (this.openedListId !== null) {
        this.closeOpenedList();
      } else {
        this.mobileActiveSpace = 'browser';
        this.syncAndroidActiveTab();
        this.emitChange();
      }
      return true;
    }
    const tab = this.activeTab;
    const internalKind = parseInternalPage(tab.url);
    if (internalKind === 'blocking') {
      if (this.listRulePickerOpen) {
        this.cancelListRulePicker();
      } else if (this.openedListId !== null) {
        this.closeOpenedList();
      } else {
        this.leaveInternalPage();
      }
      return true;
    }
    if (internalKind !== null && internalKind !== 'newtab') {
      this.leaveInternalPage();
      return true;
    }
    if (
      tab.blockedUrl !== null ||
      tab.networkError !== null ||
      tab.sslErrorHost !== null
    ) {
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
  // Snapshot Application, Bookmarks/History/Downloads & Blocking Delegates
  // ---------------------------------------------------------------------------

  async refreshSnapshot(): Promise<void> {
    const snap = await this.bridge.getSnapshot();
    this.applySnapshot(snap);
  }

  applySnapshot(snap: Snapshot, forceReloadAllCosmetics = false): void {
    const hadPreviousSnapshot = this.snapshot !== null;
    const prevEffective = new Set(
      this.snapshot?.effective_enabled_elements ?? [],
    );
    const nextEffective = new Set(snap.effective_enabled_elements);

    const changedCosmeticSites = new Set<string>();
    if (hadPreviousSnapshot) {
      for (const id of nextEffective) {
        if (!prevEffective.has(id)) {
          const site = id.split('|')[0];
          if (site) changedCosmeticSites.add(site);
        }
      }
      for (const id of prevEffective) {
        if (!nextEffective.has(id)) {
          const site = id.split('|')[0];
          if (site) changedCosmeticSites.add(site);
        }
      }
    }

    this.snapshot = snap;

    if (!this.hostInfo.chromeExtension) {
      for (const t of this.tabs) {
        if (!isNavigableWebUrl(t.url)) continue;
        const checkedUrl = t.url;
        const tabId = t.id;
        void this.bridge
          .checkUrlBlocked(checkedUrl)
          .then((blocked) => {
            const live = this.tabs.find((cur) => cur.id === tabId);
            if (!live || live.url !== checkedUrl) return;
            if (blocked && live.blockedUrl === null) {
              this.updateTab(tabId, {
                blockedUrl: unwrapViewSource(checkedUrl),
                loading: false,
                audible: false,
              });
              this.syncAndroidActiveTab();
              this.emitChange();
            } else if (!blocked && live.blockedUrl !== null) {
              this.updateTab(tabId, {blockedUrl: null});
              this.bridge.nativeTabOpen(tabId, checkedUrl, live.incognito);
              this.syncAndroidActiveTab();
              this.emitChange();
            }
          })
          .catch(() => {});
      }

      if (forceReloadAllCosmetics || changedCosmeticSites.size > 0) {
        const targetSites = forceReloadAllCosmetics
          ? ('all' as const)
          : [...changedCosmeticSites];
        for (const t of this.tabs) {
          if (!isHttpUrl(t.url) || t.blockedUrl !== null) continue;
          if (
            targetSites === 'all' ||
            targetSites.some((site) => matchesDomain(hostOf(t.url), site))
          ) {
            this.bridge.nativeTabNav(t.id, 'reload');
          }
        }
      }
    }
    this.emitChange();
  }

  requestLockWeb(pattern: string, displayLabel?: string): void {
    requestLockWebAction(this, pattern, displayLabel);
  }

  requestLockPathRule(rawPattern: string, listId?: string): void {
    requestLockPathRuleAction(this, rawPattern, listId);
  }

  requestLockApp(appId: string, label?: string): void {
    requestLockAppAction(this, appId, label);
  }

  requestLockElement(elemId: string, friendlyName?: string): void {
    requestLockElementAction(this, elemId, friendlyName);
  }

  executeConfirmedLock(action: LockActionSpec): Promise<void> {
    return executeConfirmedLockAction(this, action);
  }

  async toggleBookmarkActiveTab(): Promise<void> {
    const tab = this.activeTab;
    const targetUrl = unwrapViewSource(tab.url);
    if (!isHttpUrl(targetUrl) || !this.snapshot) {
      return;
    }
    const existing = this.snapshot.bookmarks.find((b) => b.url === targetUrl);
    if (existing) {
      this.openDialog({
        kind: 'edit-bookmark',
        url: existing.url,
        title: existing.title,
        folder: existing.folder ?? '',
        isNew: false,
      });
      return;
    }
    const title = tab.title || hostOf(targetUrl);
    const snap = await this.bridge.addBookmark(targetUrl, title, '');
    this.applySnapshot(snap);
    this.openDialog({
      kind: 'edit-bookmark',
      url: targetUrl,
      title,
      folder: '',
      isNew: true,
    });
  }

  async saveBookmarkDetails(
    url: string,
    title: string,
    folder: string,
  ): Promise<void> {
    const cleanUrl = url.trim();
    if (!cleanUrl) return;
    const snap = await this.bridge.addBookmark(
      cleanUrl,
      title.trim() || hostOf(cleanUrl) || cleanUrl,
      folder.trim(),
    );
    this.applySnapshot(snap);
    this.closeDialog();
    this.showToast('Bookmark saved');
  }

  async removeBookmark(url: string): Promise<void> {
    const snap = await this.bridge.removeBookmark(url);
    this.applySnapshot(snap);
    if (this.dialog.kind === 'edit-bookmark' && this.dialog.url === url) {
      this.closeDialog();
    }
  }

  setBookmarkFolderFilter(folder: string): void {
    this.bookmarkFolderFilter = folder;
    this.emitChange();
  }

  exportBookmarksHtml(): void {
    if (!this.snapshot || this.snapshot.bookmarks.length === 0) {
      this.showToast('No bookmarks to export');
      return;
    }
    const htmlContent = exportBookmarksToNetscapeHtml(this.snapshot.bookmarks);
    const blob = new Blob([htmlContent], {type: 'text/html;charset=utf-8'});
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `bookmarks_${new Date().toISOString().slice(0, 10)}.html`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
    this.showToast('Bookmarks exported to HTML');
  }

  async importBookmarksHtml(rawHtml: string): Promise<void> {
    const parsed = parseNetscapeBookmarksHtml(rawHtml);
    if (parsed.length === 0) {
      this.showToast('No valid bookmarks found in HTML file');
      return;
    }
    const snap = await this.bridge.importBookmarks(parsed);
    this.applySnapshot(snap);
    this.showToast(
      `Imported ${parsed.length} ${parsed.length === 1 ? 'bookmark' : 'bookmarks'}`,
    );
  }

  async removeHistoryEntry(url: string, visitedMs?: number): Promise<void> {
    const snap = await this.bridge.removeHistoryEntry(url, visitedMs);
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
    await this.withBusyKey(`web:${pattern}`, async () => {
      const snap = blocked
        ? await this.bridge.blockWeb(pattern)
        : await this.bridge.unblockWeb(pattern);
      this.applySnapshot(snap);
    });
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
    await this.withBusyKey(`web:${pattern}`, async () => {
      const snap = await this.bridge.deleteUserRule(pattern);
      this.applySnapshot(snap);
    });
  }

  async setAppBlocked(appId: string, blocked: boolean): Promise<void> {
    await this.withBusyKey(`app:${appId}`, async () => {
      const snap = blocked
        ? await this.bridge.blockApp(appId)
        : await this.bridge.unblockApp(appId);
      this.applySnapshot(snap);
    });
  }

  async setElementEnabled(id: string, enabled: boolean): Promise<void> {
    await this.withBusyKey(`elem:${id}`, async () => {
      const snap = enabled
        ? await this.bridge.enableElement(id)
        : await this.bridge.disableElement(id);
      this.applySnapshot(snap);
    });
  }

  async requestDelay(minutes: number): Promise<void> {
    const snap = await this.bridge.requestDelay(minutes);
    this.applySnapshot(snap);
    this.closeDialog();
  }

  async requestUninstall(): Promise<void> {
    const snap = await this.bridge.requestUninstall();
    this.applySnapshot(snap);
    this.showToast(
      snap.uninstall_authorized
        ? 'Uninstall unlocked'
        : 'Uninstall timer started',
    );
  }

  async cancelUninstall(): Promise<void> {
    const snap = await this.bridge.cancelUninstall();
    this.applySnapshot(snap);
    this.showToast('Uninstall cancelled');
  }

  async completeUninstall(): Promise<void> {
    const ok = await this.bridge.completeUninstall();
    if (!ok) {
      this.showToast('Wait timer has not finished yet');
    }
  }

  async requestListDelay(listId: string, minutes: number | null): Promise<void> {
    const snap = await this.bridge.requestListDelay(listId, minutes);
    this.applySnapshot(snap);
    this.closeDialog();
  }

  requestSchedule(
    key: string,
    windowRule: WindowRule | null,
    quotaMinutes: number | null,
  ): Promise<void> {
    return requestScheduleAction(this, key, windowRule, quotaMinutes);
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
      this.listRulePickerOpen = false;
      this.listDraftMembers.clear();
    }
    this.applySnapshot(snap);
  }

  importBlocklist(
    name: string,
    url: string,
    targetListId?: string,
  ): Promise<void> {
    return importBlocklistAction(this, name, url, targetListId);
  }

  async cancelImportedListRemoval(listId: string): Promise<void> {
    const snap = await this.bridge.cancelImportedListRemoval(listId);
    this.applySnapshot(snap);
    this.showToast('Unlock cancelled. Stays blocked');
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
    this.updateStatus = 'Checking for updates…';
    this.emitChange();
    try {
      this.updateStatus = await this.bridge.checkForUpdates();
    } catch (err) {
      this.updateStatus =
        err instanceof Error ? err.message : 'Update check failed';
    }
    this.emitChange();
  }

  async devFastForwardPending(): Promise<void> {
    const snap = await this.bridge.devFastForwardPending();
    this.applySnapshot(snap, true);
    this.showToast('Wait timers skipped (DEV)');
  }

  async devResetState(): Promise<void> {
    const snap = await this.bridge.devResetState();
    this.applySnapshot(snap, true);
    this.showToast('Local test rules reset');
  }

  // ---------------------------------------------------------------------------
  // 1-second Ticker (Android Quota Metering + Pending Countdown Refresh)
  // ---------------------------------------------------------------------------

  private tickInFlight = false;

  private onSecondTick(): void {
    this.nowMs = Date.now();
    const tab = this.activeTab;
    if (
      !this.hostInfo.chromeExtension &&
      !this.tickInFlight &&
      !document.hidden &&
      isHttpUrl(tab.url) &&
      tab.blockedUrl === null &&
      parseInternalPage(tab.url) === null &&
      hasApplicableWebQuota(tab.url, this.snapshot)
    ) {
      this.tickInFlight = true;
      void this.bridge
        .tickUsage(tab.url, 1)
        .then((res) => {
          if (res.url_now_blocked || res.newly_hidden_elements.length > 0) {
            void this.refreshSnapshot();
          }
        })
        .catch(() => {})
        .finally(() => {
          this.tickInFlight = false;
        });
    }

    if (hasDuePendingAction(this.snapshot, this.nowMs)) {
      void this.refreshSnapshot();
    } else if (hasAnyPendingAction(this.snapshot)) {
      this.emitChange();
    }
  }
}

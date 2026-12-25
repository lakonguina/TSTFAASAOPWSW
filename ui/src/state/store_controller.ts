/**
 * @fileoverview Central reactive StoreController driving the Lit Chrome WebUI.
 *
 * Implements unidirectional data flow, Material You tonal theme persistence,
 * systematic lock confirmations, draft multi-select list editing, system-app
 * safety filtering, tab audio/pin/reorder/tear-off, and diff-based cosmetic reloads.
 */

import type {HostBridge, NativeTabEvent} from '../bridge/host_bridge.ts';
import type {
  BrowserTab,
  CloudAccountStatus,
  CloudActivityOverview,
  ColorMode,
  CoreMeta,
  DevicePreset,
  HostInfo,
  InstalledApp,
  LiveDownloadProgress,
  LockActionSpec,
  ModalDialogState,
  NavHistoryPopoverState,
  OmniboxSuggestion,
  PermissionPromptRequest,
  SearchEngineId,
  ServiceDef,
  SettingsSection,
  SitePermissionDecision,
  SitePermissionsSnapshot,
  Snapshot,
  StartupMode,
  TabContextMenuState,
  ThemeSeed,
  WindowRule,
} from '../model/types.ts';
import {
  exportBookmarksToNetscapeHtml,
  parseNetscapeBookmarksHtml,
} from '../utils/bookmarks_io.ts';
import {
  displayListName,
  effectiveDelayForFacet,
  formatFacetLabel,
  hasAnyPendingAction,
  hasApplicableWebQuota,
  hasDuePendingAction,
  isSystemUtilityApp,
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

/** Interface exposed by `<dorabora-app>` to drive inline Electron `<webview>` tags. */
export interface InlineWebviewDriver {
  navigate(tabId: string, url: string): void;
  navAction(tabId: string, action: 'back' | 'forward' | 'reload' | 'stop'): void;
  setZoom(tabId: string, factor: number): void;
  setAudioMuted(tabId: string, muted: boolean): void;
  setDesktopMode(tabId: string, desktopMode: boolean): void;
  findInPage(tabId: string, query: string, forward: boolean): void;
  clearFind(tabId: string): void;
  reloadMatchingDomains(domains: readonly string[] | 'all'): void;
  getWebContentsId(tabId: string): number | null;
}

export const CHROME_DEVICE_PRESETS: readonly DevicePreset[] = [
  {id: 'responsive', label: 'Responsive', width: 400, height: 800, dpr: 2, mobile: false},
  {id: 'iphone-se', label: 'iPhone SE', width: 375, height: 667, dpr: 2, mobile: true},
  {id: 'iphone-11', label: 'iPhone 11 / XR', width: 414, height: 896, dpr: 2, mobile: true},
  {id: 'iphone-14-pro', label: 'iPhone 12 / 13 / 14 Pro', width: 390, height: 844, dpr: 3, mobile: true},
  {id: 'iphone-14-pro-max', label: 'iPhone 14 Pro Max', width: 430, height: 932, dpr: 3, mobile: true},
  {id: 'pixel-9', label: 'Pixel 7 / Pixel 9', width: 412, height: 915, dpr: 2.625, mobile: true},
  {id: 'galaxy-s20', label: 'Samsung Galaxy S20 Ultra', width: 412, height: 915, dpr: 3.5, mobile: true},
  {id: 'ipad-mini', label: 'iPad Mini', width: 768, height: 1024, dpr: 2, mobile: true},
  {id: 'ipad-air', label: 'iPad Air', width: 820, height: 1180, dpr: 2, mobile: true},
  {id: 'ipad-pro', label: 'iPad Pro', width: 1024, height: 1366, dpr: 2, mobile: true},
  {id: 'nest-hub', label: 'Nest Hub', width: 1024, height: 600, dpr: 2, mobile: true},
];

export type StateListener = () => void;

const STORAGE_THEME_SEED = 'dorabora.themeSeed';
const STORAGE_COLOR_MODE = 'dorabora.colorMode';
const STORAGE_SEARCH_ENGINE = 'dorabora.searchEngine';
const STORAGE_STARTUP_MODE = 'dorabora.startupMode';
const STORAGE_BOOKMARKS_BAR = 'dorabora.bookmarksBar';
const STORAGE_ASK_DOWNLOAD_PATH = 'dorabora.askDownloadPath';
const STORAGE_DEVTOOLS_WIDTH = 'dorabora.devtoolsWidth';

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
    inlineWebview: true,
    appVersion: '0.4.1',
    coreVersion: '0.1.0',
    isDev: false,
    devSystemDaemon: false,
    enforcementActive: true,
    enforcementSummary: '',
    webviewPartition: 'persist:dorabora-chromium',
  };

  meta: CoreMeta = {
    core_version: '0.1.0',
    element_catalog: [],
    delay_choices: [0, 5, 10, 20, 30, 60, 120, 360, 720, 1440],
    blocklist_presets: [],
  };

  snapshot: Snapshot | null = null;
  installedApps: readonly InstalledApp[] = [];
  liveDownloads: readonly LiveDownloadProgress[] = [];
  permissionPrompts: readonly PermissionPromptRequest[] = [];
  sitePermissions: SitePermissionsSnapshot = {defaults: {}, overrides: {}};

  // Docked split-pane DevTools & Device Emulation Toolbar state (Desktop PC)
  initialized = false;
  devtoolsWidth = 480;
  devtoolsPreviewUrl: string | null = null;
  deviceToolbarOpen = false;
  devicePresetId = 'iphone-11';
  deviceWidth = 414;
  deviceHeight = 896;
  deviceZoom: 'fit' | number = 'fit';

  // Material You Appearance & Browser preferences
  themeSeed: ThemeSeed = 'terracotta';
  colorMode: ColorMode = 'system';
  searchEngine: SearchEngineId = 'google';
  startupMode: StartupMode = 'restore';
  bookmarksBarVisible = true;
  askDownloadPath = false;
  private readonly darkMediaQuery = window.matchMedia(
    '(prefers-color-scheme: dark)',
  );

  // Secondary torn-off / Ctrl+N windows do not overwrite the primary window's saved tabs
  private isSecondaryWindow = false;
  readonly windowToken = `win-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  private readonly transferredOutTabIds = new Set<string>();

  tabs: BrowserTab[] = [];
  activeTabId = '';
  private nextTabId = 1;
  private readonly closedTabUrls: string[] = [];
  tabContextMenu: TabContextMenuState | null = null;
  navHistoryPopover: NavHistoryPopoverState | null = null;
  draggingTabId: string | null = null;

  // Chrome Omnibox state
  omniboxFocused = false;
  omniboxDraft = '';
  omniboxSuggestions: readonly OmniboxSuggestion[] = [];
  omniboxSelectedIndex = 0;
  private suggestionSeq = 0;
  private readonly tabNavSeq = new Map<string, number>();

  // Chrome Popovers & Full-Screen Internal Pages (`dorabora://blocking`, `dorabora://bookmarks`, etc.)
  sitePopoverOpen = false;
  appMenuOpen = false;
  bookmarkFolderFilter = '';
  openBookmarkBarFolder: string | null = null;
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
  cloudApiUrlDraft = '';
  cloudExcludedDraft = '';
  termsCheckboxChecked = false;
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
  hoverUrl = '';
  toastMessage = '';
  nowMs = Date.now();

  private readonly busyRuleKeys = new Set<string>();
  private inlineDriver: InlineWebviewDriver | null = null;
  private readonly listeners = new Set<StateListener>();
  private notifyScheduled = false;
  private toastTimer: number | null = null;
  private secondTickTimer: number | null = null;
  private telemetryTimer: number | null = null;
  private unlistenHost: (() => void) | null = null;
  private readonly onDarkMediaChange = (): void => {
    this.applyThemeAttributes();
    this.notify();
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
        inlineWebview: false,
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
      const savedBar = window.localStorage.getItem(STORAGE_BOOKMARKS_BAR);
      if (savedBar === '0' || savedBar === 'false') {
        this.bookmarksBarVisible = false;
      }
      const savedAskDl = window.localStorage.getItem(STORAGE_ASK_DOWNLOAD_PATH);
      if (savedAskDl === '1' || savedAskDl === 'true') {
        this.askDownloadPath = true;
      }
      const savedDtWidth = Number(
        window.localStorage.getItem(STORAGE_DEVTOOLS_WIDTH),
      );
      if (Number.isFinite(savedDtWidth) && savedDtWidth >= 280) {
        this.devtoolsWidth = Math.round(savedDtWidth);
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
        chrome?: {storage?: {local?: {set?: (v: Record<string, unknown>) => Promise<void>}}};
      }).chrome;
      void cr?.storage?.local?.set?.({resolvedScheme: resolved})?.catch?.(() => {});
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
    this.notify();
  }

  setColorMode(mode: ColorMode): void {
    this.colorMode = mode;
    try {
      window.localStorage.setItem(STORAGE_COLOR_MODE, mode);
    } catch {}
    this.applyThemeAttributes();
    this.notify();
  }

  setSearchEngine(engine: SearchEngineId): void {
    this.searchEngine = engine;
    try {
      window.localStorage.setItem(STORAGE_SEARCH_ENGINE, engine);
    } catch {}
    void this.bridge.setBrowserPrefs({searchEngine: engine});
    this.notify();
  }

  setStartupMode(mode: StartupMode): void {
    this.startupMode = mode;
    try {
      window.localStorage.setItem(STORAGE_STARTUP_MODE, mode);
    } catch {}
    this.notify();
  }

  toggleBookmarksBar(force?: boolean): void {
    this.bookmarksBarVisible =
      force !== undefined ? force : !this.bookmarksBarVisible;
    this.openBookmarkBarFolder = null;
    try {
      window.localStorage.setItem(
        STORAGE_BOOKMARKS_BAR,
        this.bookmarksBarVisible ? '1' : '0',
      );
    } catch {}
    this.notify();
  }

  setAskDownloadPath(ask: boolean): void {
    this.askDownloadPath = ask;
    try {
      window.localStorage.setItem(STORAGE_ASK_DOWNLOAD_PATH, ask ? '1' : '0');
    } catch {}
    void this.bridge.setBrowserPrefs({askDownloadPath: ask});
    this.notify();
  }

  setDevtoolsWidth(widthPx: number, silent = false): void {
    const maxAllowed = Math.max(320, window.innerWidth - 260);
    const clamped = Math.round(Math.max(280, Math.min(maxAllowed, widthPx)));
    if (clamped === this.devtoolsWidth) return;
    this.devtoolsWidth = clamped;
    try {
      window.localStorage.setItem(STORAGE_DEVTOOLS_WIDTH, String(clamped));
    } catch {}
    if (!silent) {
      this.notify();
    }
  }

  closeActiveTabDevTools(): void {
    const tab = this.activeTab;
    this.updateTab(tab.id, {devtoolsOpen: false});
    this.devtoolsPreviewUrl = null;
    if (this.deviceToolbarOpen) {
      this.deviceToolbarOpen = false;
      this.syncActiveDeviceEmulation();
    }
    this.notify();
    const guestId = this.inlineDriver?.getWebContentsId(tab.id) ?? null;
    void this.bridge.guestAction(guestId, 'close-devtools');
  }

  toggleDeviceToolbar(): void {
    if (this.hostInfo.platform !== 'desktop') return;
    this.deviceToolbarOpen = !this.deviceToolbarOpen;
    this.syncActiveDeviceEmulation();
    this.notify();
  }

  selectDevicePreset(presetId: string): void {
    const found = CHROME_DEVICE_PRESETS.find((p) => p.id === presetId);
    if (!found) return;
    this.devicePresetId = found.id;
    if (found.id !== 'responsive') {
      this.deviceWidth = found.width;
      this.deviceHeight = found.height;
    }
    this.syncActiveDeviceEmulation();
    this.notify();
  }

  setDeviceDimensions(
    width: number,
    height: number,
    switchToResponsive = true,
  ): void {
    const w = Math.round(Math.max(200, Math.min(3840, width || this.deviceWidth)));
    const h = Math.round(Math.max(200, Math.min(3840, height || this.deviceHeight)));
    this.deviceWidth = w;
    this.deviceHeight = h;
    if (switchToResponsive && this.devicePresetId !== 'responsive') {
      this.devicePresetId = 'responsive';
      this.syncActiveDeviceEmulation();
    }
    this.notify();
  }

  rotateDevice(): void {
    const prevW = this.deviceWidth;
    this.deviceWidth = this.deviceHeight;
    this.deviceHeight = prevW;
    this.notify();
  }

  setBlockingTab(tab: 'rules' | 'activity' | 'account'): void {
    if (this.blockingTab === tab) return;
    this.blockingTab = tab;
    if (tab === 'activity' && !this.activityOverview && !this.activityLoading) {
      void this.loadActivityOverview({flush: false});
    }
    this.notify();
  }

  setActivityPage(page: number): void {
    const next = Math.max(1, Math.floor(page));
    if (this.activityPage === next) return;
    this.activityPage = next;
    this.notify();
  }

  switchSpace(space: 'browser' | 'blocking' | 'settings'): void {
    this.closeTransientMenus();
    if (this.hostInfo.chromeExtension) {
      const cr = (globalThis as unknown as {
        chrome?: {runtime?: {sendMessage?: (msg: unknown) => Promise<unknown>}};
      }).chrome;
      if (this.hostInfo.platform === 'android') {
      if (space === 'browser') {
        if (this.mobileActiveSpace !== 'browser') {
          this.mobileActiveSpace = 'browser';
          this.syncAndroidActiveTab();
          this.notify();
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
      this.notify();
      return;
    }
    if (space === 'browser') {
        void cr?.runtime?.sendMessage?.({type: 'switch_space', space: 'browser'}).catch(() => {});
        return;
      }
      if (window.location.pathname.endsWith('/newtab.html')) {
        void cr?.runtime?.sendMessage?.({type: 'switch_space', space}).catch(() => {});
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
    if (this.hostInfo.platform === 'android') {
      if (space === 'browser') {
        if (this.mobileActiveSpace !== 'browser') {
          this.mobileActiveSpace = 'browser';
          this.syncAndroidActiveTab();
          this.notify();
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
      this.notify();
      return;
    }
    if (space === 'browser') {
      const kind = parseInternalPage(this.activeTab.url);
      if (kind !== null && kind !== 'newtab') {
        this.leaveInternalPage();
      }
      return;
    }
    if (space === 'blocking') {
      this.openedListId = null;
      this.openInternalPage(BLOCKING_URL);
      return;
    }
    this.openSettingsTab();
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
      this.notify();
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

  setDeviceZoom(zoom: 'fit' | number): void {
    this.deviceZoom = zoom;
    this.notify();
  }

  private syncActiveDeviceEmulation(): void {
    if (!this.hostInfo.inlineWebview) return;
    const guestId = this.inlineDriver?.getWebContentsId(this.activeTab.id) ?? null;
    if (guestId === null) return;
    const preset = CHROME_DEVICE_PRESETS.find((p) => p.id === this.devicePresetId);
    const enabled = this.deviceToolbarOpen && this.activeTab.devtoolsOpen;
    void this.bridge.setDeviceEmulation({
      guestId,
      enabled,
      mobile: Boolean(enabled && preset?.mobile),
    });
  }

  activePermissionPrompt(): PermissionPromptRequest | null {
    if (this.permissionPrompts.length === 0) return null;
    const activeGuestId =
      this.inlineDriver?.getWebContentsId(this.activeTabId) ?? null;
    if (activeGuestId !== null) {
      return (
        this.permissionPrompts.find((p) => p.guestId === activeGuestId) ?? null
      );
    }
    return null;
  }

  resolvePermissionPrompt(
    id: string,
    decision: 'allow' | 'block' | 'dismiss',
  ): void {
    this.permissionPrompts = this.permissionPrompts.filter((p) => p.id !== id);
    void this.bridge
      .resolvePermission(id, decision)
      .then(() => this.bridge.getSitePermissions())
      .then((perms) => {
        this.sitePermissions = perms;
        this.notify();
      })
      .catch(() => {});
    this.notify();
  }

  defaultPermissionDecision(permission: string): SitePermissionDecision {
    const explicit = this.sitePermissions.defaults[permission];
    if (explicit) return explicit;
    const def = CORE_SITE_PERMISSIONS.find((p) => p.id === permission);
    return def ? def.defaultDecision : 'ask';
  }

  sitePermissionOverride(
    origin: string,
    permission: string,
  ): SitePermissionDecision {
    return this.sitePermissions.overrides[`${origin}|${permission}`] ?? 'ask';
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
    this.notify();
  }

  async setDefaultPermission(
    permission: string,
    setting: SitePermissionDecision,
  ): Promise<void> {
    this.sitePermissions = await this.bridge.setDefaultPermission(
      permission,
      setting,
    );
    this.notify();
  }

  async resetSitePermissions(origin?: string): Promise<void> {
    this.sitePermissions = await this.bridge.resetSitePermissions(origin);
    this.showToast(
      origin ? 'Site permissions reset' : 'All site permissions reset',
    );
    this.notify();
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
    this.notify();
    try {
      await fn();
    } finally {
      this.busyRuleKeys.delete(key);
      this.notify();
    }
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
    const params = new URLSearchParams(window.location.search);
    this.isSecondaryWindow = params.get('freshWindow') === '1';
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

    this.bridge.registerWindowToken(this.windowToken);

    void this.bridge.setBrowserPrefs({
      askDownloadPath: this.askDownloadPath,
      searchEngine: this.searchEngine,
    });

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
      onDownloadProgress: (item) => {
        const idx = this.liveDownloads.findIndex((d) => d.id === item.id);
        if (idx === -1) {
          this.liveDownloads = [item, ...this.liveDownloads].slice(0, 40);
        } else {
          this.liveDownloads = [
            ...this.liveDownloads.slice(0, idx),
            item,
            ...this.liveDownloads.slice(idx + 1),
          ];
        }
        if (item.state === 'completed') {
          void this.refreshSnapshot();
        }
        this.notify();
      },
      onCosmeticScriptUpdated: () => {},
      onSnapshotPushed: (snap) => {
        this.applySnapshot(snap);
      },
      onUpdateStatus: (status) => {
        this.updateStatus = status;
        if (/restart app/i.test(status)) {
          this.showToast(status);
        }
        this.notify();
      },
      onHtmlFullscreenChanged: (fullscreen) => {
        this.htmlFullscreen = fullscreen;
        this.notify();
      },
      onSslError: (guestId, url, host) => {
        const matched =
          this.tabs.find(
            (t) => this.inlineDriver?.getWebContentsId(t.id) === guestId,
          ) ?? this.activeTab;
        if (matched) {
          this.updateTab(matched.id, {
            url: url || matched.url,
            sslErrorHost: host,
            loading: false,
            progress: 100,
          });
          this.notify();
        }
      },
      onPermissionRequest: (req) => {
        if (!this.permissionPrompts.some((p) => p.id === req.id)) {
          this.permissionPrompts = [...this.permissionPrompts, req];
          this.notify();
        }
      },
      onPermissionDismissed: (id) => {
        this.permissionPrompts = this.permissionPrompts.filter(
          (p) => p.id !== id,
        );
        this.notify();
      },
      onSitePermissionsChanged: (perms) => {
        this.sitePermissions = perms;
        this.notify();
      },
      onCloudStatusChanged: (status) => {
        this.applyCloudStatus(status);
        this.notify();
      },
      onTabTransferredOut: (sourceWindowToken, tabId) => {
        if (sourceWindowToken !== this.windowToken) return;
        this.transferredOutTabIds.add(tabId);
        if (this.draggingTabId === tabId) {
          this.draggingTabId = null;
        }
        this.closeTab(tabId);
      },
      onDevToolsStateChanged: (guestId, open) => {
        const matched =
          this.tabs.find(
            (t) => this.inlineDriver?.getWebContentsId(t.id) === guestId,
          ) ?? (open ? this.activeTab : undefined);
        if (matched) {
          this.updateTab(matched.id, {devtoolsOpen: open});
          if (!open) {
            this.devtoolsPreviewUrl = null;
            if (matched.id === this.activeTabId && this.deviceToolbarOpen) {
              this.deviceToolbarOpen = false;
              this.syncActiveDeviceEmulation();
            }
          }
          this.notify();
        }
      },
      onForwardedShortcut: (ev) => {
        window.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: ev.key,
            ctrlKey: ev.ctrl,
            shiftKey: ev.shift,
            altKey: ev.alt,
            bubbles: true,
            cancelable: true,
          }),
        );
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
    const initialUrls = this.isSecondaryWindow
      ? [normalizedLaunch ?? NEW_TAB_URL]
      : normalizedLaunch
        ? [...baseSavedTabs, normalizedLaunch]
        : baseSavedTabs;

    this.tabs = initialUrls.map((rawUrl) => {
      const url = rawUrl || NEW_TAB_URL;
      return this.makeTabRecord(url, hostInfo.platform === 'desktop', false);
    });
    const clampedIdx =
      this.isSecondaryWindow || this.startupMode === 'newtab' || this.hostInfo.chromeExtension
        ? normalizedLaunch
          ? this.tabs.length - 1
          : 0
        : normalizedLaunch
          ? this.tabs.length - 1
          : Math.max(0, Math.min(snapshot?.saved_tab_index ?? 0, this.tabs.length - 1));
    this.activeTabId = this.tabs[clampedIdx]?.id ?? this.tabs[0].id;
    this.omniboxDraft = displayOmniboxUrl(this.activeTab.url);

    if (!this.hostInfo.inlineWebview && !this.hostInfo.chromeExtension) {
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

    this.telemetryTimer = window.setInterval(() => {
      this.reportOpenTabsForTelemetry();
    }, 15_000);

    this.initialized = true;
    this.notify();
    if (
      !this.hostInfo.chromeExtension &&
      parseInternalPage(this.activeTab.url) === 'newtab'
    ) {
      this.focusOmniboxInput();
    }
  }

  focusOmniboxInput(): void {
    if (
      this.hostInfo.platform !== 'desktop' ||
      this.onboardingGateStep !== null
    ) {
      return;
    }
    if (!this.omniboxFocused) {
      this.omniboxFocused = true;
      this.omniboxSelectedIndex = 0;
      this.omniboxDraft = displayOmniboxUrl(this.activeTab.url);
      this.notify();
    }
    const tryFocus = (): void => {
      const active = document.activeElement as HTMLElement | null;
      if (active && active.id !== 'cr-omnibox-input') {
        try {
          active.blur();
        } catch {}
      }
      const input = document.getElementById(
        'cr-omnibox-input',
      ) as HTMLInputElement | null;
      if (input) {
        input.focus();
        input.select();
      }
    };
    queueMicrotask(tryFocus);
    window.requestAnimationFrame(tryFocus);
    window.setTimeout(() => {
      if (!this.omniboxFocused) return;
      const input = document.getElementById(
        'cr-omnibox-input',
      ) as HTMLInputElement | null;
      if (input && document.activeElement !== input) {
        input.focus();
        input.select();
      }
    }, 28);
  }

  private applyCloudStatus(status: CloudAccountStatus | null): void {
    this.cloudStatus = status;
    if (status) {
      this.cloudApiUrlDraft = status.apiUrl;
      this.cloudExcludedDraft = status.excludedDomains.join(', ');
    }
    this.syncAndroidActiveTab();
  }

  get onboardingGateStep():
    | 'terms'
    | 'android-usage'
    | 'android-context'
    | 'desktop-focus'
    | null {
    const cloud = this.cloudStatus;
    if (!cloud?.signedIn) {
      return null;
    }
    if (
      cloud.requiredTermsVersion &&
      cloud.termsAcceptedVersion !== cloud.requiredTermsVersion
    ) {
      return 'terms';
    }
    if (
      this.hostInfo.platform === 'android' &&
      cloud.usageAccessGranted === false
    ) {
      return 'android-usage';
    }
    if (
      this.hostInfo.platform === 'android' &&
      !this.contextPromptDismissed &&
      (cloud.notificationAccessGranted === false ||
        cloud.locationGranted === false)
    ) {
      return 'android-context';
    }
    if (
      this.hostInfo.platform === 'desktop' &&
      cloud.desktopFocusGranted === false
    ) {
      return 'desktop-focus';
    }
    return null;
  }

  private contextPromptDismissed = false;

  dismissContextOnboarding(): void {
    this.contextPromptDismissed = true;
    this.notify();
  }

  async openNotificationAccessSettings(): Promise<void> {
    await this.bridge.openNotificationAccessSettings();
  }

  async requestLocationPermission(): Promise<void> {
    await this.bridge.requestLocationPermission();
  }

  setTermsCheckboxChecked(checked: boolean): void {
    this.termsCheckboxChecked = checked;
    this.notify();
  }

  async cloudAcceptTerms(): Promise<void> {
    const version = this.cloudStatus?.requiredTermsVersion || '2026-12-23';
    this.cloudBusy = true;
    this.cloudError = '';
    this.notify();
    try {
      const status = await this.bridge.cloudAcceptTerms(version);
      this.termsCheckboxChecked = false;
      this.applyCloudStatus(status);
    } catch (err) {
      this.cloudError = err instanceof Error ? err.message : String(err);
    } finally {
      this.cloudBusy = false;
      this.notify();
    }
  }

  async cloudEnableDesktopFocus(): Promise<void> {
    this.cloudBusy = true;
    this.cloudError = '';
    this.notify();
    try {
      const status = await this.bridge.cloudEnableDesktopFocus();
      this.applyCloudStatus(status);
      if (status?.desktopFocusNeedsRelogin) {
        this.showToast(
          'Extension installed. Log out and back in once to activate tracking',
        );
      } else if (status?.desktopFocusGranted) {
        this.showToast('Desktop app tracking enabled');
      }
    } catch (err) {
      this.cloudError = err instanceof Error ? err.message : String(err);
    } finally {
      this.cloudBusy = false;
      this.notify();
    }
  }

  private reportOpenTabsForTelemetry(): void {
    if (!this.cloudStatus?.signedIn || !this.cloudStatus.telemetryEnabled) {
      return;
    }
    const active = this.activeTab;
    const activeTab =
      active && isNavigableWebUrl(active.url)
        ? {
            url: active.url,
            title: active.title,
            incognito: active.incognito,
            referrerHost: active.referrerHost || 'direct',
            audible: active.audible,
          }
        : null;
    const openTabs = this.tabs
      .filter((t) => isNavigableWebUrl(t.url))
      .map((t) => ({
        url: t.url,
        title: t.title,
        incognito: t.incognito,
        referrerHost: t.referrerHost || 'direct',
        audible: t.audible,
      }));
    this.bridge.reportOpenTabs({activeTab, openTabs});
  }

  async cloudSignInWithGoogle(): Promise<void> {
    this.cloudBusy = true;
    this.cloudError = '';
    this.notify();
    try {
      const status = await this.bridge.cloudSignInGoogle();
      this.applyCloudStatus(status);
      this.showToast('Signed in with Google');
      this.reportOpenTabsForTelemetry();
      if (
        status?.signedIn &&
        parseInternalPage(this.activeTab.url) === 'settings' &&
        this.settingsSubpage === 'account'
      ) {
        void this.loadActivityOverview({flush: true});
      }
    } catch (err) {
      this.cloudError = err instanceof Error ? err.message : String(err);
    } finally {
      this.cloudBusy = false;
      this.notify();
    }
  }

  async openUsageAccessSettings(): Promise<void> {
    await this.bridge.openUsageAccessSettings();
  }

  async requestDefaultBrowser(): Promise<void> {
    await this.bridge.setDefaultBrowser();
    const fresh = await this.bridge.cloudGetStatus().catch(() => null);
    if (fresh) {
      this.applyCloudStatus(fresh);
      this.notify();
    }
  }

  async cloudSignOut(): Promise<void> {
    this.cloudBusy = true;
    this.cloudError = '';
    this.notify();
    try {
      const status = await this.bridge.cloudSignOut();
      this.applyCloudStatus(status);
      this.showToast('Signed out');
    } catch (err) {
      this.cloudError = err instanceof Error ? err.message : String(err);
    } finally {
      this.cloudBusy = false;
      this.notify();
    }
  }

  async cloudUpdatePrefs(patch: {
    readonly apiUrl?: string;
    readonly telemetryEnabled?: boolean;
    readonly capturePageTitles?: boolean;
    readonly excludedDomains?: readonly string[];
  }): Promise<void> {
    this.cloudBusy = true;
    this.cloudError = '';
    this.notify();
    try {
      const status = await this.bridge.cloudUpdatePrefs(patch);
      this.applyCloudStatus(status);
      this.reportOpenTabsForTelemetry();
    } catch (err) {
      this.cloudError = err instanceof Error ? err.message : String(err);
    } finally {
      this.cloudBusy = false;
      this.notify();
    }
  }

  async cloudSyncNow(): Promise<void> {
    this.reportOpenTabsForTelemetry();
    this.cloudBusy = true;
    this.cloudError = '';
    this.notify();
    try {
      const status = await this.bridge.cloudSyncNow();
      this.applyCloudStatus(status);
      this.showToast(
        status?.lastSyncError
          ? `Sync error: ${status.lastSyncError}`
          : 'Activity synced',
      );
    } catch (err) {
      this.cloudError = err instanceof Error ? err.message : String(err);
    } finally {
      this.cloudBusy = false;
      this.notify();
    }
  }

  async loadActivityOverview(options?: {readonly flush?: boolean}): Promise<void> {
    if (!this.cloudStatus?.signedIn) {
      this.activityOverview = null;
      this.activityError = '';
      this.notify();
      return;
    }
    const seq = ++this.activityLoadSeq;
    const params = {
      days: this.activityDays,
      platform: this.activityPlatform,
      state: this.activityState,
    };
    this.activityLoading = true;
    this.activityError = '';
    this.hoveredDailyIndex = null;
    this.hoveredHourlyIndex = null;
    this.notify();
    try {
      // Stale-while-revalidate: fetch existing BigQuery stats immediately (~0.5s) before any slow flush.
      const quick = await this.bridge.cloudGetStatsOverview({
        ...params,
        flush: false,
      });
      if (seq !== this.activityLoadSeq) return;
      this.activityOverview = quick;
      if (!options?.flush) {
        return;
      }
      this.notify();
      // Background flush + refresh so freshly recorded segments appear without blocking initial render.
      const fresh = await this.bridge.cloudGetStatsOverview({
        ...params,
        flush: true,
      });
      if (seq !== this.activityLoadSeq) return;
      this.activityOverview = fresh;
    } catch (err) {
      if (seq !== this.activityLoadSeq) return;
      this.activityError =
        err instanceof Error ? err.message : 'Failed to load activity stats';
    } finally {
      if (seq === this.activityLoadSeq) {
        this.activityLoading = false;
        this.notify();
      }
    }
  }

  setActivityFilter(query: string): void {
    this.activityFilter = query;
    this.notify();
  }

  setHoveredChartBar(chart: 'daily' | 'hourly', index: number | null): void {
    if (chart === 'daily') {
      if (this.hoveredDailyIndex === index) return;
      this.hoveredDailyIndex = index;
    } else {
      if (this.hoveredHourlyIndex === index) return;
      this.hoveredHourlyIndex = index;
    }
    this.notify();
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
  // Tab, Audio, Pin, Reorder, Tear-off & Multi-Window Operations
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
      zoom: 1,
      desktopMode: desktopDefault,
      audible: false,
      muted: false,
      pinned: false,
      incognito,
      devtoolsOpen: false,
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
    if (this.isSecondaryWindow) {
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
    const isNewTabPage = parseInternalPage(url) === 'newtab';
    if (activate) {
      this.activeTabId = tab.id;
      this.mobileTabsOpen = false;
      this.closeTransientMenus();
      this.omniboxDraft = displayOmniboxUrl(url);
      if (
        isNewTabPage &&
        this.hostInfo.platform === 'desktop' &&
        this.onboardingGateStep === null
      ) {
        this.omniboxFocused = true;
        this.omniboxSelectedIndex = 0;
      }
    }
    this.persistTabs();
    this.reportOpenTabsForTelemetry();
    this.notify();

    if (activate && isNewTabPage) {
      this.focusOmniboxInput();
    }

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
        this.notify();
        return;
      }
      if (!this.hostInfo.inlineWebview) {
        this.bridge.nativeTabOpen(tab.id, url, incognito);
        if (activate) {
          this.syncAndroidActiveTab();
        }
      }
    } else {
      this.syncAndroidActiveTab();
    }
  }

  openNewWindow(url = NEW_TAB_URL): void {
    this.closeTransientMenus();
    void this.bridge.openNewWindow(url);
  }

  detachTabToNewWindow(
    tabId: string,
    screenX?: number,
    screenY?: number,
  ): void {
    if (this.transferredOutTabIds.has(tabId)) {
      return;
    }
    const tab = this.tabs.find((t) => t.id === tabId);
    if (!tab || this.hostInfo.platform !== 'desktop' || this.tabs.length <= 1) {
      return;
    }
    this.closeTransientMenus();
    void this.bridge.openNewWindow(tab.url, screenX, screenY);
    this.closeTab(tabId);
  }

  wasTabTransferredOut(tabId: string): boolean {
    return this.transferredOutTabIds.has(tabId);
  }

  async acceptDroppedTab(
    payload: {
      readonly sourceWindowToken: string;
      readonly tabId: string;
      readonly url: string;
      readonly title?: string;
      readonly pinned?: boolean;
      readonly incognito?: boolean;
    },
    beforeTabId?: string,
  ): Promise<void> {
    if (
      !payload ||
      payload.sourceWindowToken === this.windowToken ||
      !payload.tabId
    ) {
      return;
    }
    const tab = this.makeTabRecord(
      payload.url || NEW_TAB_URL,
      this.hostInfo.platform === 'desktop',
      Boolean(payload.incognito),
    );
    const enriched: BrowserTab = {
      ...tab,
      title: payload.title?.trim() || tab.title,
      pinned: Boolean(payload.pinned),
    };
    const beforeIdx = beforeTabId
      ? this.tabs.findIndex((t) => t.id === beforeTabId)
      : -1;
    if (beforeIdx !== -1) {
      this.tabs = [
        ...this.tabs.slice(0, beforeIdx),
        enriched,
        ...this.tabs.slice(beforeIdx),
      ];
    } else {
      this.tabs = [...this.tabs, enriched];
    }
    this.activeTabId = enriched.id;
    this.omniboxDraft = displayOmniboxUrl(enriched.url);
    this.persistTabs();
    this.reportOpenTabsForTelemetry();
    this.notify();
    await this.bridge.completeTabTransfer(
      payload.sourceWindowToken,
      payload.tabId,
    );
  }

  duplicateTab(tabId: string): void {
    const tab = this.tabs.find((t) => t.id === tabId);
    if (!tab) return;
    this.closeTransientMenus();
    void this.openTab(tab.url, true, tabId, tab.incognito);
  }

  toggleTabMuted(tabId: string): void {
    const tab = this.tabs.find((t) => t.id === tabId);
    if (!tab) return;
    const nextMuted = !tab.muted;
    this.updateTab(tabId, {muted: nextMuted});
    this.inlineDriver?.setAudioMuted(tabId, nextMuted);
    this.closeTabContextMenu();
    this.showToast(nextMuted ? 'Tab muted' : 'Tab unmuted');
  }

  toggleTabPinned(tabId: string): void {
    const tab = this.tabs.find((t) => t.id === tabId);
    if (!tab) return;
    const nextPinned = !tab.pinned;
    this.updateTab(tabId, {pinned: nextPinned});
    const pinned = this.tabs.filter((t) => t.pinned);
    const unpinned = this.tabs.filter((t) => !t.pinned);
    this.tabs = [...pinned, ...unpinned];
    this.closeTabContextMenu();
    this.persistTabs();
    this.reportOpenTabsForTelemetry();
    this.notify();
  }

  closeOtherTabs(keepTabId: string): void {
    const keep = this.tabs.find((t) => t.id === keepTabId);
    if (!keep) return;
    const toRemove = this.tabs.filter((t) => t.id !== keepTabId && !t.pinned);
    let closedIncognito = false;
    for (const r of toRemove) {
      if (r.incognito) {
        closedIncognito = true;
      } else if (isHttpUrl(r.url)) {
        this.closedTabUrls.push(r.url);
      }
      if (!this.hostInfo.inlineWebview) {
        this.bridge.nativeTabClose(r.id);
      }
    }
    this.tabs = this.tabs.filter((t) => t.id === keepTabId || t.pinned);
    if (closedIncognito && !this.tabs.some((t) => t.incognito)) {
      void this.bridge.clearIncognitoData();
    }
    this.activeTabId = keepTabId;
    this.omniboxDraft = displayOmniboxUrl(keep.url);
    this.closeTabContextMenu();
    this.persistTabs();
    this.syncAndroidActiveTab();
    this.reportOpenTabsForTelemetry();
    this.notify();
  }

  moveTab(fromTabId: string, toTabId: string): void {
    if (fromTabId === toTabId) return;
    const fromIdx = this.tabs.findIndex((t) => t.id === fromTabId);
    const toIdx = this.tabs.findIndex((t) => t.id === toTabId);
    if (fromIdx === -1 || toIdx === -1) return;
    const moving = this.tabs[fromIdx];
    const target = this.tabs[toIdx];
    if (moving.pinned !== target.pinned) return;
    const copy = [...this.tabs];
    copy.splice(fromIdx, 1);
    copy.splice(toIdx, 0, moving);
    this.tabs = copy;
    this.persistTabs();
    this.reportOpenTabsForTelemetry();
    this.notify();
  }

  openTabContextMenu(tabId: string, x: number, y: number): void {
    this.closeTransientMenus();
    this.tabContextMenu = {
      tabId,
      x: Math.min(x, window.innerWidth - 230),
      y: Math.min(y, window.innerHeight - 280),
    };
    this.notify();
  }

  closeTabContextMenu(): void {
    if (this.tabContextMenu !== null) {
      this.tabContextMenu = null;
      this.notify();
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
    this.reportOpenTabsForTelemetry();
    this.notify();
  }

  selectTabByOrdinal(indexZeroBased: number): void {
    if (this.tabs.length === 0) return;
    const idx =
      indexZeroBased >= 8
        ? this.tabs.length - 1
        : Math.min(indexZeroBased, this.tabs.length - 1);
    const target = this.tabs[idx];
    if (target) {
      this.selectTab(target.id);
    }
  }

  closeTab(tabId: string): void {
    const idx = this.tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) {
      return;
    }
    const closing = this.tabs[idx];
    if (!closing.incognito && isHttpUrl(closing.url)) {
      this.closedTabUrls.push(closing.url);
      if (this.closedTabUrls.length > 20) {
        this.closedTabUrls.shift();
      }
    }
    if (!this.hostInfo.inlineWebview) {
      this.bridge.nativeTabClose(tabId);
    }

    const remaining = this.tabs.filter((t) => t.id !== tabId);
    if (closing.incognito && !remaining.some((t) => t.incognito)) {
      void this.bridge.clearIncognitoData();
      this.showToast('Incognito session cleared');
    }
    if (remaining.length === 0) {
      this.tabs = [];
      this.notify();
      if (!this.isSecondaryWindow) {
        void this.bridge.saveTabs([NEW_TAB_URL], 0).catch(() => {});
      }
      void this.bridge.windowClose();
      for (const retryMs of [120, 320]) {
        window.setTimeout(() => {
          if (this.tabs.length === 0) {
            void this.bridge.windowClose();
          }
        }, retryMs);
      }
      return;
    }
    this.tabs = remaining;
    if (this.activeTabId === tabId) {
      const nextIdx = Math.min(idx, remaining.length - 1);
      this.activeTabId = remaining[nextIdx].id;
      this.omniboxDraft = displayOmniboxUrl(this.activeTab.url);
    }
    this.closeTabContextMenu();
    this.persistTabs();
    this.syncAndroidActiveTab();
    this.reportOpenTabsForTelemetry();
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

  goHome(): void {
    void this.navigateActiveTab(NEW_TAB_URL).then(() => {
      this.focusOmniboxInput();
    });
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
      this.notify();
      if (parseInternalPage(url) === 'newtab') {
        this.focusOmniboxInput();
      }
      return;
    }

    if (this.hostInfo.chromeExtension) {
      window.location.href = url;
      return;
    }

    // Optimistically reflect target URL & loading state immediately so background SPA events
    // (e.g. music.youtube.com history/media ticks) never stall or revert the Omnibox.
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
    this.notify();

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
    this.reportOpenTabsForTelemetry();
    this.notify();

    if (blocked) {
      this.syncAndroidActiveTab();
      return;
    }

    if (this.hostInfo.inlineWebview) {
      this.inlineDriver?.navigate(targetTabId, url);
    } else {
      this.bridge.nativeTabOpen(targetTabId, url, live.incognito);
      this.syncAndroidActiveTab();
    }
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
      this.notify();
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
        this.notify();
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
    this.notify();
  }

  toggleBlockingPage(): void {
    if (parseInternalPage(this.activeTab.url) === 'blocking') {
      this.leaveInternalPage();
      return;
    }
    this.openInternalPage(BLOCKING_URL);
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
        networkError: null,
        sslErrorHost: null,
        audible: false,
      });
      this.syncAndroidActiveTab();
      this.notify();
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
      if (this.hostInfo.inlineWebview) {
        this.inlineDriver?.navigate(tabId, targetUrl);
      } else {
        this.bridge.nativeTabOpen(tabId, targetUrl, live.incognito);
      }
    }
    this.syncAndroidActiveTab();
    this.notify();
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
    this.notify();
  }

  jumpToTabHistoryIndex(targetIndex: number): void {
    const tab = this.activeTab;
    this.closeTransientMenus();
    if (
      targetIndex < 0 ||
      targetIndex >= tab.internalHistory.length ||
      targetIndex === tab.internalIndex
    ) {
      this.notify();
      return;
    }
    const targetUrl = tab.internalHistory[targetIndex];
    this.updateTab(tab.id, {internalIndex: targetIndex});
    void this.restoreTabHistoryEntry(tab.id, targetUrl);
  }

  async refreshInstalledApps(): Promise<void> {
    try {
      const apps = await this.bridge.getInstalledApps();
      this.installedApps = apps;
      this.notify();
    } catch {}
  }

  async refreshBlockingPage(showToast = false): Promise<void> {
    if (this.blockingRefreshing) return;
    this.blockingRefreshing = true;
    this.notify();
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
      this.notify();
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
      if (this.hostInfo.inlineWebview) {
        this.inlineDriver?.navigate(tab.id, tab.url);
      } else {
        this.bridge.nativeTabOpen(tab.id, tab.url, tab.incognito);
      }
      this.notify();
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
      this.updateTab(tab.id, {
        blockedUrl: null,
        networkError: null,
        sslErrorHost: null,
      });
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
    if (!isNavigableWebUrl(tab.url)) {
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

  viewPageSource(targetUrl = this.activeTab.url): void {
    this.closeTransientMenus();
    const inner = unwrapViewSource(targetUrl);
    if (!isHttpUrl(inner)) {
      return;
    }
    void this.openTab(`view-source:${inner}`, true, this.activeTabId);
  }

  inspectActiveTab(): void {
    this.closeTransientMenus();
    if (this.hostInfo.platform !== 'desktop') {
      return;
    }
    const guestId =
      this.inlineDriver?.getWebContentsId(this.activeTabId) ?? null;
    void this.bridge.guestAction(guestId, 'devtools');
  }

  printActiveTab(): void {
    const tab = this.activeTab;
    this.closeTransientMenus();
    if (parseInternalPage(tab.url) !== null) {
      window.print();
      return;
    }
    if (this.hostInfo.inlineWebview) {
      const guestId = this.inlineDriver?.getWebContentsId(tab.id) ?? null;
      void this.bridge.guestAction(guestId, 'print');
    } else {
      this.bridge.nativeTabPrint(tab.id);
    }
  }

  saveActiveTab(): void {
    const tab = this.activeTab;
    this.closeTransientMenus();
    if (!isHttpUrl(unwrapViewSource(tab.url))) {
      return;
    }
    if (this.hostInfo.inlineWebview) {
      const guestId = this.inlineDriver?.getWebContentsId(tab.id) ?? null;
      void this.bridge.guestAction(guestId, 'save').then((saved) => {
        if (saved) {
          this.showToast('Page saved');
        }
      });
    } else {
      this.bridge.nativeTabSavePage(tab.id);
    }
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
    if (this.hostInfo.inlineWebview) {
      this.inlineDriver?.navigate(tab.id, tab.url);
    } else {
      this.bridge.nativeTabOpen(tab.id, tab.url, tab.incognito);
    }
    this.notify();
  }

  async pasteAndGo(): Promise<void> {
    const text = (await this.bridge.readClipboardText().catch(() => '')).trim();
    if (!text) {
      this.showToast('Clipboard is empty');
      return;
    }
    await this.navigateActiveTab(text);
  }

  toggleWindowFullScreen(): void {
    if (this.hostInfo.platform === 'desktop') {
      void this.bridge.windowToggleFullScreen();
    }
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
      this.reportOpenTabsForTelemetry();
    }
    this.notify();
  }

  // ---------------------------------------------------------------------------
  // Omnibox Autocomplete
  // ---------------------------------------------------------------------------

  setOmniboxFocus(focused: boolean): void {
    this.omniboxFocused = focused;
    this.omniboxSelectedIndex = 0;
    if (focused) {
      this.sitePopoverOpen = false;
      this.appMenuOpen = false;
      this.tabContextMenu = null;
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

    // 1. Matching open tabs in other slots ("Switch to this tab" like Chrome)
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

    // 2. Internal dorabora:// / chrome:// pages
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
        keywords: ['activity', 'stats', 'screen time', 'dorabora://activity', 'chrome://activity'],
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

    // 3. Bookmarks & History (with site favicons)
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

    // 4. Chrome-style Navigational Domain Suggestions (with crisp site favicons even before first visit)
    const popularSites: Array<{
      readonly label: string;
      readonly domain: string;
      readonly aliases?: readonly string[];
    }> = [
      {label: 'YouTube', domain: 'youtube.com', aliases: ['yt']},
      {label: 'YouTube Music', domain: 'music.youtube.com', aliases: ['yt music']},
      {label: 'Google Docs', domain: 'docs.google.com', aliases: ['docs', 'gdocs']},
      {label: 'Google Drive', domain: 'drive.google.com', aliases: ['drive', 'gdrive']},
      {label: 'Google Sheets', domain: 'sheets.google.com', aliases: ['sheets']},
      {label: 'Gmail', domain: 'mail.google.com', aliases: ['gmail', 'mail']},
      {label: 'Google Calendar', domain: 'calendar.google.com', aliases: ['calendar']},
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
    this.notify();
  }

  // ---------------------------------------------------------------------------
  // Popovers, Unified Side Panel, Draft Multi-Select List Editor & Find Bar
  // ---------------------------------------------------------------------------

  closeTransientMenus(): void {
    const hadAny =
      this.sitePopoverOpen ||
      this.appMenuOpen ||
      this.tabContextMenu !== null ||
      this.navHistoryPopover !== null ||
      this.openBookmarkBarFolder !== null ||
      this.omniboxFocused;
    this.sitePopoverOpen = false;
    this.appMenuOpen = false;
    this.tabContextMenu = null;
    this.navHistoryPopover = null;
    this.openBookmarkBarFolder = null;
    this.omniboxFocused = false;
    this.omniboxSuggestions = [];
    this.omniboxSelectedIndex = 0;
    if (hadAny) {
      this.notify();
    }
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

  openListDetail(listId: string): void {
    this.openedListId = listId;
    this.listRulePickerOpen = false;
    this.listRulePickerQuery = '';
    this.listDraftMembers.clear();
    this.notify();
  }

  closeOpenedList(): void {
    this.openedListId = null;
    this.listRulePickerOpen = false;
    this.listRulePickerQuery = '';
    this.listDraftMembers.clear();
    this.notify();
  }

  openListRulePicker(_listId: string): void {
    this.listDraftMembers = new Set();
    this.listRulePickerQuery = '';
    this.listRulePickerOpen = true;
    void this.refreshInstalledApps();
    this.notify();
  }

  cancelListRulePicker(): void {
    this.listRulePickerOpen = false;
    this.listRulePickerQuery = '';
    this.listDraftMembers.clear();
    this.notify();
  }

  toggleDraftListFacet(facet: string): void {
    if (this.listDraftMembers.has(facet)) {
      this.listDraftMembers.delete(facet);
    } else {
      this.listDraftMembers.add(facet);
    }
    this.notify();
  }

  async commitDraftListChanges(listId: string): Promise<void> {
    if (!this.snapshot) return;
    const alreadyInList = new Set(this.snapshot.list_members[listId] ?? []);
    const addFacets = [...this.listDraftMembers].filter(
      (f) => !alreadyInList.has(f),
    );

    if (addFacets.length === 0) {
      this.cancelListRulePicker();
      return;
    }

    const list = this.snapshot.rule_lists.find((l) => l.id === listId);
    const listTitle = list ? displayListName(list) : 'this list';
    const delayMin =
      this.snapshot.list_delays[listId] ?? this.snapshot.delay_minutes;
    const hasSystemTool = addFacets.some((f) => {
      if (!f.startsWith('app:')) return false;
      const appId = f.slice(4);
      const found = this.installedApps.find((a) => a.app_id === appId);
      return isSystemUtilityApp(
        appId,
        found?.label ?? appId,
        this.hostInfo.platform,
      );
    });
    const labels = addFacets.slice(0, 3).map((f) => {
      if (f.startsWith('preset:')) {
        const url = f.slice(7);
        return (
          this.meta.blocklist_presets.find((p) => p.url === url)?.label ??
          'Website blocklist'
        );
      }
      return formatFacetLabel(f, this.snapshot!, this.installedApps).label;
    });
    const extraCount = addFacets.length - labels.length;
    const summary =
      extraCount > 0
        ? `${labels.join(', ')} + ${extraCount} more`
        : labels.join(', ');

    this.openDialog({
      kind: 'confirm-lock',
      title:
        addFacets.length === 1
          ? `Add & lock ${summary} in "${listTitle}"?`
          : `Add & lock ${addFacets.length} items in "${listTitle}"?`,
      detail: summary,
      delayMinutes: delayMin,
      isSystemTool: hasSystemTool,
      confirmLabel:
        addFacets.length === 1 ? 'Add & lock' : `Lock ${addFacets.length} items`,
      action: {
        op: 'list-batch',
        listId,
        addFacets,
      },
    });
  }

  setListRulePickerTab(tab: 'websites' | 'apps' | 'blocklists'): void {
    this.listRulePickerTab = tab;
    this.notify();
  }

  setListRulePickerQuery(query: string): void {
    this.listRulePickerQuery = query;
    this.notify();
  }

  setPageSearchQuery(query: string): void {
    this.pageSearchQuery = query;
    this.notify();
  }

  toggleShowSystemApps(): void {
    this.showSystemApps = !this.showSystemApps;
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
    this.notify();
  }

  selectDialogDelayDraft(minutes: number | null): void {
    this.dialogDelayDraft = minutes;
    this.dialogDelayCustomText = '';
    this.dialogDelayConfirming = false;
    this.notify();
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
    this.notify();
  }

  cancelDialogDelayConfirm(): void {
    this.dialogDelayConfirming = false;
    this.notify();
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
      this.notify();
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
    this.notify();
  }

  closeDialog(): void {
    this.dialog = {kind: 'none'};
    this.notify();
  }

  setSettingsSection(section: SettingsSection): void {
    this.settingsSection = section;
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
    if (this.hostInfo.inlineWebview) {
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
      this.notify();
      return true;
    }
    if (
      this.sitePopoverOpen ||
      this.appMenuOpen ||
      this.tabContextMenu !== null ||
      this.navHistoryPopover !== null ||
      this.openBookmarkBarFolder !== null ||
      this.omniboxFocused
    ) {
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
        this.notify();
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
  // Systematic Lock Confirmation & Self-Commitment Mutations
  // ---------------------------------------------------------------------------

  async refreshSnapshot(): Promise<void> {
    const snap = await this.bridge.getSnapshot();
    this.applySnapshot(snap);
  }

  private applySnapshot(snap: Snapshot, forceReloadAllCosmetics = false): void {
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
            this.notify();
          } else if (!blocked && live.blockedUrl !== null) {
            this.updateTab(tabId, {blockedUrl: null});
            if (this.hostInfo.inlineWebview) {
              this.inlineDriver?.navigate(tabId, checkedUrl);
            } else {
              this.bridge.nativeTabOpen(tabId, checkedUrl, live.incognito);
            }
            this.syncAndroidActiveTab();
            this.notify();
          }
        })
        .catch(() => {});
    }

    if (forceReloadAllCosmetics || changedCosmeticSites.size > 0) {
      const targetSites = forceReloadAllCosmetics
        ? ('all' as const)
        : [...changedCosmeticSites];
      if (this.hostInfo.inlineWebview) {
        this.inlineDriver?.reloadMatchingDomains(targetSites);
      } else {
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
    this.notify();
  }

  /**
   * Called when user clicks ON/Pending on a website switch:
   * - If already locked & pending unlock, cancels the unlock immediately.
   * - If unlocked, opens systematic lock confirmation dialog.
   */
  requestLockWeb(pattern: string, displayLabel?: string): void {
    const snap = this.snapshot;
    if (!snap) return;
    if (snap.blocked_web.includes(pattern)) {
      void this.setWebBlocked(pattern, true);
      this.showToast('Unlock cancelled. Stays blocked');
      return;
    }
    const label = displayLabel || pattern;
    this.openDialog({
      kind: 'confirm-lock',
      title: `Block ${label}?`,
      detail: `${pattern} will be blocked across the browser and device.`,
      delayMinutes: effectiveDelayForFacet(`web:${pattern}`, snap),
      isSystemTool: false,
      confirmLabel: 'Block website',
      action: {op: 'web', pattern},
    });
  }

  /** Opens systematic lock confirmation for a URL path rule (`x.com/explore`). */
  requestLockPathRule(rawPattern: string, listId?: string): void {
    const snap = this.snapshot;
    if (!snap) return;
    const clean = rawPattern
      .trim()
      .replace(/^https?:\/\//i, '')
      .replace(/^www\./i, '')
      .replace(/\/+$/, '');
    if (!clean) return;
    const targetListId = listId ?? this.openedListId ?? 'default';
    const facet = `web:${clean}`;
    for (const other of snap.rule_lists) {
      if (other.source_url !== null || other.id === targetListId) continue;
      if ((snap.list_members[other.id] ?? []).includes(facet)) {
        this.showToast(`Already in list "${displayListName(other)}"`);
        return;
      }
    }
    if (snap.blocked_web.includes(clean)) {
      void this.setWebBlocked(clean, true);
      this.showToast('Unlock cancelled. Stays blocked');
      return;
    }
    const delayMin =
      snap.list_delays[targetListId] ?? snap.delay_minutes;
    this.openDialog({
      kind: 'confirm-lock',
      title: `Block ${clean}?`,
      detail: `Access to ${clean} will be blocked.`,
      delayMinutes: delayMin,
      isSystemTool: false,
      confirmLabel: clean.includes('/') ? 'Block page' : 'Block website',
      action: {op: 'path', pattern: clean, listId: targetListId},
    });
  }

  /** Opens systematic lock confirmation for an OS application. */
  requestLockApp(appId: string, label?: string): void {
    const snap = this.snapshot;
    if (!snap) return;
    if (snap.blocked_apps.includes(appId)) {
      void this.setAppBlocked(appId, true);
      this.showToast('Unlock cancelled. Stays blocked');
      return;
    }
    const found = this.installedApps.find((a) => a.app_id === appId);
    const appLabel = label || found?.label || appId;
    const isSys = isSystemUtilityApp(appId, appLabel, this.hostInfo.platform);
    this.openDialog({
      kind: 'confirm-lock',
      title: `Block ${appLabel}?`,
      detail: `${appLabel} will not open on this device while blocked.`,
      delayMinutes: effectiveDelayForFacet(`app:${appId}`, snap),
      isSystemTool: isSys,
      confirmLabel: 'Block app',
      action: {op: 'app', appId},
    });
  }

  /** Opens systematic lock confirmation for a distraction feed filter. */
  requestLockElement(elemId: string, friendlyName?: string): void {
    const snap = this.snapshot;
    if (!snap) return;
    if (snap.enabled_elements.includes(elemId)) {
      void this.setElementEnabled(elemId, true);
      this.showToast('Unlock cancelled. Stays hidden');
      return;
    }
    const [site, rawName] = elemId.split('|');
    const name = friendlyName || rawName || elemId;
    this.openDialog({
      kind: 'confirm-lock',
      title: `Hide ${name} on ${site}?`,
      detail: `The ${name.toLowerCase()} section on ${site} will be hidden.`,
      delayMinutes: effectiveDelayForFacet(`elem:${elemId}`, snap),
      isSystemTool: false,
      confirmLabel: `Hide ${name}`,
      action: {op: 'element', id: elemId},
    });
  }

  /** Executes the user-confirmed lock action from the confirmation modal. */
  async executeConfirmedLock(action: LockActionSpec): Promise<void> {
    this.closeDialog();
    try {
      if (action.op === 'web') {
        await this.setWebBlocked(action.pattern, true);
        this.showToast(`Blocked ${action.pattern}`);
      } else if (action.op === 'path') {
        if (action.listId && action.listId !== 'default') {
          await this.assignFacetToList(`web:${action.pattern}`, action.listId);
        }
        await this.addPathRule(action.pattern);
      } else if (action.op === 'app') {
        await this.setAppBlocked(action.appId, true);
        this.showToast('App blocked');
      } else if (action.op === 'element') {
        await this.setElementEnabled(action.id, true);
      } else if (action.op === 'list-batch') {
        for (const f of action.addFacets) {
          if (f.startsWith('preset:')) {
            const presetUrl = f.slice(7);
            const preset = this.meta.blocklist_presets.find(
              (p) => p.url === presetUrl,
            );
            await this.importBlocklist(
              preset?.label ?? 'Imported blocklist',
              presetUrl,
              action.listId,
            );
            continue;
          }
          if (f.startsWith('import:')) {
            const impId = f.slice(7);
            if (this.snapshot?.pending_list_removals[impId] !== undefined) {
              await this.bridge.cancelImportedListRemoval(impId);
            }
            await this.assignFacetToList(f, action.listId);
            continue;
          }
          // Assign the facet to the target list BEFORE locking so it never lands in Default
          // when Default has a stricter unlock wait time, window, or daily quota.
          await this.assignFacetToList(f, action.listId);
          if (f.startsWith('web:')) {
            const pattern = f.slice(4);
            if (!this.snapshot?.blocked_web.includes(pattern)) {
              if (pattern.includes('/')) {
                const snap = await this.bridge.addUserRule(pattern);
                this.applySnapshot(snap);
              } else {
                await this.setWebBlocked(pattern, true);
              }
            }
          } else if (
            f.startsWith('elem:') &&
            !this.snapshot?.enabled_elements.includes(f.slice(5))
          ) {
            await this.setElementEnabled(f.slice(5), true);
          } else if (
            f.startsWith('app:') &&
            !this.snapshot?.blocked_apps.includes(f.slice(4))
          ) {
            await this.setAppBlocked(f.slice(4), true);
          }
        }
        this.cancelListRulePicker();
        this.showToast('List saved');
      }
    } catch (err) {
      this.showToast(
        err instanceof Error ? err.message : 'Failed to apply lock rule',
      );
      void this.refreshSnapshot().catch(() => {});
    }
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
    this.notify();
  }

  toggleBookmarkBarFolderMenu(folder: string): void {
    this.openBookmarkBarFolder =
      this.openBookmarkBarFolder === folder ? null : folder;
    this.notify();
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
    this.liveDownloads = this.liveDownloads.filter(
      (d) => d.state === 'progressing',
    );
    const snap = await this.bridge.clearDownloads();
    this.applySnapshot(snap);
  }

  async controlDownload(
    id: string,
    action: 'pause' | 'resume' | 'cancel' | 'show',
    savePath?: string,
  ): Promise<void> {
    await this.bridge.downloadControl(id, action, savePath);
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

  async setRemoteCosmetics(enabled: boolean): Promise<void> {
    const snap = await this.bridge.setRemoteCosmetics(enabled);
    this.applySnapshot(snap, true);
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

  async requestUninstall(): Promise<void> {
    const snap = await this.bridge.requestUninstall();
    this.applySnapshot(snap);
    if (snap.uninstall_authorized) {
      this.showToast('Uninstall unlocked');
    } else {
      this.showToast('Uninstall timer started');
    }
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

  async requestSchedule(
    key: string,
    windowRule: WindowRule | null,
    quotaMinutes: number | null,
  ): Promise<void> {
    try {
      await this.bridge.requestWindow(key, windowRule);
      const snap = await this.bridge.requestQuota(key, quotaMinutes);
      this.applySnapshot(snap);
      this.closeDialog();
    } catch (err) {
      this.showToast(
        err instanceof Error ? err.message : 'Failed to save schedule',
      );
      void this.refreshSnapshot().catch(() => {});
    }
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

  async importBlocklist(
    name: string,
    url: string,
    targetListId?: string,
  ): Promise<void> {
    const cleanUrl = url.trim();
    this.showToast('Downloading blocklist…');
    try {
      let snap = await this.bridge.importBlocklistUrl(
        name,
        cleanUrl,
        targetListId,
      );
      if (targetListId && targetListId !== 'default') {
        const created = [...snap.rule_lists]
          .reverse()
          .find((l) => l.source_url === cleanUrl);
        if (
          created &&
          !(snap.list_members[targetListId] ?? []).includes(
            `import:${created.id}`,
          )
        ) {
          snap = await this.bridge.assignToList(
            `import:${created.id}`,
            targetListId,
          );
        }
      }
      this.applySnapshot(snap);
      this.closeDialog();
      this.showToast('Blocklist added to list');
    } catch (err) {
      this.showToast(
        err instanceof Error ? err.message : 'Blocklist import failed',
      );
    }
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

  get updateReadyToRestart(): boolean {
    return (
      this.hostInfo.platform === 'desktop' &&
      /restart app/i.test(this.updateStatus)
    );
  }

  async checkForUpdates(): Promise<void> {
    this.updateStatus = 'Checking for updates…';
    this.notify();
    try {
      this.updateStatus = await this.bridge.checkForUpdates();
    } catch (err) {
      this.updateStatus =
        err instanceof Error ? err.message : 'Update check failed';
    }
    this.notify();
  }

  async restartApp(): Promise<void> {
    await this.bridge.restartApp();
  }

  async devSetSystemDaemon(enabled: boolean): Promise<void> {
    this.hostInfo = await this.bridge.devSetSystemDaemon(enabled);
    await this.refreshSnapshot();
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
  // 1-second Ticker (Quota Metering + Pending Countdown Refresh)
  // ---------------------------------------------------------------------------

  private tickCounter = 0;
  private tickInFlight = false;

  private onSecondTick(): void {
    this.nowMs = Date.now();
    this.tickCounter++;

    const tab = this.activeTab;
    if (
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
    if (this.isSecondaryWindow && this.tickCounter % 15 === 0) {
      void this.refreshSnapshot().catch(() => {});
    }

    if (hasDuePendingAction(this.snapshot, this.nowMs)) {
      void this.refreshSnapshot();
    } else if (hasAnyPendingAction(this.snapshot)) {
      this.notify();
    }
  }
}

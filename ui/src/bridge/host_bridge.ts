/**
 * @fileoverview Platform-agnostic HostBridge decoupling the Lit Chrome WebUI
 * from Pure Chromium MV3 Native Messaging (PC) and Android `@JavascriptInterface`.
 *
 * All `dorabora_core` domain operations are implemented once in `BaseHostBridge`
 * against the canonical Rust JSON RPC schema (`CoreRpcRequest`).
 */

import type {
  Bookmark,
  CloudAccountStatus,
  CloudActivityOverview,
  CoreMeta,
  HostInfo,
  InstalledApp,
  OpenTabsTelemetryPayload,
  ServiceDef,
  SitePermissionDecision,
  SitePermissionsSnapshot,
  Snapshot,
  TickOutcome,
  WindowRule,
} from '../model/types.ts';

/** Native tab state update pushed from the Android browser engine. */
export interface NativeTabEvent {
  readonly tabId: string;
  readonly url?: string;
  readonly title?: string;
  readonly loading?: boolean;
  readonly progress?: number;
  readonly canGoBack?: boolean;
  readonly canGoForward?: boolean;
  readonly blockedUrl?: string | null;
  readonly networkError?: string | null;
  readonly sslErrorHost?: string | null;
  readonly audible?: boolean;
  readonly findActiveMatch?: number;
  readonly findTotalMatches?: number;
}

/** Event stream emitted asynchronously by the native host. */
export interface HostEventHandlers {
  onTabEvent(ev: NativeTabEvent): void;
  onNewTabRequested(url: string, incognito?: boolean): void;
  onCloseTabRequested?(tabId: string): void;
  onDownloadStarted(url: string, name: string): void;
  onSnapshotPushed(snapshot: Snapshot): void;
  onUpdateStatus(status: string): void;
  onHtmlFullscreenChanged?(fullscreen: boolean): void;
  onCloudStatusChanged?(status: CloudAccountStatus): void;
}

/** Abstract contract implemented by PC Chromium Extension and Android hosts. */
export interface HostBridge {
  getHostInfo(): Promise<HostInfo>;
  getMeta(): Promise<CoreMeta>;
  getSnapshot(): Promise<Snapshot>;
  getInstalledApps(): Promise<InstalledApp[]>;
  checkUrlBlocked(url: string, recordHit?: boolean): Promise<boolean>;
  tickUsage(url: string, seconds: number): Promise<TickOutcome>;

  requestDelay(minutes: number): Promise<Snapshot>;
  requestUninstall(): Promise<Snapshot>;
  cancelUninstall(): Promise<Snapshot>;
  completeUninstall(): Promise<boolean>;
  blockApp(appId: string): Promise<Snapshot>;
  unblockApp(appId: string): Promise<Snapshot>;
  blockWeb(pattern: string): Promise<Snapshot>;
  unblockWeb(pattern: string): Promise<Snapshot>;
  addUserRule(pattern: string): Promise<Snapshot>;
  deleteUserRule(pattern: string): Promise<Snapshot>;
  enableElement(id: string): Promise<Snapshot>;
  disableElement(id: string): Promise<Snapshot>;
  setRemoteCosmetics(enabled: boolean): Promise<Snapshot>;
  setFirewallLockdown(enabled: boolean): Promise<Snapshot>;

  createList(name: string): Promise<Snapshot>;
  renameList(listId: string, name: string): Promise<Snapshot>;
  deleteList(listId: string): Promise<Snapshot>;
  assignToList(facet: string, listId: string): Promise<Snapshot>;
  unassignFacet(facet: string): Promise<Snapshot>;
  requestListDelay(listId: string, minutes: number | null): Promise<Snapshot>;
  requestWindow(key: string, window: WindowRule | null): Promise<Snapshot>;
  requestQuota(key: string, minutes: number | null): Promise<Snapshot>;
  importBlocklistUrl(
    name: string,
    url: string,
    targetListId?: string,
  ): Promise<Snapshot>;
  removeImportedList(listId: string): Promise<Snapshot>;
  cancelImportedListRemoval(listId: string): Promise<Snapshot>;
  upsertService(service: ServiceDef): Promise<Snapshot>;
  removeService(id: string): Promise<Snapshot>;

  addHistory(url: string, title?: string): Promise<Snapshot>;
  removeHistoryEntry(url: string, visitedMs?: number): Promise<Snapshot>;
  clearHistory(): Promise<Snapshot>;
  addBookmark(url: string, title: string, folder?: string): Promise<Snapshot>;
  importBookmarks(bookmarks: readonly Bookmark[]): Promise<Snapshot>;
  removeBookmark(url: string): Promise<Snapshot>;
  clearDownloads(): Promise<Snapshot>;
  openDownloadsFolder(): Promise<void>;
  saveTabs(urls: readonly string[], current: number): Promise<Snapshot>;

  fetchSearchSuggestions(query: string): Promise<string[]>;
  checkForUpdates(): Promise<string>;
  shareUrl(url: string): Promise<void>;
  copyText(text: string): Promise<void>;
  readClipboardText(): Promise<string>;
  clearSiteData(url: string, incognito?: boolean): Promise<void>;
  clearIncognitoData(): Promise<void>;
  allowInsecureHost(host: string): Promise<void>;
  windowClose(): Promise<void>;

  getSitePermissions(): Promise<SitePermissionsSnapshot>;
  setSitePermission(
    origin: string,
    permission: string,
    setting: SitePermissionDecision,
  ): Promise<SitePermissionsSnapshot>;
  setDefaultPermission(
    permission: string,
    setting: SitePermissionDecision,
  ): Promise<SitePermissionsSnapshot>;
  resetSitePermissions(origin?: string): Promise<SitePermissionsSnapshot>;

  // Native Android tab engine controls (no-ops on PC Chromium Extension).
  setOverlayExpanded(expanded: boolean): void;
  setThemeSurface(surfaceHex: string, isDark: boolean): void;
  nativeTabOpen(tabId: string, url: string, incognito?: boolean): void;
  nativeTabSelect(tabId: string | null): void;
  nativeTabClose(tabId: string): void;
  nativeTabNav(
    tabId: string,
    action: 'back' | 'forward' | 'reload' | 'stop',
  ): void;
  nativeTabSetDesktopMode(tabId: string, enabled: boolean): void;
  nativeTabFind(tabId: string, query: string, forward: boolean): void;
  nativeTabClearFind(tabId: string): void;
  nativeTabPrint(tabId: string): void;
  nativeTabSavePage(tabId: string): void;

  // Cloud Account (Google Sign-In), Cross-Device Activity Telemetry & Default Browser.
  cloudGetStatus(): Promise<CloudAccountStatus | null>;
  cloudSignInGoogle(): Promise<CloudAccountStatus>;
  cloudSignOut(): Promise<CloudAccountStatus | null>;
  cloudUpdatePrefs(patch: {
    readonly apiUrl?: string;
    readonly telemetryEnabled?: boolean;
    readonly capturePageTitles?: boolean;
    readonly excludedDomains?: readonly string[];
  }): Promise<CloudAccountStatus | null>;
  cloudSyncNow(): Promise<CloudAccountStatus | null>;
  cloudGetStatsOverview(params: {
    readonly days: number;
    readonly platform: 'all' | 'linux' | 'android';
    readonly state: 'active' | 'all';
    readonly flush?: boolean;
  }): Promise<CloudActivityOverview>;
  cloudAcceptTerms(version: string): Promise<CloudAccountStatus | null>;
  cloudEnableDesktopFocus(): Promise<CloudAccountStatus | null>;
  reportOpenTabs(payload: OpenTabsTelemetryPayload): void;
  openUsageAccessSettings(): Promise<void>;
  openNotificationAccessSettings(): Promise<void>;
  requestLocationPermission(): Promise<void>;
  setDefaultBrowser(): Promise<boolean>;

  // DEV sandbox actions (only active when `HostInfo.isDev === true`).
  devFastForwardPending(): Promise<Snapshot>;
  devResetState(): Promise<Snapshot>;

  subscribe(handlers: HostEventHandlers): () => void;
}

interface AndroidJsInterface {
  dispatchRpc(requestJson: string): string;
  getHostInfoJson(): string;
  getInstalledAppsJson(): string;
  fetchSuggestionsJson(query: string): string;
  importBlocklistUrlJson(name: string, url: string): string;
  checkForUpdatesAsync(): void;
  shareUrl(url: string): void;
  copyText(text: string): void;
  readClipboardText?(): string;
  clearSiteData?(url: string): void;
  clearIncognitoData?(): void;
  allowInsecureHost?(host: string): void;
  openDownloads(): void;
  setOverlayExpanded(expanded: boolean): void;
  setFloatingNavState?(activeSpace: string, visible: boolean): void;
  setFloatingNavScrollHidden?(hidden: boolean): void;
  setThemeSurface?(surfaceHex: string, isDark: boolean): void;
  tabOpen(tabId: string, url: string): void;
  tabOpenIncognito?(tabId: string, url: string): void;
  tabSelect(tabId: string): void;
  tabHideAll(): void;
  tabClose(tabId: string): void;
  tabNav(tabId: string, action: string): void;
  tabSetDesktopMode(tabId: string, enabled: boolean): void;
  tabFind(tabId: string, query: string, forward: boolean): void;
  tabClearFind(tabId: string): void;
  tabPrint?(tabId: string): void;
  tabSavePage?(tabId: string): void;
  getSitePermissionsJson?(): string;
  setSitePermissionJson?(
    origin: string,
    permission: string,
    setting: string,
  ): string;
  setDefaultPermissionJson?(permission: string, setting: string): string;
  resetSitePermissionsJson?(origin: string): string;
  cloudGetStatusJson?(): string;
  cloudAcceptTermsJson?(version: string): string;
  cloudSignInGoogle?(): void;
  cloudSignOut?(): string;
  cloudUpdatePrefsJson?(patchJson: string): string;
  cloudSyncNow?(): void;
  cloudGetStatsOverview?(
    days: number,
    platform: string,
    state: string,
    flush: boolean,
  ): void;
  reportOpenTabsJson?(payloadJson: string): void;
  openUsageAccessSettings?(): void;
  openNotificationAccessSettings?(): void;
  requestLocationPermission?(): void;
  setDefaultBrowser?(): void;
  completeUninstall?(): boolean;
  closeApp?(): void;
}

declare global {
  interface Window {
    readonly doraboraAndroid?: AndroidJsInterface;
    __doraboraOnHostEvent?: (eventName: string, payload: unknown) => void;
    __doraboraHandleSystemBack?: () => boolean;
    __doraboraSwitchSpace?: (space: 'browser' | 'blocking' | 'settings') => void;
  }
}

/** Shared implementation of all canonical `dorabora_core` JSON RPC operations. */
abstract class BaseHostBridge implements HostBridge {
  protected abstract dispatchCoreRpc(
    req: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;

  private async rpcSnapshot(req: Record<string, unknown>): Promise<Snapshot> {
    const resp = await this.dispatchCoreRpc(req);
    return resp['snapshot'] as Snapshot;
  }

  async getMeta(): Promise<CoreMeta> {
    const resp = await this.dispatchCoreRpc({op: 'get_meta'});
    return {
      core_version: String(resp['core_version'] ?? ''),
      element_catalog: resp['element_catalog'] as CoreMeta['element_catalog'],
      delay_choices: resp['delay_choices'] as CoreMeta['delay_choices'],
      blocklist_presets:
        resp['blocklist_presets'] as CoreMeta['blocklist_presets'],
    };
  }

  getSnapshot(): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'get_snapshot'});
  }

  async checkUrlBlocked(url: string, recordHit = false): Promise<boolean> {
    const resp = await this.dispatchCoreRpc({
      op: 'check_url',
      url,
      ...(recordHit ? {record_hit: true} : {}),
    });
    return Boolean(resp['blocked']);
  }

  async tickUsage(url: string, seconds: number): Promise<TickOutcome> {
    const resp = await this.dispatchCoreRpc({op: 'tick_usage', url, seconds});
    return {
      newly_hidden_elements:
        (resp['newly_hidden_elements'] as string[] | undefined) ?? [],
      url_now_blocked: Boolean(resp['url_now_blocked']),
    };
  }

  requestDelay(minutes: number): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'request_delay', minutes});
  }

  requestUninstall(): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'request_uninstall'});
  }

  cancelUninstall(): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'cancel_uninstall'});
  }

  completeUninstall(): Promise<boolean> {
    return Promise.resolve(false);
  }

  blockApp(appId: string): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'block_app', app_id: appId});
  }

  unblockApp(appId: string): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'unblock_app', app_id: appId});
  }

  blockWeb(pattern: string): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'block_web', pattern});
  }

  unblockWeb(pattern: string): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'unblock_web', pattern});
  }

  addUserRule(pattern: string): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'add_user_rule', pattern});
  }

  deleteUserRule(pattern: string): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'delete_user_rule', pattern});
  }

  enableElement(id: string): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'enable_element', id});
  }

  disableElement(id: string): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'disable_element', id});
  }

  setRemoteCosmetics(enabled: boolean): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'set_remote_cosmetics', enabled});
  }

  setFirewallLockdown(enabled: boolean): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'set_firewall_lockdown', enabled});
  }

  createList(name: string): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'create_list', name, source_url: null});
  }

  renameList(listId: string, name: string): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'rename_list', list_id: listId, name});
  }

  deleteList(listId: string): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'delete_list', list_id: listId});
  }

  assignToList(facet: string, listId: string): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'assign_to_list', facet, list_id: listId});
  }

  unassignFacet(facet: string): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'unassign', facet});
  }

  requestListDelay(listId: string, minutes: number | null): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'request_list_delay', list_id: listId, minutes});
  }

  requestWindow(key: string, window: WindowRule | null): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'request_window', key, window});
  }

  requestQuota(key: string, minutes: number | null): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'request_quota', key, minutes});
  }

  removeImportedList(listId: string): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'remove_imported_list', list_id: listId});
  }

  cancelImportedListRemoval(listId: string): Promise<Snapshot> {
    return this.rpcSnapshot({
      op: 'cancel_imported_list_removal',
      list_id: listId,
    });
  }

  upsertService(service: ServiceDef): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'upsert_service', service});
  }

  removeService(id: string): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'remove_service', id});
  }

  addHistory(url: string, title = ''): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'add_history', url, title});
  }

  removeHistoryEntry(url: string, visitedMs?: number): Promise<Snapshot> {
    return this.rpcSnapshot({
      op: 'remove_history_entry',
      url,
      visited_ms: visitedMs && visitedMs > 0 ? visitedMs : null,
    });
  }

  clearHistory(): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'clear_history'});
  }

  addBookmark(url: string, title: string, folder = ''): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'add_bookmark', url, title, folder});
  }

  importBookmarks(bookmarks: readonly Bookmark[]): Promise<Snapshot> {
    return this.rpcSnapshot({
      op: 'import_bookmarks',
      bookmarks: bookmarks.map((b) => ({
        url: b.url,
        title: b.title,
        folder: b.folder ?? '',
      })),
    });
  }

  removeBookmark(url: string): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'remove_bookmark', url});
  }

  clearDownloads(): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'clear_downloads'});
  }

  saveTabs(urls: readonly string[], current: number): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'save_tabs', urls: [...urls], current});
  }

  abstract getHostInfo(): Promise<HostInfo>;
  abstract getInstalledApps(): Promise<InstalledApp[]>;
  abstract importBlocklistUrl(
    name: string,
    url: string,
    targetListId?: string,
  ): Promise<Snapshot>;
  abstract openDownloadsFolder(): Promise<void>;
  abstract fetchSearchSuggestions(query: string): Promise<string[]>;
  abstract checkForUpdates(): Promise<string>;
  abstract shareUrl(url: string): Promise<void>;
  abstract copyText(text: string): Promise<void>;
  abstract readClipboardText(): Promise<string>;
  abstract clearSiteData(url: string, incognito?: boolean): Promise<void>;
  abstract clearIncognitoData(): Promise<void>;
  abstract allowInsecureHost(host: string): Promise<void>;

  windowClose(): Promise<void> {
    return Promise.resolve();
  }

  getSitePermissions(): Promise<SitePermissionsSnapshot> {
    return Promise.resolve({defaults: {}, overrides: {}});
  }
  setSitePermission(
    _origin: string,
    _permission: string,
    _setting: SitePermissionDecision,
  ): Promise<SitePermissionsSnapshot> {
    return Promise.resolve({defaults: {}, overrides: {}});
  }
  setDefaultPermission(
    _permission: string,
    _setting: SitePermissionDecision,
  ): Promise<SitePermissionsSnapshot> {
    return Promise.resolve({defaults: {}, overrides: {}});
  }
  resetSitePermissions(_origin?: string): Promise<SitePermissionsSnapshot> {
    return Promise.resolve({defaults: {}, overrides: {}});
  }

  setOverlayExpanded(_expanded: boolean): void {}
  setThemeSurface(_surfaceHex: string, _isDark: boolean): void {}
  nativeTabOpen(_tabId: string, _url: string, _incognito?: boolean): void {}
  nativeTabSelect(_tabId: string | null): void {}
  nativeTabClose(_tabId: string): void {}
  nativeTabNav(
    _tabId: string,
    _action: 'back' | 'forward' | 'reload' | 'stop',
  ): void {}
  nativeTabSetDesktopMode(_tabId: string, _enabled: boolean): void {}
  nativeTabFind(_tabId: string, _query: string, _forward: boolean): void {}
  nativeTabClearFind(_tabId: string): void {}
  nativeTabPrint(_tabId: string): void {}
  nativeTabSavePage(_tabId: string): void {}

  cloudGetStatus(): Promise<CloudAccountStatus | null> {
    return Promise.resolve(null);
  }
  cloudSignInGoogle(): Promise<CloudAccountStatus> {
    return Promise.reject(new Error('Google Sign-In unsupported on this host'));
  }
  cloudSignOut(): Promise<CloudAccountStatus | null> {
    return Promise.resolve(null);
  }
  cloudUpdatePrefs(_patch: {
    readonly apiUrl?: string;
    readonly telemetryEnabled?: boolean;
    readonly capturePageTitles?: boolean;
    readonly excludedDomains?: readonly string[];
  }): Promise<CloudAccountStatus | null> {
    return Promise.resolve(null);
  }
  cloudSyncNow(): Promise<CloudAccountStatus | null> {
    return Promise.resolve(null);
  }
  cloudGetStatsOverview(_params: {
    readonly days: number;
    readonly platform: 'all' | 'linux' | 'android';
    readonly state: 'active' | 'all';
    readonly flush?: boolean;
  }): Promise<CloudActivityOverview> {
    return Promise.reject(new Error('Activity stats unavailable on this host'));
  }
  cloudAcceptTerms(_version: string): Promise<CloudAccountStatus | null> {
    return Promise.resolve(null);
  }
  cloudEnableDesktopFocus(): Promise<CloudAccountStatus | null> {
    return Promise.resolve(null);
  }
  reportOpenTabs(_payload: OpenTabsTelemetryPayload): void {}
  openUsageAccessSettings(): Promise<void> {
    return Promise.resolve();
  }
  openNotificationAccessSettings(): Promise<void> {
    return Promise.resolve();
  }
  requestLocationPermission(): Promise<void> {
    return Promise.resolve();
  }
  setDefaultBrowser(): Promise<boolean> {
    return Promise.resolve(false);
  }

  devFastForwardPending(): Promise<Snapshot> {
    return this.getSnapshot();
  }
  devResetState(): Promise<Snapshot> {
    return this.getSnapshot();
  }

  abstract subscribe(handlers: HostEventHandlers): () => void;
}

/** Android WebUI host bridge backed by `AndroidUiBridge` + GeckoView engine. */
class AndroidHostBridge extends BaseHostBridge {
  private readonly android: AndroidJsInterface;
  private pendingUpdateResolver: ((msg: string) => void) | null = null;
  private pendingCloudAuth:
    | {
        readonly resolve: (s: CloudAccountStatus) => void;
        readonly reject: (e: Error) => void;
      }
    | null = null;
  private pendingCloudSync:
    | ((s: CloudAccountStatus | null) => void)
    | null = null;
  private pendingCloudStats:
    | {
        readonly resolve: (d: CloudActivityOverview) => void;
        readonly reject: (e: Error) => void;
      }
    | null = null;

  constructor(android: AndroidJsInterface) {
    super();
    this.android = android;
  }

  protected override async dispatchCoreRpc(
    req: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const raw = this.android.dispatchRpc(JSON.stringify(req));
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed['status'] === 'error') {
      throw new Error(String(parsed['message'] ?? 'Core RPC error'));
    }
    return parsed;
  }

  override async getHostInfo(): Promise<HostInfo> {
    return JSON.parse(this.android.getHostInfoJson()) as HostInfo;
  }

  override async getInstalledApps(): Promise<InstalledApp[]> {
    return JSON.parse(this.android.getInstalledAppsJson()) as InstalledApp[];
  }

  override async importBlocklistUrl(
    name: string,
    url: string,
    _targetListId?: string,
  ): Promise<Snapshot> {
    const raw = this.android.importBlocklistUrlJson(name, url);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed['status'] === 'error') {
      throw new Error(String(parsed['message'] ?? 'Failed to import blocklist'));
    }
    return parsed['snapshot'] as Snapshot;
  }

  override openDownloadsFolder(): Promise<void> {
    this.android.openDownloads();
    return Promise.resolve();
  }

  override fetchSearchSuggestions(query: string): Promise<string[]> {
    try {
      const raw = this.android.fetchSuggestionsJson(query);
      return Promise.resolve(JSON.parse(raw) as string[]);
    } catch {
      return Promise.resolve([]);
    }
  }

  override checkForUpdates(): Promise<string> {
    return new Promise((resolve) => {
      if (this.pendingUpdateResolver) {
        this.pendingUpdateResolver('Superseded by newer update check');
        this.pendingUpdateResolver = null;
      }
      this.pendingUpdateResolver = resolve;
      this.android.checkForUpdatesAsync();
    });
  }

  override shareUrl(url: string): Promise<void> {
    this.android.shareUrl(url);
    return Promise.resolve();
  }

  override copyText(text: string): Promise<void> {
    this.android.copyText(text);
    return Promise.resolve();
  }

  override async readClipboardText(): Promise<string> {
    try {
      return this.android.readClipboardText?.() ?? '';
    } catch {
      return '';
    }
  }

  override async clearSiteData(url: string, _incognito?: boolean): Promise<void> {
    this.android.clearSiteData?.(url);
  }

  override clearIncognitoData(): Promise<void> {
    this.android.clearIncognitoData?.();
    return Promise.resolve();
  }

  override allowInsecureHost(host: string): Promise<void> {
    this.android.allowInsecureHost?.(host);
    return Promise.resolve();
  }

  override async getSitePermissions(): Promise<SitePermissionsSnapshot> {
    const raw = this.android.getSitePermissionsJson?.();
    if (!raw) return {defaults: {}, overrides: {}};
    return JSON.parse(raw) as SitePermissionsSnapshot;
  }

  override async setSitePermission(
    origin: string,
    permission: string,
    setting: SitePermissionDecision,
  ): Promise<SitePermissionsSnapshot> {
    const raw = this.android.setSitePermissionJson?.(
      origin,
      permission,
      setting,
    );
    if (!raw) return {defaults: {}, overrides: {}};
    return JSON.parse(raw) as SitePermissionsSnapshot;
  }

  override async setDefaultPermission(
    permission: string,
    setting: SitePermissionDecision,
  ): Promise<SitePermissionsSnapshot> {
    const raw = this.android.setDefaultPermissionJson?.(permission, setting);
    if (!raw) return {defaults: {}, overrides: {}};
    return JSON.parse(raw) as SitePermissionsSnapshot;
  }

  override async resetSitePermissions(
    origin?: string,
  ): Promise<SitePermissionsSnapshot> {
    const raw = this.android.resetSitePermissionsJson?.(origin ?? '');
    if (!raw) return {defaults: {}, overrides: {}};
    return JSON.parse(raw) as SitePermissionsSnapshot;
  }

  override setOverlayExpanded(expanded: boolean): void {
    this.android.setOverlayExpanded(expanded);
  }

  override setThemeSurface(surfaceHex: string, isDark: boolean): void {
    this.android.setThemeSurface?.(surfaceHex, isDark);
  }

  override nativeTabOpen(tabId: string, url: string, incognito = false): void {
    if (incognito && this.android.tabOpenIncognito) {
      this.android.tabOpenIncognito(tabId, url);
    } else {
      this.android.tabOpen(tabId, url);
    }
  }

  override nativeTabSelect(tabId: string | null): void {
    if (tabId === null) {
      this.android.tabHideAll();
    } else {
      this.android.tabSelect(tabId);
    }
  }

  override nativeTabClose(tabId: string): void {
    this.android.tabClose(tabId);
  }

  override nativeTabNav(
    tabId: string,
    action: 'back' | 'forward' | 'reload' | 'stop',
  ): void {
    this.android.tabNav(tabId, action);
  }

  override nativeTabSetDesktopMode(tabId: string, enabled: boolean): void {
    this.android.tabSetDesktopMode(tabId, enabled);
  }

  override nativeTabFind(tabId: string, query: string, forward: boolean): void {
    this.android.tabFind(tabId, query, forward);
  }

  override nativeTabClearFind(tabId: string): void {
    this.android.tabClearFind(tabId);
  }

  override nativeTabPrint(tabId: string): void {
    this.android.tabPrint?.(tabId);
  }

  override nativeTabSavePage(tabId: string): void {
    this.android.tabSavePage?.(tabId);
  }

  override windowClose(): Promise<void> {
    this.android.closeApp?.();
    return Promise.resolve();
  }

  override async cloudGetStatus(): Promise<CloudAccountStatus | null> {
    const raw = this.android.cloudGetStatusJson?.();
    if (!raw) return null;
    return JSON.parse(raw) as CloudAccountStatus;
  }

  override async cloudAcceptTerms(
    version: string,
  ): Promise<CloudAccountStatus | null> {
    const raw = this.android.cloudAcceptTermsJson?.(version);
    if (!raw) return null;
    return JSON.parse(raw) as CloudAccountStatus;
  }

  override cloudSignInGoogle(): Promise<CloudAccountStatus> {
    return new Promise((resolve, reject) => {
      if (!this.android.cloudSignInGoogle) {
        reject(new Error('Google Sign-In unavailable'));
        return;
      }
      if (this.pendingCloudAuth) {
        this.pendingCloudAuth.reject(new Error('Superseded by newer sign-in'));
        this.pendingCloudAuth = null;
      }
      this.pendingCloudAuth = {resolve, reject};
      this.android.cloudSignInGoogle();
    });
  }

  override openUsageAccessSettings(): Promise<void> {
    this.android.openUsageAccessSettings?.();
    return Promise.resolve();
  }

  override openNotificationAccessSettings(): Promise<void> {
    this.android.openNotificationAccessSettings?.();
    return Promise.resolve();
  }

  override requestLocationPermission(): Promise<void> {
    this.android.requestLocationPermission?.();
    return Promise.resolve();
  }

  override setDefaultBrowser(): Promise<boolean> {
    this.android.setDefaultBrowser?.();
    return Promise.resolve(true);
  }

  override completeUninstall(): Promise<boolean> {
    return Promise.resolve(Boolean(this.android.completeUninstall?.()));
  }

  override async cloudSignOut(): Promise<CloudAccountStatus | null> {
    const raw = this.android.cloudSignOut?.();
    if (!raw) return null;
    return JSON.parse(raw) as CloudAccountStatus;
  }

  override async cloudUpdatePrefs(patch: {
    readonly apiUrl?: string;
    readonly telemetryEnabled?: boolean;
    readonly capturePageTitles?: boolean;
    readonly excludedDomains?: readonly string[];
  }): Promise<CloudAccountStatus | null> {
    const raw = this.android.cloudUpdatePrefsJson?.(JSON.stringify(patch));
    if (!raw) return null;
    return JSON.parse(raw) as CloudAccountStatus;
  }

  override cloudSyncNow(): Promise<CloudAccountStatus | null> {
    return new Promise((resolve) => {
      if (!this.android.cloudSyncNow) {
        resolve(null);
        return;
      }
      if (this.pendingCloudSync) {
        this.pendingCloudSync(null);
        this.pendingCloudSync = null;
      }
      this.pendingCloudSync = resolve;
      this.android.cloudSyncNow();
    });
  }

  override cloudGetStatsOverview(params: {
    readonly days: number;
    readonly platform: 'all' | 'linux' | 'android';
    readonly state: 'active' | 'all';
    readonly flush?: boolean;
  }): Promise<CloudActivityOverview> {
    return new Promise((resolve, reject) => {
      if (!this.android.cloudGetStatsOverview) {
        reject(new Error('Activity stats unavailable'));
        return;
      }
      if (this.pendingCloudStats) {
        this.pendingCloudStats.reject(new Error('Superseded by newer request'));
        this.pendingCloudStats = null;
      }
      this.pendingCloudStats = {resolve, reject};
      this.android.cloudGetStatsOverview(
        params.days,
        params.platform,
        params.state,
        Boolean(params.flush),
      );
    });
  }

  override reportOpenTabs(payload: OpenTabsTelemetryPayload): void {
    this.android.reportOpenTabsJson?.(JSON.stringify(payload));
  }

  override subscribe(handlers: HostEventHandlers): () => void {
    window.__doraboraOnHostEvent = (eventName: string, payload: unknown) => {
      const p = payload as Record<string, unknown>;
      if (eventName === 'tab-event') {
        handlers.onTabEvent(payload as NativeTabEvent);
      } else if (eventName === 'new-tab') {
        const incog =
          typeof p['incognito'] === 'boolean' ? p['incognito'] : undefined;
        handlers.onNewTabRequested(String(p['url'] ?? ''), incog);
      } else if (eventName === 'close-tab') {
        const tabId = String(p['tabId'] ?? '');
        if (tabId) {
          handlers.onCloseTabRequested?.(tabId);
        }
      } else if (eventName === 'fullscreen') {
        handlers.onHtmlFullscreenChanged?.(Boolean(p['fullscreen']));
      } else if (eventName === 'download') {
        handlers.onDownloadStarted(
          String(p['url'] ?? ''),
          String(p['name'] ?? 'download'),
        );
      } else if (eventName === 'snapshot') {
        handlers.onSnapshotPushed(payload as Snapshot);
      } else if (eventName === 'update-result') {
        const status = String(p['status'] ?? '');
        handlers.onUpdateStatus(status);
        if (this.pendingUpdateResolver) {
          this.pendingUpdateResolver(status);
          this.pendingUpdateResolver = null;
        }
      } else if (eventName === 'cloud-auth-result') {
        const err = p['error'];
        const status = p['status'] as CloudAccountStatus;
        if (this.pendingCloudAuth) {
          const pending = this.pendingCloudAuth;
          this.pendingCloudAuth = null;
          if (typeof err === 'string' && err) {
            pending.reject(new Error(err));
          } else {
            pending.resolve(status);
          }
        }
      } else if (eventName === 'cloud-sync-result') {
        const status = (p['status'] as CloudAccountStatus | undefined) ?? null;
        if (this.pendingCloudSync) {
          const resolve = this.pendingCloudSync;
          this.pendingCloudSync = null;
          resolve(status);
        }
      } else if (eventName === 'cloud-stats-result') {
        if (this.pendingCloudStats) {
          const pending = this.pendingCloudStats;
          this.pendingCloudStats = null;
          const err = p['error'];
          if (typeof err === 'string' && err) {
            pending.reject(new Error(err));
          } else {
            pending.resolve(p['data'] as CloudActivityOverview);
          }
        }
      } else if (eventName === 'cloud-status') {
        handlers.onCloudStatusChanged?.(payload as CloudAccountStatus);
      }
    };
    return () => {
      window.__doraboraOnHostEvent = undefined;
    };
  }
}

interface ChromeRuntimeApi {
  readonly id?: string;
  sendMessage<T = unknown>(message: unknown): Promise<T>;
  onMessage?: {
    addListener(
      cb: (
        message: unknown,
        sender: unknown,
        sendResponse: (resp?: unknown) => void,
      ) => void,
    ): void;
    removeListener(
      cb: (
        message: unknown,
        sender: unknown,
        sendResponse: (resp?: unknown) => void,
      ) => void,
    ): void;
  };
}

function getChromeRuntime(): ChromeRuntimeApi | null {
  const g = globalThis as unknown as {chrome?: {runtime?: ChromeRuntimeApi}};
  return g.chrome?.runtime?.id ? g.chrome.runtime : null;
}

/**
 * Pure Chromium Manifest V3 Extension bridge.
 * Forwards `dorabora_core` RPCs to the extension service worker (`sw.js`),
 * which communicates with `dorabora_daemon` via Chrome Native Messaging (`dorabora_nmh`).
 */
class ChromeExtensionHostBridge extends BaseHostBridge {
  private readonly runtime: ChromeRuntimeApi;

  constructor(runtime: ChromeRuntimeApi) {
    super();
    this.runtime = runtime;
  }

  protected override async dispatchCoreRpc(
    req: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const resp = await this.runtime.sendMessage<Record<string, unknown>>({
      type: 'daemon_rpc',
      payload: req,
    });
    if (!resp || typeof resp !== 'object') {
      throw new Error('Daemon unreachable via Native Messaging');
    }
    if (resp['status'] === 'error') {
      throw new Error(String(resp['message'] ?? 'Daemon RPC failed'));
    }
    return resp;
  }

  override async openDownloadsFolder(): Promise<void> {
    await this.runtime.sendMessage({type: 'open_downloads_folder'});
  }

  override async fetchSearchSuggestions(query: string): Promise<string[]> {
    const resp = await this.runtime
      .sendMessage<{readonly suggestions?: string[]}>({
        type: 'fetch_suggestions',
        query,
      })
      .catch(() => null);
    return Array.isArray(resp?.suggestions) ? resp.suggestions : [];
  }

  override async shareUrl(url: string): Promise<void> {
    await this.copyText(url);
  }

  override async clearSiteData(url: string): Promise<void> {
    await this.runtime.sendMessage({type: 'clear_site_data', url});
  }

  override async clearIncognitoData(): Promise<void> {}

  override async allowInsecureHost(): Promise<void> {}

  override async devFastForwardPending(): Promise<Snapshot> {
    const resp = await this.dispatchCoreRpc({op: 'dev_fast_forward_pending'});
    return resp['snapshot'] as Snapshot;
  }

  override async devResetState(): Promise<Snapshot> {
    const resp = await this.dispatchCoreRpc({op: 'dev_reset_state'});
    return resp['snapshot'] as Snapshot;
  }

  override async getHostInfo(): Promise<HostInfo> {
    const resp = await this.runtime
      .sendMessage<Partial<HostInfo>>({type: 'get_host_info'})
      .catch(() => null);
    return {
      platform: 'desktop',
      appVersion: resp?.appVersion ?? '0.8.8',
      coreVersion: resp?.coreVersion ?? '0.8.8',
      isDev: Boolean(resp?.isDev),
      enforcementActive: resp?.enforcementActive ?? true,
      enforcementSummary:
        resp?.enforcementSummary ?? 'Pure Chromium + dorabora_daemon',
      chromeExtension: true,
    };
  }

  override async getMeta(): Promise<CoreMeta> {
    const resp = await this.dispatchCoreRpc({op: 'get_desktop_meta'});
    return {
      core_version: String(resp['core_version'] ?? '0.8.8'),
      element_catalog: Array.isArray(resp['element_catalog'])
        ? (resp['element_catalog'] as CoreMeta['element_catalog'])
        : [],
      delay_choices: Array.isArray(resp['delay_choices'])
        ? (resp['delay_choices'] as number[])
        : [0, 5, 15, 60, 1440],
      blocklist_presets: Array.isArray(resp['blocklist_presets'])
        ? (resp['blocklist_presets'] as CoreMeta['blocklist_presets'])
        : [],
    };
  }

  override async getInstalledApps(): Promise<InstalledApp[]> {
    const resp = await this.runtime
      .sendMessage<{readonly apps?: InstalledApp[]}>({type: 'get_installed_apps'})
      .catch(() => null);
    return Array.isArray(resp?.apps) ? resp.apps : [];
  }

  override async importBlocklistUrl(
    name: string,
    url: string,
    targetListId?: string,
  ): Promise<Snapshot> {
    const resp = await this.runtime.sendMessage<{
      readonly ok?: boolean;
      readonly snapshot?: Snapshot;
      readonly error?: string;
    }>({
      type: 'import_blocklist_url',
      name,
      url,
      targetListId: targetListId ?? null,
    });
    if (!resp?.ok || !resp.snapshot) {
      throw new Error(resp?.error || 'Failed to import blocklist URL');
    }
    return resp.snapshot;
  }

  override async checkForUpdates(): Promise<string> {
    const resp = await this.dispatchCoreRpc({op: 'check_update'});
    const outcome = resp['outcome'] as
      | {
          readonly kind?: string;
          readonly current_version?: string;
          readonly target_version?: string;
          readonly message?: string;
        }
      | undefined;
    if (!outcome) return 'Update status unavailable';
    if (outcome.kind === 'up_to_date') {
      return `Up to date (v${outcome.current_version ?? ''})`;
    }
    if (outcome.kind === 'installing') {
      return `Installing update v${outcome.target_version ?? ''} in background…`;
    }
    return outcome.message || 'Update check complete';
  }

  override async cloudGetStatus(): Promise<CloudAccountStatus | null> {
    const resp = await this.runtime
      .sendMessage<{readonly status?: CloudAccountStatus | null}>({
        type: 'cloud_get_status',
      })
      .catch(() => null);
    return resp?.status ?? null;
  }

  override async cloudSignInGoogle(): Promise<CloudAccountStatus> {
    const resp = await this.runtime.sendMessage<{
      readonly ok?: boolean;
      readonly status?: CloudAccountStatus;
      readonly error?: string;
    }>({type: 'cloud_sign_in_google'});
    if (!resp?.ok || !resp.status) {
      throw new Error(resp?.error || 'Google Sign-In failed');
    }
    return resp.status;
  }

  override async cloudSignOut(): Promise<CloudAccountStatus | null> {
    const resp = await this.runtime
      .sendMessage<{readonly status?: CloudAccountStatus | null}>({
        type: 'cloud_sign_out',
      })
      .catch(() => null);
    return resp?.status ?? null;
  }

  override async cloudUpdatePrefs(patch: {
    readonly apiUrl?: string;
    readonly telemetryEnabled?: boolean;
    readonly capturePageTitles?: boolean;
    readonly excludedDomains?: readonly string[];
  }): Promise<CloudAccountStatus | null> {
    const resp = await this.runtime
      .sendMessage<{readonly status?: CloudAccountStatus | null}>({
        type: 'cloud_update_prefs',
        patch,
      })
      .catch(() => null);
    return resp?.status ?? null;
  }

  override async cloudSyncNow(): Promise<CloudAccountStatus | null> {
    const resp = await this.runtime
      .sendMessage<{readonly status?: CloudAccountStatus | null}>({
        type: 'cloud_sync_now',
      })
      .catch(() => null);
    return resp?.status ?? null;
  }

  override async cloudGetStatsOverview(params: {
    readonly days: number;
    readonly platform: 'all' | 'linux' | 'android';
    readonly state: 'active' | 'all';
    readonly flush?: boolean;
  }): Promise<CloudActivityOverview> {
    const resp = await this.runtime.sendMessage<{
      readonly ok?: boolean;
      readonly data?: CloudActivityOverview;
      readonly error?: string;
    }>({
      type: 'cloud_get_stats_overview',
      params,
    });
    if (!resp?.ok || !resp.data) {
      throw new Error(resp?.error || 'Failed to load activity stats');
    }
    return resp.data;
  }

  override async cloudAcceptTerms(
    version: string,
  ): Promise<CloudAccountStatus | null> {
    const resp = await this.runtime
      .sendMessage<{readonly status?: CloudAccountStatus | null}>({
        type: 'cloud_accept_terms',
        version,
      })
      .catch(() => null);
    return resp?.status ?? null;
  }

  override async cloudEnableDesktopFocus(): Promise<CloudAccountStatus | null> {
    const resp = await this.runtime.sendMessage<{
      readonly ok?: boolean;
      readonly status?: CloudAccountStatus | null;
      readonly error?: string;
    }>({type: 'cloud_enable_desktop_focus'});
    if (!resp?.ok) {
      throw new Error(resp?.error || 'Failed to enable desktop focus tracking');
    }
    return resp.status ?? null;
  }

  override async setDefaultBrowser(): Promise<boolean> {
    const resp = await this.runtime
      .sendMessage<{readonly ok?: boolean}>({type: 'set_default_browser'})
      .catch(() => null);
    return Boolean(resp?.ok);
  }

  override async copyText(text: string): Promise<void> {
    await navigator.clipboard.writeText(text);
  }

  override async readClipboardText(): Promise<string> {
    return navigator.clipboard.readText().catch(() => '');
  }

  override subscribe(handlers: HostEventHandlers): () => void {
    const listener = (message: unknown): void => {
      if (!message || typeof message !== 'object') return;
      const m = message as {readonly type?: string; readonly payload?: unknown};
      if (m.type === 'snapshot_pushed' && m.payload) {
        handlers.onSnapshotPushed(m.payload as Snapshot);
      } else if (m.type === 'cloud_status_changed' && m.payload) {
        handlers.onCloudStatusChanged?.(m.payload as CloudAccountStatus);
      }
    };
    this.runtime.onMessage?.addListener(listener);
    return () => {
      this.runtime.onMessage?.removeListener(listener);
    };
  }
}

/** Resolves the active host bridge singleton for the current runtime. */
export function createHostBridge(): HostBridge {
  if (window.doraboraAndroid) {
    return new AndroidHostBridge(window.doraboraAndroid);
  }
  const chromeRuntime = getChromeRuntime();
  if (chromeRuntime) {
    return new ChromeExtensionHostBridge(chromeRuntime);
  }
  throw new Error(
    'No native Dorabora host bridge detected (Android or Chromium Extension).',
  );
}

/**
 * @fileoverview Platform-agnostic HostBridge decoupling the Lit Chrome WebUI
 * from Electron IPC (Desktop) and Android `@JavascriptInterface` (Mobile).
 */

import type {
  CoreMeta,
  HostInfo,
  InstalledApp,
  ServiceDef,
  Snapshot,
  TickOutcome,
  WindowRule,
} from '../model/types.ts';

/** Native tab state update pushed from the host engine (Android or Electron). */
export interface NativeTabEvent {
  readonly tabId: string;
  readonly url?: string;
  readonly title?: string;
  readonly loading?: boolean;
  readonly progress?: number;
  readonly canGoBack?: boolean;
  readonly canGoForward?: boolean;
  readonly blockedUrl?: string | null;
  readonly hoverUrl?: string;
  readonly audible?: boolean;
  readonly findActiveMatch?: number;
  readonly findTotalMatches?: number;
}

/** Event stream emitted asynchronously by the native host. */
export interface HostEventHandlers {
  onTabEvent(ev: NativeTabEvent): void;
  onNewTabRequested(url: string): void;
  onDownloadStarted(url: string, name: string): void;
  onCosmeticScriptUpdated(): void;
  onSnapshotPushed(snapshot: Snapshot): void;
  onUpdateStatus(status: string): void;
}

/** Abstract contract implemented by Electron, Android, and local dev preview. */
export interface HostBridge {
  getHostInfo(): Promise<HostInfo>;
  getMeta(): Promise<CoreMeta>;
  getSnapshot(): Promise<Snapshot>;
  getInstalledApps(): Promise<InstalledApp[]>;
  checkUrlBlocked(url: string): Promise<boolean>;
  tickUsage(url: string, seconds: number): Promise<TickOutcome>;

  requestDelay(minutes: number): Promise<Snapshot>;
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
  importBlocklistUrl(name: string, url: string): Promise<Snapshot>;
  removeImportedList(listId: string): Promise<Snapshot>;
  upsertService(service: ServiceDef): Promise<Snapshot>;
  removeService(id: string): Promise<Snapshot>;

  addHistory(url: string): Promise<Snapshot>;
  clearHistory(): Promise<Snapshot>;
  addBookmark(url: string, title: string): Promise<Snapshot>;
  removeBookmark(url: string): Promise<Snapshot>;
  clearDownloads(): Promise<Snapshot>;
  openDownloadsFolder(): Promise<void>;
  saveTabs(urls: readonly string[], current: number): Promise<Snapshot>;

  fetchSearchSuggestions(query: string): Promise<string[]>;
  checkForUpdates(): Promise<string>;
  shareUrl(url: string): Promise<void>;
  copyText(text: string): Promise<void>;

  // Frameless desktop window & multi-window controls (no-ops on Android).
  openNewWindow(url?: string, screenX?: number, screenY?: number): Promise<void>;
  windowMinimize(): Promise<void>;
  windowToggleMaximize(): Promise<boolean>;
  windowClose(): Promise<void>;

  // Native non-inline tab engine controls (used on Android; no-ops on Electron inline `<webview>`).
  setOverlayExpanded(expanded: boolean): void;
  nativeTabOpen(tabId: string, url: string): void;
  nativeTabSelect(tabId: string | null): void;
  nativeTabClose(tabId: string): void;
  nativeTabNav(tabId: string, action: 'back' | 'forward' | 'reload' | 'stop'): void;
  nativeTabSetDesktopMode(tabId: string, enabled: boolean): void;
  nativeTabFind(tabId: string, query: string, forward: boolean): void;
  nativeTabClearFind(tabId: string): void;

  // DEV sandbox actions (only active when `HostInfo.isDev === true`).
  devSetSystemDaemon(enabled: boolean): Promise<HostInfo>;
  devFastForwardPending(): Promise<Snapshot>;
  devResetState(): Promise<Snapshot>;

  subscribe(handlers: HostEventHandlers): () => void;
}

interface ElectronPreloadBridge {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  on<T>(eventName: string, cb: (payload: T) => void): () => void;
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
  openDownloads(): void;
  setOverlayExpanded(expanded: boolean): void;
  tabOpen(tabId: string, url: string): void;
  tabSelect(tabId: string): void;
  tabHideAll(): void;
  tabClose(tabId: string): void;
  tabNav(tabId: string, action: string): void;
  tabSetDesktopMode(tabId: string, enabled: boolean): void;
  tabFind(tabId: string, query: string, forward: boolean): void;
  tabClearFind(tabId: string): void;
}

declare global {
  interface Window {
    readonly tstBridge?: ElectronPreloadBridge;
    readonly tstAndroid?: AndroidJsInterface;
    __tstOnHostEvent?: (eventName: string, payload: unknown) => void;
    __tstHandleSystemBack?: () => boolean;
  }
}

/** Electron Desktop implementation backed by `preload.cjs` + `tst_daemon`. */
class ElectronHostBridge implements HostBridge {
  private readonly bridge: ElectronPreloadBridge;

  constructor(bridge: ElectronPreloadBridge) {
    this.bridge = bridge;
  }

  getHostInfo(): Promise<HostInfo> {
    return this.bridge.invoke<HostInfo>('get_host_info');
  }

  getMeta(): Promise<CoreMeta> {
    return this.bridge.invoke<CoreMeta>('get_meta');
  }

  getSnapshot(): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('get_snapshot');
  }

  getInstalledApps(): Promise<InstalledApp[]> {
    return this.bridge.invoke<InstalledApp[]>('get_installed_apps');
  }

  checkUrlBlocked(url: string): Promise<boolean> {
    return this.bridge.invoke<boolean>('check_url', {url});
  }

  tickUsage(url: string, seconds: number): Promise<TickOutcome> {
    return this.bridge.invoke<TickOutcome>('tick_usage', {url, seconds});
  }

  requestDelay(minutes: number): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('request_delay', {minutes});
  }

  blockApp(appId: string): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('block_app', {appId});
  }

  unblockApp(appId: string): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('unblock_app', {appId});
  }

  blockWeb(pattern: string): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('block_web', {pattern});
  }

  unblockWeb(pattern: string): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('unblock_web', {pattern});
  }

  addUserRule(pattern: string): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('add_user_rule', {pattern});
  }

  deleteUserRule(pattern: string): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('delete_user_rule', {pattern});
  }

  enableElement(id: string): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('enable_element', {id});
  }

  disableElement(id: string): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('disable_element', {id});
  }

  setRemoteCosmetics(enabled: boolean): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('set_remote_cosmetics', {enabled});
  }

  setFirewallLockdown(enabled: boolean): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('set_firewall_lockdown', {enabled});
  }

  createList(name: string): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('create_list', {name});
  }

  renameList(listId: string, name: string): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('rename_list', {listId, name});
  }

  deleteList(listId: string): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('delete_list', {listId});
  }

  assignToList(facet: string, listId: string): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('assign_to_list', {facet, listId});
  }

  unassignFacet(facet: string): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('unassign_facet', {facet});
  }

  requestListDelay(listId: string, minutes: number | null): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('request_list_delay', {listId, minutes});
  }

  requestWindow(key: string, window: WindowRule | null): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('request_window', {key, window});
  }

  requestQuota(key: string, minutes: number | null): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('request_quota', {key, minutes});
  }

  importBlocklistUrl(name: string, url: string): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('import_blocklist_url', {name, url});
  }

  removeImportedList(listId: string): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('remove_imported_list', {listId});
  }

  upsertService(service: ServiceDef): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('upsert_service', {service});
  }

  removeService(id: string): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('remove_service', {id});
  }

  addHistory(url: string): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('add_history', {url});
  }

  clearHistory(): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('clear_history');
  }

  addBookmark(url: string, title: string): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('add_bookmark', {url, title});
  }

  removeBookmark(url: string): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('remove_bookmark', {url});
  }

  clearDownloads(): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('clear_downloads');
  }

  openDownloadsFolder(): Promise<void> {
    return this.bridge.invoke<void>('open_downloads_folder');
  }

  saveTabs(urls: readonly string[], current: number): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('save_tabs', {urls: [...urls], current});
  }

  fetchSearchSuggestions(query: string): Promise<string[]> {
    return this.bridge.invoke<string[]>('fetch_suggestions', {query});
  }

  checkForUpdates(): Promise<string> {
    return this.bridge.invoke<string>('check_for_updates');
  }

  async shareUrl(url: string): Promise<void> {
    await this.copyText(url);
  }

  async copyText(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      await this.bridge.invoke<void>('copy_text', {text});
    }
  }

  openNewWindow(
    url?: string,
    screenX?: number,
    screenY?: number,
  ): Promise<void> {
    return this.bridge.invoke<void>('open_new_window', {url, screenX, screenY});
  }

  windowMinimize(): Promise<void> {
    return this.bridge.invoke<void>('window_minimize');
  }

  windowToggleMaximize(): Promise<boolean> {
    return this.bridge.invoke<boolean>('window_toggle_maximize');
  }

  windowClose(): Promise<void> {
    return this.bridge.invoke<void>('window_close');
  }

  setOverlayExpanded(): void {}
  nativeTabOpen(): void {}
  nativeTabSelect(): void {}
  nativeTabClose(): void {}
  nativeTabNav(): void {}
  nativeTabSetDesktopMode(): void {}
  nativeTabFind(): void {}
  nativeTabClearFind(): void {}

  devSetSystemDaemon(enabled: boolean): Promise<HostInfo> {
    return this.bridge.invoke<HostInfo>('dev_set_system_daemon', {enabled});
  }

  devFastForwardPending(): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('dev_fast_forward_pending');
  }

  devResetState(): Promise<Snapshot> {
    return this.bridge.invoke<Snapshot>('dev_reset_state');
  }

  subscribe(handlers: HostEventHandlers): () => void {
    const offs = [
      this.bridge.on<NativeTabEvent>('browser:tab-event', (ev) =>
        handlers.onTabEvent(ev),
      ),
      this.bridge.on<{readonly url: string}>('browser:new-tab', ({url}) =>
        handlers.onNewTabRequested(url),
      ),
      this.bridge.on<{readonly url: string; readonly name: string}>(
        'browser:download',
        ({url, name}) => handlers.onDownloadStarted(url, name),
      ),
      this.bridge.on<void>('browser:cosmetics-updated', () =>
        handlers.onCosmeticScriptUpdated(),
      ),
    ];
    return () => {
      for (const off of offs) off();
    };
  }
}

/** Android Chromium WebView implementation backed by `CoreStore.dispatchRpc`. */
class AndroidHostBridge implements HostBridge {
  private readonly android: AndroidJsInterface;
  private pendingUpdateResolver: ((msg: string) => void) | null = null;

  constructor(android: AndroidJsInterface) {
    this.android = android;
  }

  private rpc(payload: Record<string, unknown>): Record<string, unknown> {
    const raw = this.android.dispatchRpc(JSON.stringify(payload));
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed['status'] === 'error') {
      throw new Error(String(parsed['message'] ?? 'Core RPC error'));
    }
    return parsed;
  }

  private rpcSnapshot(payload: Record<string, unknown>): Promise<Snapshot> {
    const resp = this.rpc(payload);
    return Promise.resolve(resp['snapshot'] as Snapshot);
  }

  getHostInfo(): Promise<HostInfo> {
    return Promise.resolve(
      JSON.parse(this.android.getHostInfoJson()) as HostInfo,
    );
  }

  getMeta(): Promise<CoreMeta> {
    const resp = this.rpc({op: 'get_meta'});
    return Promise.resolve({
      core_version: String(resp['core_version'] ?? ''),
      element_catalog: resp['element_catalog'] as CoreMeta['element_catalog'],
      delay_choices: resp['delay_choices'] as CoreMeta['delay_choices'],
      blocklist_presets:
        resp['blocklist_presets'] as CoreMeta['blocklist_presets'],
    });
  }

  getSnapshot(): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'get_snapshot'});
  }

  getInstalledApps(): Promise<InstalledApp[]> {
    return Promise.resolve(
      JSON.parse(this.android.getInstalledAppsJson()) as InstalledApp[],
    );
  }

  checkUrlBlocked(url: string): Promise<boolean> {
    const resp = this.rpc({op: 'check_url', url});
    return Promise.resolve(Boolean(resp['blocked']));
  }

  tickUsage(url: string, seconds: number): Promise<TickOutcome> {
    const resp = this.rpc({op: 'tick_usage', url, seconds});
    return Promise.resolve({
      newly_hidden_elements:
        (resp['newly_hidden_elements'] as string[] | undefined) ?? [],
      url_now_blocked: Boolean(resp['url_now_blocked']),
    });
  }

  requestDelay(minutes: number): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'request_delay', minutes});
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
    return this.rpcSnapshot({
      op: 'request_list_delay',
      list_id: listId,
      minutes,
    });
  }

  requestWindow(key: string, window: WindowRule | null): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'request_window', key, window});
  }

  requestQuota(key: string, minutes: number | null): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'request_quota', key, minutes});
  }

  importBlocklistUrl(name: string, url: string): Promise<Snapshot> {
    const raw = this.android.importBlocklistUrlJson(name, url);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed['status'] === 'error') {
      return Promise.reject(
        new Error(String(parsed['message'] ?? 'Failed to import blocklist')),
      );
    }
    return Promise.resolve(parsed['snapshot'] as Snapshot);
  }

  removeImportedList(listId: string): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'remove_imported_list', list_id: listId});
  }

  upsertService(service: ServiceDef): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'upsert_service', service});
  }

  removeService(id: string): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'remove_service', id});
  }

  addHistory(url: string): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'add_history', url});
  }

  clearHistory(): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'clear_history'});
  }

  addBookmark(url: string, title: string): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'add_bookmark', url, title});
  }

  removeBookmark(url: string): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'remove_bookmark', url});
  }

  clearDownloads(): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'clear_downloads'});
  }

  openDownloadsFolder(): Promise<void> {
    this.android.openDownloads();
    return Promise.resolve();
  }

  saveTabs(urls: readonly string[], current: number): Promise<Snapshot> {
    return this.rpcSnapshot({op: 'save_tabs', urls: [...urls], current});
  }

  fetchSearchSuggestions(query: string): Promise<string[]> {
    try {
      const raw = this.android.fetchSuggestionsJson(query);
      return Promise.resolve(JSON.parse(raw) as string[]);
    } catch {
      return Promise.resolve([]);
    }
  }

  checkForUpdates(): Promise<string> {
    return new Promise((resolve) => {
      this.pendingUpdateResolver = resolve;
      this.android.checkForUpdatesAsync();
    });
  }

  shareUrl(url: string): Promise<void> {
    this.android.shareUrl(url);
    return Promise.resolve();
  }

  copyText(text: string): Promise<void> {
    this.android.copyText(text);
    return Promise.resolve();
  }

  openNewWindow(): Promise<void> {
    return Promise.resolve();
  }

  windowMinimize(): Promise<void> {
    return Promise.resolve();
  }

  windowToggleMaximize(): Promise<boolean> {
    return Promise.resolve(false);
  }

  windowClose(): Promise<void> {
    return Promise.resolve();
  }

  setOverlayExpanded(expanded: boolean): void {
    this.android.setOverlayExpanded(expanded);
  }

  nativeTabOpen(tabId: string, url: string): void {
    this.android.tabOpen(tabId, url);
  }

  nativeTabSelect(tabId: string | null): void {
    if (tabId === null) {
      this.android.tabHideAll();
    } else {
      this.android.tabSelect(tabId);
    }
  }

  nativeTabClose(tabId: string): void {
    this.android.tabClose(tabId);
  }

  nativeTabNav(
    tabId: string,
    action: 'back' | 'forward' | 'reload' | 'stop',
  ): void {
    this.android.tabNav(tabId, action);
  }

  nativeTabSetDesktopMode(tabId: string, enabled: boolean): void {
    this.android.tabSetDesktopMode(tabId, enabled);
  }

  nativeTabFind(tabId: string, query: string, forward: boolean): void {
    this.android.tabFind(tabId, query, forward);
  }

  nativeTabClearFind(tabId: string): void {
    this.android.tabClearFind(tabId);
  }

  devSetSystemDaemon(): Promise<HostInfo> {
    return this.getHostInfo();
  }

  devFastForwardPending(): Promise<Snapshot> {
    return this.getSnapshot();
  }

  devResetState(): Promise<Snapshot> {
    return this.getSnapshot();
  }

  subscribe(handlers: HostEventHandlers): () => void {
    window.__tstOnHostEvent = (eventName: string, payload: unknown) => {
      const p = payload as Record<string, unknown>;
      if (eventName === 'tab-event') {
        handlers.onTabEvent(payload as NativeTabEvent);
      } else if (eventName === 'new-tab') {
        handlers.onNewTabRequested(String(p['url'] ?? ''));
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
      }
    };
    return () => {
      window.__tstOnHostEvent = undefined;
    };
  }
}

/** Resolves the active host bridge singleton for the current runtime. */
export function createHostBridge(): HostBridge {
  if (window.tstBridge) {
    return new ElectronHostBridge(window.tstBridge);
  }
  if (window.tstAndroid) {
    return new AndroidHostBridge(window.tstAndroid);
  }
  throw new Error('No native TST host bridge detected (Electron or Android).');
}

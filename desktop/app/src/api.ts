/**
 * @fileoverview Typed IPC client bridging the desktop UI to the Electron (Chromium) host.
 */

interface TstBridge {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  on<T>(eventName: string, cb: (payload: T) => void): () => void;
}

declare global {
  interface Window {
    readonly tstBridge: TstBridge;
  }
}

export type UnlistenFn = () => void;

function invoke<T>(
    command: string,
    args?: Record<string, unknown>,
): Promise<T> {
  return window.tstBridge.invoke<T>(command, args);
}

function listen<T>(
    eventName: string,
    cb: (ev: {readonly payload: T}) => void,
): Promise<UnlistenFn> {
  const unlisten = window.tstBridge.on<T>(eventName, (payload) => {
    cb({payload});
  });
  return Promise.resolve(unlisten);
}

/** Execution mode of the desktop core backend. */
export type BackendMode = 'daemon' | 'local';

/** App and shared Rust core version metadata. */
export interface AppInfo {
  readonly app_version: string;
  readonly core_version: string;
  readonly is_dev: boolean;
  readonly dev_system_daemon: boolean;
}

/** Navigation actions supported by the embedded browser webview. */
export type BrowserNavAction = 'back' | 'forward' | 'reload';

/** Daily allowed-hours window in minutes from local midnight (`0..1440`). */
export interface WindowRule {
  readonly start_min: number;
  readonly end_min: number;
}

/** Rule list ("playlist") or imported domain blocklist. */
export interface RuleList {
  readonly id: string;
  readonly name: string;
  readonly is_default: boolean;
  readonly source_url: string | null;
}

/** Cross-platform service grouping apps and web domain for one product. */
export interface ServiceDef {
  readonly id: string;
  readonly label: string;
  readonly packages: readonly string[];
  readonly linux_apps: readonly string[];
  readonly domain: string | null;
}

/** Hideable cosmetic element backed by a bundled CSS/JS rule. */
export interface ElementRule {
  readonly site: string;
  readonly name: string;
  readonly ext_id: string;
}

/** Built-in hosts blocklist preset. */
export interface BlocklistPreset {
  readonly label: string;
  readonly url: string;
}

/** Saved browser bookmark entry. */
export interface Bookmark {
  readonly url: string;
  readonly title: string;
}

/** Recorded browser download entry (Android `DownloadLog.Entry` parity). */
export interface DownloadEntry {
  readonly url: string;
  readonly name: string;
  readonly time_ms: number;
}

/** Discovered launchable Linux desktop application (`.desktop` scan). */
export interface InstalledApp {
  readonly app_id: string;
  readonly label: string;
}

/** Result of a 1-second quota usage tick. */
export interface TickOutcome {
  readonly newly_hidden_elements: readonly string[];
  readonly url_now_blocked: boolean;
}

/** Immutable snapshot of core state returned by the Rust backend. */
export interface Snapshot {
  readonly delay_minutes: number;
  readonly pending_delay: readonly [number, number] | null;
  readonly blocked_apps: readonly string[];
  readonly effective_blocked_apps: readonly string[];
  readonly blocked_web: readonly string[];
  readonly effective_blocked_web: readonly string[];
  readonly enabled_elements: readonly string[];
  readonly effective_enabled_elements: readonly string[];
  readonly user_rules: readonly string[];
  readonly pending_unblocks: Readonly<Record<string, number>>;
  readonly pending_web_removals: Readonly<Record<string, number>>;
  readonly pending_elements: Readonly<Record<string, number>>;
  readonly pending_list_removals: Readonly<Record<string, number>>;
  readonly pending_list_delays: Readonly<Record<string, number>>;
  readonly pending_schedules: Readonly<Record<string, number>>;
  readonly rule_lists: readonly RuleList[];
  readonly list_members: Readonly<Record<string, readonly string[]>>;
  readonly list_delays: Readonly<Record<string, number>>;
  readonly list_import_counts: Readonly<Record<string, number>>;
  readonly windows: Readonly<Record<string, WindowRule>>;
  readonly quotas: Readonly<Record<string, number>>;
  readonly usage_seconds: Readonly<Record<string, number>>;
  readonly services: readonly ServiceDef[];
  readonly remote_cosmetics_enabled: boolean;
  readonly firewall_enabled: boolean;
  readonly firewall_lockdown: boolean;
  readonly bookmarks: readonly Bookmark[];
  readonly history: readonly string[];
  readonly downloads: readonly DownloadEntry[];
  readonly saved_tabs: readonly string[];
  readonly saved_tab_index: number;
}

/** Logical pixel rectangle for positioning the embedded browser child view. */
export interface BrowserRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Payload emitted when a browser navigation is refused by core rules. */
export interface BlockedNavEvent {
  readonly tab_id: string;
  readonly url: string;
}

/** Payload emitted when a tab navigates to a new URL. */
export interface TabUrlEvent {
  readonly tab_id: string;
  readonly url: string;
}

/** Payload emitted when a tab's document title changes. */
export interface TabTitleEvent {
  readonly tab_id: string;
  readonly title: string;
}

/** Payload emitted when a page requests a new tab (`target="_blank"` / `window.open`). */
export interface NewTabEvent {
  readonly url: string;
}

/** Payload emitted when a browser download starts. */
export interface DownloadEvent {
  readonly url: string;
  readonly name: string;
}

/** Typed facade over Electron IPC commands and backend events. */
export const api = {
  // --- Frameless window controls ---
  windowStartDragging(): Promise<void> {
    return invoke<void>('window_start_dragging');
  },

  windowMinimize(): Promise<void> {
    return invoke<void>('window_minimize');
  },

  windowToggleMaximize(): Promise<boolean> {
    return invoke<boolean>('window_toggle_maximize');
  },

  windowClose(): Promise<void> {
    return invoke<void>('window_close');
  },

  // --- Core state & rules ---
  getAppInfo(): Promise<AppInfo> {
    return invoke<AppInfo>('get_app_info');
  },

  checkForUpdates(): Promise<string> {
    return invoke<string>('check_for_updates');
  },

  getBackendMode(): Promise<BackendMode> {
    return invoke<BackendMode>('get_backend_mode');
  },

  getSnapshot(): Promise<Snapshot> {
    return invoke<Snapshot>('get_snapshot');
  },

  getElementCatalog(): Promise<ElementRule[]> {
    return invoke<ElementRule[]>('get_element_catalog');
  },

  getDelayChoices(): Promise<number[]> {
    return invoke<number[]>('get_delay_choices');
  },

  getBlocklistPresets(): Promise<BlocklistPreset[]> {
    return invoke<BlocklistPreset[]>('get_blocklist_presets');
  },

  getInstalledApps(): Promise<InstalledApp[]> {
    return invoke<InstalledApp[]>('get_installed_apps');
  },

  requestDelay(minutes: number): Promise<Snapshot> {
    return invoke<Snapshot>('request_delay', {minutes});
  },

  blockWeb(pattern: string): Promise<Snapshot> {
    return invoke<Snapshot>('block_web', {pattern});
  },

  unblockWeb(pattern: string): Promise<Snapshot> {
    return invoke<Snapshot>('unblock_web', {pattern});
  },

  addUserRule(pattern: string): Promise<Snapshot> {
    return invoke<Snapshot>('add_user_rule', {pattern});
  },

  deleteUserRule(pattern: string): Promise<Snapshot> {
    return invoke<Snapshot>('delete_user_rule', {pattern});
  },

  blockApp(appId: string): Promise<Snapshot> {
    return invoke<Snapshot>('block_app', {appId});
  },

  unblockApp(appId: string): Promise<Snapshot> {
    return invoke<Snapshot>('unblock_app', {appId});
  },

  enableElement(id: string): Promise<Snapshot> {
    return invoke<Snapshot>('enable_element', {id});
  },

  disableElement(id: string): Promise<Snapshot> {
    return invoke<Snapshot>('disable_element', {id});
  },

  setRemoteCosmetics(enabled: boolean): Promise<Snapshot> {
    return invoke<Snapshot>('set_remote_cosmetics', {enabled});
  },

  setFirewallLockdown(enabled: boolean): Promise<Snapshot> {
    return invoke<Snapshot>('set_firewall_lockdown', {enabled});
  },

  createList(name: string): Promise<Snapshot> {
    return invoke<Snapshot>('create_list', {name});
  },

  renameList(listId: string, name: string): Promise<Snapshot> {
    return invoke<Snapshot>('rename_list', {listId, name});
  },

  deleteList(listId: string): Promise<Snapshot> {
    return invoke<Snapshot>('delete_list', {listId});
  },

  assignToList(facet: string, listId: string): Promise<Snapshot> {
    return invoke<Snapshot>('assign_to_list', {facet, listId});
  },

  unassignFacet(facet: string): Promise<Snapshot> {
    return invoke<Snapshot>('unassign_facet', {facet});
  },

  requestListDelay(
      listId: string,
      minutes: number | null,
  ): Promise<Snapshot> {
    return invoke<Snapshot>('request_list_delay', {listId, minutes});
  },

  requestWindow(
      key: string,
      window: WindowRule | null,
  ): Promise<Snapshot> {
    return invoke<Snapshot>('request_window', {key, window});
  },

  requestQuota(key: string, minutes: number | null): Promise<Snapshot> {
    return invoke<Snapshot>('request_quota', {key, minutes});
  },

  tickUsage(url: string, seconds = 1): Promise<TickOutcome> {
    return invoke<TickOutcome>('tick_usage', {url, seconds});
  },

  importBlocklistText(
      name: string,
      sourceUrl: string,
      rawText: string,
  ): Promise<Snapshot> {
    return invoke<Snapshot>('import_blocklist_text', {
      name,
      sourceUrl,
      rawText,
    });
  },

  importBlocklistUrl(name: string, url: string): Promise<Snapshot> {
    return invoke<Snapshot>('import_blocklist_url', {name, url});
  },

  removeImportedList(listId: string): Promise<Snapshot> {
    return invoke<Snapshot>('remove_imported_list', {listId});
  },

  // --- Browser data ---
  clearHistory(): Promise<Snapshot> {
    return invoke<Snapshot>('clear_history');
  },

  addBookmark(url: string, title: string): Promise<Snapshot> {
    return invoke<Snapshot>('add_bookmark', {url, title});
  },

  removeBookmark(url: string): Promise<Snapshot> {
    return invoke<Snapshot>('remove_bookmark', {url});
  },

  clearDownloads(): Promise<Snapshot> {
    return invoke<Snapshot>('clear_downloads');
  },

  openDownloadsFolder(): Promise<void> {
    return invoke<void>('open_downloads_folder');
  },

  saveTabs(urls: readonly string[], current: number): Promise<Snapshot> {
    return invoke<Snapshot>('save_tabs', {urls, current});
  },

  // --- Embedded browser webviews ---
  browserTabOpen(
      tabId: string,
      url: string,
      rect: BrowserRect,
  ): Promise<boolean> {
    return invoke<boolean>('browser_tab_open', {tabId, url, rect});
  },

  browserTabShow(tabId: string, rect: BrowserRect): Promise<boolean> {
    return invoke<boolean>('browser_tab_show', {tabId, rect});
  },

  browserTabClose(tabId: string): Promise<void> {
    return invoke<void>('browser_tab_close', {tabId});
  },

  browserResize(rect: BrowserRect): Promise<void> {
    return invoke<void>('browser_resize', {rect});
  },

  browserHide(): Promise<void> {
    return invoke<void>('browser_hide');
  },

  browserNavAction(tabId: string, action: BrowserNavAction): Promise<void> {
    return invoke<void>('browser_nav_action', {tabId, action});
  },

  browserSetZoom(tabId: string, factor: number): Promise<void> {
    return invoke<void>('browser_set_zoom', {tabId, factor});
  },

  browserFind(
      tabId: string,
      query: string,
      backwards: boolean,
  ): Promise<void> {
    return invoke<void>('browser_find', {tabId, query, backwards});
  },

  browserSetMobileMode(tabId: string, mobile: boolean): Promise<void> {
    return invoke<void>('browser_set_mobile_mode', {tabId, mobile});
  },

  onBlockedNav(cb: (ev: BlockedNavEvent) => void): Promise<UnlistenFn> {
    return listen<BlockedNavEvent>('browser:blocked', (e) => {
      cb(e.payload);
    });
  },

  onUrlChanged(cb: (ev: TabUrlEvent) => void): Promise<UnlistenFn> {
    return listen<TabUrlEvent>('browser:url', (e) => {
      cb(e.payload);
    });
  },

  onTitleChanged(cb: (ev: TabTitleEvent) => void): Promise<UnlistenFn> {
    return listen<TabTitleEvent>('browser:title', (e) => {
      cb(e.payload);
    });
  },

  onNewTabRequested(cb: (ev: NewTabEvent) => void): Promise<UnlistenFn> {
    return listen<NewTabEvent>('browser:new-tab', (e) => {
      cb(e.payload);
    });
  },

  onDownloadStarted(cb: (ev: DownloadEvent) => void): Promise<UnlistenFn> {
    return listen<DownloadEvent>('browser:download', (e) => {
      cb(e.payload);
    });
  },

  // --- Debug-only DEV controls (compiled out in release builds) ---
  devSetSystemDaemon(enabled: boolean): Promise<Snapshot> {
    return invoke<Snapshot>('dev_set_system_daemon', {enabled});
  },

  devFastForwardPending(): Promise<Snapshot> {
    return invoke<Snapshot>('dev_fast_forward_pending');
  },

  devResetState(): Promise<Snapshot> {
    return invoke<Snapshot>('dev_reset_state');
  },
};

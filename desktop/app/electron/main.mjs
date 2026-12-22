/**
 * Electron (Chromium) main process for TSTFAASAOPWSW.
 *
 * - Renders the frameless Liquid Glass UI (`index.html`) in a `BrowserWindow`.
 * - Hosts each browser tab in a real Chromium `WebContentsView` with `document_start`
 *   cosmetic CSS/JS injection, top-level + SPA (`did-navigate-in-page`) URL blocking,
 *   new-tab popup handoff (`target="_blank"`), downloads into `~/Downloads`, zoom,
 *   find-in-page, and mobile/desktop User-Agent switching.
 * - Talks to the Rust `tst_daemon` over Unix domain socket (`/run/tstfaasaopwsw/daemon.sock`
 *   in packaged `.deb` mode, or an isolated auto-spawned local `tst_daemon` sidecar in
 *   DEV mode / portable `.AppImage` mode).
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
  ipcMain,
  net as electronNet,
  protocol,
  session,
  shell,
  WebContentsView,
} from 'electron';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const isDev = !app.isPackaged && process.env.TST_FORCE_PROD !== '1';
const APP_VERSION = app.getVersion();
const SYSTEM_SOCKET = '/run/tstfaasaopwsw/daemon.sock';
const MOBILE_USER_AGENT =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

// Isolate Chromium profile in DEV mode so `pnpm dev` and the installed `.deb` run side-by-side.
if (isDev) {
  const devUserData = path.join(
    os.homedir(),
    '.local',
    'share',
    'tstfaasaopwsw',
    'chromium-dev',
  );
  fs.mkdirSync(devUserData, { recursive: true });
  app.setPath('userData', devUserData);
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
]);

// -----------------------------------------------------------------------------
// Rust `tst_daemon` Unix-socket client & local sidecar manager
// -----------------------------------------------------------------------------

let devUseSystemDaemon =
  isDev &&
  (process.env.TST_USE_SYSTEM_DAEMON === '1' ||
    Boolean(process.env.TST_SOCKET_PATH));

let localDaemonProc = null;
let localSocketPath = null;
let cachedCosmeticScript = '';

function downloadsDir() {
  if (process.env.XDG_DOWNLOAD_DIR && process.env.XDG_DOWNLOAD_DIR.trim()) {
    return process.env.XDG_DOWNLOAD_DIR.trim();
  }
  return path.join(os.homedir(), 'Downloads');
}

function resolveDaemonBinary() {
  const candidates = [
    process.env.TST_DAEMON_BIN,
    path.resolve(__dirname, '../../../target/debug/tst_daemon'),
    path.resolve(__dirname, '../../../target/release/tst_daemon'),
    path.join(process.resourcesPath || '', 'tst_daemon'),
    '/usr/bin/tst_daemon',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function sendSocketRequest(socketPath, reqObj, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    if (!socketPath || !fs.existsSync(socketPath)) {
      reject(new Error(`socket not found: ${socketPath}`));
      return;
    }
    const client = net.createConnection(socketPath);
    let buffer = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        client.destroy();
        reject(new Error('daemon socket timeout'));
      }
    }, timeoutMs);

    client.on('connect', () => {
      client.write(`${JSON.stringify(reqObj)}\n`);
    });

    client.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const nl = buffer.indexOf('\n');
      if (nl !== -1 && !settled) {
        settled = true;
        clearTimeout(timer);
        const line = buffer.slice(0, nl);
        client.end();
        try {
          resolve(JSON.parse(line));
        } catch (err) {
          reject(err);
        }
      }
    });

    client.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

async function isSocketAlive(socketPath) {
  try {
    const resp = await sendSocketRequest(socketPath, { op: 'ping' }, 800);
    return resp && resp.status === 'pong';
  } catch {
    return false;
  }
}

async function ensureLocalSidecar() {
  if (localSocketPath && (await isSocketAlive(localSocketPath))) {
    return localSocketPath;
  }
  const bin = resolveDaemonBinary();
  if (!bin) {
    throw new Error('tst_daemon binary not found');
  }

  const stateDir = path.join(os.homedir(), '.local', 'share', 'tstfaasaopwsw');
  fs.mkdirSync(stateDir, { recursive: true });
  const stateFile = path.join(
    stateDir,
    isDev ? 'dev-state.json' : 'state.json',
  );
  const runtimeDir = process.env.XDG_RUNTIME_DIR || os.tmpdir();
  const sock = path.join(
    runtimeDir,
    isDev
      ? `tstfaasaopwsw-dev-${process.pid}.sock`
      : `tstfaasaopwsw-local-${process.pid}.sock`,
  );
  try {
    fs.unlinkSync(sock);
  } catch {}

  localDaemonProc = spawn(bin, [], {
    env: {
      ...process.env,
      TST_STATE_PATH: stateFile,
      TST_SOCKET_PATH: sock,
      TST_DRY_RUN: '1',
      TST_DEV_SANDBOX: isDev ? '1' : '0',
      TST_PARENT_PID: String(process.pid),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  localDaemonProc.stderr?.on('data', () => {});
  localSocketPath = sock;

  for (let i = 0; i < 40; i++) {
    if (await isSocketAlive(sock)) {
      return sock;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('local tst_daemon sidecar failed to start');
}

function systemCandidateSockets() {
  const out = [];
  if (process.env.TST_SOCKET_PATH) {
    out.push(process.env.TST_SOCKET_PATH);
    return out;
  }
  out.push(SYSTEM_SOCKET);
  if (process.env.XDG_RUNTIME_DIR) {
    out.push(path.join(process.env.XDG_RUNTIME_DIR, 'tstfaasaopwsw.sock'));
  }
  return out;
}

async function resolveActiveSocket() {
  const wantSystem = !isDev || devUseSystemDaemon;
  if (wantSystem) {
    for (const sock of systemCandidateSockets()) {
      if (await isSocketAlive(sock)) {
        return { socket: sock, mode: 'daemon' };
      }
    }
  }
  const localSock = await ensureLocalSidecar();
  return { socket: localSock, mode: 'local' };
}

async function dispatchDaemon(reqObj) {
  let effectiveReq = reqObj;
  // In DEV mode connected to the real system daemon, clamp any delay change to 0s.
  if (isDev && devUseSystemDaemon) {
    if (reqObj.op === 'request_delay') {
      effectiveReq = { op: 'request_delay', minutes: 0 };
    } else if (reqObj.op === 'request_list_delay') {
      effectiveReq = {
        op: 'request_list_delay',
        list_id: reqObj.list_id,
        minutes: reqObj.minutes === null ? null : 0,
      };
    }
  }

  const { socket } = await resolveActiveSocket();
  const resp = await sendSocketRequest(socket, effectiveReq);
  if (resp.status === 'error') {
    throw new Error(resp.message || 'daemon error');
  }
  return resp;
}

async function snapshotFrom(reqObj) {
  const resp = await dispatchDaemon(reqObj);
  await refreshCosmeticScriptCache();
  if (resp.status === 'snapshot' || resp.status === 'created_list') {
    return resp.snapshot;
  }
  throw new Error(`unexpected daemon response: ${JSON.stringify(resp)}`);
}

async function refreshCosmeticScriptCache() {
  try {
    const resp = await dispatchDaemon({ op: 'get_cosmetic_script' });
    if (resp.status === 'cosmetic_script') {
      cachedCosmeticScript = resp.script || '';
    }
  } catch {}
}

async function queryHostDaemonProxyUrl() {
  for (const sock of systemCandidateSockets()) {
    try {
      const resp = await sendSocketRequest(
        sock,
        { op: 'get_proxy_info' },
        800,
      );
      if (resp && resp.status === 'proxy_info' && resp.proxy_url) {
        return resp.proxy_url;
      }
    } catch {}
  }
  return null;
}

async function checkUrlBlocked(urlStr) {
  try {
    const resp = await dispatchDaemon({ op: 'check_url', url: urlStr });
    return Boolean(resp.blocked);
  } catch {
    return false;
  }
}

function fetchUrlText(targetUrl) {
  return new Promise((resolve, reject) => {
    const client = targetUrl.startsWith('https://') ? https : http;
    const req = client.get(
      targetUrl,
      {
        timeout: 20000,
        headers: { 'User-Agent': 'TSTFAASAOPWSW-Desktop' },
      },
      (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          fetchUrlText(new URL(res.headers.location, targetUrl).toString())
            .then(resolve)
            .catch(reject);
          return;
        }
        if (res.statusCode !== 200) {
          reject(new Error("Couldn't download blocklist URL"));
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      },
    );
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Download timed out'));
    });
    req.on('error', reject);
  });
}

// -----------------------------------------------------------------------------
// Chromium multi-tab manager (`WebContentsView`)
// -----------------------------------------------------------------------------

let mainWindow = null;
const tabViews = new Map(); // tabId -> WebContentsView
const mobileTabs = new Set(); // tabIds using mobile Chromium UA
const lastFindQueries = new Map(); // tabId -> string
let activeTabId = null;
let browserPartitionSession = null;

function emitUiEvent(name, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(`tst-event:${name}`, payload);
  }
}

function hideAllTabViews(exceptTabId = null) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }
  for (const [id, view] of tabViews.entries()) {
    if (id === exceptTabId) {
      continue;
    }
    view.setVisible(false);
  }
}

async function configureBrowserSession() {
  const partition = isDev
    ? 'persist:tst-chromium-dev'
    : 'persist:tst-chromium';
  browserPartitionSession = session.fromPartition(partition);

  // Route Chromium tabs through the root daemon's exempt proxy when running so
  // host-level `nftables` DNS sinkholes on feed-controlled sites don't NXDOMAIN us.
  const proxyUrl = await queryHostDaemonProxyUrl();
  if (proxyUrl) {
    await browserPartitionSession.setProxy({
      proxyRules: proxyUrl,
      proxyBypassRules: 'localhost,127.0.0.1,::1',
    });
  }

  browserPartitionSession.on('will-download', (_event, item) => {
    const dir = downloadsDir();
    fs.mkdirSync(dir, { recursive: true });
    const fileName = item.getFilename() || 'download';
    item.setSavePath(path.join(dir, fileName));
    const urlStr = item.getURL();
    void dispatchDaemon({
      op: 'add_download',
      url: urlStr,
      name: fileName,
    }).catch(() => {});
    emitUiEvent('browser:download', { url: urlStr, name: fileName });
  });
}

function createTabView(tabId) {
  const existing = tabViews.get(tabId);
  if (existing) {
    try {
      mainWindow?.contentView.removeChildView(existing);
      existing.webContents.close();
    } catch {}
    tabViews.delete(tabId);
  }

  const view = new WebContentsView({
    webPreferences: {
      session: browserPartitionSession,
      preload: path.join(__dirname, 'tab_preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const wc = view.webContents;
  if (mobileTabs.has(tabId)) {
    wc.setUserAgent(MOBILE_USER_AGENT);
  }

  const handleCandidateNav = async (navEvent, targetUrl) => {
    if (!targetUrl.startsWith('http://') && !targetUrl.startsWith('https://')) {
      if (!targetUrl.startsWith('about:')) {
        navEvent.preventDefault();
      }
      return;
    }
    const blocked = await checkUrlBlocked(targetUrl);
    if (blocked) {
      navEvent.preventDefault();
      view.setVisible(false);
      emitUiEvent('browser:blocked', { tab_id: tabId, url: targetUrl });
    }
  };

  wc.on('will-navigate', (event, targetUrl) => {
    void handleCandidateNav(event, targetUrl);
  });

  wc.on('will-redirect', (event, targetUrl) => {
    void handleCandidateNav(event, targetUrl);
  });

  const handleCommittedUrl = async (visitedUrl) => {
    if (
      !visitedUrl ||
      (!visitedUrl.startsWith('http://') && !visitedUrl.startsWith('https://'))
    ) {
      return;
    }
    const blocked = await checkUrlBlocked(visitedUrl);
    if (blocked) {
      wc.stop();
      view.setVisible(false);
      emitUiEvent('browser:blocked', { tab_id: tabId, url: visitedUrl });
      return;
    }
    void dispatchDaemon({ op: 'add_history', url: visitedUrl }).catch(() => {});
    emitUiEvent('browser:url', { tab_id: tabId, url: visitedUrl });
  };

  wc.on('did-navigate', (_event, visitedUrl) => {
    void handleCommittedUrl(visitedUrl);
  });

  // Native Chromium SPA `history.pushState` / `replaceState` / `popstate` hook.
  wc.on('did-navigate-in-page', (_event, visitedUrl, isMainFrame) => {
    if (isMainFrame) {
      void handleCommittedUrl(visitedUrl);
    }
  });

  wc.on('page-title-updated', (_event, title) => {
    const trimmed = (title || '').trim();
    if (trimmed && trimmed !== 'about:blank') {
      emitUiEvent('browser:title', { tab_id: tabId, title: trimmed });
    }
  });

  wc.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      emitUiEvent('browser:new-tab', { url });
    }
    return { action: 'deny' };
  });

  mainWindow.contentView.addChildView(view);
  tabViews.set(tabId, view);
  return view;
}

function applyBounds(view, rect) {
  view.setBounds({
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.max(100, Math.round(rect.width)),
    height: Math.max(100, Math.round(rect.height)),
  });
}

// -----------------------------------------------------------------------------
// IPC command handlers matching `desktop/app/src/api.ts`
// -----------------------------------------------------------------------------

function registerIpcHandlers() {
  ipcMain.on('tst:sync-cosmetic-script', (event) => {
    event.returnValue = cachedCosmeticScript;
  });

  // Window controls
  ipcMain.handle('tst:window_start_dragging', () => {});
  ipcMain.handle('tst:window_minimize', () => {
    mainWindow?.minimize();
  });
  ipcMain.handle('tst:window_toggle_maximize', () => {
    if (!mainWindow) return false;
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
      return false;
    }
    mainWindow.maximize();
    return true;
  });
  ipcMain.handle('tst:window_close', () => {
    mainWindow?.close();
  });

  // Metadata & backend state
  ipcMain.handle('tst:get_app_info', async () => {
    const meta = await dispatchDaemon({ op: 'get_desktop_meta' });
    return {
      app_version: APP_VERSION,
      core_version: meta.core_version,
      is_dev: isDev,
      dev_system_daemon: isDev && devUseSystemDaemon,
    };
  });

  ipcMain.handle('tst:get_backend_mode', async () => {
    const { mode } = await resolveActiveSocket();
    return mode;
  });

  ipcMain.handle('tst:check_for_updates', async () => {
    const { mode } = await resolveActiveSocket();
    const op = mode === 'daemon' ? 'check_update' : 'check_standalone_update';
    const resp = await dispatchDaemon({ op });
    const o = resp.outcome;
    if (o.kind === 'up_to_date') return `Up to date (v${o.current_version})`;
    if (o.kind === 'installing') {
      return `Installing update v${o.target_version} in background…`;
    }
    if (o.kind === 'app_image_updated') {
      return `Updated to v${o.target_version} — restart app to apply`;
    }
    if (o.kind === 'available') {
      return `Update v${o.target_version} available on GitHub Releases`;
    }
    return `Update check failed: ${o.message || 'unknown error'}`;
  });

  ipcMain.handle('tst:get_snapshot', () =>
    snapshotFrom({ op: 'get_snapshot' }),
  );
  ipcMain.handle('tst:get_element_catalog', async () => {
    const meta = await dispatchDaemon({ op: 'get_desktop_meta' });
    return meta.element_catalog;
  });
  ipcMain.handle('tst:get_delay_choices', async () => {
    if (isDev && devUseSystemDaemon) {
      return [0];
    }
    const meta = await dispatchDaemon({ op: 'get_desktop_meta' });
    return meta.delay_choices;
  });
  ipcMain.handle('tst:get_blocklist_presets', async () => {
    const meta = await dispatchDaemon({ op: 'get_desktop_meta' });
    return meta.blocklist_presets;
  });
  ipcMain.handle('tst:get_installed_apps', async () => {
    const meta = await dispatchDaemon({ op: 'get_desktop_meta' });
    return meta.installed_apps;
  });

  // Rules, schedules, lists, blocklists
  ipcMain.handle('tst:request_delay', (_e, { minutes }) =>
    snapshotFrom({ op: 'request_delay', minutes }),
  );
  ipcMain.handle('tst:block_web', (_e, { pattern }) =>
    snapshotFrom({ op: 'block_web', pattern }),
  );
  ipcMain.handle('tst:unblock_web', (_e, { pattern }) =>
    snapshotFrom({ op: 'unblock_web', pattern }),
  );
  ipcMain.handle('tst:add_user_rule', (_e, { pattern }) =>
    snapshotFrom({ op: 'add_user_rule', pattern }),
  );
  ipcMain.handle('tst:delete_user_rule', (_e, { pattern }) =>
    snapshotFrom({ op: 'delete_user_rule', pattern }),
  );
  ipcMain.handle('tst:block_app', (_e, { appId }) =>
    snapshotFrom({ op: 'block_app', app_id: appId }),
  );
  ipcMain.handle('tst:unblock_app', (_e, { appId }) =>
    snapshotFrom({ op: 'unblock_app', app_id: appId }),
  );
  ipcMain.handle('tst:enable_element', (_e, { id }) =>
    snapshotFrom({ op: 'enable_element', id }),
  );
  ipcMain.handle('tst:disable_element', (_e, { id }) =>
    snapshotFrom({ op: 'disable_element', id }),
  );
  ipcMain.handle('tst:set_remote_cosmetics', (_e, { enabled }) =>
    snapshotFrom({ op: 'set_remote_cosmetics', enabled }),
  );
  ipcMain.handle('tst:set_firewall_lockdown', (_e, { enabled }) =>
    snapshotFrom({ op: 'set_firewall_lockdown', enabled }),
  );
  ipcMain.handle('tst:create_list', (_e, { name }) =>
    snapshotFrom({ op: 'create_list', name, source_url: null }),
  );
  ipcMain.handle('tst:rename_list', (_e, { listId, name }) =>
    snapshotFrom({ op: 'rename_list', list_id: listId, name }),
  );
  ipcMain.handle('tst:delete_list', (_e, { listId }) =>
    snapshotFrom({ op: 'delete_list', list_id: listId }),
  );
  ipcMain.handle('tst:assign_to_list', (_e, { facet, listId }) =>
    snapshotFrom({ op: 'assign_to_list', facet, list_id: listId }),
  );
  ipcMain.handle('tst:unassign_facet', (_e, { facet }) =>
    snapshotFrom({ op: 'unassign', facet }),
  );
  ipcMain.handle('tst:request_list_delay', (_e, { listId, minutes }) =>
    snapshotFrom({ op: 'request_list_delay', list_id: listId, minutes }),
  );
  ipcMain.handle('tst:request_window', (_e, { key, window }) =>
    snapshotFrom({ op: 'request_window', key, window }),
  );
  ipcMain.handle('tst:request_quota', (_e, { key, minutes }) =>
    snapshotFrom({ op: 'request_quota', key, minutes }),
  );
  ipcMain.handle('tst:tick_usage', async (_e, { url, seconds }) => {
    const resp = await dispatchDaemon({ op: 'tick_usage', url, seconds });
    if (resp.newly_hidden_elements && resp.newly_hidden_elements.length > 0) {
      await refreshCosmeticScriptCache();
    }
    return {
      newly_hidden_elements: resp.newly_hidden_elements || [],
      url_now_blocked: Boolean(resp.url_now_blocked),
    };
  });
  ipcMain.handle(
    'tst:import_blocklist_text',
    (_e, { name, sourceUrl, rawText }) =>
      snapshotFrom({
        op: 'import_blocklist_text',
        name,
        source_url: sourceUrl,
        raw_text: rawText,
      }),
  );
  ipcMain.handle('tst:import_blocklist_url', async (_e, { name, url }) => {
    const trimmed = (url || '').trim();
    if (!trimmed.startsWith('https://') && !trimmed.startsWith('http://')) {
      throw new Error('URL must start with http:// or https://');
    }
    const rawText = await fetchUrlText(trimmed);
    return snapshotFrom({
      op: 'import_blocklist_text',
      name: (name || '').trim() || 'Imported list',
      source_url: trimmed,
      raw_text: rawText,
    });
  });
  ipcMain.handle('tst:remove_imported_list', (_e, { listId }) =>
    snapshotFrom({ op: 'remove_imported_list', list_id: listId }),
  );

  // Browser persistence
  ipcMain.handle('tst:clear_history', () =>
    snapshotFrom({ op: 'clear_history' }),
  );
  ipcMain.handle('tst:add_bookmark', (_e, { url, title }) =>
    snapshotFrom({ op: 'add_bookmark', url, title }),
  );
  ipcMain.handle('tst:remove_bookmark', (_e, { url }) =>
    snapshotFrom({ op: 'remove_bookmark', url }),
  );
  ipcMain.handle('tst:clear_downloads', () =>
    snapshotFrom({ op: 'clear_downloads' }),
  );
  ipcMain.handle('tst:open_downloads_folder', async () => {
    const dir = downloadsDir();
    fs.mkdirSync(dir, { recursive: true });
    await shell.openPath(dir);
  });
  ipcMain.handle('tst:save_tabs', (_e, { urls, current }) =>
    snapshotFrom({ op: 'save_tabs', urls, current }),
  );

  // Embedded Chromium tabs
  ipcMain.handle('tst:browser_tab_open', async (_e, { tabId, url, rect }) => {
    const blocked = await checkUrlBlocked(url);
    if (blocked) {
      hideAllTabViews(null);
      emitUiEvent('browser:blocked', { tab_id: tabId, url });
      return false;
    }
    await refreshCosmeticScriptCache();
    hideAllTabViews(tabId);
    const view = createTabView(tabId);
    applyBounds(view, rect);
    view.setVisible(true);
    activeTabId = tabId;
    void view.webContents.loadURL(url).catch(() => {});
    return true;
  });

  ipcMain.handle('tst:browser_tab_show', (_e, { tabId, rect }) => {
    const view = tabViews.get(tabId);
    hideAllTabViews(tabId);
    if (!view) {
      activeTabId = null;
      return false;
    }
    applyBounds(view, rect);
    view.setVisible(true);
    activeTabId = tabId;
    return true;
  });

  ipcMain.handle('tst:browser_tab_close', (_e, { tabId }) => {
    const view = tabViews.get(tabId);
    if (view) {
      try {
        mainWindow?.contentView.removeChildView(view);
        view.webContents.close();
      } catch {}
      tabViews.delete(tabId);
    }
    mobileTabs.delete(tabId);
    lastFindQueries.delete(tabId);
    if (activeTabId === tabId) {
      activeTabId = null;
    }
  });

  ipcMain.handle('tst:browser_resize', (_e, { rect }) => {
    if (activeTabId) {
      const view = tabViews.get(activeTabId);
      if (view) {
        applyBounds(view, rect);
        view.setVisible(true);
      }
    }
  });

  ipcMain.handle('tst:browser_hide', () => {
    hideAllTabViews(null);
  });

  ipcMain.handle('tst:browser_nav_action', (_e, { tabId, action }) => {
    const view = tabViews.get(tabId);
    if (!view) return;
    const wc = view.webContents;
    if (action === 'back' && wc.navigationHistory.canGoBack()) {
      wc.navigationHistory.goBack();
    } else if (action === 'forward' && wc.navigationHistory.canGoForward()) {
      wc.navigationHistory.goForward();
    } else if (action === 'reload') {
      wc.reload();
    }
  });

  ipcMain.handle('tst:browser_set_zoom', (_e, { tabId, factor }) => {
    const view = tabViews.get(tabId);
    if (view) {
      view.webContents.setZoomFactor(Math.min(2.5, Math.max(0.5, factor)));
    }
  });

  ipcMain.handle('tst:browser_find', (_e, { tabId, query, backwards }) => {
    const view = tabViews.get(tabId);
    if (!view) return;
    if (!query) {
      lastFindQueries.delete(tabId);
      view.webContents.stopFindInPage('clearSelection');
      return;
    }
    const prev = lastFindQueries.get(tabId);
    lastFindQueries.set(tabId, query);
    view.webContents.findInPage(query, {
      forward: !backwards,
      findNext: prev === query,
    });
  });

  ipcMain.handle('tst:browser_set_mobile_mode', (_e, { tabId, mobile }) => {
    if (mobile) {
      mobileTabs.add(tabId);
    } else {
      mobileTabs.delete(tabId);
    }
  });

  // Debug-only DEV controls (NOT registered in packaged production builds!)
  if (isDev) {
    ipcMain.handle('tst:dev_set_system_daemon', async (_e, { enabled }) => {
      devUseSystemDaemon = Boolean(enabled);
      return snapshotFrom({ op: 'get_snapshot' });
    });

    ipcMain.handle('tst:dev_fast_forward_pending', () => {
      if (devUseSystemDaemon) {
        throw new Error(
          'Switch back to Local DEV sandbox to skip pending timers',
        );
      }
      return snapshotFrom({ op: 'dev_fast_forward_pending' });
    });

    ipcMain.handle('tst:dev_reset_state', () => {
      if (devUseSystemDaemon) {
        throw new Error('Switch back to Local DEV sandbox to reset DEV state');
      }
      return snapshotFrom({ op: 'dev_reset_state' });
    });
  }
}

// -----------------------------------------------------------------------------
// App lifecycle & custom `app://bundle/` protocol for packaged assets
// -----------------------------------------------------------------------------

function registerBundleProtocol() {
  const distDir = path.resolve(__dirname, '../dist');
  protocol.handle('app', (request) => {
    const u = new URL(request.url);
    let relPath = decodeURIComponent(u.pathname || '/');
    if (relPath === '/' || relPath === '') {
      relPath = '/index.html';
    }
    const safePath = path.normalize(path.join(distDir, relPath));
    if (!safePath.startsWith(distDir)) {
      return new Response('Forbidden', { status: 403 });
    }
    return electronNet.fetch(`file://${safePath}`);
  });
}

app.whenReady().then(async () => {
  registerBundleProtocol();
  await refreshCosmeticScriptCache();
  await configureBrowserSession();
  registerIpcHandlers();

  mainWindow = new BrowserWindow({
    width: 1220,
    height: 780,
    minWidth: 640,
    minHeight: 480,
    frame: false,
    title: isDev ? 'TSTFAASAOPWSW [DEV]' : 'TSTFAASAOPWSW',
    icon: path.resolve(__dirname, '../build/icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  if (isDev && process.env.TST_DEV_URL) {
    await mainWindow.loadURL(process.env.TST_DEV_URL);
  } else {
    await mainWindow.loadURL('app://bundle/index.html');
  }

  // Standalone / AppImage release check in background
  if (!isDev) {
    const { mode } = await resolveActiveSocket();
    if (mode === 'local') {
      void dispatchDaemon({ op: 'check_standalone_update' }).catch(() => {});
    }
  }
});

app.on('window-all-closed', () => {
  if (localDaemonProc) {
    try {
      localDaemonProc.kill('SIGTERM');
    } catch {}
  }
  if (localSocketPath) {
    try {
      fs.unlinkSync(localSocketPath);
    } catch {}
  }
  app.quit();
});

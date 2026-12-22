/**
 * Electron (Chromium) main process for TSTFAASAOPWSW.
 *
 * Thin native desktop host (~400 lines, zero UI logic):
 * - Loads the shared `@tst/ui` Google Chrome Material 3 WebUI (`Lit` + TypeScript).
 * - Secures inline `<webview>` guest tabs (`will-attach-webview`, `sandbox: true`,
 *   `contextIsolation: true`, synchronous `document_start` cosmetic script preload,
 *   top-level + redirect URL blocking, native Chrome right-click context menu,
 *   `target="_blank"` new-tab handoff, and `~/Downloads` capture).
 * - Maintains a persistent newline-delimited JSON Unix socket connection to `tst_daemon`
 *   (`/run/tstfaasaopwsw/daemon.sock` in production `.deb`, or an isolated auto-spawned
 *   `tst_daemon` sidecar in local DEV / standalone `.AppImage` mode).
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
  clipboard,
  ipcMain,
  Menu,
  net as electronNet,
  protocol,
  session,
  shell,
} from 'electron';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const isDev = !app.isPackaged && process.env.TST_FORCE_PROD !== '1';
const APP_VERSION = app.getVersion();
const SYSTEM_SOCKET = '/run/tstfaasaopwsw/daemon.sock';
const WEBVIEW_PARTITION = isDev
  ? 'persist:tst-chromium-dev'
  : 'persist:tst-chromium';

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
// Persistent Unix-socket client & local `tst_daemon` sidecar manager
// -----------------------------------------------------------------------------

let devUseSystemDaemon =
  isDev &&
  (process.env.TST_USE_SYSTEM_DAEMON === '1' ||
    Boolean(process.env.TST_SOCKET_PATH));

let localDaemonProc = null;
let localSocketPath = null;
let cachedCosmeticScript = '';

class PersistentUnixClient {
  constructor() {
    this.socketPath = null;
    this.socket = null;
    this.buffer = '';
    this.queue = [];
    this.connecting = null;
  }

  reset() {
    if (this.socket) {
      try {
        this.socket.destroy();
      } catch {}
    }
    this.socket = null;
    this.socketPath = null;
    this.buffer = '';
    this.connecting = null;
    while (this.queue.length > 0) {
      const item = this.queue.shift();
      clearTimeout(item.timer);
      item.reject(new Error('daemon connection reset'));
    }
  }

  async ensureConnected(targetPath) {
    if (this.socket && !this.socket.destroyed && this.socketPath === targetPath) {
      return;
    }
    if (this.connecting && this.socketPath === targetPath) {
      await this.connecting;
      return;
    }
    this.reset();
    this.socketPath = targetPath;
    this.connecting = new Promise((resolve, reject) => {
      if (!targetPath || !fs.existsSync(targetPath)) {
        this.connecting = null;
        reject(new Error(`socket not found: ${targetPath}`));
        return;
      }
      const sock = net.createConnection(targetPath);
      const onConnectError = (err) => {
        this.connecting = null;
        reject(err);
      };
      sock.once('error', onConnectError);
      sock.once('connect', () => {
        sock.removeListener('error', onConnectError);
        this.socket = sock;
        this.connecting = null;
        sock.on('data', (chunk) => this.onData(chunk));
        sock.on('error', () => this.reset());
        sock.on('close', () => this.reset());
        resolve();
      });
    });
    await this.connecting;
  }

  onData(chunk) {
    this.buffer += chunk.toString('utf8');
    let nl = this.buffer.indexOf('\n');
    while (nl !== -1) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      const pending = this.queue.shift();
      if (pending) {
        clearTimeout(pending.timer);
        try {
          pending.resolve(JSON.parse(line));
        } catch (err) {
          pending.reject(err);
        }
      }
      nl = this.buffer.indexOf('\n');
    }
  }

  async request(targetPath, reqObj, timeoutMs = 3000) {
    await this.ensureConnected(targetPath);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.queue.findIndex((q) => q.timer === timer);
        if (idx !== -1) {
          this.queue.splice(idx, 1);
        }
        reject(new Error('daemon socket timeout'));
      }, timeoutMs);
      this.queue.push({ resolve, reject, timer });
      this.socket.write(`${JSON.stringify(reqObj)}\n`);
    });
  }
}

const daemonClient = new PersistentUnixClient();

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

async function probeSocketOnce(socketPath, reqObj = { op: 'ping' }, timeoutMs = 600) {
  return new Promise((resolve) => {
    if (!socketPath || !fs.existsSync(socketPath)) {
      resolve(null);
      return;
    }
    const client = net.createConnection(socketPath);
    let buf = '';
    const timer = setTimeout(() => {
      client.destroy();
      resolve(null);
    }, timeoutMs);
    client.on('connect', () => client.write(`${JSON.stringify(reqObj)}\n`));
    client.on('data', (c) => {
      buf += c.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        clearTimeout(timer);
        client.end();
        try {
          resolve(JSON.parse(buf.slice(0, nl)));
        } catch {
          resolve(null);
        }
      }
    });
    client.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

async function ensureLocalSidecar() {
  if (localSocketPath && fs.existsSync(localSocketPath) && localDaemonProc) {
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
  localDaemonProc.on('exit', () => {
    localDaemonProc = null;
  });
  localSocketPath = sock;

  for (let i = 0; i < 40; i++) {
    const pong = await probeSocketOnce(sock);
    if (pong && pong.status === 'pong') {
      return sock;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('local tst_daemon sidecar failed to start');
}

function systemCandidateSockets() {
  if (process.env.TST_SOCKET_PATH) {
    return [process.env.TST_SOCKET_PATH];
  }
  const out = [SYSTEM_SOCKET];
  if (process.env.XDG_RUNTIME_DIR) {
    out.push(path.join(process.env.XDG_RUNTIME_DIR, 'tstfaasaopwsw.sock'));
  }
  return out;
}

let cachedActiveTarget = null;

async function resolveActiveSocket(forceProbe = false) {
  if (cachedActiveTarget && !forceProbe && fs.existsSync(cachedActiveTarget.socket)) {
    return cachedActiveTarget;
  }
  const wantSystem = !isDev || devUseSystemDaemon;
  if (wantSystem) {
    for (const sock of systemCandidateSockets()) {
      const pong = await probeSocketOnce(sock);
      if (pong && pong.status === 'pong') {
        cachedActiveTarget = { socket: sock, mode: 'daemon' };
        return cachedActiveTarget;
      }
    }
  }
  const localSock = await ensureLocalSidecar();
  cachedActiveTarget = { socket: localSock, mode: 'local' };
  return cachedActiveTarget;
}

async function dispatchDaemon(reqObj) {
  let effectiveReq = reqObj;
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

  let target = await resolveActiveSocket(false);
  let resp;
  try {
    resp = await daemonClient.request(target.socket, effectiveReq);
  } catch {
    target = await resolveActiveSocket(true);
    resp = await daemonClient.request(target.socket, effectiveReq);
  }
  if (resp.status === 'error') {
    throw new Error(resp.message || 'daemon error');
  }
  return resp;
}

async function refreshCosmeticScriptCache() {
  try {
    const resp = await dispatchDaemon({ op: 'get_cosmetic_script' });
    if (resp.status === 'cosmetic_script') {
      cachedCosmeticScript = resp.script || '';
    }
  } catch {}
}

async function snapshotFrom(reqObj, updatesCosmetics = false) {
  const resp = await dispatchDaemon(reqObj);
  if (updatesCosmetics) {
    await refreshCosmeticScriptCache();
    emitUiEvent('browser:cosmetics-updated', undefined);
  }
  if (resp.status === 'snapshot' || resp.status === 'created_list') {
    return resp.snapshot;
  }
  throw new Error(`unexpected daemon response: ${JSON.stringify(resp)}`);
}

async function checkUrlBlocked(urlStr) {
  try {
    const resp = await dispatchDaemon({ op: 'check_url', url: urlStr });
    return Boolean(resp.blocked);
  } catch {
    return false;
  }
}

function fetchUrlText(targetUrl, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const client = targetUrl.startsWith('https://') ? https : http;
    const req = client.get(
      targetUrl,
      {
        timeout: timeoutMs,
        headers: { 'User-Agent': 'Mozilla/5.0 Chrome/135.0.0.0' },
      },
      (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          fetchUrlText(
            new URL(res.headers.location, targetUrl).toString(),
            timeoutMs,
          )
            .then(resolve)
            .catch(reject);
          return;
        }
        if (res.statusCode !== 200) {
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      },
    );
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Request timed out'));
    });
    req.on('error', reject);
  });
}

// -----------------------------------------------------------------------------
// Chromium session, inline `<webview>` hardening & native Chrome context menu
// -----------------------------------------------------------------------------

let mainWindow = null;

function emitUiEvent(name, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(`tst-event:${name}`, payload);
  }
}

async function configureBrowserSession() {
  const browserSession = session.fromPartition(WEBVIEW_PARTITION);

  for (const sock of systemCandidateSockets()) {
    const resp = await probeSocketOnce(sock, { op: 'get_proxy_info' }, 600);
    if (resp && resp.status === 'proxy_info' && resp.proxy_url) {
      await browserSession.setProxy({
        proxyRules: resp.proxy_url,
        proxyBypassRules: 'localhost,127.0.0.1,::1',
      });
      break;
    }
  }

  browserSession.on('will-download', (_event, item) => {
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

function attachGuestWebContentsHandlers() {
  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() !== 'webview') {
      return;
    }

    const guardNavigation = async (navEvent, targetUrl) => {
      if (
        !targetUrl.startsWith('http://') &&
        !targetUrl.startsWith('https://')
      ) {
        if (!targetUrl.startsWith('about:')) {
          navEvent.preventDefault();
        }
        return;
      }
      if (await checkUrlBlocked(targetUrl)) {
        navEvent.preventDefault();
      }
    };

    contents.on('will-navigate', (ev, url) => {
      void guardNavigation(ev, url);
    });
    contents.on('will-redirect', (ev, url) => {
      void guardNavigation(ev, url);
    });

    contents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith('http://') || url.startsWith('https://')) {
        emitUiEvent('browser:new-tab', { url });
      }
      return { action: 'deny' };
    });

    // Native Google Chrome right-click context menu on every web tab.
    contents.on('context-menu', (_ev, params) => {
      const template = [];

      if (
        params.linkURL &&
        (params.linkURL.startsWith('http://') ||
          params.linkURL.startsWith('https://'))
      ) {
        template.push(
          {
            label: 'Open link in new tab',
            click: () => emitUiEvent('browser:new-tab', { url: params.linkURL }),
          },
          {
            label: 'Copy link address',
            click: () => clipboard.writeText(params.linkURL),
          },
          { type: 'separator' },
        );
      }

      if (params.mediaType === 'image' && params.srcURL) {
        template.push(
          {
            label: 'Open image in new tab',
            click: () => emitUiEvent('browser:new-tab', { url: params.srcURL }),
          },
          {
            label: 'Save image',
            click: () => contents.downloadURL(params.srcURL),
          },
          {
            label: 'Copy image',
            click: () => contents.copyImageAt(params.x, params.y),
          },
          {
            label: 'Copy image address',
            click: () => clipboard.writeText(params.srcURL),
          },
          { type: 'separator' },
        );
      }

      if (params.isEditable) {
        template.push(
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'selectAll' },
        );
      } else if (params.selectionText && params.selectionText.trim()) {
        const text = params.selectionText.trim();
        const preview = text.length > 28 ? `${text.slice(0, 28)}…` : text;
        template.push(
          { role: 'copy' },
          {
            label: `Search Google for “${preview}”`,
            click: () =>
              emitUiEvent('browser:new-tab', {
                url: `https://www.google.com/search?q=${encodeURIComponent(text)}`,
              }),
          },
          { type: 'separator' },
        );
      }

      if (!params.isEditable) {
        template.push(
          {
            label: 'Back',
            enabled: contents.navigationHistory.canGoBack(),
            click: () => contents.navigationHistory.goBack(),
          },
          {
            label: 'Forward',
            enabled: contents.navigationHistory.canGoForward(),
            click: () => contents.navigationHistory.goForward(),
          },
          {
            label: 'Reload',
            click: () => contents.reload(),
          },
        );
      }

      if (isDev) {
        template.push(
          { type: 'separator' },
          {
            label: 'Inspect',
            click: () => contents.inspectElement(params.x, params.y),
          },
        );
      }

      if (template.length > 0) {
        Menu.buildFromTemplate(template).popup({ window: mainWindow });
      }
    });
  });
}

// -----------------------------------------------------------------------------
// IPC handlers matching `@tst/ui` `HostBridge`
// -----------------------------------------------------------------------------

async function buildHostInfo() {
  const [{ mode }, meta] = await Promise.all([
    resolveActiveSocket(false),
    dispatchDaemon({ op: 'get_desktop_meta' }),
  ]);
  const summary =
    mode === 'daemon'
      ? 'Systemd tst_daemon active · nftables DNS filter + app blocker enforced.'
      : isDev
        ? 'Local DEV sandbox active · isolated dev-state.json (max 30s delay).'
        : 'Standalone local sidecar active · install .deb package for root DNS firewall.';
  return {
    platform: 'desktop',
    inlineWebview: true,
    appVersion: APP_VERSION,
    coreVersion: meta.core_version,
    isDev,
    devSystemDaemon: isDev && devUseSystemDaemon,
    enforcementActive: mode === 'daemon' || isDev,
    enforcementSummary: summary,
    webviewPartition: WEBVIEW_PARTITION,
  };
}

function registerIpcHandlers() {
  ipcMain.on('tst:sync-cosmetic-script', (event) => {
    event.returnValue = cachedCosmeticScript;
  });

  ipcMain.handle('tst:window_minimize', () => mainWindow?.minimize());
  ipcMain.handle('tst:window_toggle_maximize', () => {
    if (!mainWindow) return false;
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
      return false;
    }
    mainWindow.maximize();
    return true;
  });
  ipcMain.handle('tst:window_close', () => mainWindow?.close());
  ipcMain.handle('tst:copy_text', (_e, { text }) => {
    clipboard.writeText(String(text ?? ''));
  });

  ipcMain.handle('tst:get_host_info', () => buildHostInfo());
  ipcMain.handle('tst:get_meta', async () => {
    const meta = await dispatchDaemon({ op: 'get_desktop_meta' });
    return {
      core_version: meta.core_version,
      element_catalog: meta.element_catalog,
      delay_choices: isDev && devUseSystemDaemon ? [0] : meta.delay_choices,
      blocklist_presets: meta.blocklist_presets,
    };
  });
  const iconDataUriCache = new Map();
  const iconMimeByExt = new Map([
    ['.png', 'image/png'],
    ['.svg', 'image/svg+xml'],
    ['.webp', 'image/webp'],
    ['.ico', 'image/x-icon'],
  ]);

  function resolveIconDataUri(iconPath) {
    if (!iconPath || typeof iconPath !== 'string') return null;
    if (iconDataUriCache.has(iconPath)) {
      return iconDataUriCache.get(iconPath);
    }
    const ext = path.extname(iconPath).toLowerCase();
    const mime = iconMimeByExt.get(ext);
    if (!mime || !path.isAbsolute(iconPath)) {
      iconDataUriCache.set(iconPath, null);
      return null;
    }
    try {
      const stat = fs.statSync(iconPath);
      if (!stat.isFile() || stat.size > 512 * 1024) {
        iconDataUriCache.set(iconPath, null);
        return null;
      }
      const b64 = fs.readFileSync(iconPath).toString('base64');
      const suffix = iconPath.endsWith('-symbolic.svg') ? '#symbolic' : '';
      const uri = `data:${mime};base64,${b64}${suffix}`;
      iconDataUriCache.set(iconPath, uri);
      return uri;
    } catch {
      iconDataUriCache.set(iconPath, null);
      return null;
    }
  }

  ipcMain.handle('tst:get_installed_apps', async () => {
    const meta = await dispatchDaemon({ op: 'get_desktop_meta' });
    const list = meta.installed_apps || [];
    return list.map((item) => ({
      app_id: item.app_id,
      label: item.label,
      icon_url: resolveIconDataUri(item.icon_path),
    }));
  });

  ipcMain.handle('tst:get_snapshot', () =>
    snapshotFrom({ op: 'get_snapshot' }),
  );
  ipcMain.handle('tst:check_url', (_e, { url }) => checkUrlBlocked(url));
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

  ipcMain.handle('tst:request_delay', (_e, { minutes }) =>
    snapshotFrom({ op: 'request_delay', minutes }),
  );
  ipcMain.handle('tst:block_app', (_e, { appId }) =>
    snapshotFrom({ op: 'block_app', app_id: appId }),
  );
  ipcMain.handle('tst:unblock_app', (_e, { appId }) =>
    snapshotFrom({ op: 'unblock_app', app_id: appId }),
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
  ipcMain.handle('tst:enable_element', (_e, { id }) =>
    snapshotFrom({ op: 'enable_element', id }, true),
  );
  ipcMain.handle('tst:disable_element', (_e, { id }) =>
    snapshotFrom({ op: 'disable_element', id }, true),
  );
  ipcMain.handle('tst:set_remote_cosmetics', (_e, { enabled }) =>
    snapshotFrom({ op: 'set_remote_cosmetics', enabled }, true),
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
  ipcMain.handle('tst:import_blocklist_url', async (_e, { name, url }) => {
    const trimmed = String(url ?? '').trim();
    if (!trimmed.startsWith('https://') && !trimmed.startsWith('http://')) {
      throw new Error('URL must start with http:// or https://');
    }
    const rawText = await fetchUrlText(trimmed, 20000);
    return snapshotFrom({
      op: 'import_blocklist_text',
      name: String(name ?? '').trim() || 'Imported list',
      source_url: trimmed,
      raw_text: rawText,
    });
  });
  ipcMain.handle('tst:remove_imported_list', (_e, { listId }) =>
    snapshotFrom({ op: 'remove_imported_list', list_id: listId }),
  );
  ipcMain.handle('tst:upsert_service', (_e, { service }) =>
    snapshotFrom({ op: 'upsert_service', service }),
  );
  ipcMain.handle('tst:remove_service', (_e, { id }) =>
    snapshotFrom({ op: 'remove_service', id }),
  );

  ipcMain.handle('tst:add_history', (_e, { url }) =>
    snapshotFrom({ op: 'add_history', url }),
  );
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

  ipcMain.handle('tst:fetch_suggestions', async (_e, { query }) => {
    const q = String(query ?? '').trim();
    if (q.length < 2) return [];
    try {
      const body = await fetchUrlText(
        `https://suggestqueries.google.com/complete/search?client=chrome&q=${encodeURIComponent(q)}`,
        1500,
      );
      const parsed = JSON.parse(body);
      return Array.isArray(parsed?.[1]) ? parsed[1].slice(0, 6) : [];
    } catch {
      return [];
    }
  });

  ipcMain.handle('tst:check_for_updates', async () => {
    const { mode } = await resolveActiveSocket(false);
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

  if (isDev) {
    ipcMain.handle('tst:dev_set_system_daemon', async (_e, { enabled }) => {
      devUseSystemDaemon = Boolean(enabled);
      cachedActiveTarget = null;
      daemonClient.reset();
      await refreshCosmeticScriptCache();
      return buildHostInfo();
    });

    ipcMain.handle('tst:dev_fast_forward_pending', () => {
      if (devUseSystemDaemon) {
        throw new Error('Switch to Local DEV sandbox to skip pending timers');
      }
      return snapshotFrom({ op: 'dev_fast_forward_pending' }, true);
    });

    ipcMain.handle('tst:dev_reset_state', () => {
      if (devUseSystemDaemon) {
        throw new Error('Switch to Local DEV sandbox to reset DEV state');
      }
      return snapshotFrom({ op: 'dev_reset_state' }, true);
    });
  }
}

// -----------------------------------------------------------------------------
// App lifecycle & custom `app://bundle/` protocol
// -----------------------------------------------------------------------------

function registerBundleProtocol() {
  const distDir = path.resolve(__dirname, '../dist');
  const iconMimeTypes = new Map([
    ['.png', 'image/png'],
    ['.svg', 'image/svg+xml'],
    ['.webp', 'image/webp'],
    ['.ico', 'image/x-icon'],
  ]);

  protocol.handle('app', (request) => {
    const u = new URL(request.url);
    if (u.hostname === 'app-icon') {
      const iconPath = u.searchParams.get('path') || '';
      const ext = path.extname(iconPath).toLowerCase();
      const mime = iconMimeTypes.get(ext);
      if (!path.isAbsolute(iconPath) || !mime || !fs.existsSync(iconPath)) {
        return new Response('Not Found', { status: 404 });
      }
      try {
        const data = fs.readFileSync(iconPath);
        return new Response(data, {
          status: 200,
          headers: {
            'Content-Type': mime,
            'Cache-Control': 'public, max-age=86400',
          },
        });
      } catch {
        return new Response('Not Found', { status: 404 });
      }
    }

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
  attachGuestWebContentsHandlers();
  await refreshCosmeticScriptCache();
  await configureBrowserSession();
  registerIpcHandlers();

  mainWindow = new BrowserWindow({
    width: 1260,
    height: 800,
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
      webviewTag: true,
    },
  });

  // Authoritatively lock down every attached `<webview>` in the main process.
  mainWindow.webContents.on(
    'will-attach-webview',
    (_event, webPreferences, params) => {
      delete webPreferences.preloadURL;
      webPreferences.preload = path.join(__dirname, 'tab_preload.cjs');
      webPreferences.nodeIntegration = false;
      webPreferences.contextIsolation = true;
      webPreferences.sandbox = true;
      params.partition = WEBVIEW_PARTITION;
    },
  );

  if (isDev && process.env.TST_DEV_URL) {
    await mainWindow.loadURL(process.env.TST_DEV_URL);
  } else {
    await mainWindow.loadURL('app://bundle/index.html');
  }

  if (!isDev) {
    const { mode } = await resolveActiveSocket(false);
    if (mode === 'local') {
      void dispatchDaemon({ op: 'check_standalone_update' }).catch(() => {});
    }
  }
});

app.on('window-all-closed', () => {
  daemonClient.reset();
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

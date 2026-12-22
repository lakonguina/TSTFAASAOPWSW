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
    broadcastUiEvent('browser:cosmetics-updated', undefined);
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

const browserWindows = new Set();

function ownerWindowFor(contents) {
  if (contents) {
    const direct = BrowserWindow.fromWebContents(contents);
    if (direct && !direct.isDestroyed()) return direct;
    if (contents.hostWebContents) {
      const hostWin = BrowserWindow.fromWebContents(contents.hostWebContents);
      if (hostWin && !hostWin.isDestroyed()) return hostWin;
    }
  }
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && !focused.isDestroyed()) return focused;
  for (const w of browserWindows) {
    if (!w.isDestroyed()) return w;
  }
  return null;
}

function sendToWindow(win, name, payload) {
  const target = win && !win.isDestroyed() ? win : ownerWindowFor(null);
  if (target && !target.isDestroyed()) {
    target.webContents.send(`tst-event:${name}`, payload);
  }
}

function broadcastUiEvent(name, payload) {
  for (const win of browserWindows) {
    if (!win.isDestroyed()) {
      win.webContents.send(`tst-event:${name}`, payload);
    }
  }
}

async function createBrowserWindow({
  initialUrl = null,
  freshWindow = false,
  screenX,
  screenY,
} = {}) {
  const opts = {
    width: 1220,
    height: 800,
    minWidth: 520,
    minHeight: 420,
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
  };

  if (Number.isFinite(screenX) && Number.isFinite(screenY)) {
    opts.x = Math.max(0, Math.round(screenX - 160));
    opts.y = Math.max(0, Math.round(screenY - 18));
  } else {
    const ref = BrowserWindow.getFocusedWindow();
    if (ref && !ref.isDestroyed()) {
      const [rx, ry] = ref.getPosition();
      opts.x = rx + 34;
      opts.y = ry + 34;
    }
  }

  const win = new BrowserWindow(opts);
  browserWindows.add(win);
  win.on('closed', () => {
    browserWindows.delete(win);
  });

  // Authoritatively lock down every attached `<webview>` in the main process.
  win.webContents.on(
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

  const baseUrl =
    isDev && process.env.TST_DEV_URL
      ? process.env.TST_DEV_URL
      : 'app://bundle/index.html';
  const entry = new URL(baseUrl);
  if (freshWindow) {
    entry.searchParams.set('freshWindow', '1');
    if (initialUrl) {
      entry.searchParams.set('initialUrl', String(initialUrl));
    }
  }
  await win.loadURL(entry.toString());
  return win;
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
    broadcastUiEvent('browser:download', { url: urlStr, name: fileName });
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
        sendToWindow(ownerWindowFor(contents), 'browser:new-tab', { url });
      }
      return { action: 'deny' };
    });

    // Native Google Chrome right-click context menu on every web tab.
    contents.on('context-menu', (_ev, params) => {
      const hostWin = ownerWindowFor(contents);
      const template = [];

      if (
        params.linkURL &&
        (params.linkURL.startsWith('http://') ||
          params.linkURL.startsWith('https://'))
      ) {
        template.push(
          {
            label: 'Open link in new tab',
            click: () =>
              sendToWindow(hostWin, 'browser:new-tab', { url: params.linkURL }),
          },
          {
            label: 'Open link in new window',
            click: () =>
              void createBrowserWindow({
                initialUrl: params.linkURL,
                freshWindow: true,
              }),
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
            click: () =>
              sendToWindow(hostWin, 'browser:new-tab', { url: params.srcURL }),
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
              sendToWindow(hostWin, 'browser:new-tab', {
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

      if (template.length > 0 && hostWin) {
        Menu.buildFromTemplate(template).popup({ window: hostWin });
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

  ipcMain.handle(
    'tst:open_new_window',
    async (_event, { url, screenX, screenY } = {}) => {
      await createBrowserWindow({
        initialUrl: url || null,
        freshWindow: true,
        screenX,
        screenY,
      });
    },
  );
  ipcMain.handle('tst:window_minimize', (event) =>
    ownerWindowFor(event.sender)?.minimize(),
  );
  ipcMain.handle('tst:window_toggle_maximize', (event) => {
    const win = ownerWindowFor(event.sender);
    if (!win) return false;
    if (win.isMaximized()) {
      win.unmaximize();
      return false;
    }
    win.maximize();
    return true;
  });
  ipcMain.handle('tst:window_close', (event) =>
    ownerWindowFor(event.sender)?.close(),
  );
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

  function sniffImageMime(buf, ext) {
    const byExt = iconMimeByExt.get(ext);
    if (byExt) return byExt;
    if (!buf || buf.length < 4) return null;
    if (
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47
    ) {
      return 'image/png';
    }
    if (
      buf.length >= 12 &&
      buf.toString('ascii', 0, 4) === 'RIFF' &&
      buf.toString('ascii', 8, 12) === 'WEBP'
    ) {
      return 'image/webp';
    }
    if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) {
      return 'image/x-icon';
    }
    const head = buf.subarray(0, 256).toString('utf8').trimStart();
    if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) {
      return 'image/svg+xml';
    }
    return null;
  }

  function rankIconSubdir(name) {
    const lower = name.toLowerCase();
    if (lower === 'scalable') return 0;
    if (lower.startsWith('256')) return 1;
    if (lower.startsWith('192')) return 2;
    if (lower.startsWith('128')) return 3;
    if (lower.startsWith('512')) return 4;
    if (lower.startsWith('96')) return 5;
    if (lower.startsWith('64')) return 6;
    if (lower.startsWith('48')) return 7;
    if (lower === '0x0' || lower.startsWith('1024')) return 8;
    if (lower.startsWith('36') || lower.startsWith('32')) return 9;
    if (lower.startsWith('24') || lower.startsWith('22')) return 10;
    if (lower.startsWith('16')) return 11;
    if (lower.includes('symbolic')) return 30;
    return 15;
  }

  function rankThemeName(name) {
    const lower = name.toLowerCase();
    if (lower === 'hicolor') return 0;
    if (lower === 'papirus' || lower === 'papirus-dark') return 1;
    if (lower === 'adwaita') return 2;
    if (lower === 'breeze' || lower === 'yaru') return 3;
    return 5;
  }

  let cachedUserIconDirs = null;
  function getUserIconSearchDirs() {
    if (cachedUserIconDirs) return cachedUserIconDirs;
    const xdgDataHome =
      process.env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), '.local/share');
    const extraXdg = (process.env.XDG_DATA_DIRS || '')
      .split(':')
      .map((s) => s.trim())
      .filter(Boolean);
    const roots = [
      ...new Set([
        xdgDataHome,
        '/usr/local/share',
        '/usr/share',
        '/var/lib/flatpak/exports/share',
        '/var/lib/snapd/desktop',
        ...extraXdg,
      ]),
    ];

    const iconRoots = [];
    const legacyHomeIcons = path.join(os.homedir(), '.icons');
    if (fs.existsSync(legacyHomeIcons)) iconRoots.push(legacyHomeIcons);
    for (const r of roots) {
      const ir = path.join(r, 'icons');
      if (fs.existsSync(ir)) iconRoots.push(ir);
    }

    const dirs = [];
    const symbolicDirs = [];
    const safeDirs = (p) => {
      try {
        return fs
          .readdirSync(p, { withFileTypes: true })
          .filter((d) => d.isDirectory() && d.name !== 'cursors')
          .map((d) => d.name);
      } catch {
        return [];
      }
    };

    for (const ir of iconRoots) {
      const themes = safeDirs(ir).sort(
        (a, b) => rankThemeName(a) - rankThemeName(b),
      );
      for (const theme of themes) {
        const tp = path.join(ir, theme);
        const sub1List = safeDirs(tp).sort(
          (a, b) => rankIconSubdir(a) - rankIconSubdir(b),
        );
        for (const sub1 of sub1List) {
          const p1 = path.join(tp, sub1);
          const isSym1 = sub1.toLowerCase().includes('symbolic');
          const sub2List = safeDirs(p1).sort(
            (a, b) => rankIconSubdir(a) - rankIconSubdir(b),
          );
          for (const sub2 of sub2List) {
            const p2 = path.join(p1, sub2);
            if (isSym1 || sub2.toLowerCase().includes('symbolic')) {
              symbolicDirs.push(p2);
            } else {
              dirs.push(p2);
            }
          }
          if (isSym1) symbolicDirs.push(p1);
          else dirs.push(p1);
        }
      }
      dirs.push(ir);
    }

    for (const r of roots) {
      const pix = path.join(r, 'pixmaps');
      if (fs.existsSync(pix)) dirs.push(pix);
    }
    dirs.push(...symbolicDirs);
    cachedUserIconDirs = dirs;
    return dirs;
  }

  function resolveDesktopIconPath(iconRaw) {
    const trimmed = String(iconRaw || '').trim();
    if (!trimmed) return null;
    if (path.isAbsolute(trimmed)) {
      try {
        return fs.existsSync(trimmed) && fs.statSync(trimmed).isFile()
          ? trimmed
          : null;
      } catch {
        return null;
      }
    }
    const ext = path.extname(trimmed).toLowerCase();
    const hasImgExt = iconMimeByExt.has(ext);
    const dirs = getUserIconSearchDirs();
    for (const dir of dirs) {
      if (hasImgExt) {
        const p = path.join(dir, trimmed);
        if (fs.existsSync(p)) return p;
      } else {
        for (const candidateExt of ['.png', '.svg', '.webp', '.ico']) {
          const p = path.join(dir, `${trimmed}${candidateExt}`);
          if (fs.existsSync(p)) return p;
        }
      }
    }
    if (!hasImgExt && !trimmed.endsWith('-symbolic')) {
      for (const dir of dirs) {
        const p = path.join(dir, `${trimmed}-symbolic.svg`);
        if (fs.existsSync(p)) return p;
      }
    }
    return null;
  }

  function tokenizeDesktopExec(execRaw) {
    const tokens = [];
    let cur = '';
    let quote = null;
    let escaped = false;
    for (const ch of String(execRaw || '')) {
      if (escaped) {
        cur += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (quote) {
        if (ch === quote) quote = null;
        else cur += ch;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (/\s/.test(ch)) {
        if (cur) {
          tokens.push(cur);
          cur = '';
        }
        continue;
      }
      cur += ch;
    }
    if (cur) tokens.push(cur);
    return tokens;
  }

  function parseExecBasename(execRaw) {
    const tokens = tokenizeDesktopExec(execRaw);
    const ignored = new Set([
      'tst-desktop',
      'tst_daemon',
      'tstfaasaopwsw',
      'tstfaasaopwsw-desktop',
      'electron',
      'env',
      'sh',
      'bash',
      'dash',
      'zsh',
      'xdg-open',
      'gio',
      'gtk-launch',
      'dex',
    ]);
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      const base = path.basename(t).toLowerCase();
      if (base === 'env' || (t.includes('=') && !t.startsWith('/') && !t.startsWith('-'))) {
        continue;
      }
      if (t.startsWith('%')) continue;
      if (base === 'flatpak') {
        const cmdArg = tokens.slice(i + 1).find((a) => a.startsWith('--command='));
        if (cmdArg) {
          const cmdBase = path.basename(cmdArg.slice('--command='.length)).toLowerCase();
          if (cmdBase && !ignored.has(cmdBase)) return cmdBase;
        }
        const ref = [...tokens.slice(i + 1)]
          .reverse()
          .find((a) => !a.startsWith('-') && !a.startsWith('%') && a.includes('.'));
        if (ref) return ref.split('.').pop().toLowerCase();
        return null;
      }
      if (!base || ignored.has(base)) return null;
      return base;
    }
    return null;
  }

  function scanUserDesktopEntries() {
    const xdgDataHome =
      process.env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), '.local/share');
    const appDirs = [
      path.join(xdgDataHome, 'applications'),
      '/usr/local/share/applications',
      '/usr/share/applications',
      '/var/lib/flatpak/exports/share/applications',
      '/var/lib/snapd/desktop/applications',
    ];
    const byId = new Map();
    for (const dir of appDirs) {
      if (!fs.existsSync(dir)) continue;
      let files = [];
      try {
        files = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.endsWith('.desktop')) continue;
        let text = '';
        try {
          text = fs.readFileSync(path.join(dir, f), 'utf8');
        } catch {
          continue;
        }
        let inEntry = false;
        let entryType = 'Application';
        let noDisplay = false;
        let hidden = false;
        let name = '';
        let exec = '';
        let icon = '';
        for (const rawLine of text.split('\n')) {
          const line = rawLine.trim();
          if (!line || line.startsWith('#')) continue;
          if (line.startsWith('[') && line.endsWith(']')) {
            if (line === '[Desktop Entry]') {
              inEntry = true;
              continue;
            }
            if (inEntry) break;
            continue;
          }
          if (!inEntry) continue;
          const eq = line.indexOf('=');
          if (eq === -1) continue;
          const k = line.slice(0, eq).trim();
          const v = line.slice(eq + 1).trim();
          if (k === 'Type' && v) entryType = v;
          else if (k === 'NoDisplay') noDisplay = v.toLowerCase() === 'true';
          else if (k === 'Hidden') hidden = v.toLowerCase() === 'true';
          else if (k === 'Name' && !name) name = v;
          else if (k === 'Exec' && !exec) exec = v;
          else if (k === 'Icon' && !icon) icon = v;
        }
        if (
          !inEntry ||
          entryType !== 'Application' ||
          noDisplay ||
          hidden ||
          !name ||
          !exec
        ) {
          continue;
        }
        const appId = parseExecBasename(exec);
        if (!appId || byId.has(appId)) continue;
        byId.set(appId, {
          app_id: appId,
          label: name,
          icon_path: resolveDesktopIconPath(icon),
        });
      }
    }
    return byId;
  }

  function resolveIconPayload(iconPath) {
    if (!iconPath || typeof iconPath !== 'string') {
      return { icon_url: null, icon_symbolic: false };
    }
    if (iconDataUriCache.has(iconPath)) {
      return iconDataUriCache.get(iconPath);
    }
    if (!path.isAbsolute(iconPath)) {
      const empty = { icon_url: null, icon_symbolic: false };
      iconDataUriCache.set(iconPath, empty);
      return empty;
    }
    try {
      const stat = fs.statSync(iconPath);
      if (!stat.isFile() || stat.size === 0 || stat.size > 2 * 1024 * 1024) {
        const empty = { icon_url: null, icon_symbolic: false };
        iconDataUriCache.set(iconPath, empty);
        return empty;
      }
      const buf = fs.readFileSync(iconPath);
      const ext = path.extname(iconPath).toLowerCase();
      const mime = sniffImageMime(buf, ext);
      if (!mime) {
        const empty = { icon_url: null, icon_symbolic: false };
        iconDataUriCache.set(iconPath, empty);
        return empty;
      }
      const payload = {
        icon_url: `data:${mime};base64,${buf.toString('base64')}`,
        icon_symbolic: iconPath.endsWith('-symbolic.svg'),
      };
      iconDataUriCache.set(iconPath, payload);
      return payload;
    } catch {
      const empty = { icon_url: null, icon_symbolic: false };
      iconDataUriCache.set(iconPath, empty);
      return empty;
    }
  }

  ipcMain.handle('tst:get_installed_apps', async () => {
    const meta = await dispatchDaemon({ op: 'get_desktop_meta' });
    const daemonApps = meta.installed_apps || [];
    const userSessionMap = scanUserDesktopEntries();
    const merged = new Map();

    for (const item of daemonApps) {
      const sessionEntry = userSessionMap.get(item.app_id);
      const bestIconPath = item.icon_path || sessionEntry?.icon_path || null;
      merged.set(item.app_id, {
        app_id: item.app_id,
        label: item.label,
        ...resolveIconPayload(bestIconPath),
      });
    }
    for (const [appId, entry] of userSessionMap.entries()) {
      if (!merged.has(appId)) {
        merged.set(appId, {
          app_id: entry.app_id,
          label: entry.label,
          ...resolveIconPayload(entry.icon_path),
        });
      }
    }
    return [...merged.values()].sort((a, b) =>
      a.label.toLowerCase().localeCompare(b.label.toLowerCase()),
    );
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

  await createBrowserWindow({ freshWindow: false });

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

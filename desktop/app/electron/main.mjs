/**
 * @fileoverview Electron (Chromium) main process for TSTFAASAOPWSW.
 *
 * Thin, modular desktop host:
 * - Enforces `requestSingleInstanceLock` so external links (default Linux browser)
 *   open as tabs in the existing window instead of colliding on `SingletonLock`.
 * - Hardens inline `<webview>` tabs (`sandbox: true`, `contextIsolation: true`,
 *   synchronous `document_start` cosmetic preload, `view-source:`-aware URL
 *   blocking, SSL bypass memory, screen sharing `getDisplayMedia`, multilingual
 *   FR/EN spellcheck, DevTools `Inspect`, `Print`, `Save page`, and site data clear).
 * - Routes all domain operations through a single canonical `tst:rpc` IPC channel
 *   backed by `DaemonConnectionManager` (`tst_daemon`).
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow,
  clipboard,
  desktopCapturer,
  dialog,
  ipcMain,
  Menu,
  net as electronNet,
  protocol,
  screen,
  session,
  shell,
  WebContentsView,
} from 'electron';

import * as Sentry from '@sentry/electron/main';
import {
  DaemonConnectionManager,
  fetchUrlText,
  probeSocketOnce,
  systemCandidateSockets,
} from './daemon_client.mjs';
import { ExtensionManager } from './extensions.mjs';
import { DesktopCloudManager } from './cloud.mjs';
import { buildMergedInstalledApps } from './linux_apps.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolveDesktopSentryDsn() {
  const envDsn = (process.env.TST_SENTRY_DSN || process.env.SENTRY_DSN || '').trim();
  if (envDsn) return envDsn;
  try {
    const cfg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../dist/sentry-config.json'), 'utf8'),
    );
    return typeof cfg?.dsn === 'string' ? cfg.dsn.trim() : '';
  } catch {
    return '';
  }
}

const desktopSentryDsn = resolveDesktopSentryDsn();
if (desktopSentryDsn) {
  const isDevEnv = Boolean(process.env.TST_DEV_URL);
  Sentry.init({
    dsn: desktopSentryDsn,
    release: `tstfaasaopwsw-desktop@${app.getVersion()}`,
    environment: isDevEnv ? 'dev' : 'production',
    tracesSampleRate: isDevEnv ? 1.0 : 0.1,
  });
}

const isDev = !app.isPackaged && process.env.TST_FORCE_PROD !== '1';
const APP_VERSION = app.getVersion();
const WEBVIEW_PARTITION = isDev
  ? 'persist:tst-chromium-dev'
  : 'persist:tst-chromium';
/** Ephemeral RAM-only partition for Incognito tabs (blocking remains enforced). */
const INCOGNITO_PARTITION = 'tst-incognito';
const CHROME_FULL_VERSION = process.versions.chrome || '134.0.0.0';
const CHROME_MAJOR = CHROME_FULL_VERSION.split('.')[0] || '134';
const CLEAN_CHROME_UA = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_FULL_VERSION} Safari/537.36`;
const MOBILE_EMULATION_UA = `Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_FULL_VERSION} Mobile Safari/537.36`;
const CLEAN_SEC_CH_UA = `"Chromium";v="${CHROME_MAJOR}", "Google Chrome";v="${CHROME_MAJOR}", "Not-A.Brand";v="99"`;
const CLEAN_SEC_CH_UA_FULL = `"Chromium";v="${CHROME_FULL_VERSION}", "Google Chrome";v="${CHROME_FULL_VERSION}", "Not-A.Brand";v="99.0.0.0"`;

app.userAgentFallback = CLEAN_CHROME_UA;

const SEARCH_ENGINE_URLS = {
  google: { label: 'Google', prefix: 'https://www.google.com/search?q=' },
  duckduckgo: { label: 'DuckDuckGo', prefix: 'https://duckduckgo.com/?q=' },
  brave: { label: 'Brave Search', prefix: 'https://search.brave.com/search?q=' },
  ecosia: { label: 'Ecosia', prefix: 'https://www.ecosia.org/search?q=' },
  startpage: {
    label: 'Startpage',
    prefix: 'https://www.startpage.com/sp/search?query=',
  },
};

// Prevent multi-second compositor/timer freeze when resuming after background music playback.
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
// Use native Wayland on GNOME/KDE Wayland sessions (like Google Chrome) so maximizing
// respects the Linux top bar instead of triggering XWayland frameless fullscreen.
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
}

// Isolate Chromium profile in DEV mode so `pnpm dev` and installed `.deb` coexist.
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

/** Extracts an external URL or local file path from CLI arguments (`xdg-open`). */
function extractLaunchUrlFromArgv(argv) {
  const candidates = argv.slice(app.isPackaged ? 1 : 2);
  for (const raw of candidates) {
    if (!raw || raw.startsWith('-')) continue;
    if (/^(https?:\/\/|view-source:https?:\/\/|file:\/\/)/i.test(raw)) {
      return raw;
    }
    if (
      (raw.endsWith('.html') || raw.endsWith('.htm') || raw.endsWith('.pdf')) &&
      fs.existsSync(raw)
    ) {
      return pathToFileURL(path.resolve(raw)).toString();
    }
  }
  return null;
}

// Enforce single browser instance for Linux default-browser link handoff.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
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

const daemon = new DaemonConnectionManager({ isDev });
const browserWindows = new Set();
/** Hosts temporarily allowed past self-signed SSL warnings during this session. */
const allowedInsecureHosts = new Set();
/** Active DownloadItems keyed by synthetic download ID for live pause/resume/cancel. */
const activeDownloads = new Map();
/** Pending non-blocking Chrome omnibox permission prompts (`reqId -> entry`). */
const pendingPermissionRequests = new Map();
/** Staged Web Store `beginInstallWithManifest3` IDs awaiting `completeInstall`. */
const stagedWebStoreInstalls = new Set();
/** Docked split-pane DevTools `WebContentsView` instances keyed by guest WebContents ID. */
const dockedDevToolsByGuestId = new Map();
let devtoolsLayoutSeq = 0;
let askWhereToSave = false;
let activeSearchEngine = 'google';
let extensionManager = null;

const DEFAULT_PERMISSION_DECISIONS = {
  popups: 'allow',
  'automatic-downloads': 'allow',
  geolocation: 'ask',
  media: 'ask',
  notifications: 'ask',
  'clipboard-read': 'ask',
  'storage-access': 'ask',
  midi: 'ask',
  usb: 'ask',
};

function normalizePermissionKey(rawPermission) {
  const p = String(rawPermission || '').trim();
  if (p === 'midiSysex') return 'midi';
  if (p === 'top-level-storage-access') return 'storage-access';
  if (p === 'window-placement') return 'window-management';
  if (p === 'hid' || p === 'serial' || p === 'bluetooth') return 'usb';
  if (p === 'camera' || p === 'microphone') return 'media';
  return p || 'unknown';
}

function sitePermissionsPath() {
  return path.join(app.getPath('userData'), 'site-permissions.json');
}

function loadPersistedSitePermissions() {
  const state = {
    defaults: { ...DEFAULT_PERMISSION_DECISIONS },
    overrides: new Map(),
  };
  try {
    const file = sitePermissionsPath();
    if (!fs.existsSync(file)) return state;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw === 'object') {
      if (raw.overrides && typeof raw.overrides === 'object') {
        if (raw.defaults && typeof raw.defaults === 'object') {
          for (const [k, v] of Object.entries(raw.defaults)) {
            if (v === 'ask' || v === 'allow' || v === 'block') {
              state.defaults[k] = v;
            }
          }
        }
        for (const [k, v] of Object.entries(raw.overrides)) {
          if (v === 'allow' || v === 'block') {
            state.overrides.set(k, v);
          }
        }
      } else {
        // Backward compatibility with flat `{ "origin|perm": "allow" }` format.
        for (const [k, v] of Object.entries(raw)) {
          if (k.includes('|') && (v === 'allow' || v === 'block')) {
            state.overrides.set(k, v);
          }
        }
      }
    }
  } catch {}
  return state;
}

let persistedSitePermissions = null;
const incognitoPermissionOverrides = new Map();

function ensureSitePermissionsLoaded() {
  if (!persistedSitePermissions) {
    persistedSitePermissions = loadPersistedSitePermissions();
  }
  return persistedSitePermissions;
}

function getPermissionsOverridesMap(isIncognito) {
  return isIncognito
    ? incognitoPermissionOverrides
    : ensureSitePermissionsLoaded().overrides;
}

function getEffectiveSitePermission(origin, rawPermission, isIncognito) {
  const perm = normalizePermissionKey(rawPermission);
  const state = ensureSitePermissionsLoaded();
  const overrides = getPermissionsOverridesMap(isIncognito);
  const explicit = origin ? overrides.get(`${origin}|${perm}`) : undefined;
  if (explicit === 'allow' || explicit === 'block') {
    return explicit;
  }
  return state.defaults[perm] ?? DEFAULT_PERMISSION_DECISIONS[perm] ?? 'ask';
}

function serializeSitePermissionsSnapshot() {
  const state = ensureSitePermissionsLoaded();
  return {
    defaults: { ...state.defaults },
    overrides: Object.fromEntries(state.overrides.entries()),
  };
}

function persistSitePermissionsToDisk() {
  if (!persistedSitePermissions) return;
  try {
    const payload = serializeSitePermissionsSnapshot();
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    fs.writeFileSync(sitePermissionsPath(), JSON.stringify(payload, null, 2));
    broadcastUiEvent('browser:site-permissions-changed', payload);
  } catch {}
}

function queueOmniboxPermissionPrompt({
  hostWin,
  guestId,
  origin,
  permission,
  isIncognito,
  blockedPopupUrl,
  onDecision,
}) {
  if (!hostWin || hostWin.isDestroyed()) {
    onDecision(false);
    return;
  }
  const perm = normalizePermissionKey(permission);
  const cacheKey = `${origin}|${perm}`;

  for (const existing of pendingPermissionRequests.values()) {
    if (existing.guestId === guestId && existing.cacheKey === cacheKey) {
      existing.callbacks.push(onDecision);
      if (blockedPopupUrl && !existing.blockedPopupUrl) {
        existing.blockedPopupUrl = blockedPopupUrl;
      }
      return;
    }
  }

  const reqId = `perm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const timer = setTimeout(() => {
    const expired = pendingPermissionRequests.get(reqId);
    if (!expired) return;
    pendingPermissionRequests.delete(reqId);
    for (const cb of expired.callbacks) {
      try {
        cb(false);
      } catch {}
    }
    sendToWindow(hostWin, 'browser:permission-dismissed', { id: reqId });
  }, 60000);

  pendingPermissionRequests.set(reqId, {
    id: reqId,
    guestId,
    origin,
    permission: perm,
    cacheKey,
    isIncognito,
    hostWin,
    blockedPopupUrl: blockedPopupUrl || undefined,
    callbacks: [onDecision],
    timer,
  });

  sendToWindow(hostWin, 'browser:permission-request', {
    id: reqId,
    guestId,
    origin,
    permission: perm,
    blockedPopupUrl: blockedPopupUrl || undefined,
  });
}

function toManagementExtensionInfo(ext) {
  return {
    id: ext.id,
    name: ext.name,
    shortName: ext.name,
    description: ext.description || '',
    version: ext.version || '1.0',
    enabled: Boolean(ext.enabled),
    mayDisable: true,
    mayEnable: true,
    isApp: false,
    type: 'extension',
    installType: ext.source === 'unpacked' ? 'development' : 'normal',
    homepageUrl: '',
    updateUrl: '',
    offlineEnabled: true,
    optionsUrl: '',
    permissions: [],
    hostPermissions: [],
  };
}

function downloadsDir() {
  if (process.env.XDG_DOWNLOAD_DIR && process.env.XDG_DOWNLOAD_DIR.trim()) {
    return process.env.XDG_DOWNLOAD_DIR.trim();
  }
  return path.join(os.homedir(), 'Downloads');
}

/** Strips `view-source:` so block checks always inspect the real target URL. */
function unwrapViewSource(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  return /^view-source:/i.test(trimmed) ? trimmed.slice(12) : trimmed;
}

function isAllowedTabScheme(rawUrl) {
  const inner = unwrapViewSource(rawUrl);
  return (
    inner.startsWith('http://') ||
    inner.startsWith('https://') ||
    inner.startsWith('file://') ||
    inner.startsWith('chrome-extension://') ||
    inner.startsWith('about:')
  );
}

async function checkUrlBlocked(urlStr) {
  const inner = unwrapViewSource(urlStr);
  if (!inner.startsWith('http://') && !inner.startsWith('https://')) {
    return false;
  }
  try {
    const resp = await daemon.dispatch({ op: 'check_url', url: inner });
    return Boolean(resp.blocked);
  } catch {
    return false;
  }
}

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

const guestContentsById = new Map();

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
      backgroundThrottling: false,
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
  win.on('enter-full-screen', () => {
    sendToWindow(win, 'browser:fullscreen', { fullscreen: true });
  });
  win.on('leave-full-screen', () => {
    sendToWindow(win, 'browser:fullscreen', { fullscreen: false });
  });
  if (process.platform === 'linux') {
    win.on('maximize', () => {
      try {
        const wa = screen.getDisplayMatching(win.getBounds()).workArea;
        const b = win.getBounds();
        // Guard X11/XWayland frameless windows that span full monitor height (covering the Linux
        // top panel); native Wayland already constrains b.height <= wa.height.
        if (wa.height > 0 && b.height > wa.height) {
          win.unmaximize();
          win.setBounds(wa);
          win.__tstWorkAreaMaximized = true;
        }
      } catch {}
    });
  }
  win.on('closed', () => {
    browserWindows.delete(win);
    if (extensionManager?.activePopup?.hostWin === win) {
      extensionManager.closePopup();
    }
    for (const [guestId, entry] of dockedDevToolsByGuestId.entries()) {
      if (entry.hostWin === win) {
        closeDockedDevTools(guestId, false);
      }
    }
  });

  win.webContents.on(
    'will-attach-webview',
    (_event, webPreferences, params) => {
      delete webPreferences.preloadURL;
      const isExtPage = String(params.src || '').startsWith(
        'chrome-extension://',
      );
      webPreferences.preload = path.join(
        __dirname,
        isExtPage ? 'extension_preload.cjs' : 'tab_preload.cjs',
      );
      webPreferences.nodeIntegration = false;
      webPreferences.contextIsolation = !isExtPage;
      webPreferences.sandbox = !isExtPage;
      webPreferences.backgroundThrottling = false;
      params.partition =
        params.partition === INCOGNITO_PARTITION
          ? INCOGNITO_PARTITION
          : WEBVIEW_PARTITION;
    },
  );

  const baseUrl =
    isDev && process.env.TST_DEV_URL
      ? process.env.TST_DEV_URL
      : 'app://bundle/index.html';
  const entry = new URL(baseUrl);
  if (freshWindow) {
    entry.searchParams.set('freshWindow', '1');
  }
  if (initialUrl) {
    entry.searchParams.set('initialUrl', String(initialUrl));
  }
  await win.loadURL(entry.toString());
  return win;
}

async function configurePartitionSession(
  partitionName,
  { isIncognito = false, proxyUrl = null } = {},
) {
  const partSession = session.fromPartition(partitionName);
  partSession.setUserAgent(CLEAN_CHROME_UA);

  // Authoritative async main-frame blocker: unlike `will-navigate` (where `preventDefault()`
  // cannot be called after an `await`), `onBeforeRequest` genuinely suspends and cancels
  // blocked navigations/redirects before any network request leaves Chromium.
  partSession.webRequest.onBeforeRequest(
    { urls: ['http://*/*', 'https://*/*'] },
    (details, callback) => {
      if (details.resourceType !== 'mainFrame') {
        callback({});
        return;
      }
      checkUrlBlocked(details.url)
        .then((blocked) => callback(blocked ? { cancel: true } : {}))
        .catch(() => callback({}));
    },
  );

  // Normalize Sec-CH-UA client hints so Chrome Web Store & Google services recognize Chrome.
  partSession.webRequest.onBeforeSendHeaders((details, callback) => {
    const requestHeaders = { ...details.requestHeaders };
    for (const key of Object.keys(requestHeaders)) {
      const lower = key.toLowerCase();
      if (lower === 'sec-ch-ua') {
        requestHeaders[key] = CLEAN_SEC_CH_UA;
      } else if (lower === 'sec-ch-ua-full-version-list') {
        requestHeaders[key] = CLEAN_SEC_CH_UA_FULL;
      }
    }
    if (!requestHeaders['Sec-CH-UA'] && !requestHeaders['sec-ch-ua']) {
      requestHeaders['Sec-CH-UA'] = CLEAN_SEC_CH_UA;
    }
    callback({ requestHeaders });
  });

  // Multilingual Chrome spellchecker (French + English).
  try {
    partSession.setSpellCheckerEnabled(true);
    partSession.setSpellCheckerLanguages(['fr', 'en-US']);
  } catch {}

  if (proxyUrl) {
    await partSession.setProxy({
      proxyRules: proxyUrl,
      proxyBypassRules: 'localhost,127.0.0.1,::1',
    });
  }

  // Screen & window sharing (`navigator.mediaDevices.getDisplayMedia`) for Meet / Discord / Teams.
  partSession.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
      });
      if (sources.length === 0) {
        callback({});
        return;
      }
      if (sources.length === 1) {
        callback({ video: sources[0], audio: 'loopback' });
        return;
      }
      const hostWin = ownerWindowFor(request.frame?.top);
      let resolved = false;
      const pick = (source) => {
        if (resolved) return;
        resolved = true;
        callback(source ? { video: source, audio: 'loopback' } : {});
      };
      const menu = Menu.buildFromTemplate([
        ...sources.slice(0, 12).map((src) => ({
          label: src.name.length > 52 ? `${src.name.slice(0, 52)}…` : src.name,
          click: () => pick(src),
        })),
        { type: 'separator' },
        { label: 'Cancel screen share', click: () => pick(null) },
      ]);
      menu.once('menu-will-close', () => {
        setTimeout(() => pick(null), 120);
      });
      menu.popup(hostWin ? { window: hostWin } : {});
    } catch {
      callback({});
    }
  });

  // Universal Web Permissions — auto-allows standard non-intrusive web capabilities (including
  // Widevine DRM `mediaKeySystem` & screen wake lock) and routes ALL present and future
  // user-gated permissions through the non-blocking Chrome Omnibox permission chip.
  const autoAllowedPermissions = new Set([
    'fullscreen',
    'clipboard-sanitized-write',
    'pointerLock',
    'mediaKeySystem',
    'persistent-storage',
    'screen-wake-lock',
    'wake-lock',
    'background-sync',
    'periodic-background-sync',
    'sensors',
    'speaker-selection',
  ]);

  partSession.setPermissionCheckHandler(
    (_webContents, permission, requestingOrigin) => {
      if (String(requestingOrigin || '').startsWith('chrome-extension://')) {
        return true;
      }
      if (autoAllowedPermissions.has(permission)) {
        return true;
      }
      let origin = '';
      try {
        origin = new URL(requestingOrigin).origin;
      } catch {
        return false;
      }
      return (
        getEffectiveSitePermission(origin, permission, isIncognito) === 'allow'
      );
    },
  );

  partSession.setPermissionRequestHandler(
    (webContents, permission, callback, details) => {
      const reqUrl = details.requestingUrl || webContents?.getURL() || '';
      if (reqUrl.startsWith('chrome-extension://')) {
        callback(true);
        return;
      }
      if (autoAllowedPermissions.has(permission)) {
        callback(true);
        return;
      }
      let origin = '';
      try {
        origin = new URL(reqUrl).origin;
      } catch {
        callback(false);
        return;
      }

      const effective = getEffectiveSitePermission(
        origin,
        permission,
        isIncognito,
      );
      if (effective === 'allow') {
        callback(true);
        return;
      }
      if (effective === 'block') {
        callback(false);
        return;
      }

      queueOmniboxPermissionPrompt({
        hostWin: ownerWindowFor(webContents),
        guestId: webContents?.id ?? 0,
        origin,
        permission,
        isIncognito,
        onDecision: callback,
      });
    },
  );

  partSession.on('will-download', (_event, item) => {
    const dir = downloadsDir();
    fs.mkdirSync(dir, { recursive: true });
    const fileName = item.getFilename() || 'download';
    if (!askWhereToSave) {
      item.setSavePath(path.join(dir, fileName));
    }
    const urlStr = item.getURL();
    const dlId = `dl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    activeDownloads.set(dlId, item);

    if (!isIncognito) {
      void daemon
        .dispatch({
          op: 'add_download',
          url: urlStr,
          name: fileName,
        })
        .catch(() => {});
    }
    broadcastUiEvent('browser:download', { url: urlStr, name: fileName });

    let lastEmitMs = 0;
    const emitProgress = (stateOverride = null) => {
      const savePath = item.getSavePath() || path.join(dir, fileName);
      broadcastUiEvent('browser:download-progress', {
        id: dlId,
        url: urlStr,
        name: path.basename(savePath) || fileName,
        receivedBytes: item.getReceivedBytes(),
        totalBytes: item.getTotalBytes(),
        state: stateOverride || item.getState(),
        paused: item.isPaused(),
        savePath,
      });
    };

    emitProgress('progressing');
    item.on('updated', (_ev, state) => {
      const now = Date.now();
      if (now - lastEmitMs >= 180 || item.isPaused()) {
        lastEmitMs = now;
        emitProgress(state);
      }
    });
    item.once('done', (_ev, state) => {
      activeDownloads.delete(dlId);
      emitProgress(state);
    });
  });

  return partSession;
}

async function configureBrowserSession() {
  let proxyUrl = null;
  for (const sock of systemCandidateSockets()) {
    const resp = await probeSocketOnce(sock, { op: 'get_proxy_info' }, 600);
    if (resp && resp.status === 'proxy_info' && resp.proxy_url) {
      proxyUrl = resp.proxy_url;
      break;
    }
  }

  const [browserSession] = await Promise.all([
    configurePartitionSession(WEBVIEW_PARTITION, {
      isIncognito: false,
      proxyUrl,
    }),
    configurePartitionSession(INCOGNITO_PARTITION, {
      isIncognito: true,
      proxyUrl,
    }),
  ]);

  extensionManager = new ExtensionManager({
    userDataDir: app.getPath('userData'),
    checkUrlBlocked,
    onOpenTab: (win, url) => sendToWindow(win, 'browser:new-tab', { url }),
    onChanged: (extensions) =>
      broadcastUiEvent('browser:extensions-changed', { extensions }),
  });
  await extensionManager.init(browserSession);
}

async function saveGuestPageAs(contents) {
  const hostWin = ownerWindowFor(contents);
  const rawTitle = (contents.getTitle() || 'webpage')
    .replace(/[/\\?%*:|"<>]/g, '-')
    .trim();
  const { canceled, filePath } = await dialog.showSaveDialog(
    hostWin ?? undefined,
    {
      title: 'Save page as',
      defaultPath: path.join(downloadsDir(), `${rawTitle || 'webpage'}.html`),
      filters: [
        { name: 'Webpage, Complete', extensions: ['html', 'htm'] },
        { name: 'Webpage, Single File', extensions: ['mhtml'] },
      ],
    },
  );
  if (canceled || !filePath) return false;
  const saveType = filePath.toLowerCase().endsWith('.mhtml')
    ? 'MHTML'
    : 'HTMLComplete';
  await contents.savePage(filePath, saveType);
  return true;
}

/** Closes and detaches the docked split-pane DevTools `WebContentsView` for `guestId`. */
function closeDockedDevTools(guestId, notifyUi = true) {
  const entry = dockedDevToolsByGuestId.get(guestId);
  if (!entry) return;
  dockedDevToolsByGuestId.delete(guestId);

  try {
    if (entry.guest && !entry.guest.isDestroyed() && entry.guest.isDevToolsOpened()) {
      entry.guest.closeDevTools();
    }
  } catch {}
  try {
    if (entry.hostWin && !entry.hostWin.isDestroyed()) {
      entry.hostWin.contentView.removeChildView(entry.dtView);
    }
  } catch {}
  try {
    if (!entry.dtView.webContents.isDestroyed()) {
      entry.dtView.webContents.close();
    }
  } catch {}

  if (notifyUi && entry.hostWin && !entry.hostWin.isDestroyed()) {
    sendToWindow(entry.hostWin, 'browser:devtools-state', {
      guestId,
      open: false,
    });
  }
}

/** Opens (or toggles) authentic Chrome docked split-pane DevTools inside the active window. */
function openOrToggleDockedDevTools(
  guest,
  { mode = 'toggle', x, y } = {},
) {
  if (!guest || guest.isDestroyed()) return false;
  const hostWin = ownerWindowFor(guest);
  if (!hostWin) return false;

  let entry = dockedDevToolsByGuestId.get(guest.id);
  if (entry && mode === 'toggle') {
    closeDockedDevTools(guest.id, true);
    return false;
  }

  if (!entry) {
    const dtView = new WebContentsView({
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    const winBounds = hostWin.getContentBounds();
    const initWidth = Math.min(480, Math.max(280, Math.floor(winBounds.width * 0.4)));
    hostWin.contentView.addChildView(dtView);
    dtView.setBounds({
      x: Math.max(0, winBounds.width - initWidth),
      y: 112,
      width: initWidth,
      height: Math.max(120, winBounds.height - 112),
    });
    dtView.setVisible(true);

    // Allow closing DevTools via F12 / Ctrl+Shift+I or toggling Device Toolbar via Ctrl+Shift+M inside DevTools.
    dtView.webContents.on('before-input-event', (ev, input) => {
      if (input.type !== 'keyDown') return;
      const ctrl = input.control || input.meta;
      const key = String(input.key || '').toLowerCase();
      if (
        input.key === 'F12' ||
        (ctrl && input.shift && (key === 'i' || key === 'j'))
      ) {
        ev.preventDefault();
        closeDockedDevTools(guest.id, true);
      } else if (ctrl && input.shift && key === 'm') {
        ev.preventDefault();
        sendToWindow(hostWin, 'browser:shortcut', {
          key: 'M',
          ctrl: true,
          shift: true,
          alt: false,
        });
      }
    });

    guest.setDevToolsWebContents(dtView.webContents);
    entry = { guestId: guest.id, guest, hostWin, dtView };
    dockedDevToolsByGuestId.set(guest.id, entry);

    guest.once('devtools-closed', () => {
      closeDockedDevTools(guest.id, true);
    });
    guest.openDevTools({ activate: true });
  }

  if (Number.isFinite(x) && Number.isFinite(y)) {
    guest.inspectElement(Math.round(x), Math.round(y));
  }

  sendToWindow(hostWin, 'browser:devtools-state', {
    guestId: guest.id,
    open: true,
  });
  return true;
}

function attachGuestWebContentsHandlers() {
  app.on('certificate-error', (event, webContents, url, _error, _cert, callback) => {
    try {
      const parsed = new URL(url);
      if (allowedInsecureHosts.has(parsed.host)) {
        event.preventDefault();
        callback(true);
        return;
      }
      sendToWindow(ownerWindowFor(webContents), 'browser:ssl-error', {
        guestId: webContents.id,
        url,
        host: parsed.host,
      });
    } catch {}
    callback(false);
  });

  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() !== 'webview') {
      return;
    }
    guestContentsById.set(contents.id, contents);
    const dismissPendingPermissionsForGuest = () => {
      for (const [reqId, pending] of pendingPermissionRequests.entries()) {
        if (pending.guestId === contents.id) {
          clearTimeout(pending.timer);
          pendingPermissionRequests.delete(reqId);
          for (const cb of pending.callbacks) {
            try {
              cb(false);
            } catch {}
          }
          sendToWindow(pending.hostWin, 'browser:permission-dismissed', {
            id: reqId,
          });
        }
      }
    };
    contents.on('did-navigate', dismissPendingPermissionsForGuest);
    contents.once('destroyed', () => {
      dismissPendingPermissionsForGuest();
      closeDockedDevTools(contents.id, false);
      guestContentsById.delete(contents.id);
    });

    const guardNavigation = (navEvent, targetUrl) => {
      if (
        targetUrl.startsWith('mailto:') ||
        targetUrl.startsWith('tel:')
      ) {
        navEvent.preventDefault();
        void shell.openExternal(targetUrl);
        return;
      }
      if (!isAllowedTabScheme(targetUrl)) {
        navEvent.preventDefault();
        return;
      }
      // Defense-in-depth alongside `webRequest.onBeforeRequest`: stop late if needed.
      void checkUrlBlocked(targetUrl).then((blocked) => {
        if (blocked && !contents.isDestroyed()) {
          try {
            contents.stop();
          } catch {}
        }
      });
    };

    contents.on('will-navigate', (ev, url) => {
      guardNavigation(ev, url);
    });
    contents.on('will-redirect', (ev, url) => {
      guardNavigation(ev, url);
    });

    contents.on('enter-html-full-screen', () => {
      sendToWindow(ownerWindowFor(contents), 'browser:fullscreen', {
        fullscreen: true,
      });
    });
    contents.on('leave-html-full-screen', () => {
      sendToWindow(ownerWindowFor(contents), 'browser:fullscreen', {
        fullscreen: false,
      });
    });

    // Forward global Chrome shortcuts when focus is inside the active webpage.
    contents.on('before-input-event', (ev, input) => {
      if (input.type !== 'keyDown') return;
      const ctrl = input.control || input.meta;
      const key = String(input.key || '').toLowerCase();
      if (
        input.key === 'F12' ||
        (ctrl && input.shift && (key === 'i' || key === 'j' || key === 'c'))
      ) {
        ev.preventDefault();
        openOrToggleDockedDevTools(contents, { mode: 'toggle' });
        return;
      }
      if (ctrl && input.shift && key === 'r') {
        ev.preventDefault();
        contents.reloadIgnoringCache();
        return;
      }
      if (
        (ctrl &&
          !input.alt &&
          [
            't',
            'w',
            'n',
            'l',
            'h',
            'j',
            'd',
            'f',
            'r',
            'u',
            'p',
            's',
            'm',
            'tab',
          ].includes(key)) ||
        (ctrl && !input.shift && !input.alt && /^[1-9]$/.test(input.key)) ||
        (ctrl && input.shift && ['b', 'o', 'm', 't', 'n'].includes(key)) ||
        input.key === 'F5' ||
        input.key === 'F11'
      ) {
        ev.preventDefault();
        sendToWindow(ownerWindowFor(contents), 'browser:shortcut', {
          key: input.key,
          ctrl,
          shift: Boolean(input.shift),
          alt: Boolean(input.alt),
        });
      }
    });

    const isIncognitoGuest =
      contents.session === session.fromPartition(INCOGNITO_PARTITION);

    contents.setWindowOpenHandler((details) => {
      const url = String(details.url || '').trim();
      const features = String(details.features || '');
      const hostWin = ownerWindowFor(contents);

      if (url.startsWith('mailto:') || url.startsWith('tel:')) {
        void shell.openExternal(url);
        return { action: 'deny' };
      }
      if (url && url !== 'about:blank' && !isAllowedTabScheme(url)) {
        return { action: 'deny' };
      }

      let openerOrigin = '';
      try {
        openerOrigin = new URL(contents.getURL()).origin;
      } catch {}

      const popupDecision = getEffectiveSitePermission(
        openerOrigin,
        'popups',
        isIncognitoGuest,
      );
      if (popupDecision === 'block') {
        queueOmniboxPermissionPrompt({
          hostWin,
          guestId: contents.id,
          origin: openerOrigin || 'https://unknown',
          permission: 'popups',
          isIncognito: isIncognitoGuest,
          blockedPopupUrl:
            url && !url.startsWith('about:') ? url : undefined,
          onDecision: () => {},
        });
        return { action: 'deny' };
      }

      // Standard `<a target="_blank">` links include `noopener` and expect `null` return value:
      // route them straight into a clean browser tab with zero intermediate window.
      const isNoOpenerLink =
        /\bnoopener\b/i.test(features) &&
        details.disposition !== 'new-window' &&
        url &&
        !url.startsWith('about:');
      if (isNoOpenerLink) {
        sendToWindow(hostWin, 'browser:new-tab', { url });
        return { action: 'deny' };
      }

      // JavaScript `const w = window.open(...)` (including `about:blank` + async `w.location = ...`
      // platform redirectors and OAuth `window.opener.postMessage` flows):
      // return `{ action: 'allow' }` so `w` is a real non-null WindowProxy and never triggers
      // "Please allow popups so that we can redirect you to your desired platform".
      const isExplicitPopup =
        /(width|height|left|top|popup)\s*=/i.test(features) ||
        details.disposition === 'new-window';
      const wMatch = features.match(/width\s*=\s*(\d+)/i);
      const hMatch = features.match(/height\s*=\s*(\d+)/i);
      const width = wMatch
        ? Math.min(1180, Math.max(360, Number(wMatch[1])))
        : 520;
      const height = hMatch
        ? Math.min(900, Math.max(340, Number(hMatch[1])))
        : 660;

      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width,
          height,
          show: isExplicitPopup,
          frame: true,
          autoHideMenuBar: true,
          parent: isExplicitPopup ? (hostWin ?? undefined) : undefined,
          title: 'TSTFAASAOPWSW',
          icon: path.resolve(__dirname, '../build/icon.png'),
          webPreferences: {
            preload: path.join(__dirname, 'tab_preload.cjs'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      };
    });

    contents.on('did-create-window', (childWin, createDetails) => {
      const hostWin = ownerWindowFor(contents);
      const features = String(createDetails.options?.webPreferences ? '' : '');
      const isExplicitPopup = childWin.isVisible();
      let promotedToTab = false;

      const isOAuthLikeUrl = (u) =>
        /oauth|authorize|signin|sign-in|login|\/auth\/|checkout|paypal|stripe|accounts\.google\.com/i.test(
          u,
        );

      const guardOrPromoteChildUrl = (navEvent, targetUrl) => {
        if (!targetUrl || targetUrl.startsWith('about:')) return;
        if (targetUrl.startsWith('mailto:') || targetUrl.startsWith('tel:')) {
          navEvent?.preventDefault();
          void shell.openExternal(targetUrl);
          if (!childWin.isDestroyed()) childWin.destroy();
          return;
        }
        if (!isAllowedTabScheme(targetUrl)) {
          navEvent?.preventDefault();
          return;
        }
        // Perform synchronous `preventDefault()` BEFORE any `await` when promoting a
        // hidden non-OAuth popup to a normal tab so Electron actually cancels the child load.
        if (!isExplicitPopup && !promotedToTab && !isOAuthLikeUrl(targetUrl)) {
          promotedToTab = true;
          navEvent?.preventDefault();
          void checkUrlBlocked(targetUrl).then((blocked) => {
            if (!blocked) {
              sendToWindow(hostWin, 'browser:new-tab', { url: targetUrl });
            }
            if (!childWin.isDestroyed()) childWin.destroy();
          });
          return;
        }
        void checkUrlBlocked(targetUrl).then((blocked) => {
          if (blocked) {
            if (!childWin.isDestroyed()) childWin.destroy();
            return;
          }
          if (!isExplicitPopup && !promotedToTab && isOAuthLikeUrl(targetUrl)) {
            if (!childWin.isDestroyed()) {
              childWin.show();
              childWin.focus();
            }
          }
        });
      };

      childWin.webContents.on('will-navigate', (ev, navUrl) => {
        guardOrPromoteChildUrl(ev, navUrl);
      });
      childWin.webContents.on('will-redirect', (ev, navUrl) => {
        guardOrPromoteChildUrl(ev, navUrl);
      });
      childWin.webContents.setWindowOpenHandler(({ url: nestedUrl }) => {
        if (nestedUrl && !nestedUrl.startsWith('about:') && isAllowedTabScheme(nestedUrl)) {
          sendToWindow(hostWin, 'browser:new-tab', { url: nestedUrl });
        }
        return { action: 'deny' };
      });

      const initialTarget = String(createDetails.url || '').trim();
      if (initialTarget && !initialTarget.startsWith('about:')) {
        setTimeout(() => {
          void guardOrPromoteChildUrl(null, initialTarget);
        }, 60);
      } else if (!isExplicitPopup) {
        // Safety cleanup if a hidden `about:blank` window is never navigated by the page.
        const orphanTimer = setTimeout(() => {
          if (!childWin.isDestroyed() && !childWin.isVisible()) {
            childWin.destroy();
          }
        }, 15000);
        childWin.once('closed', () => clearTimeout(orphanTimer));
      }
      void features;
    });

    // Authentic Google Chrome right-click context menu (Spellcheck, Links, Images, Page Source, Inspect).
    contents.on('context-menu', (_ev, params) => {
      const hostWin = ownerWindowFor(contents);
      const template = [];

      if (params.misspelledWord) {
        if (params.dictionarySuggestions.length > 0) {
          for (const suggestion of params.dictionarySuggestions.slice(0, 5)) {
            template.push({
              label: suggestion,
              click: () => contents.replaceMisspelling(suggestion),
            });
          }
        } else {
          template.push({ label: 'No spelling suggestions', enabled: false });
        }
        template.push(
          {
            label: 'Add to dictionary',
            click: () =>
              contents.session.addWordToSpellCheckerDictionary(
                params.misspelledWord,
              ),
          },
          { type: 'separator' },
        );
      }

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
            label: 'Save image as…',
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
          { role: 'pasteAndMatchStyle', label: 'Paste as plain text' },
          { role: 'selectAll' },
        );
      } else if (params.selectionText && params.selectionText.trim()) {
        const text = params.selectionText.trim();
        const preview = text.length > 28 ? `${text.slice(0, 28)}…` : text;
        const engine =
          SEARCH_ENGINE_URLS[activeSearchEngine] || SEARCH_ENGINE_URLS.google;
        template.push(
          { role: 'copy' },
          {
            label: `Search ${engine.label} for “${preview}”`,
            click: () =>
              sendToWindow(hostWin, 'browser:new-tab', {
                url: `${engine.prefix}${encodeURIComponent(text)}`,
              }),
          },
          { type: 'separator' },
        );
      }

      if (!params.isEditable) {
        const currentUrl = contents.getURL();
        const canViewSource =
          currentUrl.startsWith('http://') || currentUrl.startsWith('https://');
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
          { type: 'separator' },
          {
            label: 'Save as…',
            enabled: canViewSource,
            click: () => void saveGuestPageAs(contents),
          },
          {
            label: 'Print…',
            click: () => contents.print(),
          },
          { type: 'separator' },
          {
            label: 'View page source',
            enabled: canViewSource,
            click: () =>
              sendToWindow(hostWin, 'browser:new-tab', {
                url: `view-source:${currentUrl}`,
              }),
          },
        );
      }

      template.push(
        { type: 'separator' },
        {
          label: 'Inspect',
          click: () =>
            openOrToggleDockedDevTools(contents, {
              mode: 'inspect',
              x: params.x,
              y: params.y,
            }),
        },
      );

      if (template.length > 0 && hostWin) {
        Menu.buildFromTemplate(template).popup({ window: hostWin });
      }
    });
  });
}

async function buildHostInfo() {
  const [{ mode }, meta] = await Promise.all([
    daemon.resolveActiveSocket(false),
    daemon.dispatch({ op: 'get_desktop_meta' }),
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
    devSystemDaemon: isDev && daemon.devUseSystemDaemon,
    enforcementActive: mode === 'daemon' || isDev,
    enforcementSummary: summary,
    webviewPartition: WEBVIEW_PARTITION,
  };
}

function registerIpcHandlers() {
  ipcMain.on('tst:sync-cosmetic-script', (event) => {
    event.returnValue = daemon.cachedCosmeticScript;
  });

  // Single unified Core RPC channel replacing 30 repetitive per-op IPC handlers.
  ipcMain.handle('tst:rpc', async (_e, { req, updatesCosmetics = false }) => {
    if (req?.op === 'check_url' && typeof req.url === 'string') {
      return {
        status: 'url_check',
        blocked: await checkUrlBlocked(req.url),
      };
    }
    const resp = await daemon.dispatch(req);
    if (
      updatesCosmetics ||
      (resp.newly_hidden_elements && resp.newly_hidden_elements.length > 0)
    ) {
      await daemon.refreshCosmeticScriptCache();
      if (updatesCosmetics) {
        broadcastUiEvent('browser:cosmetics-updated', undefined);
      }
    }
    if (
      req?.op === 'get_meta' &&
      isDev &&
      daemon.devUseSystemDaemon &&
      resp.status === 'meta'
    ) {
      return { ...resp, delay_choices: [0] };
    }
    return resp;
  });

  ipcMain.handle('tst:get_host_info', () => buildHostInfo());

  ipcMain.handle('tst:get_installed_apps', async () => {
    const meta = await daemon.dispatch({ op: 'get_desktop_meta' });
    return buildMergedInstalledApps(meta.installed_apps || []);
  });

  ipcMain.handle('tst:import_blocklist_url', async (_e, { name, url }) => {
    const trimmed = String(url ?? '').trim();
    if (!trimmed.startsWith('https://') && !trimmed.startsWith('http://')) {
      throw new Error('URL must start with http:// or https://');
    }
    const rawText = await fetchUrlText(trimmed, 20000);
    const resp = await daemon.dispatch({
      op: 'import_blocklist_text',
      name: String(name ?? '').trim() || 'Imported list',
      source_url: trimmed,
      raw_text: rawText,
    });
    return resp.snapshot;
  });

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

  const getInstalledDebVersion = () =>
    new Promise((resolve) => {
      execFile(
        'dpkg-query',
        ['-W', '-f=${Version}', 'tstfaasaopwsw'],
        { timeout: 2000 },
        (err, stdout) => {
          if (err) {
            resolve(null);
            return;
          }
          const ver = String(stdout || '').trim();
          resolve(ver || null);
        },
      );
    });

  let debInstallWatchTimer = null;
  const watchDebInstallCompletion = () => {
    if (debInstallWatchTimer) {
      clearInterval(debInstallWatchTimer);
      debInstallWatchTimer = null;
    }
    let attempts = 0;
    debInstallWatchTimer = setInterval(async () => {
      attempts += 1;
      if (attempts > 80) {
        clearInterval(debInstallWatchTimer);
        debInstallWatchTimer = null;
        return;
      }
      const installedVer = await getInstalledDebVersion();
      if (installedVer && installedVer !== APP_VERSION) {
        clearInterval(debInstallWatchTimer);
        debInstallWatchTimer = null;
        broadcastUiEvent('browser:update-status', {
          status: `Updated to v${installedVer} — restart app to apply`,
        });
      }
    }, 3000);
  };

  ipcMain.handle('tst:check_for_updates', async () => {
    const { mode } = await daemon.resolveActiveSocket(false);
    if (mode === 'daemon') {
      const installedVer = await getInstalledDebVersion();
      if (installedVer && installedVer !== APP_VERSION) {
        return `Updated to v${installedVer} — restart app to apply`;
      }
    }
    const op = mode === 'daemon' ? 'check_update' : 'check_standalone_update';
    const resp = await daemon.dispatch({ op }, 25_000);
    const o = resp.outcome;
    if (o.kind === 'up_to_date') {
      if (o.current_version && o.current_version !== APP_VERSION) {
        return `Updated to v${o.current_version} — restart app to apply`;
      }
      return `Up to date (v${o.current_version})`;
    }
    if (o.kind === 'installing') {
      watchDebInstallCompletion();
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

  ipcMain.handle('tst:restart_app', async () => {
    await Promise.resolve(cloudManager?.shutdown()).catch(() => {});
    daemon.shutdown();
    const relaunchOpts = process.env.APPIMAGE
      ? { execPath: process.env.APPIMAGE }
      : {};
    app.relaunch(relaunchOpts);
    app.exit(0);
  });

  ipcMain.handle('tst:open_downloads_folder', async () => {
    const dir = downloadsDir();
    fs.mkdirSync(dir, { recursive: true });
    await shell.openPath(dir);
  });

  ipcMain.handle('tst:copy_text', (_e, { text }) => {
    clipboard.writeText(String(text ?? ''));
  });

  ipcMain.handle('tst:read_clipboard_text', () => clipboard.readText());

  ipcMain.handle('tst:clear_site_data', async (_e, { url }) => {
    const inner = unwrapViewSource(url);
    const origin = new URL(inner).origin;
    const browserSession = session.fromPartition(WEBVIEW_PARTITION);
    await browserSession.clearStorageData({ origin });
    const permStore = getPermissionsOverridesMap(false);
    for (const key of [...permStore.keys()]) {
      if (key.startsWith(`${origin}|`)) {
        permStore.delete(key);
      }
    }
    persistSitePermissionsToDisk();
  });

  ipcMain.handle('tst:clear_incognito_data', async () => {
    incognitoPermissionOverrides.clear();
    const incSession = session.fromPartition(INCOGNITO_PARTITION);
    await Promise.all([
      incSession.clearStorageData(),
      incSession.clearCache(),
      incSession.clearAuthCache(),
    ]);
  });

  ipcMain.handle('tst:resolve_permission', (_e, { id, decision }) => {
    const pending = pendingPermissionRequests.get(String(id ?? ''));
    if (!pending) return false;
    clearTimeout(pending.timer);
    pendingPermissionRequests.delete(pending.id);

    const granted = decision === 'allow';
    if (decision === 'allow' || decision === 'block') {
      const store = getPermissionsOverridesMap(pending.isIncognito);
      store.set(pending.cacheKey, decision);
      if (!pending.isIncognito) {
        persistSitePermissionsToDisk();
      }
    }
    if (granted && pending.blockedPopupUrl && pending.hostWin) {
      sendToWindow(pending.hostWin, 'browser:new-tab', {
        url: pending.blockedPopupUrl,
      });
    }
    for (const cb of pending.callbacks) {
      try {
        cb(granted);
      } catch {}
    }
    return true;
  });

  ipcMain.handle('tst:get_site_permissions', () =>
    serializeSitePermissionsSnapshot(),
  );

  ipcMain.handle(
    'tst:set_site_permission',
    (_e, { origin, permission, setting } = {}) => {
      const cleanOrigin = String(origin || '').trim();
      const perm = normalizePermissionKey(permission);
      const state = ensureSitePermissionsLoaded();
      if (cleanOrigin) {
        const key = `${cleanOrigin}|${perm}`;
        if (setting === 'allow' || setting === 'block') {
          state.overrides.set(key, setting);
        } else {
          state.overrides.delete(key);
        }
        persistSitePermissionsToDisk();
      }
      return serializeSitePermissionsSnapshot();
    },
  );

  ipcMain.handle(
    'tst:set_default_permission',
    (_e, { permission, setting } = {}) => {
      const perm = normalizePermissionKey(permission);
      const state = ensureSitePermissionsLoaded();
      if (setting === 'ask' || setting === 'allow' || setting === 'block') {
        state.defaults[perm] = setting;
        persistSitePermissionsToDisk();
      }
      return serializeSitePermissionsSnapshot();
    },
  );

  ipcMain.handle('tst:reset_site_permissions', (_e, { origin } = {}) => {
    const state = ensureSitePermissionsLoaded();
    const cleanOrigin = origin ? String(origin).trim() : '';
    if (cleanOrigin) {
      for (const k of [...state.overrides.keys()]) {
        if (k.startsWith(`${cleanOrigin}|`)) {
          state.overrides.delete(k);
        }
      }
    } else {
      state.overrides.clear();
      state.defaults = { ...DEFAULT_PERMISSION_DECISIONS };
    }
    persistSitePermissionsToDisk();
    return serializeSitePermissionsSnapshot();
  });

  ipcMain.handle('tst:allow_insecure_host', (_e, { host }) => {
    if (host) {
      allowedInsecureHosts.add(String(host));
    }
  });

  ipcMain.handle(
    'tst:set_browser_prefs',
    (_e, { askDownloadPath, searchEngine } = {}) => {
      if (typeof askDownloadPath === 'boolean') {
        askWhereToSave = askDownloadPath;
      }
      if (typeof searchEngine === 'string' && SEARCH_ENGINE_URLS[searchEngine]) {
        activeSearchEngine = searchEngine;
      }
    },
  );

  ipcMain.handle(
    'tst:download_control',
    (_e, { id, action, savePath } = {}) => {
      if (action === 'show' && typeof savePath === 'string' && savePath) {
        if (fs.existsSync(savePath)) {
          shell.showItemInFolder(savePath);
          return true;
        }
        return false;
      }
      const item = activeDownloads.get(String(id ?? ''));
      if (!item) return false;
      if (action === 'pause' && !item.isPaused()) {
        item.pause();
        return true;
      }
      if (action === 'resume' && item.canResume()) {
        item.resume();
        return true;
      }
      if (action === 'cancel') {
        item.cancel();
        return true;
      }
      return false;
    },
  );

  // Chrome Extensions & Chrome Web Store 1-click installation (Desktop PC)
  ipcMain.handle('tst:get_extensions', () =>
    extensionManager ? extensionManager.listExtensions() : [],
  );

  ipcMain.handle('tst:install_webstore_extension', async (_e, { storeId }) => {
    if (!extensionManager) return [];
    const browserSession = session.fromPartition(WEBVIEW_PARTITION);
    return extensionManager.installFromWebStore(storeId, browserSession);
  });

  ipcMain.handle('tst:install_unpacked_extension', async (event) => {
    if (!extensionManager) return [];
    const hostWin = ownerWindowFor(event.sender);
    const browserSession = session.fromPartition(WEBVIEW_PARTITION);
    return extensionManager.installUnpacked(hostWin, browserSession);
  });

  ipcMain.handle('tst:toggle_extension', async (_e, { id, enabled }) => {
    if (!extensionManager) return [];
    const browserSession = session.fromPartition(WEBVIEW_PARTITION);
    return extensionManager.setEnabled(id, Boolean(enabled), browserSession);
  });

  ipcMain.handle('tst:remove_extension', (_e, { id }) => {
    if (!extensionManager) return [];
    const browserSession = session.fromPartition(WEBVIEW_PARTITION);
    return extensionManager.remove(id, browserSession);
  });

  ipcMain.handle(
    'tst:open_extension_popup',
    (event, { id, activeGuestId = null, anchor = null } = {}) => {
      if (!extensionManager) return false;
      const hostWin = ownerWindowFor(event.sender);
      const browserSession = session.fromPartition(WEBVIEW_PARTITION);
      return extensionManager.openPopup(id, hostWin, browserSession, {
        activeGuestId,
        anchor,
      });
    },
  );

  ipcMain.handle('tst:close_extension_popup', () => {
    extensionManager?.closePopup();
  });

  ipcMain.handle('tst:ext-context', () => ({
    activeGuestId: extensionManager?.lastActiveGuestId ?? null,
  }));

  ipcMain.handle(
    'tst:ext-open-tab',
    async (event, { url, active = true, extOrigin = '' } = {}) => {
      let targetUrl = String(url || '').trim();
      if (targetUrl && !/^[a-z][a-z0-9+.-]*:/i.test(targetUrl) && extOrigin) {
        targetUrl = `${extOrigin.replace(/\/+$/, '')}/${targetUrl.replace(/^\/+/, '')}`;
      }
      if (!targetUrl || !isAllowedTabScheme(targetUrl)) {
        return { id: 0, url: '' };
      }
      if (await checkUrlBlocked(targetUrl)) {
        return { id: 0, url: targetUrl };
      }
      const hostWin =
        extensionManager?.activePopup?.hostWin ?? ownerWindowFor(event.sender);
      if (active) {
        extensionManager?.closePopup();
      }
      sendToWindow(hostWin, 'browser:new-tab', { url: targetUrl });
      return { id: Date.now() % 100000, url: targetUrl };
    },
  );

  ipcMain.handle('tst:ext-close-tabs', () => true);

  ipcMain.on('tst:ext-popup-autoresize', (_event, { width, height } = {}) => {
    if (Number.isFinite(width) && Number.isFinite(height)) {
      extensionManager?.resizeActivePopup(width, height);
    }
  });

  // Chrome Web Store `chrome.webstorePrivate` & `chrome.management` RPC (origin-locked)
  ipcMain.handle('tst:cws-rpc', async (event, { op, args } = {}) => {
    const senderUrl = event.senderFrame?.url || event.sender.getURL() || '';
    let trusted = false;
    try {
      const parsed = new URL(senderUrl);
      trusted =
        parsed.protocol === 'https:' &&
        (parsed.hostname === 'chromewebstore.google.com' ||
          (parsed.hostname === 'chrome.google.com' &&
            parsed.pathname.startsWith('/webstore')));
    } catch {}
    if (!trusted || !extensionManager) {
      throw new Error('Unauthorized webstorePrivate caller');
    }

    const browserSession = session.fromPartition(WEBVIEW_PARTITION);
    const hostWin = ownerWindowFor(event.sender);

    if (op === 'getExtensionStatus') {
      const targetId = String(args?.id ?? '').toLowerCase();
      const found = extensionManager
        .listExtensions()
        .find((e) => e.id === targetId);
      if (!found) return 'installable';
      return found.enabled ? 'enabled' : 'disabled';
    }

    if (op === 'beginInstall') {
      const targetId = String(args?.id ?? '').toLowerCase();
      if (!/^[a-p]{32}$/.test(targetId)) {
        return 'invalid_id';
      }
      stagedWebStoreInstalls.add(targetId);
      sendToWindow(hostWin, 'browser:extension-install-status', {
        status: 'Installing extension from Chrome Web Store…',
      });
      return '';
    }

    if (op === 'completeInstall') {
      const targetId = String(args?.id ?? '').toLowerCase();
      stagedWebStoreInstalls.delete(targetId);
      try {
        const list = await extensionManager.installFromWebStore(
          targetId,
          browserSession,
        );
        const added = list.find((e) => e.id === targetId);
        sendToWindow(hostWin, 'browser:extension-install-status', {
          status: added ? `Added "${added.name}"` : 'Extension installed',
        });
        return added ? toManagementExtensionInfo(added) : null;
      } catch (err) {
        const msg = err?.message || 'unknown error';
        sendToWindow(hostWin, 'browser:extension-install-status', {
          status: `Extension install failed: ${msg}`,
        });
        throw new Error(msg);
      }
    }

    if (op === 'getAllExtensions') {
      return extensionManager.listExtensions().map(toManagementExtensionInfo);
    }

    if (op === 'getExtensionInfo') {
      const targetId = String(args?.id ?? '').toLowerCase();
      const found = extensionManager
        .listExtensions()
        .find((e) => e.id === targetId);
      if (!found) throw new Error('Failed to find extension');
      return toManagementExtensionInfo(found);
    }

    if (op === 'setEnabled') {
      const targetId = String(args?.id ?? '').toLowerCase();
      const list = await extensionManager.setEnabled(
        targetId,
        Boolean(args?.enabled),
        browserSession,
      );
      const updated = list.find((e) => e.id === targetId);
      return updated ? toManagementExtensionInfo(updated) : null;
    }

    if (op === 'uninstall') {
      const targetId = String(args?.id ?? '').toLowerCase();
      extensionManager.remove(targetId, browserSession);
      sendToWindow(hostWin, 'browser:extension-install-status', {
        status: 'Extension removed',
      });
      return true;
    }

    return null;
  });

  ipcMain.handle('tst:guest_action', async (event, { guestId, action }) => {
    if (action === 'close-devtools') {
      const idNum = Number(guestId);
      if (idNum && dockedDevToolsByGuestId.has(idNum)) {
        closeDockedDevTools(idNum, true);
      } else {
        const hostWin = ownerWindowFor(event.sender);
        for (const [gid, entry] of dockedDevToolsByGuestId.entries()) {
          if (entry.hostWin === hostWin) {
            closeDockedDevTools(gid, true);
          }
        }
      }
      return true;
    }
    const guest = guestContentsById.get(Number(guestId));
    if (!guest || guest.isDestroyed()) {
      if (action === 'devtools') {
        event.sender.toggleDevTools();
      }
      return false;
    }
    if (action === 'devtools') {
      return openOrToggleDockedDevTools(guest, { mode: 'toggle' });
    }
    if (action === 'print') {
      guest.print();
      return true;
    }
    if (action === 'save') {
      return saveGuestPageAs(guest);
    }
    return false;
  });

  // Zero-latency fire-and-forget bounds update during 120Hz mouse splitter drag.
  ipcMain.on('tst:devtools_fast_resize', (event, { activeGuestId, bounds } = {}) => {
    if (!bounds || bounds.width < 40 || bounds.height < 40) return;
    const entry = dockedDevToolsByGuestId.get(Number(activeGuestId));
    if (!entry || entry.hostWin !== ownerWindowFor(event.sender)) return;
    entry.dtView.setBounds({
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
    });
    if (!entry.dtView.getVisible()) {
      entry.dtView.setVisible(true);
    }
  });

  ipcMain.handle(
    'tst:set_device_emulation',
    (_event, { guestId, enabled, mobile } = {}) => {
      const guest = guestContentsById.get(Number(guestId));
      if (!guest || guest.isDestroyed()) return;
      try {
        const wantMobileUa = Boolean(enabled && mobile);
        const nextUa = wantMobileUa ? MOBILE_EMULATION_UA : CLEAN_CHROME_UA;
        if (guest.getUserAgent() !== nextUa) {
          guest.setUserAgent(nextUa);
          guest.reload();
        }
      } catch {}
    },
  );

  ipcMain.handle(
    'tst:sync_devtools_layout',
    async (event, { activeGuestId, bounds, occluded } = {}) => {
      const hostWin = ownerWindowFor(event.sender);
      if (!hostWin) return null;
      const mySeq = ++devtoolsLayoutSeq;
      let previewDataUrl = null;

      for (const entry of dockedDevToolsByGuestId.values()) {
        if (entry.hostWin !== hostWin) continue;
        const isActive =
          entry.guestId === Number(activeGuestId) &&
          bounds &&
          bounds.width >= 40 &&
          bounds.height >= 40;

        if (!isActive) {
          entry.dtView.setVisible(false);
          continue;
        }

        const cleanBounds = {
          x: Math.round(bounds.x),
          y: Math.round(bounds.y),
          width: Math.round(bounds.width),
          height: Math.round(bounds.height),
        };
        entry.dtView.setBounds(cleanBounds);

        if (occluded) {
          if (entry.dtView.getVisible()) {
            try {
              const snap = await entry.dtView.webContents.capturePage();
              if (mySeq !== devtoolsLayoutSeq) {
                return null;
              }
              if (!snap.isEmpty()) {
                const resized = snap.resize({ width: cleanBounds.width });
                previewDataUrl = resized.toDataURL();
              }
            } catch {}
            if (mySeq === devtoolsLayoutSeq) {
              entry.dtView.setVisible(false);
            }
          }
        } else {
          entry.dtView.setVisible(true);
        }
      }
      return previewDataUrl;
    },
  );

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
    // If window is in OS fullscreen (F11 / HTML5 video), exit fullscreen first so Linux top bar returns.
    if (win.isFullScreen()) {
      win.setFullScreen(false);
      sendToWindow(win, 'browser:fullscreen', { fullscreen: false });
      return false;
    }
    if (win.isMaximized() || win.__tstWorkAreaMaximized) {
      win.__tstWorkAreaMaximized = false;
      if (win.isMaximized()) {
        win.unmaximize();
      } else if (win.__tstNormalBounds) {
        win.setBounds(win.__tstNormalBounds);
      }
      return false;
    }
    win.__tstNormalBounds = win.getBounds();
    win.maximize();
    return true;
  });
  ipcMain.handle('tst:window_toggle_fullscreen', (event) => {
    const win = ownerWindowFor(event.sender);
    if (!win) return false;
    const next = !win.isFullScreen();
    win.setFullScreen(next);
    sendToWindow(win, 'browser:fullscreen', { fullscreen: next });
    return next;
  });
  ipcMain.handle('tst:window_close', (event) =>
    ownerWindowFor(event.sender)?.close(),
  );

  // Cloud Account (Google Sign-In), Cross-Device Activity Telemetry & System Browser Status
  ipcMain.handle('tst:cloud_get_status', () => cloudManager?.getStatus() ?? null);
  ipcMain.handle('tst:cloud_sign_in_google', async (event) => {
    if (!cloudManager) throw new Error('Cloud manager not ready');
    return cloudManager.signInWithGoogle(ownerWindowFor(event.sender));
  });
  ipcMain.handle('tst:cloud_sign_out', async () => {
    if (!cloudManager) return null;
    return cloudManager.signOut();
  });
  ipcMain.handle('tst:cloud_update_prefs', async (_e, patch = {}) => {
    if (!cloudManager) return null;
    return cloudManager.updatePrefs(patch);
  });
  ipcMain.handle('tst:cloud_sync_now', async () => {
    if (!cloudManager) return null;
    return cloudManager.syncNow();
  });
  ipcMain.handle('tst:cloud_get_stats_overview', async (_e, params = {}) => {
    if (!cloudManager) throw new Error('Cloud manager not ready');
    return cloudManager.getStatsOverview(params);
  });
  ipcMain.handle('tst:cloud_accept_terms', async (_e, { version } = {}) => {
    if (!cloudManager) throw new Error('Cloud manager not ready');
    return cloudManager.acceptTerms(version);
  });
  ipcMain.handle('tst:cloud_enable_desktop_focus', async () => {
    if (!cloudManager) throw new Error('Cloud manager not ready');
    return cloudManager.enableDesktopFocusTracking();
  });
  ipcMain.handle('tst:set_default_browser', async () => {
    if (!cloudManager) return false;
    return cloudManager.setAsDefaultBrowser();
  });
  ipcMain.on('tst:report_open_tabs', (_e, payload) => {
    cloudManager?.updateOpenTabs(payload);
  });

  if (isDev) {
    ipcMain.handle('tst:dev_set_system_daemon', async (_e, { enabled }) => {
      await daemon.setDevSystemDaemon(enabled);
      return buildHostInfo();
    });
    ipcMain.handle('tst:dev_fast_forward_pending', async () => {
      if (daemon.devUseSystemDaemon) {
        throw new Error('Switch to Local DEV sandbox to skip pending timers');
      }
      const resp = await daemon.dispatch({ op: 'dev_fast_forward_pending' });
      await daemon.refreshCosmeticScriptCache();
      broadcastUiEvent('browser:cosmetics-updated', undefined);
      return resp.snapshot;
    });
    ipcMain.handle('tst:dev_reset_state', async () => {
      if (daemon.devUseSystemDaemon) {
        throw new Error('Switch to Local DEV sandbox to reset DEV state');
      }
      const resp = await daemon.dispatch({ op: 'dev_reset_state' });
      await daemon.refreshCosmeticScriptCache();
      broadcastUiEvent('browser:cosmetics-updated', undefined);
      return resp.snapshot;
    });
  }
}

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

let cloudManager = null;

if (gotSingleInstanceLock) {
  app.on('second-instance', (_event, argv) => {
    const externalUrl = extractLaunchUrlFromArgv(argv);
    const win = ownerWindowFor(null);
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
      if (externalUrl) {
        sendToWindow(win, 'browser:new-tab', { url: externalUrl });
      }
    } else {
      void createBrowserWindow({
        initialUrl: externalUrl,
        freshWindow: false,
      });
    }
  });

  app.whenReady().then(async () => {
    registerBundleProtocol();
    attachGuestWebContentsHandlers();
    await daemon.refreshCosmeticScriptCache();
    await configureBrowserSession();

    // Instantiate cloudManager BEFORE opening the first BrowserWindow so `tst:cloud_get_status`
    // is immediately available during renderer init (never returns null).
    cloudManager = new DesktopCloudManager({
      daemon,
      appVersion: app.getVersion(),
      webviewPartition: WEBVIEW_PARTITION,
      onStatusChange: (status) => broadcastUiEvent('browser:cloud-status', status),
      getWindowState: () => ({
        isFocused: BrowserWindow.getAllWindows().some(
          (w) => !w.isDestroyed() && w.isFocused(),
        ),
      }),
    });
    registerIpcHandlers();
    void cloudManager.start();

    const cliUrl = extractLaunchUrlFromArgv(process.argv);
    await createBrowserWindow({ initialUrl: cliUrl, freshWindow: false });

    if (!isDev) {
      const { mode } = await daemon.resolveActiveSocket(false);
      if (mode === 'local') {
        void daemon.dispatch({ op: 'check_standalone_update' }).catch(() => {});
      }
    }
  });

  app.on('window-all-closed', () => {
    void Promise.resolve(cloudManager?.shutdown())
      .catch(() => {})
      .finally(() => {
        daemon.shutdown();
        app.quit();
      });
  });
}

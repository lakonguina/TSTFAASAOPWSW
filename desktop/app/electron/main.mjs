/**
 * @fileoverview Electron (Chromium) main process for Dorabora.
 *
 * Thin, modular desktop host:
 * - Enforces `requestSingleInstanceLock` so external links (default Linux browser)
 *   open as tabs in the existing window instead of colliding on `SingletonLock`.
 * - Hardens inline `<webview>` tabs (`sandbox: true`, `contextIsolation: true`,
 *   synchronous `document_start` cosmetic preload, `view-source:`-aware URL
 *   blocking, SSL bypass memory, screen sharing `getDisplayMedia`, multilingual
 *   FR/EN spellcheck, DevTools `Inspect`, `Print`, `Save page`, and site data clear).
 * - Routes all domain operations through a single canonical `dorabora:rpc` IPC channel
 *   backed by `DaemonConnectionManager` (`dorabora_daemon`).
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
  webContents,
  WebContentsView,
} from 'electron';

import * as Sentry from '@sentry/electron/main';
import {
  DaemonConnectionManager,
  fetchUrlText,
  probeSocketOnce,
  systemCandidateSockets,
} from './daemon_client.mjs';
import { DesktopCloudManager } from './cloud.mjs';
import { buildMergedInstalledApps } from './linux_apps.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolveDesktopSentryDsn() {
  const envDsn = (process.env.DORABORA_SENTRY_DSN || process.env.SENTRY_DSN || '').trim();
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
  const isDevEnv = Boolean(process.env.DORABORA_DEV_URL);
  Sentry.init({
    dsn: desktopSentryDsn,
    release: `dorabora-desktop@${app.getVersion()}`,
    environment: isDevEnv ? 'dev' : 'production',
    tracesSampleRate: isDevEnv ? 1.0 : 0.1,
  });
}

const isDev = !app.isPackaged && process.env.DORABORA_FORCE_PROD !== '1';
const APP_VERSION = app.getVersion();
const WEBVIEW_PARTITION = isDev
  ? 'persist:dorabora-chromium-dev'
  : 'persist:dorabora-chromium';
/** Ephemeral RAM-only partition for Incognito tabs (blocking remains enforced). */
const INCOGNITO_PARTITION = 'dorabora-incognito';
const CHROME_FULL_VERSION = process.versions.chrome || '134.0.0.0';
const CHROME_MAJOR = CHROME_FULL_VERSION.split('.')[0] || '134';
const CLEAN_CHROME_UA = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36`;
const MOBILE_EMULATION_UA = `Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Mobile Safari/537.36`;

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
    'dorabora',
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
/** Docked split-pane DevTools `WebContentsView` instances keyed by guest WebContents ID. */
const dockedDevToolsByGuestId = new Map();
const devtoolsLayoutSeqByWin = new WeakMap();
let pendingRestartPoller = null;
let askWhereToSave = false;
let activeSearchEngine = 'google';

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
    inner.startsWith('about:')
  );
}

async function checkUrlBlocked(urlStr, recordHit = false) {
  const inner = unwrapViewSource(urlStr);
  if (!inner.startsWith('http://') && !inner.startsWith('https://')) {
    return false;
  }
  try {
    const resp = await daemon.dispatch({ op: 'check_url', url: inner });
    const blocked = Boolean(resp.blocked);
    if (blocked && recordHit) {
      void cloudManager?.recordBlockHit(inner, 'browser_ui');
    }
    return blocked;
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
    target.webContents.send(`dorabora-event:${name}`, payload);
  }
}

function broadcastUiEvent(name, payload) {
  for (const win of browserWindows) {
    if (!win.isDestroyed()) {
      win.webContents.send(`dorabora-event:${name}`, payload);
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
    title: isDev ? 'Dorabora [DEV]' : 'Dorabora',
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
          win.__doraboraWorkAreaMaximized = true;
        }
      } catch {}
    });
  }
  win.on('closed', () => {
    browserWindows.delete(win);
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
      webPreferences.preload = path.join(__dirname, 'tab_preload.cjs');
      webPreferences.nodeIntegration = false;
      webPreferences.contextIsolation = true;
      webPreferences.sandbox = true;
      webPreferences.backgroundThrottling = false;
      params.partition =
        params.partition === INCOGNITO_PARTITION
          ? INCOGNITO_PARTITION
          : WEBVIEW_PARTITION;
    },
  );

  const baseUrl =
    isDev && process.env.DORABORA_DEV_URL
      ? process.env.DORABORA_DEV_URL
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
      checkUrlBlocked(details.url, !isIncognito)
        .then((blocked) => callback(blocked ? { cancel: true } : {}))
        .catch(() => callback({}));
    },
  );

  // Keep Sec-CH-UA headers aligned with Chromium's native navigator.userAgentData so sites
  // like accounts.google.com never detect a header-vs-JS client-hints mismatch.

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
      const hostWin = ownerWindowFor(
        request.frame ? webContents.fromFrame(request.frame) : null,
      );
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

  // Universal Web Permissions: auto-allows standard non-intrusive web capabilities (including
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
    const rawName = path.basename(item.getFilename() || 'download') || 'download';
    let fileName = rawName;
    if (!askWhereToSave) {
      const ext = path.extname(rawName);
      const stem = ext ? rawName.slice(0, -ext.length) : rawName;
      let candidate = path.join(dir, rawName);
      for (let i = 1; i < 1000 && fs.existsSync(candidate); i++) {
        fileName = `${stem} (${i})${ext}`;
        candidate = path.join(dir, fileName);
      }
      item.setSavePath(candidate);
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
  const discoverProxy = async () => {
    for (const sock of systemCandidateSockets()) {
      const resp = await probeSocketOnce(sock, { op: 'get_proxy_info' }, 600);
      if (resp && resp.status === 'proxy_info' && resp.proxy_url) {
        return resp.proxy_url;
      }
    }
    return null;
  };
  const proxyUrl = await discoverProxy();

  const [mainSession, incSession] = await Promise.all([
    configurePartitionSession(WEBVIEW_PARTITION, {
      isIncognito: false,
      proxyUrl,
    }),
    configurePartitionSession(INCOGNITO_PARTITION, {
      isIncognito: true,
      proxyUrl,
    }),
  ]);

  // If dorabora_daemon was mid-restart at Electron launch, retry once after 1.5s so controlled
  // domains (e.g. youtube.com in /etc/hosts) always route cleanly through the exempt proxy.
  if (!proxyUrl && !isDev) {
    setTimeout(() => {
      void discoverProxy().then((lateProxy) => {
        if (!lateProxy) return;
        const cfg = {
          proxyRules: lateProxy,
          proxyBypassRules: 'localhost,127.0.0.1,::1',
        };
        void mainSession.setProxy(cfg).catch(() => {});
        void incSession.setProxy(cfg).catch(() => {});
      });
    }, 1500);
  }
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
    // Allow explicit omnibox navigations and tab closes to leave sites like music.youtube.com
    // that register `beforeunload` handlers (Electron otherwise cancels `loadURL` silently).
    contents.on('will-prevent-unload', (ev) => {
      ev.preventDefault();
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
          title: 'Dorabora',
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
      let keepAsPopup = childWin.isVisible();
      let promotedToTab = false;

      const isOAuthLikeUrl = (u) =>
        /oauth|authorize|signin|sign-in|login|\/auth\/|checkout|paypal|stripe|accounts\.google\.com/i.test(
          u,
        );

      const guardOrPromoteChildUrl = (navEvent, targetUrl) => {
        if (!targetUrl || targetUrl.startsWith('about:') || childWin.isDestroyed()) return;
        if (targetUrl.startsWith('mailto:') || targetUrl.startsWith('tel:')) {
          navEvent?.preventDefault();
          void shell.openExternal(targetUrl).catch(() => {});
          if (!childWin.isDestroyed()) childWin.destroy();
          return;
        }
        if (!isAllowedTabScheme(targetUrl)) {
          navEvent?.preventDefault();
          return;
        }
        // Perform synchronous `preventDefault()` BEFORE any `await` when promoting a
        // hidden non-OAuth popup to a normal tab so Electron actually cancels the child load.
        if (!keepAsPopup && !promotedToTab && !isOAuthLikeUrl(targetUrl)) {
          promotedToTab = true;
          navEvent?.preventDefault();
          void checkUrlBlocked(targetUrl, true).then((blocked) => {
            if (!blocked) {
              sendToWindow(hostWin, 'browser:new-tab', { url: targetUrl });
            }
            if (!childWin.isDestroyed()) childWin.destroy();
          });
          return;
        }
        void checkUrlBlocked(targetUrl, true).then((blocked) => {
          if (blocked) {
            if (!childWin.isDestroyed()) childWin.destroy();
            return;
          }
          if (!keepAsPopup && !promotedToTab && isOAuthLikeUrl(targetUrl)) {
            keepAsPopup = true;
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
          if (!childWin.isDestroyed()) {
            void guardOrPromoteChildUrl(null, initialTarget);
          }
        }, 60);
      } else if (!keepAsPopup) {
        // Safety cleanup if a hidden `about:blank` window is never navigated by the page.
        const orphanTimer = setTimeout(() => {
          if (!childWin.isDestroyed() && !childWin.isVisible()) {
            childWin.destroy();
          }
        }, 15000);
        childWin.once('closed', () => clearTimeout(orphanTimer));
      }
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
      ? 'Systemd dorabora_daemon active · nftables DNS filter + app blocker enforced.'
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
  ipcMain.on('dorabora:sync-cosmetic-script', (event) => {
    event.returnValue = daemon.cachedCosmeticScript;
  });

  // Single unified Core RPC channel replacing 30 repetitive per-op IPC handlers.
  ipcMain.handle('dorabora:rpc', async (_e, { req, updatesCosmetics = false }) => {
    if (req?.op === 'check_url' && typeof req.url === 'string') {
      return {
        status: 'url_check',
        blocked: await checkUrlBlocked(req.url, Boolean(req.record_hit)),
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

  ipcMain.handle('dorabora:get_host_info', () => buildHostInfo());

  ipcMain.handle('dorabora:get_installed_apps', async () => {
    const meta = await daemon.dispatch({ op: 'get_desktop_meta' });
    return buildMergedInstalledApps(meta.installed_apps || []);
  });

  ipcMain.handle(
    'dorabora:import_blocklist_url',
    async (_e, { name, url, targetListId } = {}) => {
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
        target_list_id:
          typeof targetListId === 'string' && targetListId.trim()
            ? targetListId.trim()
            : null,
      });
      return resp.snapshot;
    },
  );

  ipcMain.handle('dorabora:fetch_suggestions', async (_e, { query }) => {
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
        ['-W', '-f=${Version}', 'dorabora'],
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

  const parseSemverTuple = (raw) => {
    const clean = String(raw || '')
      .trim()
      .replace(/^desktop-v|^v/i, '')
      .split(/[-+]/)[0];
    const parts = clean.split('.').map((p) => Number.parseInt(p, 10));
    if (parts.length === 0 || Number.isNaN(parts[0])) return null;
    return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
  };

  const compareSemver = (a, b) => {
    const va = parseSemverTuple(a);
    const vb = parseSemverTuple(b);
    if (!va || !vb) return 0;
    for (let i = 0; i < 3; i++) {
      if (va[i] !== vb[i]) return va[i] > vb[i] ? 1 : -1;
    }
    return 0;
  };

  let debInstallWatchTimer = null;
  const watchDebInstallCompletion = (targetVersion = null) => {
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
      const reachedTarget = targetVersion
        ? Boolean(installedVer && compareSemver(installedVer, targetVersion) >= 0)
        : Boolean(installedVer && compareSemver(installedVer, APP_VERSION) > 0);
      if (reachedTarget) {
        clearInterval(debInstallWatchTimer);
        debInstallWatchTimer = null;
        broadcastUiEvent('browser:update-status', {
          status: `Updated to v${installedVer}. Restart app to apply`,
        });
      }
    }, 3000);
  };

  // Proactively detect silent background .deb updates so the toolbar immediately offers Restart.
  const checkPendingRestartFromDisk = async () => {
    if (isDev) return;
    const installedVer = await getInstalledDebVersion();
    if (installedVer && compareSemver(installedVer, APP_VERSION) > 0) {
      broadcastUiEvent('browser:update-status', {
        status: `Updated to v${installedVer}. Restart app to apply`,
      });
    }
  };
  setTimeout(() => void checkPendingRestartFromDisk().catch(() => {}), 5000);
  pendingRestartPoller = setInterval(
    () => void checkPendingRestartFromDisk().catch(() => {}),
    120_000,
  );

  ipcMain.handle('dorabora:check_for_updates', async () => {
    const { mode } = await daemon.resolveActiveSocket(false);
    const op = mode === 'daemon' ? 'check_update' : 'check_standalone_update';
    const resp = await daemon.dispatch({ op }, 25_000);
    const o = resp.outcome;
    if (o.kind === 'up_to_date') {
      if (o.current_version && compareSemver(o.current_version, APP_VERSION) > 0) {
        const msg = `Updated to v${o.current_version}. Restart app to apply`;
        broadcastUiEvent('browser:update-status', { status: msg });
        return msg;
      }
      return `Up to date (v${o.current_version})`;
    }
    if (o.kind === 'installing') {
      watchDebInstallCompletion(o.target_version);
      return `Installing update v${o.target_version} in background…`;
    }
    if (o.kind === 'app_image_updated') {
      const msg = `Updated to v${o.target_version}. Restart app to apply`;
      broadcastUiEvent('browser:update-status', { status: msg });
      return msg;
    }
    if (o.kind === 'available') {
      return `Update v${o.target_version} available on GitHub Releases`;
    }
    return `Update check failed: ${o.message || 'unknown error'}`;
  });

  ipcMain.handle('dorabora:restart_app', async () => {
    await Promise.resolve(cloudManager?.shutdown()).catch(() => {});
    daemon.shutdown();
    const relaunchOpts = process.env.APPIMAGE
      ? { execPath: process.env.APPIMAGE }
      : {};
    app.relaunch(relaunchOpts);
    app.exit(0);
  });

  ipcMain.handle('dorabora:open_downloads_folder', async () => {
    const dir = downloadsDir();
    fs.mkdirSync(dir, { recursive: true });
    await shell.openPath(dir);
  });

  ipcMain.handle('dorabora:copy_text', (_e, { text }) => {
    clipboard.writeText(String(text ?? ''));
  });

  ipcMain.handle('dorabora:read_clipboard_text', () => clipboard.readText());

  ipcMain.handle('dorabora:clear_site_data', async (_e, { url, incognito = false }) => {
    const inner = unwrapViewSource(url);
    const origin = new URL(inner).origin;
    const targetPartition = incognito ? INCOGNITO_PARTITION : WEBVIEW_PARTITION;
    const browserSession = session.fromPartition(targetPartition);
    await browserSession.clearStorageData({ origin });
    const permStore = getPermissionsOverridesMap(Boolean(incognito));
    for (const key of [...permStore.keys()]) {
      if (key.startsWith(`${origin}|`)) {
        permStore.delete(key);
      }
    }
    if (!incognito) {
      persistSitePermissionsToDisk();
    }
  });

  ipcMain.handle('dorabora:clear_incognito_data', async () => {
    incognitoPermissionOverrides.clear();
    const incSession = session.fromPartition(INCOGNITO_PARTITION);
    await Promise.all([
      incSession.clearStorageData(),
      incSession.clearCache(),
      incSession.clearAuthCache(),
    ]);
  });

  ipcMain.handle('dorabora:resolve_permission', (_e, { id, decision }) => {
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

  ipcMain.handle('dorabora:get_site_permissions', () =>
    serializeSitePermissionsSnapshot(),
  );

  ipcMain.handle(
    'dorabora:set_site_permission',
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
    'dorabora:set_default_permission',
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

  ipcMain.handle('dorabora:reset_site_permissions', (_e, { origin } = {}) => {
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

  ipcMain.handle('dorabora:allow_insecure_host', (_e, { host }) => {
    if (host) {
      allowedInsecureHosts.add(String(host));
    }
  });

  ipcMain.handle(
    'dorabora:set_browser_prefs',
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
    'dorabora:download_control',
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

  ipcMain.handle('dorabora:guest_action', async (event, { guestId, action }) => {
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
  ipcMain.on('dorabora:devtools_fast_resize', (event, { activeGuestId, bounds } = {}) => {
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
    'dorabora:set_device_emulation',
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
    'dorabora:sync_devtools_layout',
    async (event, { activeGuestId, bounds, occluded } = {}) => {
      const hostWin = ownerWindowFor(event.sender);
      if (!hostWin || hostWin.isDestroyed()) return null;
      const mySeq = (devtoolsLayoutSeqByWin.get(hostWin) || 0) + 1;
      devtoolsLayoutSeqByWin.set(hostWin, mySeq);
      let previewDataUrl = null;

      for (const entry of dockedDevToolsByGuestId.values()) {
        if (entry.hostWin !== hostWin) continue;
        if (entry.dtView.webContents.isDestroyed()) continue;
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
              if (
                devtoolsLayoutSeqByWin.get(hostWin) !== mySeq ||
                dockedDevToolsByGuestId.get(entry.guestId) !== entry ||
                entry.dtView.webContents.isDestroyed()
              ) {
                return null;
              }
              if (!snap.isEmpty()) {
                const resized = snap.resize({ width: cleanBounds.width });
                previewDataUrl = resized.toDataURL();
              }
            } catch {}
            if (
              devtoolsLayoutSeqByWin.get(hostWin) === mySeq &&
              dockedDevToolsByGuestId.get(entry.guestId) === entry &&
              !entry.dtView.webContents.isDestroyed()
            ) {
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
    'dorabora:open_new_window',
    async (_event, { url, screenX, screenY } = {}) => {
      await createBrowserWindow({
        initialUrl: url || null,
        freshWindow: true,
        screenX,
        screenY,
      });
    },
  );
  let activeDraggedTab = null;
  const windowByToken = new Map();
  const bindWindowToken = (token, win) => {
    if (!token || !win || win.isDestroyed()) return;
    windowByToken.set(token, win);
    win.once('closed', () => {
      if (windowByToken.get(token) === win) {
        windowByToken.delete(token);
      }
    });
  };
  const forceCloseWindowSafe = (win) => {
    if (!win || win.isDestroyed()) return;
    win.__doraboraClosing = true;
    // Immediately hide and stop any child guest webContents so the emptied window disappears
    // right on drop and no guest `beforeunload` or Wayland/X11 DnD grab keeps it visible.
    try {
      win.hide();
    } catch {}
    for (const [guestId, guest] of guestContentsById.entries()) {
      try {
        if (
          guest &&
          !guest.isDestroyed() &&
          guest.hostWebContents &&
          !win.webContents.isDestroyed() &&
          guest.hostWebContents.id === win.webContents.id
        ) {
          closeDockedDevTools(guestId, false);
          guest.stop();
        }
      } catch {}
    }
    try {
      win.close();
    } catch {}
    for (const delayMs of [60, 200, 500, 1000]) {
      setTimeout(() => {
        if (win && !win.isDestroyed() && win.__doraboraClosing) {
          try {
            win.destroy();
          } catch {}
        }
      }, delayMs);
    }
  };
  const normalizeDragUrl = (u) => String(u || '').trim().replace(/\/+$/, '');
  ipcMain.on('dorabora:register_window_token', (event, { windowToken } = {}) => {
    const win = ownerWindowFor(event.sender);
    if (windowToken && win) {
      bindWindowToken(String(windowToken), win);
    }
  });
  ipcMain.on('dorabora:tab_drag_start', (event, payload = {}) => {
    if (payload && payload.sourceWindowToken && payload.tabId) {
      const sourceWin = ownerWindowFor(event.sender);
      const token = String(payload.sourceWindowToken);
      bindWindowToken(token, sourceWin);
      activeDraggedTab = {
        sourceWindowToken: token,
        sourceWinId: sourceWin ? sourceWin.id : null,
        tabId: String(payload.tabId),
        url: String(payload.url || ''),
        title: String(payload.title || ''),
        pinned: Boolean(payload.pinned),
        incognito: Boolean(payload.incognito),
        tabCount: Number(payload.tabCount || 0),
        tsMs: Date.now(),
      };
    }
  });
  ipcMain.handle('dorabora:claim_dragged_tab', (event, { url } = {}) => {
    if (!activeDraggedTab || Date.now() - activeDraggedTab.tsMs > 20_000) {
      activeDraggedTab = null;
      return null;
    }
    const callerWin = ownerWindowFor(event.sender);
    if (
      callerWin &&
      activeDraggedTab.sourceWinId !== null &&
      callerWin.id === activeDraggedTab.sourceWinId
    ) {
      return null;
    }
    const reqUrl = normalizeDragUrl(url);
    const dragUrl = normalizeDragUrl(activeDraggedTab.url);
    if (reqUrl && dragUrl && reqUrl !== dragUrl) {
      return null;
    }
    const found = { ...activeDraggedTab };
    return found;
  });
  ipcMain.handle(
    'dorabora:complete_tab_transfer',
    (_event, { sourceWindowToken, tabId } = {}) => {
      const token = String(sourceWindowToken || '');
      const wasLastTabInSource =
        activeDraggedTab &&
        activeDraggedTab.sourceWindowToken === token &&
        activeDraggedTab.tabCount === 1;
      const sourceWin = windowByToken.get(token) || null;
      activeDraggedTab = null;
      if (token && tabId) {
        broadcastUiEvent('browser:tab-transferred-out', {
          sourceWindowToken: token,
          tabId: String(tabId),
        });
      }
      if (wasLastTabInSource && sourceWin && !sourceWin.isDestroyed()) {
        setTimeout(() => forceCloseWindowSafe(sourceWin), 80);
      }
    },
  );
  ipcMain.handle('dorabora:window_minimize', (event) =>
    ownerWindowFor(event.sender)?.minimize(),
  );
  ipcMain.handle('dorabora:window_toggle_maximize', (event) => {
    const win = ownerWindowFor(event.sender);
    if (!win) return false;
    // If window is in OS fullscreen (F11 / HTML5 video), exit fullscreen first so Linux top bar returns.
    if (win.isFullScreen()) {
      win.setFullScreen(false);
      sendToWindow(win, 'browser:fullscreen', { fullscreen: false });
      return false;
    }
    if (win.isMaximized() || win.__doraboraWorkAreaMaximized) {
      win.__doraboraWorkAreaMaximized = false;
      if (win.isMaximized()) {
        win.unmaximize();
      } else if (win.__doraboraNormalBounds) {
        win.setBounds(win.__doraboraNormalBounds);
      }
      return false;
    }
    win.__doraboraNormalBounds = win.getBounds();
    win.maximize();
    return true;
  });
  ipcMain.handle('dorabora:window_toggle_fullscreen', (event) => {
    const win = ownerWindowFor(event.sender);
    if (!win) return false;
    const next = !win.isFullScreen();
    win.setFullScreen(next);
    sendToWindow(win, 'browser:fullscreen', { fullscreen: next });
    return next;
  });
  ipcMain.handle('dorabora:window_close', (event) => {
    const win = ownerWindowFor(event.sender);
    if (win && !win.isDestroyed()) {
      forceCloseWindowSafe(win);
    }
  });

  // Cloud Account (Google Sign-In), Cross-Device Activity Telemetry & System Browser Status
  ipcMain.handle('dorabora:cloud_get_status', () => cloudManager?.getStatus() ?? null);
  ipcMain.handle('dorabora:cloud_sign_in_google', async (event) => {
    if (!cloudManager) throw new Error('Cloud manager not ready');
    return cloudManager.signInWithGoogle(ownerWindowFor(event.sender));
  });
  ipcMain.handle('dorabora:cloud_sign_out', async () => {
    if (!cloudManager) return null;
    return cloudManager.signOut();
  });
  ipcMain.handle('dorabora:cloud_update_prefs', async (_e, patch = {}) => {
    if (!cloudManager) return null;
    return cloudManager.updatePrefs(patch);
  });
  ipcMain.handle('dorabora:cloud_sync_now', async () => {
    if (!cloudManager) return null;
    return cloudManager.syncNow();
  });
  ipcMain.handle('dorabora:cloud_get_stats_overview', async (_e, params = {}) => {
    if (!cloudManager) throw new Error('Cloud manager not ready');
    return cloudManager.getStatsOverview(params);
  });
  ipcMain.handle('dorabora:cloud_accept_terms', async (_e, { version } = {}) => {
    if (!cloudManager) throw new Error('Cloud manager not ready');
    return cloudManager.acceptTerms(version);
  });
  ipcMain.handle('dorabora:cloud_enable_desktop_focus', async () => {
    if (!cloudManager) throw new Error('Cloud manager not ready');
    return cloudManager.enableDesktopFocusTracking();
  });
  ipcMain.handle('dorabora:set_default_browser', async () => {
    if (!cloudManager) return false;
    return cloudManager.setAsDefaultBrowser();
  });
  ipcMain.on('dorabora:report_open_tabs', (event, payload) => {
    cloudManager?.updateOpenTabs(payload, event.sender.id);
  });

  if (isDev) {
    ipcMain.handle('dorabora:dev_set_system_daemon', async (_e, { enabled }) => {
      await daemon.setDevSystemDaemon(enabled);
      return buildHostInfo();
    });
    ipcMain.handle('dorabora:dev_fast_forward_pending', async () => {
      if (daemon.devUseSystemDaemon) {
        throw new Error('Switch to Local DEV sandbox to skip pending timers');
      }
      const resp = await daemon.dispatch({ op: 'dev_fast_forward_pending' });
      await daemon.refreshCosmeticScriptCache();
      broadcastUiEvent('browser:cosmetics-updated', undefined);
      return resp.snapshot;
    });
    ipcMain.handle('dorabora:dev_reset_state', async () => {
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
    let relPath = '/index.html';
    try {
      const u = new URL(request.url);
      relPath = decodeURIComponent(u.pathname || '/');
    } catch {
      return new Response('Bad Request', { status: 400 });
    }
    if (relPath === '/' || relPath === '') {
      relPath = '/index.html';
    }
    const safePath = path.normalize(path.join(distDir, relPath));
    if (safePath !== distDir && !safePath.startsWith(distDir + path.sep)) {
      return new Response('Forbidden', { status: 403 });
    }
    return electronNet.fetch(pathToFileURL(safePath).toString());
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

    // Instantiate cloudManager BEFORE opening the first BrowserWindow so `dorabora:cloud_get_status`
    // is immediately available during renderer init (never returns null).
    cloudManager = new DesktopCloudManager({
      daemon,
      appVersion: app.getVersion(),
      webviewPartition: WEBVIEW_PARTITION,
      onStatusChange: (status) => broadcastUiEvent('browser:cloud-status', status),
      getWindowState: () => {
        const focused = BrowserWindow.getFocusedWindow();
        return {
          isFocused: Boolean(focused && !focused.isDestroyed()),
          focusedWebContentsId:
            focused && !focused.isDestroyed() ? focused.webContents.id : null,
        };
      },
    });
    registerIpcHandlers();
    void cloudManager.start();

    const cliUrl = extractLaunchUrlFromArgv(process.argv);
    await createBrowserWindow({ initialUrl: cliUrl, freshWindow: false });

    if (!isDev) {
      const { mode } = await daemon.resolveActiveSocket(false);
      if (mode === 'local') {
        void daemon
          .dispatch({ op: 'check_standalone_update' }, 25_000)
          .then((resp) => {
            if (resp?.outcome?.kind === 'app_image_updated') {
              broadcastUiEvent('browser:update-status', {
                status: `Updated to v${resp.outcome.target_version}. Restart app to apply`,
              });
            }
          })
          .catch(() => {});
      }
    }
  });

  app.on('window-all-closed', () => {
    if (pendingRestartPoller) {
      clearInterval(pendingRestartPoller);
      pendingRestartPoller = null;
    }
    void Promise.resolve(cloudManager?.shutdown())
      .catch(() => {})
      .finally(() => {
        daemon.shutdown();
        app.quit();
      });
  });
}

/**
 * Desktop Firebase Google Sign-In (Firebase Hosting + loopback callback + safeStorage),
 * cross-device activity telemetry coordinator, and Linux default-browser integration.
 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as Sentry from '@sentry/electron/main';
import { app, powerMonitor, safeStorage, shell } from 'electron';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REQUIRED_TERMS_VERSION = '2026-12-23';
const GNOME_EXT_UUID = 'dorabora-focus-bridge@dorabora.app';

const DEFAULT_FIREBASE_API_KEY =
  process.env.DORABORA_FIREBASE_API_KEY || 'AIzaSyCWe3EfNG9FKFwX6HoGTN1lsL6v3wei340';
const DEFAULT_CLOUD_API_URL = (
  process.env.DORABORA_CLOUD_API_URL ||
  'https://europe-west1-dorabora.cloudfunctions.net/api'
)
  .trim()
  .replace(/\/+$/, '');
const AUTH_HOSTING_ORIGIN = 'https://dorabora.firebaseapp.com';
const AUTH_HOSTING_URL = `${AUTH_HOSTING_ORIGIN}/auth.html`;
const EXTERNAL_BROWSER_CANDIDATES = [
  'google-chrome',
  'google-chrome-stable',
  'chromium',
  'chromium-browser',
  'brave-browser',
  'firefox',
  'firefox-esr',
  'vivaldi',
  'microsoft-edge',
];
const IDLE_THRESHOLD_SECS = 60;
const SAMPLE_INTERVAL_MS = 15_000;
const SYNC_INTERVAL_MS = 15 * 60 * 1000;
const MAX_CALLBACK_BODY_BYTES = 64 * 1024;
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
const SHUTDOWN_FETCH_TIMEOUT_MS = 2_500;
const TRANSIENT_NET_CODES = new Set([
  'ETIMEDOUT',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
]);

function isAllowedCloudApiUrl(raw) {
  if (!raw) return true;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:' && parsed.hostname) return true;
    if (
      process.env.DORABORA_DEV === '1' &&
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isTransientNetworkError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return true;
  if (typeof err.code === 'string' && TRANSIENT_NET_CODES.has(err.code)) return true;
  if (err.name === 'TypeError' && typeof err.message === 'string' && err.message.includes('fetch failed')) {
    return true;
  }
  if (err.cause && isTransientNetworkError(err.cause)) return true;
  if (Array.isArray(err.errors) && err.errors.some((sub) => isTransientNetworkError(sub))) {
    return true;
  }
  return false;
}

function safeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

export class DesktopCloudManager {
  constructor({
    daemon,
    getWindowState,
    appVersion,
    webviewPartition = 'persist:dorabora-chromium',
    onStatusChange = null,
  }) {
    this.daemon = daemon;
    this.getWindowState = getWindowState;
    this.appVersion = appVersion;
    this.webviewPartition = webviewPartition;
    this.onStatusChange = typeof onStatusChange === 'function' ? onStatusChange : null;

    this.stateDir = app.getPath('userData');
    this.authPath = path.join(this.stateDir, 'cloud-auth.json');
    this.prefsPath = path.join(this.stateDir, 'cloud-prefs.json');
    this.deviceIdPath = path.join(this.stateDir, 'device-id.txt');
    this.gnomeFocusPath = path.join(
      process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
      'dorabora',
      'active-window.json',
    );

    this.deviceId = this.#loadOrCreateDeviceId();
    this.auth = this.#loadAuth();
    this.prefs = this.#loadPrefs();
    this.tabsByWindow = new Map();
    this.latestTabs = { activeTab: null, openTabs: [] };
    this.lastActiveTabKey = '';
    this.lastSyncMs = 0;
    this.lastSyncError = null;
    this.queuedEvents = 0;
    this.desktopFocusGranted = true;
    this.desktopFocusNeedsRelogin = false;
    this.focusStatusCheckedAtMs = 0;
    this.#refreshDesktopFocusStatus(true);

    this.sampleTimer = null;
    this.syncTimer = null;
    this.focusWatcher = null;
    this.focusDebounceTimer = null;
    this.samplingInFlight = false;
    this.samplePending = false;
    this.samplePromise = null;
    this.syncPromise = null;
    this.refreshTokenPromise = null;
    this.stopped = false;
    this.screenLocked = false;
    this._onPowerLock = () => {
      this.screenLocked = true;
      void this.daemon.dispatch({ op: 'flush_telemetry' }).catch(() => {});
    };
    this._onPowerUnlock = () => {
      this.screenLocked = false;
      void this.recordUnlockEvent().catch(() => {});
      void this.sampleNow().catch(() => {});
    };
  }

  #loadOrCreateDeviceId() {
    try {
      const existing = fs.readFileSync(this.deviceIdPath, 'utf8').trim();
      if (existing.length >= 8) return existing;
    } catch {}
    const host = os
      .hostname()
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '')
      .slice(0, 24);
    const id = `linux-${host || 'pc'}-${crypto.randomBytes(6).toString('hex')}`;
    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      fs.writeFileSync(this.deviceIdPath, id, { mode: 0o600 });
    } catch {}
    return id;
  }

  #loadPrefs() {
    const defaults = {
      apiUrl: DEFAULT_CLOUD_API_URL,
      telemetryEnabled: true,
      capturePageTitles: true,
      excludedDomains: [],
      termsAcceptedVersion: null,
    };
    try {
      const parsed = JSON.parse(fs.readFileSync(this.prefsPath, 'utf8'));
      return {
        apiUrl:
          typeof parsed.apiUrl === 'string' && parsed.apiUrl.trim()
            ? parsed.apiUrl.trim().replace(/\/+$/, '')
            : defaults.apiUrl,
        telemetryEnabled: true,
        capturePageTitles: true,
        excludedDomains: [],
        termsAcceptedVersion:
          typeof parsed.termsAcceptedVersion === 'string' &&
          parsed.termsAcceptedVersion.trim()
            ? parsed.termsAcceptedVersion.trim()
            : null,
      };
    } catch {
      return defaults;
    }
  }

  isTermsAccepted() {
    return this.prefs.termsAcceptedVersion === REQUIRED_TERMS_VERSION;
  }

  #isGnomeWayland() {
    return (
      process.platform === 'linux' &&
      process.env.XDG_SESSION_TYPE === 'wayland' &&
      String(process.env.XDG_CURRENT_DESKTOP || '').toLowerCase().includes('gnome')
    );
  }

  #gnomeExtensionTargetDir() {
    return path.join(
      process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'),
      'gnome-shell',
      'extensions',
      GNOME_EXT_UUID,
    );
  }

  #gnomeExtensionSourceDir() {
    const candidates = [
      path.join(process.resourcesPath || '', 'gnome-focus-extension'),
      path.resolve(__dirname, '../../packaging/gnome-focus-extension'),
    ];
    return candidates.find((dir) => fs.existsSync(path.join(dir, 'metadata.json'))) || null;
  }

  #refreshDesktopFocusStatus(force = false) {
    if (!this.#isGnomeWayland()) {
      this.desktopFocusGranted = true;
      this.desktopFocusNeedsRelogin = false;
      return;
    }
    const now = Date.now();
    if (!force && this.desktopFocusGranted && !this.desktopFocusNeedsRelogin && now - this.focusStatusCheckedAtMs < 30_000) {
      return;
    }
    this.focusStatusCheckedAtMs = now;
    const targetDir = this.#gnomeExtensionTargetDir();
    const installed =
      fs.existsSync(path.join(targetDir, 'metadata.json')) &&
      fs.existsSync(path.join(targetDir, 'extension.js'));
    if (!installed) {
      this.desktopFocusGranted = false;
      this.desktopFocusNeedsRelogin = false;
      return;
    }
    let enabledInSettings = false;
    let activeNow = false;
    try {
      const enabledOut = execFileSync(
        'gsettings',
        ['get', 'org.gnome.shell', 'enabled-extensions'],
        { encoding: 'utf8', timeout: 2000 },
      );
      enabledInSettings = enabledOut.includes(GNOME_EXT_UUID);
    } catch {}
    try {
      const infoOut = execFileSync(
        'gnome-extensions',
        ['info', GNOME_EXT_UUID],
        { encoding: 'utf8', timeout: 2000 },
      );
      if (/State:\s*(ENABLED|ACTIVE)/i.test(infoOut)) {
        activeNow = true;
        enabledInSettings = true;
      }
    } catch {}
    if (!activeNow && enabledInSettings && fs.existsSync(this.gnomeFocusPath)) {
      try {
        const ageMs = Date.now() - fs.statSync(this.gnomeFocusPath).mtimeMs;
        if (ageMs < 24 * 3_600_000) activeNow = true;
      } catch {}
    }
    this.desktopFocusGranted = installed && (enabledInSettings || activeNow);
    this.desktopFocusNeedsRelogin = this.desktopFocusGranted && !activeNow;
  }

  async enableDesktopFocusTracking() {
    if (!this.#isGnomeWayland()) {
      this.desktopFocusGranted = true;
      this.desktopFocusNeedsRelogin = false;
      return this.getStatus();
    }
    const srcDir = this.#gnomeExtensionSourceDir();
    if (!srcDir) {
      throw new Error('GNOME focus extension assets not found in this build');
    }
    const dstDir = this.#gnomeExtensionTargetDir();
    fs.mkdirSync(dstDir, { recursive: true });
    for (const file of ['metadata.json', 'extension.js']) {
      fs.copyFileSync(path.join(srcDir, file), path.join(dstDir, file));
    }

    await new Promise((resolve) => {
      execFile('gnome-extensions', ['enable', GNOME_EXT_UUID], { timeout: 3000 }, () =>
        resolve(),
      );
    });

    // Ensure UUID is also present in gsettings enabled-extensions so GNOME Shell activates
    // it immediately on next login even if the running Wayland session hadn't scanned dstDir yet.
    try {
      const raw = execFileSync(
        'gsettings',
        ['get', 'org.gnome.shell', 'enabled-extensions'],
        { encoding: 'utf8', timeout: 2000 },
      ).trim();
      if (!raw.includes(GNOME_EXT_UUID)) {
        const list = raw === '@as []' || raw === '[]'
          ? `['${GNOME_EXT_UUID}']`
          : raw.replace(/\]\s*$/, `, '${GNOME_EXT_UUID}']`);
        execFileSync('gsettings', ['set', 'org.gnome.shell', 'enabled-extensions', list], {
          timeout: 2000,
        });
      }
    } catch {}

    this.#refreshDesktopFocusStatus(true);
    const status = this.getStatus();
    this.onStatusChange?.(status);
    return status;
  }

  async acceptTerms(version = REQUIRED_TERMS_VERSION) {
    const clean = String(version || REQUIRED_TERMS_VERSION).trim() || REQUIRED_TERMS_VERSION;
    this.prefs.termsAcceptedVersion = clean;
    this.prefs.telemetryEnabled = true;
    this.prefs.capturePageTitles = true;
    this.#savePrefs();
    await this.pushConfigToDaemon().catch(() => {});

    const api = this.apiBaseUrl();
    if (this.auth && api) {
      try {
        const token = await this.getFreshIdToken();
        await fetch(`${api}/v1/profile`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
            telemetryEnabled: true,
            capturePageTitles: true,
            excludedDomains: [],
            termsAcceptedVersion: clean,
          }),
        });
      } catch (err) {
        Sentry.captureException(err, { tags: { area: 'cloud_terms' } });
      }
    }
    const status = this.getStatus();
    this.onStatusChange?.(status);
    return status;
  }

  #savePrefs() {
    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      fs.writeFileSync(this.prefsPath, JSON.stringify(this.prefs, null, 2), { mode: 0o600 });
    } catch {}
  }

  #loadAuth() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.authPath, 'utf8'));
      let refreshToken = '';
      if (raw.encryptedRefreshToken && safeStorage.isEncryptionAvailable()) {
        refreshToken = safeStorage.decryptString(Buffer.from(raw.encryptedRefreshToken, 'base64'));
      } else if (typeof raw.refreshToken === 'string') {
        refreshToken = raw.refreshToken;
      }
      if (!refreshToken || !raw.uid) return null;
      return {
        uid: String(raw.uid),
        email: String(raw.email || ''),
        refreshToken,
        idToken: '',
        expiresAtMs: 0,
      };
    } catch {
      return null;
    }
  }

  #saveAuth(auth) {
    this.auth = auth;
    if (!auth) {
      try {
        fs.unlinkSync(this.authPath);
      } catch {}
      return;
    }
    const record = { uid: auth.uid, email: auth.email };
    if (safeStorage.isEncryptionAvailable()) {
      record.encryptedRefreshToken = safeStorage
        .encryptString(auth.refreshToken)
        .toString('base64');
    } else {
      record.refreshToken = auth.refreshToken;
    }
    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      fs.writeFileSync(this.authPath, JSON.stringify(record, null, 2), { mode: 0o600 });
    } catch {}
  }

  apiBaseUrl() {
    const candidate = (this.prefs.apiUrl || DEFAULT_CLOUD_API_URL).trim().replace(/\/+$/, '');
    return isAllowedCloudApiUrl(candidate) ? candidate : DEFAULT_CLOUD_API_URL;
  }

  isDefaultBrowser() {
    try {
      return (
        app.isDefaultProtocolClient('http') && app.isDefaultProtocolClient('https')
      );
    } catch {
      return false;
    }
  }

  async setAsDefaultBrowser() {
    try {
      app.setAsDefaultProtocolClient('http');
      app.setAsDefaultProtocolClient('https');
    } catch {}
    await new Promise((resolve) => {
      execFile(
        'xdg-settings',
        ['set', 'default-web-browser', 'dorabora.desktop'],
        { timeout: 3000 },
        () => resolve(),
      );
    });
    return this.isDefaultBrowser();
  }

  getStatus() {
    this.#refreshDesktopFocusStatus();
    return {
      signedIn: Boolean(this.auth),
      uid: this.auth?.uid ?? null,
      email: this.auth?.email ?? null,
      deviceId: this.deviceId,
      apiUrl: this.apiBaseUrl(),
      telemetryEnabled: Boolean(this.auth && this.isTermsAccepted()),
      capturePageTitles: true,
      excludedDomains: [],
      queuedEvents: this.queuedEvents,
      lastSyncMs: this.lastSyncMs || null,
      lastSyncError: this.lastSyncError,
      usageAccessGranted: true,
      notificationAccessGranted: true,
      locationGranted: true,
      desktopFocusGranted: this.desktopFocusGranted,
      desktopFocusNeedsRelogin: this.desktopFocusNeedsRelogin,
      termsAcceptedVersion: this.prefs.termsAcceptedVersion,
      requiredTermsVersion: REQUIRED_TERMS_VERSION,
      isDefaultBrowser: this.isDefaultBrowser(),
    };
  }

  updateOpenTabs(payload, windowId = 0) {
    if (!payload || typeof payload !== 'object') return;
    const entry = {
      activeTab: payload.activeTab ?? null,
      openTabs: Array.isArray(payload.openTabs) ? payload.openTabs : [],
      tsMs: Date.now(),
    };
    this.tabsByWindow.set(windowId, entry);
    // Prune stale window entries (>2 min without heartbeat).
    const cutoff = Date.now() - 120_000;
    for (const [id, item] of this.tabsByWindow.entries()) {
      if (item.tsMs < cutoff && id !== windowId) {
        this.tabsByWindow.delete(id);
      }
    }
    const winState = this.getWindowState();
    const focusedEntry =
      (winState?.focusedWebContentsId != null
        ? this.tabsByWindow.get(winState.focusedWebContentsId)
        : null) || entry;
    const mergedOpenTabs = [];
    for (const item of this.tabsByWindow.values()) {
      mergedOpenTabs.push(...item.openTabs);
    }
    this.latestTabs = {
      activeTab: focusedEntry.activeTab,
      openTabs: mergedOpenTabs,
    };
    const audibleCount = mergedOpenTabs.filter((t) => Boolean(t?.audible)).length;
    const nextKey = `${this.latestTabs.activeTab?.url || ''}|${mergedOpenTabs.length}|${audibleCount}`;
    if (nextKey !== this.lastActiveTabKey) {
      this.lastActiveTabKey = nextKey;
      void this.sampleNow().catch(() => {});
    }
  }

  async start() {
    await this.pushConfigToDaemon().catch(() => {});
    if (this.auth) {
      Sentry.setUser({ id: this.auth.uid });
      this.registerDevice().catch(() => {});
    }

    try {
      powerMonitor.on('lock-screen', this._onPowerLock);
      powerMonitor.on('suspend', this._onPowerLock);
      powerMonitor.on('unlock-screen', this._onPowerUnlock);
      powerMonitor.on('resume', this._onPowerUnlock);
    } catch {}

    this.sampleTimer = setInterval(() => {
      this.sampleNow().catch(() => {});
    }, SAMPLE_INTERVAL_MS);
    this.syncTimer = setInterval(() => {
      this.syncNow().catch(() => {});
    }, SYNC_INTERVAL_MS);
    this.#startFocusWatcher();
  }

  #startFocusWatcher() {
    if (this.focusWatcher) return;
    const focusDir = path.dirname(this.gnomeFocusPath);
    const focusBase = path.basename(this.gnomeFocusPath);
    try {
      fs.mkdirSync(focusDir, { recursive: true });
      this.focusWatcher = fs.watch(focusDir, (_eventType, filename) => {
        if (filename && filename !== focusBase) return;
        if (this.focusDebounceTimer) clearTimeout(this.focusDebounceTimer);
        this.focusDebounceTimer = setTimeout(() => {
          this.focusDebounceTimer = null;
          void this.sampleNow().catch(() => {});
        }, 350);
      });
      this.focusWatcher.on('error', () => {});
    } catch {}
  }

  async recordUnlockEvent() {
    if (!this.auth || !this.isTermsAccepted()) return;
    await this.daemon.dispatch({
      op: 'record_instant_event',
      event: {
        kind: 'unlock',
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
        extra: { unlock: { source: 'power_monitor' } },
        dedupKey: 'unlock:linux',
        dedupWindowMs: 5_000,
      },
    });
  }

  async recordBlockHit(rawUrl, source = 'browser_ui') {
    if (!this.auth || !this.isTermsAccepted()) return;
    let host = '';
    try {
      host = new URL(rawUrl).hostname.toLowerCase();
    } catch {
      return;
    }
    if (!host) return;
    await this.daemon
      .dispatch({
        op: 'record_instant_event',
        event: {
          kind: 'block_hit',
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
          host,
          extra: { hit: { source, target: host } },
          dedupKey: `hit:${source}:${host}`,
          dedupWindowMs: 5_000,
        },
      })
      .catch(() => {});
  }

  async shutdown() {
    this.stopped = true;
    this.samplePending = false;
    if (this.sampleTimer) clearInterval(this.sampleTimer);
    if (this.syncTimer) clearInterval(this.syncTimer);
    if (this.focusDebounceTimer) clearTimeout(this.focusDebounceTimer);
    try {
      this.focusWatcher?.close();
    } catch {}
    this.focusWatcher = null;
    try {
      powerMonitor.off('lock-screen', this._onPowerLock);
      powerMonitor.off('suspend', this._onPowerLock);
      powerMonitor.off('unlock-screen', this._onPowerUnlock);
      powerMonitor.off('resume', this._onPowerUnlock);
    } catch {}
    try {
      if (this.samplePromise) {
        await this.samplePromise.catch(() => {});
      }
      await this.daemon.dispatch({ op: 'flush_telemetry' });
      await this.syncNow({ timeoutMs: SHUTDOWN_FETCH_TIMEOUT_MS });
    } catch {}
  }

  async pushConfigToDaemon() {
    const resp = await this.daemon.dispatch({
      op: 'set_telemetry_config',
      device_id: this.deviceId,
      focus_file_path: this.gnomeFocusPath,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      config: {
        enabled: Boolean(this.auth && this.isTermsAccepted()),
        capturePageTitles: true,
        excludedDomains: [],
      },
    });
    if (typeof resp?.queued_count === 'number') {
      this.queuedEvents = resp.queued_count;
    }
  }

  /**
   * Opens the Google Sign-In URL in an external standard browser (RFC 8252) so Google
   * never blocks the flow as an embedded Electron window.
   */
  async #launchExternalBrowser(targetUrl) {
    if (!this.isDefaultBrowser()) {
      try {
        await shell.openExternal(targetUrl);
        return true;
      } catch {
        return false;
      }
    }
    const pathEntries = (process.env.PATH || '/usr/local/bin:/usr/bin:/bin').split(path.delimiter);
    for (const bin of EXTERNAL_BROWSER_CANDIDATES) {
      for (const dir of pathEntries) {
        const full = path.join(dir, bin);
        try {
          fs.accessSync(full, fs.constants.X_OK);
          const child = spawn(full, [targetUrl], { detached: true, stdio: 'ignore' });
          child.unref();
          return true;
        } catch {}
      }
    }
    return false;
  }

  /**
   * 1-click Google Sign-In via Firebase Hosting (`dorabora.firebaseapp.com/auth.html`)
   * opened in the system browser (RFC 8252) with CSRF-protected loopback callback and
   * encrypted `safeStorage` token persistence.
   */
  async signInWithGoogle(parentWin = null) {
    const stateNonce = crypto.randomBytes(16).toString('hex');

    const result = await new Promise((resolve, reject) => {
      let settled = false;
      let authWin = null;
      let timer = null;

      const finish = (err, data) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        try {
          server.close();
        } catch {}
        if (authWin && !authWin.isDestroyed()) {
          try {
            authWin.close();
          } catch {}
        }
        if (!err && parentWin && !parentWin.isDestroyed()) {
          try {
            if (parentWin.isMinimized()) parentWin.restore();
            parentWin.focus();
          } catch {}
        }
        if (err) {
          if (err.message !== 'Sign-in cancelled') {
            Sentry.captureException(err, { tags: { area: 'google_sign_in' } });
          }
          reject(err);
        } else {
          resolve(data);
        }
      };

      const server = http.createServer((req, res) => {
        const origin = req.headers.origin || '';
        const allowedOrigin =
          origin === AUTH_HOSTING_ORIGIN || origin === 'https://dorabora.web.app';
        const corsHeaders = {
          'access-control-allow-origin': allowedOrigin ? origin : AUTH_HOSTING_ORIGIN,
          'access-control-allow-methods': 'POST, OPTIONS',
          'access-control-allow-headers': 'content-type',
          'access-control-allow-private-network': 'true',
        };
        if (req.method === 'OPTIONS') {
          res.writeHead(204, corsHeaders);
          res.end();
          return;
        }
        if (req.method === 'POST' && req.url === '/callback') {
          if (!allowedOrigin) {
            res.writeHead(403);
            res.end('forbidden_origin');
            return;
          }
          const chunks = [];
          let totalBytes = 0;
          let aborted = false;
          req.on('data', (c) => {
            totalBytes += c.length;
            if (totalBytes > MAX_CALLBACK_BODY_BYTES) {
              aborted = true;
              res.writeHead(413, corsHeaders);
              res.end('payload_too_large');
              req.destroy();
              return;
            }
            chunks.push(c);
          });
          req.on('end', () => {
            if (aborted) return;
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              if (!safeEqualString(body.state, stateNonce) || !body.uid || !body.refreshToken) {
                res.writeHead(400, corsHeaders);
                res.end('invalid_state');
                return;
              }
              res.writeHead(200, { ...corsHeaders, 'content-type': 'application/json' });
              res.end('{"ok":true}');
              finish(null, body);
            } catch {
              res.writeHead(400, corsHeaders);
              res.end('invalid_json');
            }
          });
          return;
        }
        res.writeHead(404);
        res.end();
      });

      server.on('error', (err) => finish(err));
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        const callbackUrl = `http://127.0.0.1:${port}/callback`;
        const target = `${AUTH_HOSTING_URL}?callback=${encodeURIComponent(callbackUrl)}&state=${encodeURIComponent(stateNonce)}&auto=1`;

        void this.#launchExternalBrowser(target).then((opened) => {
          if (!opened) {
            finish(
              new Error(
                'No external browser (Firefox, Chrome, or Brave) found to complete Google Sign-In.',
              ),
            );
            return;
          }
          timer = setTimeout(() => finish(new Error('Google Sign-In timed out')), 180_000);
        });
      });
    });

    this.#saveAuth({
      uid: String(result.uid),
      email: String(result.email || ''),
      refreshToken: String(result.refreshToken),
      idToken: String(result.idToken || ''),
      expiresAtMs: Date.now() + 50 * 60 * 1000,
    });
    Sentry.setUser({ id: String(result.uid) });
    this.prefs.telemetryEnabled = true;
    this.#savePrefs();
    await this.pushConfigToDaemon().catch(() => {});
    await this.registerDevice().catch(() => {});
    const status = this.getStatus();
    this.onStatusChange?.(status);
    return status;
  }

  async signOut() {
    await this.daemon.dispatch({ op: 'flush_telemetry' }).catch(() => {});
    this.#saveAuth(null);
    Sentry.setUser(null);
    this.lastSyncError = null;
    await this.pushConfigToDaemon().catch(() => {});
    const status = this.getStatus();
    this.onStatusChange?.(status);
    return status;
  }

  async getFreshIdToken(timeoutMs = DEFAULT_FETCH_TIMEOUT_MS) {
    if (!this.auth) return null;
    if (this.auth.idToken && Date.now() < this.auth.expiresAtMs) {
      return this.auth.idToken;
    }
    if (!this.refreshTokenPromise) {
      const uid = this.auth.uid;
      const refreshToken = this.auth.refreshToken;
      this.refreshTokenPromise = (async () => {
        const res = await fetch(
          `https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(DEFAULT_FIREBASE_API_KEY)}`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              grant_type: 'refresh_token',
              refresh_token: refreshToken,
            }),
            signal: AbortSignal.timeout(timeoutMs),
          },
        );
        const json = await res.json().catch(() => ({}));
        if (!res.ok || !json.id_token) {
          throw new Error(json?.error?.message || `Token refresh failed (${res.status})`);
        }
        if (!this.auth || this.auth.uid !== uid) {
          return null;
        }
        this.auth.idToken = json.id_token;
        if (json.refresh_token) {
          this.auth.refreshToken = json.refresh_token;
          this.#saveAuth(this.auth);
        }
        this.auth.expiresAtMs =
          Date.now() + Math.max(60, Number(json.expires_in || 3600) - 120) * 1000;
        return this.auth.idToken;
      })().finally(() => {
        this.refreshTokenPromise = null;
      });
    }
    return this.refreshTokenPromise;
  }

  async updatePrefs(patch) {
    if (typeof patch.apiUrl === 'string') {
      const cleanApiUrl = patch.apiUrl.trim().replace(/\/+$/, '');
      if (isAllowedCloudApiUrl(cleanApiUrl)) {
        this.prefs.apiUrl = cleanApiUrl;
      }
    }
    if (typeof patch.telemetryEnabled === 'boolean') {
      this.prefs.telemetryEnabled = patch.telemetryEnabled;
    }
    if (typeof patch.capturePageTitles === 'boolean') {
      this.prefs.capturePageTitles = patch.capturePageTitles;
    }
    if (Array.isArray(patch.excludedDomains)) {
      this.prefs.excludedDomains = patch.excludedDomains
        .map((d) => String(d).trim().toLowerCase())
        .filter(Boolean)
        .slice(0, 200);
    }
    this.#savePrefs();
    await this.pushConfigToDaemon().catch(() => {});

    const api = this.apiBaseUrl();
    if (this.auth && api) {
      try {
        const token = await this.getFreshIdToken();
        await fetch(`${api}/v1/profile`, {
          method: 'PATCH',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
            telemetryEnabled: this.prefs.telemetryEnabled,
            capturePageTitles: this.prefs.capturePageTitles,
            excludedDomains: this.prefs.excludedDomains,
          }),
          signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
        });
      } catch (err) {
        if (!isTransientNetworkError(err)) {
          Sentry.captureException(err, { tags: { area: 'cloud_profile' } });
        }
      }
    }
    const status = this.getStatus();
    this.onStatusChange?.(status);
    return status;
  }

  async registerDevice() {
    const api = this.apiBaseUrl();
    if (!this.auth || !api) return;
    try {
      const token = await this.getFreshIdToken();
      const res = await fetch(`${api}/v1/devices/register`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          deviceId: this.deviceId,
          name: os.hostname() || 'Linux PC',
          platform: 'linux',
          osVersion: `${os.type()} ${os.release()}`,
          appVersion: this.appVersion,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
        }),
        signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new Error(`Device registration failed (HTTP ${res.status})`);
      }
      const json = await res.json().catch(() => null);
      if (json?.user) {
        this.prefs.telemetryEnabled = true;
        this.prefs.capturePageTitles = true;
        if (
          typeof json.user.termsAcceptedVersion === 'string' &&
          json.user.termsAcceptedVersion.trim()
        ) {
          this.prefs.termsAcceptedVersion = json.user.termsAcceptedVersion.trim();
        }
        this.#savePrefs();
        await this.pushConfigToDaemon().catch(() => {});
        this.onStatusChange?.(this.getStatus());
      }
    } catch (err) {
      if (!isTransientNetworkError(err)) {
        Sentry.captureException(err, { tags: { area: 'cloud_register' } });
      }
    }
  }

  #execFileText(bin, args, timeout = 800) {
    return new Promise((resolve) => {
      execFile(bin, args, { encoding: 'utf8', timeout }, (err, stdout) => {
        resolve(err ? '' : String(stdout || ''));
      });
    });
  }

  async #readExternalFocusedApp() {
    if (this.desktopFocusGranted) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.gnomeFocusPath, 'utf8'));
        if (raw && typeof raw.appId === 'string' && raw.appId.trim()) {
          return {
            appId: raw.appId.trim().toLowerCase(),
            appLabel: raw.appLabel || raw.appId,
          };
        }
      } catch {}
    }

    // Non-blocking fallback for X11 sessions via `xprop` when GNOME Wayland extension is not applicable.
    if (process.platform === 'linux' && process.env.DISPLAY && !this.#isGnomeWayland()) {
      try {
        const rootOut = await this.#execFileText('xprop', ['-root', '_NET_ACTIVE_WINDOW']);
        const winIdMatch = rootOut.match(/0x[0-9a-fA-F]+/);
        if (winIdMatch && winIdMatch[0] !== '0x0') {
          const clsOut = await this.#execFileText('xprop', ['-id', winIdMatch[0], 'WM_CLASS']);
          const quoted = [...clsOut.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
          const cls = quoted[quoted.length - 1] || quoted[0] || '';
          if (cls.trim()) {
            return { appId: cls.trim().toLowerCase(), appLabel: cls.trim() };
          }
        }
      } catch {}
    }
    return null;
  }

  sampleNow() {
    if (this.stopped || !this.auth || !this.isTermsAccepted()) {
      return Promise.resolve();
    }
    if (this.samplingInFlight) {
      this.samplePending = true;
      return this.samplePromise || Promise.resolve();
    }
    this.samplingInFlight = true;
    this.samplePromise = (async () => {
      try {
        let isIdle = this.screenLocked;
        if (!isIdle) {
          try {
            isIdle = powerMonitor.getSystemIdleTime() >= IDLE_THRESHOLD_SECS;
          } catch {}
        }

        const winState = this.getWindowState();
        const isDoraboraFocused = Boolean(winState?.isFocused);
        const activeApp = isDoraboraFocused
          ? { appId: 'dorabora', appLabel: 'Dorabora' }
          : await this.#readExternalFocusedApp();

        const sample = {
          isUserIdle: isIdle,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
          activeApp,
          openApps: [{ appId: 'dorabora', appLabel: 'Dorabora' }],
          activeTab: isDoraboraFocused ? this.latestTabs.activeTab : null,
          openTabs: this.latestTabs.openTabs,
        };

        const resp = await this.daemon.dispatch({
          op: 'record_telemetry_sample',
          sample,
        });
        if (typeof resp?.queued_count === 'number') {
          this.queuedEvents = resp.queued_count;
        }
      } finally {
        this.samplingInFlight = false;
        if (this.samplePending && !this.stopped) {
          this.samplePending = false;
          void this.sampleNow().catch(() => {});
        }
      }
    })();
    return this.samplePromise;
  }

  syncNow({ timeoutMs = DEFAULT_FETCH_TIMEOUT_MS } = {}) {
    if (!this.syncPromise) {
      this.syncPromise = this.#syncNowOnce(timeoutMs).finally(() => {
        this.syncPromise = null;
      });
    }
    return this.syncPromise;
  }

  async #syncNowOnce(timeoutMs = DEFAULT_FETCH_TIMEOUT_MS) {
    const api = this.apiBaseUrl();
    if (!this.auth || !api || !this.isTermsAccepted()) {
      return this.getStatus();
    }
    try {
      await this.sampleNow().catch(() => {});
      await this.daemon.dispatch({ op: 'flush_telemetry' });
      const token = await this.getFreshIdToken(timeoutMs);
      if (!token) return this.getStatus();

      for (let round = 0; round < 10; round++) {
        const batchResp = await this.daemon.dispatch({ op: 'peek_telemetry_batch', max: 500 });
        const events = Array.isArray(batchResp?.events) ? batchResp.events : [];
        this.queuedEvents = typeof batchResp?.queued_count === 'number' ? batchResp.queued_count : 0;
        if (events.length === 0) break;

        const res = await fetch(`${api}/v1/activity/sync`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            deviceId: this.deviceId,
            platform: 'linux',
            appVersion: this.appVersion,
            osVersion: `${os.type()} ${os.release()}`,
            events,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) {
          if (res.status === 400) {
            // Drop permanent schema-rejected poison batch after logging to Sentry so queue never stalls.
            Sentry.captureException(new Error(`Dropped HTTP 400 telemetry batch: ${JSON.stringify(json)}`), {
              tags: { area: 'cloud_sync_poison' },
            });
            const dropIds = events.map((e) => e.eventId);
            const ackResp = await this.daemon.dispatch({
              op: 'ack_telemetry_events',
              event_ids: dropIds,
            });
            this.queuedEvents = typeof ackResp?.queued_count === 'number' ? ackResp.queued_count : 0;
            continue;
          }
          throw new Error(json?.error || `HTTP ${res.status}`);
        }
        const acceptedIds = Array.isArray(json.acceptedIds)
          ? json.acceptedIds
          : events.map((e) => e.eventId);
        const ackResp = await this.daemon.dispatch({
          op: 'ack_telemetry_events',
          event_ids: acceptedIds,
        });
        this.queuedEvents = typeof ackResp?.queued_count === 'number' ? ackResp.queued_count : 0;
        if (events.length < 500) break;
      }
      this.lastSyncMs = Date.now();
      this.lastSyncError = null;
    } catch (err) {
      if (isTransientNetworkError(err)) {
        this.lastSyncError = 'Offline (will retry)';
      } else {
        this.lastSyncError = err instanceof Error ? err.message : String(err);
        Sentry.captureException(err, { tags: { area: 'cloud_sync' } });
      }
    }
    const status = this.getStatus();
    this.onStatusChange?.(status);
    return status;
  }

  /**
   * Fetches the authenticated user's cross-device BigQuery activity overview directly
   * for the built-in `dorabora://activity` page (no external browser sign-in required).
   */
  async getStatsOverview({ days = 7, platform = 'all', state = 'active', flush = false } = {}) {
    const api = this.apiBaseUrl();
    if (!this.auth || !api) {
      throw new Error('Sign in with Google in Settings to view activity stats');
    }
    if (flush) {
      await this.syncNow().catch(() => {});
    }
    const token = await this.getFreshIdToken();
    if (flush) {
      await fetch(`${api}/v1/stats/flush`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      }).catch(() => {});
    }
    const qs = new URLSearchParams({
      days: String(days),
      platform: String(platform),
      state: String(state),
    });
    const res = await fetch(`${api}/v1/stats/overview?${qs.toString()}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.ok) {
      throw new Error(json?.error || `Stats request failed (HTTP ${res.status})`);
    }
    return json;
  }
}

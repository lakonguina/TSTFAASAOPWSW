/**
 * Desktop Firebase Auth (REST + safeStorage) and cross-device activity telemetry coordinator.
 * Crash & performance observability is handled natively by `@sentry/electron` (Crashpad).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as Sentry from '@sentry/electron/main';
import { app, powerMonitor, safeStorage } from 'electron';

const DEFAULT_FIREBASE_API_KEY =
  process.env.TST_FIREBASE_API_KEY || 'AIzaSyCl9t39O4izNle7ffinwX0kZ23PEpQmXFA';
const DEFAULT_CLOUD_API_URL = (
  process.env.TST_CLOUD_API_URL ||
  'https://europe-west1-tstfaasaopwsw.cloudfunctions.net/api'
)
  .trim()
  .replace(/\/+$/, '');
const IDLE_THRESHOLD_SECS = 60;
const SAMPLE_INTERVAL_MS = 15_000;
const SYNC_INTERVAL_MS = 15 * 60 * 1000;

export class DesktopCloudManager {
  constructor({ daemon, getWindowState, appVersion }) {
    this.daemon = daemon;
    this.getWindowState = getWindowState;
    this.appVersion = appVersion;

    this.stateDir = app.getPath('userData');
    this.authPath = path.join(this.stateDir, 'cloud-auth.json');
    this.prefsPath = path.join(this.stateDir, 'cloud-prefs.json');
    this.deviceIdPath = path.join(this.stateDir, 'device-id.txt');
    this.gnomeFocusPath = path.join(
      process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
      'tstfaasaopwsw',
      'active-window.json',
    );

    this.deviceId = this.#loadOrCreateDeviceId();
    this.auth = this.#loadAuth();
    this.prefs = this.#loadPrefs();
    this.latestTabs = { activeTab: null, openTabs: [] };
    this.lastSyncMs = 0;
    this.lastSyncError = null;
    this.queuedEvents = 0;

    this.sampleTimer = null;
    this.syncTimer = null;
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
      telemetryEnabled: false,
      capturePageTitles: true,
      excludedDomains: [],
    };
    try {
      const parsed = JSON.parse(fs.readFileSync(this.prefsPath, 'utf8'));
      return {
        apiUrl:
          typeof parsed.apiUrl === 'string' && parsed.apiUrl.trim()
            ? parsed.apiUrl.trim().replace(/\/+$/, '')
            : defaults.apiUrl,
        telemetryEnabled: Boolean(parsed.telemetryEnabled),
        capturePageTitles: parsed.capturePageTitles !== false,
        excludedDomains: Array.isArray(parsed.excludedDomains)
          ? parsed.excludedDomains.map(String).filter(Boolean).slice(0, 200)
          : [],
      };
    } catch {
      return defaults;
    }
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
    return (this.prefs.apiUrl || DEFAULT_CLOUD_API_URL).trim().replace(/\/+$/, '');
  }

  getStatus() {
    return {
      signedIn: Boolean(this.auth),
      uid: this.auth?.uid ?? null,
      email: this.auth?.email ?? null,
      deviceId: this.deviceId,
      apiUrl: this.apiBaseUrl(),
      telemetryEnabled: this.prefs.telemetryEnabled,
      capturePageTitles: this.prefs.capturePageTitles,
      excludedDomains: this.prefs.excludedDomains,
      queuedEvents: this.queuedEvents,
      lastSyncMs: this.lastSyncMs || null,
      lastSyncError: this.lastSyncError,
    };
  }

  updateOpenTabs(payload) {
    if (!payload || typeof payload !== 'object') return;
    this.latestTabs = {
      activeTab: payload.activeTab ?? null,
      openTabs: Array.isArray(payload.openTabs) ? payload.openTabs : [],
    };
  }

  async start() {
    await this.pushConfigToDaemon().catch(() => {});
    if (this.auth) {
      Sentry.setUser({ id: this.auth.uid });
      this.registerDevice().catch(() => {});
    }

    this.sampleTimer = setInterval(() => {
      this.sampleNow().catch(() => {});
    }, SAMPLE_INTERVAL_MS);
    this.syncTimer = setInterval(() => {
      this.syncNow().catch(() => {});
    }, SYNC_INTERVAL_MS);
  }

  async shutdown() {
    if (this.sampleTimer) clearInterval(this.sampleTimer);
    if (this.syncTimer) clearInterval(this.syncTimer);
    try {
      await this.daemon.dispatch({ op: 'flush_telemetry' });
      await this.syncNow();
    } catch {}
  }

  async pushConfigToDaemon() {
    const resp = await this.daemon.dispatch({
      op: 'set_telemetry_config',
      device_id: this.deviceId,
      config: {
        enabled: Boolean(this.auth && this.prefs.telemetryEnabled),
        capturePageTitles: this.prefs.capturePageTitles,
        excludedDomains: this.prefs.excludedDomains,
      },
    });
    if (typeof resp?.queued_count === 'number') {
      this.queuedEvents = resp.queued_count;
    }
  }

  async #firebaseAuthCall(endpoint, body) {
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/${endpoint}?key=${encodeURIComponent(DEFAULT_FIREBASE_API_KEY)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const code = json?.error?.message || `HTTP ${res.status}`;
      throw new Error(code);
    }
    return json;
  }

  async signUp(email, password) {
    const res = await this.#firebaseAuthCall('accounts:signUp', {
      email: String(email || '').trim(),
      password: String(password || ''),
      returnSecureToken: true,
    });
    this.#saveAuth({
      uid: res.localId,
      email: res.email,
      refreshToken: res.refreshToken,
      idToken: res.idToken,
      expiresAtMs: Date.now() + Math.max(60, Number(res.expiresIn || 3600) - 120) * 1000,
    });
    Sentry.setUser({ id: res.localId });
    this.prefs.telemetryEnabled = true;
    this.#savePrefs();
    await this.pushConfigToDaemon().catch(() => {});
    await this.registerDevice().catch(() => {});
    return this.getStatus();
  }

  async signIn(email, password) {
    const res = await this.#firebaseAuthCall('accounts:signInWithPassword', {
      email: String(email || '').trim(),
      password: String(password || ''),
      returnSecureToken: true,
    });
    this.#saveAuth({
      uid: res.localId,
      email: res.email,
      refreshToken: res.refreshToken,
      idToken: res.idToken,
      expiresAtMs: Date.now() + Math.max(60, Number(res.expiresIn || 3600) - 120) * 1000,
    });
    Sentry.setUser({ id: res.localId });
    this.prefs.telemetryEnabled = true;
    this.#savePrefs();
    await this.pushConfigToDaemon().catch(() => {});
    await this.registerDevice().catch(() => {});
    return this.getStatus();
  }

  async signOut() {
    await this.daemon.dispatch({ op: 'flush_telemetry' }).catch(() => {});
    this.#saveAuth(null);
    Sentry.setUser(null);
    this.lastSyncError = null;
    await this.pushConfigToDaemon().catch(() => {});
    return this.getStatus();
  }

  async getFreshIdToken() {
    if (!this.auth) return null;
    if (this.auth.idToken && Date.now() < this.auth.expiresAtMs) {
      return this.auth.idToken;
    }
    const res = await fetch(
      `https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(DEFAULT_FIREBASE_API_KEY)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: this.auth.refreshToken,
        }),
      },
    );
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.id_token) {
      throw new Error(json?.error?.message || `Token refresh failed (${res.status})`);
    }
    this.auth.idToken = json.id_token;
    if (json.refresh_token) {
      this.auth.refreshToken = json.refresh_token;
      this.#saveAuth(this.auth);
    }
    this.auth.expiresAtMs = Date.now() + Math.max(60, Number(json.expires_in || 3600) - 120) * 1000;
    return this.auth.idToken;
  }

  async updatePrefs(patch) {
    if (typeof patch.apiUrl === 'string') {
      this.prefs.apiUrl = patch.apiUrl.trim().replace(/\/+$/, '');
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
        });
      } catch {}
    }
    return this.getStatus();
  }

  async registerDevice() {
    const api = this.apiBaseUrl();
    if (!this.auth || !api) return;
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
    });
    if (!res.ok) return;
    const json = await res.json().catch(() => null);
    if (json?.user) {
      this.prefs.telemetryEnabled = Boolean(json.user.telemetryEnabled);
      this.prefs.capturePageTitles = json.user.capturePageTitles !== false;
      if (Array.isArray(json.user.excludedDomains)) {
        this.prefs.excludedDomains = json.user.excludedDomains;
      }
      this.#savePrefs();
      await this.pushConfigToDaemon().catch(() => {});
    }
  }

  #readExternalFocusedApp() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.gnomeFocusPath, 'utf8'));
      if (raw && typeof raw.appId === 'string' && raw.appId.trim()) {
        return {
          appId: raw.appId.trim().toLowerCase(),
          appLabel: raw.appLabel || raw.appId,
        };
      }
    } catch {}
    return null;
  }

  async sampleNow() {
    if (!this.auth || !this.prefs.telemetryEnabled) return;
    let isIdle = false;
    try {
      isIdle = powerMonitor.getSystemIdleTime() >= IDLE_THRESHOLD_SECS;
    } catch {}

    const winState = this.getWindowState();
    const isTstFocused = Boolean(winState?.isFocused);
    const activeApp = isTstFocused
      ? { appId: 'tstfaasaopwsw', appLabel: 'TSTFAASAOPWSW' }
      : this.#readExternalFocusedApp();

    const sample = {
      isUserIdle: isIdle,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      activeApp,
      openApps: [{ appId: 'tstfaasaopwsw', appLabel: 'TSTFAASAOPWSW' }],
      activeTab: isTstFocused ? this.latestTabs.activeTab : null,
      openTabs: this.latestTabs.openTabs,
    };

    const resp = await this.daemon.dispatch({
      op: 'record_telemetry_sample',
      sample,
    });
    if (typeof resp?.queued_count === 'number') {
      this.queuedEvents = resp.queued_count;
    }
  }

  async syncNow() {
    const api = this.apiBaseUrl();
    if (!this.auth || !api) {
      return this.getStatus();
    }
    try {
      await this.daemon.dispatch({ op: 'flush_telemetry' });
      const batchResp = await this.daemon.dispatch({ op: 'peek_telemetry_batch', max: 500 });
      const events = Array.isArray(batchResp?.events) ? batchResp.events : [];
      this.queuedEvents = typeof batchResp?.queued_count === 'number' ? batchResp.queued_count : 0;
      if (events.length === 0) {
        this.lastSyncMs = Date.now();
        this.lastSyncError = null;
        return this.getStatus();
      }
      const token = await this.getFreshIdToken();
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
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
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
      this.lastSyncMs = Date.now();
      this.lastSyncError = null;
    } catch (err) {
      this.lastSyncError = err instanceof Error ? err.message : String(err);
      Sentry.captureException(err);
    }
    return this.getStatus();
  }
}

/**
 * Dorabora Manifest V3 Service Worker (Pure Chromium Host).
 *
 * Full parity with Desktop Electron `main.mjs` + `cloud.mjs`:
 * - Canonical `dorabora_core` RPC bridge via Chrome Native Messaging (`dorabora_nmh`)
 * - Exempt loopback proxy wiring (`get_proxy_info` -> `chrome.proxy.settings`) so
 *   feed-controlled sites (e.g. YouTube with Shorts hidden) load cleanly inside Dorabora
 *   while `/etc/hosts` + `nftables` block all other browsers/apps
 * - Instant `declarativeNetRequest` + `webNavigation.onBeforeNavigate` `check_url` blocking
 *   covering 80,000+ imported blocklists, URL path rules, schedules, and daily quotas
 * - Live active-tab usage quota countdown (`tick_usage`) & live `cosmetics_content.js` sync
 * - Full Cloud Account (1-click Google Sign-In inside the same Chrome window, Terms gate,
 *   `dorabora_daemon` telemetry batch sync to Cloud Run / BigQuery, Activity Overview,
 *   GNOME Wayland Focus Bridge, and default-browser control).
 */

const NATIVE_HOST = 'com.dorabora.daemon';
const TICK_ALARM = 'dorabora_tick_alarm';
const CLOUD_SYNC_ALARM = 'dorabora_cloud_sync_alarm';
const REQUIRED_TERMS_VERSION = '2026-12-23';
const FIREBASE_INIT_JSON_URL = 'https://dorabora.firebaseapp.com/__/firebase/init.json';
const DEFAULT_CLOUD_API_URL = 'https://europe-west1-dorabora.cloudfunctions.net/api';
let cachedFirebaseApiKey = '';
const MAX_DNR_RULES = 4500;
const MAX_FETCH_BYTES = 15 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;

async function sendDaemonRpc(payload) {
  try {
    const resp = await chrome.runtime.sendNativeMessage(NATIVE_HOST, payload);
    if (!resp || typeof resp !== 'object') {
      return { status: 'error', message: 'Empty response from dorabora_daemon' };
    }
    return resp;
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

function appPageUrl(hash) {
  return chrome.runtime.getURL(`ui/index.html#${hash}`);
}

function blockedPageUrl(targetUrl) {
  return `${appPageUrl('blocked')}?url=${encodeURIComponent(targetUrl)}`;
}

function isTransientNetworkError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return true;
  if (err.name === 'TypeError' && typeof err.message === 'string' && err.message.includes('fetch')) {
    return true;
  }
  return false;
}

function isBlockedSsrfHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '::1' || h === '::' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) {
    return true;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    ) {
      return true;
    }
  }
  return false;
}

function isAllowedCloudApiUrl(raw) {
  if (!raw) return true;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && Boolean(u.hostname);
  } catch {
    return false;
  }
}

async function fetchBoundedText(rawUrl, timeoutMs = 15_000) {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Only HTTP(S) URLs are allowed');
  }
  if (isBlockedSsrfHost(parsed.hostname)) {
    throw new Error('Blocked private or loopback host');
  }
  const res = await fetch(parsed.toString(), { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > MAX_FETCH_BYTES) {
    throw new Error('Response exceeds 15 MiB limit');
  }
  return text;
}

/**
 * Configures Chrome's proxy settings when `dorabora_daemon` runs its exempt loopback proxy,
 * allowing feed-controlled sites (e.g. YouTube with Shorts hidden) to resolve past `/etc/hosts`.
 */
async function syncDaemonProxyConfig() {
  const resp = await sendDaemonRpc({ op: 'get_proxy_info' });
  const proxyUrl = resp?.status === 'proxy_info' ? resp.proxy_url : null;
  const { activeProxyUrl = null } = await chrome.storage.session.get('activeProxyUrl');
  if (proxyUrl === activeProxyUrl) return;

  if (typeof proxyUrl === 'string' && proxyUrl.startsWith('http://')) {
    try {
      const u = new URL(proxyUrl);
      await chrome.proxy.settings.set({
        value: {
          mode: 'fixed_servers',
          rules: {
            singleProxy: {
              scheme: 'http',
              host: u.hostname,
              port: Number(u.port),
            },
            bypassList: ['localhost', '127.0.0.1', '[::1]'],
          },
        },
        scope: 'regular',
      });
      await chrome.storage.session.set({ activeProxyUrl: proxyUrl });
    } catch {}
  } else {
    try {
      await chrome.proxy.settings.clear({ scope: 'regular' });
      await chrome.storage.session.set({ activeProxyUrl: null });
    } catch {}
  }
}

/**
 * Syncs `blocked_web`, `enabled_elements`, and `remote_cosmetics` from `dorabora_core` Snapshot
 * into `chrome.declarativeNetRequest` and `chrome.storage.local`.
 */
async function applySnapshotState(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return;

  const activeElements = Array.isArray(snapshot.effective_enabled_elements)
    ? snapshot.effective_enabled_elements
    : Array.isArray(snapshot.enabled_elements)
      ? snapshot.enabled_elements
      : [];
  const activeBlockedWeb = Array.isArray(snapshot.effective_blocked_web)
    ? snapshot.effective_blocked_web
    : Array.isArray(snapshot.blocked_web)
      ? snapshot.blocked_web
      : [];

  await chrome.storage.local.set({
    enabledElements: activeElements,
    remoteCosmetics: Boolean(snapshot.remote_cosmetics),
    lastSnapshotAtMs: Date.now(),
  });

  if (Array.isArray(activeBlockedWeb)) {
    const existing = await chrome.declarativeNetRequest.getDynamicRules();
    const removeRuleIds = existing.map((r) => r.id);
    const addRules = [];
    let nextId = 1;

    for (const rawPattern of activeBlockedWeb) {
      if (nextId > MAX_DNR_RULES) break;
      const clean = String(rawPattern || '').trim().toLowerCase();
      if (!clean) continue;
      const urlFilter = clean.includes('/') ? `||${clean}` : `||${clean}^`;
      addRules.push({
        id: nextId++,
        priority: 1,
        action: {
          type: 'redirect',
          redirect: { url: blockedPageUrl(clean) },
        },
        condition: {
          urlFilter,
          resourceTypes: ['main_frame'],
        },
      });
    }

    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds,
      addRules,
    });
  }
}

async function syncAllFromDaemon() {
  await syncDaemonProxyConfig();
  const snapResp = await sendDaemonRpc({ op: 'get_snapshot' });
  if (snapResp?.status === 'snapshot' && snapResp.snapshot) {
    await applySnapshotState(snapResp.snapshot);
  }
}

/**
 * Authoritative URL check against `dorabora_core` (covers 80,000+ imported blocklists,
 * allowed-hours schedules, exhausted daily quotas, and URL path rules).
 */
async function enforceTabUrlCheck(tabId, rawUrl) {
  if (!rawUrl || (!rawUrl.startsWith('http://') && !rawUrl.startsWith('https://'))) {
    return;
  }
  const resp = await sendDaemonRpc({ op: 'check_url', url: rawUrl });
  if (resp?.status === 'url_check' && resp.blocked) {
    try {
      await chrome.tabs.update(tabId, { url: blockedPageUrl(rawUrl) });
      const u = new URL(rawUrl);
      const host = u.hostname.toLowerCase().replace(/^www\./, '');
      if (host) {
        await sendDaemonRpc({
          op: 'record_instant_event',
          event: {
            kind: 'block_hit',
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
            host,
            extra: { hit: { source: 'chromium_nav', target: host } },
            dedupKey: `hit:chromium_nav:${host}`,
            dedupWindowMs: 5000,
          },
        });
      }
    } catch {}
  }
}

// ============================================================================
// Cloud Account, Firebase Auth Refresh, & BigQuery Activity Sync
// ============================================================================

async function getOrCreateDeviceId() {
  const { cloudDeviceId } = await chrome.storage.local.get('cloudDeviceId');
  if (typeof cloudDeviceId === 'string' && cloudDeviceId.length >= 8) {
    return cloudDeviceId;
  }
  const hostInfo = await sendDaemonRpc({ nmh_op: 'nmh_host_info' });
  const rawHost = String(hostInfo?.hostname || 'pc')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, 20);
  const randBytes = new Uint8Array(6);
  crypto.getRandomValues(randBytes);
  const hex = Array.from(randBytes, (b) => b.toString(16).padStart(2, '0')).join('');
  const created = `linux-${rawHost || 'pc'}-${hex}`;
  await chrome.storage.local.set({ cloudDeviceId: created });
  return created;
}

async function getCloudState() {
  const stored = await chrome.storage.local.get([
    'cloudAuth',
    'cloudPrefs',
    'cloudLastSyncMs',
    'cloudLastSyncError',
    'cloudQueuedEvents',
  ]);
  const prefs = {
    apiUrl: DEFAULT_CLOUD_API_URL,
    telemetryEnabled: true,
    capturePageTitles: true,
    excludedDomains: [],
    termsAcceptedVersion: null,
    ...(stored.cloudPrefs || {}),
  };
  if (!isAllowedCloudApiUrl(prefs.apiUrl)) {
    prefs.apiUrl = DEFAULT_CLOUD_API_URL;
  }
  return {
    auth: stored.cloudAuth || null,
    prefs,
    lastSyncMs: stored.cloudLastSyncMs || null,
    lastSyncError: stored.cloudLastSyncError || null,
    queuedEvents: typeof stored.cloudQueuedEvents === 'number' ? stored.cloudQueuedEvents : 0,
  };
}

async function pushTelemetryConfigToDaemon() {
  const deviceId = await getOrCreateDeviceId();
  const { auth, prefs } = await getCloudState();
  const focusInfo = await sendDaemonRpc({ nmh_op: 'nmh_desktop_focus_status' });
  const enabled = Boolean(auth?.uid && prefs.termsAcceptedVersion === REQUIRED_TERMS_VERSION);
  const resp = await sendDaemonRpc({
    op: 'set_telemetry_config',
    device_id: deviceId,
    focus_file_path: typeof focusInfo?.focusFilePath === 'string' ? focusInfo.focusFilePath : null,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    config: {
      enabled,
      capturePageTitles: true,
      excludedDomains: [],
    },
  });
  if (typeof resp?.queued_count === 'number') {
    await chrome.storage.local.set({ cloudQueuedEvents: resp.queued_count });
  }
}

async function buildCloudStatus() {
  const deviceId = await getOrCreateDeviceId();
  const { auth, prefs, lastSyncMs, lastSyncError, queuedEvents } = await getCloudState();
  const focusInfo = await sendDaemonRpc({ nmh_op: 'nmh_desktop_focus_status' });
  return {
    signedIn: Boolean(auth?.uid),
    uid: auth?.uid || null,
    email: auth?.email || null,
    deviceId,
    apiUrl: (prefs.apiUrl || DEFAULT_CLOUD_API_URL).replace(/\/+$/, ''),
    telemetryEnabled: Boolean(prefs.telemetryEnabled),
    capturePageTitles: true,
    excludedDomains: [],
    queuedEvents,
    lastSyncMs,
    lastSyncError,
    usageAccessGranted: true,
    notificationAccessGranted: true,
    locationGranted: true,
    desktopFocusGranted: focusInfo?.desktopFocusGranted ?? true,
    desktopFocusNeedsRelogin: Boolean(focusInfo?.desktopFocusNeedsRelogin),
    termsAcceptedVersion: prefs.termsAcceptedVersion || null,
    requiredTermsVersion: REQUIRED_TERMS_VERSION,
    isDefaultBrowser: Boolean(focusInfo?.isDefaultBrowser),
  };
}

async function broadcastCloudStatus() {
  const status = await buildCloudStatus();
  chrome.runtime.sendMessage({ type: 'cloud_status_changed', payload: status }).catch(() => {});
  return status;
}

async function resolveFirebaseWebApiKey() {
  if (cachedFirebaseApiKey) return cachedFirebaseApiKey;
  const { firebaseWebApiKey } = await chrome.storage.local.get('firebaseWebApiKey');
  if (typeof firebaseWebApiKey === 'string' && firebaseWebApiKey.length >= 20) {
    cachedFirebaseApiKey = firebaseWebApiKey;
    return cachedFirebaseApiKey;
  }
  const res = await fetch(FIREBASE_INIT_JSON_URL, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const json = await res.json().catch(() => ({}));
  const key = typeof json?.apiKey === 'string' ? json.apiKey.trim() : '';
  if (!res.ok || key.length < 20) {
    throw new Error(`Could not fetch Firebase Web config (${res.status})`);
  }
  cachedFirebaseApiKey = key;
  await chrome.storage.local.set({ firebaseWebApiKey: key });
  return key;
}

async function getFreshIdToken() {
  const { auth } = await getCloudState();
  if (!auth?.refreshToken || !auth?.uid) return null;
  if (auth.idToken && auth.expiresAtMs && Date.now() < auth.expiresAtMs) {
    return auth.idToken;
  }
  const apiKey = await resolveFirebaseWebApiKey();
  const res = await fetch(
    `https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: auth.refreshToken,
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    },
  );
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.id_token) {
    throw new Error(json?.error?.message || `Token refresh failed (${res.status})`);
  }
  const updatedAuth = {
    ...auth,
    idToken: json.id_token,
    refreshToken: json.refresh_token || auth.refreshToken,
    expiresAtMs: Date.now() + Math.max(60, Number(json.expires_in || 3600) - 120) * 1000,
  };
  await chrome.storage.local.set({ cloudAuth: updatedAuth });
  return updatedAuth.idToken;
}

async function registerCloudDevice() {
  const { auth, prefs } = await getCloudState();
  if (!auth?.uid) return;
  const api = (prefs.apiUrl || DEFAULT_CLOUD_API_URL).replace(/\/+$/, '');
  try {
    const token = await getFreshIdToken();
    if (!token) return;
    const deviceId = await getOrCreateDeviceId();
    const hostInfo = await sendDaemonRpc({ nmh_op: 'nmh_host_info' });
    const manifest = chrome.runtime.getManifest();
    const res = await fetch(`${api}/v1/devices/register`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        deviceId,
        name: hostInfo?.hostname || 'Linux PC',
        platform: 'linux',
        osVersion: hostInfo?.osVersion || 'Linux',
        appVersion: manifest.version,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const json = await res.json().catch(() => null);
    if (res.ok && json?.user?.termsAcceptedVersion) {
      await chrome.storage.local.set({
        cloudPrefs: {
          ...prefs,
          telemetryEnabled: true,
          capturePageTitles: true,
          termsAcceptedVersion: String(json.user.termsAcceptedVersion).trim(),
        },
      });
      await pushTelemetryConfigToDaemon();
    }
  } catch {}
}

async function signInWithGoogleNativeTab(senderTab) {
  const oauthResult = await new Promise((resolve, reject) => {
    let authTabId = null;
    let settled = false;
    const port = chrome.runtime.connectNative(NATIVE_HOST);

    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      try {
        port.disconnect();
      } catch {}
      if (authTabId !== null) {
        chrome.tabs.remove(authTabId).catch(() => {});
      }
      if (senderTab?.id) {
        chrome.tabs.update(senderTab.id, { active: true }).catch(() => {});
      }
      if (err) reject(err);
      else resolve(data);
    };

    port.onMessage.addListener((msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.status === 'oauth_listening' && typeof msg.auth_url === 'string') {
        chrome.tabs
          .create({ url: msg.auth_url, active: true })
          .then((created) => {
            authTabId = created?.id ?? null;
          })
          .catch((e) => finish(e));
      } else if (msg.status === 'oauth_complete') {
        finish(null, msg);
      } else if (msg.status === 'error') {
        finish(new Error(msg.message || 'Google Sign-In failed'));
      }
    });

    port.onDisconnect.addListener(() => {
      const lastErr = chrome.runtime.lastError;
      finish(new Error(lastErr?.message || 'Google Sign-In cancelled'));
    });

    port.postMessage({ nmh_op: 'nmh_oauth_listen' });
  });

  const { prefs } = await getCloudState();
  await chrome.storage.local.set({
    cloudAuth: {
      uid: String(oauthResult.uid),
      email: String(oauthResult.email || ''),
      refreshToken: String(oauthResult.refreshToken),
      idToken: String(oauthResult.idToken || ''),
      expiresAtMs: Date.now() + 50 * 60 * 1000,
    },
    cloudPrefs: {
      ...prefs,
      telemetryEnabled: true,
    },
    cloudLastSyncError: null,
  });

  await pushTelemetryConfigToDaemon();
  await registerCloudDevice();
  return broadcastCloudStatus();
}

async function syncTelemetryToCloud() {
  const { auth, prefs } = await getCloudState();
  if (!auth?.uid || prefs.termsAcceptedVersion !== REQUIRED_TERMS_VERSION) {
    return buildCloudStatus();
  }
  const api = (prefs.apiUrl || DEFAULT_CLOUD_API_URL).replace(/\/+$/, '');
  try {
    await sampleTelemetryAndQuotaTick();
    await sendDaemonRpc({ op: 'flush_telemetry' });
    const token = await getFreshIdToken();
    if (!token) return buildCloudStatus();
    const deviceId = await getOrCreateDeviceId();
    const hostInfo = await sendDaemonRpc({ nmh_op: 'nmh_host_info' });
    const manifest = chrome.runtime.getManifest();

    for (let round = 0; round < 10; round++) {
      const batchResp = await sendDaemonRpc({ op: 'peek_telemetry_batch', max: 500 });
      const events = Array.isArray(batchResp?.events) ? batchResp.events : [];
      const queuedCount = typeof batchResp?.queued_count === 'number' ? batchResp.queued_count : 0;
      await chrome.storage.local.set({ cloudQueuedEvents: queuedCount });
      if (events.length === 0) break;

      const res = await fetch(`${api}/v1/activity/sync`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          deviceId,
          platform: 'linux',
          appVersion: manifest.version,
          osVersion: hostInfo?.osVersion || 'Linux',
          events,
        }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 400) {
          const dropIds = events.map((e) => e.eventId);
          const ackResp = await sendDaemonRpc({ op: 'ack_telemetry_events', event_ids: dropIds });
          await chrome.storage.local.set({
            cloudQueuedEvents: typeof ackResp?.queued_count === 'number' ? ackResp.queued_count : 0,
          });
          continue;
        }
        throw new Error(json?.error || `HTTP ${res.status}`);
      }
      const acceptedIds = Array.isArray(json.acceptedIds)
        ? json.acceptedIds
        : events.map((e) => e.eventId);
      const ackResp = await sendDaemonRpc({ op: 'ack_telemetry_events', event_ids: acceptedIds });
      await chrome.storage.local.set({
        cloudQueuedEvents: typeof ackResp?.queued_count === 'number' ? ackResp.queued_count : 0,
      });
      if (events.length < 500) break;
    }

    await chrome.storage.local.set({
      cloudLastSyncMs: Date.now(),
      cloudLastSyncError: null,
    });
  } catch (err) {
    await chrome.storage.local.set({
      cloudLastSyncError: isTransientNetworkError(err)
        ? 'Offline (will retry)'
        : err instanceof Error
          ? err.message
          : String(err),
    });
  }
  return broadcastCloudStatus();
}

async function fetchCloudStatsOverview({ days = 7, platform = 'all', state = 'active', flush = false } = {}) {
  const { auth, prefs } = await getCloudState();
  const api = (prefs.apiUrl || DEFAULT_CLOUD_API_URL).replace(/\/+$/, '');
  if (!auth?.uid) {
    throw new Error('Sign in with Google in Settings to view activity stats');
  }
  if (flush) {
    await syncTelemetryToCloud().catch(() => {});
  }
  const token = await getFreshIdToken();
  if (flush) {
    await fetch(`${api}/v1/stats/flush`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    }).catch(() => {});
  }
  const qs = new URLSearchParams({
    days: String(days),
    platform: String(platform),
    state: String(state),
  });
  const res = await fetch(`${api}/v1/stats/overview?${qs.toString()}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.ok) {
    throw new Error(json?.error || `Stats request failed (HTTP ${res.status})`);
  }
  return json;
}

// ============================================================================
// Telemetry Sampling & Active Web Quota Metering
// ============================================================================

async function sampleTelemetryAndQuotaTick() {
  try {
    const idleState = await chrome.idle.queryState(60);
    const isIdle = idleState !== 'active';
    const allTabs = await chrome.tabs.query({});
    const focusedWin = await chrome.windows.getLastFocused({ populate: false }).catch(() => null);
    const browserFocused = Boolean(focusedWin?.focused);
    const activeTabObj = allTabs.find(
      (t) => t.active && (!focusedWin || t.windowId === focusedWin.id),
    );

    // 1. Live daily quota metering on the active HTTP(S) tab while user is active & focused.
    const nowMs = Date.now();
    const { lastQuotaTickAtMs = 0 } = await chrome.storage.session.get('lastQuotaTickAtMs');
    const elapsedSec =
      lastQuotaTickAtMs > 0
        ? Math.min(35, Math.max(1, Math.round((nowMs - lastQuotaTickAtMs) / 1000)))
        : 15;
    await chrome.storage.session.set({ lastQuotaTickAtMs: nowMs });

    if (
      !isIdle &&
      browserFocused &&
      activeTabObj?.id &&
      activeTabObj.url &&
      /^https?:\/\//i.test(activeTabObj.url)
    ) {
      const tickResp = await sendDaemonRpc({
        op: 'tick_usage',
        url: activeTabObj.url,
        seconds: elapsedSec,
      });
      if (tickResp?.status === 'tick_result') {
        if (Array.isArray(tickResp.newly_hidden_elements) && tickResp.newly_hidden_elements.length > 0) {
          await syncAllFromDaemon();
        }
        if (tickResp.url_now_blocked) {
          await chrome.tabs.update(activeTabObj.id, { url: blockedPageUrl(activeTabObj.url) });
        }
      }
    }

    // 2. Cross-device telemetry sample (enriched by dorabora_daemon with /proc apps & Linux context).
    const toTabSample = (t) => {
      if (!t?.url || !/^https?:\/\//i.test(t.url)) return null;
      return {
        url: t.url,
        title: String(t.title || '').slice(0, 120),
        incognito: Boolean(t.incognito),
        referrerHost: 'direct',
        audible: Boolean(t.audible),
      };
    };
    const openTabs = allTabs.map(toTabSample).filter(Boolean);
    const activeTab = toTabSample(activeTabObj);

    const sampleResp = await sendDaemonRpc({
      op: 'record_telemetry_sample',
      sample: {
        isUserIdle: isIdle,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
        activeApp: browserFocused ? { appId: 'dorabora', appLabel: 'Dorabora' } : null,
        openApps: [{ appId: 'dorabora', appLabel: 'Dorabora' }],
        activeTab: browserFocused ? activeTab : null,
        openTabs,
      },
    });
    if (typeof sampleResp?.queued_count === 'number') {
      await chrome.storage.local.set({ cloudQueuedEvents: sampleResp.queued_count });
    }
  } catch {}
}

function isControlSpaceUrl(url) {
  const extPrefix = chrome.runtime.getURL('ui/index.html');
  return Boolean(
    url &&
      url.startsWith(extPrefix) &&
      (url.includes('#blocking') || url.includes('#settings')),
  );
}

async function openOrFocusDoraboraSpace(space, senderTab) {
  if (space === 'browser') {
    const { lastBrowserTabId } = await chrome.storage.session.get('lastBrowserTabId');
    if (typeof lastBrowserTabId === 'number') {
      try {
        const target = await chrome.tabs.get(lastBrowserTabId);
        if (target?.id && !isControlSpaceUrl(target.url)) {
          await chrome.tabs.update(target.id, { active: true });
          await chrome.windows.update(target.windowId, { focused: true });
          return;
        }
      } catch {}
    }
    const tabs = await chrome.tabs.query({ currentWindow: true });
    const webTab = tabs.find((t) => !isControlSpaceUrl(t.url));
    if (webTab?.id) {
      await chrome.tabs.update(webTab.id, { active: true });
    } else {
      await chrome.tabs.create({});
    }
    return;
  }

  if (senderTab?.id && !isControlSpaceUrl(senderTab.url)) {
    await chrome.storage.session.set({ lastBrowserTabId: senderTab.id });
  }
  const targetUrl = appPageUrl(space === 'settings' ? 'settings' : 'blocking');
  const tabs = await chrome.tabs.query({ currentWindow: true });
  const existing = tabs.find((t) => isControlSpaceUrl(t.url));
  if (existing?.id) {
    await chrome.tabs.update(existing.id, { url: targetUrl, active: true });
  } else {
    await chrome.tabs.create({ url: targetUrl, active: true });
  }
}

function isStartupBlankOrNativeNewTab(url) {
  if (!url) return false;
  return (
    url === 'about:blank' ||
    url === 'chrome://newtab/' ||
    url === 'chrome://newtab' ||
    url.startsWith('chrome://new-tab-page')
  );
}

const replacedStartupTabIds = new Set();

async function replaceWithDoraboraNewTab(tab) {
  if (!tab?.id || replacedStartupTabIds.has(tab.id)) return;
  replacedStartupTabIds.add(tab.id);
  try {
    // Creating a fresh chrome://newtab/ tab after the extension is loaded guarantees
    // Chromium resolves chrome_url_overrides.newtab (`ui/newtab.html`) with an empty
    // focused omnibox; tabs.update({ url: 'chrome://newtab/' }) on an already-committed
    // chrome://newtab/ tab is a same-URL no-op in Chromium.
    const created = await chrome.tabs.create({
      windowId: tab.windowId,
      index: tab.index,
      url: 'chrome://newtab/',
      active: tab.active,
    });
    if (created?.id) {
      await chrome.tabs.remove(tab.id).catch(() => {});
    }
  } catch {
    replacedStartupTabIds.delete(tab.id);
  }
}

/**
 * Replaces any startup tab that fell back to `about:blank` or Chromium's native
 * `chrome://new-tab-page/` during the `--load-extension` startup race. Uses
 * `chrome.runtime.getContexts` so tabs already rendering `ui/newtab.html` are untouched.
 */
async function upgradeDefaultNewTabs() {
  try {
    let extTabIds = new Set();
    if (typeof chrome.runtime.getContexts === 'function') {
      const contexts = await chrome.runtime.getContexts({ contextTypes: ['TAB'] });
      extTabIds = new Set(
        contexts
          .map((c) => c.tabId)
          .filter((id) => typeof id === 'number' && id >= 0),
      );
    }
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (!tab.id || extTabIds.has(tab.id) || replacedStartupTabIds.has(tab.id)) continue;
      if (isStartupBlankOrNativeNewTab(tab.url) || isStartupBlankOrNativeNewTab(tab.pendingUrl)) {
        await replaceWithDoraboraNewTab(tab);
      }
    }
  } catch {}
}

function scheduleStartupNewTabUpgrade() {
  void upgradeDefaultNewTabs();
  setTimeout(() => void upgradeDefaultNewTabs(), 150);
  setTimeout(() => void upgradeDefaultNewTabs(), 500);
  setTimeout(() => void upgradeDefaultNewTabs(), 1200);
  setTimeout(() => void upgradeDefaultNewTabs(), 2500);
}

async function bootstrapAlarmsAndState() {
  await chrome.alarms.create(TICK_ALARM, { periodInMinutes: 0.25 });
  await chrome.alarms.create(CLOUD_SYNC_ALARM, { periodInMinutes: 15 });
  scheduleStartupNewTabUpgrade();
  await pushTelemetryConfigToDaemon().catch(() => {});
  await syncAllFromDaemon();
}

// Upgrade any default Chromium new-tab opened before the SW woke up.
scheduleStartupNewTabUpgrade();

chrome.windows.onCreated.addListener(() => {
  scheduleStartupNewTabUpgrade();
});

chrome.tabs.onCreated.addListener(async (tab) => {
  if (tab.id && (tab.pendingUrl?.startsWith('chrome://new-tab-page') || tab.url?.startsWith('chrome://new-tab-page'))) {
    await replaceWithDoraboraNewTab(tab);
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  await bootstrapAlarmsAndState();
});

chrome.runtime.onStartup.addListener(async () => {
  await bootstrapAlarmsAndState();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === TICK_ALARM) {
    await sampleTelemetryAndQuotaTick();
    await syncAllFromDaemon();
  } else if (alarm.name === CLOUD_SYNC_ALARM) {
    await syncTelemetryToCloud();
  }
});

chrome.action.onClicked.addListener(async (tab) => {
  await openOrFocusDoraboraSpace('blocking', tab);
});

chrome.webNavigation.onBeforeNavigate.addListener(async (details) => {
  if (details.frameId !== 0) return;
  await enforceTabUrlCheck(details.tabId, details.url);
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.url && changeInfo.url.startsWith('chrome://new-tab-page')) {
    await replaceWithDoraboraNewTab(tab);
    return;
  }
  if (changeInfo.url) {
    await enforceTabUrlCheck(tabId, changeInfo.url);
  }
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab && !isControlSpaceUrl(tab.url)) {
      await chrome.storage.session.set({ lastBrowserTabId: tabId });
    }
  } catch {}
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    if (!message || typeof message !== 'object') {
      sendResponse({ ok: false, error: 'Invalid message' });
      return;
    }

    if (message.type === 'daemon_rpc') {
      const resp = await sendDaemonRpc(message.payload);
      if (resp?.status === 'snapshot' && resp.snapshot) {
        await applySnapshotState(resp.snapshot);
      } else if (resp?.status === 'created_list' && resp.snapshot) {
        await applySnapshotState(resp.snapshot);
      }
      sendResponse(resp);
      return;
    }

    if (message.type === 'get_host_info') {
      const resp = await sendDaemonRpc({ nmh_op: 'nmh_host_info' });
      const manifest = chrome.runtime.getManifest();
      sendResponse({
        platform: 'desktop',
        inlineWebview: false,
        appVersion: resp?.appVersion || manifest.version,
        coreVersion: resp?.coreVersion || manifest.version,
        isDev: Boolean(resp?.isDev),
        devSystemDaemon: false,
        enforcementActive: Boolean(resp?.enforcementActive),
        enforcementSummary:
          resp?.enforcementSummary || 'Pure Chromium + dorabora_daemon',
        webviewPartition: '',
        chromeExtension: true,
      });
      return;
    }

    if (message.type === 'get_installed_apps') {
      const resp = await sendDaemonRpc({ nmh_op: 'nmh_installed_apps' });
      sendResponse({ apps: Array.isArray(resp?.apps) ? resp.apps : [] });
      return;
    }

    if (message.type === 'import_blocklist_url') {
      try {
        const cleanUrl = String(message.url || '').trim();
        const rawText = await fetchBoundedText(cleanUrl, 20_000);
        const resp = await sendDaemonRpc({
          op: 'import_blocklist_text',
          name: String(message.name || '').trim() || 'Imported list',
          source_url: cleanUrl,
          raw_text: rawText,
          target_list_id: message.targetListId || null,
        });
        if (resp?.status === 'snapshot' && resp.snapshot) {
          await applySnapshotState(resp.snapshot);
          sendResponse({ ok: true, snapshot: resp.snapshot });
          return;
        }
        sendResponse({ ok: false, error: resp?.message || 'Import failed' });
      } catch (err) {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (message.type === 'fetch_suggestions') {
      const q = String(message.query || '').trim();
      if (q.length < 2) {
        sendResponse({ suggestions: [] });
        return;
      }
      try {
        const raw = await fetchBoundedText(
          `https://suggestqueries.google.com/complete/search?client=chrome&q=${encodeURIComponent(q)}`,
          1500,
        );
        const parsed = JSON.parse(raw);
        sendResponse({
          suggestions: Array.isArray(parsed?.[1]) ? parsed[1].slice(0, 6) : [],
        });
      } catch {
        sendResponse({ suggestions: [] });
      }
      return;
    }

    if (message.type === 'open_downloads_folder') {
      await chrome.tabs.create({ url: 'chrome://downloads' });
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'clear_site_data') {
      try {
        const origin = new URL(String(message.url || '')).origin;
        await chrome.browsingData.remove(
          { origins: [origin] },
          { cookies: true, localStorage: true, cacheStorage: true, indexedDB: true },
        );
      } catch {}
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'switch_space') {
      await openOrFocusDoraboraSpace(String(message.space || 'blocking'), sender.tab);
      sendResponse({ ok: true });
      return;
    }

    // Cloud Account & Cross-Device Activity Telemetry endpoints
    if (message.type === 'cloud_get_status') {
      sendResponse({ status: await buildCloudStatus() });
      return;
    }

    if (message.type === 'cloud_sign_in_google') {
      try {
        const status = await signInWithGoogleNativeTab(sender.tab);
        sendResponse({ ok: true, status });
      } catch (err) {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (message.type === 'cloud_sign_out') {
      await sendDaemonRpc({ op: 'flush_telemetry' });
      await chrome.storage.local.remove(['cloudAuth', 'cloudLastSyncError']);
      await pushTelemetryConfigToDaemon();
      sendResponse({ status: await broadcastCloudStatus() });
      return;
    }

    if (message.type === 'cloud_accept_terms') {
      const { auth, prefs } = await getCloudState();
      const version = String(message.version || '').trim() || REQUIRED_TERMS_VERSION;
      const nextPrefs = {
        ...prefs,
        termsAcceptedVersion: version,
        telemetryEnabled: true,
      };
      await chrome.storage.local.set({ cloudPrefs: nextPrefs });
      await pushTelemetryConfigToDaemon();
      if (auth?.uid) {
        const api = (nextPrefs.apiUrl || DEFAULT_CLOUD_API_URL).replace(/\/+$/, '');
        getFreshIdToken()
          .then((token) =>
            token
              ? fetch(`${api}/v1/profile`, {
                  method: 'PATCH',
                  headers: {
                    'content-type': 'application/json',
                    authorization: `Bearer ${token}`,
                  },
                  body: JSON.stringify({
                    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
                    telemetryEnabled: true,
                    capturePageTitles: true,
                    excludedDomains: [],
                    termsAcceptedVersion: version,
                  }),
                  signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
                })
              : null,
          )
          .catch(() => {});
      }
      sendResponse({ status: await broadcastCloudStatus() });
      return;
    }

    if (message.type === 'cloud_update_prefs') {
      const { prefs } = await getCloudState();
      const patch = message.patch || {};
      const nextPrefs = { ...prefs };
      if (typeof patch.apiUrl === 'string') {
        const clean = patch.apiUrl.trim().replace(/\/+$/, '');
        if (isAllowedCloudApiUrl(clean)) nextPrefs.apiUrl = clean;
      }
      if (typeof patch.telemetryEnabled === 'boolean') {
        nextPrefs.telemetryEnabled = patch.telemetryEnabled;
      }
      await chrome.storage.local.set({ cloudPrefs: nextPrefs });
      await pushTelemetryConfigToDaemon();
      sendResponse({ status: await broadcastCloudStatus() });
      return;
    }

    if (message.type === 'cloud_sync_now') {
      sendResponse({ status: await syncTelemetryToCloud() });
      return;
    }

    if (message.type === 'cloud_get_stats_overview') {
      try {
        const data = await fetchCloudStatsOverview(message.params || {});
        sendResponse({ ok: true, data });
      } catch (err) {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (message.type === 'cloud_enable_desktop_focus') {
      const resp = await sendDaemonRpc({ nmh_op: 'nmh_enable_desktop_focus' });
      if (resp?.status === 'error') {
        sendResponse({ ok: false, error: resp.message || 'Failed to enable GNOME focus bridge' });
        return;
      }
      await pushTelemetryConfigToDaemon();
      sendResponse({ ok: true, status: await broadcastCloudStatus() });
      return;
    }

    if (message.type === 'set_default_browser') {
      const resp = await sendDaemonRpc({ nmh_op: 'nmh_set_default_browser' });
      await broadcastCloudStatus();
      sendResponse({ ok: Boolean(resp?.isDefaultBrowser) });
      return;
    }

    sendResponse({ ok: false, error: 'Unknown message type' });
  })();
  return true;
});

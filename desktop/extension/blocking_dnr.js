/**
 * DeclarativeNetRequest rule synchronization, exempt loopback proxy wiring,
 * authoritative `check_url` navigation enforcement, and active-tab quota +
 * telemetry sampling for Pure Chromium.
 */

import { blockedPageUrl, sendDaemonRpc } from './daemon_rpc.js';
import { buildDnrRulesFromPatterns } from './net_guards.js';

/**
 * Configures Chrome's proxy settings when `dorabora_daemon` runs its exempt
 * loopback proxy, allowing feed-controlled sites (e.g. YouTube with Shorts
 * hidden) to resolve past `/etc/hosts`.
 */
export async function syncDaemonProxyConfig() {
  const resp = await sendDaemonRpc({ op: 'get_proxy_info' });
  const proxyUrl = resp?.status === 'proxy_info' ? resp.proxy_url : null;
  const { activeProxyUrl = null } =
    await chrome.storage.session.get('activeProxyUrl');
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
 * Syncs `blocked_web`, `enabled_elements`, and `remote_cosmetics` from
 * `dorabora_core` Snapshot into `chrome.declarativeNetRequest` and storage.
 */
export async function applySnapshotState(snapshot) {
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
    const addRules = buildDnrRulesFromPatterns(activeBlockedWeb, blockedPageUrl);

    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds,
      addRules,
    });
  }
}

export async function syncAllFromDaemon() {
  await syncDaemonProxyConfig();
  const snapResp = await sendDaemonRpc({ op: 'get_snapshot' });
  if (snapResp?.status === 'snapshot' && snapResp.snapshot) {
    await applySnapshotState(snapResp.snapshot);
  }
}

/**
 * Authoritative URL check against `dorabora_core` (covers 80,000+ imported
 * blocklists, allowed-hours schedules, exhausted daily quotas, and path rules).
 */
export async function enforceTabUrlCheck(tabId, rawUrl) {
  if (
    !rawUrl ||
    (!rawUrl.startsWith('http://') && !rawUrl.startsWith('https://'))
  ) {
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
            timezone:
              Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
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

/**
 * Samples active/open Chromium tabs for cross-device telemetry and ticks live
 * daily web usage quotas while the user is active and focused.
 */
export async function sampleTelemetryAndQuotaTick() {
  try {
    const idleState = await chrome.idle.queryState(60);
    const isIdle = idleState !== 'active';
    const allTabs = await chrome.tabs.query({});
    const focusedWin = await chrome.windows
      .getLastFocused({ populate: false })
      .catch(() => null);
    const browserFocused = Boolean(focusedWin?.focused);
    const activeTabObj = allTabs.find(
      (t) => t.active && (!focusedWin || t.windowId === focusedWin.id),
    );

    const nowMs = Date.now();
    const { lastQuotaTickAtMs = 0 } =
      await chrome.storage.session.get('lastQuotaTickAtMs');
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
        if (
          Array.isArray(tickResp.newly_hidden_elements) &&
          tickResp.newly_hidden_elements.length > 0
        ) {
          await syncAllFromDaemon();
        }
        if (tickResp.url_now_blocked) {
          await chrome.tabs.update(activeTabObj.id, {
            url: blockedPageUrl(activeTabObj.url),
          });
        }
      }
    }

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
        activeApp: browserFocused
          ? { appId: 'dorabora', appLabel: 'Dorabora' }
          : null,
        openApps: [{ appId: 'dorabora', appLabel: 'Dorabora' }],
        activeTab: browserFocused ? activeTab : null,
        openTabs,
      },
    });
    if (typeof sampleResp?.queued_count === 'number') {
      await chrome.storage.local.set({
        cloudQueuedEvents: sampleResp.queued_count,
      });
    }
  } catch {}
}

/**
 * Dorabora Manifest V3 Service Worker (Pure Chromium Host).
 *
 * Orchestrates lifecycle alarms, startup New Tab resolution, Browser <-> Blocking
 * space switching, and message routing across:
 * - `./daemon_rpc.js` (Chrome Native Messaging to `dorabora_daemon`)
 * - `./blocking_dnr.js` (DNR blocking, loopback proxy, and quota metering)
 * - `./cloud_sync.js` (Google Sign-In, Terms consent, and BigQuery sync)
 */

import {
  applySnapshotState,
  enforceTabUrlCheck,
  sampleTelemetryAndQuotaTick,
  syncAllFromDaemon,
} from './blocking_dnr.js';
import {
  acceptCloudTerms,
  broadcastCloudStatus,
  buildCloudStatus,
  fetchCloudStatsOverview,
  pushTelemetryConfigToDaemon,
  signInWithGoogleNativeTab,
  syncTelemetryToCloud,
  updateCloudPrefs,
} from './cloud_sync.js';
import { appPageUrl, fetchBoundedText, sendDaemonRpc } from './daemon_rpc.js';

const TICK_ALARM = 'dorabora_tick_alarm';
const CLOUD_SYNC_ALARM = 'dorabora_cloud_sync_alarm';
const replacedStartupTabIds = new Set();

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
    const { lastBrowserTabId } =
      await chrome.storage.session.get('lastBrowserTabId');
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

async function replaceWithDoraboraNewTab(tab) {
  if (!tab?.id || replacedStartupTabIds.has(tab.id)) return;
  replacedStartupTabIds.add(tab.id);
  try {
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

async function upgradeDefaultNewTabs() {
  try {
    let extTabIds = new Set();
    if (typeof chrome.runtime.getContexts === 'function') {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ['TAB'],
      });
      extTabIds = new Set(
        contexts
          .map((c) => c.tabId)
          .filter((id) => typeof id === 'number' && id >= 0),
      );
    }
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (
        !tab.id ||
        extTabIds.has(tab.id) ||
        replacedStartupTabIds.has(tab.id)
      ) {
        continue;
      }
      if (
        isStartupBlankOrNativeNewTab(tab.url) ||
        isStartupBlankOrNativeNewTab(tab.pendingUrl)
      ) {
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

scheduleStartupNewTabUpgrade();

chrome.windows.onCreated.addListener(() => {
  scheduleStartupNewTabUpgrade();
});

chrome.tabs.onCreated.addListener(async (tab) => {
  if (
    tab.id &&
    (tab.pendingUrl?.startsWith('chrome://new-tab-page') ||
      tab.url?.startsWith('chrome://new-tab-page'))
  ) {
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
      if (
        (resp?.status === 'snapshot' || resp?.status === 'created_list') &&
        resp.snapshot
      ) {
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
        appVersion: resp?.appVersion || manifest.version,
        coreVersion: resp?.coreVersion || manifest.version,
        isDev: Boolean(resp?.isDev),
        enforcementActive: Boolean(resp?.enforcementActive),
        enforcementSummary:
          resp?.enforcementSummary || 'Pure Chromium + dorabora_daemon',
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
          {
            cookies: true,
            localStorage: true,
            cacheStorage: true,
            indexedDB: true,
          },
        );
      } catch {}
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'switch_space') {
      await openOrFocusDoraboraSpace(
        String(message.space || 'blocking'),
        sender.tab,
      );
      sendResponse({ ok: true });
      return;
    }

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
      sendResponse({ status: await acceptCloudTerms(message.version) });
      return;
    }

    if (message.type === 'cloud_update_prefs') {
      sendResponse({ status: await updateCloudPrefs(message.patch) });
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
        sendResponse({
          ok: false,
          error: resp.message || 'Failed to enable GNOME focus bridge',
        });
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

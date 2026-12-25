/**
 * @fileoverview Cloud Account (Google Sign-In), Onboarding Gate, Open-Tab
 * Telemetry Reporting, and BigQuery Cross-Device Activity Overview actions.
 */

import type {StoreController} from './store_controller.ts';
import {isNavigableWebUrl, parseInternalPage} from '../utils/url.ts';

export type OnboardingGateStep =
  | 'terms'
  | 'android-usage'
  | 'android-context'
  | 'desktop-focus'
  | null;

export function computeOnboardingGateStep(
  store: StoreController,
): OnboardingGateStep {
  const cloud = store.cloudStatus;
  if (!cloud?.signedIn) {
    return null;
  }
  if (
    cloud.requiredTermsVersion &&
    cloud.termsAcceptedVersion !== cloud.requiredTermsVersion
  ) {
    return 'terms';
  }
  if (
    store.hostInfo.platform === 'android' &&
    cloud.usageAccessGranted === false
  ) {
    return 'android-usage';
  }
  if (
    store.hostInfo.platform === 'android' &&
    !store.contextPromptDismissed &&
    (cloud.notificationAccessGranted === false ||
      cloud.locationGranted === false)
  ) {
    return 'android-context';
  }
  if (
    store.hostInfo.platform === 'desktop' &&
    cloud.desktopFocusGranted === false
  ) {
    return 'desktop-focus';
  }
  return null;
}

export function reportOpenTabsForTelemetry(store: StoreController): void {
  if (
    store.hostInfo.chromeExtension ||
    !store.cloudStatus?.signedIn ||
    !store.cloudStatus.telemetryEnabled
  ) {
    return;
  }
  const active = store.activeTab;
  const activeTab =
    active && isNavigableWebUrl(active.url)
      ? {
          url: active.url,
          title: active.title,
          incognito: active.incognito,
          referrerHost: active.referrerHost || 'direct',
          audible: active.audible,
        }
      : null;
  const openTabs = store.tabs
    .filter((t) => isNavigableWebUrl(t.url))
    .map((t) => ({
      url: t.url,
      title: t.title,
      incognito: t.incognito,
      referrerHost: t.referrerHost || 'direct',
      audible: t.audible,
    }));
  store.bridge.reportOpenTabs({activeTab, openTabs});
}

export async function cloudAcceptTermsAction(
  store: StoreController,
): Promise<void> {
  const version = store.cloudStatus?.requiredTermsVersion || '2026-12-23';
  store.cloudBusy = true;
  store.cloudError = '';
  store.emitChange();
  try {
    const status = await store.bridge.cloudAcceptTerms(version);
    store.termsCheckboxChecked = false;
    store.applyCloudStatus(status);
  } catch (err) {
    store.cloudError = err instanceof Error ? err.message : String(err);
  } finally {
    store.cloudBusy = false;
    store.emitChange();
  }
}

export async function cloudEnableDesktopFocusAction(
  store: StoreController,
): Promise<void> {
  store.cloudBusy = true;
  store.cloudError = '';
  store.emitChange();
  try {
    const status = await store.bridge.cloudEnableDesktopFocus();
    store.applyCloudStatus(status);
    if (status?.desktopFocusNeedsRelogin) {
      store.showToast(
        'Extension installed. Log out and back in once to activate tracking',
      );
    } else if (status?.desktopFocusGranted) {
      store.showToast('Desktop app tracking enabled');
    }
  } catch (err) {
    store.cloudError = err instanceof Error ? err.message : String(err);
  } finally {
    store.cloudBusy = false;
    store.emitChange();
  }
}

export async function cloudSignInWithGoogleAction(
  store: StoreController,
): Promise<void> {
  store.cloudBusy = true;
  store.cloudError = '';
  store.emitChange();
  try {
    const status = await store.bridge.cloudSignInGoogle();
    store.applyCloudStatus(status);
    store.showToast('Signed in with Google');
    reportOpenTabsForTelemetry(store);
    if (
      status?.signedIn &&
      ((parseInternalPage(store.activeTab.url) === 'settings' &&
        store.settingsSubpage === 'account') ||
        store.blockingTab === 'activity')
    ) {
      void loadActivityOverviewAction(store, {flush: true});
    }
  } catch (err) {
    store.cloudError = err instanceof Error ? err.message : String(err);
  } finally {
    store.cloudBusy = false;
    store.emitChange();
  }
}

export async function requestDefaultBrowserAction(
  store: StoreController,
): Promise<void> {
  await store.bridge.setDefaultBrowser();
  const fresh = await store.bridge.cloudGetStatus().catch(() => null);
  if (fresh) {
    store.applyCloudStatus(fresh);
    store.emitChange();
  }
}

export async function cloudSignOutAction(
  store: StoreController,
): Promise<void> {
  store.cloudBusy = true;
  store.cloudError = '';
  store.emitChange();
  try {
    const status = await store.bridge.cloudSignOut();
    store.applyCloudStatus(status);
    store.showToast('Signed out');
  } catch (err) {
    store.cloudError = err instanceof Error ? err.message : String(err);
  } finally {
    store.cloudBusy = false;
    store.emitChange();
  }
}

export async function cloudUpdatePrefsAction(
  store: StoreController,
  patch: {
    readonly apiUrl?: string;
    readonly telemetryEnabled?: boolean;
    readonly capturePageTitles?: boolean;
    readonly excludedDomains?: readonly string[];
  },
): Promise<void> {
  store.cloudBusy = true;
  store.cloudError = '';
  store.emitChange();
  try {
    const status = await store.bridge.cloudUpdatePrefs(patch);
    store.applyCloudStatus(status);
    reportOpenTabsForTelemetry(store);
  } catch (err) {
    store.cloudError = err instanceof Error ? err.message : String(err);
  } finally {
    store.cloudBusy = false;
    store.emitChange();
  }
}

export async function cloudSyncNowAction(
  store: StoreController,
): Promise<void> {
  reportOpenTabsForTelemetry(store);
  store.cloudBusy = true;
  store.cloudError = '';
  store.emitChange();
  try {
    const status = await store.bridge.cloudSyncNow();
    store.applyCloudStatus(status);
    store.showToast(
      status?.lastSyncError
        ? `Sync error: ${status.lastSyncError}`
        : 'Activity synced',
    );
  } catch (err) {
    store.cloudError = err instanceof Error ? err.message : String(err);
  } finally {
    store.cloudBusy = false;
    store.emitChange();
  }
}

export async function loadActivityOverviewAction(
  store: StoreController,
  options?: {readonly flush?: boolean},
): Promise<void> {
  if (!store.cloudStatus?.signedIn) {
    store.activityOverview = null;
    store.activityError = '';
    store.emitChange();
    return;
  }
  const seq = store.nextActivityLoadSeq();
  const params = {
    days: store.activityDays,
    platform: store.activityPlatform,
    state: store.activityState,
  };
  store.activityLoading = true;
  store.activityError = '';
  store.hoveredDailyIndex = null;
  store.hoveredHourlyIndex = null;
  store.emitChange();
  try {
    // Stale-while-revalidate: render existing BigQuery stats immediately before flushing.
    const quick = await store.bridge.cloudGetStatsOverview({
      ...params,
      flush: false,
    });
    if (seq !== store.currentActivityLoadSeq) return;
    store.activityOverview = quick;
    if (!options?.flush) {
      return;
    }
    store.emitChange();
    const fresh = await store.bridge.cloudGetStatsOverview({
      ...params,
      flush: true,
    });
    if (seq !== store.currentActivityLoadSeq) return;
    store.activityOverview = fresh;
  } catch (err) {
    if (seq !== store.currentActivityLoadSeq) return;
    store.activityError =
      err instanceof Error ? err.message : 'Failed to load activity stats';
  } finally {
    if (seq === store.currentActivityLoadSeq) {
      store.activityLoading = false;
      store.emitChange();
    }
  }
}

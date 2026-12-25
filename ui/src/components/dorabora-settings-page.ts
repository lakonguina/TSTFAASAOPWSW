/**
 * @fileoverview Material 3 Google-style Settings (`dorabora://settings`) using a clean
 * Hub -> Dedicated Subpage architecture across PC and Android.
 *
 * Follows Modern Web Guidance (`form-factor-adaptation`, `card`): native button
 * targets >= 44px, balanced headings, zero horizontal rails, and zero manual
 * controls for behaviors the app manages automatically.
 */

import {html, nothing, type TemplateResult} from 'lit';

import {CHROME_ICONS} from '../icons/chrome_icons.ts';
import type {
  ColorMode,
  SearchEngineId,
  SettingsSection,
  SitePermissionDecision,
  Snapshot,
  StartupMode,
  ThemeSeed,
} from '../model/types.ts';
import type {StoreController} from '../state/store_controller.ts';
import {formatCountdown, formatDelay} from '../utils/format.ts';
import {
  BLOCKING_URL,
  CORE_SITE_PERMISSIONS,
  formatPermissionLabel,
  SEARCH_ENGINES,
} from '../utils/url.ts';
import {renderActivityDashboard} from './dorabora-activity-page.ts';

const SECTION_TITLES: Readonly<Record<SettingsSection, string>> = {
  account: 'Account',
  search: 'Search & startup',
  appearance: 'Appearance',
  permissions: 'Site permissions',
  dev: 'Developer tools',
};

export function renderSettingsPage(store: StoreController): TemplateResult {
  const snap = store.snapshot;
  if (!snap) {
    return html`${nothing}`;
  }

  const subpage = store.settingsSubpage;
  const title = subpage ? SECTION_TITLES[subpage] : 'Settings';

  return html`
    <div class="cr-internal-page">
      <header class="cr-page-header">
        <div class="cr-page-header-inner">
          <button
            type="button"
            class="cr-icon-btn"
            aria-label=${subpage ? 'Back to Settings' : 'Back'}
            title=${subpage ? 'Back to Settings' : 'Back'}
            @click=${() =>
              subpage
                ? store.openSettingsSubpage(null)
                : store.leaveInternalPage()}
          >
            ${CHROME_ICONS.back}
          </button>
          <h1 class="cr-page-title" style="text-wrap:balance">${title}</h1>
          ${subpage === 'account' && store.activityLoading
            ? html`<span
                style="margin-left:auto;font-size:12.5px;color:var(--cr-on-surface-variant)"
              >
                Updating…
              </span>`
            : nothing}
        </div>
      </header>

      <main
        class="cr-page-content"
        style=${subpage === 'account' ? 'max-width:960px' : ''}
      >
        ${subpage === null
          ? renderSettingsHub(store, snap)
          : renderSettingsSubpage(store, subpage)}
      </main>
    </div>
  `;
}

function renderSettingsHub(
  store: StoreController,
  snap: Snapshot,
): TemplateResult {
  const cloud = store.cloudStatus;
  const host = store.hostInfo;
  const engineLabel = SEARCH_ENGINES[store.searchEngine]?.label ?? 'Google';
  const modeLabel =
    store.colorMode === 'system'
      ? 'Auto'
      : store.colorMode === 'light'
        ? 'Light'
        : 'Dark';
  const seedLabel =
    store.themeSeed.charAt(0).toUpperCase() + store.themeSeed.slice(1);
  const overrideCount = Object.keys(store.sitePermissions.overrides).length;
  const pendingDelay = snap.pending_delay;
  const listCount = snap.rule_lists.length;

  const subpageItems: Array<{
    readonly id: SettingsSection;
    readonly icon: TemplateResult;
    readonly tone: string;
    readonly title: string;
    readonly subtitle: string;
  }> = host.chromeExtension
    ? []
    : [
        {
          id: 'search',
          icon: CHROME_ICONS.search,
          tone: 'surface',
          title: 'Search & startup',
          subtitle: `${engineLabel} · ${
            store.startupMode === 'restore'
              ? 'Continue where you left off'
              : 'Open New Tab page'
          }`,
        },
        {
          id: 'appearance',
          icon: CHROME_ICONS.palette,
          tone: 'surface',
          title: 'Appearance',
          subtitle: `${modeLabel} · ${seedLabel}`,
        },
        {
          id: 'permissions',
          icon: CHROME_ICONS.lock,
          tone: 'surface',
          title: 'Site permissions',
          subtitle:
            overrideCount > 0
              ? `Popups, camera, location · ${overrideCount} saved exceptions`
              : 'Popups, camera, microphone and location',
        },
      ];

  if (host.isDev) {
    subpageItems.push({
      id: 'dev',
      icon: CHROME_ICONS.bug,
      tone: 'surface',
      title: 'Developer tools',
      subtitle: host.devSystemDaemon
        ? 'Connected to system protection service'
        : 'Isolated local test rules',
    });
  }

  if (host.platform === 'android') {
    return html`
      <div class="cr-card" role="navigation" aria-label="Browser settings">
        ${subpageItems.map(
          (item) => html`
            <button
              type="button"
              class="cr-row clickable"
              style="width:100%;border:0;background:transparent;text-align:left;min-block-size:60px"
              @click=${() => store.openSettingsSubpage(item.id)}
            >
              <span class="cr-icon-tile ${item.tone}" aria-hidden="true">
                ${item.icon}
              </span>
              <div class="cr-row-body">
                <div class="cr-row-title">${item.title}</div>
                <div class="cr-row-subtitle" style="text-wrap:pretty">
                  ${item.subtitle}
                </div>
              </div>
              <span aria-hidden="true">${CHROME_ICONS.chevronRight}</span>
            </button>
          `,
        )}
      </div>
    `;
  }

  return html`
    <div class="cr-card" role="navigation" aria-label="Settings categories">
      <button
        type="button"
        class="cr-row clickable"
        style="width:100%;border:0;background:transparent;text-align:left;min-block-size:60px"
        @click=${() => store.openSettingsSubpage('account')}
      >
        <span
          class="cr-icon-tile ${cloud?.signedIn ? 'emerald' : 'blue'}"
          aria-hidden="true"
        >
          ${CHROME_ICONS.devices}
        </span>
        <div class="cr-row-body">
          <div class="cr-row-title">Account</div>
          <div class="cr-row-subtitle" style="text-wrap:pretty">
            ${cloud?.signedIn
              ? cloud.email || 'Signed in with Google'
              : 'Sign in with Google to view activity across devices'}
          </div>
        </div>
        <span aria-hidden="true">${CHROME_ICONS.chevronRight}</span>
      </button>

      <button
        type="button"
        class="cr-row clickable"
        style="width:100%;border:0;background:transparent;text-align:left;min-block-size:60px"
        @click=${() => store.openInternalPage(BLOCKING_URL)}
      >
        <span class="cr-icon-tile blue" aria-hidden="true">
          ${CHROME_ICONS.shield}
        </span>
        <div class="cr-row-body">
          <div class="cr-row-title">Blocking lists</div>
          <div class="cr-row-subtitle" style="text-wrap:pretty">
            ${listCount} ${listCount === 1 ? 'list' : 'lists'} · Websites, feed filters, apps and schedules
          </div>
        </div>
        <span aria-hidden="true">${CHROME_ICONS.chevronRight}</span>
      </button>

      <button
        type="button"
        class="cr-row clickable"
        style="width:100%;border:0;background:transparent;text-align:left;min-block-size:60px"
        @click=${() =>
          store.openDialog({
            kind: 'delay',
            listId: null,
            title: 'Default unlock wait time',
          })}
      >
        <span class="cr-icon-tile surface" aria-hidden="true">
          ${CHROME_ICONS.schedule}
        </span>
        <div class="cr-row-body">
          <div class="cr-row-title">Unlock wait time</div>
          <div class="cr-row-subtitle" style="text-wrap:pretty">
            Blocking is instant. Unblocking waits out this timer.
          </div>
          ${pendingDelay !== null
            ? html`<div style="margin-top:6px">
                <span class="cr-pending-chip">
                  Changes to ${formatDelay(pendingDelay[0], store.isDevSandbox)}
                  in ${formatCountdown(pendingDelay[1], store.nowMs)}
                </span>
              </div>`
            : nothing}
        </div>
        <span style="font-weight:600;color:var(--cr-primary);flex-shrink:0">
          ${formatDelay(snap.delay_minutes, store.isDevSandbox)}
        </span>
        <span aria-hidden="true">${CHROME_ICONS.chevronRight}</span>
      </button>

      ${subpageItems.map(
        (item) => html`
          <button
            type="button"
            class="cr-row clickable"
            style="width:100%;border:0;background:transparent;text-align:left;min-block-size:60px"
            @click=${() => store.openSettingsSubpage(item.id)}
          >
            <span class="cr-icon-tile ${item.tone}" aria-hidden="true">
              ${item.icon}
            </span>
            <div class="cr-row-body">
              <div class="cr-row-title">${item.title}</div>
              <div class="cr-row-subtitle" style="text-wrap:pretty">
                ${item.subtitle}
              </div>
            </div>
            <span aria-hidden="true">${CHROME_ICONS.chevronRight}</span>
          </button>
        `,
      )}
    </div>

    <div class="cr-card" style="margin-top:14px">
      <div class="cr-row" style="flex-wrap:wrap">
        <span class="cr-icon-tile surface" aria-hidden="true">
          ${CHROME_ICONS.info}
        </span>
        <div class="cr-row-body">
          <div class="cr-row-title">Dorabora Browser</div>
          <div class="cr-row-subtitle">
            Version ${host.appVersion} · Linux PC
          </div>
          ${store.updateStatus
            ? html`<div
                class="cr-row-subtitle"
                style="color:var(--cr-primary);margin-top:4px;font-weight:500;white-space:normal"
              >
                ${store.updateStatus}
              </div>`
            : nothing}
        </div>
        <div style="display:flex;gap:8px;flex-shrink:0;flex-wrap:wrap">
          ${store.updateReadyToRestart
            ? html`
                <button
                  type="button"
                  class="cr-btn cr-btn-primary"
                  @click=${() => void store.restartApp()}
                >
                  Restart app
                </button>
              `
            : nothing}
          <button
            type="button"
            class="cr-btn cr-btn-tonal"
            @click=${() => void store.checkForUpdates()}
          >
            Check for updates
          </button>
        </div>
      </div>

      ${(() => {
        const uninstallAuthorized = Boolean(snap.uninstall_authorized);
        const pendingUninstallAt = snap.pending_uninstall_at ?? null;
        const maxDelayMin = Math.max(
          snap.delay_minutes,
          ...Object.values(snap.list_delays),
          0,
        );
        return html`
          <div class="cr-row" style="flex-wrap:wrap;gap:12px">
            <span class="cr-icon-tile surface" aria-hidden="true">
              ${CHROME_ICONS.lock}
            </span>
            <div class="cr-row-body">
              <div class="cr-row-title">Uninstall Dorabora</div>
              <div class="cr-row-subtitle" style="white-space:normal">
                ${uninstallAuthorized
                  ? 'Uninstall unlocked. Run: sudo apt remove dorabora (or delete the AppImage).'
                  : pendingUninstallAt !== null
                    ? html`Unlocks in
                        <span class="cr-pending-chip">
                          ${formatCountdown(pendingUninstallAt, store.nowMs)}
                        </span>`
                    : maxDelayMin > 0
                      ? `Protected by your ${formatDelay(maxDelayMin, store.isDevSandbox)} wait timer.`
                      : 'No wait timer active. Uninstall unlocks immediately.'}
              </div>
            </div>
            <div style="display:flex;gap:8px;flex-shrink:0;flex-wrap:wrap">
              ${uninstallAuthorized
                ? html`
                    <button
                      type="button"
                      class="cr-btn cr-btn-outline"
                      @click=${() => void store.cancelUninstall()}
                    >
                      Lock again
                    </button>
                  `
                : pendingUninstallAt !== null
                  ? html`
                      <button
                        type="button"
                        class="cr-btn cr-btn-outline"
                        @click=${() => void store.cancelUninstall()}
                      >
                        Cancel uninstall
                      </button>
                    `
                  : html`
                      <button
                        type="button"
                        class="cr-btn cr-btn-outline"
                        @click=${() => void store.requestUninstall()}
                      >
                        Request uninstall
                      </button>
                    `}
            </div>
          </div>
        `;
      })()}
    </div>
  `;
}

function renderSettingsSubpage(
  store: StoreController,
  subpage: SettingsSection,
): TemplateResult {
  switch (subpage) {
    case 'account':
      return renderAccountSettings(store);
    case 'search':
      return renderSearchAndStartupSettings(store);
    case 'appearance':
      return renderAppearanceSettings(store);
    case 'permissions':
      return renderSitePermissionsSettings(store);
    case 'dev':
      return store.hostInfo.isDev ? renderDevSettings(store) : html`${nothing}`;
  }
}

export function renderUnlockWaitTimeCard(
  store: StoreController,
  snap: Snapshot,
): TemplateResult {
  const pendingDelay = snap.pending_delay;
  return html`
    <div class="cr-card">
      <button
        type="button"
        class="cr-row clickable"
        style="width:100%;border:0;background:transparent;text-align:left;min-block-size:60px"
        @click=${() =>
          store.openDialog({
            kind: 'delay',
            listId: null,
            title: 'Default unlock wait time',
          })}
      >
        <span class="cr-icon-tile surface" aria-hidden="true">
          ${CHROME_ICONS.schedule}
        </span>
        <div class="cr-row-body">
          <div class="cr-row-title">Unlock wait time</div>
          <div class="cr-row-subtitle" style="text-wrap:pretty">
            Blocking is instant. Unblocking waits out this timer.
          </div>
          ${pendingDelay !== null
            ? html`<div style="margin-top:6px">
                <span class="cr-pending-chip">
                  Changes to ${formatDelay(pendingDelay[0], store.isDevSandbox)}
                  in ${formatCountdown(pendingDelay[1], store.nowMs)}
                </span>
              </div>`
            : nothing}
        </div>
        <span style="font-weight:600;color:var(--cr-primary);flex-shrink:0">
          ${formatDelay(snap.delay_minutes, store.isDevSandbox)}
        </span>
        <span aria-hidden="true">${CHROME_ICONS.chevronRight}</span>
      </button>
    </div>
  `;
}

export function renderAppManagementCard(
  store: StoreController,
  snap: Snapshot,
): TemplateResult {
  const host = store.hostInfo;
  const uninstallAuthorized = Boolean(snap.uninstall_authorized);
  const pendingUninstallAt = snap.pending_uninstall_at ?? null;
  const maxDelayMin = Math.max(
    snap.delay_minutes,
    ...Object.values(snap.list_delays),
    0,
  );

  return html`
    <div class="cr-card">
      <div class="cr-row" style="flex-wrap:wrap">
        <span class="cr-icon-tile surface" aria-hidden="true">
          ${CHROME_ICONS.info}
        </span>
        <div class="cr-row-body">
          <div class="cr-row-title">Dorabora</div>
          <div class="cr-row-subtitle">
            Version ${host.appVersion} · Linux PC
          </div>
          ${store.updateStatus
            ? html`<div
                class="cr-row-subtitle"
                style="color:var(--cr-primary);margin-top:4px;font-weight:500;white-space:normal"
              >
                ${store.updateStatus}
              </div>`
            : nothing}
        </div>
        <div style="display:flex;gap:8px;flex-shrink:0;flex-wrap:wrap">
          ${store.updateReadyToRestart
            ? html`
                <button
                  type="button"
                  class="cr-btn cr-btn-primary"
                  @click=${() => void store.restartApp()}
                >
                  Restart app
                </button>
              `
            : nothing}
          <button
            type="button"
            class="cr-btn cr-btn-tonal"
            @click=${() => void store.checkForUpdates()}
          >
            Check for updates
          </button>
        </div>
      </div>

      <div class="cr-row" style="flex-wrap:wrap;gap:12px">
        <span class="cr-icon-tile surface" aria-hidden="true">
          ${CHROME_ICONS.lock}
        </span>
        <div class="cr-row-body">
          <div class="cr-row-title">Uninstall Dorabora</div>
          <div class="cr-row-subtitle" style="white-space:normal">
            ${uninstallAuthorized
              ? host.platform === 'android'
                ? 'Uninstall unlocked. Tap Complete uninstall to remove protection and uninstall Dorabora.'
                : 'Uninstall unlocked. Run: sudo apt remove dorabora.'
              : pendingUninstallAt !== null
                ? html`Unlocks in
                    <span class="cr-pending-chip">
                      ${formatCountdown(pendingUninstallAt, store.nowMs)}
                    </span>`
                : maxDelayMin > 0
                  ? `Protected by your ${formatDelay(maxDelayMin, store.isDevSandbox)} wait timer.`
                  : 'No wait timer active. Uninstall unlocks immediately.'}
          </div>
        </div>
        <div style="display:flex;gap:8px;flex-shrink:0;flex-wrap:wrap">
          ${uninstallAuthorized
            ? html`
                ${host.platform === 'android'
                  ? html`
                      <button
                        type="button"
                        class="cr-btn cr-btn-danger"
                        @click=${() => void store.completeUninstall()}
                      >
                        Complete uninstall
                      </button>
                    `
                  : nothing}
                <button
                  type="button"
                  class="cr-btn cr-btn-outline"
                  @click=${() => void store.cancelUninstall()}
                >
                  Lock again
                </button>
              `
            : pendingUninstallAt !== null
              ? html`
                  <button
                    type="button"
                    class="cr-btn cr-btn-outline"
                    @click=${() => void store.cancelUninstall()}
                  >
                    Cancel uninstall
                  </button>
                `
              : html`
                  <button
                    type="button"
                    class="cr-btn cr-btn-outline"
                    @click=${() => void store.requestUninstall()}
                  >
                    Request uninstall
                  </button>
                `}
        </div>
      </div>

      ${!host.chromeExtension
        ? html`
            <button
              type="button"
              class="cr-row clickable"
              style="width:100%;border:0;background:transparent;text-align:left;min-block-size:56px"
              @click=${() => store.openSettingsTab()}
            >
              <span class="cr-icon-tile surface" aria-hidden="true">
                ${CHROME_ICONS.settings}
              </span>
              <div class="cr-row-body">
                <div class="cr-row-title">Browser settings</div>
                <div class="cr-row-subtitle">
                  Search engine, appearance and site permissions
                </div>
              </div>
              <span aria-hidden="true">${CHROME_ICONS.chevronRight}</span>
            </button>
          `
        : nothing}
    </div>

    ${host.isDev ? html`<div style="margin-top:14px">${renderDevSettings(store)}</div>` : nothing}
  `;
}

export function renderAccountCard(
  store: StoreController,
  snap?: Snapshot,
): TemplateResult {
  return html`
    ${renderAccountSettings(store, false)}
    ${snap ? renderAppManagementCard(store, snap) : nothing}
  `;
}

function renderAccountSettings(
  store: StoreController,
  includeActivity = true,
): TemplateResult {
  const cloud = store.cloudStatus ?? {
    signedIn: false,
    uid: null,
    email: null,
    deviceId: '',
    apiUrl: '',
    telemetryEnabled: true,
    capturePageTitles: true,
    excludedDomains: [],
    queuedEvents: 0,
    lastSyncMs: null,
    lastSyncError: null,
    usageAccessGranted: true,
    isDefaultBrowser: false,
  };

  return html`
    <div class="cr-card" style="margin-bottom:16px">
      ${cloud.signedIn
        ? html`
            <div class="cr-row" style="justify-content:space-between;gap:12px;flex-wrap:wrap">
              <div class="cr-row-body">
                <div class="cr-row-title">
                  ${cloud.email || 'Signed in with Google'}
                </div>
                <div class="cr-row-subtitle" style="white-space:normal;text-wrap:pretty">
                  ${cloud.desktopFocusNeedsRelogin
                    ? 'App tracking extension installed. Log out and back into your desktop session once to activate.'
                    : 'Cross-device activity syncs automatically in the background.'}
                </div>
              </div>
              <button
                type="button"
                class="cr-btn cr-btn-outline"
                style="flex-shrink:0"
                ?disabled=${store.cloudBusy}
                @click=${() => void store.cloudSignOut()}
              >
                Sign out
              </button>
            </div>
          `
        : html`
            <div class="cr-row" style="justify-content:space-between;gap:12px;flex-wrap:wrap">
              <div class="cr-row-body">
                <div class="cr-row-title">Sign in with Google</div>
                <div class="cr-row-subtitle" style="white-space:normal;text-wrap:pretty">
                  Sync screen time, websites, and open apps automatically across PC and Android.
                </div>
              </div>
              <button
                type="button"
                class="cr-btn cr-btn-primary"
                style="display:inline-flex;align-items:center;gap:8px;flex-shrink:0"
                ?disabled=${store.cloudBusy}
                @click=${() => void store.cloudSignInWithGoogle()}
              >
                <svg width="16" height="16" viewBox="0 0 48 48" aria-hidden="true">
                  <path fill="#fff" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
                  <path fill="#fff" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>
                  <path fill="#fff" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>
                  <path fill="#fff" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
                </svg>
                ${store.cloudBusy ? 'Signing in…' : 'Continue with Google'}
              </button>
            </div>
          `}

      ${store.hostInfo.platform === 'android' && cloud.usageAccessGranted === false
        ? html`
            <div class="cr-row" style="justify-content:space-between;gap:12px">
              <div class="cr-row-body">
                <div class="cr-row-title">Usage access</div>
                <div class="cr-row-subtitle" style="white-space:normal;text-wrap:pretty">
                  Required by Android to measure screen time in other apps.
                </div>
              </div>
              <button
                type="button"
                class="cr-btn cr-btn-outline"
                style="flex-shrink:0"
                @click=${() => void store.openUsageAccessSettings()}
              >
                Enable
              </button>
            </div>
          `
        : nothing}

      ${store.hostInfo.platform === 'android' &&
      cloud.notificationAccessGranted === false
        ? html`
            <div class="cr-row" style="justify-content:space-between;gap:12px">
              <div class="cr-row-body">
                <div class="cr-row-title">Notification triggers</div>
                <div class="cr-row-subtitle" style="white-space:normal;text-wrap:pretty">
                  Records only which app sent a notification and when (never message text).
                </div>
              </div>
              <button
                type="button"
                class="cr-btn cr-btn-outline"
                style="flex-shrink:0"
                @click=${() => void store.openNotificationAccessSettings()}
              >
                Enable
              </button>
            </div>
          `
        : nothing}

      ${store.hostInfo.platform === 'android' && cloud.locationGranted === false
        ? html`
            <div class="cr-row" style="justify-content:space-between;gap:12px">
              <div class="cr-row-body">
                <div class="cr-row-title">Coarse location context</div>
                <div class="cr-row-subtitle" style="white-space:normal;text-wrap:pretty">
                  Passive ~110 m zone only (0% extra battery) to separate home, work, and commute.
                </div>
              </div>
              <button
                type="button"
                class="cr-btn cr-btn-outline"
                style="flex-shrink:0"
                @click=${() => void store.requestLocationPermission()}
              >
                Allow
              </button>
            </div>
          `
        : nothing}

      ${cloud.isDefaultBrowser === false
        ? html`
            <div class="cr-row" style="justify-content:space-between;gap:12px">
              <div class="cr-row-body">
                <div class="cr-row-title">Default web browser</div>
                <div class="cr-row-subtitle" style="white-space:normal;text-wrap:pretty">
                  Open web links across your device in Dorabora.
                </div>
              </div>
              <button
                type="button"
                class="cr-btn cr-btn-outline"
                style="flex-shrink:0"
                @click=${() => void store.requestDefaultBrowser()}
              >
                Set default
              </button>
            </div>
          `
        : nothing}

      ${store.cloudError
        ? html`
            <div class="cr-row">
              <div class="cr-row-subtitle" style="color:var(--cr-danger)">
                ${store.cloudError}
              </div>
            </div>
          `
        : nothing}
    </div>

    ${includeActivity && cloud.signedIn ? renderActivityDashboard(store) : nothing}
  `;
}

function renderSearchAndStartupSettings(
  store: StoreController,
): TemplateResult {
  const engines = Object.entries(SEARCH_ENGINES) as Array<
    [SearchEngineId, {readonly label: string; readonly prefix: string}]
  >;
  const startupModes: Array<{id: StartupMode; label: string}> = [
    {id: 'restore', label: 'Continue where you left off'},
    {id: 'newtab', label: 'Open New Tab page'},
  ];
  const isDesktop = store.hostInfo.platform === 'desktop';

  return html`
    <div class="cr-card">
      <div class="cr-row" style="flex-direction:column;align-items:flex-start">
        <div>
          <div class="cr-row-title">Search engine</div>
          <div class="cr-row-subtitle">
            Used in the address bar and New Tab page
          </div>
        </div>
        <div class="cr-chip-grid">
          ${engines.map(
            ([id, def]) => html`
              <button
                type="button"
                class="cr-choice-chip ${store.searchEngine === id
                  ? 'selected'
                  : ''}"
                @click=${() => store.setSearchEngine(id)}
              >
                ${def.label}
              </button>
            `,
          )}
        </div>
      </div>

      <div class="cr-row" style="flex-direction:column;align-items:flex-start">
        <div>
          <div class="cr-row-title">On startup</div>
          <div class="cr-row-subtitle">
            Choose what opens when you launch Dorabora
          </div>
        </div>
        <div class="cr-segmented two-cols" style="width:100%">
          ${startupModes.map(
            (m) => html`
              <button
                type="button"
                class="cr-seg-btn ${store.startupMode === m.id ? 'active' : ''}"
                @click=${() => store.setStartupMode(m.id)}
              >
                ${m.label}
              </button>
            `,
          )}
        </div>
      </div>

      ${isDesktop
        ? html`
            <div class="cr-row">
              <div class="cr-row-body">
                <div class="cr-row-title">Show bookmarks bar</div>
                <div class="cr-row-subtitle">
                  Shortcut <code>Ctrl+Shift+B</code>
                </div>
              </div>
              <button
                type="button"
                class="md-switch"
                role="switch"
                aria-label="Show bookmarks bar"
                aria-checked=${String(store.bookmarksBarVisible)}
                @click=${() => store.toggleBookmarksBar()}
              ></button>
            </div>

            <div class="cr-row">
              <div class="cr-row-body">
                <div class="cr-row-title">
                  Ask where to save each file before downloading
                </div>
                <div class="cr-row-subtitle">
                  Choose a folder instead of saving directly to Downloads
                </div>
              </div>
              <button
                type="button"
                class="md-switch"
                role="switch"
                aria-label="Ask where to save each file before downloading"
                aria-checked=${String(store.askDownloadPath)}
                @click=${() =>
                  store.setAskDownloadPath(!store.askDownloadPath)}
              ></button>
            </div>
          `
        : nothing}
    </div>
  `;
}

function renderSitePermissionsSettings(store: StoreController): TemplateResult {
  const overrideEntries = Object.entries(store.sitePermissions.overrides);

  return html`
    <div class="cr-card">
      ${CORE_SITE_PERMISSIONS.map((perm) => {
        const val = store.defaultPermissionDecision(perm.id);
        const allowAskOption =
          perm.id !== 'popups' && perm.id !== 'automatic-downloads';
        return html`
          <div class="cr-row">
            <div class="cr-row-body">
              <div class="cr-row-title">${perm.label}</div>
              <div class="cr-row-subtitle">
                ${perm.id === 'popups'
                  ? 'Allow redirects, login popups, and platform handoffs'
                  : 'Default behavior across websites'}
              </div>
            </div>
            <select
              class="cr-perm-select"
              aria-label=${`Default ${perm.label} permission`}
              .value=${val}
              @change=${(e: Event) =>
                void store.setDefaultPermission(
                  perm.id,
                  (e.target as HTMLSelectElement).value as SitePermissionDecision,
                )}
            >
              ${allowAskOption
                ? html`<option value="ask" ?selected=${val === 'ask'}>
                    Ask
                  </option>`
                : nothing}
              <option value="allow" ?selected=${val === 'allow'}>Allow</option>
              <option value="block" ?selected=${val === 'block'}>Block</option>
            </select>
          </div>
        `;
      })}

      ${overrideEntries.length > 0
        ? html`
            <div class="cr-row" style="justify-content:space-between">
              <div class="cr-row-body">
                <div class="cr-row-title">
                  ${overrideEntries.length} saved site exceptions
                </div>
                <div class="cr-row-subtitle" style="white-space:normal">
                  ${overrideEntries
                    .slice(0, 6)
                    .map(([k, decision]) => {
                      const [orig, p] = k.split('|');
                      return `${orig} · ${formatPermissionLabel(p ?? '')}: ${decision}`;
                    })
                    .join('  •  ')}
                </div>
              </div>
              <button
                type="button"
                class="cr-btn cr-btn-outline"
                @click=${() => void store.resetSitePermissions()}
              >
                Reset all
              </button>
            </div>
          `
        : nothing}
    </div>
  `;
}

function renderAppearanceSettings(store: StoreController): TemplateResult {
  const modes: Array<{id: ColorMode; label: string}> = [
    {id: 'system', label: 'Auto'},
    {id: 'light', label: 'Light'},
    {id: 'dark', label: 'Dark'},
  ];

  const seeds: Array<{
    id: ThemeSeed;
    name: string;
    subtitle: string;
    topColor: string;
    bottomColor: string;
  }> = [
    {
      id: 'sage',
      name: 'Sage',
      subtitle: 'Calm emerald',
      topColor: '#146c43',
      bottomColor: '#c6e7d3',
    },
    {
      id: 'cobalt',
      name: 'Cobalt',
      subtitle: 'Chrome blue',
      topColor: '#0b57d0',
      bottomColor: '#d3e3fd',
    },
    {
      id: 'lavender',
      name: 'Lavender',
      subtitle: 'Soft violet',
      topColor: '#6750a4',
      bottomColor: '#eaddff',
    },
    {
      id: 'terracotta',
      name: 'Terracotta',
      subtitle: 'Warm earth',
      topColor: '#9c4327',
      bottomColor: '#ffdbd0',
    },
  ];

  return html`
    <div class="cr-card">
      <div class="cr-row" style="flex-wrap:wrap">
        <div class="cr-row-body">
          <div class="cr-row-title">Theme mode</div>
          <div class="cr-row-subtitle">
            Follow your device automatically or pick Light or Dark
          </div>
        </div>
        <div class="cr-segmented" style="min-width:210px">
          ${modes.map(
            (m) => html`
              <button
                type="button"
                class="cr-seg-btn ${store.colorMode === m.id ? 'active' : ''}"
                @click=${() => store.setColorMode(m.id)}
              >
                ${m.label}
              </button>
            `,
          )}
        </div>
      </div>

      <div style="border-top:1px solid var(--cr-divider)">
        <div style="padding:14px 16px 2px">
          <div class="cr-row-title">Color palette</div>
          <div class="cr-row-subtitle">
            Material You colors across tabs, toolbar, and pages
          </div>
        </div>
        <div class="cr-theme-grid">
          ${seeds.map(
            (seed) => html`
              <button
                type="button"
                class="cr-theme-card ${store.themeSeed === seed.id
                  ? 'selected'
                  : ''}"
                @click=${() => store.setThemeSeed(seed.id)}
              >
                <span
                  class="cr-swatch-circle"
                  style=${`background:linear-gradient(135deg, ${seed.topColor} 50%, ${seed.bottomColor} 50%)`}
                ></span>
                <div style="min-width:0">
                  <div class="cr-row-title">${seed.name}</div>
                  <div class="cr-row-subtitle">${seed.subtitle}</div>
                </div>
              </button>
            `,
          )}
        </div>
      </div>
    </div>
  `;
}

function renderDevSettings(store: StoreController): TemplateResult {
  return html`
    <div class="cr-card">
      <div class="cr-row" style="gap:10px;flex-wrap:wrap">
        <button
          type="button"
          class="cr-btn cr-btn-tonal"
          @click=${() => void store.devFastForwardPending()}
        >
          Skip active wait timers
        </button>
        <button
          type="button"
          class="cr-btn cr-btn-outline"
          @click=${() => void store.devResetState()}
        >
          Reset test rules
        </button>
      </div>
    </div>
  `;
}

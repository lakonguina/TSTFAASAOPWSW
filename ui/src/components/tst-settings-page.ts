/**
 * @fileoverview Single-page vertical Google Chrome Settings (`tst://settings`).
 *
 * Eliminates horizontal/side menu rails completely: all 4 concise preferences
 * sections (Unlock wait time, Appearance, Device protection, About — plus DEV
 * tools when running locally) stack cleanly on one scrollable vertical page.
 */

import {html, nothing, type TemplateResult} from 'lit';

import {CHROME_ICONS} from '../icons/chrome_icons.ts';
import type {
  ColorMode,
  SearchEngineId,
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
  EXTENSIONS_URL,
  formatPermissionLabel,
  SEARCH_ENGINES,
} from '../utils/url.ts';

export function renderSettingsPage(store: StoreController): TemplateResult {
  const snap = store.snapshot;
  if (!snap) {
    return html`${nothing}`;
  }

  return html`
    <div class="cr-internal-page">
      <header class="cr-page-header">
        <div class="cr-page-header-inner">
          <button
            type="button"
            class="cr-icon-btn"
            aria-label="Back"
            title="Back"
            @click=${() => store.leaveInternalPage()}
          >
            ${CHROME_ICONS.back}
          </button>
          <h1 class="cr-page-title">Settings</h1>
        </div>
      </header>

      <main class="cr-page-content">
        <section id="settings-account" class="cr-settings-section">
          ${renderAccountAndTelemetrySettings(store)}
        </section>

        <section id="settings-commitment" class="cr-settings-section">
          ${renderWaitTimeSettings(store, snap)}
        </section>

        <section id="settings-search" class="cr-settings-section">
          ${renderSearchAndStartupSettings(store)}
        </section>

        <section id="settings-appearance" class="cr-settings-section">
          ${renderAppearanceSettings(store)}
        </section>

        <section id="settings-permissions" class="cr-settings-section">
          ${renderSitePermissionsSettings(store)}
        </section>

        <section id="settings-network" class="cr-settings-section">
          ${renderProtectionSettings(store, snap)}
        </section>

        ${store.hostInfo.isDev
          ? html`
              <section id="settings-dev" class="cr-settings-section">
                ${renderDevSettings(store)}
              </section>
            `
          : nothing}

        <section id="settings-about" class="cr-settings-section">
          ${renderAboutSettings(store)}
        </section>
      </main>
    </div>
  `;
}

function renderAccountAndTelemetrySettings(
  store: StoreController,
): TemplateResult {
  const cloud = store.cloudStatus ?? {
    signedIn: false,
    uid: null,
    email: null,
    deviceId: 'initializing',
    apiUrl: 'https://europe-west1-tstfaasaopwsw.cloudfunctions.net/api',
    telemetryEnabled: false,
    capturePageTitles: true,
    excludedDomains: [],
    queuedEvents: 0,
    lastSyncMs: null,
    lastSyncError: null,
    usageAccessGranted: true,
    isDefaultBrowser: false,
  };
  const lastSyncLabel = cloud.lastSyncMs
    ? new Date(cloud.lastSyncMs).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      })
    : 'Not synced yet';

  return html`
    <h2 class="cr-section-header">Account &amp; activity telemetry</h2>
    <div class="cr-card">
      ${cloud.signedIn
        ? html`
            <div class="cr-row" style="justify-content:space-between;gap:12px">
              <div class="cr-row-body">
                <div class="cr-row-title">${cloud.email || 'Signed in with Google'}</div>
                <div class="cr-row-subtitle" style="white-space:normal">
                  Device: ${cloud.deviceId} · Queued: ${cloud.queuedEvents} ·
                  Last sync: ${lastSyncLabel}
                  ${cloud.lastSyncError ? ` · Error: ${cloud.lastSyncError}` : ''}
                </div>
              </div>
              <div style="display:flex;gap:8px;flex-shrink:0">
                <button
                  type="button"
                  class="cr-btn cr-btn-outline"
                  ?disabled=${store.cloudBusy || !cloud.apiUrl}
                  @click=${() => void store.cloudSyncNow()}
                >
                  Sync now
                </button>
                <button
                  type="button"
                  class="cr-btn cr-btn-outline"
                  ?disabled=${store.cloudBusy}
                  @click=${() => void store.cloudSignOut()}
                >
                  Sign out
                </button>
              </div>
            </div>

            <div class="cr-row" style="justify-content:space-between">
              <div class="cr-row-body">
                <div class="cr-row-title">Sync screen time, websites &amp; open apps</div>
                <div class="cr-row-subtitle">
                  Per-site granularity (domain + cleaned path, no query params, never incognito)
                </div>
              </div>
              <input
                type="checkbox"
                class="cr-switch"
                ?checked=${cloud.telemetryEnabled}
                ?disabled=${store.cloudBusy}
                @change=${(e: Event) =>
                  void store.cloudUpdatePrefs({
                    telemetryEnabled: (e.target as HTMLInputElement).checked,
                  })}
              />
            </div>

            <div class="cr-row" style="justify-content:space-between">
              <div class="cr-row-body">
                <div class="cr-row-title">Include page titles</div>
                <div class="cr-row-subtitle">
                  Stores truncated tab titles (max 120 chars) for richer long-term context
                </div>
              </div>
              <input
                type="checkbox"
                class="cr-switch"
                ?checked=${cloud.capturePageTitles}
                ?disabled=${store.cloudBusy}
                @change=${(e: Event) =>
                  void store.cloudUpdatePrefs({
                    capturePageTitles: (e.target as HTMLInputElement).checked,
                  })}
              />
            </div>

            <div class="cr-row" style="flex-direction:column;align-items:stretch;gap:8px">
              <div class="cr-row-title">Excluded domains</div>
              <div style="display:flex;gap:8px">
                <input
                  type="text"
                  class="cr-input"
                  style="flex:1"
                  placeholder="mybank.fr, intranet.company.com"
                  .value=${store.cloudExcludedDraft}
                  @input=${(e: Event) => {
                    store.cloudExcludedDraft = (e.target as HTMLInputElement).value;
                  }}
                />
                <button
                  type="button"
                  class="cr-btn cr-btn-outline"
                  ?disabled=${store.cloudBusy}
                  @click=${() => {
                    const domains = store.cloudExcludedDraft
                      .split(',')
                      .map((d) => d.trim().toLowerCase())
                      .filter(Boolean);
                    void store.cloudUpdatePrefs({excludedDomains: domains});
                  }}
                >
                  Save
                </button>
              </div>
            </div>
          `
        : html`
            <div class="cr-row" style="justify-content:space-between;gap:12px;flex-wrap:wrap">
              <div class="cr-row-body">
                <div class="cr-row-title">Sign in with Google</div>
                <div class="cr-row-subtitle" style="white-space:normal">
                  Sync cross-device screen time, per-website activity, and open apps across PC and Android.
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
                <div class="cr-row-title">Usage access required for other Android apps</div>
                <div class="cr-row-subtitle" style="white-space:normal">
                  Enable "Usage access" for TSTFAASAOPWSW so screen time outside the browser is tracked.
                </div>
              </div>
              <button
                type="button"
                class="cr-btn cr-btn-outline"
                style="flex-shrink:0"
                @click=${() => void store.openUsageAccessSettings()}
              >
                Enable now
              </button>
            </div>
          `
        : nothing}

      ${cloud.isDefaultBrowser === false
        ? html`
            <div class="cr-row" style="justify-content:space-between;gap:12px">
              <div class="cr-row-body">
                <div class="cr-row-title">Default web browser</div>
                <div class="cr-row-subtitle" style="white-space:normal">
                  Set TSTFAASAOPWSW as your system default browser so every web link opens here.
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
  `;
}

function renderWaitTimeSettings(
  store: StoreController,
  snap: Snapshot,
): TemplateResult {
  const pendingDelay = snap.pending_delay;
  return html`
    <h2 class="cr-section-header">Unlock wait time</h2>
    <div class="cr-card">
      <div
        class="cr-row clickable"
        @click=${() =>
          store.openDialog({
            kind: 'delay',
            listId: null,
            title: 'Default unlock wait time',
          })}
      >
        <span class="cr-icon-tile blue">${CHROME_ICONS.schedule}</span>
        <div class="cr-row-body">
          <div class="cr-row-title">Default unlock wait time</div>
          <div class="cr-row-subtitle" style="white-space:normal">
            Blocking is instant. Unblocking a rule waits out this timer.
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
        ${CHROME_ICONS.chevronRight}
      </div>

      <div
        class="cr-row clickable"
        @click=${() => store.openInternalPage(BLOCKING_URL)}
      >
        <span class="cr-icon-tile surface">${CHROME_ICONS.shield}</span>
        <div class="cr-row-body">
          <div class="cr-row-title">Manage blocking lists</div>
          <div class="cr-row-subtitle" style="white-space:normal">
            Add websites, feed filters, apps, and schedules inside Blocking.
          </div>
        </div>
        ${CHROME_ICONS.chevronRight}
      </div>
    </div>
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
    <h2 class="cr-section-header">Search &amp; startup</h2>
    <div class="cr-card">
      <div class="cr-row" style="flex-direction:column;align-items:flex-start">
        <div>
          <div class="cr-row-title">Search engine used in the address bar</div>
          <div class="cr-row-subtitle">
            Applies to omnibox queries, New Tab search, and right-click web
            search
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
            Choose what opens when you launch TSTFAASAOPWSW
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
                  Quickly toggle anytime with <code>Ctrl+Shift+B</code>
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
                  Choose a custom folder instead of saving directly to Downloads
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

            <div
              class="cr-row clickable"
              @click=${() => store.openInternalPage(EXTENSIONS_URL)}
            >
              <span class="cr-icon-tile surface">
                ${CHROME_ICONS.extension}
              </span>
              <div class="cr-row-body">
                <div class="cr-row-title">Manage Chrome Extensions</div>
                <div class="cr-row-subtitle">
                  ${store.extensions.length}
                  ${store.extensions.length === 1
                    ? 'extension installed'
                    : 'extensions installed'}
                </div>
              </div>
              ${CHROME_ICONS.chevronRight}
            </div>
          `
        : nothing}
    </div>
  `;
}

function renderSitePermissionsSettings(store: StoreController): TemplateResult {
  const overrideEntries = Object.entries(store.sitePermissions.overrides);

  return html`
    <h2 class="cr-section-header">Site permissions &amp; popups</h2>
    <div class="cr-card">
      ${CORE_SITE_PERMISSIONS.map((perm) => {
        const val = store.defaultPermissionDecision(perm.id);
        const allowAskOption = perm.id !== 'popups' && perm.id !== 'automatic-downloads';
        return html`
          <div class="cr-row">
            <div class="cr-row-body">
              <div class="cr-row-title">${perm.label}</div>
              <div class="cr-row-subtitle">
                ${perm.id === 'popups'
                  ? 'Allow redirects, login popups, and platform handoffs'
                  : 'Default behavior across websites (overridable via the 🔒 address bar icon)'}
              </div>
            </div>
            <select
              class="cr-perm-select"
              aria-label=${`Default ${perm.label} permission`}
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
                  Saved site exceptions (${overrideEntries.length})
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
    <h2 class="cr-section-header">Appearance</h2>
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
            Material You colors applied across tabs, toolbar, and pages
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

function renderProtectionSettings(
  store: StoreController,
  snap: Snapshot,
): TemplateResult {
  const host = store.hostInfo;
  const isPhone = host.platform === 'android';
  const friendlyStatus = host.isDev
    ? host.devSystemDaemon
      ? 'Connected to your computer protection service (0s test wait time).'
      : 'Developer test mode · separate test rules (max 30s wait time).'
    : host.enforcementActive
      ? isPhone
        ? 'Active across your entire phone (websites and apps).'
        : 'Active across your entire computer (websites and apps).'
      : host.enforcementSummary.replace(/\s+/g, ' ').trim();

  return html`
    <h2 class="cr-section-header">Device protection</h2>
    <div class="cr-card">
      <div class="cr-row">
        <span
          class="cr-icon-tile ${host.enforcementActive ? 'emerald' : 'surface'}"
        >
          ${CHROME_ICONS.shieldCheck}
        </span>
        <div class="cr-row-body">
          <div class="cr-row-title">
            ${host.enforcementActive
              ? 'Protection active on this device'
              : 'Device-wide protection inactive'}
          </div>
          <div class="cr-row-subtitle" style="white-space:normal">
            ${friendlyStatus}
          </div>
        </div>
      </div>

      <div class="cr-row">
        <div class="cr-row-body">
          <div class="cr-row-title">
            Block bypasses in other apps &amp; browsers
          </div>
          <div class="cr-row-subtitle" style="white-space:normal">
            Prevents opening blocked websites outside this browser.
          </div>
        </div>
        <button
          type="button"
          class="md-switch"
          role="switch"
          aria-label="Block bypasses in other apps and browsers"
          aria-checked=${String(snap.firewall_lockdown)}
          @click=${() =>
            void store.setFirewallLockdown(!snap.firewall_lockdown)}
        ></button>
      </div>

      <div class="cr-row">
        <div class="cr-row-body">
          <div class="cr-row-title">Keep feed filters up to date</div>
          <div class="cr-row-subtitle" style="white-space:normal">
            Automatically adapts when sites like YouTube, X, or Instagram update
            their design.
          </div>
        </div>
        <button
          type="button"
          class="md-switch"
          role="switch"
          aria-label="Keep feed filters up to date"
          aria-checked=${String(snap.remote_cosmetics_enabled)}
          @click=${() =>
            void store.setRemoteCosmetics(!snap.remote_cosmetics_enabled)}
        ></button>
      </div>
    </div>
  `;
}

function renderAboutSettings(store: StoreController): TemplateResult {
  return html`
    <h2 class="cr-section-header">About</h2>
    <div class="cr-card">
      <div class="cr-row" style="flex-wrap:wrap">
        <div class="cr-row-body">
          <div class="cr-row-title">TSTFAASAOPWSW Browser</div>
          <div class="cr-row-subtitle">
            Version ${store.hostInfo.appVersion} ·
            ${store.hostInfo.platform === 'android' ? 'Android' : 'Linux PC'}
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
    </div>
  `;
}

function renderDevSettings(store: StoreController): TemplateResult {
  const onSystem = store.hostInfo.devSystemDaemon;
  return html`
    <h2 class="cr-section-header">Developer test tools (hidden in prod)</h2>
    <div class="cr-card">
      <div class="cr-row">
        <div class="cr-row-body">
          <div class="cr-row-title">Use real computer rules</div>
          <div class="cr-row-subtitle" style="white-space:normal">
            ${onSystem
              ? 'Using real installed rules (wait time locked to 0s for safety).'
              : 'Isolated test rules (wait time capped at 30 seconds).'}
          </div>
        </div>
        <button
          type="button"
          class="md-switch"
          role="switch"
          aria-label="Use real computer rules"
          aria-checked=${String(onSystem)}
          @click=${() => void store.devSetSystemDaemon(!onSystem)}
        ></button>
      </div>

      ${!onSystem
        ? html`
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
                class="cr-btn cr-btn-danger"
                @click=${() => void store.devResetState()}
              >
                Reset test rules
              </button>
            </div>
          `
        : nothing}
    </div>
  `;
}

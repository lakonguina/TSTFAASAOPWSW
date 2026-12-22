/**
 * @fileoverview Tier 3 Google Chrome Settings internal page (`tst://settings`).
 *
 * Strictly scoped to global browser & device preferences (Wait time, Material You
 * Appearance, Device Protection, About & Updates, and DEV tools) — zero
 * duplication with the `Blocking` panel.
 */

import {html, nothing, type TemplateResult} from 'lit';

import {CHROME_ICONS} from '../icons/chrome_icons.ts';
import type {
  ColorMode,
  SettingsSection,
  Snapshot,
  ThemeSeed,
} from '../model/types.ts';
import type {StoreController} from '../state/store_controller.ts';
import {formatCountdown, formatDelay} from '../utils/format.ts';

export function renderSettingsPage(store: StoreController): TemplateResult {
  const snap = store.snapshot;
  if (!snap) {
    return html`${nothing}`;
  }

  const navItems: Array<{
    id: SettingsSection;
    label: string;
    icon: TemplateResult | unknown;
  }> = [
    {id: 'commitment', label: 'Wait time', icon: CHROME_ICONS.schedule},
    {id: 'appearance', label: 'Appearance', icon: CHROME_ICONS.palette},
    {id: 'network', label: 'Protection', icon: CHROME_ICONS.shield},
    {id: 'about', label: 'About', icon: CHROME_ICONS.info},
  ];
  if (store.hostInfo.isDev) {
    navItems.push({id: 'dev', label: 'Developer', icon: CHROME_ICONS.bug});
  }

  return html`
    <div class="cr-internal-page">
      <div class="cr-settings-layout">
        <nav class="cr-settings-rail" aria-label="Settings sections">
          <div class="cr-settings-rail-title">Settings</div>
          ${navItems.map(
            (item) => html`
              <button
                type="button"
                class="cr-rail-item ${store.settingsSection === item.id
                  ? 'selected'
                  : ''}"
                @click=${() => store.setSettingsSection(item.id)}
              >
                ${item.icon}
                <span>${item.label}</span>
              </button>
            `,
          )}
        </nav>

        <main class="cr-settings-main">
          ${store.settingsSection === 'commitment'
            ? renderWaitTimeSettings(store, snap)
            : store.settingsSection === 'appearance'
              ? renderAppearanceSettings(store)
              : store.settingsSection === 'network'
                ? renderProtectionSettings(store, snap)
                : store.settingsSection === 'dev' && store.hostInfo.isDev
                  ? renderDevSettings(store)
                  : renderAboutSettings(store)}
        </main>
      </div>
    </div>
  `;
}

function renderWaitTimeSettings(
  store: StoreController,
  snap: Snapshot,
): TemplateResult {
  const pendingDelay = snap.pending_delay;
  return html`
    <div class="cr-section-header">Unlock wait time</div>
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
          <div class="cr-row-subtitle">
            Blocking is instant. Unblocking a site or app waits out this timer.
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
        <span style="font-weight:600;color:var(--cr-primary)">
          ${formatDelay(snap.delay_minutes, store.isDevSandbox)}
        </span>
        ${CHROME_ICONS.chevronRight}
      </div>

      <div
        class="cr-row clickable"
        @click=${() => store.openSidePanel('focus')}
      >
        <span class="cr-icon-tile surface">${CHROME_ICONS.shield}</span>
        <div class="cr-row-body">
          <div class="cr-row-title">Manage blocked sites, apps &amp; lists</div>
          <div class="cr-row-subtitle">
            All websites, feed filters, apps, and schedules live in Blocking.
          </div>
        </div>
        ${CHROME_ICONS.chevronRight}
      </div>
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
    <div class="cr-section-header">Appearance</div>
    <div class="cr-card">
      <div class="cr-row" style="flex-wrap:wrap">
        <div class="cr-row-body">
          <div class="cr-row-title">Theme mode</div>
          <div class="cr-row-subtitle">
            Follow your device automatically or pick Light or Dark
          </div>
        </div>
        <div class="cr-segmented" style="min-width:220px">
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
            Material You colors applied across tabs, toolbar, and controls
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
    <div class="cr-section-header">Device protection</div>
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
          <div class="cr-row-subtitle">${friendlyStatus}</div>
        </div>
      </div>

      <div class="cr-row">
        <div class="cr-row-body">
          <div class="cr-row-title">
            Block bypasses in other apps &amp; browsers
          </div>
          <div class="cr-row-subtitle">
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
          <div class="cr-row-subtitle">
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
    <div class="cr-section-header">About</div>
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
                style="color:var(--cr-primary);margin-top:4px;font-weight:500"
              >
                ${store.updateStatus}
              </div>`
            : nothing}
        </div>
        <button
          type="button"
          class="cr-btn cr-btn-tonal"
          @click=${() => void store.checkForUpdates()}
        >
          Check for updates
        </button>
      </div>
    </div>
  `;
}

function renderDevSettings(store: StoreController): TemplateResult {
  const onSystem = store.hostInfo.devSystemDaemon;
  return html`
    <div class="cr-section-header">Developer test tools (hidden in prod)</div>
    <div class="cr-card">
      <div class="cr-row">
        <div class="cr-row-body">
          <div class="cr-row-title">Use real computer rules</div>
          <div class="cr-row-subtitle">
            ${onSystem
              ? 'Using real installed rules (wait time locked to 0s for safety).'
              : 'Isolated test rules (wait time capped at 30 seconds).'}
          </div>
        </div>
        <button
          type="button"
          class="md-switch"
          role="switch"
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

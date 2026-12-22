/**
 * @fileoverview Tier 3 Google Chrome Settings internal page (`tst://settings`),
 * modeled directly after `chrome://settings` with a left navigation rail,
 * centered 680px Material 3 cards, installed OS applications manager, DNS/VPN
 * controls, auto-updater, and isolated DEV sandbox tools.
 */

import {html, nothing, type TemplateResult} from 'lit';

import {CHROME_ICONS} from '../icons/chrome_icons.ts';
import type {SettingsSection, Snapshot} from '../model/types.ts';
import type {StoreController} from '../state/store_controller.ts';
import {
  assignedListForFacet,
  formatCountdown,
  formatDelay,
  formatScheduleSummary,
} from '../utils/format.ts';
import {renderAppIconTile, renderListSummaryRow} from './tst-side-panel.ts';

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
    {id: 'commitment', label: 'Commitment', icon: CHROME_ICONS.schedule},
    {id: 'apps', label: 'Applications', icon: CHROME_ICONS.apps},
    {id: 'lists', label: 'Lists & Blocklists', icon: CHROME_ICONS.lists},
    {id: 'network', label: 'Network & DNS', icon: CHROME_ICONS.shield},
    {id: 'about', label: 'About & Updates', icon: CHROME_ICONS.info},
  ];
  if (store.hostInfo.isDev) {
    navItems.push({id: 'dev', label: 'Developer DEV', icon: CHROME_ICONS.bug});
  }

  return html`
    <div class="cr-internal-page">
      <div class="cr-settings-layout">
        <nav class="cr-settings-rail" aria-label="Settings sections">
          <div style="font-size:18px;font-weight:700;padding:4px 14px 14px">
            Settings
          </div>
          ${navItems.map(
            (item) => html`
              <button
                type="button"
                class="cr-rail-item ${store.settingsSection === item.id
                  ? 'selected'
                  : ''}"
                @click=${() => {
                  store.setSettingsSection(item.id);
                }}
              >
                ${item.icon}
                <span>${item.label}</span>
              </button>
            `,
          )}
        </nav>

        <main class="cr-settings-main">
          ${store.settingsSection === 'commitment'
            ? renderCommitmentSettings(store, snap)
            : store.settingsSection === 'apps'
              ? renderAppsSettings(store, snap)
              : store.settingsSection === 'lists'
                ? renderListsSettings(store, snap)
                : store.settingsSection === 'network'
                  ? renderNetworkSettings(store, snap)
                  : store.settingsSection === 'dev' && store.hostInfo.isDev
                    ? renderDevSettings(store)
                    : renderAboutSettings(store)}
        </main>
      </div>
    </div>
  `;
}

function renderCommitmentSettings(
  store: StoreController,
  snap: Snapshot,
): TemplateResult {
  const pendingDelay = snap.pending_delay;
  return html`
    <div class="cr-section-header">One-way Commitment</div>
    <div class="cr-card">
      <div
        class="cr-row clickable"
        @click=${() =>
          store.openDialog({
            kind: 'delay',
            listId: null,
            title: 'Global reflection delay',
          })}
      >
        <div class="cr-row-body">
          <div class="cr-row-title">Global reflection delay</div>
          <div class="cr-row-subtitle">
            Tightening rules is immediate. Loosening waits out this cooldown.
          </div>
          ${pendingDelay !== null
            ? html`<div style="margin-top:6px">
                <span class="cr-pending-chip">
                  Lowering to ${formatDelay(pendingDelay[0], store.isDevSandbox)}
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
    </div>
  `;
}

function renderAppsSettings(
  store: StoreController,
  snap: Snapshot,
): TemplateResult {
  const q = store.settingsSearchQuery.trim().toLowerCase();
  const apps = store.installedApps.filter(
    (a) =>
      !q ||
      a.label.toLowerCase().includes(q) ||
      a.app_id.toLowerCase().includes(q),
  );
  const editableLists = snap.rule_lists.filter((l) => l.source_url === null);

  return html`
    <div class="cr-section-header">
      Installed Applications (${store.installedApps.length})
    </div>
    <div class="cr-search-box">
      <span style="color:var(--cr-text-muted)">${CHROME_ICONS.search}</span>
      <input
        type="text"
        placeholder="Search installed applications…"
        .value=${store.settingsSearchQuery}
        @input=${(e: Event) => {
          store.setSettingsSearchQuery((e.target as HTMLInputElement).value);
        }}
      />
      ${store.settingsSearchQuery
        ? html`
            <button
              type="button"
              class="cr-search-clear"
              title="Clear search"
              @click=${() => store.setSettingsSearchQuery('')}
            >
              ${CHROME_ICONS.close}
            </button>
          `
        : nothing}
    </div>

    <div class="cr-card">
      ${apps.length === 0
        ? html`<div class="cr-row">
            <span class="cr-row-subtitle">No installed applications found.</span>
          </div>`
        : apps.map((app) => {
            const blocked = snap.blocked_apps.includes(app.app_id);
            const pendingAt = snap.pending_unblocks[app.app_id];
            const facet = `app:${app.app_id}`;
            const win = snap.windows[facet];
            const quota = snap.quotas[facet];
            const hasSchedule = win !== undefined || quota !== undefined;
            const schedule = hasSchedule
              ? formatScheduleSummary(
                  win,
                  quota,
                  snap.usage_seconds[facet] ?? 0,
                )
              : blocked
                ? 'Blocked'
                : 'Allowed';
            return html`
              <div class="cr-row">
                ${renderAppIconTile(app)}
                <div class="cr-row-body">
                  <div class="cr-row-title">${app.label}</div>
                  <div class="cr-row-subtitle">
                    ${pendingAt !== undefined
                      ? html`<span class="cr-pending-chip">
                          Unblocks in ${formatCountdown(pendingAt, store.nowMs)}
                        </span>`
                      : schedule}
                  </div>
                </div>
                <select
                  class="cr-side-select"
                  style="width:110px;height:28px;font-size:12px;flex:0 0 auto"
                  @change=${(e: Event) =>
                    void store.assignFacetToList(
                      facet,
                      (e.target as HTMLSelectElement).value,
                    )}
                >
                  ${editableLists.map(
                    (l) => html`
                      <option
                        value=${l.id}
                        ?selected=${l.id === assignedListForFacet(facet, snap)}
                      >
                        ${l.name}
                      </option>
                    `,
                  )}
                </select>
                <button
                  type="button"
                  class="cr-icon-btn"
                  title="Schedule & daily quota"
                  @click=${() =>
                    store.openDialog({
                      kind: 'schedule',
                      key: facet,
                      title: `Schedule · ${app.label}`,
                    })}
                >
                  ${CHROME_ICONS.schedule}
                </button>
                <button
                  type="button"
                  class="md-switch"
                  role="switch"
                  aria-checked=${String(blocked)}
                  @click=${() => void store.setAppBlocked(app.app_id, !blocked)}
                ></button>
              </div>
            `;
          })}
    </div>
  `;
}

function renderListsSettings(
  store: StoreController,
  snap: Snapshot,
): TemplateResult {
  return html`
    <div style="display:flex;align-items:center;justify-content:space-between">
      <div class="cr-section-header">Rule Lists &amp; Imported Blocklists</div>
      <div style="display:flex;gap:8px">
        <button
          type="button"
          class="cr-btn cr-btn-tonal"
          @click=${() => store.openDialog({kind: 'new-list'})}
        >
          ${CHROME_ICONS.add}
          <span>New list</span>
        </button>
        <button
          type="button"
          class="cr-btn cr-btn-outline"
          @click=${() => store.openDialog({kind: 'import-blocklist'})}
        >
          ${CHROME_ICONS.download}
          <span>Import blocklist</span>
        </button>
      </div>
    </div>
    <div class="cr-card">
      ${snap.rule_lists.map((l) => renderListSummaryRow(store, snap, l))}
    </div>
  `;
}

function renderNetworkSettings(
  store: StoreController,
  snap: Snapshot,
): TemplateResult {
  const host = store.hostInfo;
  return html`
    <div class="cr-section-header">System Enforcement &amp; DNS Firewall</div>
    <div class="cr-card">
      <div class="cr-row">
        <span style="color:${host.enforcementActive ? 'var(--cr-success)' : 'var(--cr-danger)'}">
          ${CHROME_ICONS.shield}
        </span>
        <div class="cr-row-body">
          <div class="cr-row-title">
            ${host.enforcementActive
              ? 'System-wide protection active'
              : 'System enforcement inactive'}
          </div>
          <div class="cr-row-subtitle" style="white-space:pre-line">
            ${host.enforcementSummary}
          </div>
        </div>
      </div>

      <div class="cr-row">
        <div class="cr-row-body">
          <div class="cr-row-title">Strict DNS / Firewall lockdown</div>
          <div class="cr-row-subtitle">
            Blocks encrypted DNS bypasses (DoT/DoH) on PC and enables fail-closed Always-On VPN lockdown on Android.
          </div>
        </div>
        <button
          type="button"
          class="md-switch"
          role="switch"
          aria-checked=${String(snap.firewall_lockdown)}
          @click=${() =>
            void store.setFirewallLockdown(!snap.firewall_lockdown)}
        ></button>
      </div>

      <div class="cr-row">
        <div class="cr-row-body">
          <div class="cr-row-title">Remote cosmetic selectors</div>
          <div class="cr-row-subtitle">
            Fetch updated CSS selectors from GitHub (<code>cosmetics.json</code>) so feed hiding survives site redesigns.
          </div>
        </div>
        <button
          type="button"
          class="md-switch"
          role="switch"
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
    <div class="cr-section-header">About TSTFAASAOPWSW</div>
    <div class="cr-card">
      <div class="cr-row">
        <div class="cr-row-body">
          <div class="cr-row-title">Chromium Self-Commitment Browser</div>
          <div class="cr-row-subtitle">
            App v${store.hostInfo.appVersion} · Shared Rust Core v${store.meta.core_version}
            · Platform: ${store.hostInfo.platform}
          </div>
          ${store.updateStatus
            ? html`<div class="cr-row-subtitle" style="color:var(--cr-primary);margin-top:4px">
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
    <div class="cr-section-header">Local Developer Sandbox (Hidden in Prod)</div>
    <div class="cr-card">
      <div class="cr-row">
        <div class="cr-row-body">
          <div class="cr-row-title">Connect to real PC system daemon</div>
          <div class="cr-row-subtitle">
            ${onSystem
              ? 'Connected to /run/tstfaasaopwsw/daemon.sock (delay locked to 0s for safety).'
              : 'Isolated local DEV sidecar (dev-state.json · max delay capped at 30 seconds).'}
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
            <div class="cr-row" style="gap:10px">
              <button
                type="button"
                class="cr-btn cr-btn-tonal"
                @click=${() => void store.devFastForwardPending()}
              >
                Fast-forward pending timers (0s)
              </button>
              <button
                type="button"
                class="cr-btn cr-btn-danger"
                @click=${() => void store.devResetState()}
              >
                Reset local DEV state
              </button>
            </div>
          `
        : nothing}
    </div>
  `;
}

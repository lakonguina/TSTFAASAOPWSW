/**
 * @fileoverview Chrome New Tab Page (`tst://newtab`) and Blocked Interstitial.
 *
 * Adapts to platform ergonomics:
 * - Android: Authentic Chrome Android NTP (large pill search bar, 4-column
 *   circular shortcuts, compact 1-line Blocking status pill).
 * - Desktop: Spacious Chrome Desktop NTP with shortcut grid and quick actions.
 */

import {html, nothing, type TemplateResult} from 'lit';

import {CHROME_ICONS} from '../icons/chrome_icons.ts';
import type {StoreController} from '../state/store_controller.ts';
import {formatCountdown, formatDelay} from '../utils/format.ts';
import {faviconUrl, hostOf} from '../utils/url.ts';

export function renderNewTabPage(store: StoreController): TemplateResult {
  const snap = store.snapshot;
  if (!snap) {
    return html`${nothing}`;
  }
  const isMobile = store.hostInfo.platform === 'android';

  const delayLabel = formatDelay(snap.delay_minutes, store.isDevSandbox);
  const blockedCount =
    snap.blocked_web.length +
    snap.blocked_apps.length +
    snap.enabled_elements.length;

  return html`
    <div class="cr-internal-page">
      <div class="cr-ntp">
        <div class="cr-ntp-brand">Google</div>

        <form
          class="cr-ntp-search"
          @submit=${(e: Event) => {
            e.preventDefault();
            const input = (
              e.currentTarget as HTMLFormElement
            ).elements.namedItem('q') as HTMLInputElement;
            if (input.value.trim()) {
              void store.navigateActiveTab(input.value);
            }
          }}
        >
          <span style="color:var(--cr-text-muted)">${CHROME_ICONS.search}</span>
          <input
            type="text"
            name="q"
            placeholder=${isMobile
              ? 'Search or type web address'
              : 'Search Google or type a URL'}
            autocomplete="off"
          />
        </form>

        ${snap.bookmarks.length > 0
          ? html`
              <div class="cr-ntp-shortcuts">
                ${snap.bookmarks.slice(0, isMobile ? 8 : 10).map(
                  (bm) => html`
                    <button
                      type="button"
                      class="cr-shortcut-tile"
                      @click=${() => void store.navigateActiveTab(bm.url)}
                    >
                      <span class="cr-shortcut-icon">
                        <img src=${faviconUrl(bm.url)} alt="" />
                      </span>
                      <span class="cr-shortcut-label">
                        ${bm.title || hostOf(bm.url)}
                      </span>
                    </button>
                  `,
                )}
              </div>
            `
          : nothing}

        ${isMobile
          ? html`
              <div class="cr-ntp-mobile-pills">
                <button
                  type="button"
                  class="cr-btn cr-btn-tonal"
                  @click=${() => store.openSidePanel('focus')}
                >
                  ${CHROME_ICONS.shield}
                  <span>
                    Blocking
                    ${blockedCount > 0 ? `(${blockedCount})` : ''} ·
                    ${delayLabel === 'Off' ? 'No wait' : `${delayLabel} wait`}
                  </span>
                </button>
                <button
                  type="button"
                  class="cr-icon-btn"
                  title="Appearance"
                  @click=${() => store.openSettingsTab('appearance')}
                >
                  ${CHROME_ICONS.palette}
                </button>
              </div>
            `
          : html`
              <div
                class="cr-card"
                style="width:100%;max-width:560px;padding:12px 16px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap"
              >
                <div style="display:flex;align-items:center;gap:12px">
                  <span class="cr-icon-tile blue">
                    ${CHROME_ICONS.shieldCheck}
                  </span>
                  <div>
                    <div style="font-weight:600;font-size:13px">
                      ${blockedCount}
                      ${blockedCount === 1 ? 'active block' : 'active blocks'} ·
                      Wait time: ${delayLabel}
                    </div>
                    <div class="cr-row-subtitle">
                      Manage blocked websites, feed filters, apps, and schedules
                    </div>
                  </div>
                </div>
                <div style="display:flex;gap:8px;align-items:center">
                  <button
                    type="button"
                    class="cr-btn cr-btn-tonal"
                    @click=${() => store.openSidePanel('focus')}
                  >
                    ${CHROME_ICONS.shield}
                    <span>Blocking</span>
                  </button>
                  <button
                    type="button"
                    class="cr-icon-btn"
                    title="Appearance & colors"
                    @click=${() => store.openSettingsTab('appearance')}
                  >
                    ${CHROME_ICONS.palette}
                  </button>
                  <button
                    type="button"
                    class="cr-icon-btn"
                    title="Settings"
                    @click=${() => store.openSettingsTab('commitment')}
                  >
                    ${CHROME_ICONS.settings}
                  </button>
                </div>
              </div>
            `}
      </div>
    </div>
  `;
}

export function renderBlockedPage(
  store: StoreController,
  blockedUrl: string,
): TemplateResult {
  const snap = store.snapshot;
  const domain = hostOf(blockedUrl);
  const pendingAt = snap?.pending_web_removals[domain];

  return html`
    <div class="cr-blocked-page">
      <div class="cr-blocked-card">
        <div class="cr-blocked-icon">${CHROME_ICONS.lock}</div>
        <h1 style="margin:0;font-size:20px;font-weight:600">
          This page is blocked
        </h1>
        <div
          style="font-family:monospace;font-size:12.5px;color:var(--cr-text-secondary);word-break:break-all"
        >
          ${blockedUrl}
        </div>
        ${pendingAt !== undefined
          ? html`<div class="cr-pending-chip">
              Unlocks in ${formatCountdown(pendingAt, store.nowMs)}
            </div>`
          : nothing}
        <div style="display:flex;gap:10px;margin-top:8px">
          <button
            type="button"
            class="cr-btn cr-btn-primary"
            @click=${() => store.leaveBlockedPage()}
          >
            Go back
          </button>
          <button
            type="button"
            class="cr-btn cr-btn-outline"
            @click=${() => store.openSidePanel('focus')}
          >
            Open Blocking
          </button>
        </div>
      </div>
    </div>
  `;
}

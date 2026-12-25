/**
 * @fileoverview Authentic Google Chrome New Tab Page (`dorabora://newtab`) and
 * Error / Blocked Interstitials.
 *
 * Mirrors real Google Chrome (`chrome://newtab`): clean search wordmark,
 * centered pill search bar, and user shortcut grid (zero blocking widgets on
 * the home page).
 */

import {html, nothing, type TemplateResult} from 'lit';

import {CHROME_ICONS} from '../icons/chrome_icons.ts';
import type {BrowserTab} from '../model/types.ts';
import type {StoreController} from '../state/store_controller.ts';
import {formatCountdown} from '../utils/format.ts';
import {
  BLOCKING_URL,
  faviconUrl,
  hostOf,
  SEARCH_ENGINES,
} from '../utils/url.ts';

export function renderNewTabPage(store: StoreController): TemplateResult {
  const snap = store.snapshot;
  if (!snap && !store.hostInfo.chromeExtension) {
    return html`${nothing}`;
  }
  const bookmarks = snap?.bookmarks ?? [];
  const isMobile = store.hostInfo.platform === 'android';
  const isIncognito = store.activeTab.incognito;
  const engineLabel = SEARCH_ENGINES[store.searchEngine].label;

  return html`
    <div class="cr-internal-page cr-ntp-page">
      <div class="cr-ntp">
        <div
          class="cr-ntp-brand ${!isIncognito && store.searchEngine === 'google'
            ? 'is-google'
            : ''}"
        >
          ${isIncognito
            ? 'Incognito'
            : store.searchEngine === 'google'
              ? html`<span style="color:#4285F4">G</span
                  ><span style="color:#EA4335">o</span
                  ><span style="color:#FBBC05">o</span
                  ><span style="color:#4285F4">g</span
                  ><span style="color:#34A853">l</span
                  ><span style="color:#EA4335">e</span>`
              : engineLabel}
        </div>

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
              ? `Search ${engineLabel} or type URL`
              : `Search ${engineLabel} or type a URL`}
            autocomplete="off"
          />
        </form>

        ${isIncognito
          ? html`
              <div class="cr-card cr-incognito-card">
                <span class="cr-icon-tile surface">
                  ${CHROME_ICONS.incognito}
                </span>
                <div class="cr-row-body">
                  <div class="cr-row-title">You’ve gone Incognito</div>
                  <div class="cr-row-subtitle" style="white-space:normal">
                    Pages you view in this tab won’t stick around in your
                    browser history, cookies, or site data after you close all
                    Incognito tabs.
                  </div>
                </div>
              </div>
            `
          : bookmarks.filter((bm) => /^https?:\/\//i.test(bm.url)).length > 0
            ? html`
                <div class="cr-ntp-shortcuts">
                  ${bookmarks
                    .filter((bm) => /^https?:\/\//i.test(bm.url))
                    .slice(0, isMobile ? 8 : 10)
                    .map(
                    (bm) => html`
                      <button
                        type="button"
                        class="cr-shortcut-tile"
                        @click=${() => void store.navigateActiveTab(bm.url)}
                        @auxclick=${(e: MouseEvent) => {
                          if (e.button === 1) {
                            e.preventDefault();
                            void store.openTab(bm.url, false);
                          }
                        }}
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
            @click=${() => store.openInternalPage(BLOCKING_URL)}
          >
            Open Blocking
          </button>
        </div>
      </div>
    </div>
  `;
}

export function renderSslWarningPage(
  store: StoreController,
  tab: BrowserTab,
): TemplateResult {
  const host = tab.sslErrorHost ?? hostOf(tab.url);
  return html`
    <div class="cr-blocked-page">
      <div class="cr-blocked-card" style="text-align:left;align-items:flex-start">
        <div class="cr-blocked-icon">${CHROME_ICONS.warning}</div>
        <h1 style="margin:0;font-size:21px;font-weight:600">
          Your connection is not private
        </h1>
        <div class="cr-row-subtitle" style="font-size:13.5px;white-space:normal">
          Attackers might be trying to steal your information from
          <strong>${host}</strong> (for example, passwords, messages, or credit
          cards).
        </div>
        <div
          style="font-family:monospace;font-size:12px;color:var(--cr-text-muted)"
        >
          NET::ERR_CERT_AUTHORITY_INVALID
        </div>

        <div
          style="display:flex;width:100%;justify-content:space-between;align-items:center;gap:10px;margin-top:8px;flex-wrap:wrap"
        >
          <details style="width:100%;order:2;margin-top:6px">
            <summary
              class="cr-btn cr-btn-outline"
              style="list-style:none;display:inline-flex;cursor:pointer"
            >
              Advanced
            </summary>
            <div
              class="cr-card"
              style="margin-top:12px;padding:14px;display:flex;flex-direction:column;gap:10px"
            >
              <div class="cr-row-subtitle" style="white-space:normal">
                This server could not prove that it is <strong>${host}</strong>;
                its security certificate is self-signed or not trusted by your
                device.
              </div>
              <button
                type="button"
                class="cr-btn cr-btn-danger"
                style="align-self:flex-start"
                @click=${() => void store.proceedPastSslWarning()}
              >
                Proceed to ${host} (unsafe)
              </button>
            </div>
          </details>

          <button
            type="button"
            class="cr-btn cr-btn-primary"
            style="margin-left:auto"
            @click=${() => store.leaveBlockedPage()}
          >
            Back to safety
          </button>
        </div>
      </div>
    </div>
  `;
}

export function renderNetworkErrorPage(
  store: StoreController,
  tab: BrowserTab,
): TemplateResult {
  const host = hostOf(tab.url) || tab.url;
  return html`
    <div class="cr-blocked-page">
      <div class="cr-blocked-card">
        <div
          class="cr-blocked-icon"
          style="background:var(--cr-omnibox-bg);color:var(--cr-text-secondary)"
        >
          ${CHROME_ICONS.globe}
        </div>
        <h1 style="margin:0;font-size:20px;font-weight:600">
          This site can’t be reached
        </h1>
        <div class="cr-row-subtitle" style="font-size:13px;white-space:normal">
          <strong>${host}</strong> could not be loaded. Check your connection or
          the address and try again.
        </div>
        <div
          style="font-family:monospace;font-size:12px;color:var(--cr-text-muted)"
        >
          ${tab.networkError}
        </div>
        <div style="display:flex;gap:10px;margin-top:8px">
          <button
            type="button"
            class="cr-btn cr-btn-primary"
            @click=${() => store.reloadOrStop()}
          >
            Reload
          </button>
          <button
            type="button"
            class="cr-btn cr-btn-outline"
            @click=${() => store.leaveBlockedPage()}
          >
            Go back
          </button>
        </div>
      </div>
    </div>
  `;
}

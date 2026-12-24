/**
 * @fileoverview Authentic Google Chrome Page Info (`lock` / `info` Omnibox icon):
 * - Displays connection security status (`Connection is secure` for HTTPS,
 *   `Connection is not secure` for HTTP, or `Internal browser page` for `dorabora://`),
 *   full URL with one-tap copy, and standard page actions.
 * - Contains zero blocking rules (all blocking lives cleanly in `dorabora://blocking`).
 */

import {html, nothing, type TemplateResult} from 'lit';

import {CHROME_ICONS} from '../icons/chrome_icons.ts';
import type {SitePermissionDecision} from '../model/types.ts';
import type {StoreController} from '../state/store_controller.ts';
import {
  CORE_SITE_PERMISSIONS,
  defaultTitleForUrl,
  formatPermissionLabel,
  hostOf,
  isHttpUrl,
  isNavigableWebUrl,
  parseInternalPage,
  unwrapViewSource,
} from '../utils/url.ts';

export function renderSitePopover(store: StoreController): TemplateResult {
  if (!store.sitePopoverOpen) {
    return html`${nothing}`;
  }
  const tab = store.activeTab;
  const isMobile = store.hostInfo.platform === 'android';
  const internal = parseInternalPage(tab.url);
  const innerUrl = unwrapViewSource(tab.url);

  if (!isNavigableWebUrl(tab.url) || internal !== null || !isHttpUrl(innerUrl)) {
    const title = defaultTitleForUrl(tab.url);
    return html`
      <div
        class="cr-popover cr-site-popover"
        role="dialog"
        aria-label="Page information"
      >
        ${isMobile ? html`<div class="cr-sheet-handle"></div>` : nothing}
        <div class="cr-pageinfo-head">
          <div class="cr-pageinfo-domain">${title}</div>
          <button
            type="button"
            class="cr-icon-btn"
            aria-label="Close page information"
            @click=${() => store.closeTransientMenus()}
          >
            ${CHROME_ICONS.close}
          </button>
        </div>

        <div class="cr-card">
          <div class="cr-row">
            <span class="cr-icon-tile blue">${CHROME_ICONS.info}</span>
            <div class="cr-row-body">
              <div class="cr-row-title">Built-in browser page</div>
              <div class="cr-row-subtitle" style="white-space:normal">
                You are viewing a secure internal Dorabora page
                (<code>${tab.url}</code>).
              </div>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  const isHttps = /^https:\/\//i.test(innerUrl);
  const domain = hostOf(innerUrl) || innerUrl;
  let origin = `${isHttps ? 'https' : 'http'}://${domain}`;
  try {
    origin = new URL(innerUrl).origin;
  } catch {}
  const snap = store.snapshot;
  const isBookmarked =
    snap !== null && snap.bookmarks.some((b) => b.url === innerUrl);

  const primaryPermIds = [
    'popups',
    'geolocation',
    'media',
    'notifications',
    'clipboard-read',
  ];
  const extraOriginPerms = Object.keys(store.sitePermissions.overrides)
    .filter((k) => k.startsWith(`${origin}|`))
    .map((k) => k.slice(origin.length + 1))
    .filter((perm) => !primaryPermIds.includes(perm));
  const shownPermissions = [...primaryPermIds, ...extraOriginPerms];
  const hasOriginOverrides = Object.keys(store.sitePermissions.overrides).some(
    (k) => k.startsWith(`${origin}|`),
  );

  return html`
    <div
      class="cr-popover cr-site-popover"
      role="dialog"
      aria-label="Site information"
    >
      ${isMobile ? html`<div class="cr-sheet-handle"></div>` : nothing}
      <div class="cr-pageinfo-head">
        <div class="cr-pageinfo-domain">${domain}</div>
        <button
          type="button"
          class="cr-icon-btn"
          aria-label="Close site information"
          @click=${() => store.closeTransientMenus()}
        >
          ${CHROME_ICONS.close}
        </button>
      </div>

      <div class="cr-card">
        <div class="cr-row" style="align-items:flex-start">
          <span class="cr-icon-tile ${isHttps ? 'emerald' : 'warning'}">
            ${isHttps ? CHROME_ICONS.lock : CHROME_ICONS.warning}
          </span>
          <div class="cr-row-body">
            <div class="cr-row-title">
              ${isHttps ? 'Connection is secure' : 'Connection is not secure'}
            </div>
            <div class="cr-row-subtitle" style="white-space:normal">
              ${isHttps
                ? 'Your information (for example, passwords or messages) is private when it is sent to this site.'
                : 'You should not enter sensitive information on this site (for example, passwords or credit cards).'}
            </div>
          </div>
        </div>

        <div class="cr-row">
          <div class="cr-row-body">
            <div class="cr-row-title">Page address</div>
            <div
              class="cr-row-subtitle"
              style="overflow-wrap:anywhere;white-space:normal;user-select:text"
            >
              ${tab.url}
            </div>
          </div>
          <button
            type="button"
            class="cr-btn cr-btn-tonal"
            @click=${() => {
              void store.bridge.copyText(innerUrl);
              store.closeTransientMenus();
              store.showToast('URL copied');
            }}
          >
            ${CHROME_ICONS.copy}
            <span>Copy</span>
          </button>
        </div>

        <div
          class="cr-row clickable"
          @click=${() => void store.clearActiveSiteData()}
        >
          <span class="cr-icon-tile surface">${CHROME_ICONS.trash}</span>
          <div class="cr-row-body">
            <div class="cr-row-title">Clear cookies &amp; site data</div>
            <div class="cr-row-subtitle" style="white-space:normal">
              Sign out and reset stored data for ${domain}
            </div>
          </div>
        </div>
      </div>

      <div class="cr-section-bar" style="margin-top:10px;padding:0 2px">
        <span class="cr-section-label">Permissions</span>
        ${hasOriginOverrides
          ? html`
              <button
                type="button"
                class="cr-btn cr-btn-outline"
                style="height:26px;padding:0 10px;font-size:11.5px"
                @click=${() => void store.resetSitePermissions(origin)}
              >
                Reset permissions
              </button>
            `
          : nothing}
      </div>

      <div class="cr-card" style="margin-top:4px">
        ${shownPermissions.map((permId) => {
          const permKey = `${origin}|${permId}`;
          const currentVal: SitePermissionDecision = Object.hasOwn(
            store.sitePermissions.overrides,
            permKey,
          )
            ? store.sitePermissions.overrides[permKey]
            : 'ask';
          const globalDef = store.defaultPermissionDecision(permId);
          const defLabel =
            globalDef === 'allow'
              ? 'Allow'
              : globalDef === 'block'
                ? 'Block'
                : 'Ask';
          const known = CORE_SITE_PERMISSIONS.find((p) => p.id === permId);
          const label = known ? known.label : formatPermissionLabel(permId);
          return html`
            <div class="cr-row" style="padding:8px 12px;min-height:42px">
              <div class="cr-row-body">
                <div class="cr-row-title" style="font-size:13px">${label}</div>
              </div>
              <select
                class="cr-perm-select"
                aria-label=${`${label} permission for ${domain}`}
                .value=${currentVal}
                @change=${(e: Event) => {
                  const val = (e.target as HTMLSelectElement)
                    .value as SitePermissionDecision;
                  void store.setSitePermission(origin, permId, val);
                }}
              >
                <option value="ask" ?selected=${currentVal === 'ask'}>
                  Default (${defLabel})
                </option>
                <option value="allow" ?selected=${currentVal === 'allow'}>
                  Allow
                </option>
                <option value="block" ?selected=${currentVal === 'block'}>
                  Block
                </option>
              </select>
            </div>
          `;
        })}
      </div>

      <div style="display:flex;gap:8px;margin-top:12px;flex-wrap:wrap">
        <button
          type="button"
          class="cr-btn cr-btn-outline"
          style="flex:1"
          @click=${() => {
            void store.toggleBookmarkActiveTab();
            store.closeTransientMenus();
          }}
        >
          ${isBookmarked ? CHROME_ICONS.starFilled : CHROME_ICONS.star}
          <span>${isBookmarked ? 'Bookmarked' : 'Bookmark'}</span>
        </button>

        <button
          type="button"
          class="cr-btn cr-btn-outline"
          style="flex:1"
          @click=${() => store.viewPageSource(innerUrl)}
        >
          ${CHROME_ICONS.code}
          <span>Page source</span>
        </button>

        ${!isMobile && tab.zoom !== 1
          ? html`
              <button
                type="button"
                class="cr-btn cr-btn-outline"
                style="flex:1"
                @click=${() => {
                  store.adjustZoom('reset');
                  store.closeTransientMenus();
                }}
              >
                <span>Reset zoom (${Math.round(tab.zoom * 100)}%)</span>
              </button>
            `
          : nothing}
      </div>
    </div>
  `;
}

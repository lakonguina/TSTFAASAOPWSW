/**
 * @fileoverview Authentic Google Chrome Android Material 3 Bars & Overlays:
 * - Toolbar: Home button, domain pill Omnibox with favicon preview & Paste & go,
 *   New Tab `+` button, rounded-square tab counter, and `⋮` menu trigger.
 * - App Menu: 5-icon top action bar (Forward hold-for-history, Bookmark, Page
 *   info, Share, Reload), Desktop-site checkbox, and Chrome utilities.
 * - Overlays: Find-in-page bar, 2-column Mobile Tab Grid, and Nav History stack.
 */

import {html, nothing, type TemplateResult} from 'lit';

import {CHROME_ICONS} from '../icons/chrome_icons.ts';
import type {OmniboxSuggestion, Snapshot} from '../model/types.ts';
import type {StoreController} from '../state/store_controller.ts';
import {domainRemainingQuotaSeconds} from '../utils/format.ts';
import {
  BLOCKING_URL,
  BOOKMARKS_URL,
  defaultTitleForUrl,
  displayOmniboxUrl,
  DOWNLOADS_URL,
  faviconUrl,
  HISTORY_URL,
  hostOf,
  isHttpUrl,
  isNavigableWebUrl,
  NEW_TAB_URL,
  parseInternalPage,
  SEARCH_ENGINES,
  unwrapViewSource,
} from '../utils/url.ts';

let navHoldTimer: number | null = null;
function clearNavHoldTimer(): void {
  if (navHoldTimer !== null) {
    window.clearTimeout(navHoldTimer);
    navHoldTimer = null;
  }
}

export function renderChromeToolbar(store: StoreController): TemplateResult {
  const snap = store.snapshot;
  const tab = store.activeTab;
  const innerUrl = unwrapViewSource(tab.url);
  const domain = hostOf(innerUrl);
  const internal = parseInternalPage(tab.url);
  const isHttps = /^https:\/\//i.test(innerUrl);
  const isHttpPlain = /^http:\/\//i.test(innerUrl);

  const quotaInfo =
    snap && domain ? domainRemainingQuotaSeconds(domain, snap) : null;

  // Authentic Chrome Android: show clean domain name when unfocused on phone
  const unfocusedText =
    isHttpUrl(tab.url) && domain ? domain : displayOmniboxUrl(tab.url);
  const shownUrl = store.omniboxFocused ? store.omniboxDraft : unfocusedText;

  const securityIcon =
    internal !== null
      ? CHROME_ICONS.info
      : isHttps
        ? CHROME_ICONS.lock
        : isHttpPlain
          ? CHROME_ICONS.warning
          : CHROME_ICONS.info;
  const securityTitle =
    internal !== null
      ? 'View page information'
      : isHttps
        ? 'Connection is secure. View site information'
        : 'Connection is not secure. View site information';

  const searchEngineName = SEARCH_ENGINES[store.searchEngine].label;
  const selectedSuggestion =
    store.omniboxFocused && store.omniboxSuggestions.length > 0
      ? store.omniboxSuggestions[store.omniboxSelectedIndex]
      : undefined;
  const activePreviewDomain = selectedSuggestion
    ? selectedSuggestion.faviconDomain ||
      (selectedSuggestion.kind !== 'search' &&
      selectedSuggestion.kind !== 'internal'
        ? hostOf(selectedSuggestion.value)
        : '')
    : '';
  const activePreviewFavicon = activePreviewDomain
    ? faviconUrl(activePreviewDomain)
    : '';

  return html`
    <div class="cr-toolbar">
      <button
        type="button"
        class="cr-icon-btn"
        title="Home"
        @click=${() => store.goHome()}
      >
        ${CHROME_ICONS.home}
      </button>

      <div class="cr-omnibox-wrap">
        <div
          class="cr-omnibox ${store.omniboxFocused
            ? 'focused'
            : ''} ${tab.incognito ? 'is-incognito' : ''}"
        >
          ${tab.incognito && !store.omniboxFocused
            ? html`
                <span class="cr-incognito-pill" title="Incognito tab">
                  ${CHROME_ICONS.incognito}
                </span>
              `
            : nothing}
          ${store.omniboxFocused
            ? activePreviewFavicon
              ? html`
                  <span class="cr-omnibox-lead-icon has-favicon">
                    <img
                      class="cr-omnibox-lead-favicon"
                      src=${activePreviewFavicon}
                      referrerpolicy="no-referrer"
                      alt=""
                      @error=${(e: Event) => {
                        const img = e.currentTarget as HTMLImageElement;
                        img.style.display = 'none';
                        const fb = img.nextElementSibling as HTMLElement | null;
                        if (fb) fb.style.display = 'inline-grid';
                      }}
                    />
                    <span style="display:none;place-items:center">
                      ${CHROME_ICONS.globe}
                    </span>
                  </span>
                `
              : html`
                  <span class="cr-omnibox-lead-icon">
                    ${CHROME_ICONS.search}
                  </span>
                `
            : internal === 'newtab' && !tab.incognito
              ? html`
                  <span class="cr-omnibox-lead-icon">
                    ${CHROME_ICONS.search}
                  </span>
                `
              : internal !== 'newtab'
                ? html`
                    <button
                      type="button"
                      class="cr-tune-btn ${store.sitePopoverOpen ? 'active' : ''}"
                      aria-label=${securityTitle}
                      title=${securityTitle}
                      @click=${() => store.toggleSitePopover()}
                    >
                      ${securityIcon}
                    </button>
                  `
                : nothing}

          <input
            id="cr-omnibox-input"
            type="text"
            class="cr-omnibox-input"
            placeholder=${`Search ${searchEngineName} or type URL`}
            autocomplete="off"
            spellcheck="false"
            .value=${shownUrl}
            @focus=${(e: FocusEvent) => {
              store.setOmniboxFocus(true);
              const input = e.currentTarget as HTMLInputElement;
              queueMicrotask(() => input.select());
            }}
            @blur=${() => {
              if (store.omniboxFocused) {
                store.setOmniboxFocus(false);
              }
            }}
            @input=${(e: Event) =>
              store.setOmniboxDraft((e.target as HTMLInputElement).value)}
            @keydown=${(e: KeyboardEvent) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                store.moveOmniboxSelection(1);
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                store.moveOmniboxSelection(-1);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                store.setOmniboxFocus(false);
                (e.currentTarget as HTMLInputElement).blur();
              } else if (e.key === 'Enter') {
                e.preventDefault();
                const inputEl = e.currentTarget as HTMLInputElement;
                const picked =
                  store.omniboxSelectedIndex > 0
                    ? store.omniboxSuggestions[store.omniboxSelectedIndex]
                    : undefined;
                if (picked) {
                  store.commitOmniboxSuggestion(picked);
                } else {
                  void store.navigateActiveTab(inputEl.value);
                }
                inputEl.blur();
              }
            }}
          />

          ${store.omniboxFocused
            ? html`
                ${store.omniboxDraft
                  ? html`
                      <button
                        type="button"
                        class="cr-search-clear"
                        title="Clear"
                        @mousedown=${(e: MouseEvent) => {
                          e.preventDefault();
                          store.setOmniboxDraft('');
                        }}
                      >
                        ${CHROME_ICONS.close}
                      </button>
                    `
                  : nothing}
                <button
                  type="button"
                  class="cr-quota-pill"
                  title="Paste clipboard address and navigate"
                  @mousedown=${(e: MouseEvent) => {
                    e.preventDefault();
                    void store.pasteAndGo();
                  }}
                >
                  ${CHROME_ICONS.paste}
                  <span>Paste &amp; go</span>
                </button>
              `
            : nothing}

          ${!store.omniboxFocused && quotaInfo !== null
            ? html`
                <button
                  type="button"
                  class="cr-quota-pill"
                  title="Daily time remaining. Open Blocking"
                  @click=${() => store.openInternalPage(BLOCKING_URL)}
                >
                  ${Math.ceil(quotaInfo.remainingSeconds / 60)}m
                </button>
              `
            : nothing}
        </div>

        ${store.omniboxFocused && store.omniboxSuggestions.length > 0
          ? renderSuggestionsDropdown(store)
          : nothing}
      </div>

      <button
        type="button"
        class="cr-icon-btn"
        aria-label="New tab"
        title="New tab"
        @click=${() => void store.openTab(NEW_TAB_URL, true)}
      >
        ${CHROME_ICONS.add}
      </button>
      <button
        type="button"
        class="cr-icon-btn"
        aria-label="Switch tabs"
        title="Switch tabs"
        @click=${() => store.setMobileTabsOpen(true)}
      >
        <span class="cr-mobile-tab-badge">${store.tabs.length}</span>
      </button>

      <button
        type="button"
        class="cr-icon-btn ${store.appMenuOpen ? 'active' : ''}"
        title="More options"
        @click=${() => store.toggleAppMenu()}
      >
        ${CHROME_ICONS.moreVert}
      </button>

      ${tab.loading
        ? html`
            <div class="cr-loading-bar">
              <div
                class="cr-loading-bar-fill"
                style=${`width:${Math.max(15, tab.progress)}%`}
              ></div>
            </div>
          `
        : nothing}
    </div>
  `;
}

function renderHighlightedText(
  text: string,
  query: string,
  kind: OmniboxSuggestion['kind'],
): TemplateResult {
  const q = query.trim();
  if (!q) return html`${text}`;
  const lowerText = text.toLowerCase();
  const lowerQuery = q.toLowerCase();
  if (
    kind === 'search' &&
    lowerText.startsWith(lowerQuery) &&
    text.length > q.length
  ) {
    const typed = text.slice(0, q.length);
    const completion = text.slice(q.length);
    return html`${typed}<span class="cr-suggestion-match">${completion}</span>`;
  }
  const idx = lowerText.indexOf(lowerQuery);
  if (idx === -1) return html`${text}`;
  const before = text.slice(0, idx);
  const match = text.slice(idx, idx + q.length);
  const after = text.slice(idx + q.length);
  return html`${before}<span class="cr-suggestion-match">${match}</span>${after}`;
}

function renderSuggestionsDropdown(store: StoreController): TemplateResult {
  const query = store.omniboxDraft.trim();
  const fallbackIconFor = (s: OmniboxSuggestion): TemplateResult => {
    if (s.kind === 'bookmark') return CHROME_ICONS.starFilled;
    if (s.kind === 'history') return CHROME_ICONS.history;
    if (s.kind === 'internal') return CHROME_ICONS.settings;
    if (s.kind === 'navigate' || s.kind === 'tab') return CHROME_ICONS.globe;
    return CHROME_ICONS.search;
  };

  const renderLeadingIcon = (s: OmniboxSuggestion): TemplateResult => {
    const domain =
      s.faviconDomain ||
      (s.kind === 'bookmark' ||
      s.kind === 'history' ||
      s.kind === 'navigate' ||
      s.kind === 'tab'
        ? hostOf(s.value)
        : '');
    const fav = domain ? faviconUrl(domain) : '';
    if (!fav) {
      return html`<span class="cr-suggestion-icon">${fallbackIconFor(s)}</span>`;
    }
    return html`
      <span class="cr-suggestion-icon has-favicon">
        <img
          class="cr-suggestion-favicon"
          src=${fav}
          referrerpolicy="no-referrer"
          alt=""
          @load=${(e: Event) => {
            const img = e.currentTarget as HTMLImageElement;
            img.style.display = '';
            const fb = img.nextElementSibling as HTMLElement | null;
            if (fb) fb.style.display = 'none';
          }}
          @error=${(e: Event) => {
            const img = e.currentTarget as HTMLImageElement;
            img.style.display = 'none';
            const fb = img.nextElementSibling as HTMLElement | null;
            if (fb) fb.style.display = 'inline-flex';
          }}
        />
        <span class="cr-suggestion-fallback" style="display:none">
          ${fallbackIconFor(s)}
        </span>
      </span>
    `;
  };

  return html`
    <div class="cr-suggestions" role="listbox">
      ${store.omniboxSuggestions.map(
        (s, idx) => html`
          <button
            type="button"
            class="cr-suggestion-row ${idx === store.omniboxSelectedIndex
              ? 'selected'
              : ''}"
            @mousedown=${(e: MouseEvent) => {
              e.preventDefault();
              store.commitOmniboxSuggestion(s);
            }}
          >
            ${renderLeadingIcon(s)}
            <div class="cr-suggestion-text">
              <div class="cr-suggestion-line">
                <span class="cr-suggestion-primary">
                  ${renderHighlightedText(s.label, query, s.kind)}
                </span>
                ${s.secondary
                  ? html`<span class="cr-suggestion-dash">·</span>
                      <span
                        class="cr-suggestion-secondary ${s.kind === 'search'
                          ? 'is-search'
                          : ''}"
                      >
                        ${s.secondary}
                      </span>`
                  : nothing}
              </div>
            </div>
            ${s.kind === 'tab'
              ? html`<span class="cr-suggestion-switch-pill">
                  Switch to tab
                </span>`
              : s.kind === 'bookmark'
                ? html`<span class="cr-suggestion-star" aria-hidden="true">
                    ${CHROME_ICONS.starFilled}
                  </span>`
                : nothing}
          </button>
        `,
      )}
    </div>
  `;
}

export function renderAppMenu(store: StoreController): TemplateResult {
  if (!store.appMenuOpen) {
    return html`${nothing}`;
  }
  const snap: Snapshot | null = store.snapshot;
  const tab = store.activeTab;
  const isBookmarked =
    snap !== null &&
    isHttpUrl(tab.url) &&
    snap.bookmarks.some((b) => b.url === tab.url);

  return html`
    <div class="cr-popover cr-app-menu" role="menu">
      <div class="cr-mobile-menu-top">
        <button
          type="button"
          class="cr-icon-btn"
          title="Forward (Hold for tab history)"
          ?disabled=${!tab.canGoForward &&
          tab.internalIndex >= tab.internalHistory.length - 1}
          @click=${() => {
            store.closeTransientMenus();
            store.goForward();
          }}
          @pointerdown=${(e: PointerEvent) => {
            if (tab.internalHistory.length <= 1) return;
            clearNavHoldTimer();
            const {clientX, clientY} = e;
            navHoldTimer = window.setTimeout(() => {
              navHoldTimer = null;
              store.openNavHistoryPopover(clientX, clientY);
            }, 480);
          }}
          @pointerup=${clearNavHoldTimer}
          @pointerleave=${clearNavHoldTimer}
        >
          ${CHROME_ICONS.forward}
        </button>
        <button
          type="button"
          class="cr-icon-btn"
          title="Bookmark"
          ?disabled=${!isHttpUrl(tab.url)}
          @click=${() => {
            store.closeTransientMenus();
            void store.toggleBookmarkActiveTab();
          }}
        >
          ${isBookmarked ? CHROME_ICONS.starFilled : CHROME_ICONS.star}
        </button>
        <button
          type="button"
          class="cr-icon-btn"
          aria-label="Page information"
          title="Page information"
          @click=${() => store.toggleSitePopover()}
        >
          ${CHROME_ICONS.info}
        </button>
        <button
          type="button"
          class="cr-icon-btn"
          title="Share"
          ?disabled=${!isHttpUrl(tab.url)}
          @click=${() => {
            store.closeTransientMenus();
            void store.bridge.shareUrl(tab.url);
          }}
        >
          ${CHROME_ICONS.share}
        </button>
        <button
          type="button"
          class="cr-icon-btn"
          title="Reload"
          @click=${() => {
            store.closeTransientMenus();
            store.reloadOrStop();
          }}
        >
          ${tab.loading ? CHROME_ICONS.close : CHROME_ICONS.reload}
        </button>
      </div>

      <button
        type="button"
        class="cr-menu-item"
        @click=${() => void store.openTab(NEW_TAB_URL, true)}
      >
        ${CHROME_ICONS.add}
        <span>New tab</span>
      </button>

      <button
        type="button"
        class="cr-menu-item"
        @click=${() => void store.openIncognitoTab(NEW_TAB_URL)}
      >
        ${CHROME_ICONS.incognito}
        <span>New Incognito tab</span>
      </button>

      <div class="cr-menu-divider"></div>

      <button
        type="button"
        class="cr-menu-item"
        @click=${() => store.openInternalPage(BOOKMARKS_URL)}
      >
        ${CHROME_ICONS.bookmarks}
        <span>Bookmarks</span>
      </button>
      <button
        type="button"
        class="cr-menu-item"
        @click=${() => store.openInternalPage(HISTORY_URL)}
      >
        ${CHROME_ICONS.history}
        <span>History</span>
      </button>
      <button
        type="button"
        class="cr-menu-item"
        @click=${() => store.openInternalPage(DOWNLOADS_URL)}
      >
        ${CHROME_ICONS.download}
        <span>Downloads</span>
      </button>

      <div class="cr-menu-divider"></div>

      <button
        type="button"
        class="cr-menu-item"
        ?disabled=${!isNavigableWebUrl(tab.url)}
        @click=${() => store.openFindBar()}
      >
        ${CHROME_ICONS.search}
        <span>Find in page</span>
      </button>

      <button
        type="button"
        class="cr-menu-item"
        @click=${() => store.printActiveTab()}
      >
        ${CHROME_ICONS.print}
        <span>Print…</span>
      </button>

      <button
        type="button"
        class="cr-menu-item"
        ?disabled=${!isHttpUrl(unwrapViewSource(tab.url))}
        @click=${() => store.saveActiveTab()}
      >
        ${CHROME_ICONS.download}
        <span>Download PDF…</span>
      </button>

      <button
        type="button"
        class="cr-menu-item"
        ?disabled=${!isHttpUrl(unwrapViewSource(tab.url))}
        @click=${() => store.viewPageSource()}
      >
        ${CHROME_ICONS.code}
        <span>View page source</span>
      </button>

      <button
        type="button"
        class="cr-menu-item"
        ?disabled=${!isHttpUrl(tab.url)}
        @click=${() => store.toggleDesktopMode()}
      >
        ${CHROME_ICONS.desktop}
        <span>Desktop site</span>
        <span class="cr-menu-check ${tab.desktopMode ? 'checked' : ''}">
          ${tab.desktopMode ? CHROME_ICONS.check : nothing}
        </span>
      </button>

      ${isHttpUrl(tab.url)
        ? html`
            <button
              type="button"
              class="cr-menu-item"
              @click=${() => {
                store.closeTransientMenus();
                void store.bridge.copyText(tab.url);
                store.showToast('Link copied');
              }}
            >
              ${CHROME_ICONS.copy}
              <span>Copy link</span>
            </button>
          `
        : nothing}

      <div class="cr-menu-divider"></div>

      <button
        type="button"
        class="cr-menu-item"
        @click=${() => store.openSettingsTab()}
      >
        ${CHROME_ICONS.settings}
        <span>Settings</span>
      </button>
    </div>
  `;
}

export function renderFindBar(store: StoreController): TemplateResult {
  if (!store.findBarOpen) {
    return html`${nothing}`;
  }
  const info = store.findMatchInfo;
  return html`
    <div class="cr-find-bar" role="search">
      <input
        id="cr-find-input"
        type="text"
        class="cr-find-input"
        placeholder="Find in page"
        .value=${store.findQuery}
        autofocus
        @input=${(e: Event) =>
          store.runFind((e.target as HTMLInputElement).value, true)}
        @keydown=${(e: KeyboardEvent) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            store.runFind(store.findQuery, !e.shiftKey);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            store.closeFindBar();
          }
        }}
      />
      ${info !== null
        ? html`<span class="cr-find-count">${info.active}/${info.total}</span>`
        : nothing}
      <button
        type="button"
        class="cr-icon-btn"
        style="width:28px;height:28px"
        title="Previous match"
        @click=${() => store.runFind(store.findQuery, false)}
      >
        ${CHROME_ICONS.chevronUp}
      </button>
      <button
        type="button"
        class="cr-icon-btn"
        style="width:28px;height:28px"
        title="Next match"
        @click=${() => store.runFind(store.findQuery, true)}
      >
        ${CHROME_ICONS.chevronDown}
      </button>
      <button
        type="button"
        class="cr-icon-btn"
        style="width:28px;height:28px"
        title="Close find bar"
        @click=${() => store.closeFindBar()}
      >
        ${CHROME_ICONS.close}
      </button>
    </div>
  `;
}

export function renderMobileTabGrid(store: StoreController): TemplateResult {
  if (!store.mobileTabsOpen || store.hostInfo.platform !== 'android') {
    return html`${nothing}`;
  }

  return html`
    <div class="cr-mobile-tabs-overlay">
      <header class="cr-mobile-tabs-header">
        <button
          type="button"
          class="cr-btn cr-btn-primary"
          @click=${() => void store.openTab(NEW_TAB_URL, true)}
        >
          ${CHROME_ICONS.add}
          <span>New tab</span>
        </button>
        <button
          type="button"
          class="cr-btn cr-btn-tonal"
          title="New Incognito tab"
          @click=${() => void store.openIncognitoTab(NEW_TAB_URL)}
        >
          ${CHROME_ICONS.incognito}
          <span>Incognito</span>
        </button>
        <div style="flex:1;text-align:center;font-weight:600;font-size:14px">
          ${store.tabs.length}
        </div>
        <button
          type="button"
          class="cr-icon-btn"
          aria-label="Close tab switcher"
          @click=${() => store.setMobileTabsOpen(false)}
        >
          ${CHROME_ICONS.close}
        </button>
      </header>

      <div class="cr-mobile-tabs-grid">
        ${store.tabs.map((t) => {
          const active = t.id === store.activeTabId;
          const domain = hostOf(t.url);
          const tInternal = parseInternalPage(t.url);
          const internalIcon =
            tInternal === 'blocking'
              ? CHROME_ICONS.shield
              : tInternal === 'activity'
                ? CHROME_ICONS.schedule
                : tInternal === 'bookmarks'
                  ? CHROME_ICONS.bookmarks
                  : tInternal === 'history'
                    ? CHROME_ICONS.history
                    : tInternal === 'downloads'
                      ? CHROME_ICONS.download
                      : tInternal === 'settings'
                        ? CHROME_ICONS.settings
                        : CHROME_ICONS.globe;
          return html`
            <div
              class="cr-mobile-tab-card ${active ? 'active' : ''} ${t.incognito
                ? 'is-incognito'
                : ''}"
              @click=${() => store.selectTab(t.id)}
            >
              <div class="cr-mobile-tab-head">
                ${t.incognito
                  ? CHROME_ICONS.incognito
                  : isHttpUrl(t.url)
                    ? html`<img
                        class="cr-tab-favicon"
                        src=${faviconUrl(t.url)}
                        alt=""
                      />`
                    : internalIcon}
                <span class="cr-tab-title" style="font-weight:600;font-size:13px">
                  ${t.title}
                </span>
                <button
                  type="button"
                  class="cr-mobile-tab-close"
                  aria-label="Close tab"
                  @click=${(e: MouseEvent) => {
                    e.stopPropagation();
                    store.closeTab(t.id);
                  }}
                >
                  ${CHROME_ICONS.close}
                </button>
              </div>
              <div class="cr-mobile-tab-preview">
                ${t.incognito
                  ? CHROME_ICONS.incognito
                  : isHttpUrl(t.url)
                    ? html`<img
                        src=${faviconUrl(t.url)}
                        alt=""
                        width="28"
                        height="28"
                        style="width:28px;height:28px;border-radius:6px"
                      />`
                    : internalIcon}
                <span class="cr-mobile-tab-domain">
                  ${domain || defaultTitleForUrl(t.url)}
                </span>
              </div>
            </div>
          `;
        })}
      </div>
    </div>
  `;
}

/** Renders the Back/Forward tab navigation stack popover (long-press on Forward). */
export function renderNavHistoryPopover(
  store: StoreController,
): TemplateResult {
  const nav = store.navHistoryPopover;
  if (!nav) {
    return html`${nothing}`;
  }
  const tab = store.activeTab;
  const entries = tab.internalHistory
    .map((url, index) => ({url, index}))
    .reverse();

  return html`
    <div
      class="cr-popover cr-nav-history-menu"
      role="menu"
      style=${`left:${nav.x}px;top:${nav.y}px`}
    >
      ${entries.map(({url, index}) => {
        const current = index === tab.internalIndex;
        return html`
          <button
            type="button"
            class="cr-menu-item ${current ? 'is-current' : ''}"
            @click=${() => store.jumpToTabHistoryIndex(index)}
          >
            ${isHttpUrl(url)
              ? html`<img class="cr-tab-favicon" src=${faviconUrl(url)} alt="" />`
              : CHROME_ICONS.globe}
            <span
              style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:${current
                ? '600'
                : '400'}"
            >
              ${defaultTitleForUrl(url)}
            </span>
            ${current ? CHROME_ICONS.check : nothing}
          </button>
        `;
      })}
    </div>
  `;
}

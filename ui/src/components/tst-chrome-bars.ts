/**
 * @fileoverview Chrome Tab Strip (Desktop), Chrome Toolbar + Pill Omnibox +
 * Autocomplete + Floating Find Bar + `⋮` Menu, and Mobile Chrome Tab Grid.
 */

import {html, nothing, type TemplateResult} from 'lit';

import {CHROME_ICONS} from '../icons/chrome_icons.ts';
import type {BrowserTab, OmniboxSuggestion, Snapshot} from '../model/types.ts';
import type {StoreController} from '../state/store_controller.ts';
import {domainRemainingQuotaSeconds} from '../utils/format.ts';
import {
  displayOmniboxUrl,
  faviconUrl,
  hostOf,
  isHttpUrl,
  NEW_TAB_URL,
  parseInternalPage,
} from '../utils/url.ts';

export function renderDesktopTabStrip(store: StoreController): TemplateResult {
  return html`
    <div
      class="cr-tabstrip"
      @dblclick=${(e: MouseEvent) => {
        if (e.target === e.currentTarget) {
          void store.bridge.windowToggleMaximize();
        }
      }}
    >
      <div class="cr-tabs-scroll" role="tablist">
        ${store.tabs.map((tab) => renderDesktopTab(store, tab))}
        <button
          type="button"
          class="cr-newtab-btn"
          title="New tab (Ctrl+T)"
          @click=${() => void store.openTab(NEW_TAB_URL, true)}
        >
          ${CHROME_ICONS.add}
        </button>
      </div>

      <div class="cr-window-controls">
        ${store.hostInfo.isDev
          ? html`
              <button
                type="button"
                class="cr-dev-badge"
                title="Open Developer Sandbox controls"
                @click=${() => store.openSettingsTab('dev')}
              >
                ${CHROME_ICONS.bug}
                <span>
                  ${store.hostInfo.devSystemDaemon
                    ? 'DEV · System'
                    : 'DEV · ≤30s'}
                </span>
              </button>
            `
          : nothing}
        <button
          type="button"
          class="cr-win-btn"
          title="Minimize"
          @click=${() => void store.bridge.windowMinimize()}
        >
          ${CHROME_ICONS.minimize}
        </button>
        <button
          type="button"
          class="cr-win-btn"
          title="Maximize"
          @click=${() => void store.bridge.windowToggleMaximize()}
        >
          ${CHROME_ICONS.maximize}
        </button>
        <button
          type="button"
          class="cr-win-btn close"
          title="Close"
          @click=${() => void store.bridge.windowClose()}
        >
          ${CHROME_ICONS.close}
        </button>
      </div>
    </div>
  `;
}

function renderDesktopTab(
  store: StoreController,
  tab: BrowserTab,
): TemplateResult {
  const isActive = tab.id === store.activeTabId;
  const internal = parseInternalPage(tab.url);

  let iconNode: TemplateResult;
  if (tab.loading) {
    iconNode = html`<span class="cr-spinner"></span>`;
  } else if (internal === 'settings') {
    iconNode = html`<span class="cr-tab-icon">${CHROME_ICONS.settings}</span>`;
  } else if (internal === 'newtab') {
    iconNode = html`<span class="cr-tab-icon">${CHROME_ICONS.globe}</span>`;
  } else {
    iconNode = html`<img
      class="cr-tab-favicon"
      src=${faviconUrl(tab.url)}
      alt=""
    />`;
  }

  return html`
    <div
      class="cr-tab ${isActive ? 'active' : ''}"
      role="tab"
      aria-selected=${String(isActive)}
      @click=${() => store.selectTab(tab.id)}
      @auxclick=${(e: MouseEvent) => {
        if (e.button === 1) {
          e.preventDefault();
          store.closeTab(tab.id);
        }
      }}
    >
      ${iconNode}
      <span class="cr-tab-title">${tab.title}</span>
      <button
        type="button"
        class="cr-tab-close"
        title="Close tab (Ctrl+W)"
        @click=${(e: MouseEvent) => {
          e.stopPropagation();
          store.closeTab(tab.id);
        }}
      >
        ${CHROME_ICONS.close}
      </button>
    </div>
  `;
}

export function renderChromeToolbar(store: StoreController): TemplateResult {
  const snap = store.snapshot;
  const tab = store.activeTab;
  const isMobile = store.hostInfo.platform === 'android';
  const canBack = tab.canGoBack || tab.internalIndex > 0 || tab.blockedUrl !== null;
  const canFwd =
    tab.canGoForward || tab.internalIndex < tab.internalHistory.length - 1;

  const domain = hostOf(tab.url);
  const hasActiveSiteRule =
    snap !== null &&
    domain !== '' &&
    (snap.blocked_web.includes(domain) ||
      snap.enabled_elements.some((e) => e.startsWith(`${domain}|`)) ||
      snap.quotas[`web:${domain}`] !== undefined ||
      snap.windows[`web:${domain}`] !== undefined);

  const quotaInfo =
    snap && domain ? domainRemainingQuotaSeconds(domain, snap) : null;
  const isBookmarked =
    snap !== null &&
    isHttpUrl(tab.url) &&
    snap.bookmarks.some((b) => b.url === tab.url);

  const shownUrl = store.omniboxFocused
    ? store.omniboxDraft
    : displayOmniboxUrl(tab.url);

  return html`
    <div class="cr-toolbar">
      ${!isMobile
        ? html`
            <button
              type="button"
              class="cr-icon-btn"
              title="Back (Alt+Left)"
              ?disabled=${!canBack}
              @click=${() => store.goBack()}
            >
              ${CHROME_ICONS.back}
            </button>
            <button
              type="button"
              class="cr-icon-btn"
              title="Forward (Alt+Right)"
              ?disabled=${!canFwd}
              @click=${() => store.goForward()}
            >
              ${CHROME_ICONS.forward}
            </button>
            <button
              type="button"
              class="cr-icon-btn"
              title=${tab.loading ? 'Stop loading' : 'Reload (Ctrl+R)'}
              @click=${() => store.reloadOrStop()}
            >
              ${tab.loading ? CHROME_ICONS.close : CHROME_ICONS.reload}
            </button>
          `
        : nothing}

      <div class="cr-omnibox-wrap">
        <div class="cr-omnibox ${store.omniboxFocused ? 'focused' : ''}">
          <button
            type="button"
            class="cr-tune-btn ${store.sitePopoverOpen ? 'active' : ''}"
            title="View site controls & distraction filters"
            @click=${() => store.toggleSitePopover()}
          >
            ${CHROME_ICONS.tune}
            ${hasActiveSiteRule
              ? html`<span class="cr-active-dot"></span>`
              : nothing}
          </button>

          <input
            id="cr-omnibox-input"
            type="text"
            class="cr-omnibox-input"
            placeholder="Search Google or type a URL"
            autocomplete="off"
            spellcheck="false"
            .value=${shownUrl}
            @focus=${(e: FocusEvent) => {
              store.setOmniboxFocus(true);
              const input = e.currentTarget as HTMLInputElement;
              queueMicrotask(() => input.select());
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
                const picked =
                  store.omniboxSuggestions[store.omniboxSelectedIndex];
                const target = picked ? picked.value : store.omniboxDraft;
                (e.currentTarget as HTMLInputElement).blur();
                void store.navigateActiveTab(target);
              }
            }}
          />

          ${quotaInfo !== null
            ? html`
                <button
                  type="button"
                  class="cr-quota-pill"
                  title="Daily quota remaining"
                  @click=${() => store.toggleSitePopover()}
                >
                  ${Math.ceil(quotaInfo.remainingSeconds / 60)}m
                </button>
              `
            : nothing}

          ${!isMobile && isHttpUrl(tab.url)
            ? html`
                <button
                  type="button"
                  class="cr-star-btn ${isBookmarked ? 'bookmarked' : ''}"
                  title="Bookmark this tab (Ctrl+D)"
                  @click=${() => void store.toggleBookmarkActiveTab()}
                >
                  ${isBookmarked ? CHROME_ICONS.starFilled : CHROME_ICONS.star}
                </button>
              `
            : nothing}
        </div>

        ${store.omniboxFocused && store.omniboxSuggestions.length > 0
          ? renderSuggestionsDropdown(store)
          : nothing}
      </div>

      ${isMobile
        ? html`
            <button
              type="button"
              class="cr-icon-btn"
              title="Switch tabs"
              @click=${() => {
                store.setMobileTabsOpen(true);
              }}
            >
              <span class="cr-mobile-tab-badge">${store.tabs.length}</span>
            </button>
          `
        : html`
            <button
              type="button"
              class="cr-icon-btn ${store.sidePanelOpen ? 'active' : ''}"
              title="Toggle Focus & Lists side panel"
              @click=${() => store.toggleSidePanel('focus')}
            >
              ${CHROME_ICONS.sidePanel}
            </button>
          `}

      <button
        type="button"
        class="cr-icon-btn ${store.appMenuOpen ? 'active' : ''}"
        title="Customize and control"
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

function renderSuggestionsDropdown(store: StoreController): TemplateResult {
  const iconFor = (s: OmniboxSuggestion): unknown => {
    if (s.kind === 'bookmark') return CHROME_ICONS.starFilled;
    if (s.kind === 'history') return CHROME_ICONS.history;
    if (s.kind === 'internal') return CHROME_ICONS.settings;
    if (s.kind === 'navigate') return CHROME_ICONS.globe;
    return CHROME_ICONS.search;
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
              void store.navigateActiveTab(s.value);
            }}
          >
            <span class="cr-suggestion-icon">${iconFor(s)}</span>
            <div class="cr-suggestion-text">
              <div class="cr-suggestion-primary">${s.label}</div>
              ${s.secondary
                ? html`<div class="cr-suggestion-secondary">${s.secondary}</div>`
                : nothing}
            </div>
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
  const isMobile = store.hostInfo.platform === 'android';
  const isBookmarked =
    snap !== null &&
    isHttpUrl(tab.url) &&
    snap.bookmarks.some((b) => b.url === tab.url);

  return html`
    <div class="cr-popover cr-app-menu" role="menu">
      ${isMobile
        ? html`
            <div style="display:flex;justify-content:space-around;padding:4px 8px 8px;border-bottom:1px solid var(--cr-divider)">
              <button
                type="button"
                class="cr-icon-btn"
                ?disabled=${!tab.canGoForward}
                @click=${() => {
                  store.closeTransientMenus();
                  store.goForward();
                }}
              >
                ${CHROME_ICONS.forward}
              </button>
              <button
                type="button"
                class="cr-icon-btn"
                @click=${() => {
                  store.closeTransientMenus();
                  store.reloadOrStop();
                }}
              >
                ${tab.loading ? CHROME_ICONS.close : CHROME_ICONS.reload}
              </button>
              <button
                type="button"
                class="cr-icon-btn"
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
                ?disabled=${!isHttpUrl(tab.url)}
                @click=${() => {
                  store.closeTransientMenus();
                  void store.bridge.shareUrl(tab.url);
                }}
              >
                ${CHROME_ICONS.share}
              </button>
            </div>
          `
        : nothing}

      <button
        type="button"
        class="cr-menu-item"
        @click=${() => void store.openTab(NEW_TAB_URL, true)}
      >
        ${CHROME_ICONS.add}
        <span>New tab</span>
        ${!isMobile ? html`<span class="cr-menu-shortcut">Ctrl+T</span>` : nothing}
      </button>

      ${!isMobile
        ? html`
            <button
              type="button"
              class="cr-menu-item"
              @click=${() => {
                store.closeTransientMenus();
                store.reopenClosedTab();
              }}
            >
              ${CHROME_ICONS.history}
              <span>Reopen closed tab</span>
              <span class="cr-menu-shortcut">Ctrl+Shift+T</span>
            </button>
          `
        : nothing}

      <div class="cr-menu-divider"></div>

      <button
        type="button"
        class="cr-menu-item"
        @click=${() => store.openSidePanel('focus')}
      >
        ${CHROME_ICONS.lists}
        <span>Focus &amp; Rule Lists</span>
      </button>
      <button
        type="button"
        class="cr-menu-item"
        @click=${() => store.openSidePanel('bookmarks')}
      >
        ${CHROME_ICONS.bookmarks}
        <span>Bookmarks</span>
      </button>
      <button
        type="button"
        class="cr-menu-item"
        @click=${() => store.openSidePanel('history')}
      >
        ${CHROME_ICONS.history}
        <span>History</span>
        ${!isMobile ? html`<span class="cr-menu-shortcut">Ctrl+H</span>` : nothing}
      </button>
      <button
        type="button"
        class="cr-menu-item"
        @click=${() => store.openSidePanel('downloads')}
      >
        ${CHROME_ICONS.download}
        <span>Downloads</span>
        ${!isMobile ? html`<span class="cr-menu-shortcut">Ctrl+J</span>` : nothing}
      </button>

      <div class="cr-menu-divider"></div>

      <button
        type="button"
        class="cr-menu-item"
        ?disabled=${!isHttpUrl(tab.url)}
        @click=${() => store.openFindBar()}
      >
        ${CHROME_ICONS.search}
        <span>Find in page…</span>
        ${!isMobile ? html`<span class="cr-menu-shortcut">Ctrl+F</span>` : nothing}
      </button>

      <button
        type="button"
        class="cr-menu-item"
        ?disabled=${!isHttpUrl(tab.url)}
        @click=${() => store.toggleDesktopMode()}
      >
        ${tab.desktopMode ? CHROME_ICONS.phone : CHROME_ICONS.desktop}
        <span>
          ${isMobile
            ? tab.desktopMode
              ? 'Mobile site'
              : 'Desktop site'
            : tab.desktopMode
              ? 'Simulate mobile site'
              : 'Restore desktop site'}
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

      ${!isMobile
        ? html`
            <div class="cr-menu-divider"></div>
            <div class="cr-zoom-row">
              <span>Zoom</span>
              <div class="cr-zoom-controls">
                <button
                  type="button"
                  class="cr-icon-btn"
                  style="width:26px;height:26px"
                  @click=${() => store.adjustZoom(-0.1)}
                >
                  −
                </button>
                <button
                  type="button"
                  style="padding:0 6px;font-size:12px;font-weight:600"
                  @click=${() => store.adjustZoom('reset')}
                >
                  ${Math.round(tab.zoom * 100)}%
                </button>
                <button
                  type="button"
                  class="cr-icon-btn"
                  style="width:26px;height:26px"
                  @click=${() => store.adjustZoom(0.1)}
                >
                  +
                </button>
              </div>
            </div>
          `
        : nothing}

      <div class="cr-menu-divider"></div>

      <button
        type="button"
        class="cr-menu-item"
        @click=${() => store.openSettingsTab('commitment')}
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
      <header class="cr-side-header">
        <button
          type="button"
          class="cr-btn cr-btn-tonal"
          @click=${() => void store.openTab(NEW_TAB_URL, true)}
        >
          ${CHROME_ICONS.add}
          <span>New tab</span>
        </button>
        <div style="flex:1;text-align:center;font-weight:600">
          ${store.tabs.length} ${store.tabs.length === 1 ? 'tab' : 'tabs'}
        </div>
        <button
          type="button"
          class="cr-icon-btn"
          @click=${() => {
            store.setMobileTabsOpen(false);
          }}
        >
          ${CHROME_ICONS.close}
        </button>
      </header>

      <div class="cr-mobile-tabs-grid">
        ${store.tabs.map((t) => {
          const active = t.id === store.activeTabId;
          return html`
            <div
              class="cr-mobile-tab-card ${active ? 'active' : ''}"
              @click=${() => store.selectTab(t.id)}
            >
              <div style="display:flex;align-items:center;gap:8px">
                ${isHttpUrl(t.url)
                  ? html`<img
                      class="cr-tab-favicon"
                      src=${faviconUrl(t.url)}
                      alt=""
                    />`
                  : CHROME_ICONS.globe}
                <span class="cr-tab-title" style="font-weight:600">
                  ${t.title}
                </span>
                <button
                  type="button"
                  class="cr-tab-close"
                  @click=${(e: MouseEvent) => {
                    e.stopPropagation();
                    store.closeTab(t.id);
                  }}
                >
                  ${CHROME_ICONS.close}
                </button>
              </div>
              <div
                class="cr-row-subtitle"
                style="margin-top:auto;word-break:break-all"
              >
                ${hostOf(t.url) || t.url}
              </div>
            </div>
          `;
        })}
      </div>
    </div>
  `;
}

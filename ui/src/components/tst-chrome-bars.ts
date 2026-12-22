/**
 * @fileoverview Platform-tailored Chrome Bars:
 * - Desktop: Chrome Tab Strip (audio/mute button, pinned tabs, drag-reorder,
 *   drag-out tear-off to new window, right-click tab menu) + Desktop Toolbar.
 * - Android: Authentic Chrome Android Toolbar (Home button, domain pill Omnibox
 *   with inline clear, rounded-square tab counter, thumb-sized `⋮` menu with
 *   5-icon top action bar & Desktop-site checkbox, and 2-column Tab Switcher).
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
                title="Open developer test tools"
                @click=${() => store.openSettingsTab('dev')}
              >
                ${CHROME_ICONS.bug}
                <span>
                  ${store.hostInfo.devSystemDaemon
                    ? 'DEV · Real'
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
  const showAudio = tab.audible || tab.muted;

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
      class="cr-tab ${isActive ? 'active' : ''} ${tab.pinned ? 'pinned' : ''}"
      role="tab"
      draggable="true"
      aria-selected=${String(isActive)}
      title=${tab.title}
      @click=${() => store.selectTab(tab.id)}
      @contextmenu=${(e: MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        store.openTabContextMenu(tab.id, e.clientX, e.clientY);
      }}
      @auxclick=${(e: MouseEvent) => {
        if (e.button === 1) {
          e.preventDefault();
          store.closeTab(tab.id);
        }
      }}
      @dragstart=${(e: DragEvent) => {
        store.draggingTabId = tab.id;
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', tab.url);
        }
      }}
      @dragover=${(e: DragEvent) => {
        e.preventDefault();
        if (store.draggingTabId && store.draggingTabId !== tab.id) {
          store.moveTab(store.draggingTabId, tab.id);
        }
      }}
      @dragend=${(e: DragEvent) => {
        const draggedId = store.draggingTabId;
        store.draggingTabId = null;
        if (!draggedId) return;
        const winLeft = window.screenX;
        const winTop = window.screenY;
        const winRight = winLeft + window.outerWidth;
        const winBottom = winTop + window.outerHeight;
        const outsideWindow =
          e.screenX < winLeft - 24 ||
          e.screenX > winRight + 24 ||
          e.screenY < winTop - 24 ||
          e.screenY > winBottom + 24;
        const tornBelowTabstrip = e.clientY > 88;
        if (
          (outsideWindow || tornBelowTabstrip) &&
          (e.screenX !== 0 || e.screenY !== 0)
        ) {
          store.detachTabToNewWindow(draggedId, e.screenX, e.screenY);
        }
      }}
    >
      ${iconNode}
      ${!tab.pinned
        ? html`<span class="cr-tab-title">${tab.title}</span>`
        : nothing}

      ${showAudio
        ? html`
            <button
              type="button"
              class="cr-tab-audio ${tab.muted ? 'is-muted' : ''}"
              title=${tab.muted
                ? 'Unmute tab (Ctrl+M)'
                : 'Mute tab (Ctrl+M)'}
              @click=${(e: MouseEvent) => {
                e.stopPropagation();
                store.toggleTabMuted(tab.id);
              }}
            >
              ${tab.muted ? CHROME_ICONS.volumeOff : CHROME_ICONS.volumeUp}
            </button>
          `
        : nothing}

      ${!tab.pinned
        ? html`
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
          `
        : nothing}
    </div>
  `;
}

export function renderTabContextMenu(store: StoreController): TemplateResult {
  const ctx = store.tabContextMenu;
  if (!ctx) {
    return html`${nothing}`;
  }
  const tab = store.tabs.find((t) => t.id === ctx.tabId);
  if (!tab) {
    return html`${nothing}`;
  }

  return html`
    <div
      class="cr-popover cr-tab-context-menu"
      role="menu"
      style=${`left:${ctx.x}px;top:${ctx.y}px`}
    >
      <button
        type="button"
        class="cr-menu-item"
        @click=${() => {
          store.closeTabContextMenu();
          void store.openTab(NEW_TAB_URL, true, tab.id);
        }}
      >
        ${CHROME_ICONS.add}
        <span>New tab to the right</span>
      </button>
      <button
        type="button"
        class="cr-menu-item"
        @click=${() => store.detachTabToNewWindow(tab.id)}
      >
        ${CHROME_ICONS.newWindow}
        <span>Move tab to new window</span>
      </button>

      <div class="cr-menu-divider"></div>

      <button
        type="button"
        class="cr-menu-item"
        @click=${() => {
          store.selectTab(tab.id);
          store.reloadOrStop();
          store.closeTabContextMenu();
        }}
      >
        ${CHROME_ICONS.reload}
        <span>Reload</span>
      </button>
      <button
        type="button"
        class="cr-menu-item"
        @click=${() => store.duplicateTab(tab.id)}
      >
        ${CHROME_ICONS.copy}
        <span>Duplicate</span>
      </button>
      <button
        type="button"
        class="cr-menu-item"
        @click=${() => store.toggleTabPinned(tab.id)}
      >
        ${CHROME_ICONS.pin}
        <span>${tab.pinned ? 'Unpin' : 'Pin'}</span>
      </button>
      <button
        type="button"
        class="cr-menu-item"
        @click=${() => store.toggleTabMuted(tab.id)}
      >
        ${tab.muted ? CHROME_ICONS.volumeUp : CHROME_ICONS.volumeOff}
        <span>${tab.muted ? 'Unmute site' : 'Mute site'}</span>
      </button>

      <div class="cr-menu-divider"></div>

      <button
        type="button"
        class="cr-menu-item"
        @click=${() => store.closeTab(tab.id)}
      >
        ${CHROME_ICONS.close}
        <span>Close</span>
      </button>
      <button
        type="button"
        class="cr-menu-item"
        ?disabled=${store.tabs.length <= 1}
        @click=${() => store.closeOtherTabs(tab.id)}
      >
        <span style="width:18px"></span>
        <span>Close other tabs</span>
      </button>
    </div>
  `;
}

export function renderChromeToolbar(store: StoreController): TemplateResult {
  const snap = store.snapshot;
  const tab = store.activeTab;
  const isMobile = store.hostInfo.platform === 'android';
  const canBack =
    tab.canGoBack || tab.internalIndex > 0 || tab.blockedUrl !== null;
  const canFwd =
    tab.canGoForward || tab.internalIndex < tab.internalHistory.length - 1;

  const domain = hostOf(tab.url);
  const internal = parseInternalPage(tab.url);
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

  // Authentic Chrome Android: show clean domain name when unfocused on phone
  const unfocusedText =
    isMobile && isHttpUrl(tab.url) && domain
      ? domain
      : displayOmniboxUrl(tab.url);
  const shownUrl = store.omniboxFocused ? store.omniboxDraft : unfocusedText;

  return html`
    <div class="cr-toolbar">
      ${isMobile
        ? html`
            <button
              type="button"
              class="cr-icon-btn"
              title="Home"
              @click=${() => store.goHome()}
            >
              ${CHROME_ICONS.home}
            </button>
          `
        : html`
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
          `}

      <div class="cr-omnibox-wrap">
        <div class="cr-omnibox ${store.omniboxFocused ? 'focused' : ''}">
          ${isMobile && internal === 'newtab' && !store.omniboxFocused
            ? html`
                <span class="cr-omnibox-lead-icon">${CHROME_ICONS.search}</span>
              `
            : html`
                <button
                  type="button"
                  class="cr-tune-btn ${store.sitePopoverOpen ? 'active' : ''}"
                  title="Site controls & feed filters"
                  @click=${() => store.toggleSitePopover()}
                >
                  ${CHROME_ICONS.tune}
                  ${hasActiveSiteRule
                    ? html`<span class="cr-active-dot"></span>`
                    : nothing}
                </button>
              `}

          <input
            id="cr-omnibox-input"
            type="text"
            class="cr-omnibox-input"
            placeholder=${isMobile
              ? 'Search or type web address'
              : 'Search Google or type a URL'}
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

          ${store.omniboxFocused && store.omniboxDraft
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

          ${!store.omniboxFocused && quotaInfo !== null
            ? html`
                <button
                  type="button"
                  class="cr-quota-pill"
                  title="Daily time remaining"
                  @click=${() => store.toggleSitePopover()}
                >
                  ${Math.ceil(quotaInfo.remainingSeconds / 60)}m
                </button>
              `
            : nothing}

          ${!isMobile && !store.omniboxFocused && isHttpUrl(tab.url)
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
              @click=${() => store.setMobileTabsOpen(true)}
            >
              <span class="cr-mobile-tab-badge">${store.tabs.length}</span>
            </button>
          `
        : html`
            <button
              type="button"
              class="cr-icon-btn ${store.sidePanelOpen ? 'active' : ''}"
              title="Blocking & side panel"
              @click=${() => store.toggleSidePanel('focus')}
            >
              ${CHROME_ICONS.sidePanel}
            </button>
          `}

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
  const activeBlockCount = snap
    ? snap.blocked_web.length +
      snap.blocked_apps.length +
      snap.enabled_elements.length
    : 0;

  return html`
    <div class="cr-popover cr-app-menu" role="menu">
      ${isMobile
        ? html`
            <div class="cr-mobile-menu-top">
              <button
                type="button"
                class="cr-icon-btn"
                title="Forward"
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
                title="Site controls"
                @click=${() => store.toggleSitePopover()}
              >
                ${CHROME_ICONS.tune}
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
          `
        : nothing}

      <button
        type="button"
        class="cr-menu-item"
        @click=${() => void store.openTab(NEW_TAB_URL, true)}
      >
        ${CHROME_ICONS.add}
        <span>New tab</span>
        ${!isMobile
          ? html`<span class="cr-menu-shortcut">Ctrl+T</span>`
          : nothing}
      </button>

      ${!isMobile
        ? html`
            <button
              type="button"
              class="cr-menu-item"
              @click=${() => store.openNewWindow(NEW_TAB_URL)}
            >
              ${CHROME_ICONS.newWindow}
              <span>New window</span>
              <span class="cr-menu-shortcut">Ctrl+N</span>
            </button>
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
        ${CHROME_ICONS.shield}
        <span>Blocking</span>
        ${activeBlockCount > 0
          ? html`<span class="cr-menu-badge">${activeBlockCount}</span>`
          : nothing}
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
        ${!isMobile
          ? html`<span class="cr-menu-shortcut">Ctrl+H</span>`
          : nothing}
      </button>
      <button
        type="button"
        class="cr-menu-item"
        @click=${() => store.openSidePanel('downloads')}
      >
        ${CHROME_ICONS.download}
        <span>Downloads</span>
        ${!isMobile
          ? html`<span class="cr-menu-shortcut">Ctrl+J</span>`
          : nothing}
      </button>

      <div class="cr-menu-divider"></div>

      <button
        type="button"
        class="cr-menu-item"
        ?disabled=${!isHttpUrl(tab.url)}
        @click=${() => store.openFindBar()}
      >
        ${CHROME_ICONS.search}
        <span>Find in page</span>
        ${!isMobile
          ? html`<span class="cr-menu-shortcut">Ctrl+F</span>`
          : nothing}
      </button>

      ${isMobile
        ? html`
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
          `
        : html`
            <button
              type="button"
              class="cr-menu-item"
              ?disabled=${!isHttpUrl(tab.url)}
              @click=${() => store.toggleDesktopMode()}
            >
              ${tab.desktopMode ? CHROME_ICONS.phone : CHROME_ICONS.desktop}
              <span>
                ${tab.desktopMode
                  ? 'View mobile site'
                  : 'Restore desktop site'}
              </span>
            </button>
          `}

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
      <header class="cr-mobile-tabs-header">
        <button
          type="button"
          class="cr-btn cr-btn-primary"
          @click=${() => void store.openTab(NEW_TAB_URL, true)}
        >
          ${CHROME_ICONS.add}
          <span>New tab</span>
        </button>
        <div style="flex:1;text-align:center;font-weight:600;font-size:15px">
          ${store.tabs.length} ${store.tabs.length === 1 ? 'tab' : 'tabs'}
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
          return html`
            <div
              class="cr-mobile-tab-card ${active ? 'active' : ''}"
              @click=${() => store.selectTab(t.id)}
            >
              <div class="cr-mobile-tab-head">
                ${isHttpUrl(t.url)
                  ? html`<img
                      class="cr-tab-favicon"
                      src=${faviconUrl(t.url)}
                      alt=""
                    />`
                  : CHROME_ICONS.globe}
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
                ${isHttpUrl(t.url)
                  ? html`<img
                      src=${faviconUrl(t.url)}
                      alt=""
                      style="width:28px;height:28px;border-radius:6px"
                    />`
                  : CHROME_ICONS.globe}
                <span class="cr-mobile-tab-domain">
                  ${domain || 'New tab'}
                </span>
              </div>
            </div>
          `;
        })}
      </div>
    </div>
  `;
}

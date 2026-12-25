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
  ACTIVITY_URL,
  BLOCKING_URL,
  BOOKMARKS_URL,
  defaultTitleForUrl,
  displayOmniboxUrl,
  DOWNLOADS_URL,
  faviconUrl,
  formatPermissionPromptQuestion,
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

const TAB_DRAG_MIME = 'application/x-dorabora-tab';

interface CrossWindowTabPayload {
  readonly sourceWindowToken: string;
  readonly tabId: string;
  readonly url: string;
  readonly title?: string;
  readonly pinned?: boolean;
  readonly incognito?: boolean;
}

function readCrossWindowTabPayload(
  dt: DataTransfer | null,
): CrossWindowTabPayload | null {
  if (!dt) return null;
  const raw = dt.getData(TAB_DRAG_MIME);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CrossWindowTabPayload>;
    if (
      typeof parsed.sourceWindowToken === 'string' &&
      typeof parsed.tabId === 'string' &&
      typeof parsed.url === 'string'
    ) {
      return parsed as CrossWindowTabPayload;
    }
  } catch {}
  return null;
}

async function handleCrossWindowTabDrop(
  store: StoreController,
  e: DragEvent,
  beforeTabId?: string,
): Promise<void> {
  const direct = readCrossWindowTabPayload(e.dataTransfer);
  if (direct && direct.sourceWindowToken !== store.windowToken) {
    e.preventDefault();
    e.stopPropagation();
    await store.acceptDroppedTab(direct, beforeTabId);
    return;
  }
  if (store.draggingTabId !== null) {
    return;
  }
  const plainUrl = (
    e.dataTransfer?.getData('text/uri-list') ||
    e.dataTransfer?.getData('text/plain') ||
    ''
  )
    .split('\n')[0]
    .trim();
  const claimed = await store.bridge.claimDraggedTab(plainUrl);
  if (claimed && claimed.sourceWindowToken !== store.windowToken) {
    e.preventDefault();
    e.stopPropagation();
    await store.acceptDroppedTab(claimed, beforeTabId);
  }
}

export function renderDesktopTabStrip(store: StoreController): TemplateResult {
  return html`
    <div
      class="cr-tabstrip"
      @dblclick=${(e: MouseEvent) => {
        if (e.target === e.currentTarget) {
          void store.bridge.windowToggleMaximize();
        }
      }}
      @dragover=${(e: DragEvent) => {
        const types = e.dataTransfer?.types;
        if (
          store.draggingTabId === null ||
          (types &&
            (types.includes(TAB_DRAG_MIME) ||
              types.includes('text/plain') ||
              types.includes('text/uri-list')))
        ) {
          e.preventDefault();
          if (e.dataTransfer) {
            e.dataTransfer.dropEffect = 'move';
          }
        }
      }}
      @drop=${(e: DragEvent) => {
        void handleCrossWindowTabDrop(store, e);
      }}
    >
      <div
        class="cr-tabs-scroll"
        role="tablist"
        @wheel=${(e: WheelEvent) => {
          if (!e.ctrlKey && !e.metaKey && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            (e.currentTarget as HTMLElement).scrollLeft += e.deltaY;
          }
        }}
      >
        ${store.tabs.map((tab) => renderDesktopTab(store, tab))}
        <button
          type="button"
          class="cr-newtab-btn"
          title="New tab (Ctrl+T)"
          @mousedown=${(e: MouseEvent) => {
            if (e.button === 0) {
              // Prevent button click from stealing focus from the auto-focused Omnibox.
              e.preventDefault();
            }
          }}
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
  } else if (tab.incognito && internal === null) {
    iconNode = html`<span class="cr-tab-icon">${CHROME_ICONS.incognito}</span>`;
  } else if (tab.incognito && internal === 'newtab') {
    iconNode = html`<span class="cr-tab-icon">${CHROME_ICONS.incognito}</span>`;
  } else if (internal === 'blocking') {
    iconNode = html`<span class="cr-tab-icon">${CHROME_ICONS.shield}</span>`;
  } else if (internal === 'activity') {
    iconNode = html`<span class="cr-tab-icon">${CHROME_ICONS.schedule}</span>`;
  } else if (internal === 'bookmarks') {
    iconNode = html`<span class="cr-tab-icon">${CHROME_ICONS.bookmarks}</span>`;
  } else if (internal === 'history') {
    iconNode = html`<span class="cr-tab-icon">${CHROME_ICONS.history}</span>`;
  } else if (internal === 'downloads') {
    iconNode = html`<span class="cr-tab-icon">${CHROME_ICONS.download}</span>`;
  } else if (internal === 'settings') {
    iconNode = html`<span class="cr-tab-icon">${CHROME_ICONS.settings}</span>`;
  } else if (internal === 'newtab') {
    iconNode = html`<span class="cr-tab-icon">${CHROME_ICONS.globe}</span>`;
  } else if (/^view-source:/i.test(tab.url)) {
    iconNode = html`<span class="cr-tab-icon">${CHROME_ICONS.code}</span>`;
  } else if (/^file:\/\//i.test(tab.url)) {
    iconNode = html`<span class="cr-tab-icon">${CHROME_ICONS.folder}</span>`;
  } else {
    iconNode = html`<img
      class="cr-tab-favicon"
      src=${faviconUrl(tab.url)}
      referrerpolicy="no-referrer"
      alt=""
    />`;
  }

  return html`
    <div
      class="cr-tab ${isActive ? 'active' : ''} ${tab.pinned
        ? 'pinned'
        : ''} ${tab.incognito ? 'is-incognito' : ''}"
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
        const payload: CrossWindowTabPayload = {
          sourceWindowToken: store.windowToken,
          tabId: tab.id,
          url: tab.url,
          title: tab.title,
          pinned: tab.pinned,
          incognito: tab.incognito,
        };
        store.bridge.notifyTabDragStart({
          sourceWindowToken: payload.sourceWindowToken,
          tabId: payload.tabId,
          url: payload.url,
          title: tab.title,
          pinned: tab.pinned,
          incognito: tab.incognito,
          tabCount: store.tabs.length,
        });
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', tab.url);
          e.dataTransfer.setData(TAB_DRAG_MIME, JSON.stringify(payload));
        }
      }}
      @dragover=${(e: DragEvent) => {
        e.preventDefault();
        if (e.dataTransfer) {
          e.dataTransfer.dropEffect = 'move';
        }
        if (store.draggingTabId && store.draggingTabId !== tab.id) {
          store.moveTab(store.draggingTabId, tab.id);
        }
      }}
      @drop=${(e: DragEvent) => {
        void handleCrossWindowTabDrop(store, e, tab.id);
      }}
      @dragend=${(e: DragEvent) => {
        const draggedId = store.draggingTabId;
        store.draggingTabId = null;
        if (!draggedId) return;
        // If dropped onto another Dorabora window, `dropEffect` is 'move' (not 'none') and
        // `onTabTransferredOut` removes the tab (auto-closing a 1-tab window). Never duplicate.
        if (e.dataTransfer && e.dataTransfer.dropEffect !== 'none') {
          return;
        }
        const sx = e.screenX;
        const sy = e.screenY;
        const cy = e.clientY;
        const winLeft = window.screenX;
        const winTop = window.screenY;
        const winRight = winLeft + window.outerWidth;
        const winBottom = winTop + window.outerHeight;
        const outsideWindow =
          sx < winLeft - 48 ||
          sx > winRight + 48 ||
          sy < winTop - 48 ||
          sy > winBottom + 48;
        const tornBelowTabstrip = cy > 156;
        if ((outsideWindow || tornBelowTabstrip) && (sx !== 0 || sy !== 0)) {
          window.setTimeout(() => {
            if (
              !store.wasTabTransferredOut(draggedId) &&
              store.tabs.length > 1 &&
              store.tabs.some((t) => t.id === draggedId)
            ) {
              store.detachTabToNewWindow(draggedId, sx, sy);
            }
          }, 80);
        }
      }}
    >
      ${iconNode}
      ${tab.incognito && internal !== 'newtab' && !tab.pinned
        ? html`<span class="cr-tab-incog-dot" title="Incognito tab"
            >${CHROME_ICONS.incognito}</span
          >`
        : nothing}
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

  const innerUrl = unwrapViewSource(tab.url);
  const domain = hostOf(innerUrl);
  const internal = parseInternalPage(tab.url);
  const isHttps = /^https:\/\//i.test(innerUrl);
  const isHttpPlain = /^http:\/\//i.test(innerUrl);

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
  const pendingPerm = !isMobile ? store.activePermissionPrompt() : null;
  const permChipLabel = pendingPerm
    ? formatPermissionPromptQuestion(pendingPerm.permission)
    : '';
  const activeDownload = store.liveDownloads.find(
    (d) => d.state === 'progressing',
  );
  const activeDlPct =
    activeDownload && activeDownload.totalBytes > 0
      ? Math.min(
          100,
          Math.round(
            (activeDownload.receivedBytes / activeDownload.totalBytes) * 100,
          ),
        )
      : null;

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
    <div
      class="cr-toolbar"
      @dragover=${(e: DragEvent) => {
        const types = e.dataTransfer?.types;
        if (
          store.draggingTabId === null &&
          types &&
          (types.includes(TAB_DRAG_MIME) ||
            types.includes('text/plain') ||
            types.includes('text/uri-list'))
        ) {
          e.preventDefault();
          if (e.dataTransfer) {
            e.dataTransfer.dropEffect = 'move';
          }
        }
      }}
      @drop=${(e: DragEvent) => {
        void handleCrossWindowTabDrop(store, e);
      }}
    >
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
              title="Back (Alt+Left · Right-click for tab history)"
              ?disabled=${!canBack}
              @click=${() => store.goBack()}
              @contextmenu=${(e: MouseEvent) => {
                e.preventDefault();
                store.openNavHistoryPopover(e.clientX, e.clientY);
              }}
              @pointerdown=${(e: PointerEvent) => {
                if (e.button !== 0 || tab.internalHistory.length <= 1) return;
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
              ${CHROME_ICONS.back}
            </button>
            <button
              type="button"
              class="cr-icon-btn"
              title="Forward (Alt+Right · Right-click for tab history)"
              ?disabled=${!canFwd}
              @click=${() => store.goForward()}
              @contextmenu=${(e: MouseEvent) => {
                e.preventDefault();
                store.openNavHistoryPopover(e.clientX, e.clientY);
              }}
              @pointerdown=${(e: PointerEvent) => {
                if (e.button !== 0 || tab.internalHistory.length <= 1) return;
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
              title=${tab.loading
                ? 'Stop loading'
                : 'Reload (Ctrl+R · Middle-click to duplicate)'}
              @click=${() => store.reloadOrStop()}
              @auxclick=${(e: MouseEvent) => {
                if (e.button === 1) {
                  e.preventDefault();
                  store.duplicateTab(tab.id);
                }
              }}
            >
              ${tab.loading ? CHROME_ICONS.close : CHROME_ICONS.reload}
            </button>
          `}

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
                  ${!isMobile ? html`<span>Incognito</span>` : nothing}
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

          ${!store.omniboxFocused && pendingPerm !== null
            ? html`
                <span
                  class="cr-perm-chip"
                  role="group"
                  aria-label="Site permission request"
                >
                  <span class="cr-perm-text">${permChipLabel}</span>
                  <button
                    type="button"
                    class="cr-perm-btn allow"
                    @click=${() =>
                      store.resolvePermissionPrompt(pendingPerm.id, 'allow')}
                  >
                    Allow
                  </button>
                  <button
                    type="button"
                    class="cr-perm-btn block"
                    @click=${() =>
                      store.resolvePermissionPrompt(pendingPerm.id, 'block')}
                  >
                    Block
                  </button>
                </span>
              `
            : nothing}

          <input
            id="cr-omnibox-input"
            type="text"
            class="cr-omnibox-input"
            placeholder=${isMobile
              ? `Search ${searchEngineName} or type URL`
              : `Search ${searchEngineName} or type a URL`}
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

      ${activeDownload
        ? html`
            <button
              type="button"
              class="cr-quota-pill"
              style="height:28px;margin:0"
              title="Downloading ${activeDownload.name}"
              @click=${() => store.openInternalPage(DOWNLOADS_URL)}
            >
              ${CHROME_ICONS.download}
              <span>${activeDlPct !== null ? `${activeDlPct}%` : '…'}</span>
            </button>
          `
        : nothing}

      ${isMobile
        ? html`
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
          `
        : html`
            <button
              type="button"
              class="cr-icon-btn ${internal === 'blocking' ? 'active' : ''}"
              aria-label="Blocking"
              title="Blocking"
              @click=${() => store.toggleBlockingPage()}
            >
              ${CHROME_ICONS.shield}
            </button>
          `}

      ${!isMobile && store.updateReadyToRestart
        ? html`
            <button
              type="button"
              class="cr-update-pill"
              title=${store.updateStatus || 'Update ready. Click to restart'}
              @click=${() => void store.restartApp()}
            >
              ${CHROME_ICONS.reload}
              <span>Restart</span>
            </button>
          `
        : nothing}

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
  // Authentic Google Chrome search completions keep the typed prefix regular
  // weight and bold the autocompleted suffix.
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
      ${!isMobile && store.updateReadyToRestart
        ? html`
            <button
              type="button"
              class="cr-menu-item cr-menu-update"
              @click=${() => {
                store.closeTransientMenus();
                void store.restartApp();
              }}
            >
              ${CHROME_ICONS.reload}
              <span>Restart to update</span>
            </button>
            <div class="cr-menu-divider"></div>
          `
        : nothing}
      ${isMobile
        ? html`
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

      <button
        type="button"
        class="cr-menu-item"
        @click=${() => void store.openIncognitoTab(NEW_TAB_URL)}
      >
        ${CHROME_ICONS.incognito}
        <span>New Incognito tab</span>
        ${!isMobile
          ? html`<span class="cr-menu-shortcut">Ctrl+Shift+N</span>`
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

      ${!isMobile
        ? html`
            <button
              type="button"
              class="cr-menu-item"
              @click=${() => store.openInternalPage(BLOCKING_URL)}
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
              @click=${() => store.openInternalPage(ACTIVITY_URL)}
            >
              ${CHROME_ICONS.schedule}
              <span>Activity</span>
            </button>
          `
        : nothing}
      <button
        type="button"
        class="cr-menu-item"
        @click=${() => store.openInternalPage(BOOKMARKS_URL)}
      >
        ${CHROME_ICONS.bookmarks}
        <span>Bookmarks</span>
        ${!isMobile
          ? html`<span class="cr-menu-shortcut">Ctrl+Shift+O</span>`
          : nothing}
      </button>
      <button
        type="button"
        class="cr-menu-item"
        @click=${() => store.openInternalPage(HISTORY_URL)}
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
        @click=${() => store.openInternalPage(DOWNLOADS_URL)}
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
        ?disabled=${!isNavigableWebUrl(tab.url)}
        @click=${() => store.openFindBar()}
      >
        ${CHROME_ICONS.search}
        <span>Find in page</span>
        ${!isMobile
          ? html`<span class="cr-menu-shortcut">Ctrl+F</span>`
          : nothing}
      </button>

      <button
        type="button"
        class="cr-menu-item"
        @click=${() => store.printActiveTab()}
      >
        ${CHROME_ICONS.print}
        <span>Print…</span>
        ${!isMobile
          ? html`<span class="cr-menu-shortcut">Ctrl+P</span>`
          : nothing}
      </button>

      <button
        type="button"
        class="cr-menu-item"
        ?disabled=${!isHttpUrl(unwrapViewSource(tab.url))}
        @click=${() => store.saveActiveTab()}
      >
        ${CHROME_ICONS.download}
        <span>${isMobile ? 'Download PDF…' : 'Save page…'}</span>
        ${!isMobile
          ? html`<span class="cr-menu-shortcut">Ctrl+S</span>`
          : nothing}
      </button>

      <button
        type="button"
        class="cr-menu-item"
        ?disabled=${!isHttpUrl(unwrapViewSource(tab.url))}
        @click=${() => store.viewPageSource()}
      >
        ${CHROME_ICONS.code}
        <span>View page source</span>
        ${!isMobile
          ? html`<span class="cr-menu-shortcut">Ctrl+U</span>`
          : nothing}
      </button>

      ${!isMobile
        ? html`
            <button
              type="button"
              class="cr-menu-item"
              @click=${() => store.inspectActiveTab()}
            >
              ${CHROME_ICONS.bug}
              <span>Developer tools</span>
              <span class="cr-menu-shortcut">F12</span>
            </button>
          `
        : nothing}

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

/** Renders the Desktop Chrome Bookmarks Bar (`Ctrl+Shift+B`) with folders. */
export function renderBookmarksBar(store: StoreController): TemplateResult {
  const snap = store.snapshot;
  if (
    !store.bookmarksBarVisible ||
    !snap ||
    snap.bookmarks.length === 0
  ) {
    return html`${nothing}`;
  }

  const rootBookmarks = snap.bookmarks.filter((b) => !(b.folder ?? '').trim());
  const folderMap = new Map<string, typeof snap.bookmarks[number][]>();
  for (const bm of snap.bookmarks) {
    const f = (bm.folder ?? '').trim();
    if (f) {
      const list = folderMap.get(f) ?? [];
      list.push(bm);
      folderMap.set(f, list);
    }
  }
  const folders = [...folderMap.keys()];
  const openFolderItems =
    store.openBookmarkBarFolder !== null
      ? (folderMap.get(store.openBookmarkBarFolder) ?? [])
      : [];

  return html`
    <div class="cr-bookmarks-bar" role="toolbar" aria-label="Bookmarks bar">
      ${folders.map(
        (folder) => html`
          <div class="cr-bm-folder-wrap">
            <button
              type="button"
              class="cr-bm-pill ${store.openBookmarkBarFolder === folder
                ? 'active'
                : ''}"
              @click=${() => store.toggleBookmarkBarFolderMenu(folder)}
            >
              ${CHROME_ICONS.folder}
              <span>${folder}</span>
            </button>
            ${store.openBookmarkBarFolder === folder
              ? html`
                  <div class="cr-popover cr-bm-folder-popover" role="menu">
                    ${openFolderItems.map(
                      (bm) => html`
                        <button
                          type="button"
                          class="cr-menu-item"
                          title=${bm.url}
                          @click=${() => void store.navigateActiveTab(bm.url)}
                          @auxclick=${(e: MouseEvent) => {
                            if (e.button === 1) {
                              e.preventDefault();
                              store.closeTransientMenus();
                              void store.openTab(bm.url, false);
                            }
                          }}
                        >
                          <img
                            class="cr-tab-favicon"
                            src=${faviconUrl(bm.url)}
                            alt=""
                          />
                          <span
                            style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap"
                          >
                            ${bm.title || hostOf(bm.url)}
                          </span>
                        </button>
                      `,
                    )}
                  </div>
                `
              : nothing}
          </div>
        `,
      )}

      ${rootBookmarks.map(
        (bm) => html`
          <button
            type="button"
            class="cr-bm-pill"
            title="${bm.title}\n${bm.url}"
            @click=${() => void store.navigateActiveTab(bm.url)}
            @auxclick=${(e: MouseEvent) => {
              if (e.button === 1) {
                e.preventDefault();
                void store.openTab(bm.url, false);
              }
            }}
            @contextmenu=${(e: MouseEvent) => {
              e.preventDefault();
              store.openDialog({
                kind: 'edit-bookmark',
                url: bm.url,
                title: bm.title,
                folder: bm.folder ?? '',
                isNew: false,
              });
            }}
          >
            <img class="cr-tab-favicon" src=${faviconUrl(bm.url)} alt="" />
            <span>${bm.title || hostOf(bm.url)}</span>
          </button>
        `,
      )}
    </div>
  `;
}

/** Renders the Back/Forward tab navigation stack popover (right-click or hold). */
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

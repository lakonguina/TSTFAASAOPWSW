/**
 * @fileoverview Root `<tst-app>` Lit Web Component orchestrating the Google
 * Chrome Material 3 browser shell, persistent live `<webview>` pool (Desktop
 * including media audio/mute events), transparent native WebView viewport
 * integration (Android), and Chrome keyboard shortcuts.
 */

import {
  html,
  LitElement,
  nothing,
  type PropertyValues,
  type TemplateResult,
} from 'lit';
import {customElement} from 'lit/decorators.js';
import {repeat} from 'lit/directives/repeat.js';

import {createHostBridge} from '../bridge/host_bridge.ts';
import {
  StoreController,
  type InlineWebviewDriver,
} from '../state/store_controller.ts';
import {
  hostOf,
  isHttpUrl,
  matchesDomain,
  NEW_TAB_URL,
  parseInternalPage,
} from '../utils/url.ts';
import {
  renderAppMenu,
  renderChromeToolbar,
  renderDesktopTabStrip,
  renderFindBar,
  renderMobileTabGrid,
  renderTabContextMenu,
} from './tst-chrome-bars.ts';
import {renderModalDialog} from './tst-dialogs.ts';
import {renderBlockedPage, renderNewTabPage} from './tst-new-tab.ts';
import {renderSettingsPage} from './tst-settings-page.ts';
import {renderSidePanel} from './tst-side-panel.ts';
import {renderSitePopover} from './tst-site-popover.ts';

const MOBILE_CHROME_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

interface ElectronWebviewElement extends HTMLElement {
  src: string;
  partition: string;
  loadURL(url: string): Promise<void>;
  reload(): void;
  stop(): void;
  canGoBack(): boolean;
  canGoForward(): boolean;
  goBack(): void;
  goForward(): void;
  getURL(): string;
  setZoomFactor(factor: number): void;
  setAudioMuted(muted: boolean): void;
  isAudioMuted(): boolean;
  isCurrentlyAudible(): boolean;
  setUserAgent(ua: string): void;
  getUserAgent(): string;
  findInPage(
    text: string,
    options?: {forward?: boolean; findNext?: boolean},
  ): number;
  stopFindInPage(
    action: 'clearSelection' | 'keepSelection' | 'activateSelection',
  ): void;
}

@customElement('tst-app')
export class TstAppElement extends LitElement implements InlineWebviewDriver {
  private readonly store = new StoreController(createHostBridge());
  private unsubscribeStore: (() => void) | null = null;
  private readonly boundWebviews = new WeakSet<HTMLElement>();
  private readonly initialWebviewSrc = new Map<string, string>();
  private readonly defaultWebviewUa = new Map<string, string>();
  private readonly lastFindQueries = new Map<string, string>();

  override createRenderRoot(): HTMLElement {
    return this;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    this.store.attachInlineDriver(this);
    this.unsubscribeStore = this.store.subscribe(() => {
      this.syncTransparentRootAttribute();
      this.requestUpdate();
    });
    window.addEventListener('keydown', this.handleGlobalKeyDown);
    void this.store.init();
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    window.removeEventListener('keydown', this.handleGlobalKeyDown);
    this.unsubscribeStore?.();
    this.store.attachInlineDriver(null);
    this.store.dispose();
  }

  override updated(_changed: PropertyValues): void {
    if (this.store.hostInfo.inlineWebview) {
      this.wireWebviewElements();
    }
  }

  private syncTransparentRootAttribute(): void {
    if (this.store.hostInfo.platform !== 'android') {
      document.documentElement.removeAttribute('data-android-transparent');
      return;
    }
    const tab = this.store.activeTab;
    const isLiveNativeWeb =
      parseInternalPage(tab.url) === null &&
      isHttpUrl(tab.url) &&
      tab.blockedUrl === null;
    document.documentElement.setAttribute(
      'data-android-transparent',
      String(isLiveNativeWeb),
    );
  }

  // ---------------------------------------------------------------------------
  // Inline Electron `<webview>` Driver (0ms tab switch + audio/mute tracking)
  // ---------------------------------------------------------------------------

  private getWebview(tabId: string): ElectronWebviewElement | null {
    return this.querySelector<ElectronWebviewElement>(
      `webview[data-tab-id="${tabId}"]`,
    );
  }

  private wireWebviewElements(): void {
    const els = this.querySelectorAll<ElectronWebviewElement>(
      'webview[data-tab-id]',
    );
    els.forEach((wv) => {
      if (this.boundWebviews.has(wv)) {
        return;
      }
      this.boundWebviews.add(wv);
      const tabId = wv.dataset['tabId'] ?? '';

      const pushHistoryState = (): void => {
        try {
          this.store.applyNativeTabEvent({
            tabId,
            canGoBack: wv.canGoBack(),
            canGoForward: wv.canGoForward(),
          });
        } catch {}
      };

      wv.addEventListener('dom-ready', () => {
        const tab = this.store.tabs.find((t) => t.id === tabId);
        if (tab?.muted) {
          try {
            wv.setAudioMuted(true);
          } catch {}
        }
      });

      wv.addEventListener('media-started-playing', () => {
        this.store.applyNativeTabEvent({tabId, audible: true});
      });

      wv.addEventListener('media-paused', () => {
        this.store.applyNativeTabEvent({tabId, audible: false});
      });

      wv.addEventListener('did-start-loading', () => {
        this.store.applyNativeTabEvent({tabId, loading: true, progress: 25});
      });

      wv.addEventListener('did-stop-loading', () => {
        this.store.applyNativeTabEvent({tabId, loading: false, progress: 100});
        pushHistoryState();
      });

      wv.addEventListener('will-navigate', (ev: Event) => {
        const url = (ev as unknown as {url?: string}).url ?? '';
        if (isHttpUrl(url)) {
          void this.store.bridge.checkUrlBlocked(url).then((blocked) => {
            if (blocked) {
              try {
                wv.stop();
              } catch {}
              this.store.applyNativeTabEvent({
                tabId,
                url,
                blockedUrl: url,
                loading: false,
                progress: 100,
              });
            }
          });
        }
      });

      wv.addEventListener('did-navigate', (ev: Event) => {
        const url = (ev as unknown as {url?: string}).url ?? '';
        this.handleInlineCommittedUrl(tabId, wv, url);
      });

      wv.addEventListener('did-navigate-in-page', (ev: Event) => {
        const detail = ev as unknown as {url?: string; isMainFrame?: boolean};
        if (detail.isMainFrame !== false && detail.url) {
          this.handleInlineCommittedUrl(tabId, wv, detail.url);
        }
      });

      wv.addEventListener('page-title-updated', (ev: Event) => {
        const title = ((ev as unknown as {title?: string}).title ?? '').trim();
        if (title) {
          this.store.applyNativeTabEvent({tabId, title});
        }
      });

      wv.addEventListener('update-target-url', (ev: Event) => {
        const hoverUrl = (ev as unknown as {url?: string}).url ?? '';
        this.store.applyNativeTabEvent({tabId, hoverUrl});
      });

      wv.addEventListener('found-in-page', (ev: Event) => {
        const result = (
          ev as unknown as {
            result?: {activeMatchOrdinal?: number; matches?: number};
          }
        ).result;
        if (result) {
          this.store.applyNativeTabEvent({
            tabId,
            findActiveMatch: result.activeMatchOrdinal ?? 0,
            findTotalMatches: result.matches ?? 0,
          });
        }
      });
    });
  }

  private handleInlineCommittedUrl(
    tabId: string,
    wv: ElectronWebviewElement,
    url: string,
  ): void {
    if (!isHttpUrl(url)) {
      return;
    }
    void this.store.bridge.checkUrlBlocked(url).then((blocked) => {
      if (blocked) {
        try {
          wv.stop();
        } catch {}
        this.store.applyNativeTabEvent({
          tabId,
          url,
          blockedUrl: url,
          loading: false,
          progress: 100,
        });
        return;
      }
      void this.store.bridge.addHistory(url).catch(() => {});
      let canBack = false;
      let canFwd = false;
      try {
        canBack = wv.canGoBack();
        canFwd = wv.canGoForward();
      } catch {}
      this.store.applyNativeTabEvent({
        tabId,
        url,
        blockedUrl: null,
        canGoBack: canBack,
        canGoForward: canFwd,
      });
    });
  }

  navigate(tabId: string, url: string): void {
    const wv = this.getWebview(tabId);
    if (!wv) {
      this.initialWebviewSrc.set(tabId, url);
      return;
    }
    try {
      void wv.loadURL(url);
    } catch {
      wv.src = url;
    }
  }

  navAction(
    tabId: string,
    action: 'back' | 'forward' | 'reload' | 'stop',
  ): void {
    const wv = this.getWebview(tabId);
    if (!wv) return;
    try {
      if (action === 'back' && wv.canGoBack()) wv.goBack();
      else if (action === 'forward' && wv.canGoForward()) wv.goForward();
      else if (action === 'reload') wv.reload();
      else if (action === 'stop') wv.stop();
    } catch {}
  }

  setZoom(tabId: string, factor: number): void {
    const wv = this.getWebview(tabId);
    if (!wv) return;
    try {
      wv.setZoomFactor(factor);
    } catch {}
  }

  setAudioMuted(tabId: string, muted: boolean): void {
    const wv = this.getWebview(tabId);
    if (!wv) return;
    try {
      wv.setAudioMuted(muted);
    } catch {}
  }

  setDesktopMode(tabId: string, desktopMode: boolean): void {
    const wv = this.getWebview(tabId);
    if (!wv) return;
    try {
      if (!this.defaultWebviewUa.has(tabId)) {
        this.defaultWebviewUa.set(tabId, wv.getUserAgent());
      }
      const targetUa = desktopMode
        ? (this.defaultWebviewUa.get(tabId) ?? '')
        : MOBILE_CHROME_UA;
      wv.setUserAgent(targetUa);
      wv.reload();
    } catch {}
  }

  findInPage(tabId: string, query: string, forward: boolean): void {
    const wv = this.getWebview(tabId);
    if (!wv || !query) return;
    try {
      const prev = this.lastFindQueries.get(tabId);
      this.lastFindQueries.set(tabId, query);
      wv.findInPage(query, {forward, findNext: prev === query});
    } catch {}
  }

  clearFind(tabId: string): void {
    this.lastFindQueries.delete(tabId);
    const wv = this.getWebview(tabId);
    if (!wv) return;
    try {
      wv.stopFindInPage('clearSelection');
    } catch {}
  }

  reloadMatchingDomains(domains: readonly string[] | 'all'): void {
    for (const tab of this.store.tabs) {
      if (!isHttpUrl(tab.url) || tab.blockedUrl !== null) continue;
      const shouldReload =
        domains === 'all' ||
        domains.some((d) => matchesDomain(hostOf(tab.url), d));
      if (shouldReload) {
        this.getWebview(tab.id)?.reload();
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Global Chrome Keyboard Shortcuts
  // ---------------------------------------------------------------------------

  private readonly handleGlobalKeyDown = (e: KeyboardEvent): void => {
    const ctrl = e.ctrlKey || e.metaKey;
    const keyLower = e.key.toLowerCase();

    if (ctrl && !e.shiftKey && keyLower === 't') {
      e.preventDefault();
      void this.store.openTab(NEW_TAB_URL, true);
    } else if (ctrl && !e.shiftKey && keyLower === 'n') {
      e.preventDefault();
      this.store.openNewWindow(NEW_TAB_URL);
    } else if (ctrl && e.shiftKey && keyLower === 't') {
      e.preventDefault();
      this.store.reopenClosedTab();
    } else if (ctrl && !e.shiftKey && keyLower === 'w') {
      e.preventDefault();
      this.store.closeTab(this.store.activeTabId);
    } else if (ctrl && !e.shiftKey && keyLower === 'm') {
      e.preventDefault();
      this.store.toggleTabMuted(this.store.activeTabId);
    } else if (ctrl && !e.shiftKey && /^[1-9]$/.test(e.key)) {
      e.preventDefault();
      this.store.selectTabByOrdinal(Number(e.key) - 1);
    } else if (ctrl && e.key === 'Tab') {
      e.preventDefault();
      this.store.cycleTab(e.shiftKey ? -1 : 1);
    } else if ((ctrl && keyLower === 'l') || (e.altKey && keyLower === 'd')) {
      e.preventDefault();
      const input = document.getElementById(
        'cr-omnibox-input',
      ) as HTMLInputElement | null;
      input?.focus();
      input?.select();
    } else if ((ctrl && keyLower === 'r') || e.key === 'F5') {
      e.preventDefault();
      this.store.reloadOrStop();
    } else if (e.altKey && e.key === 'ArrowLeft') {
      e.preventDefault();
      this.store.goBack();
    } else if (e.altKey && e.key === 'ArrowRight') {
      e.preventDefault();
      this.store.goForward();
    } else if (ctrl && keyLower === 'f') {
      e.preventDefault();
      this.store.openFindBar();
      queueMicrotask(() => {
        document.getElementById('cr-find-input')?.focus();
      });
    } else if (ctrl && keyLower === 'd') {
      e.preventDefault();
      void this.store.toggleBookmarkActiveTab();
    } else if (ctrl && keyLower === 'h') {
      e.preventDefault();
      this.store.toggleSidePanel('history');
    } else if (ctrl && keyLower === 'j') {
      e.preventDefault();
      this.store.toggleSidePanel('downloads');
    } else if (ctrl && (e.key === '+' || e.key === '=')) {
      e.preventDefault();
      this.store.adjustZoom(0.1);
    } else if (ctrl && e.key === '-') {
      e.preventDefault();
      this.store.adjustZoom(-0.1);
    } else if (ctrl && e.key === '0') {
      e.preventDefault();
      this.store.adjustZoom('reset');
    } else if (e.key === 'Escape') {
      if (this.store.dialog.kind !== 'none') {
        this.store.closeDialog();
      } else if (
        this.store.sitePopoverOpen ||
        this.store.appMenuOpen ||
        this.store.tabContextMenu !== null
      ) {
        this.store.closeTransientMenus();
        this.requestUpdate();
      } else if (this.store.findBarOpen) {
        this.store.closeFindBar();
      }
    }
  };

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  override render(): TemplateResult {
    const isMobile = this.store.hostInfo.platform === 'android';
    const activeTab = this.store.activeTab;
    const internalKind = parseInternalPage(activeTab.url);
    const hasClickAway =
      this.store.sitePopoverOpen ||
      this.store.appMenuOpen ||
      this.store.tabContextMenu !== null ||
      this.store.omniboxFocused ||
      (isMobile && this.store.sidePanelOpen);

    // Maintain stable `<webview>` elements keyed by `tab.id` so Chromium guest
    // processes survive tab switches and re-renders untouched.
    const webTabs = this.store.hostInfo.inlineWebview
      ? this.store.tabs.filter((t) => {
          if (isHttpUrl(t.url)) {
            if (!this.initialWebviewSrc.has(t.id)) {
              this.initialWebviewSrc.set(t.id, t.url);
            }
            return true;
          }
          return this.initialWebviewSrc.has(t.id);
        })
      : [];

    return html`
      <div class="chrome-shell ${isMobile ? 'is-mobile' : 'is-desktop'}">
        ${isMobile
          ? html`<div class="android-status-spacer"></div>`
          : renderDesktopTabStrip(this.store)}

        ${renderChromeToolbar(this.store)}

        <div class="cr-workspace">
          <div class="cr-viewport">
            ${this.store.hostInfo.inlineWebview
              ? repeat(
                  webTabs,
                  (t) => t.id,
                  (t) => {
                    const visible =
                      t.id === activeTab.id &&
                      internalKind === null &&
                      t.blockedUrl === null;
                    const initialSrc =
                      this.initialWebviewSrc.get(t.id) ?? 'about:blank';
                    return html`
                      <webview
                        class="cr-webview ${visible ? '' : 'hidden-tab'}"
                        data-tab-id=${t.id}
                        partition=${this.store.hostInfo.webviewPartition}
                        src=${initialSrc}
                        allowpopups
                      ></webview>
                    `;
                  },
                )
              : nothing}

            ${activeTab.blockedUrl !== null
              ? renderBlockedPage(this.store, activeTab.blockedUrl)
              : internalKind === 'newtab'
                ? renderNewTabPage(this.store)
                : internalKind === 'settings'
                  ? renderSettingsPage(this.store)
                  : nothing}

            ${renderFindBar(this.store)}

            ${this.store.hoverUrl && internalKind === null
              ? html`<div class="cr-hover-url">${this.store.hoverUrl}</div>`
              : nothing}
          </div>

          ${!isMobile ? renderSidePanel(this.store) : nothing}
        </div>

        ${hasClickAway
          ? html`
              <div
                class="cr-click-away ${isMobile &&
                (this.store.sidePanelOpen ||
                  this.store.sitePopoverOpen ||
                  this.store.appMenuOpen)
                  ? 'has-scrim'
                  : ''}"
                @mousedown=${() => {
                  this.store.closeTransientMenus();
                  if (isMobile && this.store.sidePanelOpen) {
                    this.store.closeSidePanel();
                  }
                  this.requestUpdate();
                }}
              ></div>
            `
          : nothing}

        ${isMobile ? renderSidePanel(this.store) : nothing}
        ${renderSitePopover(this.store)}
        ${renderAppMenu(this.store)}
        ${renderTabContextMenu(this.store)}
        ${renderMobileTabGrid(this.store)}
        ${renderModalDialog(this.store)}

        ${this.store.toastMessage
          ? html`<div class="cr-toast">${this.store.toastMessage}</div>`
          : nothing}
      </div>
    `;
  }
}

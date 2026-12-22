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
import {CHROME_ICONS} from '../icons/chrome_icons.ts';
import {
  StoreController,
  type InlineWebviewDriver,
} from '../state/store_controller.ts';
import {
  BOOKMARKS_URL,
  DOWNLOADS_URL,
  HISTORY_URL,
  hostOf,
  isHttpUrl,
  isNavigableWebUrl,
  matchesDomain,
  NEW_TAB_URL,
  parseInternalPage,
  unwrapViewSource,
} from '../utils/url.ts';
import {
  renderAppMenu,
  renderBookmarksBar,
  renderChromeToolbar,
  renderDesktopTabStrip,
  renderFindBar,
  renderMobileTabGrid,
  renderNavHistoryPopover,
  renderTabContextMenu,
} from './tst-chrome-bars.ts';
import {renderModalDialog} from './tst-dialogs.ts';
import {
  renderBlockedPage,
  renderNetworkErrorPage,
  renderNewTabPage,
  renderSslWarningPage,
} from './tst-new-tab.ts';
import {
  renderBlockingPage,
  renderBookmarksPage,
  renderDownloadsPage,
  renderExtensionsPage,
  renderHistoryPage,
} from './tst-pages.ts';
import {renderSettingsPage} from './tst-settings-page.ts';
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
  getTitle(): string;
  setZoomFactor(factor: number): void;
  setAudioMuted(muted: boolean): void;
  isAudioMuted(): boolean;
  isCurrentlyAudible(): boolean;
  setUserAgent(ua: string): void;
  getUserAgent(): string;
  getWebContentsId(): number;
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
  private devtoolsResizeObserver: ResizeObserver | null = null;
  private observedDevtoolsEl: HTMLElement | null = null;
  private resizingDevtools = false;
  private lastDevtoolsLayoutKey = '';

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
    window.addEventListener('mouseup', this.handleGlobalMouseUp);
    window.addEventListener('wheel', this.handleGlobalWheel, {passive: false});
    window.addEventListener('resize', this.handleWindowResize);
    void this.store.init();
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    window.removeEventListener('keydown', this.handleGlobalKeyDown);
    window.removeEventListener('mouseup', this.handleGlobalMouseUp);
    window.removeEventListener('wheel', this.handleGlobalWheel);
    window.removeEventListener('resize', this.handleWindowResize);
    this.devtoolsResizeObserver?.disconnect();
    this.devtoolsResizeObserver = null;
    this.unsubscribeStore?.();
    this.store.attachInlineDriver(null);
    this.store.dispose();
  }

  override updated(_changed: PropertyValues): void {
    if (this.store.hostInfo.inlineWebview) {
      this.wireWebviewElements();
      this.syncDockedDevtoolsBounds();
    }
  }

  private readonly handleWindowResize = (): void => {
    if (this.store.hostInfo.inlineWebview) {
      this.syncDockedDevtoolsBounds(true);
    }
  };

  private syncDockedDevtoolsBounds(force = false): void {
    const pane = this.querySelector<HTMLElement>('.cr-devtools-pane');
    if (pane !== this.observedDevtoolsEl) {
      this.devtoolsResizeObserver?.disconnect();
      this.observedDevtoolsEl = pane;
      if (pane) {
        this.devtoolsResizeObserver = new ResizeObserver(() => {
          if (!this.resizingDevtools) {
            this.syncDockedDevtoolsBounds(true);
          }
        });
        this.devtoolsResizeObserver.observe(pane);
      }
    }

    const activeTab = this.store.activeTab;
    const internalKind = parseInternalPage(activeTab.url);
    const showDocked =
      pane !== null &&
      activeTab.devtoolsOpen &&
      internalKind === null &&
      activeTab.blockedUrl === null &&
      activeTab.networkError === null &&
      activeTab.sslErrorHost === null;
    const activeGuestId = showDocked
      ? this.getWebContentsId(activeTab.id)
      : null;
    const rect = pane && showDocked ? pane.getBoundingClientRect() : null;
    const bounds =
      rect && rect.width >= 40 && rect.height >= 40
        ? {
            x: Math.round(rect.left),
            y: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          }
        : null;
    const occluded =
      this.resizingDevtools ||
      this.store.appMenuOpen ||
      this.store.sitePopoverOpen ||
      this.store.tabContextMenu !== null ||
      this.store.navHistoryPopover !== null ||
      this.store.openBookmarkBarFolder !== null ||
      this.store.dialog.kind !== 'none' ||
      this.store.omniboxFocused;

    const layoutKey = `${activeGuestId ?? 'none'}|${bounds ? `${bounds.x},${bounds.y},${bounds.width},${bounds.height}` : 'hidden'}|${occluded}`;
    if (!force && layoutKey === this.lastDevtoolsLayoutKey) {
      return;
    }
    this.lastDevtoolsLayoutKey = layoutKey;

    void this.store.bridge
      .syncDevToolsLayout({activeGuestId, bounds, occluded})
      .then((previewUrl) => {
        if (occluded && previewUrl && this.store.devtoolsPreviewUrl !== previewUrl) {
          this.store.devtoolsPreviewUrl = previewUrl;
          this.requestUpdate();
        } else if (!occluded && this.store.devtoolsPreviewUrl !== null) {
          this.store.devtoolsPreviewUrl = null;
          this.requestUpdate();
        }
      })
      .catch(() => {});
  }

  private readonly handleDevtoolsSplitterDown = (e: PointerEvent): void => {
    e.preventDefault();
    const splitter = e.currentTarget as HTMLElement;
    try {
      splitter.setPointerCapture(e.pointerId);
    } catch {}

    const shellEl = this.querySelector<HTMLElement>('.chrome-shell');
    const colEl = this.querySelector<HTMLElement>('.cr-devtools-col');
    if (!colEl) return;

    // Temporarily snapshot & hide the native Aura WebContentsView while dragging so it
    // never steals pointer events or triggers synchronous cross-process surface stalls.
    this.resizingDevtools = true;
    shellEl?.classList.add('is-resizing-devtools');
    this.syncDockedDevtoolsBounds(true);

    let latestWidth = this.store.devtoolsWidth;
    let rafId: number | null = null;

    const applyFrame = (): void => {
      rafId = null;
      colEl.style.width = `${latestWidth}px`;
    };

    const onMove = (ev: PointerEvent): void => {
      const maxAllowed = Math.max(320, window.innerWidth - 260);
      latestWidth = Math.round(
        Math.max(280, Math.min(maxAllowed, window.innerWidth - ev.clientX)),
      );
      if (rafId === null) {
        rafId = window.requestAnimationFrame(applyFrame);
      }
    };

    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      colEl.style.width = `${latestWidth}px`;
      this.resizingDevtools = false;
      shellEl?.classList.remove('is-resizing-devtools');
      this.store.setDevtoolsWidth(latestWidth, true);
      this.syncDockedDevtoolsBounds(true);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  private syncTransparentRootAttribute(): void {
    if (this.store.hostInfo.platform !== 'android') {
      document.documentElement.removeAttribute('data-android-transparent');
      return;
    }
    const tab = this.store.activeTab;
    const isLiveNativeWeb =
      parseInternalPage(tab.url) === null &&
      isNavigableWebUrl(tab.url) &&
      tab.blockedUrl === null &&
      tab.networkError === null &&
      tab.sslErrorHost === null;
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
        this.store.applyNativeTabEvent({
          tabId,
          loading: true,
          progress: 25,
          networkError: null,
        });
      });

      wv.addEventListener('did-stop-loading', () => {
        this.store.applyNativeTabEvent({tabId, loading: false, progress: 100});
        pushHistoryState();
      });

      wv.addEventListener('did-fail-load', (ev: Event) => {
        const detail = ev as unknown as {
          errorCode?: number;
          errorDescription?: string;
          validatedURL?: string;
          isMainFrame?: boolean;
        };
        // `-3` is `ERR_ABORTED` (normal navigation cancellation); `-501` / cert errors handled via `browser:ssl-error`.
        if (
          detail.isMainFrame === false ||
          detail.errorCode === -3 ||
          (detail.errorCode !== undefined &&
            detail.errorCode <= -200 &&
            detail.errorCode >= -299)
        ) {
          return;
        }
        this.store.applyNativeTabEvent({
          tabId,
          url: detail.validatedURL || undefined,
          loading: false,
          progress: 100,
          networkError: detail.errorDescription || 'ERR_CONNECTION_FAILED',
        });
      });

      wv.addEventListener('will-navigate', (ev: Event) => {
        const url = (ev as unknown as {url?: string}).url ?? '';
        if (isNavigableWebUrl(url)) {
          void this.store.bridge.checkUrlBlocked(url).then((blocked) => {
            if (blocked) {
              try {
                wv.stop();
              } catch {}
              this.store.applyNativeTabEvent({
                tabId,
                url,
                blockedUrl: unwrapViewSource(url),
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
          const tab = this.store.tabs.find((t) => t.id === tabId);
          if (tab && !tab.incognito && isHttpUrl(tab.url)) {
            void this.store.bridge.addHistory(tab.url, title).catch(() => {});
          }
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
    if (!isNavigableWebUrl(url)) {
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
          blockedUrl: unwrapViewSource(url),
          loading: false,
          progress: 100,
        });
        return;
      }
      const tab = this.store.tabs.find((t) => t.id === tabId);
      if (!tab?.incognito && isHttpUrl(url)) {
        let title = '';
        try {
          title = wv.getTitle() ?? '';
        } catch {}
        void this.store.bridge.addHistory(url, title).catch(() => {});
      }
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
        networkError: null,
        sslErrorHost: null,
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

  getWebContentsId(tabId: string): number | null {
    const wv = this.getWebview(tabId);
    if (!wv) return null;
    try {
      return wv.getWebContentsId();
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Global Chrome Keyboard, Mouse Side-Button & Wheel Shortcuts
  // ---------------------------------------------------------------------------

  private readonly handleGlobalMouseUp = (e: MouseEvent): void => {
    if (e.button === 3) {
      e.preventDefault();
      this.store.goBack();
    } else if (e.button === 4) {
      e.preventDefault();
      this.store.goForward();
    }
  };

  private readonly handleGlobalWheel = (e: WheelEvent): void => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      this.store.adjustZoom(e.deltaY < 0 ? 0.1 : -0.1);
    }
  };

  private readonly handleGlobalKeyDown = (e: KeyboardEvent): void => {
    const ctrl = e.ctrlKey || e.metaKey;
    const keyLower = e.key.toLowerCase();

    if (ctrl && !e.shiftKey && keyLower === 't') {
      e.preventDefault();
      void this.store.openTab(NEW_TAB_URL, true);
    } else if (ctrl && e.shiftKey && keyLower === 'n') {
      e.preventDefault();
      void this.store.openIncognitoTab(NEW_TAB_URL);
    } else if (ctrl && !e.shiftKey && keyLower === 'n') {
      e.preventDefault();
      this.store.openNewWindow(NEW_TAB_URL);
    } else if (ctrl && e.shiftKey && keyLower === 'b') {
      e.preventDefault();
      this.store.toggleBookmarksBar();
      this.store.showToast(
        this.store.bookmarksBarVisible
          ? 'Bookmarks bar shown'
          : 'Bookmarks bar hidden',
      );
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
    } else if (
      e.key === 'F12' ||
      (ctrl &&
        e.shiftKey &&
        (keyLower === 'i' || keyLower === 'j' || keyLower === 'c'))
    ) {
      e.preventDefault();
      this.store.inspectActiveTab();
    } else if (e.key === 'F11') {
      e.preventDefault();
      this.store.toggleWindowFullScreen();
    } else if (ctrl && !e.shiftKey && keyLower === 'u') {
      e.preventDefault();
      this.store.viewPageSource();
    } else if (ctrl && !e.shiftKey && keyLower === 'p') {
      e.preventDefault();
      this.store.printActiveTab();
    } else if (ctrl && !e.shiftKey && keyLower === 's') {
      e.preventDefault();
      this.store.saveActiveTab();
    } else if (ctrl && !e.shiftKey && keyLower === 'd') {
      e.preventDefault();
      void this.store.toggleBookmarkActiveTab();
    } else if (ctrl && e.shiftKey && keyLower === 'o') {
      e.preventDefault();
      this.store.openInternalPage(BOOKMARKS_URL);
    } else if (ctrl && !e.shiftKey && keyLower === 'h') {
      e.preventDefault();
      this.store.openInternalPage(HISTORY_URL);
    } else if (ctrl && !e.shiftKey && keyLower === 'j') {
      e.preventDefault();
      this.store.openInternalPage(DOWNLOADS_URL);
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
        this.store.tabContextMenu !== null ||
        this.store.navHistoryPopover !== null ||
        this.store.openBookmarkBarFolder !== null
      ) {
        this.store.closeTransientMenus();
        this.requestUpdate();
      } else if (this.store.findBarOpen) {
        this.store.closeFindBar();
      } else if (
        this.store.htmlFullscreen &&
        this.store.hostInfo.platform === 'desktop'
      ) {
        this.store.toggleWindowFullScreen();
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
      this.store.navHistoryPopover !== null ||
      this.store.openBookmarkBarFolder !== null ||
      this.store.omniboxFocused;

    // Maintain stable `<webview>` elements keyed by `tab.id` so Chromium guest
    // processes survive tab switches and re-renders untouched.
    const webTabs = this.store.hostInfo.inlineWebview
      ? this.store.tabs.filter((t) => {
          if (isNavigableWebUrl(t.url)) {
            if (!this.initialWebviewSrc.has(t.id)) {
              this.initialWebviewSrc.set(t.id, t.url);
            }
            return true;
          }
          return this.initialWebviewSrc.has(t.id);
        })
      : [];

    return html`
      <div
        class="chrome-shell ${isMobile ? 'is-mobile' : 'is-desktop'} ${this
          .store.htmlFullscreen
          ? 'is-html-fullscreen'
          : ''} ${this.resizingDevtools ? 'is-resizing-devtools' : ''}"
        @dragover=${(e: DragEvent) => {
          if (!this.store.draggingTabId) {
            e.preventDefault();
          }
        }}
        @drop=${(e: DragEvent) => {
          if (this.store.draggingTabId) return;
          e.preventDefault();
          const dt = e.dataTransfer;
          if (!dt) return;
          const file = dt.files?.[0] as (File & {path?: string}) | undefined;
          if (file?.path) {
            const encoded = encodeURI(`file://${file.path}`);
            void this.store.openTab(encoded, true);
            return;
          }
          const droppedText = (
            dt.getData('text/uri-list') || dt.getData('text/plain')
          ).trim();
          if (droppedText) {
            void this.store.openTab(droppedText.split('\n')[0], true);
          }
        }}
      >
        ${isMobile
          ? html`<div class="android-status-spacer"></div>`
          : renderDesktopTabStrip(this.store)}

        ${renderChromeToolbar(this.store)}
        ${!isMobile ? renderBookmarksBar(this.store) : nothing}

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
                      t.blockedUrl === null &&
                      t.networkError === null &&
                      t.sslErrorHost === null;
                    const initialSrc =
                      this.initialWebviewSrc.get(t.id) ?? 'about:blank';
                    return html`
                      <webview
                        class="cr-webview ${visible ? '' : 'hidden-tab'}"
                        data-tab-id=${t.id}
                        partition=${t.incognito
                          ? 'tst-incognito'
                          : this.store.hostInfo.webviewPartition}
                        src=${initialSrc}
                        allowpopups
                      ></webview>
                    `;
                  },
                )
              : nothing}

            ${activeTab.blockedUrl !== null
              ? renderBlockedPage(this.store, activeTab.blockedUrl)
              : activeTab.sslErrorHost !== null
                ? renderSslWarningPage(this.store, activeTab)
                : activeTab.networkError !== null
                  ? renderNetworkErrorPage(this.store, activeTab)
                  : internalKind === 'newtab'
                ? renderNewTabPage(this.store)
                : internalKind === 'blocking'
                  ? renderBlockingPage(this.store)
                  : internalKind === 'bookmarks'
                    ? renderBookmarksPage(this.store)
                    : internalKind === 'history'
                      ? renderHistoryPage(this.store)
                      : internalKind === 'downloads'
                        ? renderDownloadsPage(this.store)
                        : internalKind === 'extensions'
                          ? renderExtensionsPage(this.store)
                          : internalKind === 'settings'
                            ? renderSettingsPage(this.store)
                            : nothing}

            ${renderFindBar(this.store)}

            ${this.store.hoverUrl && internalKind === null
              ? html`<div class="cr-hover-url">${this.store.hoverUrl}</div>`
              : nothing}
          </div>

          ${!isMobile &&
          activeTab.devtoolsOpen &&
          internalKind === null &&
          activeTab.blockedUrl === null &&
          activeTab.networkError === null &&
          activeTab.sslErrorHost === null
            ? html`
                <div
                  class="cr-devtools-splitter"
                  title="Drag to resize Developer Tools"
                  @pointerdown=${this.handleDevtoolsSplitterDown}
                ></div>
                <div
                  class="cr-devtools-col"
                  style=${`width:${this.store.devtoolsWidth}px`}
                >
                  <div class="cr-devtools-bar">
                    <span class="cr-devtools-title">Developer Tools</span>
                    <button
                      type="button"
                      class="cr-devtools-close"
                      title="Close Developer Tools (F12)"
                      aria-label="Close Developer Tools"
                      @click=${() => this.store.closeActiveTabDevTools()}
                    >
                      ${CHROME_ICONS.close}
                    </button>
                  </div>
                  <div
                    class="cr-devtools-pane"
                    style=${this.store.devtoolsPreviewUrl
                      ? `background-image:url("${this.store.devtoolsPreviewUrl}")`
                      : ''}
                  ></div>
                </div>
              `
            : nothing}
        </div>

        ${hasClickAway
          ? html`
              <div
                class="cr-click-away ${isMobile &&
                (this.store.sitePopoverOpen || this.store.appMenuOpen)
                  ? 'has-scrim'
                  : ''}"
                @mousedown=${() => {
                  this.store.closeTransientMenus();
                  this.requestUpdate();
                }}
              ></div>
            `
          : nothing}

        ${renderSitePopover(this.store)}
        ${renderAppMenu(this.store)}
        ${renderTabContextMenu(this.store)}
        ${renderNavHistoryPopover(this.store)}
        ${renderMobileTabGrid(this.store)}
        ${renderModalDialog(this.store)}

        ${this.store.toastMessage
          ? html`<div class="cr-toast">${this.store.toastMessage}</div>`
          : nothing}
      </div>
    `;
  }
}

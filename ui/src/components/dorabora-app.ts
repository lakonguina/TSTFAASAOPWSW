/**
 * @fileoverview Root `<dorabora-app>` Lit Web Component orchestrating the Google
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

import {createHostBridge} from '../bridge/host_bridge.ts';
import {CHROME_ICONS} from '../icons/chrome_icons.ts';
import {
  CHROME_DEVICE_PRESETS,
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
} from './dorabora-chrome-bars.ts';
import {renderModalDialog} from './dorabora-dialogs.ts';
import {renderOnboardingGate} from './dorabora-onboarding-gate.ts';
import {
  renderBlockedPage,
  renderNetworkErrorPage,
  renderNewTabPage,
  renderSslWarningPage,
} from './dorabora-new-tab.ts';
import {
  renderBlockingPage,
  renderBookmarksPage,
  renderDownloadsPage,
  renderHistoryPage,
} from './dorabora-pages.ts';
import {renderActivityPage} from './dorabora-activity-page.ts';
import {renderSettingsPage} from './dorabora-settings-page.ts';
import {renderSitePopover} from './dorabora-site-popover.ts';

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

@customElement('dorabora-app')
export class DoraboraAppElement extends LitElement implements InlineWebviewDriver {
  private readonly store = new StoreController(createHostBridge());
  private unsubscribeStore: (() => void) | null = null;
  private readonly webviewsByTabId = new Map<string, ElectronWebviewElement>();
  private readonly readyWebviews = new WeakSet<ElectronWebviewElement>();
  private readonly pendingWebviewUrls = new Map<string, string>();
  private readonly activeLoadTargetByTabId = new Map<
    string,
    {readonly url: string; readonly tsMs: number}
  >();
  private readonly defaultWebviewUa = new Map<string, string>();
  private readonly lastFindQueries = new Map<string, string>();
  private devtoolsResizeObserver: ResizeObserver | null = null;
  private observedDevtoolsEl: HTMLElement | null = null;
  private viewportResizeObserver: ResizeObserver | null = null;
  private observedViewportEl: HTMLElement | null = null;
  private viewportBox = {width: 800, height: 640};
  private resizingDevtools = false;
  private resizingResponsive = false;
  private lastDevtoolsLayoutKey = '';
  private pillScrollHidden = false;
  private pillDownAcc = 0;
  private pillUpAcc = 0;
  private lastPillRouteKey = '';
  private readonly lastScrollYByTarget = new WeakMap<EventTarget, number>();

  override createRenderRoot(): HTMLElement {
    return this;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    this.store.attachInlineDriver(this);
    this.unsubscribeStore = this.store.subscribe(() => {
      this.resetPillScrollOnRouteChange();
      this.syncTransparentRootAttribute();
      this.syncAndroidFloatingNav();
      this.requestUpdate();
    });
    this.addEventListener('scroll', this.handleCaptureScroll, {
      capture: true,
      passive: true,
    });
    window.addEventListener('keydown', this.handleGlobalKeyDown);
    window.addEventListener('mouseup', this.handleGlobalMouseUp);
    window.addEventListener('wheel', this.handleGlobalWheel, {passive: false});
    window.addEventListener('resize', this.handleWindowResize);
    window.addEventListener('hashchange', this.handleHashChange);
    window.__doraboraSwitchSpace = (space) => {
      this.store.switchSpace(space);
    };
    void this.store.init().then(() => {
      if (this.store.hostInfo.chromeExtension) {
        this.store.syncFromChromeHash();
      }
      this.syncAndroidFloatingNav();
    });
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.removeEventListener('scroll', this.handleCaptureScroll, true);
    window.removeEventListener('keydown', this.handleGlobalKeyDown);
    window.removeEventListener('mouseup', this.handleGlobalMouseUp);
    window.removeEventListener('wheel', this.handleGlobalWheel);
    window.removeEventListener('resize', this.handleWindowResize);
    window.removeEventListener('hashchange', this.handleHashChange);
    if (window.__doraboraSwitchSpace) {
      window.__doraboraSwitchSpace = undefined;
    }
    this.devtoolsResizeObserver?.disconnect();
    this.devtoolsResizeObserver = null;
    this.viewportResizeObserver?.disconnect();
    this.viewportResizeObserver = null;
    this.unsubscribeStore?.();
    this.store.attachInlineDriver(null);
    this.store.dispose();
  }

  override updated(_changed: PropertyValues): void {
    if (this.store.hostInfo.inlineWebview) {
      this.syncViewportObserver();
      this.syncImperativeWebviews();
      this.syncDockedDevtoolsBounds();
    }
  }

  private readonly handleHashChange = (): void => {
    this.setPillScrollHidden(false);
    this.store.syncFromChromeHash();
  };

  private resetPillScrollOnRouteChange(): void {
    const tab = this.store.activeTab;
    const key = `${tab.id}|${tab.url}|${this.store.mobileActiveSpace}|${this.store.blockingTab}|${this.store.openedListId ?? ''}`;
    if (key !== this.lastPillRouteKey) {
      this.lastPillRouteKey = key;
      this.pillDownAcc = 0;
      this.pillUpAcc = 0;
      this.setPillScrollHidden(false);
    }
  }

  private setPillScrollHidden(hidden: boolean): void {
    if (this.pillScrollHidden === hidden) return;
    this.pillScrollHidden = hidden;
    window.doraboraAndroid?.setFloatingNavScrollHidden?.(hidden);
    if (this.store.hostInfo.chromeExtension) {
      this.requestUpdate();
    }
  }

  private readonly handleCaptureScroll = (ev: Event): void => {
    const target = ev.target;
    let rawY = 0;
    let maxScroll = 0;
    let keyObj: EventTarget = document;

    if (
      target === document ||
      target === document.documentElement ||
      target === document.body
    ) {
      const se = document.scrollingElement || document.documentElement;
      if (!se) return;
      rawY = window.scrollY ?? se.scrollTop ?? 0;
      maxScroll = Math.max(0, se.scrollHeight - window.innerHeight);
      keyObj = document;
    } else if (target instanceof HTMLElement) {
      if (
        !target.classList.contains('cr-internal-page') &&
        target.clientHeight < window.innerHeight * 0.45
      ) {
        return;
      }
      rawY = target.scrollTop;
      maxScroll = Math.max(0, target.scrollHeight - target.clientHeight);
      keyObj = target;
    } else {
      return;
    }

    if (maxScroll <= 32) {
      this.pillDownAcc = 0;
      this.pillUpAcc = 0;
      this.setPillScrollHidden(false);
      return;
    }

    const y = Math.max(0, Math.min(rawY, maxScroll));
    const prevY = this.lastScrollYByTarget.get(keyObj);
    this.lastScrollYByTarget.set(keyObj, y);
    if (prevY === undefined) return;

    const dy = y - prevY;
    if (dy === 0) return;

    if (y <= 24) {
      this.pillDownAcc = 0;
      this.pillUpAcc = 0;
      this.setPillScrollHidden(false);
      return;
    }

    if (dy > 0) {
      this.pillDownAcc += dy;
      this.pillUpAcc = 0;
      if (y > 44 && this.pillDownAcc >= 20) {
        this.setPillScrollHidden(true);
      }
    } else {
      this.pillUpAcc += -dy;
      this.pillDownAcc = 0;
      if (this.pillUpAcc >= 10) {
        this.setPillScrollHidden(false);
      }
    }
  };

  private syncAndroidFloatingNav(): void {
    if (!window.doraboraAndroid?.setFloatingNavState) return;
    const activeTab = this.store.activeTab;
    const internalKind = parseInternalPage(activeTab.url);
    const activeSpace =
      this.store.mobileActiveSpace === 'blocking' ||
      internalKind === 'blocking' ||
      internalKind === 'activity'
        ? 'blocking'
        : 'browser';
    const cloud = this.store.cloudStatus;
    const onboardingGateOpen = Boolean(
      cloud &&
        (!cloud.signedIn ||
          cloud.termsAcceptedVersion !== cloud.requiredTermsVersion),
    );
    const visible =
      !this.store.htmlFullscreen &&
      this.store.dialog.kind === 'none' &&
      !this.store.mobileTabsOpen &&
      !this.store.sitePopoverOpen &&
      !this.store.appMenuOpen &&
      !this.store.omniboxFocused &&
      !onboardingGateOpen;
    window.doraboraAndroid.setFloatingNavState(activeSpace, visible);
  }

  private renderFloatingNav(
    _isMobile: boolean,
    isChromeExt: boolean,
    internalKind: ReturnType<typeof parseInternalPage>,
  ): TemplateResult | typeof nothing {
    // Android renders its own unclipped 120Hz native Material 3 floating pill in BrowserActivity.kt.
    if (!isChromeExt) return nothing;
    if (this.store.htmlFullscreen || this.store.dialog.kind !== 'none') {
      return nothing;
    }
    const activeSpace: 'browser' | 'blocking' =
      internalKind === 'blocking' ||
      internalKind === 'activity' ||
      internalKind === 'settings'
        ? 'blocking'
        : 'browser';
    return html`
      <nav
        class="cr-floating-nav is-bottom-right ${this.pillScrollHidden
          ? 'is-scroll-hidden'
          : ''}"
        aria-label="Primary"
      >
        <button
          type="button"
          class="cr-floating-nav-item ${activeSpace === 'browser'
            ? 'is-active'
            : ''}"
          aria-current=${activeSpace === 'browser' ? 'page' : nothing}
          @click=${() => this.store.switchSpace('browser')}
        >
          ${CHROME_ICONS.globe}
          <span>Browser</span>
        </button>
        <button
          type="button"
          class="cr-floating-nav-item ${activeSpace === 'blocking'
            ? 'is-active'
            : ''}"
          aria-current=${activeSpace === 'blocking' ? 'page' : nothing}
          @click=${() => this.store.switchSpace('blocking')}
        >
          ${CHROME_ICONS.shield}
          <span>Blocking</span>
        </button>
      </nav>
    `;
  }

  private syncViewportObserver(): void {
    const vp = this.querySelector<HTMLElement>('.cr-viewport');
    if (vp === this.observedViewportEl) return;
    this.viewportResizeObserver?.disconnect();
    this.observedViewportEl = vp;
    if (vp) {
      const updateBox = (): void => {
        const r = vp.getBoundingClientRect();
        if (r.width > 40 && r.height > 40) {
          if (
            Math.abs(r.width - this.viewportBox.width) >= 2 ||
            Math.abs(r.height - this.viewportBox.height) >= 2
          ) {
            this.viewportBox = {width: r.width, height: r.height};
            if (this.store.deviceToolbarOpen && this.store.deviceZoom === 'fit') {
              this.requestUpdate();
            }
          }
        }
      };
      updateBox();
      this.viewportResizeObserver = new ResizeObserver(updateBox);
      this.viewportResizeObserver.observe(vp);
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
      this.store.appMenuOpen ||
      this.store.sitePopoverOpen ||
      this.store.tabContextMenu !== null ||
      this.store.navHistoryPopover !== null ||
      this.store.openBookmarkBarFolder !== null ||
      this.store.dialog.kind !== 'none' ||
      this.store.onboardingGateStep !== null ||
      (this.store.omniboxFocused && this.store.omniboxSuggestions.length > 0);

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
    const paneEl = this.querySelector<HTMLElement>('.cr-devtools-pane');
    if (!colEl || !paneEl) return;

    const guestId = this.getWebContentsId(this.store.activeTab.id);
    const initialPaneRect = paneEl.getBoundingClientRect();
    const paneTop = Math.round(initialPaneRect.top);
    const paneHeight = Math.max(40, Math.round(initialPaneRect.height));

    this.resizingDevtools = true;
    shellEl?.classList.add('is-resizing-devtools');
    this.requestUpdate();
    if (this.store.devtoolsPreviewUrl !== null) {
      this.store.devtoolsPreviewUrl = null;
    }

    let latestWidth = this.store.devtoolsWidth;
    let rafId: number | null = null;

    const pushNativeBounds = (widthPx: number, insetLeftBufferPx: number): void => {
      if (guestId === null) return;
      const paneLeft = Math.round(window.innerWidth - widthPx);
      const safeX = paneLeft + insetLeftBufferPx;
      const safeW = Math.max(40, widthPx - insetLeftBufferPx);
      this.store.bridge.fastResizeDevTools(guestId, {
        x: safeX,
        y: paneTop,
        width: safeW,
        height: paneHeight,
      });
    };

    // Immediately create a 22px hit-test buffer on the left edge of the native Aura view
    // so dragging fast to the right never crosses into Aura's OS pointer region.
    pushNativeBounds(latestWidth, 22);

    const applyFrame = (): void => {
      rafId = null;
      colEl.style.width = `${latestWidth}px`;
    };

    const onMove = (ev: PointerEvent): void => {
      const maxAllowed = Math.max(320, window.innerWidth - 260);
      latestWidth = Math.round(
        Math.max(280, Math.min(maxAllowed, window.innerWidth - ev.clientX)),
      );
      pushNativeBounds(latestWidth, 22);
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
      this.requestUpdate();
      this.store.setDevtoolsWidth(latestWidth, true);
      pushNativeBounds(latestWidth, 0);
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

  private startResponsiveDrag(
    e: PointerEvent,
    axis: 'x' | 'y' | 'xy',
    scale: number,
  ): void {
    e.preventDefault();
    e.stopPropagation();
    const handle = e.currentTarget as HTMLElement;
    try {
      handle.setPointerCapture(e.pointerId);
    } catch {}
    const startX = e.clientX;
    const startY = e.clientY;
    const startW = this.store.deviceWidth;
    const startH = this.store.deviceHeight;
    const effScale = Math.max(0.2, scale);
    this.resizingResponsive = true;
    this.requestUpdate();

    const onMove = (ev: PointerEvent): void => {
      // Width is centered horizontally, so dragging the right edge by +dx expands width by +2*dx.
      const nextW =
        axis === 'x' || axis === 'xy'
          ? startW + ((ev.clientX - startX) * 2) / effScale
          : startW;
      const nextH =
        axis === 'y' || axis === 'xy'
          ? startH + (ev.clientY - startY) / effScale
          : startH;
      this.store.setDeviceDimensions(nextW, nextH, true);
    };
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      this.resizingResponsive = false;
      this.requestUpdate();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  private getWebview(tabId: string): ElectronWebviewElement | null {
    return this.webviewsByTabId.get(tabId) ?? null;
  }

  /**
   * Imperatively maintains persistent `<webview>` elements inside `.cr-webview-layer`
   * outside Lit's template reconciliation so reordering tabs, pinning tabs, closing
   * sibling tabs, or toggling UI overlays NEVER calls `insertBefore` on `<webview>`
   * (which in Chromium/Electron detaches and reloads the guest process).
   */
  private syncImperativeWebviews(): void {
    if (!this.store.initialized) return;
    const layer = this.querySelector<HTMLElement>('.cr-webview-layer');
    if (!layer) return;

    const liveTabIds = new Set(this.store.tabs.map((t) => t.id));
    for (const [tabId, wv] of this.webviewsByTabId.entries()) {
      if (!liveTabIds.has(tabId)) {
        this.webviewsByTabId.delete(tabId);
        this.pendingWebviewUrls.delete(tabId);
        this.defaultWebviewUa.delete(tabId);
        this.lastFindQueries.delete(tabId);
        wv.remove();
      }
    }

    const activeTab = this.store.activeTab;
    const activeInternal = parseInternalPage(activeTab.url);

    for (const tab of this.store.tabs) {
      let wv = this.webviewsByTabId.get(tab.id);
      const shouldHaveWebview =
        isNavigableWebUrl(tab.url) &&
        parseInternalPage(tab.url) === null &&
        tab.blockedUrl === null;
      if (wv && !shouldHaveWebview) {
        // Tear down guest webview immediately when blocked or navigated to a dorabora:// page
        // so blocked sites never keep playing audio/video in the background.
        this.webviewsByTabId.delete(tab.id);
        this.pendingWebviewUrls.delete(tab.id);
        this.defaultWebviewUa.delete(tab.id);
        this.lastFindQueries.delete(tab.id);
        try {
          wv.stop();
        } catch {}
        wv.remove();
        wv = undefined;
      }
      if (!wv && shouldHaveWebview) {
        wv = document.createElement('webview') as ElectronWebviewElement;
        wv.className = 'cr-webview hidden-tab';
        wv.dataset['tabId'] = tab.id;
        wv.setAttribute(
          'partition',
          tab.incognito
            ? 'dorabora-incognito'
            : this.store.hostInfo.webviewPartition,
        );
        wv.setAttribute('allowpopups', '');
        wv.setAttribute('src', tab.url);
        this.webviewsByTabId.set(tab.id, wv);
        this.wireSingleWebview(wv, tab.id);
        layer.appendChild(wv);
      }
      if (wv) {
        const visible =
          tab.id === activeTab.id &&
          activeInternal === null &&
          tab.blockedUrl === null &&
          tab.networkError === null &&
          tab.sslErrorHost === null;
        const wasHidden = wv.classList.contains('hidden-tab');
        wv.classList.toggle('hidden-tab', !visible);
        if (visible && wasHidden) {
          // Force Chromium CrossProcessFrameConnector to resync Viz HitTestRegionList
          // and restore input routing after background 60fps video/audio playback.
          const activeWv = wv;
          activeWv.style.width = 'calc(100% - 1px)';
          window.requestAnimationFrame(() => {
            activeWv.style.width = '';
            if (!this.store.omniboxFocused) {
              try {
                activeWv.focus();
                activeWv.shadowRoot?.querySelector('iframe')?.focus();
              } catch {}
            }
          });
        }
      }
    }
  }

  private wireSingleWebview(wv: ElectronWebviewElement, tabId: string): void {
    const pushHistoryState = (): void => {
      try {
        this.store.applyNativeTabEvent({
          tabId,
          canGoBack: wv.canGoBack(),
          canGoForward: wv.canGoForward(),
        });
      } catch {}
    };

    const syncLiveTitle = (): void => {
      try {
        const liveTitle = (wv.getTitle() ?? '').trim();
        if (liveTitle && liveTitle !== 'about:blank') {
          this.store.applyNativeTabEvent({tabId, title: liveTitle});
        }
      } catch {}
    };

    wv.addEventListener('did-attach', () => {
      this.readyWebviews.add(wv);
    });

    wv.addEventListener('dom-ready', () => {
      this.readyWebviews.add(wv);
      const queuedUrl = this.pendingWebviewUrls.get(tabId);
      if (queuedUrl) {
        this.pendingWebviewUrls.delete(tabId);
        if (wv.getURL() !== queuedUrl) {
          void wv.loadURL(queuedUrl).catch(() => {});
        }
      }
      const tab = this.store.tabs.find((t) => t.id === tabId);
      if (tab?.muted) {
        try {
          wv.setAudioMuted(true);
        } catch {}
      }
      syncLiveTitle();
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
      syncLiveTitle();
      pushHistoryState();
    });

    wv.addEventListener('did-fail-load', (ev: Event) => {
      this.readyWebviews.add(wv);
      const detail = ev as unknown as {
        errorCode?: number;
        errorDescription?: string;
        validatedURL?: string;
        isMainFrame?: boolean;
      };
      if (
        detail.isMainFrame === false ||
        detail.errorCode === -3 ||
        (detail.errorCode !== undefined &&
          detail.errorCode <= -200 &&
          detail.errorCode >= -299)
      ) {
        return;
      }
      const failedUrl = detail.validatedURL || '';
      if (detail.errorCode === -20 && failedUrl && isNavigableWebUrl(failedUrl)) {
        void this.store.bridge
          .checkUrlBlocked(failedUrl)
          .then((blocked) => {
            if (blocked) {
              this.store.applyNativeTabEvent({
                tabId,
                url: failedUrl,
                blockedUrl: unwrapViewSource(failedUrl),
                networkError: null,
                loading: false,
                progress: 100,
              });
            } else {
              this.store.applyNativeTabEvent({
                tabId,
                url: failedUrl,
                loading: false,
                progress: 100,
                networkError: detail.errorDescription || 'ERR_BLOCKED_BY_CLIENT',
              });
            }
          })
          .catch(() => {
            this.store.applyNativeTabEvent({
              tabId,
              url: failedUrl,
              loading: false,
              progress: 100,
              networkError: detail.errorDescription || 'ERR_BLOCKED_BY_CLIENT',
            });
          });
        return;
      }
      this.store.applyNativeTabEvent({
        tabId,
        url: failedUrl || undefined,
        loading: false,
        progress: 100,
        networkError: detail.errorDescription || 'ERR_CONNECTION_FAILED',
      });
    });

    wv.addEventListener('will-navigate', (ev: Event) => {
      const detail = ev as unknown as {url?: string; isMainFrame?: boolean};
      if (detail.isMainFrame === false) return;
      const url = detail.url ?? '';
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
          void this.store.bridge
            .addHistory(tab.url, title)
            .then((snap) => {
              this.store.snapshot = snap;
            })
            .catch(() => {});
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
  }

  private handleInlineCommittedUrl(
    tabId: string,
    wv: ElectronWebviewElement,
    url: string,
  ): void {
    if (!isNavigableWebUrl(url)) {
      return;
    }
    const pendingTarget = this.activeLoadTargetByTabId.get(tabId);
    if (pendingTarget) {
      const targetHost = hostOf(pendingTarget.url);
      const committedHost = hostOf(url);
      if (targetHost && committedHost && matchesDomain(committedHost, targetHost)) {
        this.activeLoadTargetByTabId.delete(tabId);
      } else if (Date.now() - pendingTarget.tsMs < 1800) {
        // Ignore stale in-page commits from the previous SPA (e.g. music.youtube.com)
        // while an explicit Omnibox navigation to a new host is starting.
        return;
      } else {
        this.activeLoadTargetByTabId.delete(tabId);
      }
    }
    void this.store.bridge.checkUrlBlocked(url).then((blocked) => {
      const stillPending = this.activeLoadTargetByTabId.get(tabId);
      if (
        stillPending &&
        Date.now() - stillPending.tsMs < 1800 &&
        !matchesDomain(hostOf(url), hostOf(stillPending.url))
      ) {
        return;
      }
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
      let liveTitle = '';
      try {
        liveTitle = (wv.getTitle() ?? '').trim();
      } catch {}
      if (!tab?.incognito && isHttpUrl(url)) {
        void this.store.bridge
          .addHistory(url, liveTitle)
          .then((snap) => {
            this.store.snapshot = snap;
          })
          .catch(() => {});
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
        title: liveTitle && liveTitle !== 'about:blank' ? liveTitle : undefined,
        blockedUrl: null,
        networkError: null,
        sslErrorHost: null,
        canGoBack: canBack,
        canGoForward: canFwd,
      });
    });
  }

  navigate(tabId: string, url: string): void {
    this.activeLoadTargetByTabId.set(tabId, {url, tsMs: Date.now()});
    const wv = this.getWebview(tabId);
    if (!wv) {
      this.syncImperativeWebviews();
      return;
    }
    if (!this.readyWebviews.has(wv)) {
      this.pendingWebviewUrls.set(tabId, url);
      wv.setAttribute('src', url);
      return;
    }
    this.pendingWebviewUrls.delete(tabId);
    try {
      const curHost = hostOf(wv.getURL() ?? '');
      const nextHost = hostOf(url);
      if (curHost && nextHost && curHost !== nextHost) {
        // Abort active media/ServiceWorker requests on heavy SPAs (e.g. music.youtube.com -> youtube.com).
        wv.stop();
      }
    } catch {}
    void wv.loadURL(url).catch((err: unknown) => {
      const errno = (err as {errno?: number} | null)?.errno;
      if (errno === -3) return;
      try {
        wv.stop();
        void wv.loadURL(url).catch(() => {});
      } catch {}
    });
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
    if (this.store.onboardingGateStep !== null) {
      return;
    }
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
    } else if (ctrl && e.shiftKey && keyLower === 'm') {
      e.preventDefault();
      if (!this.store.activeTab.devtoolsOpen) {
        this.store.inspectActiveTab();
      }
      this.store.toggleDeviceToolbar();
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
    const isAndroidBlockingSpace =
      isMobile && this.store.mobileActiveSpace === 'blocking';
    const activeTab = this.store.activeTab;
    const internalKind = isAndroidBlockingSpace
      ? 'blocking'
      : parseInternalPage(activeTab.url);
    const hasClickAway =
      this.store.sitePopoverOpen ||
      this.store.appMenuOpen ||
      this.store.tabContextMenu !== null ||
      this.store.navHistoryPopover !== null ||
      this.store.openBookmarkBarFolder !== null ||
      (this.store.omniboxFocused && this.store.omniboxSuggestions.length > 0);

    const showDockedDevtools =
      !isMobile &&
      activeTab.devtoolsOpen &&
      internalKind === null &&
      activeTab.blockedUrl === null &&
      activeTab.networkError === null &&
      activeTab.sslErrorHost === null;

    const showDeviceEmulation =
      showDockedDevtools && this.store.deviceToolbarOpen;
    const availW = Math.max(240, this.viewportBox.width - 48);
    const availH = Math.max(200, this.viewportBox.height - 56);
    const fitScale = Math.min(
      1,
      availW / Math.max(1, this.store.deviceWidth),
      availH / Math.max(1, this.store.deviceHeight),
    );
    const deviceScale =
      this.store.deviceZoom === 'fit'
        ? Number(Math.max(0.25, fitScale).toFixed(3))
        : this.store.deviceZoom;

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
        @drop=${async (e: DragEvent) => {
          if (this.store.draggingTabId) return;
          e.preventDefault();
          const dt = e.dataTransfer;
          if (!dt) return;
          const rawTab = dt.getData('application/x-dorabora-tab');
          if (rawTab) {
            try {
              const parsed = JSON.parse(rawTab);
              if (
                parsed?.sourceWindowToken &&
                parsed.sourceWindowToken !== this.store.windowToken &&
                parsed.tabId
              ) {
                await this.store.acceptDroppedTab(parsed);
                return;
              }
            } catch {}
          }
          const file = dt.files?.[0] as (File & {path?: string}) | undefined;
          if (file?.path) {
            const encoded = encodeURI(`file://${file.path}`);
            void this.store.openTab(encoded, true);
            return;
          }
          const droppedText = (
            dt.getData('text/uri-list') || dt.getData('text/plain')
          ).trim();
          const firstUrl = droppedText ? droppedText.split('\n')[0].trim() : '';
          const claimed = await this.store.bridge.claimDraggedTab(firstUrl);
          if (claimed && claimed.sourceWindowToken !== this.store.windowToken) {
            await this.store.acceptDroppedTab(claimed);
            return;
          }
          if (firstUrl) {
            void this.store.openTab(firstUrl, true);
          }
        }}
      >
        ${this.store.hostInfo.chromeExtension
          ? nothing
          : html`
              ${isMobile
                ? html`<div class="android-status-spacer"></div>`
                : renderDesktopTabStrip(this.store)}
              ${isAndroidBlockingSpace
                ? nothing
                : renderChromeToolbar(this.store)}
              ${!isMobile ? renderBookmarksBar(this.store) : nothing}
            `}

        <div class="cr-workspace">
          <div class="cr-main-col">
            ${showDeviceEmulation
              ? html`
                  <div
                    class="cr-device-toolbar"
                    role="toolbar"
                    aria-label="Device emulation toolbar"
                  >
                    <select
                      class="cr-device-select"
                      aria-label="Emulated device"
                      .value=${this.store.devicePresetId}
                      @change=${(e: Event) =>
                        this.store.selectDevicePreset(
                          (e.target as HTMLSelectElement).value,
                        )}
                    >
                      ${CHROME_DEVICE_PRESETS.map(
                        (p) =>
                          html`<option
                            value=${p.id}
                            ?selected=${p.id === this.store.devicePresetId}
                          >
                            ${p.label}
                          </option>`,
                      )}
                    </select>

                    <div class="cr-device-dims">
                      <input
                        type="number"
                        class="cr-device-dim-input"
                        min="200"
                        max="3840"
                        aria-label="Viewport width"
                        .value=${String(this.store.deviceWidth)}
                        @change=${(e: Event) =>
                          this.store.setDeviceDimensions(
                            Number((e.target as HTMLInputElement).value),
                            this.store.deviceHeight,
                            true,
                          )}
                      />
                      <span class="cr-device-mul">×</span>
                      <input
                        type="number"
                        class="cr-device-dim-input"
                        min="200"
                        max="3840"
                        aria-label="Viewport height"
                        .value=${String(this.store.deviceHeight)}
                        @change=${(e: Event) =>
                          this.store.setDeviceDimensions(
                            this.store.deviceWidth,
                            Number((e.target as HTMLInputElement).value),
                            true,
                          )}
                      />
                    </div>

                    <select
                      class="cr-device-select compact"
                      aria-label="Viewport zoom"
                      .value=${String(this.store.deviceZoom)}
                      @change=${(e: Event) => {
                        const raw = (e.target as HTMLSelectElement).value;
                        this.store.setDeviceZoom(
                          raw === 'fit' ? 'fit' : Number(raw),
                        );
                      }}
                    >
                      <option
                        value="fit"
                        ?selected=${this.store.deviceZoom === 'fit'}
                      >
                        Fit (${Math.round(deviceScale * 100)}%)
                      </option>
                      <option
                        value="0.5"
                        ?selected=${this.store.deviceZoom === 0.5}
                      >
                        50%
                      </option>
                      <option
                        value="0.75"
                        ?selected=${this.store.deviceZoom === 0.75}
                      >
                        75%
                      </option>
                      <option
                        value="1"
                        ?selected=${this.store.deviceZoom === 1}
                      >
                        100%
                      </option>
                      <option
                        value="1.25"
                        ?selected=${this.store.deviceZoom === 1.25}
                      >
                        125%
                      </option>
                    </select>

                    <button
                      type="button"
                      class="cr-devtools-icon-btn"
                      title="Rotate viewport"
                      aria-label="Rotate viewport"
                      @click=${() => this.store.rotateDevice()}
                    >
                      ${CHROME_ICONS.rotate}
                    </button>
                  </div>
                `
              : nothing}

            <div
              class="cr-viewport ${showDeviceEmulation
                ? 'is-device-emulated'
                : ''}"
              style=${showDeviceEmulation
                ? `--dev-w:${this.store.deviceWidth}px;--dev-h:${this.store.deviceHeight}px;--dev-scale:${deviceScale}`
                : ''}
            >
              <div class="cr-device-stage">
                <div class="cr-webview-layer"></div>
                ${showDeviceEmulation
                  ? html`
                      <div
                        class="cr-dev-resize-handle right"
                        title="Drag to resize width"
                        @pointerdown=${(e: PointerEvent) =>
                          this.startResponsiveDrag(e, 'x', deviceScale)}
                      ></div>
                      <div
                        class="cr-dev-resize-handle bottom"
                        title="Drag to resize height"
                        @pointerdown=${(e: PointerEvent) =>
                          this.startResponsiveDrag(e, 'y', deviceScale)}
                      ></div>
                      <div
                        class="cr-dev-resize-handle corner"
                        title="Drag to resize width and height"
                        @pointerdown=${(e: PointerEvent) =>
                          this.startResponsiveDrag(e, 'xy', deviceScale)}
                      ></div>
                    `
                  : nothing}
              </div>

              ${isAndroidBlockingSpace
                ? renderBlockingPage(this.store)
                : activeTab.blockedUrl !== null
                  ? renderBlockedPage(this.store, activeTab.blockedUrl)
                : activeTab.sslErrorHost !== null
                  ? renderSslWarningPage(this.store, activeTab)
                  : activeTab.networkError !== null
                    ? renderNetworkErrorPage(this.store, activeTab)
                    : internalKind === 'newtab'
                      ? renderNewTabPage(this.store)
                      : internalKind === 'blocking'
                        ? renderBlockingPage(this.store)
                        : internalKind === 'activity'
                          ? renderActivityPage(this.store)
                          : internalKind === 'bookmarks'
                          ? renderBookmarksPage(this.store)
                          : internalKind === 'history'
                            ? renderHistoryPage(this.store)
                            : internalKind === 'downloads'
                              ? renderDownloadsPage(this.store)
                              : internalKind === 'settings'
                                ? renderSettingsPage(this.store)
                                : nothing}

              ${renderFindBar(this.store)}

              ${this.store.hoverUrl && internalKind === null
                ? html`<div class="cr-hover-url">${this.store.hoverUrl}</div>`
                : nothing}
            </div>
          </div>

          ${showDockedDevtools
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
                    <div style="display:flex;align-items:center;gap:6px">
                      <button
                        type="button"
                        class="cr-devtools-icon-btn ${this.store
                          .deviceToolbarOpen
                          ? 'active'
                          : ''}"
                        title="Toggle device toolbar (Ctrl+Shift+M)"
                        aria-label="Toggle device toolbar"
                        @click=${() => this.store.toggleDeviceToolbar()}
                      >
                        ${CHROME_ICONS.devices}
                      </button>
                      <span class="cr-devtools-title">Developer Tools</span>
                    </div>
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

        ${this.resizingDevtools || this.resizingResponsive
          ? html`<div class="cr-drag-shield"></div>`
          : nothing}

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
        ${renderOnboardingGate(this.store)}
        ${this.renderFloatingNav(
          isMobile,
          Boolean(this.store.hostInfo.chromeExtension),
          internalKind,
        )}

        ${this.store.toastMessage
          ? html`<div class="cr-toast">${this.store.toastMessage}</div>`
          : nothing}
      </div>
    `;
  }
}

/**
 * @fileoverview Root `<dorabora-app>` Lit Web Component orchestrating the Google
 * Chrome Material 3 browser shell (Android GeckoView overlay + PC Pure Chromium
 * internal pages), Safari-style auto-hide floating navigation pill, and keyboard
 * shortcuts.
 */

import {html, LitElement, nothing, type TemplateResult} from 'lit';
import {customElement} from 'lit/decorators.js';

import {createHostBridge} from '../bridge/host_bridge.ts';
import {CHROME_ICONS} from '../icons/chrome_icons.ts';
import {StoreController} from '../state/store_controller.ts';
import {
  BOOKMARKS_URL,
  DOWNLOADS_URL,
  HISTORY_URL,
  isNavigableWebUrl,
  NEW_TAB_URL,
  parseInternalPage,
} from '../utils/url.ts';
import {renderActivityPage} from './dorabora-activity-page.ts';
import {
  renderAppMenu,
  renderChromeToolbar,
  renderFindBar,
  renderMobileTabGrid,
  renderNavHistoryPopover,
} from './dorabora-chrome-bars.ts';
import {renderModalDialog} from './dorabora-dialogs.ts';
import {
  renderBlockedPage,
  renderNetworkErrorPage,
  renderNewTabPage,
  renderSslWarningPage,
} from './dorabora-new-tab.ts';
import {renderOnboardingGate} from './dorabora-onboarding-gate.ts';
import {
  renderBlockingPage,
  renderBookmarksPage,
  renderDownloadsPage,
  renderHistoryPage,
} from './dorabora-pages.ts';
import {renderSettingsPage} from './dorabora-settings-page.ts';
import {renderSitePopover} from './dorabora-site-popover.ts';

@customElement('dorabora-app')
export class DoraboraAppElement extends LitElement {
  private readonly store = new StoreController(createHostBridge());
  private unsubscribeStore: (() => void) | null = null;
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
    window.removeEventListener('hashchange', this.handleHashChange);
    if (window.__doraboraSwitchSpace) {
      window.__doraboraSwitchSpace = undefined;
    }
    this.unsubscribeStore?.();
    this.store.dispose();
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
    isChromeExt: boolean,
    internalKind: ReturnType<typeof parseInternalPage>,
  ): TemplateResult | typeof nothing {
    // Android renders its unclipped 120Hz native Material 3 floating pill in BrowserActivity.kt.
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

  private readonly handleGlobalMouseUp = (e: MouseEvent): void => {
    if (this.store.hostInfo.chromeExtension) return;
    if (e.button === 3) {
      e.preventDefault();
      this.store.goBack();
    } else if (e.button === 4) {
      e.preventDefault();
      this.store.goForward();
    }
  };

  private readonly handleGlobalKeyDown = (e: KeyboardEvent): void => {
    if (this.store.onboardingGateStep !== null) {
      return;
    }
    if (e.key === 'Escape') {
      if (this.store.dialog.kind !== 'none') {
        this.store.closeDialog();
      } else if (
        this.store.sitePopoverOpen ||
        this.store.appMenuOpen ||
        this.store.navHistoryPopover !== null
      ) {
        this.store.closeTransientMenus();
      } else if (this.store.findBarOpen) {
        this.store.closeFindBar();
      }
      return;
    }
    if (this.store.hostInfo.chromeExtension) {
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
    } else if (ctrl && !e.shiftKey && keyLower === 'w') {
      e.preventDefault();
      this.store.closeTab(this.store.activeTabId);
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
    }
  };

  override render(): TemplateResult {
    const isMobile = this.store.hostInfo.platform === 'android';
    const isChromeExt = Boolean(this.store.hostInfo.chromeExtension);
    const isAndroidBlockingSpace =
      isMobile && this.store.mobileActiveSpace === 'blocking';
    const activeTab = this.store.activeTab;
    const internalKind = isAndroidBlockingSpace
      ? 'blocking'
      : parseInternalPage(activeTab.url);
    const hasClickAway =
      this.store.sitePopoverOpen ||
      this.store.appMenuOpen ||
      this.store.navHistoryPopover !== null ||
      (this.store.omniboxFocused && this.store.omniboxSuggestions.length > 0);

    return html`
      <div
        class="chrome-shell ${isMobile ? 'is-mobile' : 'is-desktop'} ${this
          .store.htmlFullscreen
          ? 'is-html-fullscreen'
          : ''}"
      >
        ${isChromeExt
          ? nothing
          : html`
              <div class="android-status-spacer"></div>
              ${isAndroidBlockingSpace
                ? nothing
                : renderChromeToolbar(this.store)}
            `}

        <div class="cr-workspace">
          <div class="cr-main-col">
            <div class="cr-viewport">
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
            </div>
          </div>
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
        ${renderNavHistoryPopover(this.store)}
        ${renderMobileTabGrid(this.store)}
        ${renderModalDialog(this.store)}
        ${renderOnboardingGate(this.store)}
        ${this.renderFloatingNav(isChromeExt, internalKind)}

        ${this.store.toastMessage
          ? html`<div class="cr-toast">${this.store.toastMessage}</div>`
          : nothing}
      </div>
    `;
  }
}

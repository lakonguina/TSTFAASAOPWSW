/**
 * Injects the Material 3 Floating Navigation Pill in the bottom-right corner
 * of every web page at `document_start` (instant mount, zero late pop-in),
 * with Safari-style smooth hide on downward scroll and immediate reveal on
 * upward scroll (always visible by default).
 */
(() => {
  if (window.top !== window) return;

  const HOST_ID = 'dorabora-m3-floating-nav-host';
  if (document.getElementById(HOST_ID)) return;

  const fontUrl = chrome.runtime.getURL('ui/fonts/inter_var.ttf');

  const ensureFontFace = () => {
    if (document.getElementById('dorabora-inter-font')) return;
    const f = document.createElement('style');
    f.id = 'dorabora-inter-font';
    f.textContent = `@font-face { font-family: 'DoraboraInter'; src: url('${fontUrl}') format('truetype'); font-weight: 100 900; font-display: swap; }`;
    (document.head || document.documentElement)?.appendChild(f);
  };

  const host = document.createElement('div');
  host.id = HOST_ID;
  host.style.cssText =
    'all: initial !important; position: fixed !important; bottom: 12px !important; right: 16px !important; z-index: 2147483647 !important; pointer-events: none !important;';

  const shadow = host.attachShadow({ mode: 'closed' });

  const style = document.createElement('style');
  style.textContent = `
    :host {
      all: initial;
      --card-bg: #ffffff;
      --border: #e0d1ca;
      --text-primary: #221815;
      --text-secondary: #57453e;
      --primary: #9c4327;
      --primary-tonal: #ffdbd0;
      --on-primary-tonal: #390c00;
      --icon-hover: rgba(20, 44, 32, 0.08);
      font-family: 'DoraboraInter', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    :host([data-scheme="dark"]) {
      --card-bg: #2c2421;
      --border: #473b36;
      --text-primary: #f1dfd9;
      --text-secondary: #d5c2bc;
      --primary: #ffb59e;
      --primary-tonal: #733421;
      --on-primary-tonal: #ffdbd0;
      --icon-hover: rgba(225, 232, 228, 0.08);
    }
    .pill {
      box-sizing: border-box;
      display: inline-flex;
      align-items: center;
      gap: 3px;
      padding: 4px;
      border-radius: 9999px;
      background: var(--card-bg);
      border: 1px solid var(--border);
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.22), 0 1px 3px rgba(0, 0, 0, 0.14);
      font-family: 'DoraboraInter', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
      pointer-events: auto;
      transform: translateY(0);
      opacity: 1;
      transition:
        transform 210ms cubic-bezier(0.2, 0, 0, 1),
        opacity 170ms ease;
      will-change: transform, opacity;
    }
    .pill.is-scroll-hidden:not(:focus-within) {
      transform: translateY(calc(100% + 24px));
      opacity: 0;
      pointer-events: none;
    }
    .pill[hidden] {
      display: none;
    }
    button {
      all: unset;
      box-sizing: border-box;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      min-height: 36px;
      min-width: 36px;
      padding: 0 13px;
      border-radius: 9999px;
      font-family: 'DoraboraInter', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
      font-size: 12.5px;
      line-height: 1;
      font-weight: 500;
      color: var(--text-secondary);
      cursor: pointer;
      white-space: nowrap;
      user-select: none;
      transition: background 140ms ease, color 140ms ease;
    }
    button:hover {
      background: var(--icon-hover);
      color: var(--text-primary);
    }
    button:focus-visible {
      outline: 2px solid var(--primary);
      outline-offset: 2px;
    }
    button[aria-current="page"] {
      background: var(--primary-tonal);
      color: var(--on-primary-tonal);
      font-weight: 600;
    }
    svg {
      width: 16px;
      height: 16px;
      fill: currentColor;
      flex-shrink: 0;
    }
    @media (prefers-reduced-motion: reduce) {
      .pill,
      button {
        transition: none;
      }
    }
  `;

  const nav = document.createElement('nav');
  nav.className = 'pill';
  nav.setAttribute('aria-label', 'Primary');

  const makeButton = (label, svgPath, active, onClick) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    if (active) btn.setAttribute('aria-current', 'page');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', svgPath);
    svg.appendChild(path);
    const span = document.createElement('span');
    span.textContent = label;
    btn.append(svg, span);
    btn.addEventListener('click', onClick);
    return btn;
  };

  const browserBtn = makeButton(
    'Browser',
    'M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 17.93c-3.95-.49-7-3.85-7-7.93 0-.62.08-1.21.21-1.79L9 15v1c0 1.1.9 2 2 2v1.93zm6.9-2.54c-.26-.81-1-1.39-1.9-1.39h-1v-3c0-.55-.45-1-1-1H8v-2h2c.55 0 1-.45 1-1V7h2c1.1 0 2-.9 2-2v-.41c2.93 1.19 5 4.06 5 7.41 0 2.08-.8 3.97-2.1 5.39z',
    true,
    () => {},
  );

  const blockingBtn = makeButton(
    'Blocking',
    'M12 1L3 5v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V5l-9-4zm0 10.99h7c-.53 4.12-3.28 7.79-7 8.94V12H5V6.3l7-3.11v8.8z',
    false,
    () => {
      chrome.runtime.sendMessage({ type: 'switch_space', space: 'blocking' }).catch(() => {});
    },
  );

  nav.append(browserBtn, blockingBtn);
  shadow.append(style, nav);

  const applyScheme = (scheme) => {
    const resolved =
      scheme === 'dark' || scheme === 'light'
        ? scheme
        : window.matchMedia('(prefers-color-scheme: dark)').matches
          ? 'dark'
          : 'light';
    host.setAttribute('data-scheme', resolved);
  };

  applyScheme(null);
  chrome.storage.local
    .get('resolvedScheme')
    .then(({ resolvedScheme }) => applyScheme(resolvedScheme))
    .catch(() => {});
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && changes.resolvedScheme) {
      applyScheme(changes.resolvedScheme.newValue);
    }
  });
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    chrome.storage.local
      .get('resolvedScheme')
      .then(({ resolvedScheme }) => applyScheme(resolvedScheme))
      .catch(() => applyScheme(null));
  });

  // Safari-style scroll-direction visibility: always visible by default and near top,
  // hides smoothly on downward scroll, reappears immediately on upward scroll.
  let scrollHidden = false;
  let downAcc = 0;
  let upAcc = 0;
  const lastYByTarget = new WeakMap();

  const setScrollHidden = (hidden) => {
    if (scrollHidden === hidden) return;
    scrollHidden = hidden;
    nav.classList.toggle('is-scroll-hidden', hidden);
  };

  const handleScroll = (ev) => {
    const target = ev.target;
    let rawY = 0;
    let maxScroll = 0;
    let keyObj = document;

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
      // Ignore small nested scrollers (dropdowns, code blocks, chat inputs).
      if (target.clientHeight < window.innerHeight * 0.45) return;
      rawY = target.scrollTop;
      maxScroll = Math.max(0, target.scrollHeight - target.clientHeight);
      keyObj = target;
    } else {
      return;
    }

    if (maxScroll <= 32) {
      downAcc = 0;
      upAcc = 0;
      setScrollHidden(false);
      return;
    }

    const y = Math.max(0, Math.min(rawY, maxScroll));
    const prevY = lastYByTarget.get(keyObj);
    lastYByTarget.set(keyObj, y);
    if (prevY === undefined) return;

    const dy = y - prevY;
    if (dy === 0) return;

    if (y <= 24) {
      downAcc = 0;
      upAcc = 0;
      setScrollHidden(false);
      return;
    }

    if (dy > 0) {
      downAcc += dy;
      upAcc = 0;
      if (y > 44 && downAcc >= 20) {
        setScrollHidden(true);
      }
    } else {
      upAcc += -dy;
      downAcc = 0;
      if (upAcc >= 10) {
        setScrollHidden(false);
      }
    }
  };

  window.addEventListener('scroll', handleScroll, { capture: true, passive: true });
  window.addEventListener('pageshow', () => {
    downAcc = 0;
    upAcc = 0;
    setScrollHidden(false);
  });

  const mount = () => {
    if (!document.documentElement) return;
    ensureFontFace();
    if (!document.getElementById(HOST_ID)) {
      document.documentElement.appendChild(host);
    }
  };

  mount();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  }

  const syncFullscreen = () => {
    nav.hidden = Boolean(document.fullscreenElement);
  };
  document.addEventListener('fullscreenchange', syncFullscreen);
  syncFullscreen();
})();

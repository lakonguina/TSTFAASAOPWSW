/**
 * @fileoverview Toggles `:root[data-tst-ttforyou="1"]` so the CSP-immune
 * `hide.css` hides TikTok's For You feed on `/` and `/foryou`.
 */
(() => {
  'use strict';

  const ATTR = 'data-tst-ttforyou';

  function onTarget() {
    const path = (location.pathname || '/').replace(/\/+$/, '') || '/';
    return path === '/' || path === '/foryou' || path.startsWith('/foryou/');
  }

  function apply() {
    const root = document.documentElement;
    if (!root) {
      return;
    }
    if (onTarget()) {
      if (root.getAttribute(ATTR) !== '1') {
        root.setAttribute(ATTR, '1');
      }
    } else if (root.hasAttribute(ATTR)) {
      root.removeAttribute(ATTR);
    }
  }

  apply();
  if (document.documentElement) {
    new MutationObserver(apply).observe(document.documentElement, {
      attributes: true,
      attributeFilter: [ATTR],
      childList: true,
      subtree: true,
    });
  }
  window.addEventListener('popstate', apply);
  window.addEventListener('hashchange', apply);
  document.addEventListener('DOMContentLoaded', apply);
  setInterval(apply, 400);
})();

/**
 * @fileoverview Toggles `:root[data-tst-home="1"]` so the CSP-immune `hide.css`
 * hides the X/Twitter home feed only on `/home` or `/`, leaving profiles,
 * threads, search, and DMs readable in any language.
 */
(() => {
  'use strict';

  const ATTR = 'data-tst-home';

  function onTarget() {
    const path = (location.pathname || '/').replace(/\/+$/, '') || '/';
    return path === '/home' || path === '/';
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

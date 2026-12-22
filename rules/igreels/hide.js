/**
 * @fileoverview Toggles `:root[data-tst-igreels="1"]` so the CSP-immune
 * `hide.css` blanks Instagram Reels on `/reels`.
 */
(() => {
  'use strict';

  const ATTR = 'data-tst-igreels';

  function onTarget() {
    const path = location.pathname || '/';
    return path === '/reels' || path.startsWith('/reels/');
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

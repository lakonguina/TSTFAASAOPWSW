/**
 * @fileoverview Toggles `:root[data-tst-igexplore="1"]` so the CSP-immune
 * `hide.css` blanks Instagram Explore on `/explore`.
 */
(() => {
  'use strict';

  const ATTR = 'data-tst-igexplore';

  function onTarget() {
    const path = location.pathname || '/';
    return path === '/explore' || path.startsWith('/explore/');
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

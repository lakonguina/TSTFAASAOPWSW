/**
 * @fileoverview Toggles `:root[data-tst-rdfeed="1"]` so the CSP-immune
 * `hide.css` hides Reddit's home, `r/popular`, and `r/all` feeds while keeping
 * individual subreddits and posts readable.
 */
(() => {
  'use strict';

  const ATTR = 'data-tst-rdfeed';

  function onTarget() {
    const path = (location.pathname || '/').replace(/\/+$/, '') || '/';
    return (
      path === '/' ||
      /^\/(best|hot|new|top|rising)\b/.test(path) ||
      path === '/r/popular' ||
      path.startsWith('/r/popular/') ||
      path === '/r/all' ||
      path.startsWith('/r/all/')
    );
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

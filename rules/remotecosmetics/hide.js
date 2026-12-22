/**
 * @fileoverview Fetches curated remote cosmetic rules from `cosmetics.json` and
 * applies them via CSP-immune `adoptedStyleSheets` (with a `<style>` fallback),
 * re-evaluating on SPA route transitions.
 */
(() => {
  'use strict';

  const SRC =
      'https://raw.githubusercontent.com/lakonguina/TSTFAASAOPWSW/main/cosmetics.json';
  const CACHE_KEY = '__forcelist_cosmetics_v1';

  let activeRules = null;
  let lastPath = null;
  let adoptedSheet = null;

  function hostMatches(pageHost, ruleHost) {
    return pageHost === ruleHost || pageHost.endsWith('.' + ruleHost);
  }

  function cssFor(rules) {
    const host = location.hostname.replace(/^www\./, '');
    const path = location.pathname || '/';
    const out = [];
    for (const rule of rules) {
      if (!rule || !rule.host || !hostMatches(host, rule.host)) {
        continue;
      }
      if (rule.path && !path.startsWith(rule.path)) {
        continue;
      }
      if (rule.css) {
        out.push(rule.css);
      } else if (rule.selectors && rule.selectors.length > 0) {
        out.push(`${rule.selectors.join(',')}{display:none!important}`);
      }
    }
    return out.join('\n');
  }

  function applyCss(css) {
    try {
      if (
        typeof CSSStyleSheet !== 'undefined' &&
        'adoptedStyleSheets' in document
      ) {
        if (!adoptedSheet) {
          adoptedSheet = new CSSStyleSheet();
          document.adoptedStyleSheets =
              document.adoptedStyleSheets.concat([adoptedSheet]);
        }
        adoptedSheet.replaceSync(css);
        return;
      }
    } catch {
      // Fall back to a <style> tag when constructable stylesheets are blocked.
    }

    let existing = document.querySelector('style[data-forcelist="remote"]');
    if (!css) {
      if (existing) {
        existing.remove();
      }
      return;
    }
    if (!existing) {
      existing = document.createElement('style');
      existing.setAttribute('data-forcelist', 'remote');
      (document.head || document.documentElement).appendChild(existing);
    }
    existing.textContent = css;
  }

  function syncPath() {
    if (!activeRules) {
      return;
    }
    const path = location.pathname || '/';
    if (path === lastPath) {
      return;
    }
    lastPath = path;
    applyCss(cssFor(activeRules));
  }

  function loadText(text) {
    try {
      activeRules = (JSON.parse(text) || {}).rules || [];
    } catch {
      return;
    }
    lastPath = null;
    syncPath();
    window.addEventListener('popstate', syncPath);
    window.addEventListener('hashchange', syncPath);
    setInterval(syncPath, 500);
  }

  let cached = null;
  try {
    cached = sessionStorage.getItem(CACHE_KEY);
  } catch {
    cached = null;
  }
  if (cached) {
    loadText(cached);
    return;
  }

  fetch(SRC, {cache: 'force-cache'})
      .then((res) => (res.ok ? res.text() : null))
      .then((text) => {
        if (!text) {
          return;
        }
        try {
          sessionStorage.setItem(CACHE_KEY, text);
        } catch {
          // Ignore storage quota errors in private/restricted tabs.
        }
        loadText(text);
      })
      .catch(() => {});
})();

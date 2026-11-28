// Remote cosmetic rules: fetch a curated cosmetics.json from GitHub and hide the matching
// elements, so new site rules ship without an app release. All-urls, document_start. No
// app<->extension messaging (GeckoView Android does not support it): this content script does
// everything itself. The extension's host permission for raw.githubusercontent.com lets the
// content script fetch cross-origin.
//
// cosmetics.json shape:
//   { "version": 1, "rules": [
//       { "host": "x.com", "path": "/explore", "selectors": ["main"] },
//       { "host": "youtube.com", "css": "ytd-rich-shelf-renderer[is-shorts]{display:none!important}" }
//   ]}
// host matches the page host or any subdomain; path (optional) is a prefix; a rule provides
// either `selectors` (joined into a display:none rule) or raw `css`.
(function () {
  "use strict";
  var SRC = "https://raw.githubusercontent.com/lakonguina/TSTFAASAOPWSW/main/cosmetics.json";
  var CACHE_KEY = "__forcelist_cosmetics_v1";

  function hostMatches(pageHost, ruleHost) {
    return pageHost === ruleHost || pageHost.endsWith("." + ruleHost);
  }

  function cssFor(rules) {
    var host = location.hostname.replace(/^www\./, "");
    var path = location.pathname || "/";
    var out = [];
    for (var i = 0; i < rules.length; i++) {
      var r = rules[i];
      if (!r || !r.host || !hostMatches(host, r.host)) continue;
      if (r.path && path.indexOf(r.path) !== 0) continue;
      if (r.css) out.push(r.css);
      else if (r.selectors && r.selectors.length) out.push(r.selectors.join(",") + "{display:none!important}");
    }
    return out.join("\n");
  }

  function apply(text) {
    var rules;
    try { rules = (JSON.parse(text) || {}).rules || []; } catch (e) { return; }
    var css = cssFor(rules);
    if (!css) return;
    var style = document.createElement("style");
    style.setAttribute("data-forcelist", "remote");
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  }

  // Reuse the per-tab cached copy across SPA navigations; otherwise fetch (HTTP cache still
  // applies across tabs, keeping this cheap).
  var cached = null;
  try { cached = sessionStorage.getItem(CACHE_KEY); } catch (e) {}
  if (cached) { apply(cached); return; }

  fetch(SRC, { cache: "force-cache" })
    .then(function (res) { return res.ok ? res.text() : null; })
    .then(function (text) {
      if (!text) return;
      try { sessionStorage.setItem(CACHE_KEY, text); } catch (e) {}
      apply(text);
    })
    .catch(function () {});
})();

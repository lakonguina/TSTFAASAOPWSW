//! Shared `document_start` cosmetic CSS/JS injection script builder for Chromium engines
//! (Android `WebView` via `WebViewCompat.addDocumentStartJavaScript` and Desktop Electron
//! `WebContentsView` preload).

use std::collections::BTreeSet;

use crate::catalog::element_catalog;

fn bundled_rule_payloads(ext_id: &str) -> (Option<&'static str>, Option<&'static str>) {
    match ext_id {
        "feedx" => (
            Some(include_str!("../../rules/feedx/hide.css")),
            Some(include_str!("../../rules/feedx/hide.js")),
        ),
        "sidebarx" => (Some(include_str!("../../rules/sidebarx/hide.css")), None),
        "xexplore" => (
            Some(include_str!("../../rules/xexplore/hide.css")),
            Some(include_str!("../../rules/xexplore/hide.js")),
        ),
        "ytfeed" => (Some(include_str!("../../rules/ytfeed/hide.css")), None),
        "ytthumbs" => (Some(include_str!("../../rules/ytthumbs/hide.css")), None),
        "ytshorts" => (Some(include_str!("../../rules/ytshorts/hide.css")), None),
        "ytcomments" => (Some(include_str!("../../rules/ytcomments/hide.css")), None),
        "ytrelated" => (Some(include_str!("../../rules/ytrelated/hide.css")), None),
        "rdfeed" => (
            Some(include_str!("../../rules/rdfeed/hide.css")),
            Some(include_str!("../../rules/rdfeed/hide.js")),
        ),
        "igfeed" => (
            Some(include_str!("../../rules/igfeed/hide.css")),
            Some(include_str!("../../rules/igfeed/hide.js")),
        ),
        "igexplore" => (
            Some(include_str!("../../rules/igexplore/hide.css")),
            Some(include_str!("../../rules/igexplore/hide.js")),
        ),
        "igreels" => (
            Some(include_str!("../../rules/igreels/hide.css")),
            Some(include_str!("../../rules/igreels/hide.js")),
        ),
        "ttforyou" => (
            Some(include_str!("../../rules/ttforyou/hide.css")),
            Some(include_str!("../../rules/ttforyou/hide.js")),
        ),
        "fbfeed" => (Some(include_str!("../../rules/fbfeed/hide.css")), None),
        "fbmarket" => (Some(include_str!("../../rules/fbmarket/hide.css")), None),
        _ => (None, None),
    }
}

const REMOTE_COSMETICS_JS: &str = include_str!("../../rules/remotecosmetics/hide.js");

/// Builds a self-contained JavaScript snippet to inject at `document_start` in Chromium.
/// Active per-site CSS/JS rules and optional remote `cosmetics.json` rules are gated by
/// hostname and applied via `adoptedStyleSheets` (with `<style>` fallback) before first paint.
pub fn build_cosmetic_script(
    enabled_elements: &BTreeSet<String>,
    remote_cosmetics_enabled: bool,
) -> String {
    if enabled_elements.is_empty() && !remote_cosmetics_enabled {
        return String::new();
    }

    let mut out = String::from(
        "(function(){\n\
         if (window.__doraboraCosmeticsApplied) return;\n\
         window.__doraboraCosmeticsApplied = true;\n\
         const __doraboraHost = (location.hostname || '').toLowerCase().replace(/\\.+$/, '');\n\
         function __doraboraMatch(site) {\n\
           if (__doraboraHost === site || __doraboraHost.endsWith('.' + site)) return true;\n\
           if (site === 'x.com' && (__doraboraHost === 'twitter.com' || __doraboraHost.endsWith('.twitter.com'))) return true;\n\
           return false;\n\
         }\n\
         function __doraboraInjectCss(id, css) {\n\
           try {\n\
             if (typeof CSSStyleSheet !== 'undefined' && 'adoptedStyleSheets' in document) {\n\
               const sheet = new CSSStyleSheet();\n\
               sheet.replaceSync(css);\n\
               document.adoptedStyleSheets = document.adoptedStyleSheets.concat([sheet]);\n\
               return;\n\
             }\n\
           } catch (_) {}\n\
           const attach = function() {\n\
             let el = document.getElementById(id);\n\
             if (!el) {\n\
               el = document.createElement('style');\n\
               el.id = id;\n\
               el.textContent = css;\n\
               (document.head || document.documentElement).appendChild(el);\n\
             }\n\
           };\n\
           if (document.head || document.documentElement) attach();\n\
           else document.addEventListener('DOMContentLoaded', attach, { once: true });\n\
         }\n",
    );

    for rule in element_catalog() {
        if !enabled_elements.contains(&rule.id()) {
            continue;
        }
        let (css_opt, js_opt) = bundled_rule_payloads(&rule.ext_id);
        if css_opt.is_none() && js_opt.is_none() {
            continue;
        }
        let site_json = serde_json::to_string(&rule.site).unwrap_or_else(|_| "\"\"".into());
        if let Some(css) = css_opt {
            let css_json = serde_json::to_string(css).unwrap_or_else(|_| "\"\"".into());
            let style_id = serde_json::to_string(&format!("dorabora-rule-{}", rule.ext_id))
                .unwrap_or_else(|_| "\"dorabora-rule\"".into());
            out.push_str(&format!(
                "if (__doraboraMatch({site_json})) {{ __doraboraInjectCss({style_id}, {css_json}); }}\n"
            ));
        }
        if let Some(js) = js_opt {
            out.push_str(&format!("if (__doraboraMatch({site_json})) {{\n{js}\n}}\n"));
        }
    }

    if remote_cosmetics_enabled {
        out.push_str("\n/* remote cosmetics */\n");
        out.push_str(REMOTE_COSMETICS_JS);
        out.push('\n');
    }

    out.push_str("})();\n");
    out
}

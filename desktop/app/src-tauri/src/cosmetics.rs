//! Builds the document_start injection script from the shared cosmetic rule files
//! (bundled `resources/rules/` in `.deb`/`.AppImage`, or repo `app/src/main/assets/rules` in dev).

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};
use tst_core::element_catalog;

/// Locates the `rules/` directory: bundled resource dir first, then repo paths in dev mode.
pub fn resolve_rules_dir(app: &AppHandle) -> Option<PathBuf> {
    if let Ok(res_dir) = app.path().resource_dir() {
        let bundled = res_dir.join("rules");
        if bundled.is_dir() {
            return Some(bundled);
        }
    }
    let candidates = [
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../rules"),
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../app/src/main/assets/rules"),
    ];
    candidates.into_iter().find(|p| p.is_dir())
}

fn read_rule_payloads(rules_dir: &Path, ext_id: &str) -> (Option<String>, Option<String>) {
    let css = fs::read_to_string(rules_dir.join(ext_id).join("hide.css")).ok();
    let js = fs::read_to_string(rules_dir.join(ext_id).join("hide.js")).ok();
    (css, js)
}

/// Generates a single JS snippet to run at `document_start` in the embedded browser webview.
/// Always installs a top-frame SPA URL observer (`pushState` / `replaceState` / `popstate` /
/// `hashchange`) so path-scoped block rules work on SPA route changes just like Android's
/// `GeckoSession.NavigationDelegate.onLocationChange`, plus active cosmetic rules.
pub fn build_injection_script(
    app: &AppHandle,
    enabled_elements: &BTreeSet<String>,
    remote_cosmetics_enabled: bool,
) -> String {
    let mut out = String::from(
        "(function(){\n\
         if (window === window.top) {\n\
           let __tstLastHref = location.href;\n\
           function __tstNotifySpaUrl() {\n\
             const href = location.href;\n\
             if (!href || href === __tstLastHref) return;\n\
             __tstLastHref = href;\n\
             try {\n\
               const f = document.createElement('iframe');\n\
               f.style.display = 'none';\n\
               f.src = 'https://tst-spa-check.invalid/?u=' + encodeURIComponent(href);\n\
               (document.documentElement || document.body).appendChild(f);\n\
               setTimeout(function(){ try { f.remove(); } catch (_) {} }, 50);\n\
             } catch (_) {}\n\
           }\n\
           const __origPush = history.pushState;\n\
           history.pushState = function() {\n\
             const r = __origPush.apply(this, arguments);\n\
             __tstNotifySpaUrl();\n\
             return r;\n\
           };\n\
           const __origReplace = history.replaceState;\n\
           history.replaceState = function() {\n\
             const r = __origReplace.apply(this, arguments);\n\
             __tstNotifySpaUrl();\n\
             return r;\n\
           };\n\
           window.addEventListener('popstate', __tstNotifySpaUrl, true);\n\
           window.addEventListener('hashchange', __tstNotifySpaUrl, true);\n\
         }\n",
    );

    let Some(rules_dir) = resolve_rules_dir(app) else {
        out.push_str("})();\n");
        return out;
    };

    out.push_str(
        "const __tstHost = (location.hostname || '').toLowerCase();\n\
         function __tstMatch(site) {\n\
           if (__tstHost === site || __tstHost.endsWith('.' + site)) return true;\n\
           if (site === 'x.com' && (__tstHost === 'twitter.com' || __tstHost.endsWith('.twitter.com'))) return true;\n\
           return false;\n\
         }\n\
         function __tstInjectCss(id, css) {\n\
           try {\n\
             if (typeof CSSStyleSheet !== 'undefined' && 'adoptedStyleSheets' in document) {\n\
               const sheet = new CSSStyleSheet();\n\
               sheet.replaceSync(css);\n\
               document.adoptedStyleSheets = document.adoptedStyleSheets.concat([sheet]);\n\
               return;\n\
             }\n\
           } catch (_) {}\n\
           let el = document.getElementById(id);\n\
           if (!el) {\n\
             el = document.createElement('style');\n\
             el.id = id;\n\
             el.textContent = css;\n\
             (document.head || document.documentElement).appendChild(el);\n\
           }\n\
         }\n",
    );

    for rule in element_catalog() {
        if !enabled_elements.contains(&rule.id()) {
            continue;
        }
        let (css_opt, js_opt) = read_rule_payloads(&rules_dir, &rule.ext_id);
        if css_opt.is_none() && js_opt.is_none() {
            continue;
        }
        let site_json = serde_json::to_string(&rule.site).unwrap_or_else(|_| "\"\"".into());
        if let Some(css) = css_opt {
            let css_json = serde_json::to_string(&css).unwrap_or_else(|_| "\"\"".into());
            let style_id = serde_json::to_string(&format!("tst-rule-{}", rule.ext_id))
                .unwrap_or_else(|_| "\"tst-rule\"".into());
            out.push_str(&format!(
                "if (__tstMatch({site_json})) {{ __tstInjectCss({style_id}, {css_json}); }}\n"
            ));
        }
        if let Some(js) = js_opt {
            out.push_str(&format!("if (__tstMatch({site_json})) {{\n{js}\n}}\n"));
        }
    }

    if remote_cosmetics_enabled {
        if let Ok(remote_js) = fs::read_to_string(rules_dir.join("remotecosmetics").join("hide.js"))
        {
            out.push_str("\n/* remote cosmetics */\n");
            out.push_str(&remote_js);
            out.push('\n');
        }
    }

    out.push_str("})();\n");
    out
}

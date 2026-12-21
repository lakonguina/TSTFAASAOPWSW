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
/// Each rule is gated on `location.hostname` matching its `site` (exact or subdomain).
pub fn build_injection_script(
    app: &AppHandle,
    enabled_elements: &BTreeSet<String>,
    remote_cosmetics_enabled: bool,
) -> String {
    let Some(rules_dir) = resolve_rules_dir(app) else {
        return String::new();
    };

    let mut out = String::from(
        "(function(){\n\
         const __tstHost = (location.hostname || '').toLowerCase();\n\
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

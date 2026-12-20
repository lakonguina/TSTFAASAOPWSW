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

fn read_rule_payload(rules_dir: &Path, ext_id: &str) -> Option<(&'static str, String)> {
    let css_path = rules_dir.join(ext_id).join("hide.css");
    if let Ok(css) = fs::read_to_string(&css_path) {
        return Some(("css", css));
    }
    let js_path = rules_dir.join(ext_id).join("hide.js");
    if let Ok(js) = fs::read_to_string(&js_path) {
        return Some(("js", js));
    }
    None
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
         function __tstMatch(site) { return __tstHost === site || __tstHost.endsWith('.' + site); }\n\
         function __tstInjectCss(id, css) {\n\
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
        let Some((kind, content)) = read_rule_payload(&rules_dir, &rule.ext_id) else {
            continue;
        };
        let site_json = serde_json::to_string(&rule.site).unwrap_or_else(|_| "\"\"".into());
        if kind == "css" {
            let css_json = serde_json::to_string(&content).unwrap_or_else(|_| "\"\"".into());
            let style_id = serde_json::to_string(&format!("tst-rule-{}", rule.ext_id))
                .unwrap_or_else(|_| "\"tst-rule\"".into());
            out.push_str(&format!(
                "if (__tstMatch({site_json})) {{ __tstInjectCss({style_id}, {css_json}); }}\n"
            ));
        } else {
            out.push_str(&format!("if (__tstMatch({site_json})) {{\n{content}\n}}\n"));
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

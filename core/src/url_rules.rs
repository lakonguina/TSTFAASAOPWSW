//! Web blocking rules, shared by the DNS firewall and the embedded browser.
//!
//! A pattern is a domain (`x.com`) or a URL (`https://x.com/settings`). DNS filters at
//! the domain level; the browser filters at the path level: blocking `.../settings`
//! refuses `/settings` and its sub-pages, but not `/home`. A pattern with no path (bare
//! domain) blocks the whole domain on both sides.

/// Host of a pattern or URL: without scheme, path, query, fragment or port.
pub fn host(s: &str) -> String {
    let lower = s.trim().to_ascii_lowercase();
    let after_scheme = match lower.split_once("://") {
        Some((_, rest)) => rest,
        None => lower.as_str(),
    };
    let host_part = after_scheme
        .split('/')
        .next()
        .unwrap_or("")
        .split('?')
        .next()
        .unwrap_or("")
        .split('#')
        .next()
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("");
    host_part.to_string()
}

/// Path of a pattern or URL: starts with `/`, or `""` if none.
pub fn path(s: &str) -> String {
    let lower = s.trim().to_ascii_lowercase();
    let after_scheme = match lower.split_once("://") {
        Some((_, rest)) => rest,
        None => lower.as_str(),
    };
    let after_host = after_scheme
        .split('?')
        .next()
        .unwrap_or("")
        .split('#')
        .next()
        .unwrap_or("");
    match after_host.find('/') {
        Some(idx) => after_host[idx..].to_string(),
        None => String::new(),
    }
}

/// DNS: the queried domain is the pattern's host or one of its sub-domains.
pub fn matches_domain(domain: &str, pattern: &str) -> bool {
    let h = host(pattern);
    let d = domain.trim().to_ascii_lowercase();
    if h.is_empty() || d.is_empty() {
        return false;
    }
    if d == h {
        return true;
    }
    d.len() > h.len() && d.ends_with(&h) && d.as_bytes()[d.len() - h.len() - 1] == b'.'
}

/// Browser: same host (or sub-domain) AND path equals the pattern's or a sub-page.
pub fn matches_url(url: &str, pattern: &str) -> bool {
    if !matches_domain(&host(url), pattern) {
        return false;
    }
    let rule_path = path(pattern);
    if rule_path.is_empty() || rule_path == "/" {
        return true;
    }
    let url_path = path(url);
    let url_path = if url_path.is_empty() {
        "/"
    } else {
        url_path.as_str()
    };
    if url_path == rule_path {
        return true;
    }
    url_path.starts_with(&rule_path) && url_path.as_bytes().get(rule_path.len()) == Some(&b'/')
}

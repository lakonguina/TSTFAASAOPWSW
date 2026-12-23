//! Imported domain blocklist parser and O(labels) suffix matcher.

use std::collections::{BTreeSet, HashSet};

const SINK_IPS: &[&str] = &["0.0.0.0", "127.0.0.1", "::1", "::"];

/// Walks a host up its labels (`a.b.c` -> `a.b.c`, `b.c`, `c`) testing each against `set`.
pub fn suffix_match(host: &str, set: &HashSet<String>) -> bool {
    if set.is_empty() || host.is_empty() {
        return false;
    }
    let mut h = host;
    loop {
        if set.contains(h) {
            return true;
        }
        match h.find('.') {
            Some(dot) => h = &h[dot + 1..],
            None => return false,
        }
    }
}

/// Zero-allocation suffix lookup directly over a `BTreeSet<String>`.
pub fn suffix_match_btree(host: &str, set: &BTreeSet<String>) -> bool {
    if set.is_empty() || host.is_empty() {
        return false;
    }
    let mut h = host;
    loop {
        if set.contains(h) {
            return true;
        }
        match h.find('.') {
            Some(dot) => h = &h[dot + 1..],
            None => return false,
        }
    }
}

/// Parses a hosts-file / domain-list blocklist into bare lowercase domains.
/// Handles `0.0.0.0 domain`, `127.0.0.1 domain`, `::1 domain` and bare `domain` lines;
/// drops comments (`#`), blanks and `localhost`. Accepts only entries containing a dot.
pub fn parse_blocklist(text: &str) -> HashSet<String> {
    let mut out = HashSet::new();
    for raw in text.lines() {
        let line = raw.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split_whitespace();
        let first = match parts.next() {
            Some(p) => p,
            None => continue,
        };
        let second = parts.next();
        let domain_raw = if let Some(s) = second {
            if SINK_IPS.contains(&first) {
                s
            } else {
                continue;
            }
        } else {
            first
        };
        let lower = domain_raw.to_ascii_lowercase();
        let domain = lower.strip_prefix("www.").unwrap_or(&lower);
        if domain.contains('.') && domain != "localhost" && !domain.starts_with("0.0.0.0") {
            out.insert(domain.to_string());
        }
    }
    out
}

//! Imported domain blocklist parser and O(labels) suffix matcher.

use std::collections::{BTreeSet, HashSet};

const SINK_IPS: &[&str] = &["0.0.0.0", "127.0.0.1", "::1", "::"];

/// Walks a host up its labels (`a.b.c` -> `a.b.c`, `b.c`, `c`) testing each against `set`.
pub fn suffix_match(host: &str, set: &HashSet<String>) -> bool {
    let clean = host.trim().trim_end_matches('.');
    if set.is_empty() || clean.is_empty() {
        return false;
    }
    let mut h = clean;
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
    let clean = host.trim().trim_end_matches('.');
    if set.is_empty() || clean.is_empty() {
        return false;
    }
    let mut h = clean;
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
/// Handles `0.0.0.0 domain1 domain2`, `127.0.0.1 domain`, `::1 domain` and bare `domain` lines;
/// drops comments (`#`), blanks, and `localhost` entries. Accepts only valid multi-label hosts.
pub fn parse_blocklist(text: &str) -> HashSet<String> {
    let mut out = HashSet::new();
    for raw in text.lines() {
        let line = raw.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split_whitespace();
        let Some(first) = parts.next() else {
            continue;
        };
        let rest: Vec<&str> = parts.collect();
        let candidates: Vec<&str> = if !rest.is_empty() {
            if SINK_IPS.contains(&first) {
                rest
            } else {
                continue;
            }
        } else {
            vec![first]
        };
        for domain_raw in candidates {
            let lower = domain_raw.trim_end_matches('.').to_ascii_lowercase();
            let domain = lower.strip_prefix("www.").unwrap_or(&lower);
            if domain.len() >= 3
                && domain.contains('.')
                && !domain.starts_with('.')
                && domain != "localhost"
                && domain != "localhost.localdomain"
                && !domain.starts_with("0.0.0.0")
                && domain
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
            {
                out.insert(domain.to_string());
            }
        }
    }
    out
}

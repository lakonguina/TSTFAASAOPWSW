package com.tstfaasaopwsw

import com.tstfaasaopwsw.core.matchesDomain as coreMatchesDomain
import com.tstfaasaopwsw.core.matchesUrl as coreMatchesUrl
import com.tstfaasaopwsw.core.urlHost as coreUrlHost
import com.tstfaasaopwsw.core.urlPath as coreUrlPath

/**
 * Web blocking rules, shared by the DNS firewall and the in-house browser.
 *
 * Delegates directly to the shared Rust `tst_core` crate via UniFFI so Android and desktop
 * match URLs and domains identically.
 */
object UrlRules {

    /** Host of a pattern or URL: without scheme, path, query or port. */
    fun host(s: String): String = coreUrlHost(s)

    /** Path of a pattern or URL: starts with '/', or "" if none. */
    fun path(s: String): String = coreUrlPath(s)

    /** DNS: the queried domain is the pattern's host or one of its sub-domains. */
    fun matchesDomain(domain: String, pattern: String): Boolean = coreMatchesDomain(domain, pattern)

    /** Browser: same host (or sub-domain) AND path = the pattern's or a sub-page. */
    fun matchesUrl(url: String, pattern: String): Boolean = coreMatchesUrl(url, pattern)
}

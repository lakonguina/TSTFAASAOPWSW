package com.tstfaasaopwsw

/**
 * User-added web rules: extra patterns the user blocks on top of the built-in whole-site and
 * feed rules. Delegated to the shared Rust core.
 */
fun Store.userRules(): Set<String> = core.snapshot().userRules.toSet()

/** Adds a rule and blocks it right away (tightening = immediate). */
fun Store.addUserRule(pattern: String) = core.addUserRule(pattern)

/** Deletes a rule honouring the reflection delay. */
fun Store.deleteUserRule(pattern: String) = core.deleteUserRule(pattern)

/** Immediate full removal: drops the rule and clears its block and schedule. */
fun Store.removeUserRule(pattern: String) = core.removeUserRule(pattern)

/** Edits a rule's pattern: removes the old one entirely and adds the new, blocked. */
fun Store.renameUserRule(old: String, new: String) = core.renameUserRule(old, new)

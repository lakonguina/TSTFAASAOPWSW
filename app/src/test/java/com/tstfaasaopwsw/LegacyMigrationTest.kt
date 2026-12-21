package com.tstfaasaopwsw

import com.tstfaasaopwsw.core.CoreStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Verifies one-shot migration from legacy SharedPreferences into the shared Rust CoreStore. */
class LegacyMigrationTest {

    @Test
    fun migrates_rules_lists_schedules_imports_pending_and_browser_state() {
        val sp = FakeSharedPreferences()
        val sep = "\u001F"
        val futureMs = System.currentTimeMillis() + 3_600_000L
        sp.edit()
            .putLong("delayMin", 30L)
            .putStringSet("blocked", setOf("com.social.app"))
            .putStringSet("web", setOf("x.com"))
            .putStringSet("elements", setOf("youtube.com|Shorts"))
            .putStringSet("userRules", setOf("x.com/explore"))
            .putBoolean("firewall", true)
            .putStringSet(
                "ruleLists",
                setOf(
                    "default${sep}My rules${sep}1$sep",
                    "l123${sep}Focus${sep}0$sep",
                    "l456${sep}No porn${sep}0${sep}https://example.org/hosts",
                ),
            )
            .putStringSet("ruleMembers", setOf("web:x.com${sep}l123"))
            .putStringSet("listDelay", setOf("l123${sep}60"))
            .putStringSet("windows", setOf("web:x.com${sep}480${sep}1320"))
            .putStringSet("quotas", setOf("web:x.com${sep}15"))
            .putStringSet("pending", setOf("WR${sep}x.com${sep}$futureMs"))
            .putString("imp:l456", "bad.com\nevil.net")
            .putString("bookmarks", "https://example.com${sep}Example")
            .putString("history", "https://example.com\nhttps://news.ycombinator.com")
            .putString("tabsUrls", "https://example.com")
            .putInt("tabCurrent", 0)
            .apply()

        val core = CoreStore.inMemory()
        LegacyMigration.migrateIfNeeded(sp, core)

        val snap = core.snapshot()
        assertEquals(30L, snap.delayMinutes)
        assertTrue("com.social.app" in snap.blockedApps)
        assertTrue("x.com" in snap.blockedWeb)
        assertTrue("youtube.com|Shorts" in snap.enabledElements)
        assertTrue("x.com/explore" in snap.userRules)
        assertTrue(snap.firewallEnabled)
        assertEquals(60L, snap.listDelays["l123"])
        assertEquals(480, snap.windows["web:x.com"]?.startMin)
        assertEquals(1320, snap.windows["web:x.com"]?.endMin)
        assertEquals(15, snap.quotas["web:x.com"])
        assertEquals(futureMs, snap.pendingWebRemovals["x.com"])
        assertTrue(core.isDomainImportBlocked("sub.bad.com"))
        assertEquals(1, snap.bookmarks.size)
        assertEquals("Example", snap.bookmarks.first().title)
        assertEquals(listOf("https://example.com", "https://news.ycombinator.com"), snap.history)
        assertEquals(listOf("https://example.com"), snap.savedTabs)
    }
}

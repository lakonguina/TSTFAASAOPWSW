package com.tstfaasaopwsw

import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Per-list home zone: its fold into [listBlocksFacet] and the effective-blocked sets, plus the
 * fail-closed rule — an unresolved in/out state never loosens, so neither mode opens without
 * proof the phone is on the allowed side. The in/out state is cached data (resolved by the OS
 * proximity alert), so the fold is pure and testable over a fake Store.
 */
class GeoTest {

    private val key = listKey(DEFAULT_LIST_ID)

    // A controlled-but-open web member of the default list: an all-day window makes it a facet
    // without blocking it on its own, so any blocking here comes only from the zone.
    private fun store() = Store.fromPrefs(FakeSharedPreferences())
        .apply { setWindow(ScheduleKeys.web("x.com"), Window(0, 1440)) }

    @Test fun no_zone_does_not_block() {
        val s = store()
        assertFalse(s.zoneBlocksNow(key))
        assertFalse("x.com" in s.effectiveBlockedWeb())
    }

    @Test fun block_inside_blocks_at_home_and_opens_away() {
        val s = store().apply { setZone(key, Zone(48.0, 2.0, 150f, ZoneMode.BLOCK_INSIDE)) }
        s.setInsideZone(key, true)
        assertTrue(s.zoneBlocksNow(key))
        assertTrue("x.com" in s.effectiveBlockedWeb())

        s.setInsideZone(key, false)
        assertFalse(s.zoneBlocksNow(key))
        assertFalse("x.com" in s.effectiveBlockedWeb()) // list opens once you leave home
    }

    @Test fun allow_inside_blocks_away_and_opens_at_home() {
        val s = store().apply { setZone(key, Zone(48.0, 2.0, 150f, ZoneMode.ALLOW_INSIDE)) }
        s.setInsideZone(key, false)
        assertTrue("x.com" in s.effectiveBlockedWeb())

        s.setInsideZone(key, true)
        assertFalse("x.com" in s.effectiveBlockedWeb())
    }

    @Test fun unresolved_state_is_fail_closed_for_both_modes() {
        val block = store().apply { setZone(key, Zone(48.0, 2.0, 150f, ZoneMode.BLOCK_INSIDE)) }
        assertTrue("block-inside with no fix stays closed", block.zoneBlocksNow(key))

        val allow = store().apply { setZone(key, Zone(48.0, 2.0, 150f, ZoneMode.ALLOW_INSIDE)) }
        assertTrue("allow-inside with no fix stays closed", allow.zoneBlocksNow(key))
    }

    @Test fun zone_is_per_list_not_global() {
        val s = store()
        val other = s.createList("Other")
        s.setZone(listKey(other), Zone(48.0, 2.0, 150f, ZoneMode.BLOCK_INSIDE)) // inside → blocking
        // The other list's zone must not touch the default list's member.
        assertFalse(s.zoneBlocksNow(key))
        assertFalse("x.com" in s.effectiveBlockedWeb())
    }

    @Test fun clearing_the_zone_also_clears_cached_state() {
        val s = store().apply { setZone(key, Zone(48.0, 2.0, 150f, ZoneMode.BLOCK_INSIDE)); setInsideZone(key, true) }
        s.setZone(key, null)
        assertFalse(s.zoneBlocksNow(key))
        assertFalse("x.com" in s.effectiveBlockedWeb())
    }

    // --- deferred deletion (loosening -> reflection delay), mirroring list/web removals ---

    @Test fun deleting_a_zone_with_no_delay_is_immediate() {
        val s = store().apply { setZone(key, Zone(48.0, 2.0, 150f, ZoneMode.BLOCK_INSIDE)) }
        s.requestRemoveZone(key)
        assertFalse("x.com" in s.effectiveBlockedWeb())
        assertTrue(s.zoneFor(key) == null)
    }

    @Test fun deleting_a_zone_with_a_delay_defers_and_keeps_blocking() {
        val s = store().apply { setZone(key, Zone(48.0, 2.0, 150f, ZoneMode.BLOCK_INSIDE)) }
        s.requestDelay(20)
        s.requestRemoveZone(key)
        assertTrue("zone still set until it matures", s.zoneFor(key) != null)
        assertTrue("still blocking (fail-closed) until it matures", "x.com" in s.effectiveBlockedWeb())
        assertNotNull(s.pendingZoneRemovalAt(key))
    }

    @Test fun cancelling_a_pending_deletion_is_immediate_and_keeps_the_zone() {
        val s = store().apply { setZone(key, Zone(48.0, 2.0, 150f, ZoneMode.BLOCK_INSIDE)) }
        s.requestDelay(20); s.requestRemoveZone(key)
        s.cancelZoneRemoval(key)
        assertNull(s.pendingZoneRemovalAt(key))
        assertTrue(s.zoneFor(key) != null)
    }

    @Test fun re_setting_a_zone_cancels_its_pending_deletion() {
        val s = store().apply { setZone(key, Zone(48.0, 2.0, 150f, ZoneMode.BLOCK_INSIDE)) }
        s.requestDelay(20); s.requestRemoveZone(key)
        s.setZone(key, Zone(48.0, 2.0, 300f, ZoneMode.BLOCK_INSIDE)) // move/resize
        assertNull(s.pendingZoneRemovalAt(key))
    }
}

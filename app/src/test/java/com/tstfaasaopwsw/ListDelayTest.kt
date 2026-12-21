package com.tstfaasaopwsw

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * Per-list reflection delay: a list's rules loosen on the list's own delay instead of the
 * general one, while changing that delay itself obeys the GENERAL delay.
 */
class ListDelayTest {

    private fun store() = Store.fromPrefs(FakeSharedPreferences())

    @Test fun no_override_inherits_the_general_delay() {
        val s = store()
        s.requestDelay(30)
        val id = s.createList("focus")
        assertNull(s.listDelayMinutes(id))
        assertEquals(30L, s.effectiveDelayMin(id))
    }

    @Test fun a_lists_rules_defer_on_the_list_delay_not_the_general_one() {
        val s = store()
        s.requestDelay(5)                       // general delay 5
        val id = s.createList("focus")
        s.requestListDelay(id, 60)              // raising from 5 -> immediate
        assertEquals(60L, s.effectiveDelayMin(id))

        // A member of the list is governed by the list delay (60); a default-list rule by the
        // general delay (5).
        s.blockWeb("member.com"); s.assignToList(ScheduleKeys.web("member.com"), id)
        s.blockWeb("other.com")
        assertEquals(60L, s.effectiveDelayFor(ScheduleKeys.web("member.com")))
        assertEquals(5L, s.effectiveDelayFor(ScheduleKeys.web("other.com")))

        // A loosen on the member therefore defers (list delay 60 > 0); the old rule holds.
        s.setWindow(ScheduleKeys.web("member.com"), Window(8 * 60, 22 * 60))
        s.requestWindow(ScheduleKeys.web("member.com"), null)   // widen to all day = loosen
        assertNotNull(s.pendingScheduleAt(ScheduleKeys.web("member.com")))
        assertEquals(Window(8 * 60, 22 * 60), s.windowFor(ScheduleKeys.web("member.com")))
    }

    @Test fun raising_a_list_delay_is_immediate_lowering_defers() {
        val s = store()
        s.requestDelay(10)                      // general delay 10
        val id = s.createList("focus")
        s.requestListDelay(id, 60)              // raise -> now
        assertEquals(60L, s.effectiveDelayMin(id))
        assertNull(s.pendingListDelayAt(id))

        s.requestListDelay(id, 5)               // lower -> defers by the general delay (10)
        assertEquals(60L, s.effectiveDelayMin(id))   // old (higher) delay holds
        assertNotNull(s.pendingListDelayAt(id))
    }

    @Test fun with_no_general_delay_a_list_delay_change_is_immediate() {
        val s = store()
        val id = s.createList("focus")
        s.requestListDelay(id, 60)              // no general delay -> set now
        assertEquals(60L, s.listDelayMinutes(id))
        s.requestListDelay(id, 5)               // lower, still immediate (general delay 0)
        assertEquals(5L, s.listDelayMinutes(id))
        s.requestListDelay(id, null)            // back to inheriting
        assertNull(s.listDelayMinutes(id))
    }

    @Test fun mature_applies_a_due_list_delay_lowering() {
        val s = store()
        val id = s.createList("focus")
        s.setListDelay(id, 60)
        val past = System.currentTimeMillis() - 1_000L
        s.pending.add(PendingQueue.LD, "$id\u001E5", past)
        s.mature()
        assertEquals(5L, s.listDelayMinutes(id))
    }

    @Test fun mature_of_an_empty_target_restores_inheritance() {
        val s = store()
        val id = s.createList("focus")
        s.setListDelay(id, 60)
        val past = System.currentTimeMillis() - 1_000L
        s.pending.add(PendingQueue.LD, "$id\u001E", past)  // empty target = inherit general
        s.mature()
        assertNull(s.listDelayMinutes(id))
    }
}

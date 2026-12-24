//! Full parity test suite mirroring all 9 Android JUnit suites + reconcile & JSON persistence.

use dorabora_core::{
    parse_blocklist, schedule_payload, suffix_match, time, url_rules, PendingKind, PendingQueue,
    ScheduleKeys, Store, Window, DEFAULT_LIST_ID,
};
use std::collections::{BTreeMap, HashSet};

// =============================================================================
// 1. StoreCommitmentTest
// =============================================================================

#[test]
fn block_then_unblock_with_no_delay_is_immediate() {
    let mut s = Store::new();
    s.block_app("com.app");
    assert!(s.blocked_apps().contains("com.app"));
    s.unblock_app("com.app");
    assert!(!s.blocked_apps().contains("com.app"));
    assert_eq!(s.pending_unblock_at("com.app"), None);
}

#[test]
fn quick_toggle_and_untoggle_always_respects_reflection_delay() {
    let mut s = Store::new();
    s.request_delay(20);
    assert_eq!(s.delay_minutes(), 20);
    s.block_app_at("com.app", 1_000);
    s.unblock_app_at("com.app", 1_500); // even 500ms later, reflection delay is strictly enforced
    assert!(s.blocked_apps().contains("com.app"));
    assert_eq!(s.pending_unblock_at("com.app"), Some(1_500 + 20 * 60_000));

    // Re-toggling ON cancels the pending unlock immediately.
    s.block_app_at("com.app", 2_000);
    assert_eq!(s.pending_unblock_at("com.app"), None);

    // Same strict commitment for cosmetic elements (e.g. x.com|Feed) inheriting global delay.
    s.enable_element_at("x.com|Feed", 3_000);
    s.disable_element_at("x.com|Feed", 3_200);
    assert!(s.enabled_elements().contains("x.com|Feed"));
    assert_eq!(
        s.pending_element_at("x.com|Feed"),
        Some(3_200 + 20 * 60_000)
    );
    s.enable_element_at("x.com|Feed", 3_500);
    assert_eq!(s.pending_element_at("x.com|Feed"), None);
}

#[test]
fn unblock_after_grace_defers_under_delay() {
    let mut s = Store::new();
    s.request_delay(20);
    s.block_app_at("com.app", 1_000);
    s.unblock_app_at("com.app", 20_000); // past 8s grace -> deferred
    assert!(s.blocked_apps().contains("com.app"));
    assert_eq!(s.pending_unblock_at("com.app"), Some(20_000 + 20 * 60_000));
}

#[test]
fn raising_delay_is_immediate_lowering_defers() {
    let mut s = Store::new();
    s.request_delay(20);
    assert_eq!(s.delay_minutes(), 20);
    s.request_delay(5);
    assert_eq!(s.delay_minutes(), 20);
    let pending = s.pending_delay().expect("pending delay");
    assert_eq!(pending.0, 5);
}

#[test]
fn mature_applies_a_due_unblock() {
    let mut s = Store::new();
    s.block_app("com.app");
    assert!(s.blocked_apps().contains("com.app"));
    let past = time::now_ms() - 1_000;
    s.pending_mut()
        .add(PendingKind::UnblockApp, "com.app", past);
    s.mature();
    assert!(!s.blocked_apps().contains("com.app"));
    assert!(!s.install_blocked().contains("com.app"));
}

#[test]
fn web_block_and_unblock_no_delay() {
    let mut s = Store::new();
    s.block_web("x.com");
    assert!(s.blocked_web().contains("x.com"));
    s.unblock_web("x.com");
    assert!(!s.blocked_web().contains("x.com"));
}

// =============================================================================
// 2. PendingQueueTest
// =============================================================================

#[test]
fn pending_add_and_lookup_by_kind_and_payload() {
    let mut items = Vec::new();
    let mut q = PendingQueue::new(&mut items);
    q.add(PendingKind::UnblockApp, "com.app", 1_000);
    q.add(PendingKind::RemoveWeb, "x.com", 2_000);
    assert_eq!(q.at(PendingKind::UnblockApp, "com.app"), Some(1_000));
    assert_eq!(
        q.by_kind(PendingKind::RemoveWeb),
        BTreeMap::from([("x.com".to_string(), 2_000)])
    );
    assert_eq!(q.at(PendingKind::UnblockApp, "other"), None);
}

#[test]
fn pending_take_due_returns_only_matured_and_keeps_rest() {
    let mut items = Vec::new();
    let mut q = PendingQueue::new(&mut items);
    q.add(PendingKind::UnblockApp, "a", 100);
    q.add(PendingKind::UnblockApp, "b", 5_000);
    let due = q.take_due(1_000);
    assert_eq!(due.len(), 1);
    assert_eq!(due[0].payload, "a");
    assert_eq!(q.at(PendingKind::UnblockApp, "a"), None);
    assert_eq!(q.at(PendingKind::UnblockApp, "b"), Some(5_000));
}

#[test]
fn pending_cancel_removes_specific_action() {
    let mut items = Vec::new();
    let mut q = PendingQueue::new(&mut items);
    q.add(PendingKind::UnblockApp, "a", 100);
    q.cancel(PendingKind::UnblockApp, "a");
    assert_eq!(q.at(PendingKind::UnblockApp, "a"), None);
}

#[test]
fn pending_next_due_is_soonest() {
    let mut items = Vec::new();
    let mut q = PendingQueue::new(&mut items);
    q.add(PendingKind::UnblockApp, "a", 9_000);
    q.add(PendingKind::RemoveWeb, "b", 3_000);
    assert_eq!(q.next_due(), Some(3_000));
}

#[test]
fn pending_empty_queue_has_no_next_due() {
    let mut items = Vec::new();
    let mut q = PendingQueue::new(&mut items);
    assert_eq!(q.next_due(), None);
    assert!(q.take_due(i64::MAX).is_empty());
}

// =============================================================================
// 3. UrlRulesTest
// =============================================================================

#[test]
fn host_strips_scheme_path_query_port() {
    assert_eq!(url_rules::host("https://x.com/home?a=1"), "x.com");
    assert_eq!(url_rules::host("x.com"), "x.com");
    assert_eq!(url_rules::host("http://x.com:8080/a"), "x.com");
    assert_eq!(url_rules::host("X.COM/Home"), "x.com");
}

#[test]
fn path_keeps_leading_slash_or_empty() {
    assert_eq!(url_rules::path("https://x.com/settings"), "/settings");
    assert_eq!(url_rules::path("x.com"), "");
    assert_eq!(url_rules::path("https://x.com/a/b?q=1"), "/a/b");
}

#[test]
fn matches_domain_covers_subdomains_not_siblings() {
    assert!(url_rules::matches_domain("x.com", "x.com"));
    assert!(url_rules::matches_domain("mobile.x.com", "x.com"));
    assert!(!url_rules::matches_domain("notx.com", "x.com"));
    assert!(!url_rules::matches_domain("x.com.evil.com", "x.com"));
}

#[test]
fn matches_url_bare_domain_blocks_whole_site() {
    assert!(url_rules::matches_url("https://x.com/anything", "x.com"));
    assert!(url_rules::matches_url("https://mobile.x.com/", "x.com"));
}

#[test]
fn matches_url_path_rule_blocks_only_that_subtree() {
    let rule = "https://x.com/settings";
    assert!(url_rules::matches_url("https://x.com/settings", rule));
    assert!(url_rules::matches_url(
        "https://x.com/settings/profile",
        rule
    ));
    assert!(!url_rules::matches_url("https://x.com/home", rule));
    assert!(!url_rules::matches_url("https://x.com/settingsother", rule));
}

#[test]
fn matches_url_rejects_other_host() {
    assert!(!url_rules::matches_url(
        "https://y.com/settings",
        "https://x.com/settings"
    ));
}

// =============================================================================
// 4. WindowTest
// =============================================================================

#[test]
fn daytime_window_allows_inside_only() {
    let w = Window::new(8 * 60, 22 * 60);
    assert!(w.allows(8 * 60));
    assert!(w.allows(12 * 60));
    assert!(!w.allows(22 * 60));
    assert!(!w.allows(7 * 60 + 59));
    assert!(!w.allows(23 * 60));
}

#[test]
fn overnight_window_wraps_past_midnight() {
    let w = Window::new(22 * 60, 6 * 60);
    assert!(w.allows(23 * 60));
    assert!(w.allows(2 * 60));
    assert!(w.allows(22 * 60));
    assert!(!w.allows(6 * 60));
    assert!(!w.allows(12 * 60));
}

// =============================================================================
// 5. QuotaAndScheduleTest
// =============================================================================

#[test]
fn usage_accumulates_and_reports_remaining() {
    let mut s = Store::new();
    s.set_quota("web:x.com", Some(2));
    s.add_usage_seconds("web:x.com", 30);
    assert_eq!(s.quota_remaining_seconds("web:x.com"), Some(90));
    assert!(!s.quota_exhausted("web:x.com"));
    s.add_usage_seconds("web:x.com", 200);
    assert_eq!(s.quota_remaining_seconds("web:x.com"), Some(0));
    assert!(s.quota_exhausted("web:x.com"));
}

#[test]
fn no_quota_means_no_remaining() {
    assert_eq!(Store::new().quota_remaining_seconds("web:x.com"), None);
}

#[test]
fn tick_usage_counts_matching_pages_only() {
    let mut s = Store::new();
    s.set_quota("web:x.com", Some(5));
    s.tick_usage("https://x.com/home", 1);
    s.tick_usage("https://mobile.x.com/feed", 1);
    s.tick_usage("https://google.com", 1);
    assert_eq!(s.used_seconds_today("web:x.com"), 2);
}

#[test]
fn tick_usage_flags_feed_that_just_hit_limit() {
    let mut s = Store::new();
    s.set_quota("elem:x.com|Feed", Some(1));
    for _ in 0..59 {
        assert!(s.tick_usage("https://x.com/home", 1).is_empty());
    }
    assert_eq!(
        s.tick_usage("https://x.com/home", 1),
        vec!["x.com|Feed".to_string()]
    );
    assert!(s.tick_usage("https://x.com/home", 1).is_empty());
}

#[test]
fn spent_web_quota_blocks_the_site() {
    let mut s = Store::new();
    s.set_quota("web:x.com", Some(1));
    assert!(!s.effective_blocked_web(12 * 60).contains("x.com"));
    s.add_usage_seconds("web:x.com", 60);
    assert!(s.effective_blocked_web(12 * 60).contains("x.com"));
}

#[test]
fn spent_feed_quota_hides_the_element() {
    let mut s = Store::new();
    s.set_quota("elem:x.com|Feed", Some(1));
    s.add_usage_seconds("elem:x.com|Feed", 60);
    assert!(s.effective_enabled_elements(12 * 60).contains("x.com|Feed"));
}

#[test]
fn window_blocks_outside_allowed_hours() {
    let mut s = Store::new();
    s.set_window("web:x.com", Some(Window::new(8 * 60, 22 * 60)));
    assert!(s.effective_blocked_web(7 * 60).contains("x.com"));
    assert!(!s.effective_blocked_web(12 * 60).contains("x.com"));
}

#[test]
fn any_rule_makes_domain_controlled() {
    let mut s = Store::new();
    s.set_quota("elem:x.com|Feed", Some(10));
    assert!(s.controlled_domains().contains("x.com"));
}

#[test]
fn widening_hours_defers_narrowing_is_immediate() {
    let mut s = Store::new();
    s.request_delay(20);
    s.set_window("web:x.com", Some(Window::new(8 * 60, 22 * 60)));
    s.request_window("web:x.com", Some(Window::new(9 * 60, 20 * 60)));
    assert_eq!(
        s.window_for("web:x.com"),
        Some(Window::new(9 * 60, 20 * 60))
    );
    assert_eq!(s.pending_schedule_at("web:x.com"), None);

    s.request_window("web:x.com", Some(Window::new(6 * 60, 23 * 60)));
    assert_eq!(
        s.window_for("web:x.com"),
        Some(Window::new(9 * 60, 20 * 60))
    );
    assert!(s.pending_schedule_at("web:x.com").is_some());
}

#[test]
fn removing_window_defers_under_delay() {
    let mut s = Store::new();
    s.request_delay(20);
    s.set_window("web:x.com", Some(Window::new(8 * 60, 22 * 60)));
    s.request_window("web:x.com", None);
    assert_eq!(
        s.window_for("web:x.com"),
        Some(Window::new(8 * 60, 22 * 60))
    );
    assert!(s.pending_schedule_at("web:x.com").is_some());
}

#[test]
fn raising_limit_defers_lowering_is_immediate() {
    let mut s = Store::new();
    s.request_delay(20);
    s.set_quota("web:x.com", Some(30));
    s.request_quota("web:x.com", Some(10));
    assert_eq!(s.quota_for("web:x.com"), Some(10));
    assert_eq!(s.pending_schedule_at("web:x.com"), None);

    s.request_quota("web:x.com", Some(60));
    assert_eq!(s.quota_for("web:x.com"), Some(10));
    assert!(s.pending_schedule_at("web:x.com").is_some());

    s.request_quota("web:x.com", None);
    assert_eq!(s.quota_for("web:x.com"), Some(10));
}

#[test]
fn no_delay_applies_schedule_changes_at_once() {
    let mut s = Store::new();
    s.set_window("web:x.com", Some(Window::new(8 * 60, 22 * 60)));
    s.request_window("web:x.com", None);
    s.request_quota("web:x.com", Some(99));
    assert_eq!(s.window_for("web:x.com"), None);
    assert_eq!(s.quota_for("web:x.com"), Some(99));
    assert_eq!(s.pending_schedule_at("web:x.com"), None);
}

#[test]
fn mature_applies_due_schedule_loosening() {
    let mut s = Store::new();
    let key = ScheduleKeys::list(DEFAULT_LIST_ID);
    s.set_window(&key, Some(Window::new(8 * 60, 22 * 60)));
    s.set_quota(&key, Some(10));
    let past = time::now_ms() - 1_000;
    s.pending_mut()
        .add(PendingKind::WidenWindow, schedule_payload(&key, ""), past);
    s.pending_mut()
        .add(PendingKind::RaiseQuota, schedule_payload(&key, "60"), past);
    s.mature();
    assert_eq!(s.window_for(&key), None);
    assert_eq!(s.quota_for(&key), Some(60));
}

#[test]
fn removing_allowed_hours_keeps_daily_quota_and_respects_delay() {
    let mut s = Store::new();
    let key = "web:youtube.com";
    let now = 1_000_000;
    s.request_delay_at(10, now);
    s.request_window_at(key, Some(Window::new(9 * 60, 18 * 60)), now);
    s.request_quota_at(key, Some(45), now);
    assert_eq!(s.window_for(key), Some(Window::new(9 * 60, 18 * 60)));
    assert_eq!(s.quota_for(key), Some(45));

    // Removing allowed hours is a loosening: deferred while reflection delay > 0, quota untouched.
    s.request_window_at(key, None, now + 1_000);
    assert_eq!(s.window_for(key), Some(Window::new(9 * 60, 18 * 60)));
    assert_eq!(s.quota_for(key), Some(45));
    assert!(s.pending_schedule_at(key).is_some());

    // Once the reflection delay matures, allowed hours are deleted and the daily quota remains.
    s.mature_at(now + 1_000 + 10 * 60_000);
    assert_eq!(s.window_for(key), None);
    assert_eq!(s.quota_for(key), Some(45));
    assert_eq!(s.pending_schedule_at(key), None);
}

#[test]
fn self_app_binaries_cannot_be_blocked() {
    let mut s = Store::new();
    for own in [
        "dorabora",
        "dorabora-desktop",
        "dorabora_daemon",
        "com.dorabora",
        "com.dorabora.desktop",
    ] {
        s.block_app(own);
    }
    assert!(s.blocked_apps().is_empty());
}

#[test]
fn dev_delay_cap_clamps_to_30_seconds_and_fast_forwards() {
    let mut s = Store::new().with_dev_delay_seconds_cap(Some(30));
    let now = 1_000_000;
    // Trying to set 1440 collapses to 30 seconds max.
    s.request_delay_at(1440, now);
    assert_eq!(s.delay_minutes(), 30);

    s.block_web_at("x.com", now);
    // Unblock after grace period -> deferred by 30_000 ms (30s), NOT 30 minutes.
    s.unblock_web_at("x.com", now + 10_000);
    assert!(s.blocked_web().contains("x.com"));
    assert_eq!(s.pending_web_removal_at("x.com"), Some(now + 40_000));

    s.mature_at(now + 39_999);
    assert!(s.blocked_web().contains("x.com"));
    s.mature_at(now + 40_000);
    assert!(!s.blocked_web().contains("x.com"));

    // Fast-forward helper clears pending immediately in DEV mode.
    s.block_web_at("youtube.com", now + 50_000);
    s.unblock_web_at("youtube.com", now + 60_000);
    assert!(s.blocked_web().contains("youtube.com"));
    s.fast_forward_all_pending();
    assert!(!s.blocked_web().contains("youtube.com"));
}

#[test]
fn cosmetic_script_bundles_active_rules_and_remote_cosmetics() {
    let mut s = Store::new();
    s.set_remote_cosmetics_enabled(false);
    assert!(s.cosmetic_script().is_empty());

    s.enable_element("youtube.com|Shorts");
    let script = s.cosmetic_script();
    assert!(script.contains("dorabora-rule-ytshorts"));
    assert!(script.contains("youtube.com"));
    assert!(!script.contains("remote cosmetics"));

    s.set_remote_cosmetics_enabled(true);
    assert!(s.cosmetic_script().contains("remote cosmetics"));
}

// =============================================================================
// 6. RuleListsTest
// =============================================================================

#[test]
fn default_list_always_exists() {
    assert!(Store::new()
        .rule_lists()
        .iter()
        .any(|l| l.is_default && l.id == DEFAULT_LIST_ID));
}

#[test]
fn new_rules_land_in_default_list() {
    let mut s = Store::new();
    s.block_app("com.app");
    s.block_web("x.com");
    let members: HashSet<String> = s.members_of(DEFAULT_LIST_ID).into_iter().collect();
    assert_eq!(
        members,
        HashSet::from(["app:com.app".to_string(), "web:x.com".to_string()])
    );
}

#[test]
fn rule_can_be_moved_to_another_list() {
    let mut s = Store::new();
    s.block_app("com.app");
    s.block_web("x.com");
    let id = s.create_list("Social", None);
    s.assign_to_list("web:x.com", &id);
    assert_eq!(s.members_of(&id), vec!["web:x.com".to_string()]);
    assert_eq!(
        s.members_of(DEFAULT_LIST_ID),
        vec!["app:com.app".to_string()]
    );
}

#[test]
fn deleting_list_returns_rules_to_default() {
    let mut s = Store::new();
    s.block_web("x.com");
    let id = s.create_list("Social", None);
    s.assign_to_list("web:x.com", &id);
    s.delete_list(&id);
    assert!(!s.rule_lists().iter().any(|l| l.id == id));
    assert_eq!(s.members_of(DEFAULT_LIST_ID), vec!["web:x.com".to_string()]);
}

#[test]
fn default_list_cannot_be_deleted() {
    let mut s = Store::new();
    s.delete_list(DEFAULT_LIST_ID);
    assert!(s.rule_lists().iter().any(|l| l.is_default));
}

#[test]
fn removing_rule_drops_it_from_every_list() {
    let mut s = Store::new();
    s.block_web("x.com");
    assert_eq!(s.members_of(DEFAULT_LIST_ID), vec!["web:x.com".to_string()]);
    s.unblock_web("x.com");
    assert!(s.members_of(DEFAULT_LIST_ID).is_empty());
}

// =============================================================================
// 7. ListScheduleTest
// =============================================================================

#[test]
fn list_quota_is_shared_across_web_members() {
    let mut s = Store::new();
    s.block_web("a.com");
    s.block_web("b.com");
    s.set_quota(&ScheduleKeys::list(DEFAULT_LIST_ID), Some(2));
    s.add_usage_seconds("web:a.com", 50);
    s.add_usage_seconds("web:b.com", 40);
    assert_eq!(s.list_used_seconds(DEFAULT_LIST_ID), 90);
    assert_eq!(s.list_quota_remaining_seconds(DEFAULT_LIST_ID), Some(30));
    assert!(!s.list_blocks_facet("web:a.com", 12 * 60, true));
}

#[test]
fn spending_shared_quota_blocks_every_member() {
    let mut s = Store::new();
    s.block_web("a.com");
    s.block_web("b.com");
    s.set_quota(&ScheduleKeys::list(DEFAULT_LIST_ID), Some(1));
    s.add_usage_seconds("web:a.com", 60);
    let blocked = s.effective_blocked_web(12 * 60);
    assert!(blocked.contains("a.com"));
    assert!(blocked.contains("b.com"));
}

#[test]
fn list_hours_close_members_outside_window() {
    let mut s = Store::new();
    s.block_web("a.com");
    s.set_window(
        &ScheduleKeys::list(DEFAULT_LIST_ID),
        Some(Window::new(8 * 60, 22 * 60)),
    );
    assert!(s.list_blocks_facet("web:a.com", 7 * 60, false));
    assert!(!s.list_blocks_facet("web:a.com", 12 * 60, false));
}

#[test]
fn shared_list_quota_counts_app_time_and_closes_apps_when_spent() {
    let mut s = Store::new();
    s.set_window("app:com.app", Some(Window::new(0, 1440)));
    let list_id = s.create_list("Social", None);
    s.assign_to_list("app:com.app", &list_id);
    s.block_web("a.com");
    s.assign_to_list("web:a.com", &list_id);
    s.set_quota(&ScheduleKeys::list(&list_id), Some(2));
    s.set_usage_seconds("app:com.app", 90);
    s.add_usage_seconds("web:a.com", 10);
    assert_eq!(s.list_used_seconds(&list_id), 100);
    assert!(!s.effective_blocked_apps(12 * 60).contains("com.app"));
    s.set_usage_seconds("app:com.app", 120);
    assert!(s.effective_blocked_apps(12 * 60).contains("com.app"));
}

#[test]
fn list_hours_also_close_app_members() {
    let mut s = Store::new();
    s.set_window("app:com.app", Some(Window::new(0, 1440)));
    let list_id = s.create_list("Social", None);
    s.assign_to_list("app:com.app", &list_id);
    s.set_window(
        &ScheduleKeys::list(&list_id),
        Some(Window::new(8 * 60, 22 * 60)),
    );
    assert!(!s.blocked_apps().contains("com.app"));
    assert!(s.effective_blocked_apps(23 * 60).contains("com.app"));
    assert!(!s.effective_blocked_apps(12 * 60).contains("com.app"));
}

// =============================================================================
// 8. ListDelayTest
// =============================================================================

#[test]
fn no_override_inherits_general_delay() {
    let mut s = Store::new();
    s.request_delay(30);
    let id = s.create_list("focus", None);
    assert_eq!(s.list_delay_minutes(&id), None);
    assert_eq!(s.effective_delay_min(&id), 30);
}

#[test]
fn lists_rules_defer_on_list_delay_not_general() {
    let mut s = Store::new();
    s.request_delay(5);
    let id = s.create_list("focus", None);
    s.request_list_delay(&id, Some(60));
    assert_eq!(s.effective_delay_min(&id), 60);

    s.block_web("member.com");
    s.assign_to_list(&ScheduleKeys::web("member.com"), &id);
    s.block_web("other.com");
    assert_eq!(s.effective_delay_for(&ScheduleKeys::web("member.com")), 60);
    assert_eq!(s.effective_delay_for(&ScheduleKeys::web("other.com")), 5);

    s.set_window(
        &ScheduleKeys::web("member.com"),
        Some(Window::new(8 * 60, 22 * 60)),
    );
    s.request_window(&ScheduleKeys::web("member.com"), None);
    assert!(s
        .pending_schedule_at(&ScheduleKeys::web("member.com"))
        .is_some());
    assert_eq!(
        s.window_for(&ScheduleKeys::web("member.com")),
        Some(Window::new(8 * 60, 22 * 60))
    );
}

#[test]
fn raising_list_delay_is_immediate_lowering_defers() {
    let mut s = Store::new();
    s.request_delay(10);
    let id = s.create_list("focus", None);
    s.request_list_delay(&id, Some(60));
    assert_eq!(s.effective_delay_min(&id), 60);
    assert_eq!(s.pending_list_delay_at(&id), None);

    s.request_list_delay(&id, Some(5));
    assert_eq!(s.effective_delay_min(&id), 60);
    assert!(s.pending_list_delay_at(&id).is_some());
}

#[test]
fn lowering_list_delay_defers_by_list_own_delay_even_when_general_delay_is_zero() {
    let mut s = Store::new();
    let id = s.create_list("focus", None);
    s.request_list_delay_at(&id, Some(60), 1_000);
    assert_eq!(s.list_delay_minutes(&id), Some(60));

    // Lowering a 60m list delay when general delay is 0 MUST wait the list's own 60m delay.
    s.request_list_delay_at(&id, Some(5), 1_000);
    assert_eq!(s.list_delay_minutes(&id), Some(60));
    assert_eq!(s.pending_list_delay_at(&id), Some(1_000 + 60 * 60_000));

    // Resetting to inherit general (0m) also defers by 60m.
    s.request_list_delay_at(&id, None, 2_000);
    assert_eq!(s.list_delay_minutes(&id), Some(60));
    assert_eq!(s.pending_list_delay_at(&id), Some(2_000 + 60 * 60_000));

    // After 60m elapses, the lowering matures cleanly.
    s.mature_at(2_000 + 60 * 60_000);
    assert_eq!(s.list_delay_minutes(&id), None);
}

#[test]
fn delete_list_cannot_bypass_active_reflection_delay() {
    let mut s = Store::new();
    s.block_web("x.com");
    let id = s.create_list("Social", None);
    s.assign_to_list("web:x.com", &id);
    s.request_list_delay(&id, Some(60));

    // Refused while list has members and a 60m reflection delay.
    s.delete_list(&id);
    assert!(s.rule_lists().iter().any(|l| l.id == id));
    assert_eq!(s.members_of(&id), vec!["web:x.com".to_string()]);
}

#[test]
fn shared_list_quota_exhaustion_flags_member_elements_live() {
    let mut s = Store::new();
    let id = s.create_list("Social", None);
    let elem_id = "youtube.com|shorts";
    s.enable_element(elem_id);
    s.assign_to_list(&ScheduleKeys::elem(elem_id), &id);
    s.request_quota(&ScheduleKeys::list(&id), Some(1));

    let (hidden_before, changed1) =
        s.tick_usage_detailed_for_day("https://youtube.com/shorts/abc", 30, 20260401);
    assert!(changed1);
    assert!(hidden_before.is_empty());

    let (hidden_after, changed2) =
        s.tick_usage_detailed_for_day("https://youtube.com/shorts/abc", 30, 20260401);
    assert!(changed2);
    assert_eq!(hidden_after, vec![elem_id.to_string()]);
}

#[test]
fn mature_applies_due_list_delay_lowering() {
    let mut s = Store::new();
    let id = s.create_list("focus", None);
    s.set_list_delay(&id, Some(60));
    let past = time::now_ms() - 1_000;
    s.pending_mut().add(
        PendingKind::LowerListDelay,
        schedule_payload(&id, "5"),
        past,
    );
    s.mature();
    assert_eq!(s.list_delay_minutes(&id), Some(5));
}

#[test]
fn mature_of_empty_target_restores_inheritance() {
    let mut s = Store::new();
    let id = s.create_list("focus", None);
    s.set_list_delay(&id, Some(60));
    let past = time::now_ms() - 1_000;
    s.pending_mut()
        .add(PendingKind::LowerListDelay, schedule_payload(&id, ""), past);
    s.mature();
    assert_eq!(s.list_delay_minutes(&id), None);
}

// =============================================================================
// 9. ImportedListsTest
// =============================================================================

#[test]
fn parse_handles_hosts_and_bare_lines_and_comments() {
    let text = "\
# a comment
0.0.0.0 bad.com
127.0.0.1 evil.net
bare.org
0.0.0.0 www.tracker.io   # inline comment
localhost
notadomain
";
    assert_eq!(
        parse_blocklist(text),
        HashSet::from([
            "bad.com".to_string(),
            "evil.net".to_string(),
            "bare.org".to_string(),
            "tracker.io".to_string(),
        ])
    );
}

#[test]
fn suffix_match_covers_subdomains_only() {
    let set = HashSet::from(["bad.com".to_string()]);
    assert!(suffix_match("bad.com", &set));
    assert!(suffix_match("cdn.sub.bad.com", &set));
    assert!(!suffix_match("notbad.com", &set));
    assert!(!suffix_match("bad.com.evil.net", &set));
    assert!(!suffix_match("anything", &HashSet::new()));
}

#[test]
fn imported_list_blocks_domains_and_subdomains() {
    let mut s = Store::new();
    let id = s.create_list("No porn", Some("https://example/hosts".into()));
    s.set_import_domains(&id, ["bad.com".to_string(), "evil.net".to_string()]);
    assert!(s.is_domain_import_blocked("bad.com"));
    assert!(s.is_domain_import_blocked("www.bad.com"));
    assert!(s.is_url_import_blocked("https://sub.evil.net/page"));
    assert!(!s.is_domain_import_blocked("good.com"));
}

#[test]
fn removing_imported_list_clears_domains() {
    let mut s = Store::new();
    let id = s.create_list("No porn", Some("https://example/hosts".into()));
    s.set_import_domains(&id, ["bad.com".to_string()]);
    assert!(s.is_domain_import_blocked("bad.com"));
    s.delete_list(&id);
    assert!(!s.is_domain_import_blocked("bad.com"));
    assert!(!s.rule_lists().iter().any(|l| l.id == id));
}

#[test]
fn removing_imported_list_with_no_delay_is_immediate() {
    let mut s = Store::new();
    let id = s.create_list("No porn", Some("https://example/hosts".into()));
    s.set_import_domains(&id, ["bad.com".to_string()]);
    s.remove_imported_list(&id);
    assert!(!s.is_domain_import_blocked("bad.com"));
    assert!(!s.rule_lists().iter().any(|l| l.id == id));
    assert_eq!(s.pending_import_removal_at(&id), None);
}

#[test]
fn removing_imported_list_defers_under_reflection_delay() {
    let mut s = Store::new();
    s.request_delay(60);
    let id = s.create_list("No porn", Some("https://example/hosts".into()));
    s.set_import_domains(&id, ["bad.com".to_string()]);
    s.remove_imported_list(&id);
    assert!(s.is_domain_import_blocked("bad.com"));
    assert!(s.rule_lists().iter().any(|l| l.id == id));
    assert!(s.pending_import_removal_at(&id).is_some());
}

// =============================================================================
// 10. Extra: ReconcilePlan, UserRules deferred delete, JSON persistence
// =============================================================================

#[test]
fn reconcile_emits_unified_plan_for_all_surfaces() {
    let mut s = Store::new();
    s.block_app("discord");
    s.block_web("https://x.com/explore");
    s.enable_element("youtube.com|Shorts");
    let imp = s.create_list("No social", Some("https://example/hosts".into()));
    s.set_import_domains(&imp, ["tiktok.com".to_string()]);

    let plan = s.reconcile_at(10_000, 12 * 60, 20261220);
    assert!(plan.blocked_apps.contains("discord"));
    assert!(plan.blocked_web.contains("https://x.com/explore"));
    assert!(plan.enabled_elements.contains("youtube.com|Shorts"));
    assert!(plan.firewall_domains.contains("x.com"));
    assert!(plan.firewall_domains.contains("youtube.com"));
    assert!(plan.firewall_domains.contains("tiktok.com"));
    assert!(s.is_url_blocked("https://x.com/explore/tabs", 12 * 60));
    assert!(!s.is_url_blocked("https://x.com/home", 12 * 60));
    assert!(s.is_url_blocked("https://www.tiktok.com/@foo", 12 * 60));
}

#[test]
fn user_rule_deferred_delete_purges_rule_on_maturation() {
    let mut s = Store::new();
    s.request_delay(15);
    s.add_user_rule_at("https://x.com/settings", 1_000);
    s.delete_user_rule_at("https://x.com/settings", 20_000); // past grace
    assert!(s.user_rules().contains("https://x.com/settings"));
    assert!(s.blocked_web().contains("https://x.com/settings"));
    let due = s.pending_web_removal_at("https://x.com/settings").unwrap();
    s.mature_at(due);
    assert!(!s.user_rules().contains("https://x.com/settings"));
    assert!(!s.blocked_web().contains("https://x.com/settings"));
}

#[test]
fn json_file_persistence_roundtrip() {
    let dir = std::env::temp_dir().join(format!("dorabora_core_test_{}", time::now_ms()));
    let path = dir.join("state.json");
    let mut s = Store::new();
    s.request_delay(30);
    s.block_app("steam");
    s.block_web("reddit.com");
    s.enable_element("youtube.com|Home feed");
    s.save_to_file(&path).expect("save state");

    let loaded = Store::load_from_file(&path).expect("load state");
    assert_eq!(loaded.delay_minutes(), 30);
    assert!(loaded.blocked_apps().contains("steam"));
    assert!(loaded.blocked_web().contains("reddit.com"));
    assert!(loaded.enabled_elements().contains("youtube.com|Home feed"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn imported_blocklists_live_inside_user_lists_and_inherit_schedule_and_delay() {
    let mut s = Store::new();
    let work_id = s.create_list("Work", None);
    s.set_list_delay(&work_id, Some(45));
    s.set_window(&ScheduleKeys::list(&work_id), Some(Window::new(1080, 1200))); // 18:00-20:00

    let imp_id = s.create_list("Social blocklist", Some("https://example/social".into()));
    s.set_import_domains(&imp_id, ["distract.io".to_string()]);
    let imp_facet = ScheduleKeys::import(&imp_id);

    // By default, imported blocklist belongs to "default" list.
    assert!(s.members_of("default").contains(&imp_facet));
    s.assign_to_list(&imp_facet, &work_id);
    assert!(!s.members_of("default").contains(&imp_facet));
    assert!(s.members_of(&work_id).contains(&imp_facet));

    // Inherits parent list's allowed hours (blocked at 14:00, allowed at 19:00).
    assert!(s.is_url_blocked("https://www.distract.io/feed", 14 * 60));
    assert!(!s.is_url_blocked("https://www.distract.io/feed", 19 * 60));

    // Removal defers under parent list's 45-min delay and can be cancelled.
    s.remove_imported_list_at(&imp_id, 1_000);
    assert!(s.pending_import_removal_at(&imp_id).is_some());
    s.cancel_imported_list_removal(&imp_id);
    assert!(s.pending_import_removal_at(&imp_id).is_none());
    assert!(s.is_url_blocked("https://distract.io/", 14 * 60));

    // When removal matures after delay, the imported list is actually deleted.
    s.remove_imported_list_at(&imp_id, 1_000);
    let due = s.pending_import_removal_at(&imp_id).unwrap();
    s.mature_at(due);
    assert!(!s.is_url_blocked("https://distract.io/", 14 * 60));
    assert!(!s.members_of(&work_id).contains(&imp_facet));
}

#[test]
fn trailing_dot_and_userinfo_urls_cannot_bypass_web_blocks() {
    let mut s = Store::new();
    s.block_web("x.com");
    assert!(s.is_url_blocked("https://x.com./home", 12 * 60));
    assert!(s.is_url_blocked("https://user:pass@x.com/home", 12 * 60));
    assert!(s.is_url_blocked("https://sub.x.com./feed", 12 * 60));
}

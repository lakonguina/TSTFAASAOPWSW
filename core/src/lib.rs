//! Platform-agnostic core for Dorabora.
//!
//! Holds all intent state, one-way reflection delay commitment logic, schedules, quotas,
//! rule lists, imported blocklist parsing/matching, and declarative reconcile planning.

pub const CORE_VERSION: &str = env!("CARGO_PKG_VERSION");

pub mod catalog;
pub mod cloud;
pub mod cosmetics;
pub mod imported;
pub mod model;
pub mod pending;
pub mod rpc;
pub mod store;
pub mod telemetry;
pub mod time;
pub mod url_rules;

pub use catalog::{
    blocklist_presets, default_services, element_catalog, elements_for, format_delay,
    BlocklistPreset, ElementRule, ServiceDef, BUNDLED_NITTER_LIST, DELAY_CHOICES_MINUTES,
    GITHUB_REPO, NITTER_SOURCE_URL, REMOTE_COSMETICS_URL,
};
pub use cosmetics::build_cosmetic_script;
pub use imported::{parse_blocklist, suffix_match};
pub use model::{
    Bookmark, DownloadEntry, HistoryEntry, PendingAction, PendingKind, ReconcilePlan, RuleList,
    ScheduleKeys, Snapshot, StoreState, Window, DEFAULT_LIST_ID, SCHEMA_VERSION,
};
pub use pending::PendingQueue;
pub use rpc::{CoreRpcRequest, CoreRpcResponse, RpcOutcome};
pub use store::{schedule_key_of, schedule_payload, schedule_target_of, Store};

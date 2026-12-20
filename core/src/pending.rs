//! Deferred-loosening queue (`PendingQueue`), Pluckeye-style.

use std::collections::BTreeMap;

use crate::model::{PendingAction, PendingKind};

#[derive(Debug, PartialEq, Eq)]
pub struct PendingQueue<'a> {
    items: &'a mut Vec<PendingAction>,
}

impl<'a> PendingQueue<'a> {
    pub fn new(items: &'a mut Vec<PendingAction>) -> Self {
        Self { items }
    }

    pub fn at(&self, kind: PendingKind, payload: &str) -> Option<i64> {
        self.items
            .iter()
            .find(|a| a.kind == kind && a.payload == payload)
            .map(|a| a.effective_ms)
    }

    pub fn by_kind(&self, kind: PendingKind) -> BTreeMap<String, i64> {
        self.items
            .iter()
            .filter(|a| a.kind == kind)
            .map(|a| (a.payload.clone(), a.effective_ms))
            .collect()
    }

    pub fn delay(&self) -> Option<(i64, i64)> {
        self.items
            .iter()
            .find(|a| a.kind == PendingKind::LowerDelay)
            .and_then(|a| a.payload.parse::<i64>().ok().map(|m| (m, a.effective_ms)))
    }

    pub fn add(&mut self, kind: PendingKind, payload: impl Into<String>, effective_ms: i64) {
        self.items.push(PendingAction {
            kind,
            payload: payload.into(),
            effective_ms,
        });
    }

    pub fn cancel(&mut self, kind: PendingKind, payload: &str) {
        self.items
            .retain(|a| !(a.kind == kind && a.payload == payload));
    }

    pub fn cancel_kind(&mut self, kind: PendingKind) {
        self.items.retain(|a| a.kind != kind);
    }

    /// Splits due actions (`effective_ms <= now_ms`) from the rest, retaining the pending ones.
    pub fn take_due(&mut self, now_ms: i64) -> Vec<PendingAction> {
        let mut due = Vec::new();
        let mut rest = Vec::new();
        for action in self.items.drain(..) {
            if action.effective_ms <= now_ms {
                due.push(action);
            } else {
                rest.push(action);
            }
        }
        *self.items = rest;
        due
    }

    /// Soonest remaining due instant, or `None` if empty.
    pub fn next_due(&self) -> Option<i64> {
        self.items.iter().map(|a| a.effective_ms).min()
    }
}

/// Read-only view helpers over a slice of pending actions.
pub fn at_slice(items: &[PendingAction], kind: PendingKind, payload: &str) -> Option<i64> {
    items
        .iter()
        .find(|a| a.kind == kind && a.payload == payload)
        .map(|a| a.effective_ms)
}

pub fn by_kind_slice(items: &[PendingAction], kind: PendingKind) -> BTreeMap<String, i64> {
    items
        .iter()
        .filter(|a| a.kind == kind)
        .map(|a| (a.payload.clone(), a.effective_ms))
        .collect()
}

pub fn delay_slice(items: &[PendingAction]) -> Option<(i64, i64)> {
    items
        .iter()
        .find(|a| a.kind == PendingKind::LowerDelay)
        .and_then(|a| a.payload.parse::<i64>().ok().map(|m| (m, a.effective_ms)))
}

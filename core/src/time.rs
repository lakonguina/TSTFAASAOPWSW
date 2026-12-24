//! Local clock helpers for timestamps, daily windows, and midnight rollovers.

use chrono::{Datelike, Duration, Local, TimeZone, Timelike};

/// Current wall-clock epoch milliseconds.
pub fn now_ms() -> i64 {
    Local::now().timestamp_millis()
}

/// Current local minute of day in `0..1440`.
pub fn now_minute_of_day() -> i32 {
    let now = Local::now();
    (now.hour() * 60 + now.minute()) as i32
}

/// Local calendar date encoded as `YYYYMMDD`.
pub fn today_stamp() -> i32 {
    let now = Local::now();
    now.year() * 10_000 + (now.month() as i32) * 100 + (now.day() as i32)
}

/// Epoch millis of the next local midnight, when all daily counters reset.
pub fn next_midnight_ms() -> i64 {
    let now = Local::now();
    let tomorrow = now.date_naive() + Duration::days(1);
    let naive = tomorrow
        .and_hms_opt(0, 0, 0)
        .expect("valid midnight NaiveDateTime");
    Local
        .from_local_datetime(&naive)
        .earliest()
        .map(|dt| dt.timestamp_millis())
        .unwrap_or_else(|| now.timestamp_millis() + 24 * 3_600_000)
}

/// Epoch millis of the next occurrence of a local minute-of-day boundary (`0..=1440`),
/// strictly after `now_min` (wrapping to tomorrow if `target_min <= now_min`, or next
/// local midnight when `target_min >= 1440`).
pub fn next_minute_occurrence_ms(target_min: i32) -> i64 {
    if target_min >= 1440 {
        return next_midnight_ms();
    }
    let now = Local::now();
    let now_min = (now.hour() * 60 + now.minute()) as i32;
    let mut date = now.date_naive();
    if target_min <= now_min {
        date += Duration::days(1);
    }
    let clamped = target_min.clamp(0, 1439) as u32;
    let naive = date
        .and_hms_opt(clamped / 60, clamped % 60, 0)
        .expect("valid boundary NaiveDateTime");
    Local
        .from_local_datetime(&naive)
        .earliest()
        .map(|dt| dt.timestamp_millis())
        .unwrap_or_else(|| now.timestamp_millis() + 60_000)
}

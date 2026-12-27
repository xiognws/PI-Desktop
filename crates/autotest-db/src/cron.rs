//! Five-field cron parsing and the next-fire cursor a plan needs.
//!
//! Moved here from the engine's `workflow/cron.rs` (ADR 0413 step D3) so the
//! host's plan write validates and schedules with the same parser the engine
//! fires with; the engine re-exports this module.
//!
//! The `test_plans` table has carried a `cron` column since it shipped and
//! nothing ever read it: a plan could be stored but never fired. This module is
//! the smallest thing that makes the column mean something — no seconds field,
//! no macros (`@daily`), no timezone juggling (the caller passes local time).
//!
//! Supported per field: `*`, `*/step`, `a-b`, `a-b/step`, `n`, and comma lists.
//! Day-of-month and day-of-week follow Vixie cron: when both are restricted the
//! day matches if **either** says so.

use chrono::{Datelike, Duration, NaiveDate, NaiveDateTime, Timelike};

const FIELD_RANGES: [(usize, usize); 5] = [(0, 59), (0, 23), (1, 31), (1, 12), (0, 7)];
const MAX_SEARCH_DAYS: i64 = 366 * 5;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Schedule {
    minutes: Vec<u8>,
    hours: Vec<u8>,
    doms: Vec<u8>,
    months: Vec<u8>,
    dows: Vec<u8>,
    dom_restricted: bool,
    dow_restricted: bool,
}

fn parse_field(field: &str, index: usize) -> Result<(Vec<u8>, bool), String> {
    let (min, max) = FIELD_RANGES[index];
    if field.is_empty() {
        return Err("cron 字段不能为空".to_string());
    }
    let mut values: Vec<u8> = Vec::new();
    let restricted = field != "*";
    for part in field.split(',') {
        let part = part.trim();
        if part.is_empty() {
            return Err(format!("cron 字段「{field}」里有空项"));
        }
        let (range, step) = match part.split_once('/') {
            Some((range, step)) => {
                let step: u32 = step
                    .parse()
                    .map_err(|_| format!("cron 步长「{step}」不是数字"))?;
                if step == 0 {
                    return Err("cron 步长不能是 0".to_string());
                }
                (range, step)
            }
            None => (part, 1u32),
        };
        let (start, end) = if range == "*" {
            (min, max)
        } else if let Some((low, high)) = range.split_once('-') {
            let low: usize = low
                .parse()
                .map_err(|_| format!("cron 字段「{part}」不是数字或区间"))?;
            let high: usize = high
                .parse()
                .map_err(|_| format!("cron 字段「{part}」区间上界不是数字"))?;
            if low < min || high > max || low > high {
                return Err(format!("cron 字段「{part}」超出取值范围 {min}-{max}"));
            }
            (low, high)
        } else {
            let single: usize = range
                .parse()
                .map_err(|_| format!("cron 字段「{part}」不是数字"))?;
            if single < min || single > max {
                return Err(format!("cron 字段「{part}」超出取值范围 {min}-{max}"));
            }
            (single, single)
        };
        let mut value = start;
        while value <= end {
            // Day-of-week accepts 7 as Sunday; it means the same day as 0.
            let normalized = if index == 4 && value == 7 { 0 } else { value };
            if !values.contains(&(normalized as u8)) {
                values.push(normalized as u8);
            }
            value += step as usize;
        }
    }
    values.sort_unstable();
    Ok((values, restricted))
}

pub fn parse(expr: &str) -> Result<Schedule, String> {
    let fields: Vec<&str> = expr.split_whitespace().collect();
    if fields.len() != 5 {
        return Err(format!(
            "cron 需要 5 个字段（分 时 日 月 周），收到 {} 个",
            fields.len()
        ));
    }
    let (minutes, _) = parse_field(fields[0], 0)?;
    let (hours, _) = parse_field(fields[1], 1)?;
    let (doms, dom_restricted) = parse_field(fields[2], 2)?;
    let (months, _) = parse_field(fields[3], 3)?;
    let (dows, dow_restricted) = parse_field(fields[4], 4)?;
    Ok(Schedule {
        minutes,
        hours,
        doms,
        months,
        dows,
        dom_restricted,
        dow_restricted,
    })
}

impl Schedule {
    fn day_matches(&self, date: NaiveDate) -> bool {
        let dom_ok = self.doms.contains(&(date.day() as u8));
        let dow_ok = self
            .dows
            .contains(&(date.weekday().num_days_from_sunday() as u8));
        if self.dom_restricted && self.dow_restricted {
            dom_ok || dow_ok
        } else if self.dom_restricted {
            dom_ok
        } else if self.dow_restricted {
            dow_ok
        } else {
            true
        }
    }

    /// The first minute strictly after `after` that the expression selects.
    ///
    /// Walks day by day, then the selected hours/minutes inside a matching day,
    /// so the worst case is a few hundred iterations instead of scanning every
    /// minute of the year.
    pub fn next_after(&self, after: NaiveDateTime) -> Option<NaiveDateTime> {
        let start = after.with_second(0)?.with_nanosecond(0)? + Duration::minutes(1);
        let day: NaiveDate = start.date();
        for offset in 0..=MAX_SEARCH_DAYS {
            let Some(date) = day.checked_add_signed(Duration::days(offset)) else {
                return None;
            };
            if !self.months.contains(&(date.month() as u8)) || !self.day_matches(date) {
                continue;
            }
            for hour in &self.hours {
                for minute in &self.minutes {
                    let candidate = date.and_hms_opt(*hour as u32, *minute as u32, 0)?;
                    if candidate >= start {
                        return Some(candidate);
                    }
                }
            }
        }
        None
    }
}

/// `YYYY-MM-DDTHH:MM:SS`, the shape the plan table stores.
pub fn stamp(at: NaiveDateTime) -> String {
    at.format("%Y-%m-%dT%H:%M:%S").to_string()
}

pub fn parse_stamp(text: &str) -> Option<NaiveDateTime> {
    chrono::NaiveDateTime::parse_from_str(text, "%Y-%m-%dT%H:%M:%S").ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(text: &str) -> NaiveDateTime {
        NaiveDateTime::parse_from_str(text, "%Y-%m-%dT%H:%M:%S").expect("stamp")
    }

    #[test]
    fn daily_three_in_the_morning() {
        let schedule = parse("0 3 * * *").expect("schedule");
        assert_eq!(
            schedule.next_after(at("2026-12-15T10:00:00")),
            Some(at("2026-12-16T03:00:00"))
        );
        assert_eq!(
            schedule.next_after(at("2026-12-15T02:59:59")),
            Some(at("2026-12-15T03:00:00"))
        );
    }

    #[test]
    fn quarter_hour_and_lists() {
        let schedule = parse("*/15 * * * *").expect("schedule");
        assert_eq!(
            schedule.next_after(at("2026-12-15T10:07:00")),
            Some(at("2026-12-15T10:15:00"))
        );
        let listed = parse("5,35 8-9 * * *").expect("schedule");
        assert_eq!(
            listed.next_after(at("2026-12-15T09:36:00")),
            Some(at("2026-12-16T08:05:00"))
        );
    }

    #[test]
    fn first_of_month_and_weekday() {
        let monthly = parse("0 0 1 * *").expect("schedule");
        assert_eq!(
            monthly.next_after(at("2026-12-15T00:00:00")),
            Some(at("2027-01-01T00:00:00"))
        );
        // 2026-12-15 is a Tuesday; the next Monday is the 21st.
        let weekly = parse("30 2 * * 1").expect("schedule");
        assert_eq!(
            weekly.next_after(at("2026-12-15T00:00:00")),
            Some(at("2026-12-21T02:30:00"))
        );
        // Sunday can be written as 0 or 7.
        let sunday = parse("0 4 * * 7").expect("schedule");
        assert_eq!(
            sunday.next_after(at("2026-12-15T00:00:00")),
            Some(at("2026-12-20T04:00:00"))
        );
    }

    /// Vixie cron semantics: with both day fields restricted, either one matches.
    #[test]
    fn dom_and_dow_are_ored() {
        let either = parse("0 0 1 * 1").expect("schedule");
        // Next Monday (Dec 21) comes before the 1st of January.
        assert_eq!(
            either.next_after(at("2026-12-15T00:00:00")),
            Some(at("2026-12-21T00:00:00"))
        );
    }

    #[test]
    fn bad_expressions_are_refused() {
        assert!(parse("0 3 * *").is_err());
        assert!(parse("61 * * * *").is_err());
        assert!(parse("0 3 * * 8").is_err());
        assert!(parse("*/0 * * * *").is_err());
        assert!(parse("a * * * *").is_err());
    }
}

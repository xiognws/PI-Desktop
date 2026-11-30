//! What one request cost, computed from the model's own price.
//!
//! The Node runtime has always had this: pi-ai prices each request and the usage
//! panel reads the numbers. The Rust kernel reported four token counters and no
//! money, so a session on the kernel showed tokens and an empty cost row — the
//! panel's `cost` field was wired for a value nothing produced.
//!
//! Two decisions make this cheap and exact:
//!
//! * **Integer micro-dollars.** `Usage` is `Copy + Eq` and its tests compare by
//!   value; `f64` would take both away and make equality a tolerance question.
//!   Prices arrive as decimal dollars per million tokens, are converted once, and
//!   every cost after that is integer arithmetic.
//! * **No price means no cost.** A model without a catalog price reports no cost
//!   rather than zero: a confident `$0.00` is a worse lie than a blank.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::message::Usage;

/// One million tokens: catalog prices are quoted per this many.
pub const TOKENS_PER_MTOK: u64 = 1_000_000;

/// Micro-dollars per US dollar. 1_000_000 means a cost is exact to $0.000001.
pub const MICRO_UNITS_PER_USD: u64 = 1_000_000;

/// A request's cost, in micro-dollars. Mirrors `MessageUsageCost` once converted.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageCost {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub total: u64,
}

impl UsageCost {
    /// Add two costs. Both callers are per-request numbers folded into a turn.
    pub fn merge(&mut self, other: &UsageCost) {
        self.input = self.input.saturating_add(other.input);
        self.output = self.output.saturating_add(other.output);
        self.cache_read = self.cache_read.saturating_add(other.cache_read);
        self.cache_write = self.cache_write.saturating_add(other.cache_write);
        self.total = self.total.saturating_add(other.total);
    }
}

/// A model's price, in micro-dollars per million tokens.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ModelPrice {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
}

impl ModelPrice {
    /// Read a `provider.modelConfig.cost` object.
    ///
    /// The four numbers are dollars per million tokens, which is how every
    /// catalog quotes them. A missing or unusable number is zero — a provider
    /// that does not bill for cache writes is not an error — but an object with
    /// no usable number at all is `None`, because that is a model nobody priced.
    pub fn from_model_config(cost: &Value) -> Option<Self> {
        let object = cost.as_object()?;
        let read = |key: &str| {
            object
                .get(key)
                .and_then(Value::as_f64)
                .filter(|value| value.is_finite() && *value >= 0.0)
                .map(|value| (value * MICRO_UNITS_PER_USD as f64).round() as u64)
        };
        let input = read("input");
        let output = read("output");
        let cache_read = read("cacheRead");
        let cache_write = read("cacheWrite");
        if input.is_none() && output.is_none() && cache_read.is_none() && cache_write.is_none() {
            return None;
        }
        Some(Self {
            input: input.unwrap_or(0),
            output: output.unwrap_or(0),
            cache_read: cache_read.unwrap_or(0),
            cache_write: cache_write.unwrap_or(0),
        })
    }

    /// Price one request's usage.
    ///
    /// Reasoning tokens are billed inside output tokens, so they are not added
    /// here — the same rule the usage adapter follows for the token totals.
    pub fn cost_of(&self, usage: &Usage) -> UsageCost {
        let input = price_tokens(usage.input_tokens, self.input);
        let output = price_tokens(usage.output_tokens, self.output);
        let cache_read = price_tokens(usage.cache_read_tokens, self.cache_read);
        let cache_write = price_tokens(usage.cache_write_tokens, self.cache_write);
        UsageCost {
            input,
            output,
            cache_read,
            cache_write,
            total: input
                .saturating_add(output)
                .saturating_add(cache_read)
                .saturating_add(cache_write),
        }
    }
}

fn price_tokens(tokens: u64, micro_per_mtok: u64) -> u64 {
    if micro_per_mtok == 0 {
        return 0;
    }
    tokens.saturating_mul(micro_per_mtok) / TOKENS_PER_MTOK
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn usage(input: u64, output: u64, cache_read: u64) -> Usage {
        Usage {
            input_tokens: input,
            output_tokens: output,
            cache_read_tokens: cache_read,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
        }
    }

    #[test]
    fn a_million_tokens_at_three_dollars_is_three_dollars() {
        let price =
            ModelPrice::from_model_config(&json!({"input": 3.0, "output": 15.0})).expect("priced");
        let cost = price.cost_of(&usage(1_000_000, 0, 0));
        assert_eq!(cost.input, 3 * MICRO_UNITS_PER_USD);
        assert_eq!(cost.total, 3 * MICRO_UNITS_PER_USD);
    }

    #[test]
    fn cache_reads_are_priced_at_their_own_rate() {
        let price = ModelPrice::from_model_config(&json!({
            "input": 3.0, "output": 15.0, "cacheRead": 0.3
        }))
        .expect("priced");
        let cost = price.cost_of(&usage(0, 0, 2_000_000));
        assert_eq!(cost.cache_read, 600_000, "2M tokens at $0.30/MTok is $0.60");
        assert_eq!(cost.total, 600_000);
    }

    #[test]
    fn the_total_is_the_sum_of_the_four_components() {
        let price = ModelPrice::from_model_config(&json!({
            "input": 1.0, "output": 2.0, "cacheRead": 0.5, "cacheWrite": 0.25
        }))
        .expect("priced");
        let mut usage = usage(1_000_000, 1_000_000, 1_000_000);
        usage.cache_write_tokens = 1_000_000;
        let cost = price.cost_of(&usage);
        assert_eq!(
            cost.total,
            cost.input + cost.output + cost.cache_read + cost.cache_write
        );
        assert_eq!(cost.total, 3_750_000, "$1 + $2 + $0.50 + $0.25");
    }

    #[test]
    fn a_model_without_a_price_has_no_cost_rather_than_a_zero_one() {
        assert!(ModelPrice::from_model_config(&json!({})).is_none());
        assert!(ModelPrice::from_model_config(&json!("free")).is_none());
        assert!(ModelPrice::from_model_config(&json!(null)).is_none());
    }

    #[test]
    fn partly_priced_models_are_allowed_and_missing_fields_cost_nothing() {
        let price = ModelPrice::from_model_config(&json!({"input": 2.0})).expect("priced");
        let cost = price.cost_of(&usage(1_000_000, 1_000_000, 0));
        assert_eq!(cost.input, 2 * MICRO_UNITS_PER_USD);
        assert_eq!(cost.output, 0, "an unpriced direction is not billed");
    }

    #[test]
    fn nonsense_numbers_are_ignored_instead_of_poisoning_the_total() {
        let price = ModelPrice::from_model_config(&json!({
            "input": -1.0, "output": 4.0, "cacheRead": 0.0
        }))
        .expect("output is still usable");
        assert_eq!(price.input, 0, "a negative price is dropped");
        assert_eq!(price.output, 4 * MICRO_UNITS_PER_USD);
    }

    #[test]
    fn costs_add_up_across_the_requests_of_one_turn() {
        let price =
            ModelPrice::from_model_config(&json!({"input": 1.0, "output": 1.0})).expect("priced");
        let mut total = price.cost_of(&usage(1_000_000, 0, 0));
        total.merge(&price.cost_of(&usage(0, 1_000_000, 0)));
        assert_eq!(total.input, MICRO_UNITS_PER_USD);
        assert_eq!(total.output, MICRO_UNITS_PER_USD);
        assert_eq!(total.total, 2 * MICRO_UNITS_PER_USD);
    }
}

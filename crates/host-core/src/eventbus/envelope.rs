//! Event envelopes.
//!
//! An envelope is everything the bus needs to route a signal and nothing about
//! what it means. `target` is an opaque string the producer and consumer agree
//! on (a session id, a task id, a workspace path); the bus never interprets it.

use std::time::{Duration, Instant};

/// How strongly a signal asks for the consumer's attention.
///
/// Ordering matters: a batch takes the strongest delivery among its members, so
/// a view-only hint riding along with a wake request does not weaken it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Delivery {
    /// Repaint something; the underlying state already changed.
    View,
    /// Re-read state, but do not start a model turn.
    Refresh,
    /// Start (or continue) a model turn.
    Wake,
}

impl Delivery {
    /// Stable name for logging and status payloads.
    pub fn as_str(self) -> &'static str {
        match self {
            Delivery::View => "view",
            Delivery::Refresh => "refresh",
            Delivery::Wake => "wake",
        }
    }
}

/// One signal on the bus.
#[derive(Debug, Clone)]
pub struct Envelope {
    /// Deduplication key. An empty id disables dedup for this envelope.
    pub event_id: String,
    /// Opaque destination; `None` broadcasts.
    pub target: Option<String>,
    /// Attention strength.
    pub delivery: Delivery,
    /// Text handed to the consumer (model context or log line).
    pub text: String,
    /// When the event was produced.
    pub created_at: Instant,
    /// Drop the event if it is still unbatched after this long.
    pub ttl: Option<Duration>,
}

impl Envelope {
    /// Build an envelope stamped at `now` with no expiry.
    pub fn new(event_id: impl Into<String>, delivery: Delivery, text: impl Into<String>) -> Self {
        Self {
            event_id: event_id.into(),
            target: None,
            delivery,
            text: text.into(),
            created_at: Instant::now(),
            ttl: None,
        }
    }

    /// Address the envelope to one target.
    pub fn for_target(mut self, target: impl Into<String>) -> Self {
        self.target = Some(target.into());
        self
    }

    /// Give the envelope an expiry.
    pub fn with_ttl(mut self, ttl: Duration) -> Self {
        self.ttl = Some(ttl);
        self
    }

    /// True when `now` is at or past this envelope's expiry.
    pub fn is_expired(&self, now: Instant) -> bool {
        match self.ttl {
            Some(ttl) => now.saturating_duration_since(self.created_at) >= ttl,
            None => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delivery_is_ordered_by_strength() {
        assert!(Delivery::Wake > Delivery::Refresh);
        assert!(Delivery::Refresh > Delivery::View);
    }

    #[test]
    fn envelope_without_ttl_never_expires() {
        let env = Envelope::new("e1", Delivery::View, "x");
        assert!(!env.is_expired(env.created_at + Duration::from_secs(3600)));
    }

    #[test]
    fn envelope_expires_after_its_ttl() {
        let env = Envelope::new("e1", Delivery::View, "x").with_ttl(Duration::from_millis(10));
        assert!(!env.is_expired(env.created_at));
        assert!(env.is_expired(env.created_at + Duration::from_millis(10)));
    }

    #[test]
    fn for_target_sets_destination() {
        let env = Envelope::new("e1", Delivery::Wake, "x").for_target("session-1");
        assert_eq!(env.target.as_deref(), Some("session-1"));
    }
}

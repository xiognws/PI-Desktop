//! Event bus: dedup, expiry and batch coalescing.
//!
//! The problem this solves is small but sharp. Several producers announce
//! state changes that arrive within milliseconds of one another — a background
//! task settles, a transcript file grows, a subagent finishes — and a consumer
//! that reacts to each one rebuilds context and starts a model turn per signal.
//! Coalescing collapses them into one wake per target.
//!
//! Three responsibilities, and only three:
//!
//! - **Dedup** — an event id seen within [`EVENT_ID_TTL`] is dropped.
//! - **Expiry** — an event whose own TTL elapsed before it was batched is
//!   dropped; a stale wake is worse than no wake.
//! - **Batching** — events sharing a target inside one [`DRAIN_WINDOW`] window
//!   leave as a single [`WakeBatch`].
//!
//! The bus knows nothing about sessions, tasks or models: `target` is an opaque
//! string, and the consumer decides what a batch means.
//!
//! Threading. [`publish`] is one `mpsc::send` and never blocks on work, so it is
//! safe on a hot path. A single named drain thread does the coalescing. The
//! consumer drains non-blocking batches from the receiver [`Bus::take_batches`]
//! returns.
//!
//! Wiring. Nothing here is connected to the RPC surface yet. Call
//! [`init`] once at startup, [`publish`] from producers, and keep the receiver
//! returned by [`take_batches`] on the loop that owns the turn machinery.

pub mod envelope;

use std::collections::HashMap;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

pub use envelope::{Delivery, Envelope};

/// Coalescing window. Measured from the first event of a group, so a steady
/// trickle still flushes: the window bounds latency, it does not extend.
pub const DRAIN_WINDOW: Duration = Duration::from_millis(500);

/// How long an event id is remembered for dedup.
pub const EVENT_ID_TTL: Duration = Duration::from_secs(60);

/// Upper bound on the dedup table before it is cleared wholesale. Real traffic
/// is tens of entries inside the TTL, so hitting this means something is wrong
/// upstream — dropping the table is safe because dedup is best-effort.
const SEEN_LIMIT: usize = 4096;

/// Events for one target, flushed together.
#[derive(Debug, Clone)]
pub struct WakeBatch {
    /// Destination these events were addressed to; `None` is the broadcast
    /// bucket.
    pub target: Option<String>,
    /// Events in arrival order.
    pub events: Vec<Envelope>,
}

impl WakeBatch {
    /// The strongest delivery in the batch, or `None` when it is empty.
    pub fn delivery(&self) -> Option<Delivery> {
        self.events.iter().map(|e| e.delivery).max()
    }

    /// Text for the consumer, one event per line.
    ///
    /// When the batch carries at least one non-view event, view-only lines are
    /// dropped: they describe a repaint the stronger events already cause, and
    /// leaving them in only pads the model's context.
    pub fn text(&self) -> String {
        let has_strong = self.events.iter().any(|e| e.delivery != Delivery::View);
        let mut out = String::new();
        for event in &self.events {
            if has_strong && event.delivery == Delivery::View {
                continue;
            }
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str(&event.text);
        }
        out
    }

    /// True when this batch asks for a model turn.
    pub fn wants_wake(&self) -> bool {
        self.delivery() == Some(Delivery::Wake)
    }
}

/// A running bus. One instance owns one drain thread.
pub struct Bus {
    tx: Sender<Envelope>,
    batches: Mutex<Option<Receiver<WakeBatch>>>,
    drain: Mutex<Option<JoinHandle<()>>>,
}

impl Bus {
    /// Start a bus with an explicit coalescing window. Production uses
    /// [`DRAIN_WINDOW`]; tests use something short.
    pub fn start(window: Duration) -> Self {
        let (env_tx, env_rx) = mpsc::channel::<Envelope>();
        let (batch_tx, batch_rx) = mpsc::channel::<WakeBatch>();
        let handle = std::thread::Builder::new()
            .name("pi-eventbus-drain".into())
            .spawn(move || drain_loop(env_rx, batch_tx, window))
            .ok();
        Self {
            tx: env_tx,
            batches: Mutex::new(Some(batch_rx)),
            drain: Mutex::new(handle),
        }
    }

    /// Hand over the batch receiver. Answers `None` on a second call: batches
    /// have exactly one consumer.
    pub fn take_batches(&self) -> Option<Receiver<WakeBatch>> {
        self.batches.lock().ok().and_then(|mut slot| slot.take())
    }

    /// Queue one event. Cheap enough for a hot path; a closed bus drops it.
    pub fn publish(&self, event: Envelope) -> bool {
        self.tx.send(event).is_ok()
    }

    /// Stop the drain thread. Remaining events are discarded.
    pub fn shutdown(&self) {
        // Replacing the sender is not possible through `&self`, so closing is
        // signalled by dropping the receiver side: the caller drops the `Bus`.
        if let Ok(mut slot) = self.drain.lock() {
            if let Some(handle) = slot.take() {
                // The thread exits when both channel ends go away; asking it to
                // join here would need the sender dropped first, so just detach.
                drop(handle);
            }
        }
    }
}

fn drain_loop(env_rx: Receiver<Envelope>, batch_tx: Sender<WakeBatch>, window: Duration) {
    let mut seen: HashMap<String, Instant> = HashMap::new();
    loop {
        let Ok(first) = env_rx.recv() else {
            return;
        };
        let mut buffer = vec![first];
        let deadline = Instant::now() + window;
        loop {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            if remaining.is_zero() {
                break;
            }
            match env_rx.recv_timeout(remaining) {
                Ok(event) => buffer.push(event),
                Err(RecvTimeoutError::Timeout) => break,
                // Disconnected: flush what we have, then the next `recv` ends it.
                Err(RecvTimeoutError::Disconnected) => break,
            }
        }
        if emit(buffer, &mut seen, &batch_tx).is_err() {
            return;
        }
    }
}

/// Dedup, expire and group one window's events, then send one batch per target.
fn emit(
    buffer: Vec<Envelope>,
    seen: &mut HashMap<String, Instant>,
    batch_tx: &Sender<WakeBatch>,
) -> Result<(), ()> {
    let now = Instant::now();
    seen.retain(|_, at| now.saturating_duration_since(*at) < EVENT_ID_TTL);
    if seen.len() >= SEEN_LIMIT {
        seen.clear();
    }

    let mut groups: HashMap<Option<String>, Vec<Envelope>> = HashMap::new();
    for event in buffer {
        if event.is_expired(now) {
            continue;
        }
        if !event.event_id.is_empty() {
            if seen.contains_key(&event.event_id) {
                continue;
            }
            seen.insert(event.event_id.clone(), now);
        }
        groups.entry(event.target.clone()).or_default().push(event);
    }

    // Sorted so batch order is deterministic; `None` (broadcast) sorts first.
    let mut targets: Vec<Option<String>> = groups.keys().cloned().collect();
    targets.sort();
    for target in targets {
        let Some(events) = groups.remove(&target) else {
            continue;
        };
        if events.is_empty() {
            continue;
        }
        batch_tx
            .send(WakeBatch { target, events })
            .map_err(|_| ())?;
    }
    Ok(())
}

/// Process-wide bus, installed once by [`init`].
static GLOBAL: OnceLock<Bus> = OnceLock::new();

/// Install the process-wide bus with the default window.
///
/// Returns `true` when this call installed it and `false` when a bus was
/// already running — a second install is a no-op, not an error, so a restart of
/// the surrounding subsystem does not need to special-case it.
pub fn init() -> bool {
    GLOBAL.set(Bus::start(DRAIN_WINDOW)).is_ok()
}

/// Publish on the process-wide bus. `false` when no bus is installed yet, in
/// which case the event is dropped: there is no consumer to catch up later, and
/// replaying stale wakes on startup would be worse than losing them.
pub fn publish(event: Envelope) -> bool {
    match GLOBAL.get() {
        Some(bus) => bus.publish(event),
        None => false,
    }
}

/// Take the process-wide batch receiver, or `None` when there is no bus or the
/// receiver was already taken.
pub fn take_batches() -> Option<Receiver<WakeBatch>> {
    GLOBAL.get().and_then(|bus| bus.take_batches())
}

/// True once [`init`] succeeded.
pub fn is_running() -> bool {
    GLOBAL.get().is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Short window so the tests do not spend half a second each.
    const TEST_WINDOW: Duration = Duration::from_millis(20);

    fn next_batch(rx: &Receiver<WakeBatch>) -> Option<WakeBatch> {
        rx.recv_timeout(Duration::from_millis(2_000)).ok()
    }

    #[test]
    fn collapses_events_for_one_target_into_a_batch() {
        let bus = Bus::start(TEST_WINDOW);
        let rx = bus.take_batches().expect("receiver");
        for id in ["a", "b", "c"] {
            bus.publish(Envelope::new(id, Delivery::Refresh, id).for_target("t1"));
        }
        let batch = next_batch(&rx).expect("one batch");
        assert_eq!(batch.target.as_deref(), Some("t1"));
        assert_eq!(batch.events.len(), 3);
        assert!(rx.recv_timeout(TEST_WINDOW * 4).is_err(), "no second batch");
    }

    #[test]
    fn separates_targets() {
        let bus = Bus::start(TEST_WINDOW);
        let rx = bus.take_batches().expect("receiver");
        bus.publish(Envelope::new("a", Delivery::Wake, "a").for_target("t1"));
        bus.publish(Envelope::new("b", Delivery::Wake, "b").for_target("t2"));
        let first = next_batch(&rx).expect("first batch");
        let second = next_batch(&rx).expect("second batch");
        let mut targets = vec![first.target.clone(), second.target.clone()];
        targets.sort();
        assert_eq!(
            targets,
            vec![Some("t1".to_string()), Some("t2".to_string())]
        );
    }

    #[test]
    fn duplicate_event_ids_are_dropped() {
        let bus = Bus::start(TEST_WINDOW);
        let rx = bus.take_batches().expect("receiver");
        bus.publish(Envelope::new("same", Delivery::Wake, "first").for_target("t1"));
        bus.publish(Envelope::new("same", Delivery::Wake, "second").for_target("t1"));
        let batch = next_batch(&rx).expect("batch");
        assert_eq!(batch.events.len(), 1);
        assert_eq!(batch.events[0].text, "first");
    }

    #[test]
    fn empty_event_id_is_not_deduplicated() {
        let bus = Bus::start(TEST_WINDOW);
        let rx = bus.take_batches().expect("receiver");
        bus.publish(Envelope::new("", Delivery::View, "one").for_target("t1"));
        bus.publish(Envelope::new("", Delivery::View, "two").for_target("t1"));
        let batch = next_batch(&rx).expect("batch");
        assert_eq!(batch.events.len(), 2);
    }

    #[test]
    fn expired_events_are_dropped() {
        let bus = Bus::start(TEST_WINDOW);
        let rx = bus.take_batches().expect("receiver");
        bus.publish(
            Envelope::new("stale", Delivery::Wake, "stale")
                .for_target("t1")
                .with_ttl(Duration::ZERO),
        );
        assert!(
            rx.recv_timeout(TEST_WINDOW * 6).is_err(),
            "an expired event must not produce a batch"
        );
    }

    #[test]
    fn batch_delivery_is_the_strongest_member() {
        let bus = Bus::start(TEST_WINDOW);
        let rx = bus.take_batches().expect("receiver");
        bus.publish(Envelope::new("v", Delivery::View, "view").for_target("t1"));
        bus.publish(Envelope::new("r", Delivery::Refresh, "refresh").for_target("t1"));
        let batch = next_batch(&rx).expect("batch");
        assert_eq!(batch.delivery(), Some(Delivery::Refresh));
        assert!(!batch.wants_wake());
    }

    #[test]
    fn wake_batch_text_drops_view_lines() {
        let bus = Bus::start(TEST_WINDOW);
        let rx = bus.take_batches().expect("receiver");
        bus.publish(Envelope::new("v", Delivery::View, "paint").for_target("t1"));
        bus.publish(Envelope::new("w", Delivery::Wake, "task done").for_target("t1"));
        let batch = next_batch(&rx).expect("batch");
        assert_eq!(batch.text(), "task done");
    }

    #[test]
    fn view_only_batch_keeps_its_text() {
        let bus = Bus::start(TEST_WINDOW);
        let rx = bus.take_batches().expect("receiver");
        bus.publish(Envelope::new("v1", Delivery::View, "a").for_target("t1"));
        bus.publish(Envelope::new("v2", Delivery::View, "b").for_target("t1"));
        let batch = next_batch(&rx).expect("batch");
        assert_eq!(batch.text(), "a\nb");
    }

    #[test]
    fn broadcast_bucket_has_no_target() {
        let bus = Bus::start(TEST_WINDOW);
        let rx = bus.take_batches().expect("receiver");
        bus.publish(Envelope::new("g", Delivery::Refresh, "global"));
        let batch = next_batch(&rx).expect("batch");
        assert_eq!(batch.target, None);
    }

    #[test]
    fn receiver_is_handed_out_only_once() {
        let bus = Bus::start(TEST_WINDOW);
        assert!(bus.take_batches().is_some());
        assert!(bus.take_batches().is_none());
    }

    #[test]
    fn publishing_without_a_consumer_is_dropped_quietly() {
        let bus = Bus::start(TEST_WINDOW);
        // No `take_batches`: the batch channel has no reader, and the drain
        // thread must simply exit rather than panic.
        bus.publish(Envelope::new("a", Delivery::Wake, "x").for_target("t1"));
        std::thread::sleep(TEST_WINDOW * 3);
    }
}

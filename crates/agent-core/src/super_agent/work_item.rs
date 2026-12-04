//! The work item: the thing a person actually watches.
//!
//! A worker is a context and a stop button; a thread is a subject. Neither is what
//! someone asks about at 6pm — "what is this thing doing, and is it waiting on me?"
//! That question has one subject: the work item. It is what a card in the task dock
//! stands for, and it is the unit that subscribes to a thread, so a later event on
//! that thread reaches its worker directly and never goes past the router again.
//!
//! # The stage is derived, never stored
//!
//! Upstream's execution model (`docs/003-execution.md`) has one stage per open item,
//! read top to bottom, first matching row wins:
//!
//! | Stage | Condition |
//! | --- | --- |
//! | `person / delivery` | delivering an input to the executor failed and is being retried |
//! | `person / answer` | the executor has an attention |
//! | `person / review` | the latest report is `ready` |
//! | `person / blocked`, `person / failed` | the latest report is `blocked` or `failed`, and no person's message reached the item since |
//! | `working / queued` | no assignment, or a pending one |
//! | `idle` | the latest report is `waiting`, or the assignment ended |
//! | `working` | everything else |
//!
//! Two rows are deliberately absent from [`WorkItemStage`] because nothing in this
//! kernel can produce their condition yet: there is no outbox retry loop for an
//! undelivered input, and there is no attention concept for a worker to raise. A
//! stage nobody can reach is a lie in a panel; when P3 gives the supervisor an
//! outbox and P6 gives workers a question channel, the rows get added here.
//!
//! Everything else is a pure function of facts the supervisor already holds, which
//! is the point: a stored stage drifts from the reports that produced it, a derived
//! one cannot.

use serde::{Deserialize, Serialize};

use super::trigger::ThreadKey;
use super::worker::{WorkerRecord, WorkerReport, WorkerStatus};

/// How many characters of a title a card shows before the CSS truncates it.
pub const WORK_ITEM_MAX_TITLE_CHARS: usize = 80;

/// What an open item is waiting for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkItemStage {
    /// No worker yet, or events waiting for a turn. Upstream's `working / queued`.
    Queued,
    /// A turn is running. Upstream's `working`.
    Working,
    /// A turn finished and nothing is outstanding: the next event on the thread
    /// continues the item. Upstream's `idle`.
    Idle,
    /// The latest report is a completed turn with nobody having answered it since.
    /// Upstream's `person / review` — the item is waiting on a person to read it.
    AwaitingReview,
    /// The latest report is a failure nobody has answered since. Upstream's
    /// `person / blocked, failed`.
    Failed,
    /// A person stopped it. Terminal: the record stays so the card can say so, and
    /// the item's authority is gone.
    Stopped,
}

impl WorkItemStage {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Working => "working",
            Self::Idle => "idle",
            Self::AwaitingReview => "awaiting_review",
            Self::Failed => "failed",
            Self::Stopped => "stopped",
        }
    }

    /// Whether the item is waiting on a person rather than on the machine. This is
    /// the only distinction a card needs to sort on.
    pub fn waits_on_person(&self) -> bool {
        matches!(self, Self::AwaitingReview | Self::Failed | Self::Stopped)
    }

    /// Whether the item can still change on its own.
    pub fn is_terminal(&self) -> bool {
        matches!(self, Self::Stopped)
    }
}

/// The facts one stage row reads. A struct rather than five parameters so a test can
/// name the one fact it is about.
#[derive(Debug, Clone, Copy, Default)]
pub struct ItemFacts<'a> {
    pub stopped: bool,
    /// `None` when no worker has been assigned yet.
    pub worker_status: Option<WorkerStatus>,
    /// Events delivered to the worker and not yet taken into a turn.
    pub pending_events: usize,
    /// A turn is being run right now.
    pub in_flight: bool,
    pub report: Option<&'a WorkerReport>,
    /// An event arrived after that report, so it no longer describes the item.
    pub input_since_report: bool,
}

/// The seven-row table, minus the two rows this kernel cannot produce yet.
pub fn derive_stage(facts: ItemFacts<'_>) -> WorkItemStage {
    if facts.stopped {
        return WorkItemStage::Stopped;
    }

    // Rows above `working / queued`: a report that nobody has answered yet is what
    // the item is waiting for, whatever the worker happens to be doing now.
    if let Some(report) = facts.report {
        if !facts.input_since_report {
            match report.status {
                WorkerStatus::Settled => return WorkItemStage::AwaitingReview,
                WorkerStatus::Failed => return WorkItemStage::Failed,
                // `waiting` is the idle row below, and a stopped worker has no
                // report worth showing: its slot was released for a new assignment.
                WorkerStatus::Waiting | WorkerStatus::Stopped | WorkerStatus::Running => {}
            }
        }
    }

    match facts.worker_status {
        // No assignment: the item is queued for one.
        None => WorkItemStage::Queued,
        // An assignment with nothing taken into a turn yet.
        Some(_) if facts.pending_events > 0 && !facts.in_flight => WorkItemStage::Queued,
        Some(WorkerStatus::Waiting) => WorkItemStage::Idle,
        Some(WorkerStatus::Stopped | WorkerStatus::Settled) => {
            // The worker is gone or done and nothing is pending: a new event is what
            // would continue the item.
            WorkItemStage::Idle
        }
        Some(WorkerStatus::Failed) => WorkItemStage::Failed,
        Some(WorkerStatus::Running) => WorkItemStage::Working,
    }
}

/// One open item. Serializable because it outlives the process (ADR 0436): the
/// stage is not part of it, only the facts a stage is derived from.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItem {
    pub id: String,
    /// The thread this item subscribed to: what makes a later event reach its worker
    /// without a router decision.
    pub thread_key: ThreadKey,
    pub title: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_id: Option<String>,
    /// Events this item has answered.
    pub events: usize,
    /// The newest worker report, kept so a card can show what was said even after a
    /// new input made it no longer describe the item.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_report: Option<WorkerReport>,
    /// When the newest input arrived after `last_report`. Cleared when a report is
    /// recorded, so "nobody has answered this yet" stays a comparison and not a
    /// second state machine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_since_report_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stopped_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<String>,
}

impl WorkItem {
    fn new(id: impl Into<String>, thread_key: ThreadKey, title: &str, now_ms: i64) -> Self {
        Self {
            id: id.into(),
            thread_key,
            title: bounded_title(title),
            created_at_ms: now_ms,
            updated_at_ms: now_ms,
            worker_id: None,
            events: 0,
            last_report: None,
            input_since_report_ms: None,
            stopped_at_ms: None,
            stop_reason: None,
        }
    }

    pub fn is_stopped(&self) -> bool {
        self.stopped_at_ms.is_some()
    }

    /// This item's stage, derived from what it holds plus the worker's live state.
    pub fn stage(&self, worker: Option<&WorkerRecord>) -> WorkItemStage {
        let (worker_status, pending_events, in_flight) = match worker {
            Some(record) => (Some(record.status), record.inbox.len(), record.in_flight),
            None => (None, 0, false),
        };
        derive_stage(ItemFacts {
            stopped: self.is_stopped(),
            worker_status,
            pending_events,
            in_flight,
            report: self.last_report.as_ref(),
            input_since_report: self.input_since_report_ms.is_some(),
        })
    }

    /// The item answered an event of `kind`.
    fn note_event(&mut self, now_ms: i64) {
        self.events += 1;
        self.updated_at_ms = now_ms;
        if self.last_report.is_some() {
            // Any input supersedes the report above the `working / queued` rows: the
            // thing the report described is over.
            self.input_since_report_ms = Some(now_ms);
        }
    }

    fn attach_worker(&mut self, worker_id: &str, now_ms: i64) {
        self.worker_id = Some(worker_id.to_string());
        self.updated_at_ms = now_ms;
    }

    fn note_report(&mut self, report: &WorkerReport) {
        self.last_report = Some(report.clone());
        self.input_since_report_ms = None;
        self.updated_at_ms = report.at_ms;
    }
}

fn bounded_title(title: &str) -> String {
    let line = title.lines().next().unwrap_or("").trim();
    let bounded: String = line.chars().take(WORK_ITEM_MAX_TITLE_CHARS).collect();
    if bounded.is_empty() {
        "untitled work".to_string()
    } else {
        bounded
    }
}

/// The open items, oldest first.
///
/// One item per thread: a thread is a subject, and two cards for one subject is the
/// panel contradicting itself. An item is opened when a thread first gets work and
/// closes only when it is stopped — the record is what the card keeps showing.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(transparent)]
pub struct WorkItemStore {
    items: Vec<WorkItem>,
}

impl WorkItemStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn len(&self) -> usize {
        self.items.len()
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    pub fn iter(&self) -> impl Iterator<Item = &WorkItem> {
        self.items.iter()
    }

    pub fn get(&self, id: &str) -> Option<&WorkItem> {
        self.items.iter().find(|item| item.id == id)
    }

    pub fn by_thread(&self, thread_key: &ThreadKey) -> Option<&WorkItem> {
        self.items
            .iter()
            .find(|item| &item.thread_key == thread_key)
    }

    /// The item for a thread, opened if this thread has none yet. A stopped item is
    /// not reopened: its authority is gone, and continuing the thread is a new
    /// assignment with its own stop button.
    pub fn open(&mut self, thread_key: &ThreadKey, title: &str, now_ms: i64) -> &mut WorkItem {
        if let Some(index) = self
            .items
            .iter()
            .position(|item| &item.thread_key == thread_key && !item.is_stopped())
        {
            return &mut self.items[index];
        }
        let id = self.next_id();
        self.items
            .push(WorkItem::new(id, thread_key.clone(), title, now_ms));
        self.items.last_mut().expect("just pushed")
    }

    /// `item-<n>`, monotonic across a restore: the counter is read off the ids that
    /// are already there rather than from `len()`, which a stopped item would skew.
    fn next_id(&self) -> String {
        let highest = self
            .items
            .iter()
            .filter_map(|item| item.id.strip_prefix("item-"))
            .filter_map(|suffix| suffix.parse::<u64>().ok())
            .max()
            .unwrap_or(0);
        format!("item-{}", highest + 1)
    }

    pub fn note_event(&mut self, thread_key: &ThreadKey, now_ms: i64) -> Option<&WorkItem> {
        let item = self
            .items
            .iter_mut()
            .find(|item| &item.thread_key == thread_key && !item.is_stopped())?;
        item.note_event(now_ms);
        Some(item)
    }

    pub fn attach_worker(&mut self, thread_key: &ThreadKey, worker_id: &str, now_ms: i64) {
        if let Some(item) = self
            .items
            .iter_mut()
            .find(|item| &item.thread_key == thread_key && !item.is_stopped())
        {
            item.attach_worker(worker_id, now_ms);
        }
    }

    /// A report belongs to the item of its thread, whether or not the item was opened
    /// before the worker existed.
    pub fn note_report(&mut self, report: &WorkerReport) {
        if let Some(item) = self
            .items
            .iter_mut()
            .find(|item| item.thread_key == report.thread_key)
        {
            item.note_report(report);
        }
    }

    /// Stop one item. Returns the item's worker id when it had one, so the caller can
    /// cancel the turn in flight.
    pub fn stop(&mut self, id: &str, reason: &str, now_ms: i64) -> Option<Option<String>> {
        let item = self.items.iter_mut().find(|item| item.id == id)?;
        if item.is_stopped() {
            return Some(item.worker_id.clone());
        }
        item.stopped_at_ms = Some(now_ms);
        item.stop_reason = Some(reason.to_string());
        item.updated_at_ms = now_ms;
        Some(item.worker_id.clone())
    }

    /// Every item with its derived stage, newest activity first — the order a card
    /// list wants.
    pub fn views<'a>(
        &self,
        worker: impl Fn(&str) -> Option<&'a WorkerRecord>,
    ) -> Vec<WorkItemView> {
        let mut views: Vec<WorkItemView> = self
            .items
            .iter()
            .map(|item| {
                let record = item.worker_id.as_deref().and_then(&worker);
                WorkItemView {
                    id: item.id.clone(),
                    thread_key: item.thread_key.as_str().to_string(),
                    title: item.title.clone(),
                    stage: item.stage(record),
                    worker_id: item.worker_id.clone(),
                    events: item.events,
                    created_at_ms: item.created_at_ms,
                    updated_at_ms: item.updated_at_ms,
                    report: item.last_report.clone(),
                    stop_reason: item.stop_reason.clone(),
                    rule: record.and_then(|record| record.provisional_rule.clone()),
                }
            })
            .collect();
        views.sort_by_key(|view| std::cmp::Reverse(view.updated_at_ms));
        views
    }
}

/// One item as a panel reads it: the stage and the last thing that was said.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkItemView {
    pub id: String,
    pub thread_key: String,
    pub title: String,
    pub stage: WorkItemStage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_id: Option<String>,
    pub events: usize,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report: Option<WorkerReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<String>,
    /// The written rule that started this item's worker, when a rule did: the answer
    /// to "why is this running", on the card itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn report(status: WorkerStatus, at_ms: i64) -> WorkerReport {
        WorkerReport {
            worker_id: "worker-1".to_string(),
            name: "worker".to_string(),
            thread_key: ThreadKey::new("thread-1"),
            status,
            text: "done".to_string(),
            at_ms,
        }
    }

    fn facts<'a>(status: Option<WorkerStatus>, report: Option<&'a WorkerReport>) -> ItemFacts<'a> {
        ItemFacts {
            stopped: false,
            worker_status: status,
            pending_events: 0,
            in_flight: false,
            report,
            input_since_report: false,
        }
    }

    #[test]
    fn a_thread_with_no_worker_is_queued() {
        assert_eq!(derive_stage(facts(None, None)), WorkItemStage::Queued);
    }

    #[test]
    fn an_event_waiting_for_a_turn_is_queued_not_idle() {
        let mut facts = facts(Some(WorkerStatus::Waiting), None);
        facts.pending_events = 2;
        assert_eq!(derive_stage(facts), WorkItemStage::Queued);
    }

    #[test]
    fn a_turn_in_flight_is_working_even_with_events_behind_it() {
        let mut facts = facts(Some(WorkerStatus::Running), None);
        facts.pending_events = 3;
        facts.in_flight = true;
        assert_eq!(derive_stage(facts), WorkItemStage::Working);
    }

    #[test]
    fn a_worker_with_nothing_outstanding_is_idle() {
        assert_eq!(
            derive_stage(facts(Some(WorkerStatus::Waiting), None)),
            WorkItemStage::Idle
        );
    }

    #[test]
    fn a_settled_report_waits_for_review_until_an_input_supersedes_it() {
        let settled = report(WorkerStatus::Settled, 100);
        assert_eq!(
            derive_stage(facts(Some(WorkerStatus::Waiting), Some(&settled))),
            WorkItemStage::AwaitingReview
        );
        // The same facts with an input after the report: the item is live again.
        let mut superseded = facts(Some(WorkerStatus::Running), Some(&settled));
        superseded.input_since_report = true;
        assert_eq!(derive_stage(superseded), WorkItemStage::Working);
    }

    #[test]
    fn a_failed_report_waits_on_a_person_until_someone_writes() {
        let failed = report(WorkerStatus::Failed, 100);
        assert_eq!(
            derive_stage(facts(Some(WorkerStatus::Failed), Some(&failed))),
            WorkItemStage::Failed
        );
        let mut superseded = facts(Some(WorkerStatus::Waiting), Some(&failed));
        superseded.input_since_report = true;
        assert_eq!(derive_stage(superseded), WorkItemStage::Idle);
    }

    #[test]
    fn a_waiting_report_leaves_the_item_idle() {
        let waiting = report(WorkerStatus::Waiting, 100);
        assert_eq!(
            derive_stage(facts(Some(WorkerStatus::Waiting), Some(&waiting))),
            WorkItemStage::Idle
        );
    }

    #[test]
    fn stopping_wins_over_every_other_row() {
        let settled = report(WorkerStatus::Settled, 100);
        let mut facts = facts(Some(WorkerStatus::Running), Some(&settled));
        facts.stopped = true;
        facts.in_flight = true;
        assert_eq!(derive_stage(facts), WorkItemStage::Stopped);
    }

    #[test]
    fn a_person_waiting_stage_is_what_a_card_sorts_on() {
        assert!(WorkItemStage::AwaitingReview.waits_on_person());
        assert!(WorkItemStage::Failed.waits_on_person());
        assert!(!WorkItemStage::Working.waits_on_person());
        assert!(WorkItemStage::Stopped.is_terminal());
        assert!(!WorkItemStage::Queued.is_terminal());
    }

    #[test]
    fn one_item_per_thread_and_a_stop_does_not_reopen_it() {
        let mut store = WorkItemStore::new();
        let thread = ThreadKey::new("thread-1");
        let first = store.open(&thread, "", 10).id.clone();
        assert_eq!(first, "item-1");
        assert_eq!(store.open(&thread, "again", 20).id, "item-1");
        assert_eq!(store.len(), 1);
        assert_eq!(store.get("item-1").unwrap().title, "untitled work");

        store.stop(&first, "a person stopped it", 30).unwrap();
        // A stopped item is not reopened: the new work gets its own stop button.
        let second = store.open(&thread, "next", 40).id.clone();
        assert_eq!(second, "item-2");
        assert_eq!(store.len(), 2);
        assert!(store.get(&first).unwrap().is_stopped());
    }

    #[test]
    fn ids_do_not_repeat_after_a_restore() {
        let mut store = WorkItemStore::new();
        store.open(&ThreadKey::new("a"), "a", 1);
        store.open(&ThreadKey::new("b"), "b", 2);
        let restored: WorkItemStore =
            serde_json::from_str(&serde_json::to_string(&store).unwrap()).unwrap();
        let mut restored = restored;
        assert_eq!(restored.open(&ThreadKey::new("c"), "c", 3).id, "item-3");
    }

    #[test]
    fn a_report_lands_on_its_threads_item_and_an_input_supersedes_it() {
        let mut store = WorkItemStore::new();
        let thread = ThreadKey::new("thread-1");
        store.open(&thread, "fix the build", 10);
        store.attach_worker(&thread, "worker-1", 11);
        store.note_event(&thread, 12);
        store.note_report(&report(WorkerStatus::Settled, 20));

        let item = store.by_thread(&thread).unwrap();
        assert_eq!(item.events, 1);
        assert_eq!(item.input_since_report_ms, None);
        assert_eq!(item.stage(None), WorkItemStage::AwaitingReview);

        store.note_event(&thread, 30);
        let item = store.by_thread(&thread).unwrap();
        assert_eq!(item.input_since_report_ms, Some(30));
        assert!(!item.stage(None).waits_on_person());
        // The report is kept for the card even though it no longer describes the item.
        assert!(item.last_report.is_some());
    }

    #[test]
    fn a_long_title_is_bounded_and_keeps_its_first_line() {
        let mut store = WorkItemStore::new();
        let long = format!("{}\nsecond line", "x".repeat(200));
        let item = store.open(&ThreadKey::new("t"), &long, 1);
        assert_eq!(item.title.chars().count(), WORK_ITEM_MAX_TITLE_CHARS);
    }
}

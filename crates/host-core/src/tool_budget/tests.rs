use super::{
    AdmissionError, ToolBudget, ToolPermit, MAX_IN_FLIGHT_MUTATIONS,
    MAX_IN_FLIGHT_MUTATIONS_PER_SESSION, MAX_IN_FLIGHT_PER_SESSION, MAX_IN_FLIGHT_PLUGINS,
    MAX_IN_FLIGHT_READS, MAX_IN_FLIGHT_SHELL, MAX_IN_FLIGHT_TOOLS, MAX_QUEUED_TOOLS,
};
use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll, Waker};
use std::time::Duration;

// A first poll is the synchronization point: the request has entered the
// admission queue, but no executor timing or wall-clock delay is involved.
fn poll_once<F: Future>(future: Pin<&mut F>) -> Poll<F::Output> {
    future.poll(&mut Context::from_waker(Waker::noop()))
}

fn admitted<F>(future: Pin<&mut F>) -> ToolPermit
where
    F: Future<Output = Result<ToolPermit, AdmissionError>>,
{
    match poll_once(future) {
        Poll::Ready(Ok(permit)) => permit,
        Poll::Ready(Err(error)) => panic!("admission failed: {error:?}"),
        Poll::Pending => panic!("admission must not block after capacity was released"),
    }
}

/// Admits `count` calls from distinct sessions, so only the class limit applies.
fn fill(budget: &ToolBudget, prefix: &str, tool: &str, count: usize) -> Vec<ToolPermit> {
    fill_sessions(budget, prefix, tool, count)
}

/// Admits `count` calls from one session, so the per-session limit applies.
fn fill_same_session(
    budget: &ToolBudget,
    session: &str,
    tool: &str,
    count: usize,
) -> Vec<ToolPermit> {
    (0..count)
        .map(|_| admitted(Box::pin(budget.acquire(session, tool)).as_mut()))
        .collect()
}

fn fill_sessions(budget: &ToolBudget, prefix: &str, tool: &str, count: usize) -> Vec<ToolPermit> {
    (0..count)
        .map(|index| {
            admitted(Box::pin(budget.acquire(&format!("{prefix}-{index}"), tool)).as_mut())
        })
        .collect()
}

#[tokio::test]
async fn limits_shell_concurrency_and_reports_active_work() {
    let budget = ToolBudget::new();
    let permits = fill(&budget, "session", "Bash", MAX_IN_FLIGHT_SHELL);
    let snapshot = budget.snapshot();
    assert_eq!(snapshot.active, MAX_IN_FLIGHT_SHELL);
    assert_eq!(snapshot.shell, MAX_IN_FLIGHT_SHELL);
    assert_eq!(snapshot.queued, 0);

    let mut waiter = Box::pin(budget.acquire("session-waiter", "Bash"));
    assert!(poll_once(waiter.as_mut()).is_pending());
    drop(permits);
    drop(admitted(waiter.as_mut()));
    assert_eq!(budget.snapshot().active, 0);
}

#[tokio::test]
async fn separates_session_capacity() {
    let budget = ToolBudget::new();
    let first = fill_same_session(&budget, "session-a", "Read", MAX_IN_FLIGHT_PER_SESSION);
    let second = budget.acquire("session-b", "Read").await;
    assert!(second.is_ok());
    let mut waiter = Box::pin(budget.acquire("session-a", "Read"));
    assert!(poll_once(waiter.as_mut()).is_pending());
    drop(first);
    drop(admitted(waiter.as_mut()));
}

#[tokio::test]
async fn bounds_concurrent_mutations_within_a_session() {
    let budget = ToolBudget::new();
    let mut first = fill_same_session(
        &budget,
        "session-a",
        "Edit",
        MAX_IN_FLIGHT_MUTATIONS_PER_SESSION,
    );
    let mut waiter = Box::pin(budget.acquire("session-a", "Write"));
    assert!(poll_once(waiter.as_mut()).is_pending());
    assert_eq!(
        budget.snapshot().mutations,
        MAX_IN_FLIGHT_MUTATIONS_PER_SESSION
    );

    drop(first.pop());
    let next = admitted(waiter.as_mut());
    assert_eq!(
        budget.snapshot().mutations,
        MAX_IN_FLIGHT_MUTATIONS_PER_SESSION
    );
    drop(next);
    assert_eq!(
        budget.snapshot().mutations,
        MAX_IN_FLIGHT_MUTATIONS_PER_SESSION - 1
    );
}

#[tokio::test]
async fn shell_backlog_does_not_reserve_global_capacity() {
    let budget = ToolBudget::new();
    let running = fill(&budget, "running", "Bash", MAX_IN_FLIGHT_SHELL);
    let mut waiting = Vec::new();
    for _ in 0..12 {
        let mut request = Box::pin(budget.acquire("shell-backlog", "Bash"));
        assert!(poll_once(request.as_mut()).is_pending());
        waiting.push(request);
    }
    let snapshot = budget.snapshot();
    assert_eq!(snapshot.active, MAX_IN_FLIGHT_SHELL);
    assert_eq!(snapshot.shell, MAX_IN_FLIGHT_SHELL);
    assert_eq!(snapshot.queued, 12);

    let read = admitted(Box::pin(budget.acquire("interactive", "Read")).as_mut());
    let write = admitted(Box::pin(budget.acquire("interactive", "Write")).as_mut());
    assert_eq!(budget.snapshot().active, MAX_IN_FLIGHT_SHELL + 2);
    assert_eq!(budget.snapshot().queued, 12);
    drop((read, write, waiting, running));
    assert_eq!(budget.snapshot().active, 0);
    assert_eq!(budget.snapshot().queued, 0);
}

#[tokio::test]
async fn session_backlog_does_not_reserve_read_capacity() {
    let budget = ToolBudget::new();
    let running = fill_same_session(&budget, "busy", "Read", MAX_IN_FLIGHT_PER_SESSION);
    let mut waiting = Vec::new();
    for _ in 0..4 {
        let mut request = Box::pin(budget.acquire("busy", "Read"));
        assert!(poll_once(request.as_mut()).is_pending());
        waiting.push(request);
    }
    assert_eq!(budget.snapshot().reads, MAX_IN_FLIGHT_PER_SESSION);
    assert_eq!(budget.snapshot().active, MAX_IN_FLIGHT_PER_SESSION);
    assert_eq!(budget.snapshot().queued, 4);
    let read = admitted(Box::pin(budget.acquire("other", "Read")).as_mut());
    drop((read, waiting, running));
    assert_eq!(budget.snapshot().queued, 0);
}

#[tokio::test]
async fn class_backlog_does_not_reserve_session_capacity() {
    let budget = ToolBudget::new();
    let running = fill(&budget, "shell", "Bash", MAX_IN_FLIGHT_SHELL);
    let mut waiting = Vec::new();
    for _ in 0..4 {
        let mut request = Box::pin(budget.acquire("busy", "Bash"));
        assert!(poll_once(request.as_mut()).is_pending());
        waiting.push(request);
    }
    let read = admitted(Box::pin(budget.acquire("busy", "Read")).as_mut());
    assert_eq!(budget.snapshot().active, MAX_IN_FLIGHT_SHELL + 1);
    assert_eq!(budget.snapshot().queued, 4);
    drop((read, waiting, running));
}

#[tokio::test]
async fn cancelling_waiter_removes_queue_entry_and_releases_capacity() {
    let budget = ToolBudget::new();
    let running = fill(&budget, "shell", "Bash", MAX_IN_FLIGHT_SHELL);
    let mut waiter = Box::pin(budget.acquire("cancelled", "Bash"));
    assert!(poll_once(waiter.as_mut()).is_pending());
    assert_eq!(budget.snapshot().queued, 1);
    drop(waiter);
    assert_eq!(budget.snapshot().queued, 0);
    assert_eq!(budget.snapshot().active, MAX_IN_FLIGHT_SHELL);
    drop(running);
    assert_eq!(budget.snapshot().active, 0);
}

#[tokio::test]
async fn cancelling_notified_waiter_returns_reserved_capacity() {
    let budget = ToolBudget::new();
    let running = fill(&budget, "shell", "Bash", MAX_IN_FLIGHT_SHELL);
    let mut waiter = Box::pin(budget.acquire("cancelled", "Bash"));
    assert!(poll_once(waiter.as_mut()).is_pending());
    drop(running);
    // Cancellation must also work after a release has notified the waiter,
    // before the executor polls it to return the admitted permit.
    drop(waiter);
    assert_eq!(budget.snapshot().active, 0);
    assert_eq!(budget.snapshot().queued, 0);
    assert_eq!(budget.snapshot().shell, 0);

    let recovered = fill(&budget, "recovered", "Bash", MAX_IN_FLIGHT_SHELL);
    assert_eq!(budget.snapshot().active, MAX_IN_FLIGHT_SHELL);
    drop(recovered);
}

#[tokio::test]
async fn global_capacity_is_released_without_reserving_waiting_class() {
    let budget = ToolBudget::new();
    let plugin_slots = MAX_IN_FLIGHT_TOOLS - 2 * MAX_IN_FLIGHT_PER_SESSION - MAX_IN_FLIGHT_SHELL;
    assert!(plugin_slots <= MAX_IN_FLIGHT_PLUGINS);
    let mut running = Vec::new();
    running.extend(fill_same_session(
        &budget,
        "reads-a",
        "Read",
        MAX_IN_FLIGHT_PER_SESSION,
    ));
    running.extend(fill_same_session(
        &budget,
        "reads-b",
        "Glob",
        MAX_IN_FLIGHT_PER_SESSION,
    ));
    // Shell calls come from distinct sessions, so only the class limit applies.
    running.extend(fill(&budget, "shells", "Bash", MAX_IN_FLIGHT_SHELL));
    running.extend(fill_same_session(
        &budget,
        "plugins",
        "custom_tool",
        plugin_slots,
    ));
    assert_eq!(budget.snapshot().active, MAX_IN_FLIGHT_TOOLS);
    let mut waiter = Box::pin(budget.acquire("mutator", "Write"));
    assert!(poll_once(waiter.as_mut()).is_pending());
    assert_eq!(budget.snapshot().active, MAX_IN_FLIGHT_TOOLS);
    assert_eq!(budget.snapshot().mutations, 0);
    drop(running.pop());
    let admitted = admitted(waiter.as_mut());
    assert_eq!(budget.snapshot().active, MAX_IN_FLIGHT_TOOLS);
    assert_eq!(budget.snapshot().mutations, 1);
    drop((admitted, running));
    assert_eq!(budget.snapshot().active, 0);
}

#[tokio::test]
async fn all_tool_classes_enforce_shared_alias_limits() {
    for (tool, alias, limit) in [
        ("Read", "Grep", MAX_IN_FLIGHT_READS),
        ("Write", "Edit", MAX_IN_FLIGHT_MUTATIONS),
        ("Bash", "Bash", MAX_IN_FLIGHT_SHELL),
        ("plugin_first", "plugin_second", MAX_IN_FLIGHT_PLUGINS),
    ] {
        let budget = ToolBudget::new();
        let mut running = fill(&budget, "session", tool, limit);
        let mut waiter = Box::pin(budget.acquire("waiting", alias));
        assert!(poll_once(waiter.as_mut()).is_pending());
        assert_eq!(budget.snapshot().active, limit);
        assert_eq!(budget.snapshot().queued, 1);
        drop(running.pop());
        let next = admitted(waiter.as_mut());
        assert_eq!(budget.snapshot().active, limit);
        assert_eq!(budget.snapshot().queued, 0);
        drop(next);
        assert_eq!(budget.snapshot().active, limit - 1);
    }
}

#[tokio::test]
async fn session_capacity_applies_across_classes() {
    let budget = ToolBudget::new();
    let mut running = fill_same_session(&budget, "busy", "Read", MAX_IN_FLIGHT_PER_SESSION);
    let mut waiter = Box::pin(budget.acquire("busy", "Bash"));
    assert!(poll_once(waiter.as_mut()).is_pending());
    assert_eq!(budget.snapshot().shell, 0);
    let other = admitted(Box::pin(budget.acquire("other", "Bash")).as_mut());
    drop(running.pop());
    let next = admitted(waiter.as_mut());
    assert_eq!(budget.snapshot().active, MAX_IN_FLIGHT_PER_SESSION + 1);
    drop((next, other));
}

#[tokio::test]
async fn mutation_backlog_does_not_reserve_other_sessions_mutation_capacity() {
    let budget = ToolBudget::new();
    let mut running = fill_same_session(
        &budget,
        "busy",
        "Write",
        MAX_IN_FLIGHT_MUTATIONS_PER_SESSION,
    );
    let mut waiter = Box::pin(budget.acquire("busy", "Edit"));
    assert!(poll_once(waiter.as_mut()).is_pending());
    let other = admitted(Box::pin(budget.acquire("other", "Write")).as_mut());
    assert_eq!(
        budget.snapshot().mutations,
        MAX_IN_FLIGHT_MUTATIONS_PER_SESSION + 1
    );
    drop(running.pop());
    let next = admitted(waiter.as_mut());
    assert_eq!(
        budget.snapshot().mutations,
        MAX_IN_FLIGHT_MUTATIONS_PER_SESSION + 1
    );
    drop((next, other));
}

#[tokio::test]
async fn bounded_queue_rejects_overflow_and_recovers_after_cancellation() {
    let budget = ToolBudget::new();
    let running = fill(&budget, "running", "Bash", MAX_IN_FLIGHT_SHELL);
    let mut waiting = Vec::new();
    for _ in 0..MAX_QUEUED_TOOLS {
        let mut request = Box::pin(budget.acquire("waiting", "Bash"));
        assert!(poll_once(request.as_mut()).is_pending());
        waiting.push(request);
    }
    assert_eq!(budget.snapshot().queued, MAX_QUEUED_TOOLS);
    let mut overflow = Box::pin(budget.acquire("overflow", "Bash"));
    match poll_once(overflow.as_mut()) {
        Poll::Ready(Err(error @ AdmissionError::QueueFull { queue_depth })) => {
            assert_eq!(queue_depth, MAX_QUEUED_TOOLS + 1);
            assert_eq!(error.code(), "HOST_OVERLOADED");
        }
        _ => panic!("queue overflow must reject admission immediately"),
    }
    assert_eq!(budget.snapshot().queued, MAX_QUEUED_TOOLS);
    drop(waiting.pop());
    assert_eq!(budget.snapshot().queued, MAX_QUEUED_TOOLS - 1);
    let mut replacement = Box::pin(budget.acquire("replacement", "Bash"));
    assert!(poll_once(replacement.as_mut()).is_pending());
    assert_eq!(budget.snapshot().queued, MAX_QUEUED_TOOLS);
    drop((replacement, waiting, running));
    assert_eq!(budget.snapshot().queued, 0);
    assert_eq!(budget.snapshot().active, 0);
}

#[tokio::test]
async fn older_eligible_waiter_is_admitted_before_new_requests() {
    let budget = ToolBudget::new();
    let mut running = fill(&budget, "running", "Bash", MAX_IN_FLIGHT_SHELL);
    let mut older = Box::pin(budget.acquire("older", "Bash"));
    assert!(poll_once(older.as_mut()).is_pending());
    drop(running.pop());
    let mut newer = Box::pin(budget.acquire("newer", "Bash"));
    assert!(poll_once(newer.as_mut()).is_pending());
    let old_permit = admitted(older.as_mut());
    assert_eq!(budget.snapshot().queued, 1);
    drop(old_permit);
    let new_permit = admitted(newer.as_mut());
    assert_eq!(budget.snapshot().queued, 0);
    drop((new_permit, running));
}

#[tokio::test]
async fn timeout_removes_only_its_queue_entry_and_preserves_running_capacity() {
    let budget = ToolBudget::new();
    let mut running = fill(&budget, "running", "Bash", MAX_IN_FLIGHT_SHELL);
    let mut older = Box::pin(budget.acquire("older", "Bash"));
    assert!(poll_once(older.as_mut()).is_pending());
    let result = budget
        .acquire_with_timeout("timed-out", "Bash", false, Duration::ZERO)
        .await;
    match result {
        Err(error @ AdmissionError::QueueWaitTimeout) => {
            assert_eq!(error.code(), "HOST_OVERLOADED");
        }
        _ => panic!("exhausted capacity must time out without admission"),
    }
    assert_eq!(budget.snapshot().queued, 1);
    assert_eq!(budget.snapshot().active, MAX_IN_FLIGHT_SHELL);
    assert_eq!(budget.snapshot().shell, MAX_IN_FLIGHT_SHELL);
    drop(running.pop());
    let permit = admitted(older.as_mut());
    assert_eq!(budget.snapshot().queued, 0);
    drop((permit, running));
    assert_eq!(budget.snapshot().active, 0);
}

#[tokio::test]
async fn dispatch_skips_a_blocked_class_for_the_oldest_runnable_request() {
    let budget = ToolBudget::new();
    let plugin_slots = MAX_IN_FLIGHT_TOOLS - 2 * MAX_IN_FLIGHT_PER_SESSION - MAX_IN_FLIGHT_SHELL;
    assert!(plugin_slots <= MAX_IN_FLIGHT_PLUGINS);
    let reads = fill_same_session(&budget, "reads-a", "Read", MAX_IN_FLIGHT_PER_SESSION);
    let more_reads = fill_same_session(&budget, "reads-b", "Glob", MAX_IN_FLIGHT_PER_SESSION);
    let mut shells = fill(&budget, "shells", "Bash", MAX_IN_FLIGHT_SHELL);
    let mut plugins = fill(&budget, "plugins", "plugin_tool", plugin_slots);
    assert_eq!(budget.snapshot().active, MAX_IN_FLIGHT_TOOLS);
    let mut shell = Box::pin(budget.acquire("queued-shell", "Bash"));
    let mut write = Box::pin(budget.acquire("queued-write", "Write"));
    assert!(poll_once(shell.as_mut()).is_pending());
    assert!(poll_once(write.as_mut()).is_pending());
    drop(plugins.pop());
    let write_permit = admitted(write.as_mut());
    assert!(poll_once(shell.as_mut()).is_pending());
    assert_eq!(budget.snapshot().active, MAX_IN_FLIGHT_TOOLS);
    assert_eq!(budget.snapshot().queued, 1);
    assert_eq!(budget.snapshot().mutations, 1);
    // Release a shell, rather than another plugin, so the queued shell call is
    // dispatched once its own class has capacity again.
    drop(shells.pop());
    let shell_permit = admitted(shell.as_mut());
    assert_eq!(budget.snapshot().active, MAX_IN_FLIGHT_TOOLS);
    assert_eq!(budget.snapshot().queued, 0);
    drop((
        write_permit,
        shell_permit,
        reads,
        more_reads,
        shells,
        plugins,
    ));
    assert_eq!(budget.snapshot().active, 0);
}

#[tokio::test]
async fn session_exclusive_waits_for_in_flight_tools_and_holds_new_ones() {
    let budget = ToolBudget::new();
    let bash = budget.acquire("session-a", "Bash").await.unwrap();
    let other = budget.acquire("session-b", "Write").await.unwrap();

    let mut exclusive =
        Box::pin(budget.acquire_session_exclusive("session-a", Duration::from_secs(30)));
    assert!(poll_once(exclusive.as_mut()).is_pending());
    drop(bash);
    let held = match poll_once(exclusive.as_mut()) {
        Poll::Ready(Some(permit)) => permit,
        _ => panic!("the session became quiet, so the permit must be granted"),
    };

    // The held session's new tools queue; other sessions are unaffected.
    let mut queued = Box::pin(budget.acquire("session-a", "Read"));
    assert!(poll_once(queued.as_mut()).is_pending());
    drop(budget.acquire("session-b", "Read").await.unwrap());
    drop(held);
    drop(admitted(queued.as_mut()));
    drop(other);
    assert_eq!(budget.snapshot().active, 0);
}

#[tokio::test]
async fn session_exclusive_gives_up_while_a_long_tool_runs() {
    let budget = ToolBudget::new();
    let _long = budget.acquire("session-a", "Bash").await.unwrap();
    assert!(budget
        .acquire_session_exclusive("session-a", Duration::from_millis(20))
        .await
        .is_none());
    // Giving up holds nothing: the session still admits tools.
    drop(budget.acquire("session-a", "Read").await.unwrap());
}

#[tokio::test]
async fn a_session_hold_spares_calls_in_a_subagents_own_worktree() {
    let budget = ToolBudget::new();
    // A subagent tool already running in its own worktree does not delay it.
    let delegate = budget
        .acquire_in_own_worktree("session-a", "Bash")
        .await
        .unwrap();
    let held = budget
        .acquire_session_exclusive("session-a", Duration::from_millis(20))
        .await
        .expect("own-worktree calls do not keep the session busy");
    drop(
        budget
            .acquire_in_own_worktree("session-a", "Write")
            .await
            .unwrap(),
    );
    let mut parent = Box::pin(budget.acquire("session-a", "Read"));
    assert!(poll_once(parent.as_mut()).is_pending());
    drop(held);
    drop(admitted(parent.as_mut()));
    drop(delegate);
}

#[tokio::test]
async fn new_session_calls_wait_while_a_hold_is_pending() {
    let budget = ToolBudget::new();
    let running = budget.acquire("session-a", "Bash").await.unwrap();
    let mut hold = Box::pin(budget.acquire_session_exclusive("session-a", Duration::from_secs(30)));
    assert!(poll_once(hold.as_mut()).is_pending());
    // Steady traffic cannot keep the session from going quiet.
    let mut late = Box::pin(budget.acquire("session-a", "Read"));
    assert!(poll_once(late.as_mut()).is_pending());
    drop(running);
    let held = match poll_once(hold.as_mut()) {
        Poll::Ready(Some(permit)) => permit,
        _ => panic!("the hold must be granted once the session is quiet"),
    };
    assert!(poll_once(late.as_mut()).is_pending());
    drop(held);
    drop(admitted(late.as_mut()));
    assert_eq!(budget.snapshot().active, 0);
}

#[tokio::test]
async fn an_abandoned_hold_releases_waiting_calls() {
    let budget = ToolBudget::new();
    let running = budget.acquire("session-a", "Bash").await.unwrap();
    let mut hold = Box::pin(budget.acquire_session_exclusive("session-a", Duration::from_secs(30)));
    assert!(poll_once(hold.as_mut()).is_pending());
    let mut late = Box::pin(budget.acquire("session-a", "Read"));
    assert!(poll_once(late.as_mut()).is_pending());
    drop(hold);
    drop(admitted(late.as_mut()));
    drop(running);
}

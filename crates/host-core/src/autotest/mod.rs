//! AutoTest persistence owned by host-core (ADR 0413, ADR 0495).
//!
//! The engine (`crates/autotest-core`) still executes tests and still writes
//! rows while it does; what moved here is the *storage contract*: which files
//! hold AutoTest data, what shape they have, and who brings them up to date.
//! Both binaries depend on `autotest-db` for the definitions, so there is one
//! schema definition rather than two that can drift.
//!
//! Path resolution mirrors the engine's `config.rs` — the checkout tree once
//! it exists, the legacy tree before that — because both processes must open
//! the same file. [`paths`] is the only place in the host that knows it; the
//! knowledge RPC's project-scope lookup uses it too.

pub mod bugs;
pub mod cases;
pub mod env_status;
pub mod executions;
pub mod executor;
pub mod forward;
pub mod leases;
pub mod paths;
pub mod pending;
pub mod plan_fire;
pub mod plans;
pub mod projects;
pub mod read;
pub mod requirements;
pub mod run_status;
pub mod runs;
pub mod runs_execute;
pub mod scripts;
pub mod storage;

#[cfg(test)]
mod tests;

//! Unified diff model for the working tree.
//!
//! Entry point: [`parse::diff_working_tree`] for tracked changes and
//! [`parse::synth_untracked`] for files git does not know about yet. The row
//! model is single-column by design — see [`parse`] for why — so a narrow
//! panel can render it without horizontal pairing.
//!
//! Nothing here is wired to RPC yet; this module is the reusable core.

pub mod parse;

// Re-exported as the module's public surface; the RPC handler that consumes it
// is not wired yet, so the compiler sees the names as unused.
#[allow(unused_imports)]
pub use parse::{
    diff_working_tree, parse_unified, synth_untracked, DiffFile, DiffRow, DiffRowKind,
};

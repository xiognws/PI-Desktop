//! Re-export of the classifier in `autotest-db`.
//!
//! It moved there because the host now answers case and script lists too
//! (ADR 0413 step B) and both sides have to agree on which scripts count as
//! asserting. There is one implementation; this module keeps the engine's call
//! sites (`crate::script_state::classify`) working.

pub use autotest_db::script_state::*;

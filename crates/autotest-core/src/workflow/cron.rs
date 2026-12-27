//! Five-field cron parsing — moved to `autotest_db::cron` (ADR 0413 step D3)
//! so the host's plan write and the engine's fire share one parser.

pub use autotest_db::cron::*;

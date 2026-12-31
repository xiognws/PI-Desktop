//! Project-wide text search.
//!
//! This is the engine behind "find in project": walk the tree the way git
//! would, match one query per line, and hand back hits with a small context
//! window. It is deliberately stateless — no index to keep warm, no cache to
//! invalidate — because a coding workspace changes under the search while it
//! runs and a stale index is worse than a slightly slower walk.
//!
//! Entry point: [`engine::search_project`].
//!
//! Nothing here is wired to RPC yet; the module is the reusable core, and the
//! caller-facing surface is [`engine::SearchOptions`] plus
//! [`engine::SearchResult`].

pub mod engine;
pub mod query;

// Re-exported as the module's public surface. Nothing consumes it yet (the RPC
// handler that will is not wired), so the compiler sees the names as unused.
#[allow(unused_imports)]
pub use engine::{
    search_project, FileMatch, LineMatch, MatchRange, SearchOptions, SearchResult,
};
#[allow(unused_imports)]
pub use query::{PathMatcher, QueryMode, SearchQuery};

//! Knowledge base: import a document, split it into retrievable chunks, search
//! them back.
//!
//! Ported from `services/autotest/src/autotest/knowledge/`. The extraction step
//! is the part that must not lose fidelity: a spec that arrives as `.docx` or
//! `.pdf` has to yield the same text the Python extractor produced, because
//! every case's evidence is quoted from it.

use std::sync::Arc;

use axum::Router;

use crate::state::AppState;

pub mod author_context;
pub mod chunk;
pub mod dbc;
pub mod extract;
pub mod host_client;
pub mod inflate;
pub mod recipe;
pub mod recipe_citations;
pub mod recipe_extract;
pub mod recipe_ingest;
pub mod recipe_locators;
pub mod recipe_pack;
pub mod recipe_routes;
pub mod routes;
pub mod script_validate;
pub mod script_validate_lex;
pub mod search_index;
pub mod segment;
pub mod sha256;
pub mod store;
pub mod text;
pub mod zip;

#[cfg(test)]
pub mod office_fixtures;

#[cfg(test)]
mod recipe_citations_tests;

#[cfg(test)]
mod recipe_extract_tests;

#[cfg(test)]
mod recipe_tests;

#[cfg(test)]
mod recipe_routes_tests;

#[cfg(test)]
mod script_validate_tests;

/// Mount under `/api/projects/{project_id}/knowledge`.
pub fn routes() -> Router<Arc<AppState>> {
    routes::build()
}

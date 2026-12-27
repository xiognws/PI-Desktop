//! Table definitions now live in `crates/autotest-db`.
//!
//! host-core owns AutoTest persistence (ADR 0413, ADR 0495): the schema and its
//! migrations are defined once in `autotest_db`, and both the host and this
//! engine read the same definitions. This module keeps the old path
//! (`crate::schema::…`) for the executor modules that write rows directly.
//! New code should refer to `autotest_db::…`; this alias goes away with the
//! stdio executor split.

pub use autotest_db::{
    AGENT_CALL_SCHEMA, EXECUTION_CASE_EXTRA_COLUMNS, EXECUTION_EXTRA_COLUMNS, PLAN_EXTRA_COLUMNS,
    PLAN_FIRES_SCHEMA, PROJECT_SCHEMA, PROMPT_OVERRIDE_SCHEMA, RESOURCE_SCHEMA,
    STAGE_ADAPTER_SCHEMA,
};

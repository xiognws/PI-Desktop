//! Table definitions for the AutoTest platform and project databases.
//!
//! These moved verbatim out of `crates/autotest-core/src/schema.rs`: host-core
//! owns AutoTest persistence (ADR 0413), and one definition has to serve both
//! the host's migration and the engine's connection. Every statement is
//! `IF NOT EXISTS`/idempotent because both databases already exist in user
//! installations: a project directory carries `data.db` created by an older
//! build, and the platform database carries the cross-project tables. Changing
//! a column here without a migration step would strand that data.

/// Platform database: cross-project tables. Newer builds keep per-project data
/// in `<workspace>/<project>/data.db`, so only `projects`-era rows live here.
pub const PLATFORM_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT DEFAULT '',
    type TEXT DEFAULT 'ECU',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    last_active DATE DEFAULT CURRENT_DATE
);
CREATE TABLE IF NOT EXISTS modules (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    parent_id TEXT,
    name TEXT NOT NULL,
    sort_order INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS test_points (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    module_id TEXT,
    description TEXT NOT NULL,
    target TEXT,
    priority TEXT DEFAULT '中',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS test_cases (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    test_point_id TEXT,
    module_id TEXT,
    title TEXT NOT NULL,
    precondition TEXT,
    steps TEXT,
    expected TEXT,
    case_type TEXT DEFAULT '正向',
    priority TEXT DEFAULT '中',
    status TEXT DEFAULT '未执行',
    tags TEXT DEFAULT '[]',
    favorite BOOLEAN DEFAULT 0,
    review_status TEXT DEFAULT '待评审',
    version INTEGER DEFAULT 1,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS case_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    case_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    title TEXT,
    steps TEXT,
    expected TEXT,
    author TEXT DEFAULT 'AI',
    changes TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS scripts (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    case_id TEXT,
    name TEXT NOT NULL,
    language TEXT DEFAULT 'python',
    content TEXT,
    status TEXT DEFAULT '就绪',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS test_plans (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT DEFAULT '',
    cron TEXT,
    case_count INTEGER DEFAULT 0,
    last_run TIMESTAMP,
    last_result TEXT,
    status TEXT DEFAULT 'enabled',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS executions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    plan_id TEXT,
    name TEXT NOT NULL,
    total INTEGER DEFAULT 0,
    passed INTEGER DEFAULT 0,
    failed INTEGER DEFAULT 0,
    running INTEGER DEFAULT 0,
    status TEXT DEFAULT '执行中',
    started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    finished_at TIMESTAMP
);
CREATE TABLE IF NOT EXISTS execution_cases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    execution_id INTEGER NOT NULL,
    case_id TEXT NOT NULL,
    result TEXT DEFAULT '未执行',
    duration_ms INTEGER,
    error_message TEXT
);
CREATE TABLE IF NOT EXISTS reports (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    total INTEGER DEFAULT 0,
    passed INTEGER DEFAULT 0,
    failed INTEGER DEFAULT 0,
    pass_rate TEXT,
    execution_id INTEGER,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS requirements (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    filename TEXT NOT NULL,
    filepath TEXT NOT NULL,
    size INTEGER,
    status TEXT DEFAULT '已上传',
    analyzed_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
"#;

/// One project's own database. `project.json` in the same directory is the
/// registry; the path is the identity, so rows here carry no `project_id`.
pub const PROJECT_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS modules (
    id TEXT PRIMARY KEY,
    parent_id TEXT,
    name TEXT NOT NULL,
    sort_order INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS test_cases (
    id TEXT PRIMARY KEY,
    module_id TEXT,
    title TEXT NOT NULL,
    precondition TEXT,
    steps TEXT,
    expected TEXT,
    case_type TEXT DEFAULT '正向',
    priority TEXT DEFAULT '中',
    status TEXT DEFAULT '未执行',
    tags TEXT DEFAULT '[]',
    favorite BOOLEAN DEFAULT 0,
    review_status TEXT DEFAULT '待评审',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS case_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    case_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    author TEXT DEFAULT 'AI',
    changes TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS scripts (
    id TEXT PRIMARY KEY,
    case_id TEXT,
    name TEXT NOT NULL,
    language TEXT DEFAULT 'python',
    content TEXT,
    filepath TEXT,
    status TEXT DEFAULT '就绪',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS test_plans (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT DEFAULT '',
    cron TEXT,
    case_count INTEGER DEFAULT 0,
    last_run TIMESTAMP,
    last_result TEXT,
    status TEXT DEFAULT 'enabled',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS executions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    plan_id TEXT,
    name TEXT NOT NULL,
    total INTEGER DEFAULT 0,
    passed INTEGER DEFAULT 0,
    failed INTEGER DEFAULT 0,
    running INTEGER DEFAULT 0,
    status TEXT DEFAULT '执行中',
    started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    finished_at TIMESTAMP
);
CREATE TABLE IF NOT EXISTS execution_cases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    execution_id INTEGER NOT NULL,
    case_id TEXT NOT NULL,
    result TEXT DEFAULT '未执行',
    duration_ms INTEGER,
    error_message TEXT
);
CREATE TABLE IF NOT EXISTS reports (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    total INTEGER DEFAULT 0,
    passed INTEGER DEFAULT 0,
    failed INTEGER DEFAULT 0,
    pass_rate TEXT,
    execution_id INTEGER,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS requirements (
    id TEXT PRIMARY KEY,
    filename TEXT NOT NULL,
    filepath TEXT NOT NULL,
    size INTEGER,
    status TEXT DEFAULT '已上传',
    analyzed_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS execution_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    execution_id INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    type TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_execution_events_run ON execution_events (execution_id, seq);
"#;

/// Model-call ledger: what the workflow spent, per project.
pub const AGENT_CALL_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS agent_calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id TEXT,
    pipeline_id TEXT,
    stage TEXT,
    model_key TEXT,
    prompt_hash TEXT,
    output_hash TEXT,
    tokens_in INTEGER DEFAULT 0,
    tokens_out INTEGER DEFAULT 0,
    accepted INTEGER DEFAULT 0,
    reason TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_calls_request_id
    ON agent_calls (request_id);
"#;

/// Columns the executor added to `executions` after the table shipped.
pub const EXECUTION_EXTRA_COLUMNS: [(&str, &str); 5] = [
    (
        "executor",
        "ALTER TABLE executions ADD COLUMN executor TEXT",
    ),
    (
        "channel",
        "ALTER TABLE executions ADD COLUMN channel TEXT DEFAULT 'ui'",
    ),
    (
        "replay_hits",
        "ALTER TABLE executions ADD COLUMN replay_hits INTEGER DEFAULT 0",
    ),
    (
        "model_calls",
        "ALTER TABLE executions ADD COLUMN model_calls INTEGER DEFAULT 0",
    ),
    // Skips get their own column. Folding them into `passed` made the execution
    // list print "1/1 通过" for a run whose only test was a skeleton that never
    // asserted anything — the same fake green the report already refuses to print.
    (
        "skipped",
        "ALTER TABLE executions ADD COLUMN skipped INTEGER DEFAULT 0",
    ),
];

/// Columns added to `scripts` after the project tables shipped: the benches a
/// script needs, so a single run takes them like a plan fire does.
pub const SCRIPT_EXTRA_COLUMNS: [(&str, &str); 1] = [(
    "resources",
    "ALTER TABLE scripts ADD COLUMN resources TEXT DEFAULT '[]'",
)];

/// Columns added to `test_cases` after the project tables shipped: `version` is
/// what a hand edit bumps, so the version trail can tell edits apart from the
/// design pass that created the row.
pub const CASE_EXTRA_COLUMNS: [(&str, &str); 1] = [(
    "version",
    "ALTER TABLE test_cases ADD COLUMN version INTEGER DEFAULT 1",
)];

/// Columns added to `execution_cases` after the table shipped: `attempt` turns
/// "retry" and "flaky" from something a person reads off history into a field.
pub const EXECUTION_CASE_EXTRA_COLUMNS: [(&str, &str); 1] = [(
    "attempt",
    "ALTER TABLE execution_cases ADD COLUMN attempt INTEGER DEFAULT 1",
)];

/// Columns added to `test_plans` after the table shipped. The table shipped
/// with a `cron` column and nothing that read it; a plan without these could
/// only name a count, never a case set, a schedule cursor or a retry budget.
pub const PLAN_EXTRA_COLUMNS: [(&str, &str); 4] = [
    (
        "case_ids",
        "ALTER TABLE test_plans ADD COLUMN case_ids TEXT DEFAULT '[]'",
    ),
    (
        "next_run_at",
        "ALTER TABLE test_plans ADD COLUMN next_run_at TEXT",
    ),
    (
        "resource_requirements",
        "ALTER TABLE test_plans ADD COLUMN resource_requirements TEXT DEFAULT '[]'",
    ),
    (
        "max_attempts",
        "ALTER TABLE test_plans ADD COLUMN max_attempts INTEGER DEFAULT 1",
    ),
];

/// Per-execution rows one plan fire already produced. `PRIMARY KEY (plan_id,
/// due_at)` is the idempotency key: a second fire for the same slot returns the
/// recorded rows instead of running the batch again.
pub const PLAN_FIRES_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS plan_fires (
    plan_id TEXT NOT NULL,
    due_at TEXT NOT NULL,
    execution_ids TEXT DEFAULT '[]',
    created_at TEXT,
    PRIMARY KEY (plan_id, due_at)
);
"#;

/// Device/bench resources and their exclusive leases (labgrid's Place/Resource
/// idea, two levels: a role name and its instance).
pub const RESOURCE_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS resources (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    kind TEXT DEFAULT 'bench',
    attrs TEXT DEFAULT '{}',
    enabled INTEGER DEFAULT 1,
    created_at TEXT
);
CREATE TABLE IF NOT EXISTS resource_leases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    resource_id TEXT NOT NULL,
    execution_id INTEGER,
    holder TEXT NOT NULL,
    acquired_at TEXT NOT NULL,
    expires_at TEXT,
    released_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_resource_leases_active
    ON resource_leases (resource_id) WHERE released_at IS NULL;
"#;

/// Stage adapters: which implementation a pipeline step uses, and the result a
/// person pasted for a step taken over by hand. One project database holds its
/// own choices; `stage` is the key, so a stage has at most one adapter.
///
/// `kind = 'builtin'` leaves the step alone; `'command'` runs `target` with the
/// stage input as JSON on stdin and reads its JSON verdict from stdout;
/// `'manual'` reads the payload a person wrote into `stage_manual`.
pub const STAGE_ADAPTER_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS stage_adapters (
    stage TEXT PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT 'builtin',
    target TEXT DEFAULT '',
    args TEXT DEFAULT '[]',
    timeout_s REAL DEFAULT 120,
    updated_at TEXT
);
CREATE TABLE IF NOT EXISTS stage_manual (
    stage TEXT PRIMARY KEY,
    payload TEXT DEFAULT '{}',
    updated_at TEXT
);
"#;

/// Per-project prompt overrides: what a stage's rules say when a person edited
/// them for this project. One row per stage; an absent row means the prompt
/// file shipped with the service is used.
pub const PROMPT_OVERRIDE_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS prompt_overrides (
    stage TEXT PRIMARY KEY,
    body TEXT NOT NULL,
    updated_at TEXT
);
"#;

/// The agent-driven run records, ported verbatim from the engine's
/// `workflow/store.rs` where they were created lazily on first use.
///
/// Added to the project schema at version 2 (ADR 0495): the run list and the
/// run status are reads the host answers (ADR 0413 step B), so a project
/// database the host prepares has to carry these tables whether or not the
/// engine has touched that project yet. `bugs` is widened by
/// [`BUG_EXTRA_COLUMNS`] afterwards for files written before those columns
/// existed, like `scripts` and `test_cases` above.
pub const WORKFLOW_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS workflow_runs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    module TEXT DEFAULT '',
    requirement_ref TEXT DEFAULT '',
    stage TEXT DEFAULT 'created',
    status TEXT DEFAULT 'running',
    session_id TEXT DEFAULT '',
    created_at TEXT,
    updated_at TEXT
);

CREATE TABLE IF NOT EXISTS workflow_steps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    tool TEXT NOT NULL,
    stage TEXT DEFAULT '',
    status TEXT DEFAULT 'ok',
    summary TEXT DEFAULT '',
    payload_json TEXT,
    error_code TEXT,
    started_at TEXT,
    ended_at TEXT
);

CREATE TABLE IF NOT EXISTS workflow_decisions (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    step_id INTEGER,
    prompt TEXT NOT NULL,
    options TEXT DEFAULT '[]',
    answer TEXT DEFAULT '',
    note TEXT DEFAULT '',
    status TEXT DEFAULT 'waiting',
    created_at TEXT,
    decided_at TEXT
);

CREATE TABLE IF NOT EXISTS knowledge_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    module TEXT DEFAULT '',
    record_type TEXT NOT NULL,
    title TEXT DEFAULT '',
    content TEXT DEFAULT '',
    tags TEXT DEFAULT '',
    source_ref TEXT DEFAULT '',
    created_at TEXT
);

CREATE TABLE IF NOT EXISTS bugs (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    script_name TEXT DEFAULT '',
    case_id TEXT DEFAULT '',
    title TEXT NOT NULL,
    severity TEXT DEFAULT 'major',
    status TEXT DEFAULT 'open',
    error_type TEXT DEFAULT '',
    summary TEXT DEFAULT '',
    repro TEXT DEFAULT '',
    signature TEXT DEFAULT '',
    occurrences INTEGER DEFAULT 1,
    last_run_id TEXT DEFAULT '',
    last_seen_at TEXT,
    created_at TEXT
);

CREATE TABLE IF NOT EXISTS bug_occurrences (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bug_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    script_name TEXT DEFAULT '',
    execution_id TEXT DEFAULT '',
    created_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_bug_occurrences_run ON bug_occurrences(run_id);
CREATE INDEX IF NOT EXISTS idx_bug_occurrences_bug ON bug_occurrences(bug_id);
"#;

/// Columns added to `bugs` after the table shipped, in the order the engine
/// added them. Same shape as [`EXECUTION_EXTRA_COLUMNS`]: `(name, full DDL)`.
pub const BUG_EXTRA_COLUMNS: [(&str, &str); 4] = [
    (
        "signature",
        "ALTER TABLE bugs ADD COLUMN signature TEXT DEFAULT ''",
    ),
    (
        "occurrences",
        "ALTER TABLE bugs ADD COLUMN occurrences INTEGER DEFAULT 1",
    ),
    (
        "last_run_id",
        "ALTER TABLE bugs ADD COLUMN last_run_id TEXT DEFAULT ''",
    ),
    (
        "last_seen_at",
        "ALTER TABLE bugs ADD COLUMN last_seen_at TEXT",
    ),
];

/// The index the engine's bug-repair scan is answered by. Created after
/// [`BUG_EXTRA_COLUMNS`] so `bugs.signature` exists on a widened file.
pub const BUG_REPAIR_INDEX: &str = "CREATE INDEX IF NOT EXISTS idx_bugs_unsigned \
     ON bugs (signature) WHERE COALESCE(signature, '') = ''";

/// Verified browser locators: what a real agent-browser run acted on
/// successfully, keyed by page fingerprint and intent.
///
/// Moved here from the engine's `knowledge/recipe_locators.rs` so the host's
/// knowledge RPC and the engine's executor create one definition. It belongs to
/// the knowledge tables (created by the recipe `ensure` on both sides), not to
/// the numbered project schema steps.
pub const LOCATOR_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS kb_locators (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    page_key TEXT NOT NULL,
    intent TEXT NOT NULL,
    action TEXT NOT NULL,
    ref_value TEXT NOT NULL,
    hits INTEGER NOT NULL DEFAULT 1,
    verified_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (page_key <> ''),
    CHECK (intent <> ''),
    CHECK (action IN ('click', 'fill')),
    CHECK (ref_value <> ''),
    CHECK (hits >= 1)
);
";

pub const LOCATOR_INDEXES: &str = "
CREATE UNIQUE INDEX IF NOT EXISTS idx_kb_locator_key
    ON kb_locators (project_id, page_key, intent, action);
CREATE INDEX IF NOT EXISTS idx_kb_locator_page
    ON kb_locators (project_id, page_key);
";

/// Failure verdicts: the triage decision recorded for one failed execution.
///
/// Created by `verdicts::ensure` on the path that needs it, the same way
/// `kb_locators` is, and for the same reason: the table is additive, there are
/// no existing rows to migrate, and a project that never triaged a failure is
/// missing nothing. `kind` is not constrained here — the vocabulary lives in
/// `verdicts::KINDS`, so adding a fifth answer is a code change plus one label
/// instead of a table rewrite.
///
/// `defect_id` is the ticket filed for the decision ("这是产品缺陷" → 记为缺陷单).
/// It arrived after the table shipped, so both the v4 schema step and
/// `verdicts::ensure` add the column in place.
pub const VERDICT_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS execution_verdicts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    execution_id INTEGER NOT NULL,
    case_id TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    defect_id TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_execution_verdict_execution
    ON execution_verdicts (execution_id);
";

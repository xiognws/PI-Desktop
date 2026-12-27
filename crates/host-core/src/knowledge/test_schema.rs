//! Minimal DDL for knowledge unit tests. The full autotest PROJECT_SCHEMA
//! carried unrelated tables (modules, test_cases, scripts...); these tests only
//! need knowledge's own tables, which store::ensure_knowledge_tables creates.

pub const PROJECT_KNOWLEDGE_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS scripts (
    id TEXT PRIMARY KEY, case_id TEXT, name TEXT, content TEXT,
    filepath TEXT, status TEXT DEFAULT '就绪', created_at TEXT, updated_at TEXT
);
CREATE TABLE IF NOT EXISTS executions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, plan_id TEXT, name TEXT,
    total INTEGER DEFAULT 0, passed INTEGER DEFAULT 0, failed INTEGER DEFAULT 0,
    status TEXT DEFAULT '执行中', started_at TEXT, finished_at TEXT
);
CREATE TABLE IF NOT EXISTS execution_cases (
    id INTEGER PRIMARY KEY AUTOINCREMENT, execution_id INTEGER NOT NULL,
    case_id TEXT NOT NULL, result TEXT DEFAULT '未执行', duration_ms INTEGER
);
"#;

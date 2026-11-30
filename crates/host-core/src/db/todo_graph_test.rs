use crate::db::{Connection, Database, SCHEMA_VERSION};
use rusqlite::params;

/// A real profile at v37 keeps its checklist rows and gains the three columns,
/// with each existing row named `t{position+1}` — the same name the write path
/// derives for a submission that omits ids, so an upgraded profile and a fresh one
/// describe the same list.
///
/// The fixture is a current database walked back to the v37 shape on purpose: the
/// upgrade runs against the real schema, so reopening afterwards exercises the
/// restart a user actually performs.
#[test]
fn v37_rows_keep_their_content_and_gain_a_derived_id() {
    let dir = tempfile::TempDir::new().expect("temp dir");
    let path = dir.path().join("todos-v37.db");
    let session_id = {
        let db = Database::open(&path).expect("create a current database");
        let session =
            crate::sessions::create_session(&db, Some("checklist".into()), None, None, None, None)
                .expect("session");
        db.conn()
            .execute_batch(
                // The partial index has to go before the column it names, and the
                // two remaining columns are plain.
                "DROP INDEX IF EXISTS idx_session_todo_item_id;
                 ALTER TABLE session_todo DROP COLUMN item_id;
                 ALTER TABLE session_todo DROP COLUMN depends_on;
                 ALTER TABLE session_todo DROP COLUMN acceptance;",
            )
            .expect("walk the table back to its v37 shape");
        db.conn()
            .execute(
                "INSERT INTO session_todo
                   (session_id, position, content, status, priority, updated_at)
                 VALUES (?1, 0, 'read the spec', 'completed', 'medium', 1),
                        (?1, 1, 'write the parser', 'in_progress', 'medium', 1)",
                params![session.id],
            )
            .expect("seed rows");
        // No stamp is written: this is exactly the "a stamp is not proof of shape"
        // case `converge_current_shape` exists for — a database whose version is
        // current and whose table predates the columns.
        session.id
    };

    // Reopening is the upgrade a user experiences: the columns appear on open.
    let db = Database::open(&path).expect("open as current");
    let version: i64 = db
        .conn()
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .expect("version");
    assert_eq!(version, SCHEMA_VERSION);

    let rows: Vec<(String, String, String)> = db
        .conn()
        .prepare("SELECT item_id, content, depends_on FROM session_todo ORDER BY position")
        .expect("prepare")
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
        .expect("query")
        .collect::<rusqlite::Result<Vec<_>>>()
        .expect("rows");
    assert_eq!(
        rows,
        vec![
            (
                "t1".to_string(),
                "read the spec".to_string(),
                "[]".to_string()
            ),
            (
                "t2".to_string(),
                "write the parser".to_string(),
                "[]".to_string()
            ),
        ]
    );

    // The repository reads the upgraded rows through the same path the UI uses.
    let snapshot = crate::todos::get(&db, &session_id)
        .expect("read the checklist")
        .expect("a snapshot");
    assert_eq!(snapshot.todos.len(), 2);
    assert_eq!(snapshot.todos[0].id, "t1");
    assert!(snapshot.todos[0].depends_on.is_empty());
}

/// The step is idempotent: `converge_current_shape` may run it again on a
/// database the step already touched, and a second pass must not duplicate a
/// column or a backfilled id.
#[test]
fn the_step_is_safe_to_replay() {
    let dir = tempfile::TempDir::new().expect("temp dir");
    let path = dir.path().join("todos-replay.db");
    let conn = Connection::open(&path).expect("open");
    conn.execute_batch(
        "CREATE TABLE sessions (id TEXT PRIMARY KEY, deleted_at INTEGER);
         INSERT INTO sessions (id) VALUES ('s1');
         CREATE TABLE session_todo (
           session_id TEXT NOT NULL, position INTEGER NOT NULL, content TEXT NOT NULL,
           status TEXT NOT NULL, priority TEXT NOT NULL DEFAULT 'medium',
           updated_at INTEGER NOT NULL, PRIMARY KEY (session_id, position)
         );
         INSERT INTO session_todo (session_id, position, content, status, updated_at)
         VALUES ('s1', 0, 'only item', 'pending', 1);
         PRAGMA user_version = 37;",
    )
    .expect("seed");
    {
        let tx = conn.unchecked_transaction().expect("tx");
        super::ensure_todo_graph_columns(&tx).expect("first pass");
        tx.commit().expect("commit");
    }
    let tx = conn.unchecked_transaction().expect("tx");
    super::ensure_todo_graph_columns(&tx).expect("second pass");
    tx.commit().expect("commit");
    let ids: Vec<String> = conn
        .prepare("SELECT item_id FROM session_todo")
        .expect("prepare")
        .query_map(params![], |row| row.get(0))
        .expect("query")
        .collect::<rusqlite::Result<Vec<_>>>()
        .expect("rows");
    assert_eq!(ids, vec!["t1".to_string()]);
}

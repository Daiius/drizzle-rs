//! Runs `push` histories for the oracles in `oracles/src`.
//!
//! Reads one JSON request per line on stdin and answers one JSON line on
//! stdout. A request gives two schemas (`prev`, `cur`) over the tables `a` and
//! `b`, and the rows to insert after pushing `prev`. The harness pushes `prev`
//! to a new SQLite database, inserts the rows, pushes `cur`, pushes `cur`
//! again, and answers with what it saw. It also pushes `prev` and `cur` each to
//! a database of its own, so that the oracles can compare the result with a
//! database created from scratch. The harness decides nothing: the oracles
//! compare.
//!
//! The schema and rows are read with SQLite's own catalog (`sqlite_master`,
//! `PRAGMA table_info`, `PRAGMA foreign_key_list`), not with drizzle's
//! introspection, so that the observation does not depend on the code under
//! test.
//!
//! Built with `--features schemata`, the owned code carries every mutant (see
//! `../schemata`), and the environment picks one: `SCHEMATA_ACTIVE` (a mutant
//! id), `SCHEMATA_BUDGET` (sites a request may pass) and `SCHEMATA_RECORD` (a
//! file to which the harness appends, on exit, the sites reached and infected
//! and the most sites one request passed).

use std::borrow::Cow;
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicU64, Ordering};

use drizzle_migrations::schema::Snapshot;
use drizzle_migrations::sqlite::ddl::{
    ColumnDef, ForeignKeyDef, PrimaryKeyDef, ReferentialAction, TableDef,
};
use drizzle_migrations::sqlite::{SQLiteDDL, SQLiteSnapshot};
use serde::Deserialize;
use serde_json::{Map, Value, json};

#[derive(Deserialize)]
struct Column {
    name: String,
    #[serde(rename = "type")]
    ty: String,
    #[serde(rename = "notNull")]
    not_null: bool,
    /// A number or a string; rendered as an SQL literal.
    default: Option<Value>,
}

#[derive(Deserialize)]
struct Table {
    name: String,
    columns: Vec<Column>,
    /// `b` only: `a_id INTEGER NOT NULL REFERENCES a(id) ON DELETE CASCADE`.
    fk: bool,
}

#[derive(Deserialize)]
struct Schema {
    tables: Vec<Table>,
}

#[derive(Deserialize)]
struct Request {
    prev: Schema,
    /// Rows by table name, each an object from column name to value.
    rows: Map<String, Value>,
    cur: Schema,
}

/// The drizzle schema for a request's schema, built the way `#[SQLiteTable]`
/// builds it (upper-case types, the primary key as its own `<table>_pk`
/// entity, the foreign key named `fk_<table>_<column>_<target>_<column>_fk`),
/// so that it is the schema a user of the macros pushes. The DDL types take
/// `&'static` names, so the names are leaked; a request is small and the
/// harness short.
fn ddl(schema: &Schema) -> SQLiteDDL {
    let leak = |s: &str| -> &'static str { Box::leak(s.to_owned().into_boxed_str()) };
    static FK_COLS: [Cow<'static, str>; 1] = [Cow::Borrowed("a_id")];
    static FK_REFS: [Cow<'static, str>; 1] = [Cow::Borrowed("id")];
    static PK_COLS: [Cow<'static, str>; 1] = [Cow::Borrowed("id")];
    let mut d = SQLiteDDL::default();
    for t in &schema.tables {
        let name = leak(&t.name);
        d.tables.push(TableDef::new(name).into_table());
        d.columns.push(
            ColumnDef::new(name, "id", "INTEGER")
                .not_null()
                .into_column(),
        );
        if t.fk {
            d.columns.push(
                ColumnDef::new(name, "a_id", "INTEGER")
                    .not_null()
                    .into_column(),
            );
            d.fks.push(
                ForeignKeyDef::new(name, leak(&format!("fk_{name}_a_id_a_id_fk")))
                    .columns(&FK_COLS)
                    .references("a", &FK_REFS)
                    .on_delete(ReferentialAction::Cascade)
                    .into_foreign_key(),
            );
        }
        for c in &t.columns {
            let mut col = ColumnDef::new(name, leak(&c.name), leak(&c.ty.to_uppercase()));
            if c.not_null {
                col = col.not_null();
            }
            if let Some(v) = &c.default {
                col = col.default_value(leak(&literal(v)));
            }
            d.columns.push(col.into_column());
        }
        d.pks.push(
            PrimaryKeyDef::new(name, leak(&format!("{name}_pk")))
                .columns(&PK_COLS)
                .into_primary_key(),
        );
    }
    d
}

fn literal(v: &Value) -> String {
    match v {
        Value::Null => "NULL".into(),
        Value::String(s) => format!("'{}'", s.replace('\'', "''")),
        other => other.to_string(),
    }
}

#[derive(Default)]
struct Dyn(SQLiteDDL);

impl drizzle_migrations::Schema for Dyn {
    fn dialect(&self) -> drizzle_types::Dialect {
        drizzle_types::Dialect::SQLite
    }
    fn to_snapshot(&self) -> Snapshot {
        let mut s = SQLiteSnapshot::new();
        for e in self.0.to_entities() {
            s.add_entity(e);
        }
        Snapshot::Sqlite(s)
    }
}

type Db = drizzle::sqlite::rusqlite::Drizzle<()>;

static FILES: AtomicU64 = AtomicU64::new(0);

/// A new database file, opened twice: once for drizzle, once for the harness's
/// own reads and inserts. Removed when dropped.
struct Fresh {
    db: Db,
    conn: rusqlite::Connection,
    path: std::path::PathBuf,
}

impl Fresh {
    fn new() -> Self {
        let n = FILES.fetch_add(1, Ordering::Relaxed);
        let path =
            std::env::temp_dir().join(format!("drizzle-oracle-{}-{n}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let (db, ()) = Db::new(rusqlite::Connection::open(&path).unwrap());
        let conn = rusqlite::Connection::open(&path).unwrap();
        Fresh { db, conn, path }
    }
}

impl Drop for Fresh {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// The kind of a push's result. drizzle's errors carry no kind, so the
/// documented refusals are told apart by their message.
fn outcome(r: std::thread::Result<drizzle::Result<()>>) -> String {
    match r {
        Ok(Ok(())) => "ok".into(),
        Ok(Err(e)) => {
            let m = e.to_string();
            if m.contains("push would drop data") {
                "refused: data loss".into()
            } else if m.contains("change storage affinity") {
                "refused: affinity".into()
            } else {
                format!("error: {m}")
            }
        }
        Err(p) => {
            let m = p
                .downcast_ref::<String>()
                .cloned()
                .or_else(|| p.downcast_ref::<&str>().map(|s| s.to_string()))
                .unwrap_or_default();
            format!("panic: {m}")
        }
    }
}

fn push(db: &Db, schema: &Schema) -> String {
    push_with(db, schema, &drizzle_migrations::RenameHints::new())
}

fn push_with(db: &Db, schema: &Schema, hints: &drizzle_migrations::RenameHints) -> String {
    let d = Dyn(ddl(schema));
    outcome(std::panic::catch_unwind(std::panic::AssertUnwindSafe(
        || db.push_with(&d, hints),
    )))
}

/// The answers to push's rename questions for `prev` to `cur`: every table and
/// column that `cur` adds is created, never renamed (renames are outside the
/// oracles). Without them, a push that drops one table and adds another fails
/// asking which it is.
fn created_hints(prev: &Schema, cur: &Schema) -> drizzle_migrations::RenameHints {
    use drizzle_migrations::{CreateHint, RenameKind};
    let mut hints = drizzle_migrations::RenameHints::new();
    for t in &cur.tables {
        match prev.tables.iter().find(|p| p.name == t.name) {
            None => hints = hints.create(CreateHint::new(RenameKind::Table, &t.name)),
            Some(p) => {
                for c in &t.columns {
                    if !p.columns.iter().any(|x| x.name == c.name) {
                        hints = hints
                            .create(CreateHint::new(RenameKind::Column, &c.name).on_table(&t.name));
                    }
                }
            }
        }
    }
    hints
}

/// The user tables, as SQLite's catalog gives them: columns by name with their
/// declared type, NOT NULL, default and primary key, and the foreign keys.
fn schema_of(conn: &rusqlite::Connection) -> Value {
    let mut out = Map::new();
    let names: Vec<String> = conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    for t in names {
        let mut cols = Map::new();
        let mut st = conn
            .prepare(&format!("PRAGMA table_info(\"{t}\")"))
            .unwrap();
        let rows = st
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(1)?,
                    json!({
                        "type": r.get::<_, String>(2)?.to_lowercase(),
                        "notNull": r.get::<_, i64>(3)? != 0,
                        "default": r.get::<_, Option<String>>(4)?,
                        "pk": r.get::<_, i64>(5)? != 0,
                    }),
                ))
            })
            .unwrap();
        for row in rows {
            let (name, v) = row.unwrap();
            cols.insert(name, v);
        }
        let mut st = conn
            .prepare(&format!("PRAGMA foreign_key_list(\"{t}\")"))
            .unwrap();
        let fks: Vec<Value> = st
            .query_map([], |r| {
                Ok(json!({
                    "table": r.get::<_, String>(2)?,
                    "from": r.get::<_, String>(3)?,
                    "to": r.get::<_, Option<String>>(4)?,
                    "onDelete": r.get::<_, String>(6)?,
                }))
            })
            .unwrap()
            .map(Result::unwrap)
            .collect();
        out.insert(t, json!({ "columns": cols, "fks": fks }));
    }
    Value::Object(out)
}

/// Every row of every user table, ordered by id, as objects from column name
/// to value.
fn rows_of(conn: &rusqlite::Connection) -> Value {
    let mut out = Map::new();
    let names: Vec<String> = conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    for t in names {
        let mut st = conn
            .prepare(&format!("SELECT * FROM \"{t}\" ORDER BY id"))
            .unwrap();
        let cols: Vec<String> = st.column_names().iter().map(|s| s.to_string()).collect();
        let rows: Vec<Value> = st
            .query_map([], |r| {
                let mut o = Map::new();
                for (i, c) in cols.iter().enumerate() {
                    let v = match r.get_ref(i)? {
                        rusqlite::types::ValueRef::Null => Value::Null,
                        rusqlite::types::ValueRef::Integer(n) => json!(n),
                        rusqlite::types::ValueRef::Real(f) => json!(f),
                        rusqlite::types::ValueRef::Text(s) => {
                            json!(String::from_utf8_lossy(s))
                        }
                        rusqlite::types::ValueRef::Blob(b) => json!(format!("blob {b:?}")),
                    };
                    o.insert(c.clone(), v);
                }
                Ok(Value::Object(o))
            })
            .unwrap()
            .map(Result::unwrap)
            .collect();
        out.insert(t, Value::Array(rows));
    }
    Value::Object(out)
}

fn schema_version(conn: &rusqlite::Connection) -> i64 {
    conn.query_row("PRAGMA schema_version", [], |r| r.get(0))
        .unwrap()
}

fn insert(conn: &rusqlite::Connection, rows: &Map<String, Value>) -> Result<(), String> {
    for (table, rs) in rows {
        for r in rs.as_array().into_iter().flatten() {
            let o = r.as_object().ok_or("a row is not an object")?;
            let cols: Vec<String> = o.keys().map(|k| format!("\"{k}\"")).collect();
            let vals: Vec<String> = o.values().map(literal).collect();
            conn.execute_batch(&format!(
                "INSERT INTO \"{table}\" ({}) VALUES ({})",
                cols.join(", "),
                vals.join(", ")
            ))
            .map_err(|e| format!("insert into {table}: {e}"))?;
        }
    }
    Ok(())
}

/// A database created from scratch with one push of `schema`.
fn created(schema: &Schema) -> Value {
    let f = Fresh::new();
    match push(&f.db, schema).as_str() {
        "ok" => schema_of(&f.conn),
        other => json!(other),
    }
}

fn run(req: &Request) -> Value {
    let f = Fresh::new();
    let setup = push(&f.db, &req.prev);
    if setup != "ok" {
        return json!({ "setup": format!("push prev: {setup}") });
    }
    if let Err(e) = insert(&f.conn, &req.rows) {
        return json!({ "setup": e });
    }
    let result = push_with(&f.db, &req.cur, &created_hints(&req.prev, &req.cur));
    let schema = schema_of(&f.conn);
    let rows = rows_of(&f.conn);
    let before = schema_version(&f.conn);
    let again = push(&f.db, &req.cur);
    let changed = schema_version(&f.conn) != before;
    json!({
        "setup": "ok",
        "result": result,
        "schema": schema,
        "rows": rows,
        "again": { "result": again, "schemaChanged": changed },
        "createdPrev": created(&req.prev),
        "createdCur": created(&req.cur),
    })
}

#[cfg(feature = "schemata")]
fn schemata_start() {
    let env = |k: &str| std::env::var(k).ok().and_then(|s| s.parse().ok());
    if let Some(id) = env("SCHEMATA_ACTIVE") {
        schemata::set_active(id);
    }
    if let Some(n) = env("SCHEMATA_BUDGET") {
        schemata::set_budget(n);
    }
}

#[cfg(feature = "schemata")]
fn schemata_finish() {
    let Ok(path) = std::env::var("SCHEMATA_RECORD") else {
        return;
    };
    let sites: Vec<Value> = schemata::record()
        .into_iter()
        .map(|(id, r, i)| json!([id, r, i]))
        .collect();
    let line = format!(
        "{}\n",
        json!({ "sites": sites, "maxHits": schemata::max_hits(), "exceeded": schemata::exceeded() })
    );
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .and_then(|mut f| f.write_all(line.as_bytes()))
        .expect("append the schemata record");
}

fn main() {
    // A panic in push is recorded as the result; keep its message off stderr's
    // default hook noise only when asked.
    #[cfg(feature = "schemata")]
    schemata_start();
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    for line in stdin.lock().lines() {
        let line = line.unwrap();
        let req: Request = serde_json::from_str(&line).expect("a request");
        #[cfg(feature = "schemata")]
        schemata::begin_call();
        #[allow(unused_mut)]
        let mut answer = run(&req);
        #[cfg(feature = "schemata")]
        {
            schemata::end_call();
            if schemata::exceeded() {
                answer["budget"] = json!(true);
            }
        }
        writeln!(stdout, "{answer}").unwrap();
        stdout.flush().unwrap();
    }
    #[cfg(feature = "schemata")]
    schemata_finish();
}

//! Runs `push` histories for the oracles in `oracles/src`.
//!
//! Reads one JSON request per line on stdin and answers one JSON line on
//! stdout. A request gives two schemas (`prev`, `cur`), the rows to insert
//! after `prev`, the rename answers, and whether drizzle's connection enforces
//! foreign keys before the change. For `op: "push"`, the harness pushes `prev`
//! to a new SQLite database, inserts the rows, pushes `cur`, pushes `cur`
//! again, and answers with what it saw. For `op: "migrate"`, it does the same
//! through migration files: the migration that `diff` generates from nothing
//! to `prev`, then the one `diff_with` generates from `prev` to `cur`, each
//! applied with `migrate`. It also makes `prev` and `cur` each in a database
//! of its own the same way, so that the oracles can compare the result with a
//! database created from scratch. The harness decides nothing: the oracles
//! compare.
//!
//! The schema and rows are read with SQLite's own catalog (`sqlite_master`,
//! `PRAGMA table_xinfo`, `foreign_key_list`, `index_list`), not with drizzle's
//! introspection, so that the observation does not depend on the code under
//! test.
//!
//! Built with `--features schemata`, the owned code carries every mutant (see
//! `../schemata`), and the environment picks one: `SCHEMATA_ACTIVE` (a mutant
//! id), `SCHEMATA_BUDGET` (sites a request may pass) and `SCHEMATA_RECORD` (a
//! file to which the harness appends, on exit, the sites reached and infected
//! and the most sites one request passed).

#[cfg(feature = "postgres")]
mod pg_query;
mod query;

/// The `pgQuery` request; without the `postgres` feature, a setup error.
fn pg_query(value: Value) -> Value {
    #[cfg(feature = "postgres")]
    return pg_query::run(&serde_json::from_value(value).expect("a pgQuery request"));
    #[cfg(not(feature = "postgres"))]
    {
        let _ = value;
        json!({ "setup": "the harness was built without the postgres feature" })
    }
}

use std::borrow::Cow;
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicU64, Ordering};

use drizzle_migrations::schema::Snapshot;
use drizzle_migrations::sqlite::ddl::{
    ColumnDef, ForeignKeyDef, IndexColumnDef, IndexDef, PrimaryKeyDef, ReferentialAction, TableDef,
    UniqueConstraintDef, View,
};
use drizzle_migrations::sqlite::{SQLiteDDL, SQLiteSnapshot};
use drizzle_migrations::{
    ConstraintKind, CreateHint, DiffOptions, Migration, RenameHints, RenameKind, Tracking,
};
use serde::Deserialize;
use serde_json::{Map, Value, json};

/// The expression of every generated column.
const GENERATED: &str = "(id * 2)";

#[derive(Deserialize)]
struct Column {
    name: String,
    #[serde(rename = "type")]
    ty: String,
    #[serde(rename = "notNull")]
    not_null: bool,
    /// A number or a string, rendered as an SQL literal, or `{"sql": ".."}`,
    /// an expression such as `CURRENT_TIMESTAMP`.
    default: Option<Value>,
    #[serde(default)]
    unique: bool,
    #[serde(default)]
    index: bool,
    /// `stored` or `virtual`: `GENERATED ALWAYS AS (id * 2)`.
    #[serde(default)]
    generated: Option<String>,
}

#[derive(Deserialize)]
struct Fk {
    /// The table `a_id` points at.
    table: String,
    /// `cascade` or `no action`.
    #[serde(rename = "onDelete")]
    on_delete: String,
}

#[derive(Deserialize)]
struct Table {
    name: String,
    columns: Vec<Column>,
    /// The table has `a_id INTEGER NOT NULL`.
    #[serde(default)]
    link: bool,
    /// `a_id` is a foreign key to `<table>(id)`.
    fk: Option<Fk>,
}

#[derive(Deserialize)]
struct Schema {
    tables: Vec<Table>,
    /// Views by name and `SELECT` (the part after `AS`), as `#[SQLiteView]`
    /// gives them to the snapshot.
    #[serde(default)]
    views: Vec<ViewSpec>,
}

#[derive(Deserialize)]
struct ViewSpec {
    name: String,
    definition: String,
}

/// The rename answers: tables `[from, to]`, columns `[table, from, to]`
/// with the table's new name, as `RenameHints::rename_column` takes it.
#[derive(Deserialize, Default)]
struct Renames {
    #[serde(default)]
    tables: Vec<(String, String)>,
    #[serde(default)]
    columns: Vec<(String, String, String)>,
    /// Answers beyond the plan's renames, which the oracles expect to be
    /// skipped (or refused under `strict`): any kind, any names.
    #[serde(default)]
    extra: Vec<Extra>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Extra {
    Table {
        from: String,
        to: String,
    },
    TableIn {
        from: String,
        to: String,
    },
    Column {
        table: String,
        from: String,
        to: String,
    },
    ColumnIn {
        table: String,
        from: String,
        to: String,
    },
    Index {
        table: String,
        from: String,
        to: String,
    },
    Constraint {
        table: String,
        from: String,
        to: String,
    },
    Enum {
        from: String,
        to: String,
    },
    Schema {
        from: String,
        to: String,
    },
}

fn yes() -> bool {
    true
}

#[derive(Deserialize)]
struct Request {
    /// `push` (the default) or `migrate`.
    #[serde(default)]
    op: Option<String>,
    prev: Schema,
    /// Rows by table name, each an object from column name to value.
    rows: Map<String, Value>,
    cur: Schema,
    #[serde(default)]
    renames: Renames,
    /// Whether drizzle's connection enforces foreign keys when `cur` is
    /// applied.
    #[serde(rename = "fkOn", default = "yes")]
    fk_on: bool,
    /// migrate only: `DiffOptions::strict_renames` (push_with has no such option).
    #[serde(default)]
    strict: bool,
}

fn leak(s: &str) -> &'static str {
    Box::leak(s.to_owned().into_boxed_str())
}

fn leak_cols(names: &[&str]) -> &'static [Cow<'static, str>] {
    Box::leak(
        names
            .iter()
            .map(|n| Cow::Borrowed(leak(n)))
            .collect::<Vec<_>>()
            .into_boxed_slice(),
    )
}

/// The drizzle schema for a request's schema, built the way `#[SQLiteTable]`
/// builds it (upper-case types, the primary key as its own `<table>_pk`
/// entity, a unique column as a `<table>_<column>_unique` constraint, the
/// foreign key named `fk_<table>_<column>_<target>_<column>_fk`), so that it
/// is the schema a user of the macros pushes; an index is `<table>_<column>_idx`.
/// The DDL types take `&'static` names, so the names are leaked; a request is
/// small and the harness short.
fn ddl(schema: &Schema) -> SQLiteDDL {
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
        if t.link {
            d.columns.push(
                ColumnDef::new(name, "a_id", "INTEGER")
                    .not_null()
                    .into_column(),
            );
        }
        if let Some(fk) = &t.fk {
            let action = match fk.on_delete.as_str() {
                "cascade" => ReferentialAction::Cascade,
                _ => ReferentialAction::NoAction,
            };
            d.fks.push(
                ForeignKeyDef::new(name, leak(&format!("fk_{name}_a_id_{}_id_fk", fk.table)))
                    .columns(&FK_COLS)
                    .references(leak(&fk.table), &FK_REFS)
                    .on_delete(action)
                    .into_foreign_key(),
            );
        }
        for c in &t.columns {
            let cname = leak(&c.name);
            let mut col = ColumnDef::new(name, cname, leak(&c.ty.to_uppercase()));
            if c.not_null {
                col = col.not_null();
            }
            if let Some(v) = &c.default {
                col = col.default_value(leak(&literal(v)));
            }
            match c.generated.as_deref() {
                Some("stored") => col = col.generated_stored(GENERATED),
                Some("virtual") => col = col.generated_virtual(GENERATED),
                _ => {}
            }
            d.columns.push(col.into_column());
            if c.unique {
                d.uniques.push(
                    UniqueConstraintDef::new(name, leak(&format!("{name}_{cname}_unique")))
                        .columns(leak_cols(&[cname]))
                        .into_unique_constraint(),
                );
            }
            if c.index {
                let cols: &'static [IndexColumnDef] =
                    Box::leak(vec![IndexColumnDef::new(cname)].into_boxed_slice());
                d.indexes.push(
                    IndexDef::new(name, leak(&format!("{name}_{cname}_idx")))
                        .columns(cols)
                        .into_index(),
                );
            }
        }
        d.pks.push(
            PrimaryKeyDef::new(name, leak(&format!("{name}_pk")))
                .columns(&PK_COLS)
                .into_primary_key(),
        );
    }
    for v in &schema.views {
        let mut view = View::new(v.name.clone());
        view.definition = Some(v.definition.clone().into());
        d.views.push(view);
    }
    d
}

fn literal(v: &Value) -> String {
    match v {
        Value::Null => "NULL".into(),
        Value::String(s) => format!("'{}'", s.replace('\'', "''")),
        Value::Object(o) => o
            .get("sql")
            .and_then(Value::as_str)
            .unwrap_or("NULL")
            .to_owned(),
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

fn snapshot(schema: &Schema) -> Snapshot {
    use drizzle_migrations::Schema as _;
    Dyn(ddl(schema)).to_snapshot()
}

type Db = drizzle::sqlite::rusqlite::Drizzle<()>;

static FILES: AtomicU64 = AtomicU64::new(0);

/// A new database file, opened twice: once for drizzle, once for the harness's
/// own reads and inserts (with foreign keys off, so that rows can point
/// nowhere when the schema allows it). Removed when dropped.
struct Fresh {
    db: Db,
    conn: rusqlite::Connection,
    path: std::path::PathBuf,
}

/// Where the databases go: `DRIZZLE_ORACLE_DB_DIR`, else `/dev/shm` when
/// there is one, else the temporary directory. Each commit syncs the file, so
/// on a disk the runs wait on the disk (a gap check took several times
/// longer with `/tmp` on disk, its CPUs mostly idle); the files are a few KB
/// and go when the request ends.
fn db_dir() -> std::path::PathBuf {
    if let Some(d) = std::env::var_os("DRIZZLE_ORACLE_DB_DIR") {
        return d.into();
    }
    let shm = std::path::Path::new("/dev/shm");
    if shm.is_dir() {
        shm.to_path_buf()
    } else {
        std::env::temp_dir()
    }
}

impl Fresh {
    fn new() -> Self {
        let n = FILES.fetch_add(1, Ordering::Relaxed);
        let path = db_dir().join(format!("drizzle-oracle-{}-{n}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let (db, ()) = Db::new(rusqlite::Connection::open(&path).unwrap());
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute_batch("PRAGMA foreign_keys=OFF").unwrap();
        Fresh { db, conn, path }
    }

    /// Whether drizzle's connection enforces foreign keys.
    fn fk(&self) -> bool {
        self.db
            .conn()
            .query_row("PRAGMA foreign_keys", [], |r| r.get::<_, i64>(0))
            .unwrap()
            != 0
    }

    fn set_fk(&self, on: bool) {
        self.db
            .conn()
            .execute_batch(if on {
                "PRAGMA foreign_keys=ON"
            } else {
                "PRAGMA foreign_keys=OFF"
            })
            .unwrap();
    }
}

impl Drop for Fresh {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

fn panic_message(p: &(dyn std::any::Any + Send)) -> String {
    p.downcast_ref::<String>()
        .cloned()
        .or_else(|| p.downcast_ref::<&str>().map(|s| s.to_string()))
        .unwrap_or_default()
}

/// The kind of an error. drizzle's errors carry no kind, so the documented
/// refusals are told apart by their message.
fn error_kind(m: String) -> String {
    if m.contains("push would drop data") {
        "refused: data loss".into()
    } else if m.contains("change storage affinity") {
        "refused: affinity".into()
    } else if m.contains("Configuration error") && m.contains("hint") {
        format!("refused: rename answer: {m}")
    } else {
        format!("error: {m}")
    }
}

fn outcome<T>(r: std::thread::Result<drizzle::Result<T>>) -> String {
    match r {
        Ok(Ok(_)) => "ok".into(),
        Ok(Err(e)) => error_kind(e.to_string()),
        Err(p) => format!("panic: {}", panic_message(&*p)),
    }
}

fn caught<T>(f: impl FnOnce() -> T) -> std::thread::Result<T> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(f))
}

fn push(db: &Db, schema: &Schema) -> String {
    push_with(db, schema, &RenameHints::new())
}

fn push_with(db: &Db, schema: &Schema, hints: &RenameHints) -> String {
    let d = Dyn(ddl(schema));
    outcome(caught(|| db.push_with(&d, hints)))
}

/// The answers to the rename questions for `prev` to `cur`: the renames the
/// request gives, and every other table and column that `cur` adds is
/// created. Without them, a change that drops one table and adds another
/// fails, asking which it is.
fn hints(prev: &Schema, cur: &Schema, renames: &Renames) -> RenameHints {
    let mut hints = RenameHints::new();
    for (from, to) in &renames.tables {
        hints = hints.rename_table(from, to);
    }
    for (table, from, to) in &renames.columns {
        hints = hints.rename_column(table, from, to);
    }
    for e in &renames.extra {
        hints = match e {
            Extra::Table { from, to } => hints.rename_table(from, to),
            Extra::TableIn { from, to } => hints.rename_table_in("main", from, to),
            Extra::Column { table, from, to } => hints.rename_column(table, from, to),
            Extra::ColumnIn { table, from, to } => hints.rename_column_in("main", table, from, to),
            Extra::Index { table, from, to } => hints.rename_index(table, from, to),
            Extra::Constraint { table, from, to } => {
                hints.rename_constraint(ConstraintKind::Unique, table, from, to)
            }
            Extra::Enum { from, to } => hints.rename_enum(from, to),
            Extra::Schema { from, to } => hints.rename_schema(from, to),
        };
    }
    let was = |name: &str| {
        renames
            .tables
            .iter()
            .find(|(_, to)| to == name)
            .map_or(name, |(from, _)| from.as_str())
            .to_owned()
    };
    for t in &cur.tables {
        let old = was(&t.name);
        match prev.tables.iter().find(|p| p.name == old) {
            None => hints = hints.create(CreateHint::new(RenameKind::Table, &t.name)),
            Some(p) => {
                for c in &t.columns {
                    let renamed = renames
                        .columns
                        .iter()
                        .any(|(table, _, to)| *table == t.name && *to == c.name);
                    if !renamed && !p.columns.iter().any(|x| x.name == c.name) {
                        hints = hints
                            .create(CreateHint::new(RenameKind::Column, &c.name).on_table(&t.name));
                    }
                }
            }
        }
    }
    hints
}

fn user_tables(conn: &rusqlite::Connection) -> Vec<String> {
    conn.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' \
         AND name NOT LIKE '__drizzle%' ORDER BY name",
    )
    .unwrap()
    .query_map([], |r| r.get(0))
    .unwrap()
    .map(Result::unwrap)
    .collect()
}

/// The user tables, as SQLite's catalog gives them: columns by name with their
/// declared type, NOT NULL, default, primary key and generation; the foreign
/// keys; and the indexes but the primary key's, with their columns (the name
/// only of an index made by `CREATE INDEX`: SQLite names the others).
fn schema_of(conn: &rusqlite::Connection) -> Value {
    let mut out = Map::new();
    for t in user_tables(conn) {
        let mut cols = Map::new();
        let mut st = conn
            .prepare(&format!("PRAGMA table_xinfo(\"{t}\")"))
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
                        "generated": match r.get::<_, i64>(6)? {
                            2 => json!("virtual"),
                            3 => json!("stored"),
                            _ => Value::Null,
                        },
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
        let mut st = conn
            .prepare(&format!("PRAGMA index_list(\"{t}\")"))
            .unwrap();
        let list: Vec<(String, bool, String)> = st
            .query_map([], |r| Ok((r.get(1)?, r.get::<_, i64>(2)? != 0, r.get(3)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        let mut indexes: Vec<Value> = list
            .into_iter()
            .filter(|(_, _, origin)| origin != "pk")
            .map(|(name, unique, origin)| {
                let columns: Vec<String> = conn
                    .prepare(&format!("PRAGMA index_info(\"{name}\")"))
                    .unwrap()
                    .query_map([], |r| r.get(2))
                    .unwrap()
                    .map(Result::unwrap)
                    .collect();
                json!({
                    "name": if origin == "c" { json!(name) } else { Value::Null },
                    "unique": unique,
                    "origin": origin,
                    "columns": columns,
                })
            })
            .collect();
        indexes.sort_by_key(Value::to_string);
        out.insert(
            t,
            json!({ "columns": cols, "fks": fks, "indexes": indexes }),
        );
    }
    Value::Object(out)
}

/// Every row of every user table, ordered by id, as objects from column name
/// to value (generated columns included).
fn rows_of(conn: &rusqlite::Connection) -> Value {
    let mut out = Map::new();
    for t in user_tables(conn) {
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

/// Every view, by name: its rows ordered by id, or the error SQLite gives for
/// it (a view whose table or column is gone fails only when read).
fn views_of(conn: &rusqlite::Connection) -> Value {
    let names: Vec<String> = conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'view' ORDER BY name")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    let mut out = Map::new();
    for v in names {
        let read = (|| -> rusqlite::Result<Value> {
            let mut st = conn.prepare(&format!("SELECT * FROM \"{v}\" ORDER BY id"))?;
            let cols: Vec<String> = st.column_names().iter().map(|s| s.to_string()).collect();
            let rows = st
                .query_map([], |r| {
                    let mut o = Map::new();
                    for (i, c) in cols.iter().enumerate() {
                        let v = match r.get_ref(i)? {
                            rusqlite::types::ValueRef::Null => Value::Null,
                            rusqlite::types::ValueRef::Integer(n) => json!(n),
                            rusqlite::types::ValueRef::Real(f) => json!(f),
                            rusqlite::types::ValueRef::Text(s) => json!(String::from_utf8_lossy(s)),
                            rusqlite::types::ValueRef::Blob(b) => json!(format!("blob {b:?}")),
                        };
                        o.insert(c.clone(), v);
                    }
                    Ok(Value::Object(o))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(Value::Array(rows))
        })();
        out.insert(v, read.unwrap_or_else(|e| json!(format!("error: {e}"))));
    }
    Value::Object(out)
}

/// The tracking table's rows: each migration's name and whether it finished.
fn tracking_of(conn: &rusqlite::Connection) -> Value {
    let exists: bool = conn
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE name = '__drizzle_migrations'",
            [],
            |r| r.get::<_, i64>(0),
        )
        .unwrap()
        != 0;
    if !exists {
        return json!([]);
    }
    let rows: Vec<Value> = conn
        .prepare("SELECT name, applied_at IS NOT NULL FROM __drizzle_migrations ORDER BY id")
        .unwrap()
        .query_map([], |r| {
            Ok(json!({ "name": r.get::<_, Option<String>>(0)?, "applied": r.get::<_, bool>(1)? }))
        })
        .unwrap()
        .map(Result::unwrap)
        .collect();
    Value::Array(rows)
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
    f.set_fk(req.fk_on);
    let fk_before = f.fk();
    let result = push_with(&f.db, &req.cur, &hints(&req.prev, &req.cur, &req.renames));
    let fk_after = f.fk();
    let schema = schema_of(&f.conn);
    let rows = rows_of(&f.conn);
    let views = views_of(&f.conn);
    let before = schema_version(&f.conn);
    let again = push(&f.db, &req.cur);
    let changed = schema_version(&f.conn) != before;
    json!({
        "setup": "ok",
        "result": result,
        "fkBefore": fk_before,
        "fkAfter": fk_after,
        "schema": schema,
        "rows": rows,
        "views": views,
        "again": { "result": again, "schemaChanged": changed },
        "createdPrev": created(&req.prev),
        "createdCur": created(&req.cur),
    })
}

/// The migration from nothing to `schema`, as `diff` generates it.
fn first_migration(schema: &Schema) -> Result<Migration, String> {
    let empty = Snapshot::empty(drizzle_types::Dialect::SQLite);
    match caught(|| drizzle_migrations::diff(&empty, &snapshot(schema))) {
        Ok(Ok(plan)) => Ok(Migration::new("0000_prev", &plan.to_sql())),
        Ok(Err(e)) => Err(format!("diff: {e}")),
        Err(p) => Err(format!("diff panicked: {}", panic_message(&*p))),
    }
}

fn migrate(db: &Db, migrations: &[Migration]) -> (String, Value) {
    match caught(|| db.migrate(migrations, Tracking::SQLITE)) {
        Ok(Ok(drizzle_migrations::MigrateOutcome::UpToDate)) => ("ok".into(), json!("up to date")),
        Ok(Ok(drizzle_migrations::MigrateOutcome::Applied { tags })) => ("ok".into(), json!(tags)),
        Ok(Err(e)) => (error_kind(e.to_string()), Value::Null),
        Err(p) => (format!("panic: {}", panic_message(&*p)), Value::Null),
    }
}

/// A database created from scratch with the one migration `diff` generates
/// for `schema`.
fn migrated(schema: &Schema) -> Value {
    let f = Fresh::new();
    match first_migration(schema).map(|m| migrate(&f.db, &[m])) {
        Ok((r, _)) if r == "ok" => schema_of(&f.conn),
        Ok((r, _)) => json!(r),
        Err(e) => json!(e),
    }
}

fn run_migrate(req: &Request) -> Value {
    let f = Fresh::new();
    let m0 = match first_migration(&req.prev) {
        Ok(m) => m,
        Err(e) => return json!({ "setup": e }),
    };
    let (setup, _) = migrate(&f.db, std::slice::from_ref(&m0));
    if setup != "ok" {
        return json!({ "setup": format!("migrate prev: {setup}") });
    }
    if let Err(e) = insert(&f.conn, &req.rows) {
        return json!({ "setup": e });
    }
    f.set_fk(req.fk_on);
    let options = DiffOptions::new()
        .with_renames(hints(&req.prev, &req.cur, &req.renames))
        .strict_renames(req.strict);
    let generated = caught(|| {
        drizzle_migrations::diff_with(&snapshot(&req.prev), &snapshot(&req.cur), &options)
    });
    let fk_before = f.fk();
    let mut sql = Value::Null;
    let (result, applied, data_loss, migrations) = match generated {
        Ok(Ok(plan)) => {
            sql = json!(plan.statements);
            let loss: Vec<Value> = plan
                .data_loss
                .iter()
                .map(|l| json!([l.table, l.column]))
                .collect();
            let m1 = Migration::new("0001_cur", &plan.to_sql());
            let ms = vec![m0, m1];
            let (r, applied) = migrate(&f.db, &ms);
            (r, applied, json!(loss), Some(ms))
        }
        Ok(Err(e)) => (error_kind(e.to_string()), Value::Null, Value::Null, None),
        Err(p) => (
            format!("panic: {}", panic_message(&*p)),
            Value::Null,
            Value::Null,
            None,
        ),
    };
    let fk_after = f.fk();
    let schema = schema_of(&f.conn);
    let rows = rows_of(&f.conn);
    let views = views_of(&f.conn);
    let tracking = tracking_of(&f.conn);
    let again = migrations.map(|ms| {
        let before = schema_version(&f.conn);
        let (r, applied) = migrate(&f.db, &ms);
        json!({ "result": r, "applied": applied, "schemaChanged": schema_version(&f.conn) != before })
    });
    json!({
        "setup": "ok",
        "result": result,
        "applied": applied,
        "dataLoss": data_loss,
        "sql": sql,
        "fkBefore": fk_before,
        "fkAfter": fk_after,
        "schema": schema,
        "rows": rows,
        "views": views,
        "tracking": tracking,
        "again": again,
        "createdPrev": migrated(&req.prev),
        "createdCur": migrated(&req.cur),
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

/// Appends the sites reached since the last take to `SCHEMATA_RECORD`, one
/// line, under `test` when given (the bridge takes after each test, so the
/// gap check can run only the tests that reached a mutant).
#[cfg(feature = "schemata")]
fn schemata_finish_as(test: Option<&str>, file: Option<&str>) {
    let Ok(path) = std::env::var("SCHEMATA_RECORD") else {
        return;
    };
    let sites: Vec<Value> = schemata::take_record()
        .into_iter()
        .map(|(id, r, i)| json!([id, r, i]))
        .collect();
    let line = format!(
        "{}\n",
        json!({ "test": test, "file": file, "sites": sites, "maxHits": schemata::max_hits(), "exceeded": schemata::exceeded() })
    );
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .and_then(|mut f| f.write_all(line.as_bytes()))
        .expect("append the schemata record");
}

#[cfg(feature = "schemata")]
fn schemata_finish() {
    schemata_finish_as(None, None);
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
        let value: Value = serde_json::from_str(&line).expect("a request");
        if value.get("op").and_then(Value::as_str) == Some("schemata-take") {
            #[cfg(feature = "schemata")]
            schemata_finish_as(
                value.get("test").and_then(Value::as_str),
                value.get("file").and_then(Value::as_str),
            );
            writeln!(stdout, "{{}}").unwrap();
            stdout.flush().unwrap();
            continue;
        }
        #[cfg(feature = "schemata")]
        schemata::begin_call();
        let op = value.get("op").and_then(Value::as_str);
        #[allow(unused_mut)]
        let mut answer = if op == Some("query") {
            query::run(&serde_json::from_value(value).expect("a query request"))
        } else if op == Some("pgQuery") {
            pg_query(value)
        } else {
            let req: Request = serde_json::from_value(value).expect("a request");
            match req.op.as_deref() {
                Some("migrate") => run_migrate(&req),
                _ => run(&req),
            }
        };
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

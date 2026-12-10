//! The `query` request: how a statement reads back the rows of one table
//! whose columns lie in the database in any order.
//!
//! The table is declared once, with the macros, as `items (id, a, b, n, m)`.
//! The request gives the order of its columns in the database, the rows it
//! holds, and one statement: a `select`, or an `insert`, `update` or `delete`
//! with `RETURNING`, reading every column through `()`, the table, or the
//! tuple of its columns. The harness creates the table with plain SQL in that
//! order, runs the statement through drizzle, and prints the rows it read and
//! the rows the table holds afterwards, each row by column name.

use drizzle::core::expr::eq;
use drizzle::sqlite::prelude::*;
use drizzle::sqlite::rusqlite::Drizzle;
use serde::Deserialize;
use serde_json::{Value, json};

#[SQLiteTable(name = "items")]
pub struct Items {
    #[column(primary)]
    pub id: i64,
    pub a: String,
    pub b: String,
    pub n: i64,
    pub m: Option<String>,
}

#[derive(SQLiteSchema)]
pub struct Schema {
    pub items: Items,
}

#[derive(Deserialize, Clone)]
struct Row {
    id: i64,
    a: String,
    b: String,
    n: i64,
    m: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Statement {
    Select,
    Insert {
        row: Row,
    },
    /// `UPDATE items SET a = ?, n = ? WHERE id = ?`.
    Update {
        id: i64,
        a: String,
        n: i64,
    },
    Delete {
        id: i64,
    },
}

#[derive(Deserialize)]
pub struct Request {
    /// The columns of `items` in their order in the database.
    order: Vec<String>,
    rows: Vec<Row>,
    statement: Statement,
    /// `unit` (`()`), `table`, or `tuple` (every column, one by one).
    target: String,
}

const DECLS: [(&str, &str); 5] = [
    ("id", "INTEGER PRIMARY KEY"),
    ("a", "TEXT NOT NULL"),
    ("b", "TEXT NOT NULL"),
    ("n", "INTEGER NOT NULL"),
    ("m", "TEXT"),
];

fn json_row(r: &SelectItems) -> Value {
    json!({ "id": r.id, "a": r.a, "b": r.b, "n": r.n, "m": r.m })
}

fn json_tuple(r: &(i64, String, String, i64, Option<String>)) -> Value {
    json!({ "id": r.0, "a": r.1, "b": r.2, "n": r.3, "m": r.4 })
}

fn stored(conn: &rusqlite::Connection) -> Value {
    let mut st = conn
        .prepare("SELECT id, a, b, n, m FROM items ORDER BY id")
        .unwrap();
    let rows = st
        .query_map([], |r| {
            Ok(json!({ "id": r.get::<_, i64>(0)?, "a": r.get::<_, String>(1)?, "b": r.get::<_, String>(2)?, "n": r.get::<_, i64>(3)?, "m": r.get::<_, Option<String>>(4)? }))
        })
        .unwrap()
        .map(Result::unwrap)
        .collect();
    Value::Array(rows)
}

macro_rules! read {
    ($q:expr, $target:expr, $items:expr) => {{
        use drizzle::core::ToSQL;
        match $target {
            "unit" => {
                let q = $q.returning(());
                let sql = q.to_sql().sql().to_string();
                let r: drizzle::Result<Vec<SelectItems>> = q.all();
                (sql, r.map(|v| v.iter().map(json_row).collect::<Vec<_>>()))
            }
            "table" => {
                let q = $q.returning($items);
                let sql = q.to_sql().sql().to_string();
                let r: drizzle::Result<Vec<SelectItems>> = q.all();
                (sql, r.map(|v| v.iter().map(json_row).collect::<Vec<_>>()))
            }
            _ => {
                let q = $q.returning(($items.id, $items.a, $items.b, $items.n, $items.m));
                let sql = q.to_sql().sql().to_string();
                let r: drizzle::Result<Vec<(i64, String, String, i64, Option<String>)>> = q.all();
                (sql, r.map(|v| v.iter().map(json_tuple).collect::<Vec<_>>()))
            }
        }
    }};
}

pub fn run(req: &Request) -> Value {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    let decls: Vec<String> = req
        .order
        .iter()
        .map(|c| {
            let (_, t) = DECLS
                .iter()
                .find(|(n, _)| n == c)
                .expect("a column of items");
            format!("\"{c}\" {t}")
        })
        .collect();
    conn.execute_batch(&format!("CREATE TABLE items ({});", decls.join(", ")))
        .unwrap();
    for r in &req.rows {
        conn.execute(
            "INSERT INTO items (id, a, b, n, m) VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![r.id, r.a, r.b, r.n, r.m],
        )
        .unwrap();
    }
    let (db, Schema { items }) = Drizzle::<Schema>::new(conn);
    let target = req.target.as_str();
    let (sql, read) = match &req.statement {
        Statement::Select => {
            use drizzle::core::ToSQL;
            match target {
                "unit" => {
                    let q = db.select(()).from(items);
                    let sql = q.to_sql().sql().to_string();
                    let r: drizzle::Result<Vec<SelectItems>> = q.all();
                    (sql, r.map(|v| v.iter().map(json_row).collect::<Vec<_>>()))
                }
                "table" => {
                    let q = db.select(items).from(items);
                    let sql = q.to_sql().sql().to_string();
                    let r: drizzle::Result<Vec<SelectItems>> = q.all();
                    (sql, r.map(|v| v.iter().map(json_row).collect::<Vec<_>>()))
                }
                _ => {
                    let q = db
                        .select((items.id, items.a, items.b, items.n, items.m))
                        .from(items);
                    let sql = q.to_sql().sql().to_string();
                    let r: drizzle::Result<Vec<(i64, String, String, i64, Option<String>)>> =
                        q.all();
                    (sql, r.map(|v| v.iter().map(json_tuple).collect::<Vec<_>>()))
                }
            }
        }
        Statement::Insert { row } => {
            let v = InsertItems::new(row.a.clone(), row.b.clone(), row.n).with_id(row.id);
            match &row.m {
                Some(m) => read!(
                    db.insert(items).values([v.with_m(m.clone())]),
                    target,
                    items
                ),
                None => read!(db.insert(items).values([v]), target, items),
            }
        }
        Statement::Update { id, a, n } => read!(
            db.update(items)
                .set(UpdateItems::default().with_a(a.clone()).with_n(*n))
                .r#where(eq(items.id, *id)),
            target,
            items
        ),
        Statement::Delete { id } => {
            read!(db.delete(items).r#where(eq(items.id, *id)), target, items)
        }
    };
    let (result, rows) = match read {
        Ok(rows) => ("ok".to_string(), Value::Array(rows)),
        Err(e) => (format!("error: {e}"), Value::Null),
    };
    json!({ "result": result, "rows": rows, "stored": stored(db.conn()), "sql": sql })
}

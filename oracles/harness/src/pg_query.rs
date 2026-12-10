//! The `pgQuery` request: the `query` request (see `query.rs`) on
//! PostgreSQL, with `postgres-sync`, and one more select shape, `distinctOn`
//! (`SELECT DISTINCT ON (n) .. ORDER BY n, id`).
//!
//! The database is the one `DRIZZLE_ORACLE_PG_URL` names. Each harness process
//! works in a schema of its own, `oracle_<pid>`, through `search_path`, and
//! creates the tables again for each request, so processes running at once do
//! not meet.

use drizzle::core::expr::eq;
use drizzle::core::asc;
use drizzle::postgres::prelude::*;
use drizzle::postgres::sync::Drizzle;
use serde::Deserialize;
use serde_json::{Value, json};

#[PostgresTable(name = "items")]
pub struct Items {
    #[column(primary)]
    pub id: i64,
    pub a: String,
    pub b: String,
    pub n: i64,
    pub m: Option<String>,
}

#[PostgresTable(name = "tags")]
pub struct Tags {
    #[column(primary)]
    pub id: i64,
    pub item_id: i64,
    pub label: String,
}

#[derive(PostgresSchema)]
pub struct Schema {
    pub items: Items,
    pub tags: Tags,
}

/// Some columns of `items`, under other names and in another order.
#[derive(PostgresFromRow, Debug, Default)]
#[from(Items)]
pub struct Picked {
    #[column(Items::n)]
    pub count: i64,
    #[column(Items::b)]
    pub label: String,
    #[column(Items::id)]
    pub key: i64,
}

pub struct ItTag;
impl drizzle::core::Tag for ItTag {
    const NAME: &'static str = "it";
}

pub struct DTag;
impl drizzle::core::Tag for DTag {
    const NAME: &'static str = "d";
}

#[derive(Deserialize, Clone)]
struct Row {
    id: i64,
    a: String,
    b: String,
    n: i64,
    m: Option<String>,
}

#[derive(Deserialize, Clone)]
struct TagRow {
    id: i64,
    item_id: i64,
    label: String,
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

fn plain() -> String {
    "plain".to_string()
}

fn tags_order() -> Vec<String> {
    vec!["id".into(), "item_id".into(), "label".into()]
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    /// The columns of `items` in their order in the database.
    order: Vec<String>,
    rows: Vec<Row>,
    /// The columns of `tags` in their order in the database.
    #[serde(default = "tags_order")]
    tags_order: Vec<String>,
    #[serde(default)]
    tags: Vec<TagRow>,
    statement: Statement,
    /// A select's shape: `plain`, `alias`, `join`, `leftJoin`, `selfJoin`,
    /// `derived`, `unionAll`, `derivedPartial` (`()` from a derived table of
    /// `n`, `m`, `a`), `tagsLeftJoin` (`tags` left joined to `items`) or
    /// `aliasLeftJoin` (`items AS it` left joined to `tags`); on PostgreSQL
    /// also `distinctOn`.
    #[serde(default = "plain")]
    shape: String,
    /// `unit` (`()`), `table`, `tuple` (every column, one by one), `partial`
    /// (`n`, `m`, `a`) or `fromRow` ([`Picked`]).
    target: String,
}

const DECLS: [(&str, &str); 5] = [
    ("id", "BIGINT PRIMARY KEY"),
    ("a", "TEXT NOT NULL"),
    ("b", "TEXT NOT NULL"),
    ("n", "BIGINT NOT NULL"),
    ("m", "TEXT"),
];

const TAG_DECLS: [(&str, &str); 3] = [
    ("id", "BIGINT PRIMARY KEY"),
    ("item_id", "BIGINT NOT NULL"),
    ("label", "TEXT NOT NULL"),
];

fn item(r: &SelectItems) -> Value {
    json!({ "id": r.id, "a": r.a, "b": r.b, "n": r.n, "m": r.m })
}

fn tag(r: &SelectTags) -> Value {
    json!({ "id": r.id, "item_id": r.item_id, "label": r.label })
}

fn whole(r: &(i64, String, String, i64, Option<String>)) -> Value {
    json!({ "id": r.0, "a": r.1, "b": r.2, "n": r.3, "m": r.4 })
}

fn partial(r: &(i64, Option<String>, String)) -> Value {
    json!({ "n": r.0, "m": r.1, "a": r.2 })
}

fn picked(r: &Picked) -> Value {
    json!({ "n": r.count, "b": r.label, "id": r.key })
}

fn pair(left: Value, right: Value) -> Value {
    json!({ "left": left, "right": right })
}

fn stored(conn: &mut postgres::Client) -> Value {
    let rows = conn
        .query("SELECT id, a, b, n, m FROM items ORDER BY id", &[])
        .unwrap()
        .iter()
        .map(|r| {
            json!({ "id": r.get::<_, i64>(0), "a": r.get::<_, String>(1), "b": r.get::<_, String>(2), "n": r.get::<_, i64>(3), "m": r.get::<_, Option<String>>(4) })
        })
        .collect();
    Value::Array(rows)
}

/// Runs `$q`, reading rows of type `$ty`, each printed by `$f`.
macro_rules! all {
    ($q:expr, $ty:ty, $f:expr) => {{
        use drizzle::core::ToSQL;
        let q = $q;
        let sql = q.to_sql().sql().to_string();
        let r: drizzle::Result<Vec<$ty>> = q.all();
        (
            sql,
            Some(r.map(|v| v.iter().map($f).collect::<Vec<Value>>())),
        )
    }};
}

/// `RETURNING` through each target.
macro_rules! read {
    ($q:expr, $target:expr, $items:expr) => {{
        match $target {
            "unit" => all!($q.returning(()), SelectItems, item),
            "table" => all!($q.returning($items), SelectItems, item),
            "tuple" => all!(
                $q.returning(($items.id, $items.a, $items.b, $items.n, $items.m)),
                (i64, String, String, i64, Option<String>),
                whole
            ),
            "partial" => all!(
                $q.returning(($items.n, $items.m, $items.a)),
                (i64, Option<String>, String),
                partial
            ),
            "fromRow" => all!($q.returning(Picked::Select), Picked, picked),
            _ => (String::new(), None),
        }
    }};
}

type Read = (String, Option<drizzle::Result<Vec<Value>>>);

fn select(db: &Drizzle<Schema>, items: Items, tags: Tags, shape: &str, target: &str) -> Read {
    match (shape, target) {
        ("plain", "unit") => all!(db.select(()).from(items), SelectItems, item),
        ("plain", "table") => all!(db.select(items).from(items), SelectItems, item),
        ("plain", "tuple") => all!(
            db.select((items.id, items.a, items.b, items.n, items.m))
                .from(items),
            (i64, String, String, i64, Option<String>),
            whole
        ),
        ("plain", "partial") => all!(
            db.select((items.n, items.m, items.a)).from(items),
            (i64, Option<String>, String),
            partial
        ),
        ("plain", "fromRow") => all!(db.select(Picked::Select).from(items), Picked, picked),

        ("alias", _) => {
            let it = Items::alias::<ItTag>();
            match target {
                "unit" => all!(db.select(()).from(it), SelectItems, item),
                "table" => all!(db.select(it).from(it), SelectItems, item),
                "tuple" => all!(
                    db.select((it.id, it.a, it.b, it.n, it.m)).from(it),
                    (i64, String, String, i64, Option<String>),
                    whole
                ),
                "partial" => all!(
                    db.select((it.n, it.m, it.a)).from(it),
                    (i64, Option<String>, String),
                    partial
                ),
                _ => (String::new(), None),
            }
        }

        ("join", "unit") => all!(
            db.select(())
                .from(items)
                .inner_join((tags, eq(tags.item_id, items.id))),
            (SelectItems, SelectTags),
            |(l, r): &(SelectItems, SelectTags)| pair(item(l), tag(r))
        ),
        ("join", "partial") => all!(
            db.select((items.n, items.m, items.a))
                .from(items)
                .inner_join((tags, eq(tags.item_id, items.id))),
            (i64, Option<String>, String),
            partial
        ),
        ("leftJoin", "unit") => all!(
            db.select(())
                .from(items)
                .left_join((tags, eq(tags.item_id, items.id))),
            (SelectItems, Option<SelectTags>),
            |(l, r): &(SelectItems, Option<SelectTags>)| pair(
                item(l),
                r.as_ref().map_or(Value::Null, tag)
            )
        ),
        ("selfJoin", "unit") => {
            let it = Items::alias::<ItTag>();
            all!(
                db.select(())
                    .from(items)
                    .inner_join((it, eq(it.id, items.id))),
                (SelectItems, SelectItems),
                |(l, r): &(SelectItems, SelectItems)| pair(item(l), item(r))
            )
        }

        ("derived", _) => {
            let d = db.select(()).from(items).alias(DTag);
            match target {
                "unit" => all!(db.select(()).from(d), SelectItems, item),
                "tuple" => {
                    let f = d.fields();
                    all!(
                        db.select((f.id, f.a, f.b, f.n, f.m)).from(d.clone()),
                        (i64, String, String, i64, Option<String>),
                        whole
                    )
                }
                "table" => {
                    let f = d.fields();
                    all!(db.select(f).from(d.clone()), SelectItems, item)
                }
                "partial" => {
                    let f = d.fields();
                    all!(
                        db.select((f.n, f.m, f.a)).from(d.clone()),
                        (i64, Option<String>, String),
                        partial
                    )
                }
                _ => (String::new(), None),
            }
        }

        ("derivedPartial", "unit") => {
            let d = db
                .select((items.n, items.m, items.a))
                .from(items)
                .alias(DTag);
            all!(
                db.select(()).from(d),
                (i64, Option<String>, String),
                partial
            )
        }
        ("tagsLeftJoin", "unit") => all!(
            db.select(())
                .from(tags)
                .left_join((items, eq(items.id, tags.item_id))),
            (SelectTags, Option<SelectItems>),
            |(l, r): &(SelectTags, Option<SelectItems>)| pair(
                tag(l),
                r.as_ref().map_or(Value::Null, item)
            )
        ),
        ("aliasLeftJoin", "unit") => {
            let it = Items::alias::<ItTag>();
            all!(
                db.select(())
                    .from(it)
                    .left_join((tags, eq(tags.item_id, it.id))),
                (SelectItems, Option<SelectTags>),
                |(l, r): &(SelectItems, Option<SelectTags>)| pair(
                    item(l),
                    r.as_ref().map_or(Value::Null, tag)
                )
            )
        }
        ("distinctOn", "unit") => all!(
            db.select_distinct_on(items.n, ())
                .from(items)
                .order_by([asc(items.n), asc(items.id)]),
            SelectItems,
            item
        ),
        ("distinctOn", "table") => all!(
            db.select_distinct_on(items.n, items)
                .from(items)
                .order_by([asc(items.n), asc(items.id)]),
            SelectItems,
            item
        ),
        ("distinctOn", "partial") => all!(
            db.select_distinct_on(items.n, (items.n, items.m, items.a))
                .from(items)
                .order_by([asc(items.n), asc(items.id)]),
            (i64, Option<String>, String),
            partial
        ),
        ("unionAll", _) => match target {
            "unit" => all!(
                db.select(())
                    .from(items)
                    .union_all(db.select(()).from(items).r#where(eq(items.id, 1))),
                SelectItems,
                item
            ),
            "table" => all!(
                db.select(items)
                    .from(items)
                    .union_all(db.select(items).from(items).r#where(eq(items.id, 1))),
                SelectItems,
                item
            ),
            "partial" => all!(
                db.select((items.n, items.m, items.a))
                    .from(items)
                    .union_all(
                        db.select((items.n, items.m, items.a))
                            .from(items)
                            .r#where(eq(items.id, 1))
                    ),
                (i64, Option<String>, String),
                partial
            ),
            _ => (String::new(), None),
        },

        _ => (String::new(), None),
    }
}

fn create(conn: &mut postgres::Client, table: &str, order: &[String], decls: &[(&str, &str)]) {
    let decls: Vec<String> = order
        .iter()
        .map(|c| {
            let (_, t) = decls
                .iter()
                .find(|(n, _)| n == c)
                .expect("a column of the table");
            format!("\"{c}\" {t}")
        })
        .collect();
    conn.batch_execute(&format!("CREATE TABLE {table} ({});", decls.join(", ")))
        .unwrap();
}

/// A connection to the database `DRIZZLE_ORACLE_PG_URL` names, in this
/// process's schema, holding no tables.
fn connect() -> Result<postgres::Client, String> {
    let url = std::env::var("DRIZZLE_ORACLE_PG_URL")
        .map_err(|_| "DRIZZLE_ORACLE_PG_URL is not set".to_string())?;
    let mut conn = postgres::Client::connect(&url, postgres::NoTls).map_err(|e| e.to_string())?;
    let schema = format!("oracle_{}", std::process::id());
    conn.batch_execute(&format!(
        "SET client_min_messages TO warning; CREATE SCHEMA IF NOT EXISTS {schema}; SET search_path TO {schema}; DROP TABLE IF EXISTS items, tags;"
    ))
    .map_err(|e| e.to_string())?;
    Ok(conn)
}

pub fn run(req: &Request) -> Value {
    let mut conn = match connect() {
        Ok(conn) => conn,
        Err(e) => return json!({ "setup": format!("no PostgreSQL: {e}") }),
    };
    create(&mut conn, "items", &req.order, &DECLS);
    create(&mut conn, "tags", &req.tags_order, &TAG_DECLS);
    for r in &req.rows {
        conn.execute(
            "INSERT INTO items (id, a, b, n, m) VALUES ($1, $2, $3, $4, $5)",
            &[&r.id, &r.a, &r.b, &r.n, &r.m],
        )
        .unwrap();
    }
    for t in &req.tags {
        conn.execute(
            "INSERT INTO tags (id, item_id, label) VALUES ($1, $2, $3)",
            &[&t.id, &t.item_id, &t.label],
        )
        .unwrap();
    }
    let (mut db, Schema { items, tags }) = Drizzle::<Schema>::new(conn);
    let target = req.target.as_str();
    let (sql, read) = match &req.statement {
        Statement::Select => select(&db, items, tags, &req.shape, target),
        Statement::Insert { row } => {
            let v = InsertItems::new(row.id, row.a.clone(), row.b.clone(), row.n);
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
    let Some(read) = read else {
        return json!({ "setup": format!("no statement of shape {} through {target}", req.shape) });
    };
    let (result, rows) = match read {
        Ok(rows) => ("ok".to_string(), Value::Array(rows)),
        Err(e) => (format!("error: {e}"), Value::Null),
    };
    json!({ "result": result, "rows": rows, "stored": stored(db.conn_mut()), "sql": sql })
}

//! Free functions that render single SQL clauses (`SELECT ...`,
//! `WHERE ...`, `LIMIT ...`, `UNION`, ...). The ones for a clause that
//! continues a statement append it to that statement.
//!
//! Dialect builders assemble statements from these. They do no type or
//! scope checking beyond their bounds; prefer the builders in application
//! code.
//!
//! # Examples
//!
//! ```
//! use drizzle_core::SQL;
//! use drizzle_core::helpers::{from, limit, select};
//! # use drizzle_core::{Dialect, SQLParam, SQLiteDialect};
//! # use std::borrow::Cow;
//! # #[derive(Debug, Clone, PartialEq)]
//! # struct Value(i64);
//! # impl SQLParam for Value {
//! #     const DIALECT: Dialect = Dialect::SQLite;
//! #     type DialectMarker = SQLiteDialect;
//! # }
//! # impl From<Value> for Cow<'_, Value> {
//! #     fn from(value: Value) -> Self { Cow::Owned(value) }
//! # }
//!
//! let sql: SQL<'_, Value> = select(SQL::ident("id"));
//! let sql = from(sql, SQL::ident("users"));
//! let sql = limit(sql, 10);
//! assert_eq!(sql.sql(), r#"SELECT "id" FROM "users" LIMIT 10"#);
//! ```

use crate::prelude::Cow;
use crate::{
    PaginationArg, SQL, SQLChunk, SQLModel, SQLSchemaType, SQLTable, ToSQL, Token,
    builder::OffsetAllowed,
    expr::Expr,
    traits::{SQLParam, columns_in},
    types::BooleanLike,
};
use smallvec::{SmallVec, smallvec};

/// The `LIMIT` MySQL renders before an `OFFSET` that has no limit of its own.
///
/// MySQL has no bare `OFFSET`. Its manual suggests `18446744073709551615`
/// (`u64::MAX`) for "every remaining row", but for a `UNION` MySQL adds the
/// offset to the limit, and `u64::MAX + offset` wraps: the query returns no
/// rows (MySQL 8.0 and 8.4). `i64::MAX` is just as unbounded in practice and
/// leaves room for any offset.
#[doc(hidden)]
pub const MYSQL_UNBOUNDED_LIMIT: &str = "9223372036854775807";

/// Renders `SELECT <columns>`.
///
/// When `columns` is empty and a table follows in `FROM`, rendering expands
/// the projection into that table's columns. A table as `columns` selects
/// every column of it, as `"table"."column"`, in their declared order; an
/// aliased table or a derived table's fields (`"table" AS "alias"`), as
/// `"alias"."column"`.
pub fn select<'a, Value, T>(columns: T) -> SQL<'a, Value>
where
    Value: SQLParam,
    T: ToSQL<'a, Value>,
{
    SQL::from(Token::SELECT).append(table_columns(columns.into_sql()))
}

/// Renders `SELECT DISTINCT <columns>`, like [`select`].
pub fn select_distinct<'a, Value, T>(columns: T) -> SQL<'a, Value>
where
    Value: SQLParam,
    T: ToSQL<'a, Value>,
{
    SQL::from_iter([Token::SELECT, Token::DISTINCT]).append(table_columns(columns.into_sql()))
}

/// A projection that is one table, or one aliased table, written as that
/// table's columns: the row type reads every column in its declared order,
/// which `"table"` alone (a column named like the table, or nothing) does not
/// give. Any other projection, and a table whose columns are unknown, is
/// returned unchanged.
#[cfg_attr(
    feature = "schemata",
    schemata_macro::mutate("core::helpers::table_columns")
)]
pub fn table_columns<'a, Value: SQLParam>(columns: SQL<'a, Value>) -> SQL<'a, Value> {
    let (table, alias) = match columns.chunks.as_slice() {
        [SQLChunk::Table(table)] => (*table, None),
        [
            SQLChunk::Table(table),
            SQLChunk::Token(Token::AS),
            SQLChunk::Ident(alias),
        ] => (*table, Some(alias.clone())),
        _ => return columns,
    };
    if table.column_names.is_empty() {
        return columns;
    }
    SQL::join(
        table.column_names.iter().map(|name| {
            let source = match &alias {
                Some(alias) => SQLChunk::Ident(alias.clone()),
                None => SQLChunk::Table(table),
            };
            SQL::empty()
                .push(source)
                .push(Token::DOT)
                .push(SQLChunk::Ident(Cow::Borrowed(*name)))
        }),
        Token::COMMA,
    )
}

/// The columns of `RETURNING` for `statement`, an INSERT, UPDATE or DELETE
/// so far. Every column (`()`, or the table itself) is the target's columns
/// by name, in their declared order: the row is read in that order, and
/// `RETURNING *` gives the table's order in the database, which differs once
/// a column was added later or the table was made by an older schema. The
/// target is the first table after the `INSERT`, `UPDATE` or `DELETE` outside
/// any parentheses, so that a table in a `WITH` clause is not taken for it.
/// `*` remains when the target's columns are unknown.
#[cfg_attr(
    feature = "schemata",
    schemata_macro::mutate("core::helpers::returning_columns")
)]
fn returning_columns<'a, Value: SQLParam>(
    statement: &SQL<'a, Value>,
    columns: SQL<'a, Value>,
) -> SQL<'a, Value> {
    if !matches!(columns.chunks.as_slice(), [] | [SQLChunk::Table(_)]) {
        return columns;
    }
    let mut depth = 0usize;
    let mut verb = None;
    for (index, chunk) in statement.chunks.iter().enumerate() {
        match chunk {
            SQLChunk::Token(Token::LPAREN) => depth += 1,
            SQLChunk::Token(Token::RPAREN) => depth = depth.saturating_sub(1),
            SQLChunk::Token(Token::INSERT | Token::UPDATE | Token::DELETE) if depth == 0 => {
                verb = Some(index);
            }
            _ => {}
        }
    }
    let target = verb.and_then(|verb| {
        statement.chunks[verb..]
            .iter()
            .find_map(|chunk| match chunk {
                SQLChunk::Table(table) => Some(table.column_names),
                _ => None,
            })
    });
    match target {
        Some(names) if !names.is_empty() => SQL::join(
            names
                .iter()
                .map(|name| SQL::empty().push(SQLChunk::Ident(Cow::Borrowed(*name)))),
            Token::COMMA,
        ),
        _ => SQL::from(Token::STAR),
    }
}

/// Clauses found outside any parentheses of a query used as a set-operation
/// operand.
#[derive(Debug, Default, Clone, Copy)]
struct OperandShape {
    /// `ORDER BY`, `LIMIT`, `OFFSET` or a locking `FOR` clause, which would
    /// otherwise apply to the whole compound (or be rejected before it).
    has_tail: bool,
    /// A `UNION` or `EXCEPT` operator.
    has_union_or_except: bool,
    /// An `INTERSECT` operator.
    has_intersect: bool,
    /// The query opens with a `WITH` clause.
    starts_with_cte: bool,
}

impl OperandShape {
    fn of<V: SQLParam>(sql: &SQL<'_, V>) -> Self {
        let mut shape = Self::default();
        let mut depth = 0usize;
        let mut leading = true;

        for chunk in &sql.chunks {
            match chunk {
                // A sqlcommenter comment may precede the query.
                SQLChunk::Raw(text) if leading && text.trim_start().starts_with("/*") => {
                    continue;
                }
                SQLChunk::Token(Token::LPAREN) => depth += 1,
                SQLChunk::Token(Token::RPAREN) => depth = depth.saturating_sub(1),
                SQLChunk::Token(Token::WITH) if leading => shape.starts_with_cte = true,
                SQLChunk::Token(Token::ORDER | Token::LIMIT | Token::OFFSET | Token::FOR)
                    if depth == 0 =>
                {
                    shape.has_tail = true;
                }
                SQLChunk::Token(Token::UNION | Token::EXCEPT) if depth == 0 => {
                    shape.has_union_or_except = true;
                }
                SQLChunk::Token(Token::INTERSECT) if depth == 0 => shape.has_intersect = true,
                _ => {}
            }
            leading = false;
        }

        shape
    }

    const fn is_compound(self) -> bool {
        self.has_union_or_except || self.has_intersect
    }
}

/// Makes `operand` a single set-operation operand.
///
/// `PostgreSQL` and `MySQL` accept a parenthesized query there. `SQLite` does
/// not, so the operand becomes a derived table instead; its columns keep their
/// names and order.
fn group_set_operand<'a, V: SQLParam>(operand: SQL<'a, V>) -> SQL<'a, V> {
    match V::DIALECT {
        crate::Dialect::SQLite => {
            SQL::from_iter([Token::SELECT, Token::STAR, Token::FROM]).append(operand.parens())
        }
        crate::Dialect::PostgreSQL | crate::Dialect::MySQL => operand.parens(),
    }
}

/// Joins two queries with a set operator, grouping an operand whenever it
/// would not otherwise parse as one operand of this operator:
///
/// - an operand with its own `ORDER BY` / `LIMIT` / `OFFSET`, which would
///   otherwise limit the whole compound or be rejected before the operator;
/// - a compound right operand, so `a.union(b.except(c))` is `A ∪ (B − C)`;
/// - a right operand that opens with `WITH`;
/// - on `PostgreSQL` and `MySQL`, a left `UNION` / `EXCEPT` compound joined by
///   `INTERSECT`, which binds tighter there, so chains apply left to right.
///
/// Plain operands and left-to-right chains render unchanged.
fn set_op<'a, Value, L, R>(left: L, op: Token, all: bool, right: R) -> SQL<'a, Value>
where
    Value: SQLParam,
    L: ToSQL<'a, Value>,
    R: ToSQL<'a, Value>,
{
    let left = left.into_sql();
    let right = right.into_sql();

    let left_shape = OperandShape::of(&left);
    let intersect_binds_tighter = !matches!(Value::DIALECT, crate::Dialect::SQLite);
    let left = if left_shape.has_tail
        || (intersect_binds_tighter
            && matches!(op, Token::INTERSECT)
            && left_shape.has_union_or_except)
    {
        group_set_operand(left)
    } else {
        left
    };

    let right_shape = OperandShape::of(&right);
    let right = if right_shape.has_tail || right_shape.is_compound() || right_shape.starts_with_cte
    {
        group_set_operand(right)
    } else {
        right
    };

    let op_sql = if all {
        SQL::from(op).push(Token::ALL)
    } else {
        SQL::from(op)
    };

    left.append(op_sql).append(right)
}

/// Renders `<left> UNION <right>`.
///
/// An operand that would not parse as one operand on its own (it has an
/// `ORDER BY` / `LIMIT`, or is itself compound) is grouped first: in
/// parentheses on PostgreSQL and MySQL, as `SELECT * FROM (...)` on SQLite.
///
/// # Examples
///
/// ```
/// use drizzle_core::SQL;
/// use drizzle_core::helpers::union;
/// # use drizzle_core::{Dialect, SQLParam, SQLiteDialect};
/// # use std::borrow::Cow;
/// # #[derive(Debug, Clone, PartialEq)]
/// # struct Value(i64);
/// # impl SQLParam for Value {
/// #     const DIALECT: Dialect = Dialect::SQLite;
/// #     type DialectMarker = SQLiteDialect;
/// # }
/// # impl From<Value> for Cow<'_, Value> {
/// #     fn from(value: Value) -> Self { Cow::Owned(value) }
/// # }
///
/// let sql: SQL<'_, Value> = union(SQL::raw("SELECT 1"), SQL::raw("SELECT 2"));
/// assert_eq!(sql.sql(), "SELECT 1 UNION SELECT 2");
/// ```
pub fn union<'a, Value, L, R>(left: L, right: R) -> SQL<'a, Value>
where
    Value: SQLParam,
    L: ToSQL<'a, Value>,
    R: ToSQL<'a, Value>,
{
    set_op(left, Token::UNION, false, right)
}

/// Renders `<left> UNION ALL <right>`, grouping operands like [`union`].
pub fn union_all<'a, Value, L, R>(left: L, right: R) -> SQL<'a, Value>
where
    Value: SQLParam,
    L: ToSQL<'a, Value>,
    R: ToSQL<'a, Value>,
{
    set_op(left, Token::UNION, true, right)
}

/// Renders `<left> INTERSECT <right>`, grouping operands like [`union`].
pub fn intersect<'a, Value, L, R>(left: L, right: R) -> SQL<'a, Value>
where
    Value: SQLParam,
    L: ToSQL<'a, Value>,
    R: ToSQL<'a, Value>,
{
    set_op(left, Token::INTERSECT, false, right)
}

/// Renders `<left> INTERSECT ALL <right>`, grouping operands like [`union`].
pub fn intersect_all<'a, Value, L, R>(left: L, right: R) -> SQL<'a, Value>
where
    Value: SQLParam,
    L: ToSQL<'a, Value>,
    R: ToSQL<'a, Value>,
{
    set_op(left, Token::INTERSECT, true, right)
}

/// Renders `<left> EXCEPT <right>`, grouping operands like [`union`].
pub fn except<'a, Value, L, R>(left: L, right: R) -> SQL<'a, Value>
where
    Value: SQLParam,
    L: ToSQL<'a, Value>,
    R: ToSQL<'a, Value>,
{
    set_op(left, Token::EXCEPT, false, right)
}

/// Renders `<left> EXCEPT ALL <right>`, grouping operands like [`union`].
pub fn except_all<'a, Value, L, R>(left: L, right: R) -> SQL<'a, Value>
where
    Value: SQLParam,
    L: ToSQL<'a, Value>,
    R: ToSQL<'a, Value>,
{
    set_op(left, Token::EXCEPT, true, right)
}

/// Renders `INSERT INTO <table>`.
pub fn insert<'a, Table, Type, Value>(table: &Table) -> SQL<'a, Value>
where
    Type: SQLSchemaType,
    Value: SQLParam,
    Table: SQLTable<'a, Type, Value>,
{
    SQL::from_iter([Token::INSERT, Token::INTO]).append(table)
}

/// Appends the rows of an INSERT to `statement`, its `INSERT INTO table`.
///
/// Every row lists the columns that any row sets, with the column's default
/// where it sets none itself. Rows that set no column at all, and an empty
/// list of rows, take a form of their own in each dialect.
#[must_use]
pub fn insert_rows<'a, V, Row>(
    mut statement: SQL<'a, V>,
    rows: impl IntoIterator<Item = Row>,
) -> SQL<'a, V>
where
    V: SQLParam + 'a,
    Row: SQLModel<'a, V>,
{
    let rows: SmallVec<[Row; 1]> = rows.into_iter().collect();
    if rows.is_empty() {
        return statement.append(insert_no_rows(Row::COLUMNS));
    }
    let mut set: SmallVec<[bool; 32]> = smallvec![false; Row::COLUMNS.len()];
    for row in &rows {
        row.mark_columns(&mut set);
    }
    let width = set.iter().filter(|set| **set).count();
    if width == 0 {
        return statement.append(insert_default_rows(rows.len()));
    }

    // Per row: its values, the commas between them, two parentheses and the
    // comma after it.
    let chunks = (rows.len() + 1).saturating_mul(2 * width + 2);
    statement.chunks.reserve_exact(chunks);
    statement.push_mut(Token::LPAREN);
    for (index, column) in columns_in(Row::COLUMNS, &set).enumerate() {
        if index > 0 {
            statement.push_mut(Token::COMMA);
        }
        statement.push_mut(SQLChunk::ident_static(column.name));
    }
    statement.push_mut(Token::RPAREN);
    statement.push_mut(Token::VALUES);
    for (index, row) in rows.into_iter().enumerate() {
        if index > 0 {
            statement.push_mut(Token::COMMA);
        }
        statement.push_mut(Token::LPAREN);
        row.write_values(&set, &mut statement);
        statement.push_mut(Token::RPAREN);
    }
    statement
}

/// Inserts no rows, from a SELECT that returns none, so that the statement
/// still runs: it changes nothing and `RETURNING` returns no rows.
///
/// It names the first primary-key column, which is never a generated column,
/// or else the first column.
fn insert_no_rows<'a, V: SQLParam>(columns: &[crate::ColumnRef]) -> SQL<'a, V> {
    let column = columns
        .iter()
        .find(|column| column.flags.contains(crate::ColumnFlags::PRIMARY_KEY))
        .or_else(|| columns.first());
    let Some(column) = column else {
        return SQL::from(Token::VALUES);
    };
    SQL::ident(column.name)
        .parens()
        .append(SQL::raw(match V::DIALECT {
            crate::Dialect::SQLite => "SELECT NULL WHERE 1 = 0",
            // `OVERRIDING SYSTEM VALUE` allows naming an identity column
            // declared `GENERATED ALWAYS`.
            crate::Dialect::PostgreSQL => "OVERRIDING SYSTEM VALUE SELECT NULL WHERE 1 = 0",
            crate::Dialect::MySQL => "SELECT NULL FROM DUAL WHERE 1 = 0",
        }))
}

/// Inserts `count` rows that leave every column to its default.
fn insert_default_rows<'a, V: SQLParam + 'a>(count: usize) -> SQL<'a, V> {
    let rows = |row: SQL<'a, V>| SQL::join(core::iter::repeat_n(row.parens(), count), Token::COMMA);
    match V::DIALECT {
        crate::Dialect::SQLite | crate::Dialect::PostgreSQL if count == 1 => {
            SQL::from_iter([Token::DEFAULT, Token::VALUES])
        }
        // `DEFAULT VALUES` inserts one row, and SQLite has no DEFAULT keyword
        // inside VALUES. A NULL `rowid` takes the next one and leaves every
        // declared column to its default. (A WITHOUT ROWID table rejects this
        // with "no column named rowid".)
        crate::Dialect::SQLite => SQL::raw("rowid")
            .parens()
            .push(Token::VALUES)
            .append(rows(SQL::from(Token::NULL))),
        // A query without columns inserts one default row per result row.
        // This is raw text because a `SELECT` token followed by `FROM` renders
        // the source's columns.
        crate::Dialect::PostgreSQL => SQL::raw("SELECT FROM").append(SQL::func(
            "generate_series",
            SQL::number(1).push(Token::COMMA).append(SQL::number(count)),
        )),
        crate::Dialect::MySQL => SQL::empty()
            .parens()
            .push(Token::VALUES)
            .append(rows(SQL::empty())),
    }
}

/// Returns the statement `statement` after the WITH clause `with`, which is
/// empty when the query has none.
#[doc(hidden)]
#[must_use]
pub fn start_statement<'a, V: SQLParam>(with: &SQL<'a, V>, statement: SQL<'a, V>) -> SQL<'a, V> {
    if with.chunks.is_empty() {
        statement
    } else {
        with.clone().append(statement)
    }
}

/// Adds the definition `cte` to the WITH clause `with`, which is empty when
/// the query has none.
#[doc(hidden)]
#[must_use]
pub fn with<'a, V: SQLParam>(with: &SQL<'a, V>, cte: SQL<'a, V>) -> SQL<'a, V> {
    let separator = if with.chunks.is_empty() {
        Token::WITH
    } else {
        Token::COMMA
    };
    with.clone().push(separator).append(cte)
}

/// Appends `FROM <source>`.
pub fn from<'a, T, Value>(statement: SQL<'a, Value>, query: T) -> SQL<'a, Value>
where
    T: ToSQL<'a, Value>,
    Value: SQLParam,
{
    statement.push(Token::FROM).append(query.into_sql())
}

/// Renders a boolean condition.
///
/// A `None` condition renders `TRUE`, as a condition list whose elements are
/// all `None` does.
pub fn condition<'a, V, E>(condition: E) -> SQL<'a, V>
where
    V: SQLParam + 'a,
    E: Expr<'a, V>,
    E::SQLType: BooleanLike,
{
    condition
        .into_condition_sql()
        .unwrap_or_else(|| SQL::raw(crate::expr::EMPTY_CONJUNCTION))
}

/// Appends `WHERE <condition>`. The condition must be boolean.
///
/// A `None` condition renders `WHERE TRUE`, as a condition list whose
/// elements are all `None` does.
pub fn r#where<'a, V, E>(statement: SQL<'a, V>, condition: E) -> SQL<'a, V>
where
    V: SQLParam + 'a,
    E: Expr<'a, V>,
    E::SQLType: BooleanLike,
{
    statement
        .push(Token::WHERE)
        .append(self::condition(condition))
}

/// Appends `GROUP BY <expr>`: a column, or a tuple of them.
pub fn group_by<'a, V, T>(statement: SQL<'a, V>, expr: T) -> SQL<'a, V>
where
    V: SQLParam + 'a,
    T: ToSQL<'a, V>,
{
    let list = expr.into_sql().without_aliases().by_position_in(&statement);
    statement.push(Token::GROUP).push(Token::BY).append(list)
}

/// Appends `HAVING <condition>`. The condition must be boolean.
///
/// A `None` condition renders `HAVING TRUE`, as `r#where` does.
pub fn having<'a, V, E>(statement: SQL<'a, V>, condition: E) -> SQL<'a, V>
where
    V: SQLParam + 'a,
    E: Expr<'a, V>,
    E::SQLType: BooleanLike,
{
    statement
        .push(Token::HAVING)
        .append(self::condition(condition))
}

/// Appends `ORDER BY <expressions>`.
pub fn order_by<'a, T, V>(statement: SQL<'a, V>, expressions: T) -> SQL<'a, V>
where
    T: ToSQL<'a, V>,
    V: SQLParam + 'a,
{
    let list = expressions
        .into_sql()
        .without_aliases()
        .by_position_in(&statement);
    statement.push(Token::ORDER).push(Token::BY).append(list)
}

/// Appends `LIMIT <value>` (see [`PaginationArg`]).
#[must_use]
pub fn limit<'a, V, P>(statement: SQL<'a, V>, value: P) -> SQL<'a, V>
where
    V: SQLParam + 'a,
    P: PaginationArg<'a, V>,
{
    statement
        .push(Token::LIMIT)
        .append(value.into_pagination_sql())
}

/// Appends `OFFSET <value>` (see [`PaginationArg`]) for a query in builder
/// state `State`.
///
/// SQLite and MySQL only take OFFSET as part of a LIMIT clause. When the query
/// has none, they get one that no result reaches.
#[must_use]
pub fn offset<'a, V, State, P>(mut statement: SQL<'a, V>, value: P) -> SQL<'a, V>
where
    V: SQLParam + 'a,
    State: OffsetAllowed,
    P: PaginationArg<'a, V>,
{
    let unlimited = match V::DIALECT {
        _ if State::AFTER_LIMIT => None,
        crate::Dialect::PostgreSQL => None,
        // A negative limit means no limit.
        crate::Dialect::SQLite => Some("-1"),
        crate::Dialect::MySQL => Some(MYSQL_UNBOUNDED_LIMIT),
    };
    if let Some(unlimited) = unlimited {
        statement.push_mut(Token::LIMIT);
        statement.push_mut(SQLChunk::raw_static(unlimited));
    }
    statement
        .push(Token::OFFSET)
        .append(value.into_pagination_sql())
}

/// Appends `RETURNING <columns>`. `()` and the target table itself are the
/// target's columns by name (see [`returning_columns`]).
#[must_use]
pub fn returning<'a, V, T>(statement: SQL<'a, V>, columns: T) -> SQL<'a, V>
where
    V: SQLParam,
    T: ToSQL<'a, V>,
{
    let columns = returning_columns(&statement, columns.into_sql());
    statement.push(Token::RETURNING).append(columns)
}

/// Renders `UPDATE <table>`.
pub fn update<'a, Table, Type, Value>(table: &Table) -> SQL<'a, Value>
where
    Table: SQLTable<'a, Type, Value>,
    Type: SQLSchemaType,
    Value: SQLParam + 'a,
{
    SQL::from(Token::UPDATE).append(table)
}

/// Appends `SET <assignments>` from a table's update model.
pub fn set<'a, Table, Type, Value>(
    statement: SQL<'a, Value>,
    assignments: Table::Update,
) -> SQL<'a, Value>
where
    Value: SQLParam + 'a,
    Table: SQLTable<'a, Type, Value>,
    Type: SQLSchemaType,
{
    statement.push(Token::SET).append(assignments.into_sql())
}

/// Renders `DELETE FROM <table>`.
pub fn delete<'a, Table, Type, Value>(table: &Table) -> SQL<'a, Value>
where
    Table: SQLTable<'a, Type, Value>,
    Type: SQLSchemaType,
    Value: SQLParam + 'a,
{
    SQL::from_iter([Token::DELETE, Token::FROM]).append(table)
}

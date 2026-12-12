/**
 * This oracle owns how a statement reads its rows back when the columns of a
 * table lie in the database in another order than the struct declares them,
 * as after a column is added with `ALTER TABLE ADD` (it goes last) and
 * declared in the middle. The owned code is Rust: the SELECT, DISTINCT ON and
 * RETURNING clauses of the SQLite and PostgreSQL query builders
 * (`sqlite/src`, `postgres/src`), the column lists they write
 * (`core/src/helpers.rs`, `core/src/sql/mod.rs`), and the row decoding.
 * `owns` names the bridge only because it must name a TypeScript file.
 *
 * ```ts
 * db.select(()).from(items) // → each row, with every value under its own column's field, whatever the order of the columns in the database
 * db.select((n, m, a)).from(items) // → the values of those columns, in that order
 * db.select(()).from(items).left_join(tags) // → each row of items with its row of tags, or None where no tag matches
 * db.insert(items).values([row]).returning(()) // → the row inserted; the table then holds it
 * db.update(items).set(u).where(id).returning(()) // → the rows changed, as changed; the table then holds them so
 * db.delete(items).where(id).returning(()) // → the rows removed; the table then holds the others
 * ```
 *
 * Rows are decoded by position, so a statement that leaves the list of
 * columns to the database (`SELECT *`, `RETURNING *`) reads values under the
 * wrong fields as soon as the two orders differ.
 *
 * For every order of the columns of two tables, the rows they hold, and one
 * statement of the grammar (`src/queryModel.ts`), the statement succeeds,
 * reads the rows the model gives, and leaves the table holding the rows the
 * model gives (law "a statement reads each column under its own field": the
 * docs of `returning`, and decision by Daiji Yamashita (GitHub Daiius),
 * 2026-12-10).
 *
 * The model works on rows by column name and never on positions: that is why
 * it predicts the result without the order of the columns, which production
 * must not let through. The driver sends the request to the harness
 * (`harness/src/query.rs`, `harness/src/pg_query.rs`), which creates the
 * tables with plain SQL in the history's order, runs the statement through
 * drizzle, and reads the table back with plain SQL that names its columns.
 * Rows are compared in a fixed order: neither SELECT nor RETURNING promises
 * one.
 *
 * Limits. One law on two dialects, each registered by a test file of its own
 * (`query.oracle.test.ts`, `pgQuery.oracle.test.ts`); the shapes and the
 * targets are the ones `DIALECT_SHAPES` lists. No views, CTEs, nested derived
 * tables, or joins of more than two sources.
 */

import { differs, oracleProperty, pass, type Observation, type Verdict } from '@tanstack/oracles'
import { send } from './harness'
import { canonicalRows, COLUMNS, DIALECT_SHAPES, historyArbOf, model, resolveOf, TARGETS, type ColumnName, type Dialect, type Expected, type History, type Item, type Plan, type ReadRow, type Shape, type Target } from './queryModel'

interface QueryAnswer {
  readonly result?: string
  readonly rows?: ReadonlyArray<ReadRow> | null
  readonly stored?: ReadonlyArray<Item>
  readonly sql?: string
}

/** A row with its fields in the declared order, so that two equal rows print the same. */
const tidy = (r: Item): Item => ({ id: r.id, a: r.a, b: r.b, n: r.n, m: r.m })
const tidyAll = (rows: ReadonlyArray<Item> | null | undefined) =>
  rows ? [...rows].map(tidy).sort((x, y) => x.id - y.id) : rows

const driver = async (plan: Plan, observe: (checkpoint: string, value: unknown) => void) => {
  // The request's times are not observed, so that a history's trace is the same on every run.
  const a = await send<QueryAnswer>(plan)
  observe('run', { setup: a.setup, result: a.result, rows: a.rows ? canonicalRows(a.rows) : a.rows, stored: tidyAll(a.stored), sql: a.sql })
}

const answer = (o: ReadonlyArray<Observation>) => o.find((x) => x.checkpoint === 'run')?.value as (QueryAnswer & { setup?: string }) | undefined

const corrupt = (change: (a: QueryAnswer) => QueryAnswer) => (trace: ReadonlyArray<Observation>) =>
  trace.map((x) => (x.checkpoint === 'run' ? { ...x, value: change(x.value as QueryAnswer) } : x))

// --- histories ---

const REORDERED: ReadonlyArray<ColumnName> = ['id', 'n', 'm', 'b', 'a']
const ITEMS: History['items'] = [
  { id: 1, a: 'p', b: 'q', n: 1, m: null },
  { id: 2, a: 'r', b: 's', n: 2, m: 'p' },
  { id: 3, a: 's', b: 'p', n: 3, m: 'q' },
]
const TAGS: History['tags'] = [
  { id: 1, item_id: 1, label: 'p' },
  { id: 2, item_id: 1, label: 'q' },
  { id: 3, item_id: 4, label: 'r' },
]
/** Tags on item 1 twice, none on item 2, one on no item; `tags` columns in another order. */
const TAGGED = { tagsOrder: ['label', 'item_id', 'id'] as History['tagsOrder'], tagCount: 3, tags: TAGS }
const statement = (kind: History['statement']['kind'], id = 2): History['statement'] => ({
  kind,
  row: { id: 4, a: 'q', b: 'r', n: 3, m: 's' },
  id,
  a: 's',
  n: 0,
})
const KINDS: ReadonlyArray<History['statement']['kind']> = ['select', 'insert', 'update', 'delete']

export const defineQueryOracle = (dialect: Dialect) => {
  const constructed: Array<{ name: string; enters: string[]; build: () => History }> = [
    ...KINDS.flatMap((kind) =>
      TARGETS.map((target: Target) => ({
        name: `${kind} through ${target}, columns in another order`,
        enters: [`${kind} through ${target}`, 'columns in another order'],
        build: (): History => ({ order: REORDERED, count: 2, items: ITEMS, statement: statement(kind), target, ...TAGGED, shape: 'plain' }),
      })),
    ),
    ...(Object.entries(DIALECT_SHAPES[dialect]) as Array<[Shape, ReadonlyArray<Target>]>)
      .filter(([shape]) => shape !== 'plain')
      .flatMap(([shape, targets]) =>
        targets.map((target) => ({
          name: `select ${shape} through ${target}, columns in another order`,
          enters: [`select ${shape} through ${target}`, 'columns in another order'],
          build: (): History => ({ order: REORDERED, count: 2, items: ITEMS, statement: statement('select'), target, ...TAGGED, shape }),
        })),
      ),
    {
      name: 'insert through unit, columns in their declared order',
      enters: ['insert through unit', 'columns in their declared order'],
      build: () => ({ order: COLUMNS, count: 2, items: ITEMS, statement: statement('insert'), target: 'unit', ...TAGGED, shape: 'plain' }),
    },
    {
      name: 'delete a row that is not there',
      enters: ['delete through unit', 'no row read'],
      build: () => ({ order: REORDERED, count: 2, items: ITEMS, statement: statement('delete', 4), target: 'unit', ...TAGGED, shape: 'plain' }),
    },
  ]
  const STATES = [...new Set(constructed.flatMap((c) => c.enters))]

  // --- check ---

  const LAW = 'a statement reads each column under its own field'

  const check = (_p: Plan, o: ReadonlyArray<Observation>, e: Expected): Verdict => {
    const a = answer(o)
    return (
      differs('run', LAW, a?.setup, undefined, 'the harness answered') ??
      differs('run', LAW, a?.result, 'ok', 'result') ??
      differs('run', LAW, a?.rows, e.read, 'the rows the statement read, in a fixed order') ??
      differs('run', LAW, a?.stored, e.stored, 'the rows the table holds afterwards, in id order') ??
      pass
    )
  }

  oracleProperty({
    id: dialect === 'sqlite' ? 'drizzle-query-reads-by-column' : 'drizzle-pg-query-reads-by-column',
    owns: ['src/harness.ts'],
    law: {
      statement:
        'For every order of the columns of two tables in the database, rows they hold, and select (from the table, through an alias, joined inner or left to the other table, joined to itself, from a derived table of every column, or a UNION ALL), insert, update or delete that reads through (), the table, the tuple of every column, a tuple of some columns in another order, or a FromRow struct of some columns, the statement succeeds, reads each row with the value of each column under that column\'s field (a select the rows its shape gives, a joined row as both tables\' rows, a left join\'s unmatched row with none; an insert the row inserted, an update the rows changed, as changed, a delete the rows removed), and leaves the table holding the rows it wrote.',
      authority:
        'the returning docs (sqlite/src/builder/insert.rs, update.rs, delete.rs): "Pass one column or expression, a tuple, or `()` for every column", "The row type is inferred like a SELECT\'s"; a table as the target is `SelectStar`, every column, as `()` is (procmacros/src/sqlite/table/alias.rs, `IntoSelectTarget`), and so are an aliased table and a derived table\'s fields; a join through `()` reads each table\'s row, `Option` on the nullable side of a left join (tests/sqlite/joins.rs); a FromRow struct reads the columns its fields name (`#[column(Table::col)]`); decision by Daiji Yamashita (GitHub Daiius), 2026-12-10, after a report that `.returning(())` read values out of place once a column was added',
      limits:
        (dialect === 'sqlite'
          ? 'SQLite (rusqlite) only; two tables, `items (id INTEGER PRIMARY KEY, a TEXT NOT NULL, b TEXT NOT NULL, n INTEGER NOT NULL, m TEXT)` and `tags (id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL, label TEXT NOT NULL)`, made'
          : 'PostgreSQL (postgres-sync) only, the database DRIZZLE_ORACLE_PG_URL names (without it every test fails); two tables, `items (id BIGINT PRIMARY KEY, a TEXT NOT NULL, b TEXT NOT NULL, n BIGINT NOT NULL, m TEXT)` and `tags (id BIGINT PRIMARY KEY, item_id BIGINT NOT NULL, label TEXT NOT NULL)`, made') +
        ' with plain SQL in any column order, up to three rows each; one statement, its WHERE on id; joins on `tags.item_id = items.id` or on the id; one derived table of every column; one UNION ALL; on PostgreSQL, one DISTINCT ON (n) ordered by n and id. The shapes read through the targets that compile for them (`DIALECT_SHAPES`). Row order is not compared. No views, CTEs, nested derived tables, or joins of more than two sources.',
    },
    histories: { arbitrary: historyArbOf(dialect), states: STATES, runs: 50, fixedSeeds: [20261210], constructed },
    resolve: resolveOf(dialect),
    model,
    reached: (_p: Plan, _t: ReadonlyArray<Observation>, e: Expected) => new Set(e.events.filter((v) => STATES.includes(v))),
    driver,
    check,
    calibrations: [
      {
        name: 'a value read under the field of another column',
        law: LAW,
        difference: 'the rows the statement read',
        history: { constructed: 'select through tuple, columns in another order' },
        corrupt: corrupt((a) => ({ ...a, rows: a.rows?.map((r) => ({ ...r, a: r.b, b: r.a })) })),
      },
      {
        name: 'the inserted row missing from the table',
        law: LAW,
        difference: 'the rows the table holds afterwards',
        history: { constructed: 'insert through tuple, columns in another order' },
        corrupt: corrupt((a) => ({ ...a, stored: a.stored?.filter((r) => r.id !== 4) })),
      },
    ],
  })
}

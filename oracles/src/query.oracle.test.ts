/**
 * This oracle owns how a statement reads back the rows of a SQLite table
 * whose columns lie in the database in another order than the struct
 * declares them, as after a column is added with `ALTER TABLE ADD` (it goes
 * last) and declared in the middle. The owned code is Rust: the SELECT and
 * RETURNING clauses of the SQLite query builder (`sqlite/src/helpers.rs`,
 * `sqlite/src/builder/*.rs`), the rendering of a whole-row target
 * (`core/src/sql/mod.rs`) and the row decoding. `src/harness.ts` sends the
 * request to the harness (`harness/src/query.rs`), which creates the table
 * with plain SQL in the history's order, runs the statement through drizzle,
 * and reads the table back with plain SQL.
 *
 * Model: the rows the statement reads, and the rows the table then holds,
 * each by column name (see `src/queryModel.ts`). Rows are compared in id
 * order: neither SELECT nor RETURNING promises an order.
 */

import { afterAll } from 'vitest'
import { differs, oracleProperty, pass, type Observation, type Verdict } from '@tanstack/oracles'
import { close, send } from './harness'
import { COLUMNS, historyArb, model, resolve, TARGETS, type ColumnName, type Expected, type History, type Item, type Plan, type Target } from './queryModel'

afterAll(close)

interface QueryAnswer {
  readonly result?: string
  readonly rows?: ReadonlyArray<Item> | null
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
  observe('run', { setup: a.setup, result: a.result, rows: tidyAll(a.rows), stored: tidyAll(a.stored), sql: a.sql })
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
const statement = (kind: History['statement']['kind'], id = 2): History['statement'] => ({
  kind,
  row: { id: 4, a: 'q', b: 'r', n: 3, m: 's' },
  id,
  a: 's',
  n: 0,
})
const KINDS: ReadonlyArray<History['statement']['kind']> = ['select', 'insert', 'update', 'delete']
const constructed: Array<{ name: string; enters: string[]; build: () => History }> = [
  ...KINDS.flatMap((kind) =>
    TARGETS.map((target: Target) => ({
      name: `${kind} through ${target}, columns in another order`,
      enters: [`${kind} through ${target}`, 'columns in another order'],
      build: (): History => ({ order: REORDERED, count: 2, items: ITEMS, statement: statement(kind), target }),
    })),
  ),
  {
    name: 'insert through unit, columns in their declared order',
    enters: ['insert through unit', 'columns in their declared order'],
    build: () => ({ order: COLUMNS, count: 2, items: ITEMS, statement: statement('insert'), target: 'unit' }),
  },
  {
    name: 'delete a row that is not there',
    enters: ['delete through unit', 'no row read'],
    build: () => ({ order: REORDERED, count: 2, items: ITEMS, statement: statement('delete', 4), target: 'unit' }),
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
    differs('run', LAW, a?.rows, e.read, 'the rows the statement read, in id order') ??
    differs('run', LAW, a?.stored, e.stored, 'the rows the table holds afterwards, in id order') ??
    pass
  )
}

oracleProperty({
  id: 'drizzle-query-reads-by-column',
  owns: ['src/harness.ts'],
  law: {
    statement:
      'For every order of the columns of a table in the database, rows it holds, and select, insert, update or delete that reads every column through (), the table, or the tuple of its columns, the statement succeeds, reads each row with the value of each column under that column\'s field (a select the rows held, an insert the row inserted, an update the rows changed, as changed, a delete the rows removed), and leaves the table holding the rows it wrote.',
    authority:
      'the returning docs (sqlite/src/builder/insert.rs, update.rs, delete.rs): "Pass one column or expression, a tuple, or `()` for every column", "The row type is inferred like a SELECT\'s"; a table as the target is `SelectStar`, every column, as `()` is (procmacros/src/sqlite/table/alias.rs, `IntoSelectTarget`); decision by Daiji Yamashita (GitHub Daiius), 2026-12-10, after a report that `.returning(())` read values out of place once a column was added',
    limits:
      'SQLite (rusqlite) only; one table, `items (id INTEGER PRIMARY KEY, a TEXT NOT NULL, b TEXT NOT NULL, n INTEGER NOT NULL, m TEXT)`, made with plain SQL in any column order, up to three rows; one statement, its WHERE on id. Row order is not compared. No joins, aliases or views.',
  },
  histories: { arbitrary: historyArb, states: STATES, runs: 50, fixedSeeds: [20261210], constructed },
  resolve,
  model,
  reached: (_p: Plan, _t: ReadonlyArray<Observation>, e: Expected) => new Set(e.events.filter((v) => STATES.includes(v))),
  driver,
  check,
  calibrations: [
    {
      name: 'a value read under the field of another column',
      law: LAW,
      history: { constructed: 'select through tuple, columns in another order' },
      corrupt: corrupt((a) => ({ ...a, rows: a.rows?.map((r) => ({ ...r, a: r.b, b: r.a })) })),
    },
    {
      name: 'the inserted row missing from the table',
      law: LAW,
      history: { constructed: 'insert through tuple, columns in another order' },
      corrupt: corrupt((a) => ({ ...a, stored: a.stored?.filter((r) => r.id !== 4) })),
    },
  ],
})

/**
 * This oracle owns what `db.push(&schema)` leaves in a SQLite database that
 * already holds a schema and rows: the schema, the rows, and whether the push
 * failed. The owned code is Rust (the push path and the SQLite differ of
 * drizzle-migrations), run through `harness/`; `owns` names the bridge only
 * because it must name a TypeScript file.
 *
 * ```ts
 * db.push(&cur) // → the schema a new database gets from push(&cur), up to the spelling of a TEXT type; push(&cur) again changes nothing
 * db.push(&cur) // → the rows keep their values in every column that stays; a new column holds its default or NULL
 * db.push(&cur) // → fails and changes nothing, when it drops a table or a column of a table that holds a row
 * db.push(&cur) // → fails and changes nothing, when a column changes storage affinity (INTEGER to TEXT)
 * ```
 *
 * A column whose values are all NULL holds no data, so why does dropping it
 * fail? Because the table holds rows, and a push that drops a column of a
 * table holding rows fails, whatever the column's values: the check is
 * whether the table has a row, which needs no scan of the column.
 *
 * Three parts make the result. The target is the schema of a new database
 * pushed `cur` once: SQLite changes most columns only by rebuilding the table,
 * so the target says what the rebuild must reproduce, not how. The copy is
 * what a rebuild carries over: every row, with the values of the columns that
 * stay. The refusal is a push that would lose data, or reinterpret it, and so
 * applies nothing.
 *
 * For every schema `prev`, rows, and schema `cur` (pushModel.ts), a push of
 * `cur` that no refusal and no NOT NULL constraint stops succeeds, leaves the
 * schema of a new database pushed `cur`, and a second push changes nothing
 * (law "push converges": push's docs, "Changes the live database to match
 * `schema`" and "already in sync: no-op"). Declared types of TEXT affinity
 * count as one type: a column changed from `varchar(8)` to `text` keeps its
 * old declaration, since SQLite does not enforce the width and the table is
 * not rebuilt for it (migrations/src/sqlite/collection.rs, the comment on
 * `canonical_sqlite_type`; decision by Daiji Yamashita (GitHub Daiius),
 * 2026-12-10, to read the law that way). After such a push, each row keeps
 * its id and the values of the columns that stay, and a new column holds its
 * default, or NULL (law "push keeps the data": the docs of
 * migrations/src/sqlite/rebuild_data.rs, a rebuild "copies rows"). A push that
 * drops a table holding a row, drops a column of a table holding a row, or
 * changes a column's storage affinity fails, and so does one whose new NOT NULL
 * column has no value for a row; after a failed push, the schema and the rows
 * are as before (law "a failed push changes nothing": push's docs, "A push
 * that would drop a table or column holding rows fails and applies nothing";
 * rebuild_data.rs, "A diff that changes a column's affinity therefore fails";
 * "the transaction is rolled back"). The column rule is a decision by Daiji
 * Yamashita (GitHub Daiius), 2026-12-10: a table that holds a row refuses
 * the drop of any of its columns, even one whose values are all NULL.
 *
 * The model is a pure function of the plan. It finds the refusals and the
 * NOT NULL violations; with none, it gives the rows of `cur`. The driver runs
 * the plan through the harness, which reads the schema and the rows with
 * SQLite's own catalog (`PRAGMA table_info`, `foreign_key_list`), not with
 * drizzle's introspection, and reads `PRAGMA schema_version` around the
 * second push. The schema is compared with a new database pushed the same
 * schema, so the oracle does not restate how SQLite spells a declaration.
 * Column order is not compared: a column added with `ALTER TABLE` comes last.
 * The harness pushes `cur` with `push_with`, answering push's rename
 * questions: every table and column that `cur` adds is created. Without the
 * answers, a push that drops one table and adds another fails, asking which
 * it is, as push's docs say.
 *
 * Limits. SQLite only. The tables are `a` and `b`, with up to three columns
 * of every storage affinity, and `b` may point at `a` with a required
 * `ON DELETE CASCADE` key, the same in both schemas. No renames, and no
 * push without the rename answers; no indexes, no checks, no rebuild-data plans. When a refusal and
 * a NOT NULL violation both apply, the refusal is expected, and when both
 * refusals apply, either. A schema built with `ColumnDef::primary_key()`
 * instead of a `PrimaryKey` entity never converges; the harness builds what
 * `#[SQLiteTable]` builds.
 */
import { afterAll } from 'vitest'
import { differs, oracleProperty, pass, type Observation, type Verdict } from '@tanstack/oracles'
import { close, run, textAsOne, type Answer } from './harness'
import {
  historyArb,
  model,
  resolve,
  type ColType,
  type Expected,
  type History,
  type Plan,
  type RowGen,
  type SlotGen,
  type Spec,
  type TableGen,
} from './pushModel'

// --- driver ---

const driver = async (plan: Plan, observe: (checkpoint: string, value: unknown) => void) => {
  observe('push', await run(plan))
}
afterAll(close)

// --- checks ---

const LAW_CONVERGE = 'push converges'
const LAW_KEEP = 'push keeps the data'
const LAW_FAIL = 'a failed push changes nothing'

const answer = (o: ReadonlyArray<Observation>) => o.find((x) => x.checkpoint === 'push')?.value as Answer | undefined
const kind = (r: string | undefined) => (r?.startsWith('error: ') ? 'error' : r)

const checkConverge = (_p: Plan, o: ReadonlyArray<Observation>, e: Expected): Verdict => {
  if (e.allowed[0] !== 'ok') return pass
  const a = answer(o)
  return (
    differs('push', LAW_CONVERGE, a?.setup, 'ok', 'the starting database was made') ??
    differs('push', LAW_CONVERGE, a?.result, 'ok', 'result') ??
    differs('push', LAW_CONVERGE, textAsOne(a?.schema), textAsOne(a?.createdCur), 'schema, against a new database pushed cur (TEXT types as one)') ??
    differs('push', LAW_CONVERGE, a?.again?.result, 'ok', 'second push: result') ??
    differs('push', LAW_CONVERGE, a?.again?.schemaChanged, false, 'second push: schema changed') ??
    pass
  )
}

const checkKeep = (_p: Plan, o: ReadonlyArray<Observation>, e: Expected): Verdict => {
  if (e.allowed[0] !== 'ok') return pass
  const a = answer(o)
  return (
    differs('push', LAW_KEEP, a?.setup, 'ok', 'the starting database was made') ??
    differs('push', LAW_KEEP, a?.rows, e.rows, 'rows') ??
    pass
  )
}

const checkFail = (_p: Plan, o: ReadonlyArray<Observation>, e: Expected): Verdict => {
  if (e.allowed[0] === 'ok') return pass
  const a = answer(o)
  const k = kind(a?.result)
  return (
    differs('push', LAW_FAIL, a?.setup, 'ok', 'the starting database was made') ??
    (k !== undefined && (e.allowed as ReadonlyArray<string>).includes(k)
      ? undefined
      : differs('push', LAW_FAIL, a?.result, e.allowed.join(' or '), 'result')) ??
    differs('push', LAW_FAIL, a?.schema, a?.createdPrev, 'schema, against a new database pushed prev') ??
    differs('push', LAW_FAIL, a?.rows, e.rows, 'rows') ??
    pass
  )
}

// --- reach ---

const STATES = [
  'add a nullable column',
  'add a NOT NULL column with a default',
  'add a NOT NULL column to an empty table',
  'change a type within its affinity',
  'respell a TEXT type',
  'set NOT NULL',
  'drop NOT NULL',
  'change a default',
  'rebuild under rows that point at it',
  'add a table',
  'drop an empty table',
  'drop a column of an empty table',
  'no change',
  'drop a table with rows',
  'drop a column with values',
  'drop a column whose values are all NULL',
  'change affinity',
  'set NOT NULL over a NULL',
  'add a NOT NULL column without a default to rows',
]

/** `a` is rebuilt (one of its columns changes) while `b` rows point at it, and the push goes through. */
const rebuildUnderRows = (plan: Plan, e: Expected) => {
  const a = plan.prev.tables.find((t) => t.name === 'a')
  const b = plan.prev.tables.find((t) => t.name === 'b')
  const a2 = plan.cur.tables.find((t) => t.name === 'a')
  if (!a || !a2 || !b?.fk || (plan.rows.b ?? []).length === 0 || e.allowed[0] !== 'ok') return false
  const sig = (cs: typeof a.columns) => JSON.stringify(cs.map((c) => [c.name, c.type, c.notNull, c.default]))
  return sig(a.columns) !== sig(a2.columns)
}

const reached = (plan: Plan, _t: ReadonlyArray<Observation>, e: Expected) => {
  const out = new Set(e.events.filter((v) => STATES.includes(v)))
  if (rebuildUnderRows(plan, e)) out.add('rebuild under rows that point at it')
  return out
}

// --- constructed histories ---

const spec = (type: ColType, notNull = false, def: number | null = null): Spec => ({ type, notNull, default: def })
const absent: SlotGen = { prev: null, cur: 'drop' }
const table = (prev: boolean, cur: boolean, cols: Partial<TableGen['cols']> = {}): TableGen => ({
  prev,
  cur,
  cols: { x: absent, y: absent, z: absent, ...cols },
})
const row = (id: number, v: Partial<RowGen['v']> = {}, ref = 0): RowGen => ({ id, v: { x: null, y: null, z: null, ...v }, ref })
const none: TableGen = table(false, false)

const constructed: Array<{ name: string; enters: string[]; build: (h: History) => History }> = [
  {
    name: 'add and change columns under rows',
    enters: [
      'add a nullable column',
      'add a NOT NULL column with a default',
      'change a type within its affinity',
      'set NOT NULL',
      'drop NOT NULL',
      'change a default',
    ],
    build: (): History => ({
      fk: false,
      tables: {
        a: table(true, true, {
          x: { prev: spec('integer'), cur: 'same' },
          y: { prev: spec('integer'), cur: spec('bigint', true, 1) },
          z: { prev: null, cur: spec('text') },
        }),
        b: table(true, true, {
          x: { prev: null, cur: spec('integer', true, 2) },
          y: { prev: spec('text', true), cur: spec('varchar(8)', true) },
          z: { prev: spec('integer', true, 1), cur: spec('integer') },
        }),
      },
      rows: { a: [row(1, { x: 1, y: 2 }), row(2, { x: 3, y: 0 })], b: [row(1, { y: 1, z: 2 })] },
    }),
  },
  {
    name: 'respell a TEXT type',
    enters: ['respell a TEXT type'],
    build: (): History => ({
      fk: false,
      tables: { a: table(true, true, { x: { prev: spec('varchar(8)', false, 1), cur: spec('text', false, 1) } }), b: none },
      rows: { a: [row(1, { x: 2 })], b: [] },
    }),
  },
  {
    name: 'rebuild a table that rows point at',
    enters: ['rebuild under rows that point at it', 'change a type within its affinity'],
    build: (): History => ({
      fk: true,
      tables: {
        a: table(true, true, { x: { prev: spec('integer'), cur: spec('bigint', false, 3) } }),
        b: table(true, true, { y: { prev: spec('text'), cur: 'same' } }),
      },
      rows: { a: [row(1, { x: 1 }), row(2)], b: [row(1, { y: 0 }, 0), row(2, {}, 1)] },
    }),
  },
  {
    name: 'drops from empty tables',
    enters: ['drop a column of an empty table', 'drop an empty table', 'add a NOT NULL column to an empty table'],
    build: (): History => ({
      fk: false,
      tables: {
        a: table(true, true, { x: { prev: spec('integer'), cur: 'drop' }, y: { prev: null, cur: spec('text', true) } }),
        b: table(true, false, { x: { prev: spec('integer'), cur: 'same' } }),
      },
      rows: { a: [], b: [] },
    }),
  },
  {
    name: 'a new table beside one that stays',
    enters: ['add a table'],
    build: (): History => ({
      fk: false,
      tables: { a: table(true, true, { x: { prev: spec('text'), cur: 'same' } }), b: table(false, true) },
      rows: { a: [row(1, { x: 2 })], b: [] },
    }),
  },
  {
    name: 'no change',
    enters: ['no change'],
    build: (): History => ({
      fk: true,
      tables: { a: table(true, true, { x: { prev: spec('integer', true, 0), cur: 'same' } }), b: table(true, true) },
      rows: { a: [row(1, { x: 1 })], b: [row(1)] },
    }),
  },
  {
    name: 'drop a table with rows',
    enters: ['drop a table with rows'],
    build: (): History => ({
      fk: false,
      tables: { a: table(true, true), b: table(true, false, { x: { prev: spec('integer'), cur: 'same' } }) },
      rows: { a: [], b: [row(1, { x: 1 })] },
    }),
  },
  {
    name: 'drop a column with values',
    enters: ['drop a column with values'],
    build: (): History => ({
      fk: false,
      tables: { a: table(true, true, { x: { prev: spec('integer'), cur: 'drop' }, y: { prev: spec('text'), cur: 'same' } }), b: none },
      rows: { a: [row(1, { x: 1, y: 1 })], b: [] },
    }),
  },
  {
    name: 'drop a column whose values are all NULL',
    enters: ['drop a column whose values are all NULL'],
    build: (): History => ({
      fk: false,
      tables: { a: table(true, true, { x: { prev: spec('integer'), cur: 'drop' }, y: { prev: spec('text'), cur: 'same' } }), b: none },
      rows: { a: [row(1, { y: 1 }), row(2, { y: 2 })], b: [] },
    }),
  },
  {
    name: 'change affinity',
    enters: ['change affinity'],
    build: (): History => ({
      fk: false,
      tables: { a: table(true, true, { x: { prev: spec('integer'), cur: spec('text') } }), b: none },
      rows: { a: [row(1, { x: 2 })], b: [] },
    }),
  },
  {
    name: 'NOT NULL with no value for a row',
    enters: ['set NOT NULL over a NULL', 'add a NOT NULL column without a default to rows'],
    build: (): History => ({
      fk: false,
      tables: {
        a: table(true, true, { x: { prev: spec('integer'), cur: spec('integer', true, 0) }, y: { prev: null, cur: spec('integer', true) } }),
        b: none,
      },
      rows: { a: [row(1), row(2, { x: 1 })], b: [] },
    }),
  },
]

const histories = {
  arbitrary: historyArb,
  states: STATES,
  runs: 50,
  fixedSeeds: [20261210],
  constructed,
}

// --- calibrations ---

const corrupt = (change: (a: Answer) => Answer) => (trace: ReadonlyArray<Observation>) =>
  trace.map((x) => (x.checkpoint === 'push' ? { ...x, value: change(x.value as Answer) } : x))

oracleProperty({
  id: 'drizzle-push-converges',
  owns: ['src/harness.ts'],
  law: {
    statement:
      'For every schema prev, rows, and schema cur, a push of cur that no refusal and no NOT NULL constraint stops succeeds, leaves the schema that a new database gets from one push of cur (declared types of TEXT affinity counting as one), and a second push of cur changes nothing.',
    authority:
      'push\'s docs (src/builder/sqlite/rusqlite/mod.rs, Drizzle::push): "Changes the live database to match `schema`", "already in sync: no-op"; TEXT spellings: migrations/src/sqlite/collection.rs, canonical_sqlite_type ("TEXT-affinity spelling differences do not require a table rebuild"), read into the law by decision of Daiji Yamashita (GitHub Daiius), 2026-12-10',
    limits:
      'SQLite only; tables a and b, up to three columns of every storage affinity, an optional cascading key from b to a; no renames (rename questions are answered "created" through push_with), indexes, checks or rebuild-data plans. Column order is not compared.',
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkConverge,
  calibrations: [
    {
      name: 'the second push rebuilds',
      law: LAW_CONVERGE,
      history: { constructed: 'add and change columns under rows' },
      corrupt: corrupt((a) => ({ ...a, again: { result: 'ok', schemaChanged: true } })),
    },
  ],
})

oracleProperty({
  id: 'drizzle-push-keeps-the-data',
  owns: ['src/harness.ts'],
  law: {
    statement:
      'For every schema prev, rows, and schema cur, after a push of cur that succeeds, each row keeps its id and the values of the columns that stay, a new column holds its default or NULL, and a new table is empty.',
    authority:
      'push\'s docs ("Changes the live database to match `schema`"); migrations/src/sqlite/rebuild_data.rs, a rebuild copies the rows, and a change of affinity, which would reinterpret them, fails',
    limits: 'The limits of "push converges" apply. Values are small numbers and one-letter strings.',
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkKeep,
  calibrations: [
    {
      name: 'a kept value lost',
      law: LAW_KEEP,
      history: { constructed: 'add and change columns under rows' },
      corrupt: corrupt((a) => ({ ...a, rows: { ...a.rows, a: (a.rows?.a ?? []).map((r) => ({ ...r, x: null })) } })),
    },
  ],
})

oracleProperty({
  id: 'drizzle-push-failure-changes-nothing',
  owns: ['src/harness.ts'],
  law: {
    statement:
      'For every schema prev, rows, and schema cur, a push of cur that drops a table holding a row, drops a column of a table holding a row, changes a column\'s storage affinity, or adds or sets a NOT NULL column with no value for a row fails, and the schema and the rows are then as before.',
    authority:
      'push\'s docs: "A push that would drop a table or column holding rows fails and applies nothing", "the transaction is rolled back"; migrations/src/sqlite/rebuild_data.rs: "A diff that changes a column\'s affinity therefore fails unless a rebuild-data plan says how to convert it"; decision by Daiji Yamashita (GitHub Daiius), 2026-12-10: a table that holds a row refuses the drop of any of its columns, even one whose values are all NULL',
    limits:
      'The limits of "push converges" apply. When a refusal and a NOT NULL violation both apply, the refusal is expected; when both refusals apply, either is accepted. An error\'s message is not compared, only its kind.',
  },
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkFail,
  calibrations: [
    {
      name: 'a refused push dropped the column',
      law: LAW_FAIL,
      history: { constructed: 'drop a column with values' },
      corrupt: corrupt((a) => ({ ...a, schema: typeof a.createdCur === 'string' ? a.schema : a.createdCur })),
    },
  ],
})

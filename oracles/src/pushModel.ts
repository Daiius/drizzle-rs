// The history grammar and the model for the push oracles
// (push.oracle.test.ts). Test-free, so that scripts/measure.ts can sample it.
//
// A history is two schemas over the tables `a` and `b` (the schema pushed
// first, `prev`, and the one pushed next, `cur`) and the rows inserted between
// the two pushes. Each table has an `id` primary key and up to three columns
// (`x`, `y`, `z`); `b` may also have `a_id`, a required foreign key to `a.id`
// with `ON DELETE CASCADE`, in both schemas or in neither.

import fc from 'fast-check'

// --- the grammar ---

export const TABLES = ['a', 'b'] as const
export type TableName = (typeof TABLES)[number]
export const SLOTS = ['x', 'y', 'z'] as const
export type Slot = (typeof SLOTS)[number]

/**
 * Declared types: one to three of each storage affinity, so a type can change
 * within one or across two. Values of every affinity but TEXT are small
 * numbers (a BLOB column stores a number as it is given).
 */
export const TYPES = ['integer', 'bigint', 'text', 'varchar(8)', 'clob', 'blob', 'real', 'double', 'numeric', 'decimal(10,2)'] as const
export type ColType = (typeof TYPES)[number]
export type Affinity = 'INTEGER' | 'TEXT' | 'BLOB' | 'REAL' | 'NUMERIC'

/**
 * SQLite's storage affinity of a declared type, by the rules of
 * sqlite.org/datatype3.html, 3.1, in their order: "INT" gives INTEGER;
 * "CHAR", "CLOB" or "TEXT" gives TEXT; "BLOB" or no type gives BLOB; "REAL",
 * "FLOA" or "DOUB" gives REAL; anything else NUMERIC.
 */
export const affinity = (t: ColType): Affinity => {
  const u = t.toUpperCase()
  if (u.includes('INT')) return 'INTEGER'
  if (/CHAR|CLOB|TEXT/.test(u)) return 'TEXT'
  if (u.includes('BLOB') || u === '') return 'BLOB'
  if (/REAL|FLOA|DOUB/.test(u)) return 'REAL'
  return 'NUMERIC'
}

/** A column's declaration. `default` is a small number, rendered per type. */
export interface Spec {
  readonly type: ColType
  readonly notNull: boolean
  readonly default: number | null
}

/** One column slot of a table: its declaration before, and after (`same`, `drop`, or a new one). */
export interface SlotGen {
  readonly prev: Spec | null
  readonly cur: 'same' | 'drop' | Spec
}

export interface TableGen {
  readonly prev: boolean
  readonly cur: boolean
  readonly cols: Readonly<Record<Slot, SlotGen>>
}

/** A row: its id, a small value per slot (rendered per type), and which `a` row it points at (`b` only). */
export interface RowGen {
  readonly id: number
  readonly v: Readonly<Record<Slot, number | null>>
  readonly ref: number
}

export interface History {
  readonly fk: boolean
  readonly tables: Readonly<Record<TableName, TableGen>>
  readonly rows: Readonly<Record<TableName, ReadonlyArray<RowGen>>>
}

const small = fc.integer({ min: 0, max: 3 })
const specArb: fc.Arbitrary<Spec> = fc.record({
  type: fc.constantFrom(...TYPES),
  notNull: fc.boolean(),
  default: fc.option(small, { nil: null }),
})
const slotArb: fc.Arbitrary<SlotGen> = fc.record({
  prev: fc.option(specArb, { nil: null }),
  cur: fc.oneof(fc.constant('same' as const), fc.constant('drop' as const), specArb),
})
const tableArb: fc.Arbitrary<TableGen> = fc.record({
  prev: fc.boolean(),
  cur: fc.boolean(),
  cols: fc.record({ x: slotArb, y: slotArb, z: slotArb }),
})
const rowArb: fc.Arbitrary<RowGen> = fc.record({
  id: fc.integer({ min: 1, max: 3 }),
  v: fc.record({ x: fc.option(small, { nil: null }), y: fc.option(small, { nil: null }), z: fc.option(small, { nil: null }) }),
  ref: small,
})
const rowsArb = fc.uniqueArray(rowArb, { maxLength: 3, selector: (r) => r.id })

export const historyArb: fc.Arbitrary<History> = fc.record({
  fk: fc.boolean(),
  tables: fc.record({ a: tableArb, b: tableArb }),
  rows: fc.record({ a: rowsArb, b: rowsArb }),
})

// --- the plan (the harness's request) ---

export type Value = number | string | null
export type Row = Readonly<Record<string, Value>>
export interface Column {
  readonly name: Slot
  readonly type: ColType
  readonly notNull: boolean
  readonly default: Value
}
export interface Table {
  readonly name: TableName
  readonly columns: ReadonlyArray<Column>
  readonly fk: boolean
}
export interface Schema {
  readonly tables: ReadonlyArray<Table>
}
export interface Plan {
  readonly prev: Schema
  readonly rows: Readonly<Partial<Record<TableName, ReadonlyArray<Row>>>>
  readonly cur: Schema
}

/** A small number as a value of the type: a letter for TEXT affinity, the number itself otherwise. */
const render = (t: ColType, n: number): Value => (affinity(t) === 'TEXT' ? String.fromCharCode(97 + n) : n)

const column = (name: Slot, s: Spec): Column => ({
  name,
  type: s.type,
  notNull: s.notNull,
  default: s.default === null ? null : render(s.type, s.default),
})

/** A table that `b`'s foreign key points at is present in both schemas. */
const present = (h: History, t: TableName, side: 'prev' | 'cur') =>
  h.tables[t][side] || (t === 'a' && h.fk && h.tables.b[side])

const curSpec = (g: SlotGen): Spec | null => (g.cur === 'same' ? g.prev : g.cur === 'drop' ? null : g.cur)

const schema = (h: History, side: 'prev' | 'cur'): Schema => ({
  tables: TABLES.filter((t) => present(h, t, side)).map((t) => ({
    name: t,
    fk: t === 'b' && h.fk,
    columns: SLOTS.flatMap((s) => {
      const g = h.tables[t].cols[s]
      const spec = side === 'prev' ? g.prev : curSpec(g)
      return spec ? [column(s, spec)] : []
    }),
  })),
})

/**
 * The plan: the two schemas, and the rows rendered for `prev`, in id order. A NULL in a
 * NOT NULL column becomes 0 of its type; a `b` row points at an existing `a`
 * row, and there are no `b` rows when `b` has the key and `a` has no rows.
 */
export const resolve = (h: History): Plan => {
  const prev = schema(h, 'prev')
  const rows: Partial<Record<TableName, ReadonlyArray<Row>>> = {}
  for (const t of prev.tables) {
    const aIds = (present(h, 'a', 'prev') ? h.rows.a : []).map((r) => r.id)
    const gen = t.fk && aIds.length === 0 ? [] : h.rows[t.name]
    rows[t.name] = [...gen].sort((x, y) => x.id - y.id).map((r) => {
      const row: Record<string, Value> = { id: r.id }
      if (t.fk) row.a_id = aIds[r.ref % aIds.length]
      for (const c of t.columns) {
        const v = r.v[c.name]
        row[c.name] = v === null ? (c.notNull ? render(c.type, 0) : null) : render(c.type, v)
      }
      return row
    })
  }
  return { prev, rows, cur: schema(h, 'cur') }
}

// --- the model ---

/** What a push of `cur` may answer: `ok`, or the kinds of failure the contract allows. */
export type Result = 'ok' | 'refused: data loss' | 'refused: affinity' | 'error'

export interface Expected {
  /** The results the contract allows; one member when it allows one. */
  readonly allowed: ReadonlyArray<Result>
  /** The rows after the push: those of `cur` on success, the inserted ones on failure. */
  readonly rows: Readonly<Partial<Record<TableName, ReadonlyArray<Row>>>>
  /** What the history does, for reach. */
  readonly events: ReadonlyArray<string>
}

const find = (s: Schema, t: TableName) => s.tables.find((x) => x.name === t)

export const model = (plan: Plan): Expected => {
  const events: string[] = []
  const refusals = new Set<Result>()
  let violates = false
  for (const t of plan.prev.tables) {
    const rows = plan.rows[t.name] ?? []
    const after = find(plan.cur, t.name)
    if (!after) {
      // Dropping a table: refused when it holds a row (push's docs: "A push
      // that would drop a table or column holding rows fails and applies
      // nothing ... dropping an empty one goes ahead").
      events.push(rows.length > 0 ? 'drop a table with rows' : 'drop an empty table')
      if (rows.length > 0) refusals.add('refused: data loss')
      continue
    }
    for (const c of t.columns) {
      const next = after.columns.find((x) => x.name === c.name)
      if (!next) {
        // Dropping a column: refused when its table holds a row, whatever the
        // column's values (decision by the owner, 2026-12-10).
        const allNull = rows.length > 0 && rows.every((r) => r[c.name] === null)
        events.push(rows.length === 0 ? 'drop a column of an empty table' : allNull ? 'drop a column whose values are all NULL' : 'drop a column with values')
        if (rows.length > 0) refusals.add('refused: data loss')
        continue
      }
      // A change of storage affinity: refused without a rebuild-data plan
      // (migrations/src/sqlite/rebuild_data.rs: "A diff that changes a
      // column's affinity therefore fails unless a rebuild-data plan says how
      // to convert it"), with or without rows.
      if (affinity(c.type) !== affinity(next.type)) {
        events.push('change affinity')
        refusals.add('refused: affinity')
        continue
      }
      if (c.type !== next.type) events.push(affinity(c.type) === 'TEXT' ? 'respell a TEXT type' : 'change a type within its affinity')
      if (c.notNull !== next.notNull) events.push(next.notNull ? 'set NOT NULL' : 'drop NOT NULL')
      if (c.default !== next.default) events.push('change a default')
      // Added rule (SQL): a NOT NULL column cannot take a NULL that a row holds.
      if (next.notNull && rows.some((r) => r[c.name] === null)) {
        events.push('set NOT NULL over a NULL')
        violates = true
      }
    }
    for (const c of after.columns) {
      if (t.columns.some((x) => x.name === c.name)) continue
      // Added rule (SQL): a new NOT NULL column with no default has no value for an existing row.
      const valueless = c.notNull && c.default === null
      events.push(
        !c.notNull
          ? 'add a nullable column'
          : !valueless
            ? 'add a NOT NULL column with a default'
            : rows.length > 0
              ? 'add a NOT NULL column without a default to rows'
              : 'add a NOT NULL column to an empty table',
      )
      if (valueless && rows.length > 0) violates = true
    }
  }
  for (const t of plan.cur.tables) if (!find(plan.prev, t.name)) events.push('add a table')

  // Two documented refusals may both apply; the contract does not order them,
  // so either is allowed. A NOT NULL violation fails the statement, and the
  // transaction is rolled back (push's docs, "Errors").
  const allowed: ReadonlyArray<Result> =
    refusals.size > 0 ? [...refusals] : violates ? ['error'] : ['ok']
  if (allowed[0] === 'ok' && events.length === 0) events.push('no change')
  if (allowed[0] !== 'ok') return { allowed, rows: plan.rows, events: [...events, `fails: ${allowed.join(' or ')}`] }

  // Success: every table of `cur`; the rows of a table that stays keep their
  // ids and the values of the columns that stay; a new column takes its
  // default, or NULL; a new table is empty.
  const rows: Partial<Record<TableName, ReadonlyArray<Row>>> = {}
  for (const t of plan.cur.tables) {
    rows[t.name] = (plan.rows[t.name] ?? []).map((r) => {
      const row: Record<string, Value> = { id: r.id }
      if (t.fk) row.a_id = r.a_id
      for (const c of t.columns) row[c.name] = c.name in r ? r[c.name] : c.default
      return row
    })
  }
  return { allowed, rows, events }
}

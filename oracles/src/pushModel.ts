// The history grammar and the model for the push and migrate oracles
// (push.oracle.test.ts, migrate.oracle.test.ts). Test-free, so that
// scripts/measure.ts can sample it.
//
// A history is two schemas over the tables `a` and `b` (the schema made
// first, `prev`, and the one applied next, `cur`), the rows inserted between
// the two, the rename answers, and whether drizzle's connection enforces
// foreign keys when `cur` is applied. Each table has an `id` primary key and
// up to three columns (`x`, `y`, `z`); `b` also has `a_id INTEGER NOT NULL`,
// which may be a foreign key to `a.id` in either schema. `a` may be renamed
// `c`, and a column of a table may be renamed to another slot.

import fc from 'fast-check'

// --- the grammar ---

export const TABLES = ['a', 'b'] as const
export type TableName = (typeof TABLES)[number]
/** `a`'s name in `cur` when the history renames it. */
export const RENAMED_A = 'c'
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
export const affinity = (t: string): Affinity => {
  const u = t.toUpperCase()
  if (u.includes('INT')) return 'INTEGER'
  if (/CHAR|CLOB|TEXT/.test(u)) return 'TEXT'
  if (u.includes('BLOB') || u === '') return 'BLOB'
  if (/REAL|FLOA|DOUB/.test(u)) return 'REAL'
  return 'NUMERIC'
}

export type Generation = 'stored' | 'virtual'
export type OnDelete = 'cascade' | 'no action'

/**
 * A column's declaration. `default` is a small number, rendered per type, or
 * `now` (`CURRENT_TIMESTAMP`). A generated column is `GENERATED ALWAYS AS
 * (id * 2)`, and has no NOT NULL, default, unique constraint or index; a
 * column with a `now` default is not unique (see `norm`).
 */
export interface Spec {
  readonly type: ColType
  readonly notNull: boolean
  readonly default: number | 'now' | null
  readonly unique: boolean
  readonly index: boolean
  readonly generated: Generation | null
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
  /** Rename the column in the first slot to the second (when the first is in `prev` and the second is not). */
  readonly rename: readonly [Slot, Slot] | null
}

/** A row: its id, a small value per slot (rendered per type), and which `a` row it points at (`b` only; 3 points nowhere when `b` has no key in `prev`). */
export interface RowGen {
  readonly id: number
  readonly v: Readonly<Record<Slot, number | null>>
  readonly ref: number
}

export interface History {
  /** `b`'s foreign key to `a` in each schema, by its ON DELETE action, or none. */
  readonly fk: { readonly prev: OnDelete | null; readonly cur: OnDelete | null }
  /** Rename `a` to `c` (when `a` is in both schemas). */
  readonly renameA: boolean
  /** drizzle's connection enforces foreign keys when `cur` is applied. */
  readonly fkOn: boolean
  readonly tables: Readonly<Record<TableName, TableGen>>
  readonly rows: Readonly<Record<TableName, ReadonlyArray<RowGen>>>
  /** One more rename answer, of a shape that cannot be applied to the plan's schemas (see `extraHint`), or none. */
  readonly extra: ExtraKind | null
  /** migrate only: `DiffOptions::strict_renames`. */
  readonly strict: boolean
  /** The views over `a` (see `ViewsGen`). */
  readonly views: ViewsGen
}

/**
 * Views over `a`, in each schema that has `a`: `v` selects `id` and the
 * column in one slot (followed through a column rename; `id` alone when the
 * schema lacks the column), and `w`, a view over the view, selects `id` from
 * `v` (only with `v`).
 */
export interface ViewsGen {
  readonly v: { readonly prev: boolean; readonly cur: boolean; readonly slot: Slot }
  readonly w: { readonly prev: boolean; readonly cur: boolean }
}

/**
 * Rename answers that cannot be applied: a table answer from a table `prev`
 * has to one `cur` lacks, from one `prev` lacks, between two tables `prev`
 * has, from a table to itself, or with a schema; a column answer from a
 * column to one `cur` lacks, from a dropped one to one `prev` has, from one
 * `prev` lacks, on a table neither has,
 * or from a column to itself, or with a schema (also between a dropped and
 * an added one, which the answer would rename without its schema); and the
 * kinds SQLite has nothing for (index,
 * constraint, enum, schema). The names `q` and `w` are in no schema.
 */
export const EXTRA_KINDS = [
  'table to a missing table',
  'table from a missing table',
  'table to a table prev has',
  'table to itself',
  'table in a schema',
  'table in a schema, from a dropped table to an added one',
  'column to a missing column',
  'column from a dropped column to one prev has',
  'column from a missing column',
  'column of a missing table',
  'column to itself',
  'column in a schema, from a dropped column to an added one',
  'index',
  'constraint',
  'enum',
  'schema',
] as const
export type ExtraKind = (typeof EXTRA_KINDS)[number]

const small = fc.integer({ min: 0, max: 3 })
const specArb: fc.Arbitrary<Spec> = fc.record({
  type: fc.constantFrom(...TYPES),
  notNull: fc.boolean(),
  default: fc.option(fc.oneof({ weight: 4, arbitrary: small }, { weight: 1, arbitrary: fc.constant('now' as const) }), { nil: null }),
  unique: fc.boolean(),
  index: fc.boolean(),
  generated: fc.oneof(
    { weight: 6, arbitrary: fc.constant(null) },
    { weight: 1, arbitrary: fc.constant('stored' as const) },
    { weight: 1, arbitrary: fc.constant('virtual' as const) },
  ),
})
const slotArb: fc.Arbitrary<SlotGen> = fc.record({
  prev: fc.option(specArb, { nil: null }),
  cur: fc.oneof(fc.constant('same' as const), fc.constant('drop' as const), specArb),
})
const renameArb: fc.Arbitrary<readonly [Slot, Slot] | null> = fc.oneof(
  { weight: 3, arbitrary: fc.constant(null) },
  { weight: 1, arbitrary: fc.tuple(fc.constantFrom(...SLOTS), fc.constantFrom(...SLOTS)) },
)
const tableArb: fc.Arbitrary<TableGen> = fc.record({
  prev: fc.boolean(),
  cur: fc.boolean(),
  cols: fc.record({ x: slotArb, y: slotArb, z: slotArb }),
  rename: renameArb,
})
const rowArb: fc.Arbitrary<RowGen> = fc.record({
  id: fc.integer({ min: 1, max: 3 }),
  v: fc.record({ x: fc.option(small, { nil: null }), y: fc.option(small, { nil: null }), z: fc.option(small, { nil: null }) }),
  ref: small,
})
const rowsArb = fc.uniqueArray(rowArb, { maxLength: 3, selector: (r) => r.id })
const onDeleteArb = fc.option(fc.constantFrom<OnDelete>('cascade', 'no action'), { nil: null })

export const historyArb: fc.Arbitrary<History> = fc.record({
  fk: fc.record({ prev: onDeleteArb, cur: onDeleteArb }),
  renameA: fc.boolean(),
  fkOn: fc.oneof({ weight: 3, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
  tables: fc.record({ a: tableArb, b: tableArb }),
  rows: fc.record({ a: rowsArb, b: rowsArb }),
  extra: fc.oneof({ weight: 4, arbitrary: fc.constant(null) }, { weight: 1, arbitrary: fc.constantFrom(...EXTRA_KINDS) }),
  strict: fc.boolean(),
  views: fc.oneof(
    { weight: 2, arbitrary: fc.constant<ViewsGen>({ v: { prev: false, cur: false, slot: 'x' }, w: { prev: false, cur: false } }) },
    {
      weight: 1,
      arbitrary: fc.record({
        v: fc.record({ prev: fc.boolean(), cur: fc.boolean(), slot: fc.constantFrom(...SLOTS) }),
        w: fc.record({ prev: fc.boolean(), cur: fc.boolean() }),
      }),
    },
  ),
})

// --- the plan (the harness's request) ---

export type Value = number | string | null
export type Row = Readonly<Record<string, Value>>
/** The default `now`, as the harness takes it. */
export const NOW_SQL = { sql: 'CURRENT_TIMESTAMP' } as const
export interface Column {
  readonly name: string
  readonly type: ColType
  readonly notNull: boolean
  readonly default: Value | typeof NOW_SQL
  readonly unique: boolean
  readonly index: boolean
  readonly generated: Generation | null
}
export interface Table {
  readonly name: string
  /** The table has `a_id INTEGER NOT NULL` (`b`). */
  readonly link: boolean
  readonly fk: { readonly table: string; readonly onDelete: OnDelete } | null
  readonly columns: ReadonlyArray<Column>
}
/** A view: its name and `SELECT` (the harness reads these two), and what it selects, for the model. */
export interface View {
  readonly name: string
  readonly definition: string
  readonly over: string
  readonly column: string | null
}
export interface Schema {
  readonly tables: ReadonlyArray<Table>
  readonly views: ReadonlyArray<View>
}
export type ExtraHint =
  | { readonly kind: 'table' | 'tableIn' | 'enum' | 'schema'; readonly from: string; readonly to: string }
  | { readonly kind: 'column' | 'columnIn' | 'index' | 'constraint'; readonly table: string; readonly from: string; readonly to: string }
export interface Renames {
  readonly tables: ReadonlyArray<readonly [string, string]>
  /** `[table, from, to]`, the table by its name in `cur`. */
  readonly columns: ReadonlyArray<readonly [string, string, string]>
  /** Answers after the plan's renames that cannot be applied, with what makes them so. */
  readonly extra: ReadonlyArray<ExtraHint & { readonly why: ExtraKind }>
}
export interface Plan {
  readonly op: 'push' | 'migrate'
  readonly prev: Schema
  /** The rows inserted after `prev`, by table, in id order; generated columns are not inserted. */
  readonly rows: Readonly<Record<string, ReadonlyArray<Row>>>
  readonly cur: Schema
  readonly renames: Renames
  readonly fkOn: boolean
  /** migrate only: `DiffOptions::strict_renames` (push_with is never strict). */
  readonly strict: boolean
}

/** A small number as a value of the type: a letter for TEXT affinity, the number itself otherwise. */
const render = (t: ColType, n: number): Value => (affinity(t) === 'TEXT' ? String.fromCharCode(97 + n) : n)

/** The rules of the declaration (see `Spec`). */
const norm = (s: Spec): Spec =>
  s.generated
    ? { ...s, notNull: false, default: null, unique: false, index: false }
    : s.default === 'now'
      ? { ...s, unique: false }
      : s

const column = (name: Slot, s: Spec): Column => ({
  name,
  type: s.type,
  notNull: s.notNull,
  default: s.default === null ? null : s.default === 'now' ? NOW_SQL : render(s.type, s.default),
  unique: s.unique,
  index: s.index,
  generated: s.generated,
})

/** A table that `b`'s foreign key points at is present. */
const present = (h: History, t: TableName, side: 'prev' | 'cur') =>
  h.tables[t][side] || (t === 'a' && h.fk[side] !== null && h.tables.b[side])

const curSpec = (g: SlotGen): Spec | null => (g.cur === 'same' ? g.prev : g.cur === 'drop' ? null : g.cur)

/** The column rename of a table, when it applies: the table is in both schemas, the first slot is in `prev`, the second is not. */
const columnRename = (h: History, t: TableName): readonly [Slot, Slot] | null => {
  const r = h.tables[t].rename
  if (!r || r[0] === r[1] || !present(h, t, 'prev') || !present(h, t, 'cur')) return null
  return h.tables[t].cols[r[0]].prev && !h.tables[t].cols[r[1]].prev ? r : null
}

const renamesA = (h: History) => h.renameA && present(h, 'a', 'prev') && present(h, 'a', 'cur')

const curName = (h: History, t: TableName) => (t === 'a' && renamesA(h) ? RENAMED_A : t)

/** The views of a schema (see `ViewsGen`), `a` by its name there and the slot's column by its name there. */
const viewsOf = (h: History, side: 'prev' | 'cur', tables: ReadonlyArray<Table>): View[] => {
  if (!h.views.v[side] || !present(h, 'a', side)) return []
  const a = tables.find((t) => t.name === (side === 'cur' ? curName(h, 'a') : 'a'))
  if (!a) return []
  const r = side === 'cur' ? columnRename(h, 'a') : null
  const name = r && r[0] === h.views.v.slot ? r[1] : h.views.v.slot
  const column = a.columns.some((c) => c.name === name) ? name : null
  const v: View = { name: 'v', definition: `SELECT id${column ? `, ${column}` : ''} FROM ${a.name}`, over: a.name, column }
  return h.views.w[side] ? [v, { name: 'w', definition: 'SELECT id FROM v', over: 'v', column: null }] : [v]
}

const prevSchema = (h: History): Schema => {
  const tables = prevTables(h)
  return { tables, views: viewsOf(h, 'prev', tables) }
}

const prevTables = (h: History): Table[] => TABLES.filter((t) => present(h, t, 'prev')).map((t) => ({
    name: t,
    link: t === 'b',
    fk: t === 'b' && h.fk.prev ? { table: 'a', onDelete: h.fk.prev } : null,
    columns: SLOTS.flatMap((s) => {
      const p = h.tables[t].cols[s].prev
      return p ? [column(s, norm(p))] : []
    }),
  }))

/** `cur`: a renamed column takes its slot's new declaration, or keeps the old one when the slot says `drop`. */
const curSchema = (h: History): Schema => {
  const tables = curTables(h)
  return { tables, views: viewsOf(h, 'cur', tables) }
}

const curTables = (h: History): Table[] =>
  TABLES.filter((t) => present(h, t, 'cur')).map((t) => {
    const r = columnRename(h, t)
    const cols = h.tables[t].cols
    return {
      name: curName(h, t),
      link: t === 'b',
      fk: t === 'b' && h.fk.cur ? { table: curName(h, 'a'), onDelete: h.fk.cur } : null,
      columns: SLOTS.flatMap((s) => {
        if (r && s === r[0]) return []
        const from = r && s === r[1] ? r[0] : s
        const g = cols[from]
        const spec = curSpec(g) ?? (from !== s ? g.prev : null)
        if (!spec) return []
        return [column(s, norm(spec))]
      }),
    }
  })

/**
 * The plan: the two schemas, the renames, and the rows rendered for `prev`,
 * in id order. A NULL in a NOT NULL column becomes 0 of its type; a value
 * that repeats one above it in a unique column becomes NULL, or one no other
 * row holds when the column is NOT NULL. A `b` row points at an existing `a`
 * row, or, when `b` has no key in `prev`, nowhere when its `ref` is 3 or `a`
 * has no rows; there are no `b` rows when `b` has the key and `a` has no rows.
 */
export const resolve = (h: History, op: Plan['op'] = 'push'): Plan => {
  const prev = prevSchema(h)
  const rows: Record<string, ReadonlyArray<Row>> = {}
  const aIds = (present(h, 'a', 'prev') ? [...h.rows.a] : []).sort((x, y) => x.id - y.id).map((r) => r.id)
  for (const t of prev.tables) {
    const keyed = t.name === 'b' && t.fk !== null
    const gen = keyed && aIds.length === 0 ? [] : h.rows[t.name as TableName]
    const seen = new Map<string, Set<Value>>()
    rows[t.name] = [...gen].sort((x, y) => x.id - y.id).map((r) => {
      const row: Record<string, Value> = { id: r.id }
      if (t.link) row.a_id = keyed || (aIds.length > 0 && r.ref !== 3) ? aIds[r.ref % aIds.length] : 9
      for (const c of t.columns) {
        if (c.generated) continue
        const v = r.v[c.name as Slot]
        let value = v === null ? (c.notNull ? render(c.type, 0) : null) : render(c.type, v)
        if (c.unique && value !== null) {
          const held = seen.get(c.name) ?? new Set<Value>()
          if (held.has(value)) value = c.notNull ? render(c.type, 3 + r.id) : null
          held.add(value)
          seen.set(c.name, held)
        }
        row[c.name] = value
      }
      return row
    })
  }
  const renames: Omit<Renames, 'extra'> = {
    tables: renamesA(h) ? [['a', RENAMED_A]] : [],
    columns: TABLES.flatMap((t) => {
      const r = columnRename(h, t)
      return r ? [[curName(h, t), r[0], r[1]] as const] : []
    }),
  }
  const cur = curSchema(h)
  const extra = h.extra ? [{ ...extraHint(h.extra, prev, cur), why: h.extra }] : []
  return { op, prev, rows, cur, renames: { ...renames, extra }, fkOn: h.fkOn, strict: op === 'migrate' && h.strict }
}

/** The answer of a kind (see `EXTRA_KINDS`), from the plan's schemas. */
const extraHint = (k: ExtraKind, prev: Schema, cur: Schema): ExtraHint => {
  const p = prev.tables[0]?.name ?? 'a'
  const c = cur.tables[0]?.name ?? 'a'
  // A table in both schemas (by its name in cur) and one of its columns in prev.
  const both = cur.tables.find((t) => prev.tables.some((x) => x.name === t.name))
  const col = both ? (prev.tables.find((x) => x.name === both.name)?.columns[0]?.name ?? 'x') : 'x'
  const curCol = cur.tables[0]?.columns[0]?.name ?? 'x'
  switch (k) {
    case 'table to a missing table':
      return { kind: 'table', from: p, to: 'q' }
    case 'table from a missing table':
      return { kind: 'table', from: 'q', to: c }
    case 'table to a table prev has':
      return prev.tables.length > 1 ? { kind: 'table', from: prev.tables[0].name, to: prev.tables[1].name } : { kind: 'table', from: p, to: p }
    case 'table to itself':
      return { kind: 'table', from: p, to: p }
    case 'table in a schema':
      return { kind: 'tableIn', from: p, to: 'q' }
    case 'table in a schema, from a dropped table to an added one': {
      const dropped = prev.tables.find((t) => !cur.tables.some((x) => x.name === t.name))
      const added = cur.tables.find((t) => !prev.tables.some((x) => x.name === t.name))
      return { kind: 'tableIn', from: dropped?.name ?? p, to: added?.name ?? 'q' }
    }
    case 'column in a schema, from a dropped column to an added one': {
      for (const t of cur.tables) {
        const was = prev.tables.find((x) => x.name === t.name)
        const dropped = was?.columns.find((c) => !t.columns.some((x) => x.name === c.name))
        const added = t.columns.find((c) => !was?.columns.some((x) => x.name === c.name))
        if (dropped && added) return { kind: 'columnIn', table: t.name, from: dropped.name, to: added.name }
      }
      return { kind: 'columnIn', table: c, from: curCol, to: 'w' }
    }
    case 'column to a missing column':
      return { kind: 'column', table: both?.name ?? 'a', from: col, to: 'w' }
    case 'column from a dropped column to one prev has': {
      for (const t of cur.tables) {
        const was = prev.tables.find((x) => x.name === t.name)
        const dropped = was?.columns.find((c) => !t.columns.some((x) => x.name === c.name))
        const kept = was?.columns.find((c) => t.columns.some((x) => x.name === c.name))
        if (dropped && kept) return { kind: 'column', table: t.name, from: dropped.name, to: kept.name }
      }
      return { kind: 'column', table: both?.name ?? 'a', from: col, to: col }
    }
    case 'column from a missing column':
      return { kind: 'column', table: c, from: 'w', to: curCol }
    case 'column of a missing table':
      return { kind: 'column', table: 'q', from: 'x', to: 'y' }
    case 'column to itself':
      return { kind: 'column', table: c, from: curCol, to: curCol }
    case 'index':
      return { kind: 'index', table: c, from: `${c}_x_idx`, to: `${c}_w_idx` }
    case 'constraint':
      return { kind: 'constraint', table: c, from: `${c}_x_unique`, to: `${c}_w_unique` }
    case 'enum':
      return { kind: 'enum', from: 'e', to: 'f' }
    case 'schema':
      return { kind: 'schema', from: 'main', to: 'q' }
  }
}

// --- the model ---

/** What applying `cur` may answer: `ok`, or the kinds of failure the contract allows. */
export type Result = 'ok' | 'refused: data loss' | 'refused: affinity' | 'refused: rename answer' | 'error'

/** The value of `CURRENT_TIMESTAMP` at the change, which the model does not know: see `normalizeNow`. */
export const NOW = '<now>'

export interface Expected {
  /** The results the contract allows; one member when it allows one. */
  readonly allowed: ReadonlyArray<Result>
  /** The rows after the change: those of `cur` on success, the inserted ones (with generated values) on failure. */
  readonly rows: Readonly<Record<string, ReadonlyArray<Row>>>
  /** The tables (`[table, null]`) and columns (`[table, column]`) the change drops, sorted; a column by its table's name in `cur`. */
  readonly dataLoss: ReadonlyArray<readonly [string, string | null]>
  /** What the history does, for reach. */
  readonly events: ReadonlyArray<string>
  /** The rows of each view after the change: those of `cur`'s views on success, of `prev`'s on failure. */
  readonly views: Readonly<Record<string, ReadonlyArray<Row>>>
}

/** The rows a schema's views give over the tables' rows (see `ViewsGen`). */
const viewRows = (s: Schema, rows: Readonly<Record<string, ReadonlyArray<Row>>>): Record<string, ReadonlyArray<Row>> => {
  const out: Record<string, ReadonlyArray<Row>> = {}
  for (const v of s.views)
    out[v.name] = (out[v.over] ?? rows[v.over] ?? []).map((r) => (v.column ? { id: r.id, [v.column]: r[v.column] } : { id: r.id }))
  return out
}

const find = (s: Schema, t: string) => s.tables.find((x) => x.name === t)

/** A generated column's value, `id * 2`, under the column's affinity. */
const generatedValue = (c: Column, id: number): Value => (affinity(c.type) === 'TEXT' ? String(id * 2) : id * 2)

const defaultValue = (c: Column): Value => (c.default !== null && typeof c.default === 'object' ? NOW : c.default)

/** The rows of a schema's tables, with each generated column's value. */
const withGenerated = (s: Schema, rows: Plan['rows']): Record<string, ReadonlyArray<Row>> =>
  Object.fromEntries(
    s.tables.map((t) => [
      t.name,
      (rows[t.name] ?? []).map((r) => {
        const row: Record<string, Value> = { ...r }
        for (const c of t.columns) if (c.generated) row[c.name] = generatedValue(c, r.id as number)
        return row
      }),
    ]),
  )

const sameDefault = (a: Column, b: Column) => JSON.stringify(a.default) === JSON.stringify(b.default)
const isNow = (c: Column) => c.default !== null && typeof c.default === 'object'

export const model = (plan: Plan): Expected => {
  const events: string[] = []
  const refusals = new Set<Result>()
  let violates = false
  const before = withGenerated(plan.prev, plan.rows)
  const tableTo = (name: string) => plan.renames.tables.find(([f]) => f === name)?.[1] ?? name
  const tableFrom = (name: string) => plan.renames.tables.find(([, to]) => to === name)?.[0] ?? name
  const columnTo = (table: string, name: string) => plan.renames.columns.find(([t, f]) => t === table && f === name)?.[2] ?? name
  const columnFrom = (table: string, name: string) => plan.renames.columns.find(([t, , to]) => t === table && to === name)?.[1] ?? name
  const dataLoss: Array<readonly [string, string | null]> = []
  if (!plan.fkOn) events.push('apply with foreign keys off')
  // A rename answer that cannot be applied is skipped, or, under
  // strict_renames, refused (DiffOptions::strict_renames: "When `true`, a
  // hint that cannot be applied (unknown object, invalid name, unsupported
  // for the dialect) is an error instead of being skipped"). push_with is
  // never strict. Skipped, it changes nothing: not the statements, the rows,
  // nor what Plan::data_loss and push count as dropped.
  //
  // Whatever strict_renames says, a table or column answer whose `to` names
  // one that cur adds, and whose `from` names none that the change drops, is
  // refused (rename_questions' docs: an error when "a rename hint names a
  // created entity as `to` but its `from` is not a deleted entity of that
  // kind in scope"). A question, and so the check, comes up only when the
  // change both adds and drops one of that kind (a column: on that table),
  // as in drizzle-kit's resolvers. On SQLite an answer with a schema is in no
  // scope (decision by Daiji Yamashita, 2026-12-10).
  const addedTable = (n: string) => find(plan.cur, n) !== undefined && !find(plan.prev, tableFrom(n))
  const droppedTable = (n: string) => find(plan.prev, n) !== undefined && !find(plan.cur, tableTo(n))
  const columnsOf = (s: Schema, t: string | undefined) => (t === undefined ? undefined : find(s, t)?.columns)
  const addedColumn = (t: string, n: string) => {
    const was = columnsOf(plan.prev, tableFrom(t))
    return was !== undefined && (columnsOf(plan.cur, t) ?? []).some((c) => c.name === n) && !was.some((c) => columnTo(t, c.name) === n)
  }
  const droppedColumn = (t: string, n: string) =>
    (columnsOf(plan.prev, tableFrom(t)) ?? []).some((c) => c.name === n) && !(columnsOf(plan.cur, t) ?? []).some((c) => c.name === columnTo(t, n))
  const dropsTable = plan.prev.tables.some((t) => droppedTable(t.name))
  const dropsColumn = (t: string) => (columnsOf(plan.prev, tableFrom(t)) ?? []).some((c) => droppedColumn(t, c.name))
  for (const e of plan.renames.extra) {
    events.push(`answer ${e.why}`)
    const unmatched =
      e.kind === 'table' || e.kind === 'tableIn'
        ? dropsTable && addedTable(e.to) && !(e.kind === 'table' && droppedTable(e.from))
        : e.kind === 'column' || e.kind === 'columnIn'
          ? dropsColumn(e.table) && addedColumn(e.table, e.to) && !(e.kind === 'column' && droppedColumn(e.table, e.from))
          : false
    if (unmatched) {
      events.push('refuse an answer to an added one from no dropped one')
      refusals.add('refused: rename answer')
    } else if (plan.strict) {
      events.push('refuse a rename answer under strict_renames')
      refusals.add('refused: rename answer')
    }
  }

  for (const t of plan.prev.tables) {
    const rows = before[t.name] ?? []
    const name = tableTo(t.name)
    const after = find(plan.cur, name)
    if (name !== t.name && rows.length > 0) {
      const pointedAt = plan.prev.tables.some((o) => o.fk?.table === t.name && (plan.rows[o.name] ?? []).length > 0)
      events.push(pointedAt ? 'rename a table that rows point at' : 'rename a table with rows')
    }
    if (!after) {
      // Dropping a table: push refuses it when the table holds a row (push's
      // docs: "A push that would drop a table or column holding rows fails
      // and applies nothing ... dropping an empty one goes ahead"). A
      // migration drops it (Plan::data_loss lists it).
      events.push(rows.length > 0 ? 'drop a table with rows' : 'drop an empty table')
      dataLoss.push([t.name, null])
      if (rows.length > 0 && plan.op === 'push') refusals.add('refused: data loss')
      const child = plan.prev.tables.find((o) => o.fk?.table === t.name && o.fk.onDelete === 'no action')
      if (child && !find(plan.cur, tableTo(child.name)) && rows.length > 0 && (before[child.name] ?? []).length > 0)
        events.push('drop a parent and the child that points at it, with rows')
      continue
    }
    for (const c of t.columns) {
      const nextName = columnTo(name, c.name)
      const next = after.columns.find((x) => x.name === nextName)
      if (nextName !== c.name && rows.length > 0) events.push('rename a column under rows')
      if (!next) {
        // Dropping a column: push refuses it when a row holds a value in it
        // (push's docs, "holding rows", read as drizzle-kit's push reads it:
        // `select 1 ... where <column> is not null limit 1`; decision by the
        // owner, 2026-12-10). A migration drops it.
        const held = rows.some((r) => r[c.name] !== null)
        events.push(
          rows.length === 0
            ? 'drop a column of an empty table'
            : c.generated
              ? 'drop a generated column of a table with rows'
              : held
                ? 'drop a column with values'
                : 'drop a column whose values are all NULL',
        )
        dataLoss.push([name, c.name])
        if (held && plan.op === 'push') refusals.add('refused: data loss')
        continue
      }
      // A change of storage affinity: refused without a rebuild-data plan
      // (migrations/src/sqlite/rebuild_data.rs: "A diff that changes a
      // column's affinity therefore fails unless a rebuild-data plan says how
      // to convert it"), with or without rows. The reason it gives is the
      // copy of the column's values ("silently reinterprets data"), so a
      // column generated on either side, whose values are not copied, is not
      // refused.
      if (affinity(c.type) === affinity(next.type)) {
        if (c.type !== next.type) events.push(affinity(c.type) === 'TEXT' ? 'respell a TEXT type' : 'change a type within its affinity')
      } else if (c.generated || next.generated) events.push('change the affinity of a generated column')
      else {
        events.push('change affinity')
        refusals.add('refused: affinity')
        continue
      }
      if (c.notNull !== next.notNull) events.push(next.notNull ? 'set NOT NULL' : 'drop NOT NULL')
      if (!sameDefault(c, next)) events.push(isNow(next) ? 'set a non-constant default' : 'change a default')
      if (c.unique !== next.unique) events.push(next.unique ? 'add a unique constraint' : 'drop a unique constraint')
      if (c.index !== next.index) events.push(next.index ? 'add an index' : 'drop an index')
      if (c.generated !== next.generated)
        events.push(!c.generated ? 'make a column generated' : !next.generated ? 'make a generated column plain' : 'switch stored and virtual')
    }
    for (const c of after.columns) {
      if (t.columns.some((x) => columnTo(name, x.name) === c.name)) continue
      if (rows.length === 0) {
        events.push(c.notNull && c.default === null ? 'add a NOT NULL column to an empty table' : 'add a column to an empty table')
        continue
      }
      events.push(
        c.generated
          ? `add a ${c.generated} generated column to rows`
          : isNow(c)
            ? 'add a column with a non-constant default to rows'
            : c.unique
              ? 'add a unique column to rows'
              : !c.notNull
                ? 'add a nullable column'
                : c.default !== null
                  ? 'add a NOT NULL column with a default'
                  : 'add a NOT NULL column without a default to rows',
      )
    }
    if (t.link) {
      const was = t.fk
      const is = after.fk
      if (!was && is) events.push('add a foreign key')
      if (was && !is) events.push('drop a foreign key')
      if (was && is && was.onDelete !== is.onDelete) events.push('change ON DELETE')
    }
  }
  for (const t of plan.cur.tables) if (!find(plan.prev, tableFrom(t.name))) events.push('add a table')

  // The rows `cur` holds: a table that stays keeps its rows and ids; a
  // column that stays (or is renamed) keeps its values; a generated column
  // holds its expression's value; a new column, or one that stops being
  // generated, starts as a new column does, with its default or NULL; a new
  // table is empty.
  const rows: Record<string, ReadonlyArray<Row>> = {}
  for (const t of plan.cur.tables) {
    const from = find(plan.prev, tableFrom(t.name))
    rows[t.name] = (from ? (plan.rows[from.name] ?? []) : []).map((r) => {
      const row: Record<string, Value> = { id: r.id }
      if (t.link) row.a_id = r.a_id
      for (const c of t.columns) {
        if (c.generated) {
          row[c.name] = generatedValue(c, r.id as number)
          continue
        }
        const old = from?.columns.find((x) => x.name === columnFrom(t.name, c.name))
        row[c.name] = old && !old.generated ? r[old.name] : defaultValue(c)
      }
      return row
    })
  }
  // Added rules (SQL): a NOT NULL column holds no NULL; a unique column holds
  // no value twice (NULLs are distinct); a foreign key that `cur` adds points
  // at a row for every row (the check of rebuilt foreign keys that push and
  // migrate run before COMMIT). Breaking one fails the change, and the
  // transaction is rolled back.
  for (const t of plan.cur.tables) {
    const from = find(plan.prev, tableFrom(t.name))
    const rs = rows[t.name]
    for (const c of t.columns) {
      if (c.notNull && rs.some((r) => r[c.name] === null)) {
        const old = from?.columns.find((x) => x.name === columnFrom(t.name, c.name))
        events.push(old && !old.generated ? 'set NOT NULL over a NULL' : 'add a NOT NULL column without a default to rows')
        violates = true
      }
      const vs = rs.map((r) => r[c.name]).filter((v) => v !== null)
      if (c.unique && new Set(vs).size < vs.length) {
        events.push('add a unique constraint over duplicates')
        violates = true
      }
    }
    if (t.fk && !from?.fk) {
      const target = rows[t.fk.table] ?? []
      if (rs.some((r) => !target.some((p) => p.id === r.a_id))) {
        events.push('add a foreign key over a row that points nowhere')
        violates = true
      }
    }
  }

  // Two documented refusals may both apply; the contract does not order them,
  // so either is allowed. A refusal stops the change before any statement
  // runs, so it wins over a constraint.
  const allowed: ReadonlyArray<Result> = refusals.size > 0 ? [...refusals] : violates ? ['error'] : ['ok']
  for (const e of viewEvents(plan)) events.push(e)
  if (allowed[0] === 'ok' && !events.some((v) => v !== 'apply with foreign keys off')) events.push('no change')
  const sortedLoss = [...dataLoss].sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)))
  if (allowed[0] !== 'ok')
    return { allowed, rows: before, dataLoss: sortedLoss, events: [...events, `fails: ${allowed.join(' or ')}`], views: viewRows(plan.prev, before) }
  return { allowed, rows, dataLoss: sortedLoss, events, views: viewRows(plan.cur, rows) }
}

/** What a history does with its views, for reach. */
const viewEvents = (plan: Plan): string[] => {
  const out: string[] = []
  const was = (n: string) => plan.prev.views.find((v) => v.name === n)
  const is = (n: string) => plan.cur.views.find((v) => v.name === n)
  const v0 = was('v')
  const v1 = is('v')
  if (v0 && v1) {
    out.push('keep a view over a table')
    if (v0.over !== v1.over) out.push('keep a view over a renamed table')
    if (v0.column && v1.column && v0.column !== v1.column) out.push('keep a view over a renamed column')
    if (v0.column && !v1.column) out.push('keep a view whose column is dropped')
  }
  if (!v0 && v1) out.push('add a view')
  if (v0 && !v1) out.push('drop a view')
  if (was('w') && is('w')) out.push('keep a view over a view')
  return out
}

/** A timestamp as `CURRENT_TIMESTAMP` gives it (UTC, `YYYY-MM-DD HH:MM:SS`). */
const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/

/**
 * The rows with each timestamp taken between `from` and `to` (milliseconds)
 * written `NOW`: the model cannot know the time of the change, only that it
 * falls within the request. A timestamp outside the window stays, and fails
 * the comparison.
 */
export const normalizeNow = (v: unknown, from: number, to: number): unknown => {
  if (typeof v === 'string') {
    const m = TIMESTAMP.exec(v)
    if (!m) return v
    const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])
    return t >= Math.floor(from / 1000) * 1000 && t <= to ? NOW : v
  }
  if (Array.isArray(v)) return v.map((x: unknown) => normalizeNow(x, from, to))
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, normalizeNow(x, from, to)]))
  return v
}

// --- the structure of a schema ---

/**
 * What a schema says about each table, apart from how SQLite spells a
 * declaration: its columns with NOT NULL (but `id`'s) and how each is
 * generated; its unique constraints and indexes, an index by its name; and
 * its foreign keys. The model gives it for a plan's schema, and the oracles
 * read it from the catalog, so that a schema is not checked only against
 * another one that the same code made.
 */
export interface Structure {
  readonly [table: string]: {
    readonly columns: Readonly<Record<string, { readonly notNull: boolean | null; readonly generated: Generation | null }>>
    readonly indexes: ReadonlyArray<string>
    readonly fks: ReadonlyArray<string>
  }
}

const sortedJson = (xs: ReadonlyArray<unknown>) => xs.map((x) => JSON.stringify(x)).sort()

export const structureOf = (s: Schema): Structure =>
  Object.fromEntries(
    s.tables.map((t) => {
      const columns: Record<string, { notNull: boolean | null; generated: Generation | null }> = { id: { notNull: null, generated: null } }
      if (t.link) columns.a_id = { notNull: true, generated: null }
      for (const c of t.columns) columns[c.name] = { notNull: c.notNull, generated: c.generated }
      const indexes = t.columns.flatMap((c) => [
        ...(c.unique ? [{ name: null, unique: true, columns: [c.name] }] : []),
        ...(c.index ? [{ name: `${t.name}_${c.name}_idx`, unique: false, columns: [c.name] }] : []),
      ])
      const fks = t.fk ? [{ table: t.fk.table, from: 'a_id', to: 'id', onDelete: t.fk.onDelete.toUpperCase() }] : []
      return [t.name, { columns, indexes: sortedJson(indexes), fks: sortedJson(fks) }]
    }),
  )

/** The structure of a catalog the harness read (see `Structure`), or the catalog itself when it is not one. */
export const catalogStructure = (
  c:
    | Readonly<
        Record<
          string,
          {
            columns: Readonly<Record<string, { notNull: boolean; generated: Generation | null }>>
            indexes: ReadonlyArray<{ name: string | null; unique: boolean; columns: ReadonlyArray<string> }>
            fks: ReadonlyArray<{ table: string; from: string; to: string | null; onDelete: string }>
          }
        >
      >
    | string
    | undefined,
): Structure | string | undefined =>
  typeof c !== 'object'
    ? c
    : Object.fromEntries(
        Object.entries(c).map(([name, t]) => [
          name,
          {
            columns: Object.fromEntries(
              Object.entries(t.columns).map(([n, col]) => [n, { notNull: n === 'id' ? null : col.notNull, generated: col.generated }]),
            ),
            indexes: sortedJson(t.indexes.map((i) => ({ name: i.name, unique: i.unique, columns: i.columns }))),
            fks: sortedJson(t.fks.map((f) => ({ table: f.table, from: f.from, to: f.to, onDelete: f.onDelete }))),
          },
        ]),
      )

// The history grammar and the model of the query oracle: a table `items`,
// declared `(id, a, b, n, m)`, and a table `tags`, declared `(id, item_id,
// label)`, whose columns lie in the database in any order; one statement that
// reads columns back: a select of a shape (plain, through an alias, joined,
// from a derived table, a UNION ALL) or an insert, update or delete of `items`
// with RETURNING. Test-free.

import fc from 'fast-check'

export const COLUMNS = ['id', 'a', 'b', 'n', 'm'] as const
export type ColumnName = (typeof COLUMNS)[number]

/** A row of `items`, by column name: `a` and `b` TEXT NOT NULL, `n` INTEGER NOT NULL, `m` TEXT. */
export type Item = {
  readonly id: number
  readonly a: string
  readonly b: string
  readonly n: number
  readonly m: string | null
}

export const TAG_COLUMNS = ['id', 'item_id', 'label'] as const
export type TagColumnName = (typeof TAG_COLUMNS)[number]

/** A row of `tags`: `item_id` INTEGER NOT NULL (a row of `items`, or none), `label` TEXT NOT NULL. */
export type Tag = {
  readonly id: number
  readonly item_id: number
  readonly label: string
}

export type Statement =
  | { readonly kind: 'select' }
  | { readonly kind: 'insert'; readonly row: Item }
  /** `UPDATE items SET a = ?, n = ? WHERE id = ?`. */
  | { readonly kind: 'update'; readonly id: number; readonly a: string; readonly n: number }
  | { readonly kind: 'delete'; readonly id: number }

/**
 * How the statement names the columns it reads: every column through `()`,
 * the table, or the tuple of its columns; `partial`, the tuple `(n, m, a)`;
 * `fromRow`, a `FromRow` struct of `n`, `b` and `id`, under other names.
 */
export type Target = 'unit' | 'table' | 'tuple' | 'partial' | 'fromRow'
export const TARGETS: ReadonlyArray<Target> = ['unit', 'table', 'tuple', 'partial', 'fromRow']

/**
 * A select's shape: from `items`; from `items AS it`; joined (inner, left) to
 * `tags` on `tags.item_id = items.id`, reading both tables through `()`;
 * joined to `items AS it` on the id; from `(SELECT every column FROM items)
 * AS d`; or `UNION ALL` of every row and the row with id 1. And through
 * `()` only: from `(SELECT n, m, a FROM items) AS d`; `tags` left joined to
 * `items`; `items AS it` left joined to `tags`. PostgreSQL only:
 * `SELECT DISTINCT ON (n) .. ORDER BY n, id`, the first row of each `n`.
 */
export type Shape =
  | 'plain'
  | 'alias'
  | 'join'
  | 'leftJoin'
  | 'selfJoin'
  | 'derived'
  | 'unionAll'
  | 'derivedPartial'
  | 'tagsLeftJoin'
  | 'aliasLeftJoin'
  | 'distinctOn'
/** The targets each shape reads through: the ones that compile, and differ. */
export const SHAPES: Readonly<Partial<Record<Shape, ReadonlyArray<Target>>>> = {
  plain: TARGETS,
  alias: ['unit', 'table', 'tuple', 'partial'],
  join: ['unit', 'partial'],
  leftJoin: ['unit'],
  selfJoin: ['unit'],
  derived: ['unit', 'table', 'tuple', 'partial'],
  unionAll: ['unit', 'table', 'partial'],
  derivedPartial: ['unit'],
  tagsLeftJoin: ['unit'],
  aliasLeftJoin: ['unit'],
}

export type Dialect = 'sqlite' | 'postgres'
/** The shapes of each dialect, with their targets. */
export const DIALECT_SHAPES: Readonly<Record<Dialect, Readonly<Partial<Record<Shape, ReadonlyArray<Target>>>>>> = {
  sqlite: SHAPES,
  postgres: { ...SHAPES, distinctOn: ['unit', 'table', 'partial'] },
}

/** The harness's request. */
export interface Plan {
  readonly op: 'query' | 'pgQuery'
  /** The columns of `items` in their order in the database. */
  readonly order: ReadonlyArray<ColumnName>
  /** The rows the table holds before the statement, in id order. */
  readonly rows: ReadonlyArray<Item>
  readonly statement: Statement
  readonly target: Target
  /** The columns of `tags` in their order in the database. */
  readonly tagsOrder: ReadonlyArray<TagColumnName>
  readonly tags: ReadonlyArray<Tag>
  readonly shape: Shape
}

/**
 * A history, in the shape the generator makes (records over primitive
 * leaves, so that a constructed history can be taken back and shrunk):
 * `count` of the three rows are held; the statement is of `kind`, with the
 * fields it needs.
 */
export interface History {
  readonly order: ReadonlyArray<ColumnName>
  readonly count: number
  readonly items: readonly [Item, Item, Item]
  readonly statement: {
    readonly kind: Statement['kind']
    readonly row: Item
    readonly id: number
    readonly a: string
    readonly n: number
  }
  readonly target: Target
  readonly tagsOrder: ReadonlyArray<TagColumnName>
  readonly tagCount: number
  readonly tags: readonly [Tag, Tag, Tag]
  /** A select's shape; another statement, or a target the shape does not read through, is `plain`. */
  readonly shape: Shape
}

const letter = fc.constantFrom('p', 'q', 'r', 's')
const itemArb = (id: number): fc.Arbitrary<Item> =>
  fc.record({ id: fc.constant(id), a: letter, b: letter, n: fc.integer({ min: 0, max: 3 }), m: fc.option(letter, { nil: null }) })

const tagArb = (id: number): fc.Arbitrary<Tag> =>
  fc.record({ id: fc.constant(id), item_id: fc.integer({ min: 1, max: 4 }), label: letter })

export const historyArbOf = (dialect: Dialect): fc.Arbitrary<History> => fc.record({
  order: fc.shuffledSubarray([...COLUMNS], { minLength: COLUMNS.length, maxLength: COLUMNS.length }),
  count: fc.integer({ min: 0, max: 3 }),
  items: fc.tuple(itemArb(1), itemArb(2), itemArb(3)),
  statement: fc.record({
    kind: fc.constantFrom('select' as const, 'insert' as const, 'update' as const, 'delete' as const),
    row: itemArb(4),
    id: fc.integer({ min: 1, max: 4 }),
    a: letter,
    n: fc.integer({ min: 0, max: 3 }),
  }),
  target: fc.constantFrom(...TARGETS),
  tagsOrder: fc.shuffledSubarray([...TAG_COLUMNS], { minLength: TAG_COLUMNS.length, maxLength: TAG_COLUMNS.length }),
  tagCount: fc.integer({ min: 0, max: 3 }),
  tags: fc.tuple(tagArb(1), tagArb(2), tagArb(3)),
  shape: fc.constantFrom(...(Object.keys(DIALECT_SHAPES[dialect]) as Shape[])),
})

export const historyArb = historyArbOf('sqlite')

export const resolveOf = (dialect: Dialect) => (h: History): Plan => {
  const s = h.statement
  const statement: Statement =
    s.kind === 'select'
      ? { kind: 'select' }
      : s.kind === 'insert'
        ? { kind: 'insert', row: s.row }
        : s.kind === 'update'
          ? { kind: 'update', id: s.id, a: s.a, n: s.n }
          : { kind: 'delete', id: s.id }
  const shape = s.kind === 'select' && DIALECT_SHAPES[dialect][h.shape]?.includes(h.target) ? h.shape : 'plain'
  return {
    op: dialect === 'sqlite' ? 'query' : 'pgQuery',
    order: h.order,
    rows: h.items.slice(0, h.count),
    statement,
    target: h.target,
    tagsOrder: h.tagsOrder,
    tags: h.tags.slice(0, h.tagCount),
    shape,
  }
}

export const resolve = resolveOf('sqlite')

/** A row as read: the columns the target names, or a joined row `{ left, right }`. */
export type ReadRow = { readonly [column: string]: unknown }

export interface Expected {
  /** The rows the statement reads, in the order of {@link canonicalRows}. */
  readonly read: ReadonlyArray<ReadRow>
  /** The rows `items` holds afterwards, in id order. */
  readonly stored: ReadonlyArray<Item>
  readonly events: ReadonlyArray<string>
}

const byId = (rows: ReadonlyArray<Item>) => [...rows].sort((x, y) => x.id - y.id)

/** A value with the keys of every object sorted, so that equal rows print the same. */
export const canonical = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(canonical)
    : v !== null && typeof v === 'object'
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, canonical((v as Record<string, unknown>)[k])]),
        )
      : v

/** Rows in a fixed order: neither SELECT nor RETURNING promises one. */
export const canonicalRows = (rows: ReadonlyArray<unknown>): ReadonlyArray<ReadRow> =>
  rows
    .map((r) => canonical(r) as ReadRow)
    .sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : JSON.stringify(x) > JSON.stringify(y) ? 1 : 0))

/** The columns `target` reads of a row of `items`, by column name. */
const project = (target: Target, r: Item): ReadRow =>
  target === 'partial' ? { n: r.n, m: r.m, a: r.a } : target === 'fromRow' ? { n: r.n, b: r.b, id: r.id } : { ...r }

/** The rows a select of `shape` reads from `rows` and `tags`, before projection. */
const selected = (plan: Plan): ReadonlyArray<ReadRow> => {
  const { rows, tags, target } = plan
  switch (plan.shape) {
    case 'plain':
    case 'alias':
    case 'derived':
      return rows.map((r) => project(target, r))
    case 'unionAll':
      return [...rows, ...rows.filter((r) => r.id === 1)].map((r) => project(target, r))
    case 'join':
      return rows.flatMap((r) =>
        tags.filter((t) => t.item_id === r.id).map((t) => (target === 'unit' ? { left: r, right: t } : project(target, r))),
      )
    case 'derivedPartial':
      return rows.map((r) => project('partial', r))
    case 'tagsLeftJoin':
      return tags.map((t) => ({ left: t, right: rows.find((r) => r.id === t.item_id) ?? null }))
    case 'leftJoin':
    case 'aliasLeftJoin':
      return rows.flatMap((r): ReadonlyArray<ReadRow> => {
        const matched = tags.filter((t) => t.item_id === r.id)
        return matched.length === 0 ? [{ left: r, right: null }] : matched.map((t) => ({ left: r, right: t }))
      })
    case 'selfJoin':
      return rows.map((r) => ({ left: r, right: r }))
    case 'distinctOn':
      return [...new Set(rows.map((r) => r.n))].map((n) =>
        project(
          target,
          rows.filter((r) => r.n === n).reduce((x, y) => (y.id < x.id ? y : x)),
        ),
      )
  }
}

/**
 * A statement reads each row's value of a column under that column's field,
 * whatever the order of the columns in the database: a select reads the rows
 * the table holds; an insert the row it inserts; an update the rows it
 * changes, as changed; a delete the rows it removes.
 */
export const model = (plan: Plan): Expected => {
  const events = [
    plan.shape === 'plain' ? `${plan.statement.kind} through ${plan.target}` : `select ${plan.shape} through ${plan.target}`,
  ]
  events.push(plan.order.every((c, i) => c === COLUMNS[i]) ? 'columns in their declared order' : 'columns in another order')
  const s = plan.statement
  let read: ReadonlyArray<ReadRow>
  let stored: ReadonlyArray<Item>
  const returned = (rows: ReadonlyArray<Item>) => rows.map((r) => project(plan.target, r))
  switch (s.kind) {
    case 'select':
      read = selected(plan)
      stored = plan.rows
      break
    case 'insert':
      read = returned([s.row])
      stored = byId([...plan.rows, s.row])
      break
    case 'update':
      read = returned(plan.rows.filter((r) => r.id === s.id).map((r) => ({ ...r, a: s.a, n: s.n })))
      stored = plan.rows.map((r) => (r.id === s.id ? { ...r, a: s.a, n: s.n } : r))
      break
    case 'delete':
      read = returned(plan.rows.filter((r) => r.id === s.id))
      stored = plan.rows.filter((r) => r.id !== s.id)
      break
  }
  if (read.length === 0) events.push('no row read')
  return { read: canonicalRows(read), stored, events }
}

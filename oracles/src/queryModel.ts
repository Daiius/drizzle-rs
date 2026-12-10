// The history grammar and the model of the query oracle: one table, `items`,
// declared `(id, a, b, n, m)`, whose columns lie in the database in any order;
// one statement that reads every column back. Test-free.

import fc from 'fast-check'

export const COLUMNS = ['id', 'a', 'b', 'n', 'm'] as const
export type ColumnName = (typeof COLUMNS)[number]

/** A row of `items`, by column name: `a` and `b` TEXT NOT NULL, `n` INTEGER NOT NULL, `m` TEXT. */
export interface Item {
  readonly id: number
  readonly a: string
  readonly b: string
  readonly n: number
  readonly m: string | null
}

export type Statement =
  | { readonly kind: 'select' }
  | { readonly kind: 'insert'; readonly row: Item }
  /** `UPDATE items SET a = ?, n = ? WHERE id = ?`. */
  | { readonly kind: 'update'; readonly id: number; readonly a: string; readonly n: number }
  | { readonly kind: 'delete'; readonly id: number }

/** How the statement names every column: `()`, the table, or the tuple of its columns. */
export type Target = 'unit' | 'table' | 'tuple'
export const TARGETS: ReadonlyArray<Target> = ['unit', 'table', 'tuple']

/** The harness's request. */
export interface Plan {
  readonly op: 'query'
  /** The columns of `items` in their order in the database. */
  readonly order: ReadonlyArray<ColumnName>
  /** The rows the table holds before the statement, in id order. */
  readonly rows: ReadonlyArray<Item>
  readonly statement: Statement
  readonly target: Target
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
}

const letter = fc.constantFrom('p', 'q', 'r', 's')
const itemArb = (id: number): fc.Arbitrary<Item> =>
  fc.record({ id: fc.constant(id), a: letter, b: letter, n: fc.integer({ min: 0, max: 3 }), m: fc.option(letter, { nil: null }) })

export const historyArb: fc.Arbitrary<History> = fc.record({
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
})

export const resolve = (h: History): Plan => {
  const s = h.statement
  const statement: Statement =
    s.kind === 'select'
      ? { kind: 'select' }
      : s.kind === 'insert'
        ? { kind: 'insert', row: s.row }
        : s.kind === 'update'
          ? { kind: 'update', id: s.id, a: s.a, n: s.n }
          : { kind: 'delete', id: s.id }
  return { op: 'query', order: h.order, rows: h.items.slice(0, h.count), statement, target: h.target }
}

export interface Expected {
  /** The rows the statement reads, in id order. */
  readonly read: ReadonlyArray<Item>
  /** The rows the table holds afterwards, in id order. */
  readonly stored: ReadonlyArray<Item>
  readonly events: ReadonlyArray<string>
}

const byId = (rows: ReadonlyArray<Item>) => [...rows].sort((x, y) => x.id - y.id)

/**
 * A statement reads each row's value of a column under that column's field,
 * whatever the order of the columns in the database: a select reads the rows
 * the table holds; an insert the row it inserts; an update the rows it
 * changes, as changed; a delete the rows it removes.
 */
export const model = (plan: Plan): Expected => {
  const events = [`${plan.statement.kind} through ${plan.target}`]
  events.push(plan.order.every((c, i) => c === COLUMNS[i]) ? 'columns in their declared order' : 'columns in another order')
  const s = plan.statement
  let read: ReadonlyArray<Item>
  let stored: ReadonlyArray<Item>
  switch (s.kind) {
    case 'select':
      read = plan.rows
      stored = plan.rows
      break
    case 'insert':
      read = [s.row]
      stored = byId([...plan.rows, s.row])
      break
    case 'update':
      read = plan.rows.filter((r) => r.id === s.id).map((r) => ({ ...r, a: s.a, n: s.n }))
      stored = plan.rows.map((r) => (r.id === s.id ? { ...r, a: s.a, n: s.n } : r))
      break
    case 'delete':
      read = plan.rows.filter((r) => r.id === s.id)
      stored = plan.rows.filter((r) => r.id !== s.id)
      break
  }
  if (read.length === 0) events.push('no row read')
  return { read: byId(read), stored, events }
}

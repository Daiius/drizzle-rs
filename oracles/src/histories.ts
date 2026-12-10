// What the push and migrate oracles share: the driver, the states a history
// reaches, and the constructed histories. Test-free.

import type { Observation } from '@tanstack/oracles'
import { run, type Answer } from './harness'
import { EXTRA_KINDS, historyArb, normalizeNow, type ColType, type Expected, type History, type Plan, type RowGen, type Slot, type SlotGen, type Spec, type TableGen, type ViewsGen } from './pushModel'

/**
 * Runs the plan and observes the answer. A `CURRENT_TIMESTAMP` value taken
 * within the request is written `NOW` here, and the request's times are not
 * observed, so that a history's trace is the same on every run.
 */
export const driver = async (plan: Plan, observe: (checkpoint: string, value: unknown) => void) => {
  const { sentAt, answeredAt, ...a } = await run(plan)
  observe('apply', { ...a, rows: normalizeNow(a.rows, sentAt ?? 0, answeredAt ?? 0), views: normalizeNow(a.views, sentAt ?? 0, answeredAt ?? 0) })
}

export const answer = (o: ReadonlyArray<Observation>) => o.find((x) => x.checkpoint === 'apply')?.value as Answer | undefined

/** A result's kind: `error: <message>` counts as `error`, `refused: rename answer: <message>` as `refused: rename answer`. */
export const kind = (r: string | undefined) => (r?.startsWith('error: ') ? 'error' : r?.startsWith('refused: rename answer: ') ? 'refused: rename answer' : r)

/** Replaces the answer in a trace, for calibrations. */
export const corrupt = (change: (a: Answer) => Answer) => (trace: ReadonlyArray<Observation>) =>
  trace.map((x) => (x.checkpoint === 'apply' ? { ...x, value: change(x.value as Answer) } : x))

// --- reach ---

/** `a` is rebuilt (one of its columns changes) while `b` rows point at it, and the change goes through. */
const rebuildUnderRows = (plan: Plan, e: Expected) => {
  const a = plan.prev.tables.find((t) => t.name === 'a')
  const b = plan.prev.tables.find((t) => t.name === 'b')
  const a2 = plan.cur.tables.find((t) => t.name === 'a')
  if (!a || !a2 || !b?.fk || (plan.rows.b ?? []).length === 0 || e.allowed[0] !== 'ok') return false
  return a.columns.some((c) => {
    const n = a2.columns.find((x) => x.name === c.name)
    return n !== undefined && n.type !== c.type
  })
}

// --- constructed histories ---

const spec = (type: ColType, o: Partial<Omit<Spec, 'type'>> = {}): Spec => ({
  type,
  notNull: false,
  default: null,
  unique: false,
  index: false,
  generated: null,
  ...o,
})
const absent: SlotGen = { prev: null, cur: 'drop' }
const table = (prev: boolean, cur: boolean, cols: Partial<TableGen['cols']> = {}, rename: readonly [Slot, Slot] | null = null): TableGen => ({
  prev,
  cur,
  cols: { x: absent, y: absent, z: absent, ...cols },
  rename,
})
const row = (id: number, v: Partial<RowGen['v']> = {}, ref = 0): RowGen => ({ id, v: { x: null, y: null, z: null, ...v }, ref })
const none: TableGen = table(false, false)
const noViews: ViewsGen = { v: { prev: false, cur: false, slot: 'x' }, w: { prev: false, cur: false } }
/** `v` over `a` selecting `slot` in both schemas, and `w` over `v` in both when `nested`. */
const views = (slot: Slot, nested: boolean): ViewsGen => ({ v: { prev: true, cur: true, slot }, w: { prev: nested, cur: nested } })
const history = (h: Pick<History, 'tables' | 'rows'> & Partial<History>): History => ({
  fk: { prev: null, cur: null },
  renameA: false,
  fkOn: true,
  extra: null,
  strict: false,
  views: noViews,
  ...h,
})
const keyed = { prev: 'cascade', cur: 'cascade' } as const

export const constructed: Array<{ name: string; enters: string[]; build: (h: History) => History }> = [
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
    build: () =>
      history({
        tables: {
          a: table(true, true, {
            x: { prev: spec('integer'), cur: 'same' },
            y: { prev: spec('integer'), cur: spec('bigint', { notNull: true, default: 1 }) },
            z: { prev: null, cur: spec('text') },
          }),
          b: table(true, true, {
            x: { prev: null, cur: spec('integer', { notNull: true, default: 2 }) },
            y: { prev: spec('text', { notNull: true }), cur: spec('varchar(8)', { notNull: true }) },
            z: { prev: spec('integer', { notNull: true, default: 1 }), cur: spec('integer') },
          }),
        },
        rows: { a: [row(1, { x: 1, y: 2 }), row(2, { x: 3, y: 0 })], b: [row(1, { y: 1, z: 2 })] },
      }),
  },
  {
    name: 'respell a TEXT type',
    enters: ['respell a TEXT type'],
    build: () =>
      history({
        tables: { a: table(true, true, { x: { prev: spec('varchar(8)', { default: 1 }), cur: spec('text', { default: 1 }) } }), b: none },
        rows: { a: [row(1, { x: 2 })], b: [] },
      }),
  },
  {
    name: 'rebuild a table that rows point at',
    enters: ['rebuild under rows that point at it', 'change a type within its affinity'],
    build: () =>
      history({
        fk: keyed,
        tables: {
          a: table(true, true, { x: { prev: spec('integer'), cur: spec('bigint', { default: 3 }) } }),
          b: table(true, true, { y: { prev: spec('text'), cur: 'same' } }),
        },
        rows: { a: [row(1, { x: 1 }), row(2)], b: [row(1, { y: 0 }, 0), row(2, {}, 1)] },
      }),
  },
  {
    name: 'drops from empty tables',
    enters: ['drop a column of an empty table', 'drop an empty table', 'add a NOT NULL column to an empty table'],
    build: () =>
      history({
        tables: {
          a: table(true, true, { x: { prev: spec('integer'), cur: 'drop' }, y: { prev: null, cur: spec('text', { notNull: true }) } }),
          b: table(true, false, { x: { prev: spec('integer'), cur: 'same' } }),
        },
        rows: { a: [], b: [] },
      }),
  },
  {
    name: 'a new table beside one that stays',
    enters: ['add a table'],
    build: () =>
      history({
        tables: { a: table(true, true, { x: { prev: spec('text'), cur: 'same' } }), b: table(false, true) },
        rows: { a: [row(1, { x: 2 })], b: [] },
      }),
  },
  {
    name: 'no change',
    enters: ['no change'],
    build: () =>
      history({
        fk: keyed,
        tables: { a: table(true, true, { x: { prev: spec('integer', { notNull: true, default: 0, index: true }), cur: 'same' } }), b: table(true, true) },
        rows: { a: [row(1, { x: 1 })], b: [row(1)] },
      }),
  },
  {
    name: 'drop a table with rows',
    enters: ['drop a table with rows'],
    build: () =>
      history({
        tables: { a: table(true, true), b: table(true, false, { x: { prev: spec('integer'), cur: 'same' } }) },
        rows: { a: [], b: [row(1, { x: 1 })] },
      }),
  },
  {
    name: 'drop a column with values',
    enters: ['drop a column with values'],
    build: () =>
      history({
        tables: { a: table(true, true, { x: { prev: spec('integer'), cur: 'drop' }, y: { prev: spec('text'), cur: 'same' } }), b: none },
        rows: { a: [row(1, { x: 1, y: 1 })], b: [] },
      }),
  },
  {
    name: 'drop a column whose values are all NULL',
    enters: ['drop a column whose values are all NULL'],
    build: () =>
      history({
        tables: { a: table(true, true, { x: { prev: spec('integer'), cur: 'drop' }, y: { prev: spec('text'), cur: 'same' } }), b: none },
        rows: { a: [row(1, { y: 1 }), row(2, { y: 2 })], b: [] },
      }),
  },
  {
    name: 'change affinity',
    enters: ['change affinity'],
    build: () =>
      history({
        tables: { a: table(true, true, { x: { prev: spec('integer'), cur: spec('text') } }), b: none },
        rows: { a: [row(1, { x: 2 })], b: [] },
      }),
  },
  {
    name: 'NOT NULL with no value for a row',
    enters: ['set NOT NULL over a NULL', 'add a NOT NULL column without a default to rows'],
    build: () =>
      history({
        tables: {
          a: table(true, true, {
            x: { prev: spec('integer'), cur: spec('integer', { notNull: true, default: 0 }) },
            y: { prev: null, cur: spec('integer', { notNull: true }) },
          }),
          b: none,
        },
        rows: { a: [row(1), row(2, { x: 1 })], b: [] },
      }),
  },
  {
    name: 'unique constraints and indexes under rows',
    enters: ['add a unique constraint', 'add an index', 'drop a unique constraint', 'drop an index'],
    build: () =>
      history({
        tables: {
          a: table(true, true, {
            x: { prev: spec('integer'), cur: spec('integer', { unique: true, index: true }) },
            y: { prev: spec('text', { unique: true, index: true }), cur: spec('text') },
          }),
          b: none,
        },
        rows: { a: [row(1, { x: 1, y: 1 }), row(2, { x: 2, y: 2 })], b: [] },
      }),
  },
  {
    name: 'a unique constraint over duplicates',
    enters: ['add a unique constraint over duplicates'],
    build: () =>
      history({
        tables: { a: table(true, true, { x: { prev: spec('integer'), cur: spec('integer', { unique: true }) } }), b: none },
        rows: { a: [row(1, { x: 1 }), row(2, { x: 1 })], b: [] },
      }),
  },
  {
    name: 'a unique column added to rows',
    enters: ['add a unique column to rows'],
    build: () =>
      history({
        tables: { a: table(true, true, { x: { prev: spec('integer'), cur: 'same' }, z: { prev: null, cur: spec('text', { unique: true }) } }), b: none },
        rows: { a: [row(1, { x: 1 }), row(2, { x: 1 })], b: [] },
      }),
  },
  {
    name: 'add a foreign key',
    enters: ['add a foreign key'],
    build: () =>
      history({
        fk: { prev: null, cur: 'cascade' },
        tables: { a: table(true, true, { x: { prev: spec('integer'), cur: 'same' } }), b: table(true, true) },
        rows: { a: [row(1, { x: 1 }), row(2)], b: [row(1, {}, 0), row(2, {}, 1)] },
      }),
  },
  {
    name: 'a foreign key over a row that points nowhere',
    enters: ['add a foreign key over a row that points nowhere'],
    build: () =>
      history({
        fk: { prev: null, cur: 'cascade' },
        tables: { a: table(true, true), b: table(true, true, { x: { prev: spec('integer'), cur: 'same' } }) },
        rows: { a: [row(1)], b: [row(1, { x: 1 }, 0), row(2, {}, 3)] },
      }),
  },
  {
    name: 'drop a foreign key',
    enters: ['drop a foreign key'],
    build: () =>
      history({
        fk: { prev: 'cascade', cur: null },
        tables: { a: table(true, true), b: table(true, true, { x: { prev: spec('integer'), cur: 'same' } }) },
        rows: { a: [row(1), row(2)], b: [row(1, { x: 1 }, 1)] },
      }),
  },
  {
    name: 'change ON DELETE',
    enters: ['change ON DELETE'],
    build: () =>
      history({
        fk: { prev: 'cascade', cur: 'no action' },
        tables: { a: table(true, true), b: table(true, true) },
        rows: { a: [row(1), row(2)], b: [row(1, {}, 1), row(3, {}, 0)] },
      }),
  },
  {
    name: 'make columns generated and switch them',
    enters: ['make a column generated', 'switch stored and virtual', 'add a virtual generated column to rows'],
    build: () =>
      history({
        tables: {
          a: table(true, true, {
            x: { prev: spec('integer'), cur: spec('integer', { generated: 'stored' }) },
            y: { prev: spec('text', { generated: 'stored' }), cur: spec('text', { generated: 'virtual' }) },
            z: { prev: null, cur: spec('real', { generated: 'virtual' }) },
          }),
          b: none,
        },
        rows: { a: [row(1, { x: 3 }), row(2, { x: 1 })], b: [] },
      }),
  },
  {
    name: 'make a generated column plain',
    enters: ['make a generated column plain', 'add a stored generated column to rows'],
    build: () =>
      history({
        tables: {
          a: table(true, true, {
            x: { prev: spec('integer', { generated: 'virtual' }), cur: spec('integer', { default: 1 }) },
            y: { prev: null, cur: spec('numeric', { generated: 'stored' }) },
          }),
          b: none,
        },
        rows: { a: [row(1), row(2)], b: [] },
      }),
  },
  {
    name: 'drop a generated column of a table with rows',
    enters: ['drop a generated column of a table with rows'],
    build: () =>
      history({
        tables: { a: table(true, true, { x: { prev: spec('integer', { generated: 'stored' }), cur: 'drop' }, y: { prev: spec('text'), cur: 'same' } }), b: none },
        rows: { a: [row(1, { y: 1 })], b: [] },
      }),
  },
  {
    name: 'non-constant defaults',
    enters: ['set a non-constant default', 'add a column with a non-constant default to rows'],
    build: () =>
      history({
        tables: {
          a: table(true, true, {
            x: { prev: spec('integer', { default: 1 }), cur: spec('integer', { default: 'now' }) },
            y: { prev: null, cur: spec('text', { notNull: true, default: 'now' }) },
          }),
          b: none,
        },
        rows: { a: [row(1, { x: 2 }), row(2)], b: [] },
      }),
  },
  {
    // Alone: with another change to the table (above) the table is rebuilt
    // anyway, which hid that a column with a non-constant default is added
    // by a rebuild (SQLite's ADD COLUMN refuses it on rows).
    name: 'a column with a non-constant default, added alone',
    enters: ['add a column with a non-constant default to rows'],
    build: () =>
      history({
        tables: {
          a: table(true, true, { x: { prev: spec('integer'), cur: 'same' }, y: { prev: null, cur: spec('text', { default: 'now' }) } }),
          b: none,
        },
        rows: { a: [row(1, { x: 2 }), row(2)], b: [] },
      }),
  },
  {
    // A view over a view: the view over `a` is dropped and created again
    // around `a`'s rebuild, and the one over it must be too.
    name: 'a view over a view, over a rebuilt table',
    enters: ['keep a view over a view'],
    build: () =>
      history({
        tables: {
          a: table(true, true, { x: { prev: spec('integer'), cur: 'same' }, y: { prev: spec('integer'), cur: spec('integer', { notNull: true }) } }),
          b: none,
        },
        rows: { a: [row(1, { x: 1, y: 2 })], b: [] },
        views: views('x', true),
      }),
  },
  {
    name: 'a view over a renamed table and column',
    enters: ['keep a view over a renamed table', 'keep a view over a renamed column'],
    build: () =>
      history({
        renameA: true,
        tables: { a: table(true, true, { x: { prev: spec('integer'), cur: 'same' }, y: { prev: spec('text'), cur: 'same' } }, ['x', 'z']), b: none },
        rows: { a: [row(1, { x: 1, y: 2 })], b: [] },
        views: views('x', false),
      }),
  },
  {
    name: 'a view whose column is dropped, and views added and dropped',
    enters: ['keep a view whose column is dropped', 'keep a view over a table'],
    build: () =>
      history({
        tables: { a: table(true, true, { x: { prev: spec('integer'), cur: 'same' }, y: { prev: spec('text'), cur: 'drop' } }), b: none },
        rows: { a: [row(1, { x: 1 })], b: [] },
        views: views('y', false),
      }),
  },
  {
    name: 'add a view',
    enters: ['add a view'],
    build: () =>
      history({
        tables: { a: table(true, true, { x: { prev: spec('integer'), cur: 'same' } }), b: none },
        rows: { a: [row(1, { x: 1 })], b: [] },
        views: { v: { prev: false, cur: true, slot: 'x' }, w: { prev: false, cur: true } },
      }),
  },
  {
    name: 'drop a view',
    enters: ['drop a view'],
    build: () =>
      history({
        tables: { a: table(true, true, { x: { prev: spec('integer'), cur: 'same' } }), b: none },
        rows: { a: [row(1, { x: 1 })], b: [] },
        views: { v: { prev: true, cur: false, slot: 'x' }, w: { prev: true, cur: false } },
      }),
  },
  {
    name: 'rename an indexed column under rows',
    enters: ['rename a column under rows'],
    build: () =>
      history({
        tables: {
          a: table(true, true, { x: { prev: spec('integer', { index: true, unique: true }), cur: 'same' }, z: { prev: spec('text'), cur: 'same' } }, ['x', 'y']),
          b: none,
        },
        rows: { a: [row(1, { x: 1, z: 1 }), row(2, { x: 2 })], b: [] },
      }),
  },
  {
    name: 'rename a table that rows point at',
    enters: ['rename a table that rows point at'],
    build: () =>
      history({
        fk: keyed,
        renameA: true,
        tables: { a: table(true, true, { x: { prev: spec('integer', { index: true }), cur: 'same' } }), b: table(true, true) },
        rows: { a: [row(1, { x: 1 }), row(2, { x: 2 })], b: [row(1, {}, 1)] },
      }),
  },
  {
    name: 'rename a table with rows',
    enters: ['rename a table with rows'],
    build: () =>
      history({
        renameA: true,
        tables: { a: table(true, true, { x: { prev: spec('text'), cur: spec('text', { notNull: true, default: 1 }) } }), b: none },
        rows: { a: [row(1, { x: 1 })], b: [] },
      }),
  },
  {
    name: 'drop a parent and its child with rows',
    enters: ['drop a parent and the child that points at it, with rows', 'drop a table with rows'],
    build: () =>
      history({
        fk: { prev: 'no action', cur: null },
        tables: { a: table(true, false), b: table(true, false) },
        rows: { a: [row(1), row(2)], b: [row(1, {}, 0), row(2, {}, 1)] },
      }),
  },
  {
    name: 'apply with foreign keys off',
    enters: ['apply with foreign keys off'],
    build: () =>
      history({
        fk: keyed,
        fkOn: false,
        tables: { a: table(true, true, { x: { prev: spec('integer'), cur: spec('integer', { unique: true }) } }), b: table(true, true) },
        rows: { a: [row(1, { x: 1 }), row(2, { x: 2 })], b: [row(1, {}, 0)] },
      }),
  },
  {
    name: 'rename a column and drop another',
    enters: ['rename a column under rows', 'drop a column with values'],
    build: () =>
      history({
        tables: {
          a: table(true, true, { x: { prev: spec('integer'), cur: 'same' }, z: { prev: spec('integer'), cur: 'drop' } }, ['x', 'y']),
          b: none,
        },
        rows: { a: [row(1, { x: 1, z: 2 }), row(2, { x: 2 })], b: [] },
      }),
  },
  {
    name: 'change affinity from TEXT to NUMERIC',
    enters: ['change affinity'],
    build: () =>
      history({
        tables: { a: table(true, true, { x: { prev: spec('text'), cur: spec('numeric') } }), b: none },
        rows: { a: [row(1, { x: 1 })], b: [] },
      }),
  },
  {
    name: 'change affinity from REAL to NUMERIC',
    enters: ['change affinity'],
    build: () =>
      history({
        tables: { a: table(true, true, { x: { prev: spec('real'), cur: spec('decimal(10,2)') } }), b: none },
        rows: { a: [row(1, { x: 1 })], b: [] },
      }),
  },
  {
    name: 'change a type within REAL affinity',
    enters: ['change a type within its affinity'],
    build: () =>
      history({
        tables: { a: table(true, true, { x: { prev: spec('double'), cur: spec('real') }, y: { prev: spec('clob'), cur: spec('varchar(8)') } }), b: none },
        rows: { a: [row(1, { x: 2, y: 1 })], b: [] },
      }),
  },
  {
    name: 'an index without a rebuild',
    enters: ['add an index', 'drop an index'],
    build: () =>
      history({
        tables: {
          a: table(true, true, { x: { prev: spec('integer'), cur: spec('integer', { index: true }) }, y: { prev: spec('text', { index: true }), cur: spec('text') } }),
          b: none,
        },
        rows: { a: [row(1, { x: 1, y: 1 })], b: [] },
      }),
  },
  {
    name: 'drop a column and add one like it',
    enters: ['drop a column with values', 'add a nullable column'],
    build: () =>
      history({
        tables: { a: table(true, true, { x: { prev: spec('integer'), cur: 'drop' }, y: { prev: null, cur: spec('integer') } }), b: none },
        rows: { a: [row(1, { x: 1 }), row(2, { x: 2 })], b: [] },
      }),
  },
  {
    name: 'rename a table and drop one of its columns with values',
    enters: ['rename a table with rows', 'drop a column with values'],
    build: () =>
      history({
        renameA: true,
        tables: { a: table(true, true, { x: { prev: spec('integer'), cur: 'drop' }, y: { prev: spec('text'), cur: 'same' } }), b: none },
        rows: { a: [row(1, { x: 1, y: 1 })], b: [] },
      }),
  },
  {
    name: 'rename a table and drop one of its columns whose values are all NULL',
    enters: ['rename a table with rows', 'drop a column whose values are all NULL'],
    build: () =>
      history({
        renameA: true,
        tables: { a: table(true, true, { x: { prev: spec('integer'), cur: 'drop' }, y: { prev: spec('text'), cur: 'same' } }), b: none },
        rows: { a: [row(1, { y: 1 })], b: [] },
      }),
  },
  {
    name: 'answer a table rename to a table cur lacks',
    enters: ['answer table to a missing table'],
    build: () =>
      history({
        extra: 'table to a missing table',
        tables: { a: table(true, true, { x: { prev: spec('integer'), cur: 'same' } }), b: none },
        rows: { a: [row(1, { x: 1 })], b: [] },
      }),
  },
  {
    name: 'answer a column rename to a column cur lacks',
    enters: ['answer column to a missing column'],
    build: () =>
      history({
        extra: 'column to a missing column',
        tables: { a: table(true, true, { x: { prev: spec('integer'), cur: 'same' } }), b: none },
        rows: { a: [row(1, { x: 1 })], b: [] },
      }),
  },
  {
    name: 'answer a rename of a table with rows to a table prev has, and drop it',
    enters: ['answer table to a table prev has', 'drop a table with rows'],
    build: () =>
      history({
        extra: 'table to a table prev has',
        tables: { a: table(true, false, { x: { prev: spec('integer'), cur: 'same' } }), b: table(true, true, { x: { prev: spec('integer'), cur: 'same' } }) },
        rows: { a: [row(1, { x: 1 })], b: [] },
      }),
  },
  {
    name: 'answer a rename of a column with values to a column that stays, and drop it',
    enters: ['answer column from a dropped column to one prev has', 'drop a column with values'],
    build: () =>
      history({
        extra: 'column from a dropped column to one prev has',
        tables: { a: table(true, true, { x: { prev: spec('integer'), cur: 'drop' }, y: { prev: spec('integer'), cur: 'same' } }), b: none },
        rows: { a: [row(1, { x: 1, y: 2 })], b: [] },
      }),
  },
  {
    name: 'answer an index rename',
    enters: ['answer index'],
    build: () =>
      history({
        extra: 'index',
        tables: { a: table(true, true, { x: { prev: spec('integer', { index: true }), cur: 'same' } }), b: none },
        rows: { a: [row(1, { x: 1 })], b: [] },
      }),
  },
  {
    name: 'answer a rename from a table prev lacks, strictly',
    enters: ['answer table from a missing table'],
    build: () =>
      history({
        extra: 'table from a missing table',
        strict: true,
        tables: { a: table(true, true, { x: { prev: spec('integer'), cur: 'same' } }), b: none },
        rows: { a: [row(1, { x: 1 })], b: [] },
      }),
  },
  {
    name: 'change the affinity of a generated column',
    enters: ['change the affinity of a generated column', 'make a column generated'],
    build: () =>
      history({
        tables: {
          a: table(true, true, {
            x: { prev: spec('integer', { generated: 'stored' }), cur: spec('text', { generated: 'stored' }) },
            y: { prev: spec('text'), cur: spec('integer', { generated: 'virtual' }) },
          }),
          b: none,
        },
        rows: { a: [row(1, { y: 1 })], b: [] },
      }),
  },
  {
    name: 'answer a rename between a dropped and an added table, with a schema',
    enters: ['refuse an answer to an added one from no dropped one', 'answer table in a schema, from a dropped table to an added one', 'drop a table with rows', 'add a table'],
    build: () =>
      history({
        extra: 'table in a schema, from a dropped table to an added one',
        tables: { a: table(true, false, { x: { prev: spec('integer'), cur: 'same' } }), b: table(false, true, { x: { prev: spec('integer'), cur: 'same' } }) },
        rows: { a: [row(1, { x: 1 })], b: [] },
      }),
  },
  {
    name: 'answer a rename between a dropped and an added column, with a schema',
    enters: ['refuse an answer to an added one from no dropped one', 'answer column in a schema, from a dropped column to an added one', 'drop a column with values'],
    build: () =>
      history({
        extra: 'column in a schema, from a dropped column to an added one',
        tables: { a: table(true, true, { x: { prev: spec('integer'), cur: 'drop' }, y: { prev: null, cur: spec('integer') } }), b: none },
        rows: { a: [row(1, { x: 1 })], b: [] },
      }),
  },
  // Every kind of answer that cannot be applied, skipped and strictly, over
  // two tables with rows.
  ...EXTRA_KINDS.flatMap((extra) =>
    [false, true].map((strict) => ({
      name: `answer ${extra}${strict ? ', strictly' : ''}`,
      enters: [`answer ${extra}`],
      build: () =>
        history({
          extra,
          strict,
          tables: {
            a: table(true, true, { x: { prev: spec('integer', { index: true }), cur: 'same' }, y: { prev: spec('text', { unique: true }), cur: 'same' } }),
            b: table(true, true, { x: { prev: spec('integer'), cur: 'same' } }),
          },
          rows: { a: [row(1, { x: 1, y: 1 })], b: [row(1, { x: 2 })] },
        }),
    })),
  ),
]

export const STATES = [...new Set([...constructed.flatMap((c) => c.enters)])]

export const reached = (plan: Plan, _t: ReadonlyArray<Observation>, e: Expected) => {
  const out = new Set(e.events.filter((v) => STATES.includes(v)))
  if (rebuildUnderRows(plan, e)) out.add('rebuild under rows that point at it')
  return out
}

export const histories = {
  arbitrary: historyArb,
  states: STATES,
  runs: 50,
  fixedSeeds: [20261210],
  constructed,
}

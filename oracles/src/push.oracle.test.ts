/**
 * This oracle owns what `db.push_with(&schema, &renames)` leaves in a SQLite
 * database that already holds a schema and rows: the schema, the rows,
 * whether the push failed, and whether the connection still enforces foreign
 * keys as before. The owned code is Rust (the push path and the SQLite
 * differ of drizzle-migrations), run through `harness/`; `owns` names the
 * bridge only because it must name a TypeScript file.
 *
 * ```ts
 * db.push(&cur) // → the schema a new database gets from push(&cur), up to the spelling of a TEXT type; push(&cur) again changes nothing
 * db.push(&cur) // → the rows keep their values in every column that stays or is renamed; a generated column holds its value; a new column holds its default or NULL
 * db.push(&cur) // → fails and changes nothing, when it drops a table that holds a row, or a column in which a row holds a value
 * db.push(&cur) // → fails and changes nothing, when a column changes storage affinity, or a NOT NULL, UNIQUE or new FOREIGN KEY constraint has a row against it
 * db.push(&cur) // → leaves the connection enforcing foreign keys exactly when it did before
 * ```
 *
 * A column whose values are all NULL holds no data: dropping it goes ahead,
 * as it does in drizzle-kit's push, which asks only when `select 1 ... where
 * <column> is not null limit 1` finds a row. A column that becomes generated
 * holds its expression's value from then on, and one that stops being
 * generated starts empty, as a new column: drizzle-kit's rebuild copies
 * neither.
 *
 * Three parts make the result. The target is the schema of a new database
 * pushed `cur` once: SQLite changes most columns only by rebuilding the table,
 * so the target says what the rebuild must reproduce, not how. The copy is
 * what a rebuild carries over: every row, with the values of the columns that
 * stay. The refusal is a push that would lose data, or reinterpret it, and so
 * applies nothing; a constraint that a row breaks fails the push the same way.
 *
 * For every schema `prev`, rows, rename answers, setting of the connection's
 * foreign-key enforcement, and schema `cur` (pushModel.ts), a push of `cur`
 * that no refusal and no constraint stops succeeds, leaves the schema of a
 * new database pushed `cur`, and a second push changes nothing (law "push
 * converges": push's docs, "Changes the live database to match `schema`" and
 * "already in sync: no-op"). Declared types of TEXT affinity count as one
 * type: a column changed from `varchar(8)` to `text` keeps its old
 * declaration, since SQLite does not enforce the width and the table is not
 * rebuilt for it (migrations/src/sqlite/collection.rs, the comment on
 * `canonical_sqlite_type`; decision by Daiji Yamashita (GitHub Daiius),
 * 2026-12-10, to read the law that way). After such a push, each row keeps
 * its id and the values of the columns that stay, under their new names when
 * renamed; a generated column holds its expression's value; and a new
 * column, or one that stops being generated, holds its default (the time of
 * the push for `CURRENT_TIMESTAMP`), or NULL (law "push keeps the data": the
 * docs of migrations/src/sqlite/rebuild_data.rs, a rebuild "copies rows";
 * `RenameHints`, "Rename hints that turn a drop + create into a rename" and
 * "a drop plus a create, which loses data"; drizzle-kit's rebuild, which
 * copies only the columns that are generated on neither side, followed by
 * decision of Daiji Yamashita (GitHub Daiius), 2026-12-10, that drizzle-rs
 * matches drizzle-kit here). A push that drops a table holding a row, drops a
 * column in which a row holds a value, or changes a column's storage
 * affinity fails, and so does one under which a row breaks a NOT NULL or
 * UNIQUE constraint or a foreign key that `cur` adds; after a failed push,
 * the schema and the rows are as before (law "a failed push changes
 * nothing": push's docs, "A push that would drop a table or column holding
 * rows fails and applies nothing", "the transaction is rolled back";
 * rebuild_data.rs, "A diff that changes a column's affinity therefore
 * fails"). "Holding rows" is read as drizzle-kit's push reads it, a value
 * that is not NULL (decision by Daiji Yamashita (GitHub Daiius), 2026-12-10,
 * replacing the earlier reading, any row). After a push, whether it succeeds
 * or fails, the connection enforces foreign keys exactly when it did before
 * (law "push restores foreign-key enforcement": decision by Daiji Yamashita
 * (GitHub Daiius), 2026-12-10, by the docs of `migrate`, which suspends
 * enforcement the same way: "enforcement is restored afterwards").
 *
 * The model is a pure function of the plan. It finds the refusals and the
 * broken constraints; with none, it gives the rows of `cur`. The driver runs
 * the plan through the harness, which reads the schema and the rows with
 * SQLite's own catalog (`PRAGMA table_xinfo`, `foreign_key_list`,
 * `index_list`), not with drizzle's introspection, reads `PRAGMA
 * schema_version` around the second push, and reads `PRAGMA foreign_keys` on
 * drizzle's connection around the push. The schema is compared twice: its
 * structure (tables, columns with NOT NULL and generation, unique
 * constraints, indexes, foreign keys) with the one the model gives for the
 * plan's schema, and the whole catalog with a new database pushed the same
 * schema, so that the oracle does not restate how SQLite spells a
 * declaration, nor trusts a target that the code under test made alone. A
 * `CURRENT_TIMESTAMP` value must fall within the
 * request. Column order is not compared: a column added with `ALTER TABLE`
 * comes last. The harness answers push's rename questions through
 * `push_with`: the renames the history makes, and every other table and
 * column that `cur` adds is created. Without the answers, a push that drops
 * one table and adds another fails, asking which it is, as push's docs say.
 *
 * Limits. SQLite only. The tables are `a` (which may be renamed `c`) and
 * `b`, with up to three columns of every storage affinity; `b` has `a_id`,
 * which may be a foreign key to `a` with `ON DELETE CASCADE` or `NO ACTION`.
 * A column may be unique, indexed, generated as `id * 2` (stored or virtual,
 * with no NOT NULL, default, constraint or index), or have a constant or
 * `CURRENT_TIMESTAMP` default (then not unique); a column that is generated
 * on either side keeps its type. A view `v` over `a` selects `id` and one
 * column, and a view `w` over `v` selects `id`; after the change the views
 * are `cur`'s, and each gives the rows of the table it selects from. No
 * composite keys or indexes, partial indexes, checks, other views or
 * rebuild-data plans. When a refusal and a broken
 * constraint both apply, the refusal is expected, and when both refusals
 * apply, either. A schema built with `ColumnDef::primary_key()` instead of a
 * `PrimaryKey` entity never converges; the harness builds what
 * `#[SQLiteTable]` builds.
 */
import { afterAll } from 'vitest'
import { differs, oracleProperty, pass, type Observation, type Verdict } from '@tanstack/oracles'
import { close, textAsOne } from './harness'
import { answer, corrupt, driver, histories, kind, reached } from './histories'
import { catalogStructure, model, resolve, structureOf, type Expected, type History, type Plan } from './pushModel'

afterAll(close)

const resolvePush = (h: History) => resolve(h, 'push')

// --- checks ---

const LAW_CONVERGE = 'push converges'
const LAW_KEEP = 'push keeps the data'
const LAW_FAIL = 'a failed push changes nothing'
const LAW_FK = 'push restores foreign-key enforcement'


const checkConverge = (p: Plan, o: ReadonlyArray<Observation>, e: Expected): Verdict => {
  if (e.allowed[0] !== 'ok') return pass
  const a = answer(o)
  return (
    differs('apply', LAW_CONVERGE, a?.setup, 'ok', 'the starting database was made') ??
    differs('apply', LAW_CONVERGE, a?.result, 'ok', 'result') ??
    differs('apply', LAW_CONVERGE, catalogStructure(a?.schema), structureOf(p.cur), 'tables, columns (NOT NULL, generated), unique constraints, indexes and foreign keys, against cur') ??
    differs('apply', LAW_CONVERGE, textAsOne(a?.schema), textAsOne(a?.createdCur), 'schema, against a new database pushed cur (TEXT types as one)') ??
    differs('apply', LAW_CONVERGE, a?.again?.result, 'ok', 'second push: result') ??
    differs('apply', LAW_CONVERGE, a?.again?.schemaChanged, false, 'second push: schema changed') ??
    differs('apply', LAW_CONVERGE, Object.keys(a?.views ?? {}).sort(), p.cur.views.map((v) => v.name).sort(), 'views, against cur') ??
    pass
  )
}

const checkKeep = (_p: Plan, o: ReadonlyArray<Observation>, e: Expected): Verdict => {
  if (e.allowed[0] !== 'ok') return pass
  const a = answer(o)
  return (
    differs('apply', LAW_KEEP, a?.setup, 'ok', 'the starting database was made') ??
    differs('apply', LAW_KEEP, a?.rows, e.rows, 'rows (a timestamp within the request as <now>)') ??
    differs('apply', LAW_KEEP, a?.views, e.views, 'the rows of each view') ??
    pass
  )
}

const checkFail = (p: Plan, o: ReadonlyArray<Observation>, e: Expected): Verdict => {
  if (e.allowed[0] === 'ok') return pass
  const a = answer(o)
  const k = kind(a?.result)
  return (
    differs('apply', LAW_FAIL, a?.setup, 'ok', 'the starting database was made') ??
    (k !== undefined && (e.allowed as ReadonlyArray<string>).includes(k)
      ? undefined
      : differs('apply', LAW_FAIL, a?.result, e.allowed.join(' or '), 'result')) ??
    differs('apply', LAW_FAIL, catalogStructure(a?.schema), structureOf(p.prev), 'tables, columns (NOT NULL, generated), unique constraints, indexes and foreign keys, against prev') ??
    differs('apply', LAW_FAIL, a?.schema, a?.createdPrev, 'schema, against a new database pushed prev') ??
    differs('apply', LAW_FAIL, a?.rows, e.rows, 'rows') ??
    differs('apply', LAW_FAIL, a?.views, e.views, 'views and their rows, as before') ??
    pass
  )
}

const checkFk = (p: Plan, o: ReadonlyArray<Observation>): Verdict => {
  const a = answer(o)
  return (
    differs('apply', LAW_FK, a?.setup, 'ok', 'the starting database was made') ??
    differs('apply', LAW_FK, a?.fkBefore, p.fkOn, 'enforcement before the push, as the history set it') ??
    differs('apply', LAW_FK, a?.fkAfter, p.fkOn, 'enforcement after the push') ??
    pass
  )
}

// --- the properties ---

const LIMITS =
  'SQLite only; tables a (may be renamed c) and b, up to three columns of every storage affinity, each maybe unique, indexed, generated (id * 2) or with a constant or CURRENT_TIMESTAMP default; b.a_id maybe a foreign key to a (CASCADE or NO ACTION); renames answered through push_with, other new tables and columns answered "created", and maybe one more answer that cannot be applied (any kind of hint; push_with is never strict). Views: v over a (id and one column, followed through renames) and w over v, in either schema. No composite keys or indexes, partial indexes, checks, other views or rebuild-data plans. Column order is not compared. How a change is applied (a rebuild where ALTER TABLE suffices) is not observed, only the state it leaves; nor are Plan.warnings. Rows never break a foreign key before the change: whether a change that rebuilds nothing must still check existing violations is undecided (Daiji Yamashita, 2026-12-10).'

oracleProperty({
  id: 'drizzle-push-converges',
  owns: ['src/harness.ts'],
  law: {
    statement:
      'For every schema prev, rows, rename answers, foreign-key enforcement and schema cur, a push of cur that no refusal and no constraint stops succeeds, leaves the schema that a new database gets from one push of cur (declared types of TEXT affinity counting as one), and a second push of cur changes nothing.',
    authority:
      'push\'s docs (src/builder/sqlite/rusqlite/mod.rs, Drizzle::push): "Changes the live database to match `schema`", "already in sync: no-op"; TEXT spellings: migrations/src/sqlite/collection.rs, canonical_sqlite_type ("TEXT-affinity spelling differences do not require a table rebuild"), read into the law by decision of Daiji Yamashita (GitHub Daiius), 2026-12-10',
    limits: LIMITS,
  },
  histories,
  resolve: resolvePush,
  model,
  reached,
  driver,
  check: checkConverge,
  calibrations: [
    {
      name: 'the second push rebuilds',
      law: LAW_CONVERGE,
      difference: 'second push: schema changed',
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
      'For every schema prev, rows, rename answers, foreign-key enforcement and schema cur, after a push of cur that succeeds, each row keeps its id and the values of the columns that stay, under their new names when renamed; a generated column holds its expression\'s value; a new column, or one that stops being generated, holds its default (the time of the push for CURRENT_TIMESTAMP) or NULL; and a new table is empty.',
    authority:
      'push\'s docs ("Changes the live database to match `schema`"); migrations/src/sqlite/rebuild_data.rs, a rebuild copies the rows; RenameHints\' docs, "Rename hints that turn a drop + create into a rename"; generated columns: drizzle-kit\'s rebuild copies only columns generated on neither side, matched by decision of Daiji Yamashita (GitHub Daiius), 2026-12-10',
    limits: `${LIMITS} Values are small numbers and one-letter strings.`,
  },
  histories,
  resolve: resolvePush,
  model,
  reached,
  driver,
  check: checkKeep,
  calibrations: [
    {
      name: 'a kept value lost',
      law: LAW_KEEP,
      difference: 'rows (a timestamp within the request as <now>)',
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
      'For every schema prev, rows, rename answers, foreign-key enforcement and schema cur, a push of cur that drops a table holding a row, drops a column in which a row holds a value, changes the storage affinity of a column whose values it copies (one generated on neither side), or leaves a row against a NOT NULL or UNIQUE constraint or a foreign key that cur adds fails, and so does one with a rename answer whose `to` names a table or column that cur adds and whose `from` names none that it drops (an answer with a schema names none on SQLite), and the schema and the rows are then as before.',
    authority:
      'push\'s docs: "A push that would drop a table or column holding rows fails and applies nothing", "the transaction is rolled back"; "holding rows" read as drizzle-kit\'s push reads it (a value that is not NULL), by decision of Daiji Yamashita (GitHub Daiius), 2026-12-10; migrations/src/sqlite/rebuild_data.rs: "A diff that changes a column\'s affinity therefore fails unless a rebuild-data plan says how to convert it", read with its reason, that the copy "silently reinterprets data"; DiffOptions::strict_renames: a hint that cannot be applied "is an error instead of being skipped" when true, and is skipped otherwise; rename_questions\' docs: an error when "a rename hint names a created entity as `to` but its `from` is not a deleted entity of that kind in scope", with an answer with a schema out of scope on SQLite by decision of Daiji Yamashita (GitHub Daiius), 2026-12-10',
    limits: `${LIMITS} When a refusal and a broken constraint both apply, the refusal is expected; when both refusals apply, either is accepted. An error's message is not compared, only its kind.`,
  },
  histories,
  resolve: resolvePush,
  model,
  reached,
  driver,
  check: checkFail,
  calibrations: [
    {
      name: 'a refused push dropped the column',
      law: LAW_FAIL,
      difference: 'foreign keys, against prev',
      history: { constructed: 'drop a column with values' },
      corrupt: corrupt((a) => ({ ...a, schema: typeof a.createdCur === 'string' ? a.schema : a.createdCur })),
    },
  ],
})

oracleProperty({
  id: 'drizzle-push-restores-foreign-keys',
  owns: ['src/harness.ts'],
  law: {
    statement:
      'For every schema prev, rows, rename answers, foreign-key enforcement and schema cur, after a push of cur, whether it succeeds or fails, drizzle\'s connection enforces foreign keys exactly when it did before the push.',
    authority:
      'decision by Daiji Yamashita (GitHub Daiius), 2026-12-10, by the docs of migrate (src/builder/sqlite/rusqlite/mod.rs, Drizzle::migrate), which suspends enforcement the same way: "enforcement is switched off around the whole transaction instead ... and enforcement is restored afterwards"',
    limits: `${LIMITS} Only PRAGMA foreign_keys on drizzle's connection is read.`,
  },
  histories,
  resolve: resolvePush,
  model,
  reached,
  driver,
  check: checkFk,
  calibrations: [
    {
      name: 'enforcement left switched',
      law: LAW_FK,
      difference: 'enforcement after the push',
      history: { constructed: 'rebuild a table that rows point at' },
      corrupt: corrupt((a) => ({ ...a, fkAfter: !a.fkBefore })),
    },
  ],
})

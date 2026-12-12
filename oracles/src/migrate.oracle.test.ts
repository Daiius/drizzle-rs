/**
 * This oracle owns what a generated migration does when `db.migrate` applies
 * it to a SQLite database that holds a schema and rows: the migration that
 * `drizzle_migrations::diff_with` generates from `prev` to `cur` (with the
 * rename answers), applied after the one `diff` generates from nothing to
 * `prev`. It owns the schema, the rows, the tracking table, the plan's
 * `data_loss`, whether the run failed, and the connection's foreign-key
 * enforcement. The owned code is Rust, run through `harness/`; `owns` names
 * the bridge only because it must name a TypeScript file.
 *
 * ```ts
 * db.migrate([m0, diff_with(prev, cur)]) // → the schema a new database gets from the one migration for cur; migrating again applies nothing
 * db.migrate([m0, diff_with(prev, cur)]) // → the rows keep the values of the columns that stay; the tables and columns it drops are the plan's data_loss
 * db.migrate([m0, diff_with(prev, cur)]) // → fails and changes nothing, tracking table included, when a row breaks a constraint
 * db.migrate([m0, diff_with(prev, cur)]) // → leaves the connection enforcing foreign keys exactly when it did before
 * ```
 *
 * Unlike push, a migration drops a table or column that holds rows: a
 * migration file is reviewed before it runs, and the plan says what it drops.
 *
 * For every schema `prev`, rows, rename answers, setting of the connection's
 * foreign-key enforcement, and schema `cur` (pushModel.ts), a migration that
 * no constraint stops and no refusal of `diff_with` prevents applies, leaves
 * the schema of a new database migrated with the one migration that `diff`
 * generates for `cur` (declared types of TEXT affinity counting as one), and
 * running `migrate` again is up to date and changes nothing (law "a
 * migration converges": diff's docs, "Diffs two snapshots and returns the
 * migration Plan", the plan's `snapshot`, "Schema snapshot after this
 * migration is applied"; migrate's docs, "Applies the migrations that have
 * not run yet", "Migrations that already ran are skipped", and its example, `assert!(matches!(again, MigrateOutcome::UpToDate))`; the TEXT reading
 * as in the push oracle, decision by Daiji Yamashita (GitHub Daiius),
 * 2026-12-10). After it, each row keeps its id and the values of the columns
 * that stay, as in the push oracle, and the plan's `data_loss` names exactly
 * the tables `prev` has and `cur` does not, and the columns of the tables
 * that stay that `cur` does not have, renames followed (law "a migration
 * keeps the data and names what it drops": Plan's docs, "The tables and
 * columns the statements drop"). A migration under which a row breaks a NOT
 * NULL or UNIQUE constraint or a foreign key that `cur` adds fails, and so
 * does a diff that changes a column's storage affinity; after either, the
 * schema, the rows and the tracking table are as before (law "a failed
 * migration changes nothing": migrate's docs, "all in one BEGIN IMMEDIATE
 * transaction. An interrupted run rolls back completely and leaves nothing
 * to clean up", "PRAGMA foreign_key_check must pass before COMMIT";
 * rebuild_data.rs, "A diff that changes a column's affinity therefore
 * fails"). After `migrate`, whether it succeeds or fails, the connection
 * enforces foreign keys exactly when it did before (law "migrate restores
 * foreign-key enforcement": migrate's docs, "enforcement is restored
 * afterwards").
 *
 * The model is the push oracle's, without push's refusal to drop data. The
 * schema is compared as in the push oracle: its structure with the model's,
 * and the whole catalog with a new database migrated to the same schema. The
 * harness reads the schema and the rows with SQLite's own catalog, the
 * tracking table `__drizzle_migrations` directly, and `PRAGMA foreign_keys`
 * on drizzle's connection around the run.
 *
 * Limits. Those of the push oracle's grammar. The data_loss list is compared
 * as a set. A column that becomes or stops being generated is not counted as
 * dropped. An error's message is not compared, only its kind.
 */
import { afterAll } from 'vitest'
import { differs, oracleProperty, pass, type Observation, type Verdict } from '@tanstack/oracles'
import { close, textAsOne, type Answer } from './harness'
import { answer, corrupt, driver, histories, kind, reached } from './histories'
import { catalogStructure, model, resolve, structureOf, type Expected, type History, type Plan } from './pushModel'

afterAll(close)

const resolveMigrate = (h: History) => resolve(h, 'migrate')

// --- checks ---

const LAW_CONVERGE = 'a migration converges'
const LAW_KEEP = 'a migration keeps the data and names what it drops'
const LAW_FAIL = 'a failed migration changes nothing'
const LAW_FK = 'migrate restores foreign-key enforcement'

const sortedLoss = (l: Answer['dataLoss']) =>
  l ? [...l].sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y))) : l

const checkConverge = (p: Plan, o: ReadonlyArray<Observation>, e: Expected): Verdict => {
  if (e.allowed[0] !== 'ok') return pass
  const a = answer(o)
  return (
    differs('apply', LAW_CONVERGE, a?.setup, 'ok', 'the starting database was made') ??
    differs('apply', LAW_CONVERGE, a?.result, 'ok', 'result') ??
    differs('apply', LAW_CONVERGE, a?.applied, ['0001_cur'], 'migrations applied') ??
    differs('apply', LAW_CONVERGE, catalogStructure(a?.schema), structureOf(p.cur), 'tables, columns (NOT NULL, generated), unique constraints, indexes and foreign keys, against cur') ??
    differs('apply', LAW_CONVERGE, textAsOne(a?.schema), textAsOne(a?.createdCur), 'schema, against a new database migrated to cur (TEXT types as one)') ??
    differs('apply', LAW_CONVERGE, a?.again?.result, 'ok', 'second run: result') ??
    differs('apply', LAW_CONVERGE, a?.again?.applied, 'up to date', 'second run: MigrateOutcome::UpToDate') ??
    differs('apply', LAW_CONVERGE, a?.again?.schemaChanged, false, 'second run: schema changed') ??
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
    differs('apply', LAW_KEEP, sortedLoss(a?.dataLoss), e.dataLoss, 'the plan\'s data_loss, as a set') ??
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
    differs('apply', LAW_FAIL, a?.schema, a?.createdPrev, 'schema, against a new database migrated to prev') ??
    differs('apply', LAW_FAIL, a?.rows, e.rows, 'rows') ??
    differs('apply', LAW_FAIL, a?.views, e.views, 'views and their rows, as before') ??
    differs('apply', LAW_FAIL, a?.tracking, [{ name: '0000_prev', applied: true }], 'tracking table') ??
    pass
  )
}

const checkFk = (p: Plan, o: ReadonlyArray<Observation>): Verdict => {
  const a = answer(o)
  return (
    differs('apply', LAW_FK, a?.setup, 'ok', 'the starting database was made') ??
    differs('apply', LAW_FK, a?.fkBefore, p.fkOn, 'enforcement before the run, as the history set it') ??
    differs('apply', LAW_FK, a?.fkAfter, p.fkOn, 'enforcement after the run') ??
    pass
  )
}

// --- the properties ---

const LIMITS =
  'SQLite only; the grammar of the push oracle (tables a, maybe renamed c, and b; three columns of every affinity, maybe unique, indexed, generated or with a CURRENT_TIMESTAMP default; b.a_id maybe a foreign key with CASCADE or NO ACTION; views v over a and w over v). The first migration is diff from nothing to prev, the second diff_with from prev to cur with the rename answers, maybe one more that cannot be applied, and maybe strict_renames. Column order is not compared. How a change is applied (a rebuild where ALTER TABLE suffices) is not observed, only the state it leaves; nor are Plan.warnings. Rows never break a foreign key before the change: whether a change that rebuilds nothing must still check existing violations is undecided (Daiji Yamashita, 2026-12-10).'

oracleProperty({
  id: 'drizzle-migrate-converges',
  owns: ['src/harness.ts'],
  law: {
    statement:
      'For every schema prev, rows, rename answers, foreign-key enforcement and schema cur, the migration that diff_with generates from prev to cur, when no constraint stops it and diff_with does not refuse, is applied by migrate, leaves the schema of a new database migrated with the one migration for cur (TEXT types as one), and a second migrate answers UpToDate and changes nothing.',
    authority:
      'diff\'s docs (migrations/src/generate.rs): "Diffs two snapshots and returns the migration Plan", Plan::snapshot "Schema snapshot after this migration is applied"; migrate\'s docs: "Applies the migrations that have not run yet", "Migrations that already ran are skipped", and the example `assert!(matches!(again, MigrateOutcome::UpToDate))`; TEXT spellings as in the push oracle, decision by Daiji Yamashita (GitHub Daiius), 2026-12-10',
    limits: LIMITS,
  },
  histories,
  resolve: resolveMigrate,
  model,
  reached,
  driver,
  check: checkConverge,
  calibrations: [
    {
      name: 'the second run applies an empty set instead of answering UpToDate',
      law: LAW_CONVERGE,
      difference: 'second run: MigrateOutcome::UpToDate',
      history: { constructed: 'add and change columns under rows' },
      corrupt: corrupt((a) => ({ ...a, again: { result: 'ok', applied: [], schemaChanged: false } })),
    },
  ],
})

oracleProperty({
  id: 'drizzle-migrate-keeps-the-data',
  owns: ['src/harness.ts'],
  law: {
    statement:
      'For every schema prev, rows, rename answers, foreign-key enforcement and schema cur, after the migration from prev to cur applies, the rows are those the push oracle gives for a push that succeeds, and the plan\'s data_loss names exactly the tables that prev has and cur does not, and the columns of the tables that stay that cur does not have, renames followed.',
    authority:
      'Plan\'s docs (migrations/src/generate.rs): data_loss, "The tables and columns the statements drop"; the rows as in the push oracle (rebuild_data.rs, RenameHints, drizzle-kit\'s rebuild)',
    limits: `${LIMITS} data_loss is compared as a set; a column that becomes or stops being generated is not counted as dropped.`,
  },
  histories,
  resolve: resolveMigrate,
  model,
  reached,
  driver,
  check: checkKeep,
  calibrations: [
    {
      name: 'a dropped column missing from data_loss',
      law: LAW_KEEP,
      difference: 'data_loss, as a set',
      history: { constructed: 'drop a column with values' },
      corrupt: corrupt((a) => ({ ...a, dataLoss: [] })),
    },
  ],
})

oracleProperty({
  id: 'drizzle-migrate-failure-changes-nothing',
  owns: ['src/harness.ts'],
  law: {
    statement:
      'For every schema prev, rows, rename answers, foreign-key enforcement and schema cur, a migration from prev to cur under which a row breaks a NOT NULL or UNIQUE constraint or a foreign key that cur adds fails, and so does a diff that changes the storage affinity of a column whose values it copies (one generated on neither side) or one under strict_renames with an answer that cannot be applied, or one with a rename answer whose `to` names a table or column that cur adds and whose `from` names none that it drops (an answer with a schema names none on SQLite); after either, the schema, the rows and the tracking table are as before.',
    authority:
      'migrate\'s docs: "all in one BEGIN IMMEDIATE transaction. An interrupted run rolls back completely and leaves nothing to clean up", "PRAGMA foreign_key_check must pass before COMMIT"; migrations/src/sqlite/rebuild_data.rs: "A diff that changes a column\'s affinity therefore fails unless a rebuild-data plan says how to convert it", read with its reason, that the copy "silently reinterprets data"; DiffOptions::strict_renames: a hint that cannot be applied "is an error instead of being skipped" when true, and is skipped otherwise; rename_questions\' docs: an error when "a rename hint names a created entity as `to` but its `from` is not a deleted entity of that kind in scope", with an answer with a schema out of scope on SQLite by decision of Daiji Yamashita (GitHub Daiius), 2026-12-10',
    limits: `${LIMITS} An error's message is not compared, only its kind.`,
  },
  histories,
  resolve: resolveMigrate,
  model,
  reached,
  driver,
  check: checkFail,
  calibrations: [
    {
      name: 'a failed migration recorded',
      law: LAW_FAIL,
      difference: 'tracking table',
      history: { constructed: 'a unique constraint over duplicates' },
      corrupt: corrupt((a) => ({ ...a, tracking: [...(a.tracking ?? []), { name: '0001_cur', applied: false }] })),
    },
  ],
})

oracleProperty({
  id: 'drizzle-migrate-restores-foreign-keys',
  owns: ['src/harness.ts'],
  law: {
    statement:
      'For every schema prev, rows, rename answers, foreign-key enforcement and schema cur, after migrate runs the migration from prev to cur, whether it succeeds or fails, drizzle\'s connection enforces foreign keys exactly when it did before.',
    authority: 'migrate\'s docs (src/builder/sqlite/rusqlite/mod.rs): "enforcement is switched off around the whole transaction instead ... and enforcement is restored afterwards"',
    limits: `${LIMITS} Only PRAGMA foreign_keys on drizzle's connection is read; when diff_with refuses, migrate does not run.`,
  },
  histories,
  resolve: resolveMigrate,
  model,
  reached,
  driver,
  check: checkFk,
  calibrations: [
    {
      name: 'enforcement left switched',
      law: LAW_FK,
      difference: 'enforcement after the run',
      history: { constructed: 'apply with foreign keys off' },
      corrupt: corrupt((a) => ({ ...a, fkAfter: !a.fkBefore })),
    },
  ],
})

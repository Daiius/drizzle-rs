# Results (2026-12-10)

Commit under test: the parent of the commit that adds this file. The
production code differs from upstream only by `#[cfg_attr(feature =
"schemata", ..)]` attributes, which do nothing without the feature. SQLite
3.53 (bundled by rusqlite 0.40).

## The oracles

| Oracle | Law | Result | Generated histories that break it (seed 20261211) |
|---|---|---|---|
| push | push converges | **fails** | 20 / 1000 (2.0%) |
| push | push keeps the data | **fails** (the same histories) | |
| push | a failed push changes nothing | **fails** | 89 / 1000 (8.9%) |
| push | push restores foreign-key enforcement | passes | 0 / 1000 |
| migrate | a migration converges | passes | 0 / 1000 |
| migrate | a migration keeps the data and names what it drops | **fails** | 7 / 1000 (0.7%) |
| migrate | a failed migration changes nothing | passes | 0 / 1000 |
| migrate | migrate restores foreign-key enforcement | passes | 0 / 1000 |

The failures are two classes of bug, both in `Plan::data_loss` (below): push
109 / 1000 (10.9%), migrate 7 / 1000 (0.7%). Rerun: `pnpm test` (the
oracles), `pnpm exec tsx scripts/measure.ts 1000 20261211 <push|migrate>` (the
shares).

**All six bugs below are fixed on `oracles/try`** (2026-12-10). The table
above is the state before the fixes. After them, with views in the grammar,
seed 20261211 breaks no law: push 0 / 1000, migrate 0 / 1000, and every
oracle passes its fixed and random seeds (push and migrate 2016 tests, query
127 after its grammar took in joins, aliases and derived tables, and 136 on
PostgreSQL). Each section keeps what was found and ends with the fix.

### Bug 1: a renamed table's dropped column (fixed)

Rule broken: a push that renames a table (a `rename_table` answer) and drops
one of that table's columns either refuses the drop, when a row holds a value
in the column (push's docs: "A push that would drop a table or column holding
rows fails and applies nothing"), or goes ahead, when it holds none. Instead
it fails with `no such table: <new name>` in both cases. Nothing is applied,
so "a failed push changes nothing" holds; the result is the wrong one.

Cause: `Plan::data_loss` names a dropped column by its table's new name (the
`rename_table` hints are applied to the table names first,
`migrations/src/generate.rs`, `data_loss`), and `push_with` counts the values
of each dropped column with `DataLoss::count_sql` against the live database,
where the table still has its old name. `migrate` never counts, and is not
affected. The PostgreSQL and MySQL `push_with` count the same way; they were
not run.

Share (push): 162 / 1000 generated histories rename a table and drop one of
its columns; 100 of them break a law (82 expected `refused: data loss`, 18
expected `ok`). The other 62 are expected to fail for another reason (an
affinity change, a broken constraint), and the oracle compares only the kind
of an error.

Constructed histories: "rename a table and drop one of its columns with
values", "rename a table and drop one of its columns whose values are all
NULL".

Probe: `probes/run.sh probes/rename-drop.jsonl` prints

```text
push: {'a': ['x', 'y']} -> {'c': ['y']}, renames [['a', 'c']], rows {'a': [{'id': 1, 'x': 1, 'y': 'b'}]}: error: Rusqlite error: no such table: c, rows after {'a': [{'id': 1, 'x': 1, 'y': 'b'}]}
push: {'a': ['x', 'y']} -> {'c': ['y']}, renames [['a', 'c']], rows {'a': [{'id': 1, 'x': None, 'y': 'b'}]}: error: Rusqlite error: no such table: c, rows after {'a': [{'id': 1, 'x': None, 'y': 'b'}]}
push: {'a': ['x', 'y']} -> {'a': ['y']}, renames [], rows {'a': [{'id': 1, 'x': 1, 'y': 'b'}]}: refused: data loss, rows after {'a': [{'id': 1, 'x': 1, 'y': 'b'}]}
migrate: {'a': ['x', 'y']} -> {'c': ['y']}, renames [['a', 'c']], rows {'a': [{'id': 1, 'x': 1, 'y': 'b'}]}: ok, rows after {'c': [{'id': 1, 'y': 'b'}]}, data_loss [['c', 'x']]
```

### Bug 2: an answer the diff skips still renames in `data_loss` (fixed)

Rule broken: a rename answer that cannot be applied (a table or column that
is not there, a table to one that already exists) is skipped when
`strict_renames` is off (`DiffOptions::strict_renames`: "a hint that cannot
be applied ... is an error instead of being skipped"), so it changes nothing.
The diff skips it, but `data_loss` applies it to the names anyway (it does
not check that the hint matches the snapshots). Then:

- push counts a table that does not exist (`no such table: q`), or refuses a
  drop that does not happen;
- push lets a table or column holding values be dropped without refusing,
  when the answer renames it onto one that stays (table `a` to `b`, column
  `x` to `y`): `data_loss` sees no loss, the diff drops it. **Values are
  lost** where push's docs promise a refusal;
- migrate's `Plan::data_loss` names a table or column that is not dropped
  (`[q]`, `[a, w]`), or leaves out one that is (`a`).

Share: push 31 / 1000 histories (3.1%) break a law with an answer that
cannot be applied, 9 of them through this bug alone (8 errors, 1 silent
drop); the other 22 also rename a table and drop one of its columns (bug 1).
Migrate 7 / 1000 (0.7%). 200 / 1000 histories carry such an answer, of 16
kinds, one in 16 of them the kind that drops silently.

Constructed histories: "answer a table rename to a table cur lacks", "answer
a column rename to a column cur lacks", "answer a rename of a table with rows
to a table prev has, and drop it", "answer a rename of a column with values
to a column that stays, and drop it", and "answer <kind>" for each kind of
`EXTRA_KINDS` (`src/pushModel.ts`).

Probe: `probes/run.sh probes/unapplied-answer.jsonl` prints

```text
push: {'a': ['x'], 'b': ['x']} -> {'b': ['x']}, renames [['table a -> b']], rows {'a': [{'id': 1, 'x': 1}], 'b': []}: ok, rows after {'b': []}
migrate: {'a': ['x'], 'b': ['x']} -> {'b': ['x']}, renames [['table a -> b']], rows {'a': [{'id': 1, 'x': 1}], 'b': []}: ok, rows after {'b': []}, data_loss []
push: {'a': ['x']} -> {'a': ['x']}, renames [['table a -> q']], rows {'a': [{'id': 1, 'x': 1}]}: error: Rusqlite error: no such table: q, rows after {'a': [{'id': 1, 'x': 1}]}
migrate: {'a': ['x']} -> {'a': ['x']}, renames [['table a -> q']], rows {'a': [{'id': 1, 'x': 1}]}: ok, rows after {'a': [{'id': 1, 'x': 1}]}, data_loss [['q', None]]
```

### Bug 3: a view over a view blocks every rebuild of its table (fixed)

Found after the grammar took in views (2026-12-10): `v` over `a`, and `w`
over `v`. Any change that rebuilds `a` (a column made NOT NULL, a unique
column added) fails, in push and in migrate:

```text
push: a(x, y) -> a(x, y NOT NULL), views v = SELECT id, x FROM a, w = SELECT id FROM v
  result: error: Rusqlite error: error in view w: no such table: main.v
  after:  as before (rolled back); every later push fails the same way
```

`plan_views` (migrations/src/sqlite/diff.rs) drops a view over a rebuilt
table first and creates it again last, choosing the views whose definition
names the table. `w` names only `v`, so it stays while `v` is gone, and
SQLite checks every view when the rebuild renames the new table into place.
No data is lost, but a user with nested views cannot push or migrate any
change that rebuilds the table under them. A single view over the table
works, as do views over a renamed table or column, a view whose column is
dropped, and views added or dropped. The constructed history `a view over a
view, over a rebuilt table` and the generated histories (seed 20261210: a
unique column added under `v` and `w`) find it.

drizzle-kit 1.0.0-rc.5 does worse: its SQLite rebuild (`recreate_table` in
`dialects/sqlite`) is `CREATE TABLE __new_a`, `INSERT ... SELECT`, `DROP TABLE
a`, `ALTER TABLE __new_a RENAME TO a`, and it orders the view statements after
the rebuilds, without dropping the views over a rebuilt table first (in push
it does not recreate a changed view at all). That sequence, replayed on
SQLite 3.46.1, fails already with one view (`error in view v: no such table:
main.a`), as it does with two. drizzle-rs handles one level since 5b09f317
("fix(migrations): SQLite renames, views and drops that broke migrations");
the second level is what it misses. drizzle-kit itself was not run: the
statements were read from its build and replayed.

Fix: `plan_views` also drops (and creates again) a view that names a view it
drops, until no more are added, and creates the views in the order they name
each other. Unit test:
`views_over_views_over_rebuilt_tables_are_dropped_and_recreated_in_order`.

### Bug 4: a whole row read by position, or a table read as a name (fixed)

Found by the query oracle (`src/query.oracle.test.ts`), whose table `items`
holds its columns in the database in another order than the struct declares
them, as after `ALTER TABLE ADD COLUMN` of a column declared in the middle.

- `returning(())` rendered `RETURNING *`, which gives the columns in the
  database's order, while the row type reads them by position in the
  declared order: values land under the wrong fields, or fail to convert.
- `returning(items)` and `select(items)` (the table as the target, which the
  types treat as every column, like `()`) rendered `RETURNING "items"` and
  `SELECT "items" FROM "items"`: one value, the string `items` (`cannot
  parse 'items' as i64`).

`select(())` was right: an empty projection is expanded into the table's
columns by name.

Fix: `returning` (`sqlite/src/helpers.rs`) writes `()` and a table as the
target table's columns by name, in the declared order, and `select` and
`select_distinct` (`core/src/helpers.rs`, every dialect) write a table as
`"table"."column", ...`. `RETURNING *` remains only for a table whose columns
are unknown. drizzle-rs's own tests asserted the text `RETURNING *` for
`returning(())` (SQLite insert, update, shared delete); they now assert the
column list.

### Bug 5: an aliased table, or a derived table's fields, read as a name (fixed)

Found when the query oracle's grammar took in select shapes (2026-12-10):
`items AS it`, inner and left joins to a second table `tags`, `items` joined
to its alias, a derived table, `UNION ALL`, each through the targets that
compile for it, and two more targets, a tuple of some columns in another
order and a `FromRow` struct of some columns.

`select(it).from(it)` rendered `SELECT "items" AS "it" FROM "items" AS "it"`,
and `select(d.fields()).from(d)` for a derived table `d` rendered `SELECT
"items" AS "d" FROM (...) AS "d"`: one value, the string `items`. It is bug
4's `select(items)` again, behind an alias; the fix of bug 4 matched a bare
table only.

Fix: `table_columns` (`core/src/helpers.rs`) also writes `"table" AS
"alias"` as `"alias"."column", ...`. drizzle-rs test:
`select_through_a_table_an_alias_or_a_derived_table`. With the committed
`core/src/helpers.rs` put back, the query oracle fails on exactly `select
alias through table` and `select derived through table` (fixed and random
seeds) and on the generated histories.

Every other new shape and target reads right: joins through `()` read both
rows (`None` on a left join's unmatched side, with either table first and
through an alias), `()` from a derived table reads its projection, `UNION
ALL` reads both operands, and a `FromRow` struct reads by the names its
fields map to (`AS "count"`).

> Since the merge of upstream main and its PR #130 (2026-12-26), `table_columns` is gone: a table that is the whole projection or the whole `RETURNING` list is written as its columns when the statement is rendered (`SQL::write_table` in `core/src/sql/mod.rs`).

### Bug 6: bugs 4 and 5 on PostgreSQL (fixed)

The query oracle runs on PostgreSQL too (`src/pgQuery.oracle.test.ts`,
`harness/src/pg_query.rs`, `postgres-sync`, PostgreSQL 18), with the same
shapes and targets and one more shape, `SELECT DISTINCT ON (n) .. ORDER BY n,
id`. It found, before the fix:

- `returning(())` rendered `RETURNING *` and the row is read by position
  (`row.try_get(idx)`): with the columns in another order in the database,
  every insert, update and delete through `()` failed (`error deserializing
  column 0`). Bug 4, on PostgreSQL.
- `returning(items)` rendered `RETURNING "items"`, a whole-row value, which
  fails in any column order.
- `select_distinct_on(n, items)` rendered `SELECT DISTINCT ON (..) "items"`:
  bug 4's `select(items)`, on the one select helper of PostgreSQL that does
  not go through `core::helpers::select`.

Fix: the RETURNING of every column is `core::helpers::returning`, which the
SQLite and PostgreSQL builders both call, and `select_distinct_on` writes a
table through `core::helpers::table_columns`. drizzle-rs test:
`every_column_is_named_in_returning_and_distinct_on` (postgres-sync and
tokio-postgres). Every other shape and target reads right on PostgreSQL.

### PostgreSQL

`probes/pg` (see its README) runs push cases on PostgreSQL 18, with
`postgres-sync`:

```text
bug 1: a(x, y) -> c(y), rename_table(a, c), a row with x = 1
  before: a[id,x,y](1 rows)
  result: ok
  after:  a[id,x,y](1 rows), c[id,y](0 rows)
bug 2: a(x), b(x) -> b(x), rename_table(a, b) (b stays), a row in a
  before: a[id,x](1 rows), b[id,x](0 rows)
  result: ok
  after:  a[id,x](1 rows), b[id,x](0 rows)
bug 2: a(x, y) -> a(y), rename_column(a, x, y) (y stays), a row with x = 1
  before: a[id,x,y](1 rows)
  result: ok
  after:  a[id,y](1 rows)
bug 2: a(x) -> a(x), rename_table(a, q) (no q), a row in a
  before: a[id,x](1 rows)
  result: error: Postgres error: relation "public.q" does not exist (42P01)
  after:  a[id,x](1 rows)
```

- Bug 2 is there: the silent drop of a column with values, and the error
  for a table that does not exist.
- Bug 1 cannot happen: PostgreSQL's push narrows the live database to the
  tables the schema declares (`PostgresSnapshot::prepare_for_push`, "avoids
  DROP for unmanaged tables"), so it never drops or renames a table.
- So a `rename_table` answer does nothing on PostgreSQL's push: the rows stay
  in `a` and an empty `c` is created, while push's docs say a push asks about
  a renamed table and `push_with` takes the answer. Not a loss of data, but
  the answer is ignored without a word.

MySQL was not run.

After the fix of bugs 1 and 2, the same probe prints for the last two cases
`result: error: ... push would drop data, so nothing was applied: column
\`public.a.x\` holds 1 row(s)` (the column with a value is kept) and `result:
ok` (an answer for a table that is not there does nothing). The first two
are unchanged: PostgreSQL's push still ignores a `rename_table` answer.

Bugs 1 and 2 share a cause: `data_loss` reads the rename answers on its own
instead of using the renames the diff applied.

Fix (`migrations/src/generate.rs`): `data_loss` applies a table or column
answer only when the diff does, when it turns a drop and a create into a
rename (`from` is gone, `to` is new and was not there before), and each
`DataLoss` carries `table_before`, the table's name before the change, where
`count_sql` counts. So push counts the dropped column of a renamed table in
the live database (bug 1), and an answer the diff skips renames nothing
(bug 2). `table_before` is a new public field of `DataLoss`.

### Decisions that shaped the laws

- Dropping a column whose values are all NULL goes ahead: "holding rows" is
  read as drizzle-kit 1.x's push reads it (`select 1 ... where <column> is
  not null limit 1`). An earlier reading (any row refuses) made the push
  oracle fail on 1 / 1000 histories; it was replaced, since drizzle-rs aims
  to match drizzle-kit.
- A column that becomes generated holds its expression's value; one that
  stops being generated starts as a new column (its default or NULL), as
  drizzle-kit 1.x's rebuild does (it copies only columns generated on
  neither side).
- A change of the spelling of a TEXT type (`varchar(8)` to `text`) is no
  change (`canonical_sqlite_type`).
- A column generated on either side may change its storage affinity: the
  refusal's stated reason is the copy of values, and such a column's values
  are not copied.
- A rename answer whose `to` names a table or column the change adds, and
  whose `from` names none it drops, fails the change whatever
  `strict_renames` says (`rename_questions`' docs), when the change both adds
  and drops one of that kind; an answer with a schema names none on SQLite
  (owner's decision: drizzle-kit has no counterpart, and an error lets the
  user see the mistake). `DiffOptions::strict_renames`' docs say an answer
  "unsupported for the dialect" is skipped; this is where the two docs
  disagree, and the implementation follows `rename_questions`.
- Column order is not compared.

## The gap check

`pnpm exec tsx scripts/schemata-gaps.ts --jobs 4`, on 21 functions of the
SQLite push and migrate paths. Tests that fail with no mutant active judge
nothing (the 21 behind the bugs above), nor do random-seed tests.

338 mutants: 200 killed, 48 gaps, 15 not infected, 75 not reached.

The 48 gaps, by what the oracles do not see:

| Class | Gaps | Where | What the mutant changes |
|---|---|---|---|
| How a change is applied | 29 | `collect_tables_to_recreate` (12), `apply_sqlite_column_rename` (11), `apply_sqlite_table_rename` (5), `append_drop_table_stmts` (1) | The statements, not the end state: a table rebuilt where `ALTER TABLE` suffices, an index dropped and created again. Probe: with mutant 130387796951054, "drop a column and add one like it" migrates with a rebuild instead of `ALTER TABLE ADD` and `DROP COLUMN`. The unmutated code also rebuilds a table to rename a unique column. |
| `Plan::warnings` | 8 | `compute_migration_with_inference` | The warnings for a NOT NULL column without a default, and for stored generated columns. |
| Only the error message | 4 | `apply_sqlite_rename_hints` | The check of an answer's names (`!name.trim().is_empty()`, `from == to`): without it, the check that the answer matches the snapshots rejects the same answers, with another message. |
| Foreign-key violations already in the database | 3 | `push_with` (1), `Migration::sqlite_execution` (1), `migrate_inner` (1) | `PRAGMA foreign_key_check` runs, or enforcement is suspended, when the change rebuilds nothing. Visible only when rows already break a declared key, which the grammar does not make. |
| Outside the grammar | 3 | `compute_migration_with_inference` | Views, and the statements of inferred renames (inference is off in `diff_with`). |
| Release of a finished statement | 1 | `migrate_inner` | `drop(statement)` of a statement whose rows were all read. |

The rename answers that cannot be applied, and the affinity of generated
columns, were gaps (10) until the grammar took them in; that is how bug 2
turned up.

Decisions on these (Daiji Yamashita, 2026-12-10), written into the laws'
limits: how a change is applied is not observed, only the state it leaves;
`Plan.warnings` are not observed; whether a change that rebuilds nothing
must check foreign-key violations already in the database is left undecided.

### After views and the four fixes (2026-12-10, evening)

`scripts/schemata-gaps.ts --cpu 0.5`, 25 functions (the query oracle's and
`core::helpers::table_columns` added): 385 mutants, 236 killed, 51 gaps, 17
not infected, 81 not reached, in 116 s. No test fails with no mutant active
(35 did before the fixes, and hid the kills of 5 mutants of
`collect_tables_to_recreate` and `apply_sqlite_table_rename`; all 5 are
killed again).

The new code's gaps:

| Mutant | Function | Why it survives |
|---|---|---|
| 19434103832597 | `data_loss` (`name != table.1` to `==`) | A dropped table is never renamed, so its `table_before` names the same table either way: the comparison decides nothing there. |
| 19434103832579 | `data_loss` (a hint's schema) | SQLite has no schemas; the grammar makes none. |
| 19434103832585 | `data_loss` (`&&` to `\|\|` in the table hint) | The hint must still turn a drop and a create into a rename; with one answer per history, no other table qualifies. |
| 47077303255043, 47077303255045 | `sqlite::helpers::returning` (every target as every column) | The query oracle's tuple is every column in the declared order, so writing it as every column changes nothing. A tuple of some columns is outside the grammar. |

`plan_views` carries no `#[mutate]`; its fix is checked by the oracles'
view histories and the unit test, not by mutants.

After the query oracle took in the select shapes: 385 mutants, 243 killed,
47 gaps, 16 not infected, 79 not reached. The 7 more killed are 5 of
`core::sql::write_select_columns` (the expansion of `SELECT` over joins and
aliases: 2 not reached, 1 not infected and 2 gaps before; all of the
function's mutants are now killed) and the 2 of `sqlite::helpers::returning`
above (the partial tuple). What remains of the expansion is
`core::sql::ends_select_head`: 4 not reached (PostgreSQL's `SELECT DISTINCT
ON (...)`, which the SQLite oracle cannot reach) and 2 gaps.

With the query oracle on PostgreSQL in the gap check (`DRIZZLE_ORACLE_PG_URL`
set; 382 mutants, `sqlite::helpers::returning` now `core::helpers::returning`):
241 killed, 50 gaps, 16 not infected, 75 not reached, in 118 s. Of
`ends_select_head`'s 4 mutants of `DISTINCT ON`, 1 is killed and 3 are
reached and survive: 2 would need a select head that ends in another
parenthesis (`SELECT COUNT(..) FROM`), which the grammar does not make, and
`is_some_and` to `is_none_or` differs only for unbalanced parentheses. Its 2
other gaps are a check made twice: `write_select_columns` checks again that
`FROM` follows, so dropping the early `return false` changes nothing. The
gaps stay open: one of the two checks could go (no change made here).

Two faults of the gap check turned up on the way: a function that lost
`#[mutate]` kept its mutants in the table, counted as not reached on every
run (its file is now dropped when its key is no longer in the sources), and
the judging pattern named the properties `drizzle-(push|migrate|query)-`, so
the PostgreSQL oracle (`drizzle-pg-query-`) ran but judged nothing.

## Against drizzle-rs's own tests

`scripts/upstream-gaps.ts` runs the same build's mutants (364, after the
query oracle added `returning`) on `cargo test --workspace --exclude
bench-runner --features "rusqlite,uuid,schemata"`, and compares what each side
kills. The oracle side is the gap check's run of all tests.

| | upstream tests kill | upstream tests miss |
|---|---|---|
| oracles kill | 174 | 41 |
| oracles: gap | 24 | 28 |
| oracles: not reached or not infected | 44 | 53 |

The 68 that only the upstream tests kill, by why the oracles miss them:

| Why | Mutants | Where (the upstream test that kills) |
|---|---|---|
| A shape the grammar has, yet the mutant survives | 14 | `collect_tables_to_recreate` (9), `compute_migration_with_inference` (5): a column added with a non-constant default (`new_column_with_non_constant_default_rebuilds_the_table`), or a unique, primary-key or generated column added to a table (`sqlite_column_alterations`) |
| Rebuild data plans (typed data for a rebuild) | 17 | `apply_rebuild_data_plan` (14), `require_affinities` (3) |
| Views | 13 | `apply_sqlite_rename_hints` (11), `compute_migration_with_inference` (2) |
| `SELECT *` over joins, derived tables and set operations | 7 | `core::sql` (the query oracle covers `RETURNING` only) |
| A partial index's predicate changes | 5 | `append_index_stmts` |
| STRICT tables, and a rebuild after an inferred table rename | 4 | `collect_tables_to_recreate` |
| Inferred renames (off in `diff_with`) | 3 | `compute_migration_with_inference` |
| Execution edges: unbalanced `foreign_keys` pragmas, an unsupported executor | 2 | `Migration::sqlite_execution` |
| Not observed by decision: the statements, `Plan.warnings` | 3 | `apply_sqlite_column_rename` (2, the SQL `push_explain` shows), `compute_migration_with_inference` (1) |

The first row, looked into (2026-12-10):

- 5 were a hole in the constructed histories. Adding only a column with a
  non-constant default to a table with rows must rebuild the table (SQLite's
  `ADD COLUMN` refuses it); with these mutants push and migrate fail with
  "Cannot add a column with non-constant default". The constructed history
  that adds such a column also changed another column's default, which
  rebuilds the table anyway and hid it. A history that adds only the column
  (`a column with a non-constant default, added alone`) now kills all 5, by
  convergence; the tests that fail with no mutant active stay 31.
- 4 rebuild a table where `ADD COLUMN` suffices (a unique, primary-key or
  generated condition reversed, or a column without a default): the end state
  is the same, so they are how a change is applied. A unique or primary-key
  column is no case of its own for a user of the macros: `#[SQLiteTable]`
  (and the harness) puts the key in its own entity, not on the column, and
  that entity rebuilds the table.
- 5 are the conditions of the warning for a NOT NULL column without a
  default (`compute_migration_with_inference`): `Plan.warnings`, not
  observed.

One mutant (75694821801987, `while !pending.is_empty()` to `while
pending.is_empty()` in `append_drop_table_stmts`) loops pushing a warning when
no table is dropped. The oracles stop it by the work budget; the upstream tests
set none, and with no memory cap it took the host's memory and swap within the
time limit. `upstream-gaps.ts` runs each test binary under a memory cap, and
reports it as `killed (memory)`.

## Measurement fixes made on the way

- The target schema was a new database made by the code under test, so a
  mutant that changes both sides the same way (mutant 49289413984271 drops
  every index) passed. The oracles now also compare the structure of the
  schema (tables, NOT NULL, generation, unique constraints, indexes, foreign
  keys) with the model's.
- With `--bail=1`, vitest can stop a run before its JSON report records the
  failure that stopped it: the rest is `pending`, nothing has failed, and
  `success` is true. The gap check read such runs (3 / 220) as gaps; it now
  runs them again without `--bail`.

### On `@tanstack/oracles` 0.0.7 (2026-12-12)

From 0.0.1: the same 2279 tests pass, and the gap check gives the same
result (382 mutants: 241 killed, 50 gaps, 16 not infected, 75 not reached).
Every calibration now names the difference it must be rejected for
(`difference`), not only the law, since each law here judges several. The
query oracle opens with its contract, as the rule `oracle/law-block` of the
next release asks; that rule has not been run here yet.

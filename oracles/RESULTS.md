# Results (2026-12-10)

Commit under test: the parent of the commit that adds this file. The
production code differs from upstream only by `#[cfg_attr(feature =
"schemata", ..)]` attributes, which do nothing without the feature. SQLite
3.53 (bundled by rusqlite 0.40).

## The oracles

| Oracle | Law | Result | Generated histories that break it (seed 20261211) |
|---|---|---|---|
| push | push converges | **fails** | 18 / 1000 (1.8%) |
| push | push keeps the data | **fails** (the same histories) | |
| push | a failed push changes nothing | **fails** | 82 / 1000 (8.2%) |
| push | push restores foreign-key enforcement | passes | 0 / 1000 |
| migrate | a migration converges | passes | 0 / 1000 |
| migrate | a migration keeps the data and names what it drops | passes | 0 / 1000 |
| migrate | a failed migration changes nothing | passes | 0 / 1000 |
| migrate | migrate restores foreign-key enforcement | passes | 0 / 1000 |

The push failures, 100 / 1000 (10.0%) in all, are all one class of bug
(below). Rerun: `pnpm test` (the oracles), `pnpm exec tsx scripts/measure.ts
1000 20261211 <push|migrate>` (the shares).

### The class of bug behind the failing push laws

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

Share: 162 / 1000 generated histories rename a table and drop one of its
columns; 100 of them break a law. The other 62 are expected to fail for
another reason (an affinity change, a broken constraint), and the oracle
compares only the kind of an error, not its message.

Constructed histories that show it: "rename a table and drop one of its
columns with values" (a failed push changes nothing: expected `refused: data
loss`) and "rename a table and drop one of its columns whose values are all
NULL" (push converges and push keeps the data: expected `ok`).

Probe: `probes/run.sh probes/rename-drop.jsonl` prints

```text
push: {'a': ['x', 'y']} -> {'c': ['y']}, renames [['a', 'c']], rows {'a': [{'id': 1, 'x': 1, 'y': 'b'}]}: error: Rusqlite error: no such table: c
push: {'a': ['x', 'y']} -> {'c': ['y']}, renames [['a', 'c']], rows {'a': [{'id': 1, 'x': None, 'y': 'b'}]}: error: Rusqlite error: no such table: c
push: {'a': ['x', 'y']} -> {'a': ['y']}, renames [], rows {'a': [{'id': 1, 'x': 1, 'y': 'b'}]}: refused: data loss
migrate: {'a': ['x', 'y']} -> {'c': ['y']}, renames [['a', 'c']], rows {'a': [{'id': 1, 'x': 1, 'y': 'b'}]}: ok
```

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
- Column order is not compared.

## The gap check

`pnpm exec tsx scripts/schemata-gaps.ts --jobs 4`, on 21 functions of the
SQLite push and migrate paths. Tests that fail with no mutant active judge
nothing (the six push tests behind the bug above), nor do random-seed tests.

338 mutants: 167 killed, 53 gaps, 29 not infected, 89 not reached.

The 53 gaps, by what the oracles do not see:

| Class | Gaps | Where | What the mutant changes |
|---|---|---|---|
| How a change is applied | 29 | `collect_tables_to_recreate` (12), `apply_sqlite_column_rename` (11), `apply_sqlite_table_rename` (5), `append_drop_table_stmts` (1) | The statements, not the end state: a table rebuilt where `ALTER TABLE` suffices, an index dropped and created again. Probe: with mutant 130387796951054, "drop a column and add one like it" migrates with a rebuild instead of `ALTER TABLE ADD` and `DROP COLUMN`. The unmutated code also rebuilds a table to rename a unique column. |
| Foreign-key violations already in the database | 3 | `push_with` (1), `Migration::sqlite_execution` (1), `migrate_inner` (1) | `PRAGMA foreign_key_check` runs, or enforcement is suspended, when the change rebuilds nothing. Visible only when rows already break a declared key, which the grammar does not make. |
| `Plan::warnings` | 8 | `compute_migration_with_inference` | The warnings for a NOT NULL column without a default, and for stored generated columns. No oracle reads warnings. |
| Outside the grammar | 11 | `apply_sqlite_rename_hints` (8), `compute_migration_with_inference` (3) | Hint kinds that SQLite rejects (schema, enum, index, constraint), hints that match no table or column, views, and the statements of inferred renames (inference is off in `diff_with`). |
| Type changes of generated columns | 1 | `changed_affinities` | The affinity check for a column generated on either side. The grammar keeps such a column's type. |
| Release of a finished statement | 1 | `migrate_inner` | `drop(statement)` of a statement whose rows were all read. |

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

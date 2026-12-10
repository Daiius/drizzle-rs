# Oracles for `push`

Oracles ([`@tanstack/oracles`](https://www.npmjs.com/package/@tanstack/oracles))
for what `Drizzle::push`, and a generated migration applied with
`Drizzle::migrate`, leave in a SQLite database that already holds a schema and
rows. The laws are in [`src/push.oracle.test.ts`](src/push.oracle.test.ts) and
[`src/migrate.oracle.test.ts`](src/migrate.oracle.test.ts); the model and the
history grammar in [`src/pushModel.ts`](src/pushModel.ts), the histories they
share in [`src/histories.ts`](src/histories.ts). Results:
[RESULTS.md](RESULTS.md).

The laws and the model are TypeScript; the code they judge is drizzle itself.
[`harness/`](harness/src/main.rs) is a Rust program that runs one history per
request (one JSON line in, one out): it makes `prev` in a new database (by
push, or by the migration `diff` generates), inserts rows, applies `cur` (by
push, or by the migration `diff_with` generates from `prev`) twice, and reads
the schema and rows back with SQLite's own catalog.

## Running

```sh
pnpm install
pnpm harness   # cargo build of harness/, with the postgres feature
docker compose up -d postgres   # in the repository root, for the PostgreSQL query oracle
DRIZZLE_ORACLE_PG_URL=<a postgres:// URI of the database drizzle_oracle> pnpm test
```

The compose file's user and password are in `docker-compose.yml`.

`src/pgQuery.oracle.test.ts`, the query oracle on PostgreSQL, needs a
database of its own (`CREATE DATABASE drizzle_oracle` once); each harness
process works in a schema `oracle_<pid>` there. Without
`DRIZZLE_ORACLE_PG_URL` its tests fail with `no PostgreSQL`: they are not
skipped. The gap check takes it in when the variable is set.

- `pnpm exec tsx scripts/measure.ts <count> [seed] [push|migrate]`: the share
  of generated histories that break a law, by the kind of break;
  `scripts/measure-query.ts <count> [seed] [sqlite|postgres]` for the query
  oracle.
- `probes/run.sh probes/<file>.jsonl`: the probes of the bugs in RESULTS.md
  (`rename-drop`, `unapplied-answer`); `probes/pg` for PostgreSQL.
- `pnpm exec tsx scripts/schemata-gaps.ts [--jobs 4]`: the gap check for the
  Rust code. It builds the harness with the `schemata` feature of `drizzle`
  (and of `drizzle-migrations`), which compiles every mutant of the SQLite push
  path into one build ([`schemata/`](schemata/src/lib.rs),
  [`schemata-macro/`](schemata-macro/src/lib.rs)), and runs the oracles once
  per mutant. Tests that fail with no mutant active are found first and left
  out; random-seed tests do not judge. The report goes to
  `harness/target/schemata-build/runs/`.

The `schemata` feature only adds `#[cfg_attr(feature = "schemata", ..)]` to the
owned functions; without it, nothing in the crates changes.

How to bring the same setup to another Rust repository: [ADOPTING.md](ADOPTING.md).

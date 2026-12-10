# PostgreSQL probe

Runs the push cases of RESULTS.md ("PostgreSQL") against the PostgreSQL that
`PG_URL` names (a `postgres://` connection URI). Each case drops and creates
the `public` schema of that database, so give it a database of its own.

    PG_URL="$URL_OF_A_SCRATCH_DATABASE" cargo run --release

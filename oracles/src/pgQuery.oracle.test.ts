// The query oracle on PostgreSQL (see ./queryOracle.ts), on the database
// DRIZZLE_ORACLE_PG_URL names. Without it every test fails with the harness's
// `no PostgreSQL` setup error: it is not skipped. The harness gives each of
// its processes a schema of its own.
import { afterAll } from 'vitest'
import { close } from './harness'
import { defineQueryOracle } from './queryOracle'

afterAll(close)

defineQueryOracle('postgres')

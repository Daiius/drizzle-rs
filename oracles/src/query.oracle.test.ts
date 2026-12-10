// The query oracle on SQLite (see ./queryOracle.ts).
import { afterAll } from 'vitest'
import { close } from './harness'
import { defineQueryOracle } from './queryOracle'

afterAll(close)

defineQueryOracle('sqlite')

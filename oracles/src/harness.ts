// The bridge to the Rust harness (`oracles/harness`): one process per oracle
// file, one JSON line per request, answered in order.
//
// The harness runs drizzle itself; this module only carries requests. Build
// the harness first (`pnpm harness`).

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import path from 'node:path'
import type { Plan, Row } from './pushModel'

/** A table as SQLite's catalog gives it: columns by name, foreign keys, and indexes but the primary key's (named only when made by `CREATE INDEX`). */
export interface CatalogTable {
  readonly columns: Readonly<
    Record<string, { type: string; notNull: boolean; default: string | null; pk: boolean; generated: 'stored' | 'virtual' | null }>
  >
  readonly fks: ReadonlyArray<{ table: string; from: string; to: string | null; onDelete: string }>
  readonly indexes: ReadonlyArray<{ name: string | null; unique: boolean; origin: string; columns: ReadonlyArray<string> }>
}
export type Catalog = Readonly<Record<string, CatalogTable>>

export interface Answer {
  /** `ok`, or why the starting database could not be made. */
  readonly setup: string
  /** `ok`, `refused: data loss`, `refused: affinity`, `error: <message>` or `panic: <message>`. */
  readonly result?: string
  /** Whether drizzle's connection enforced foreign keys just before the change, and just after. */
  readonly fkBefore?: boolean
  readonly fkAfter?: boolean
  /** The schema after the change. */
  readonly schema?: Catalog
  /** Every row of every table after the change, ordered by id. */
  readonly rows?: Readonly<Record<string, ReadonlyArray<Row>>>
  /** Every view after the change: its rows ordered by id, or `error: <message>` when reading it fails. */
  readonly views?: Readonly<Record<string, ReadonlyArray<Row> | string>>
  /** The same change once more: its result, the migrations it applied (migrate), and whether it changed the schema (`PRAGMA schema_version`). */
  readonly again?: { readonly result: string; readonly applied?: ReadonlyArray<string> | 'up to date' | null; readonly schemaChanged: boolean } | null
  /** The schema of a new database made from `prev`, and from `cur` (or the result when that failed). */
  readonly createdPrev?: Catalog | string
  readonly createdCur?: Catalog | string
  /** migrate only: the migrations the change applied (`up to date` for `MigrateOutcome::UpToDate`), the generated plan's `data_loss` (`[table, column]`), and the tracking table's rows. */
  readonly applied?: ReadonlyArray<string> | 'up to date' | null
  readonly dataLoss?: ReadonlyArray<readonly [string, string | null]> | null
  readonly tracking?: ReadonlyArray<{ name: string | null; applied: boolean }>
  /** migrate only: the generated statements, for diagnosis (no oracle compares them). */
  readonly sql?: ReadonlyArray<string> | null
  /** When the bridge sent the request and read the answer (milliseconds since the epoch). */
  readonly sentAt?: number
  readonly answeredAt?: number
  /** A schemata build only: a request passed its work budget. */
  readonly budget?: true
}

/**
 * A catalog with every declared type of TEXT affinity spelled `text`
 * (sqlite.org/datatype3.html, 3.1: a type containing "CHAR", "CLOB" or "TEXT"
 * has TEXT affinity, rule 2). The law counts them as one type.
 */
export const textAsOne = (c: Catalog | string | undefined) =>
  typeof c !== 'object'
    ? c
    : Object.fromEntries(
        Object.entries(c).map(([t, table]) => [
          t,
          {
            ...table,
            columns: Object.fromEntries(
              Object.entries(table.columns).map(([n, col]) => [
                n,
                /char|clob|text/.test(col.type) && !col.type.includes('int') ? { ...col, type: 'text' } : col,
              ]),
            ),
          },
        ]),
      )

const BINARY = process.env.DRIZZLE_ORACLE_HARNESS ?? path.resolve(
  import.meta.dirname,
  '../harness/target/debug/drizzle-oracle-harness',
)

/**
 * A schemata build only: the mutant to activate and where to append the
 * record, read from the JSON file `SCHEMATA_CONTROL` names (`{ active?,
 * record? }`) each time a harness starts. The gap check keeps vitest running
 * and switches mutants by rewriting the file between runs; environment
 * variables of the same names, fixed when vitest starts, cannot do that.
 */
function control(): Record<string, string> {
  const file = process.env.SCHEMATA_CONTROL
  if (!file) return {}
  const c = JSON.parse(readFileSync(file, 'utf8')) as { active?: string; record?: string }
  return {
    ...(c.active ? { SCHEMATA_ACTIVE: c.active } : {}),
    ...(c.record ? { SCHEMATA_RECORD: c.record } : {}),
  }
}

/** Bounds one request, so a harness that stops answering fails the history. */
const REQUEST_MS = 60_000

let child: ChildProcessWithoutNullStreams | undefined
let waiting: Array<(line: string) => void> = []

function harness(): ChildProcessWithoutNullStreams {
  if (child) return child
  if (!existsSync(BINARY)) throw new Error(`build the harness first: ${BINARY} is missing (pnpm harness)`)
  const started = spawn(BINARY, [], { env: { ...process.env, ...control() }, stdio: ['pipe', 'pipe', 'pipe'] })
  createInterface({ input: started.stdout }).on('line', (line) => waiting.shift()?.(line))
  // A panic in push prints to stderr and the harness records it as the
  // result; keep stderr out of the test output.
  started.stderr.resume()
  started.on('exit', (code) => {
    const pending = waiting
    waiting = []
    for (const answer of pending) answer(JSON.stringify({ setup: `harness exited with ${code}` }))
    child = undefined
  })
  child = started
  return started
}

export function run(plan: Plan): Promise<Answer> {
  return send<Answer>(plan)
}

/** Sends one request of any kind and returns the harness's answer, with the times it was sent and answered. */
export function send<A extends object>(request: unknown): Promise<A & { setup?: string; sentAt?: number; answeredAt?: number }> {
  const proc = harness()
  const sentAt = Date.now()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve({ setup: `no answer within ${REQUEST_MS} ms` } as A & { setup: string })
      proc.kill('SIGKILL')
    }, REQUEST_MS)
    waiting.push((line) => {
      clearTimeout(timer)
      resolve({ ...(JSON.parse(line) as A), sentAt, answeredAt: Date.now() })
    })
    proc.stdin.write(`${JSON.stringify(request)}\n`)
  })
}

// Under vitest with a schemata record asked for, the harness appends the
// sites each test reached under the test's name, so the gap check runs a
// mutant only on the tests that reached it.
if (process.env.VITEST && (process.env.SCHEMATA_RECORD || process.env.SCHEMATA_CONTROL)) {
  const { afterEach } = await import('vitest')
  afterEach(async (context) => {
    // vitest's -t matches the names joined by spaces; vitest 4's fullName
    // starts with the file's path, which -t does not see.
    if (child)
      await send({
        op: 'schemata-take',
        test: context.task.fullName.split(' > ').slice(1).join(' '),
        file: path.relative(path.resolve(import.meta.dirname, '..'), context.task.file.filepath),
      })
  })
}

export function close(): Promise<void> {
  const proc = child
  if (!proc) return Promise.resolve()
  return new Promise((resolve) => {
    proc.on('exit', () => resolve())
    proc.stdin.end()
  })
}

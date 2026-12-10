// Measures the share of generated histories of the query oracle whose rows
// are not read by column name, by statement and target. Not an oracle.
//
//   pnpm exec tsx scripts/measure-query.ts <count> [seed] [sqlite|postgres]
//
// postgres needs DRIZZLE_ORACLE_PG_URL, as the oracle does.

import fc from 'fast-check'
import { close, send } from '../src/harness'
import { canonicalRows, historyArbOf, model, resolveOf, type Dialect, type Item, type ReadRow } from '../src/queryModel'

const [countArg = '1000', seedArg = '20261211', dialectArg = 'sqlite'] = process.argv.slice(2)
const dialect = dialectArg as Dialect
const resolve = resolveOf(dialect)
const histories = fc.sample(historyArbOf(dialect), { numRuns: Number(countArg), seed: Number(seedArg) })
const tidy = (rows: ReadonlyArray<ReadRow> | null | undefined) => (rows ? JSON.stringify(canonicalRows(rows)) : String(rows))

const total = new Map<string, number>()
const broken = new Map<string, number>()
const how = new Map<string, number>()
let all = 0
for (const h of histories) {
  const plan = resolve(h)
  const e = model(plan)
  const a = await send<{ result?: string; rows?: ReadRow[] | null; stored?: Item[] }>(plan)
  const declared = plan.order.every((c, i) => c === ['id', 'a', 'b', 'n', 'm'][i])
  const kind = plan.shape === 'plain' ? plan.statement.kind : `select ${plan.shape}`
  const key = `${kind} through ${plan.target}${declared ? ' (declared order)' : ''}`
  total.set(key, (total.get(key) ?? 0) + 1)
  const b =
    a.result !== 'ok' ? 'an error' : tidy(a.rows) !== tidy(e.read) ? 'wrong values, no error' : tidy(a.stored) !== tidy(e.stored) ? 'the table' : null
  if (!b) continue
  all++
  broken.set(key, (broken.get(key) ?? 0) + 1)
  how.set(b, (how.get(b) ?? 0) + 1)
}
await close()
const pct = (n: number, d = histories.length) => `${n}/${d} (${((100 * n) / d).toFixed(1)}%)`
console.log(`histories breaking the law: ${pct(all)}`)
for (const [b, n] of [...how].sort((x, y) => y[1] - x[1])) console.log(`  ${pct(n)}  ${b}`)
for (const [k, n] of [...total].sort()) console.log(`  ${k}: ${pct(broken.get(k) ?? 0, n)}`)

// Measures the share of generated histories that break each push law, by the
// kind of break. Not an oracle: it samples the oracles' own grammar and
// model, runs the harness, and counts.
//
//   pnpm exec tsx scripts/measure.ts <count> [seed]

import fc from 'fast-check'
import { close, run, textAsOne, type Answer } from '../src/harness'
import { historyArb, model, resolve, type Expected } from '../src/pushModel'

const [countArg = '1000', seedArg = '20261211'] = process.argv.slice(2)
const histories = fc.sample(historyArb, { numRuns: Number(countArg), seed: Number(seedArg) })

/** JSON with object keys in a fixed order, so that two equal values print the same. */
const canon = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)))
      : x,
  )
const kind = (r: string | undefined) => (r?.startsWith('error: ') ? 'error' : r)

/** The law a history breaks and how, or null. Events name the history's shape. */
const breakOf = (a: Answer, e: Expected): string | null => {
  if (a.setup !== 'ok') return `setup: ${a.setup}`
  const shape = e.events.filter((v) => !v.startsWith('fails')).join(', ')
  if (e.allowed[0] === 'ok') {
    if (a.result !== 'ok') return `converges: result ${a.result?.slice(0, 60)} (${shape})`
    if (canon(textAsOne(a.schema)) !== canon(textAsOne(a.createdCur))) return `converges: schema (${shape})`
    if (a.again?.result !== 'ok' || a.again.schemaChanged) return `converges: second push (${shape})`
    if (canon(a.rows) !== canon(e.rows)) return `keeps the data: rows (${shape})`
    return null
  }
  if (!(e.allowed as ReadonlyArray<string>).includes(kind(a.result) ?? '')) return `failure: expected ${e.allowed.join(' or ')}, got ${a.result?.slice(0, 40)} (${shape})`
  if (canon(a.schema) !== canon(a.createdPrev)) return `failure: schema changed (${shape})`
  if (canon(a.rows) !== canon(e.rows)) return `failure: rows changed (${shape})`
  return null
}

const classes = new Map<string, number>()
let broken = 0
const ruleClasses = new Map<string, number>()
for (const h of histories) {
  const plan = resolve(h)
  const e = model(plan)
  const b = breakOf(await run(plan), e)
  if (!b) continue
  broken++
  classes.set(b, (classes.get(b) ?? 0) + 1)
  const rule = e.events.includes('drop a column whose values are all NULL') ? 'drops a column whose values are all NULL' : 'other'
  ruleClasses.set(rule, (ruleClasses.get(rule) ?? 0) + 1)
}
await close()
const pct = (n: number) => `${n}/${histories.length} (${((100 * n) / histories.length).toFixed(1)}%)`
console.log(`push: histories breaking a law: ${pct(broken)}`)
for (const [c, n] of [...ruleClasses].sort((a, b) => b[1] - a[1])) console.log(`  by rule: ${pct(n)}  ${c}`)
for (const [c, n] of [...classes].sort((a, b) => b[1] - a[1]).slice(0, 12)) console.log(`  ${pct(n)}  ${c}`)

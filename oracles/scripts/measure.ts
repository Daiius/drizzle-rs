// Measures the share of generated histories that break each law, by the kind
// of break, for push or migrate. Not an oracle: it samples the oracles' own
// grammar and model, runs the harness, and counts.
//
//   pnpm exec tsx scripts/measure.ts <count> [seed] [push|migrate]

import fc from 'fast-check'
import { close, run, textAsOne, type Answer } from '../src/harness'
import { catalogStructure, historyArb, model, normalizeNow, resolve, structureOf, type Expected, type Plan } from '../src/pushModel'

const [countArg = '1000', seedArg = '20261211', opArg = 'push'] = process.argv.slice(2)
const op = opArg === 'migrate' ? 'migrate' : 'push'
const histories = fc.sample(historyArb, { numRuns: Number(countArg), seed: Number(seedArg) })

/** JSON with object keys in a fixed order, so that two equal values print the same. */
const canon = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)))
      : x,
  )
const kind = (r: string | undefined) => (r?.startsWith('error: ') ? 'error' : r?.startsWith('refused: rename answer: ') ? 'refused: rename answer' : r)
const sorted = (l: Answer['dataLoss']) => (l ? [...l].sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y))) : l)

/** The law a history breaks and how, or null. */
const breakOf = (a: Answer, e: Expected, plan: Plan): string | null => {
  if (a.setup !== 'ok') return `setup: ${a.setup}`
  if (a.fkBefore !== plan.fkOn || a.fkAfter !== plan.fkOn) return 'restores foreign keys'
  const rows = normalizeNow(a.rows, a.sentAt ?? 0, a.answeredAt ?? 0)
  if (e.allowed[0] === 'ok') {
    if (a.result !== 'ok') return `converges: result ${a.result?.slice(0, 60)}`
    if (canon(catalogStructure(a.schema)) !== canon(structureOf(plan.cur))) return 'converges: structure'
    if (canon(textAsOne(a.schema)) !== canon(textAsOne(a.createdCur))) return 'converges: schema'
    if (a.again?.result !== 'ok' || a.again.schemaChanged || (op === 'migrate' && a.again.applied !== 'up to date')) return 'converges: second run'
    if (canon(rows) !== canon(e.rows)) return 'keeps the data: rows'
    if (op === 'migrate' && canon(sorted(a.dataLoss)) !== canon(e.dataLoss)) return 'keeps the data: data_loss'
    return null
  }
  if (!(e.allowed as ReadonlyArray<string>).includes(kind(a.result) ?? '')) return `failure: expected ${e.allowed.join(' or ')}, got ${a.result?.slice(0, 60)}`
  if (canon(a.schema) !== canon(a.createdPrev) || canon(catalogStructure(a.schema)) !== canon(structureOf(plan.prev))) return 'failure: schema changed'
  if (canon(a.rows) !== canon(e.rows)) return 'failure: rows changed'
  if (op === 'migrate' && canon(a.tracking) !== canon([{ name: '0000_prev', applied: true }])) return 'failure: tracking'
  return null
}

/**
 * The rules a history meets: a column dropped from a renamed table, a rename
 * answer that cannot be applied (not strictly), both, or neither.
 */
const ruleOf = (plan: Plan, e: Expected) => {
  const renamed = new Set(plan.renames.tables.map(([, to]) => to))
  const drop = e.dataLoss.some(([t, c]) => c !== null && renamed.has(t))
  const skip = plan.renames.extra.length > 0 && !plan.strict
  return drop && skip ? 'both' : drop ? 'renames a table and drops one of its columns' : skip ? 'answers a rename that cannot be applied' : 'other'
}

const classes = new Map<string, number>()
const rules = new Map<string, number>()
const meets = new Map<string, number>()
let broken = 0
for (const h of histories) {
  const plan = resolve(h, op)
  const e = model(plan)
  meets.set(ruleOf(plan, e), (meets.get(ruleOf(plan, e)) ?? 0) + 1)
  const b = breakOf(await run(plan), e, plan)
  if (!b) continue
  broken++
  classes.set(b, (classes.get(b) ?? 0) + 1)
  const rule = ruleOf(plan, e)
  rules.set(rule, (rules.get(rule) ?? 0) + 1)
}
await close()
const pct = (n: number) => `${n}/${histories.length} (${((100 * n) / histories.length).toFixed(1)}%)`
console.log(`${op}: histories breaking a law: ${pct(broken)}`)
for (const [c, n] of [...meets].sort((a, b) => b[1] - a[1])) console.log(`  meet the rule: ${pct(n)}  ${c}`)
for (const [c, n] of [...rules].sort((a, b) => b[1] - a[1])) console.log(`  by rule: ${pct(n)}  ${c}`)
for (const [c, n] of [...classes].sort((a, b) => b[1] - a[1]).slice(0, 12)) console.log(`  ${pct(n)}  ${c}`)

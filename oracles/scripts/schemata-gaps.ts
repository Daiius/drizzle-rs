// The gap check for the Rust code the push oracles own: mutant schemata.
//
// Builds the harness with every mutant of the SQLite push path
// compiled in, runs the oracles once with none active (recording the sites
// each history reached, and whether a mutant would have changed the value
// there), then once per reached mutant, and reports which law killed it.
//
//   pnpm exec tsx scripts/schemata-gaps.ts [--cpu 0.5 | --jobs N] [--only <id,id>] [--spawned] [--all-tests]
//
// A mutant runs only on the tests whose histories infected its site in the
// baseline; `--all-tests` runs every judging test, to compare.
//
// The mutant runs go to `jobs` vitest instances kept running (vitest/node),
// each with a control file naming the mutant its harnesses activate (see
// src/harness.ts): a run costs the tests, not vitest's start and transform.
// `--spawned` starts vitest anew for each mutant instead, to compare. The
// baselines and a run that a bail cut short are always spawned.
//
// Only the laws that pass with no mutant active judge: a failing law judges
// nothing.

import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, existsSync, writeFileSync, utimesSync, rmSync } from 'node:fs'
import { availableParallelism, setPriority } from 'node:os'
import path from 'node:path'
import { createVitest, type Vitest } from 'vitest/node'

const ROOT = path.resolve(import.meta.dirname, '..')
const TARGET = path.join(ROOT, 'harness/target/schemata-build')
const TABLE = path.join(TARGET, 'table')
const BINARY = path.join(TARGET, 'debug/drizzle-oracle-harness')
/** The query oracle on PostgreSQL joins when DRIZZLE_ORACLE_PG_URL names a database for it. */
const ORACLES = [
  'src/push.oracle.test.ts',
  'src/migrate.oracle.test.ts',
  'src/query.oracle.test.ts',
  ...(process.env.DRIZZLE_ORACLE_PG_URL ? ['src/pgQuery.oracle.test.ts'] : []),
]
/**
 * The judging tests: every push law's fixed-seed and constructed tests,
 * except those that fail with no mutant active (a failing law judges
 * nothing): a first baseline run finds them, and the pattern leaves them out
 * by name. The random-seed tests do not judge: their histories change from
 * run to run, so they can meet a known failure by chance, and a kill that
 * only a random campaign finds does not count anyway.
 */
const ALL = '^drizzle-(?:push|migrate|query|pg-query)-(?!.*random seed)'
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
let PROPERTIES = ALL
const RUN_MS = 10 * 60_000

const arg = (name: string) => {
  const i = process.argv.indexOf(name)
  return i < 0 ? undefined : process.argv[i + 1]
}
// CPU: a run of one oracle file takes about one core and a sixth (the
// harness running SQLite, and vitest's worker), and each vitest instance runs
// one file at a time (maxWorkers 1). So `jobs` files run at once; by default
// as many as half the host's cores hold (`--cpu` sets the share), and the
// whole run is niced so that other work on the host comes first.
const cpuShare = Number(arg('--cpu') ?? 0.5)
const jobs = Number(arg('--jobs') ?? Math.max(1, Math.floor((availableParallelism() * cpuShare) / 1.15)))
setPriority(19)
const only = arg('--only')?.split(',').map(Number)
const spawned = process.argv.includes('--spawned')

interface Mutant {
  id: number
  function: string
  operator: string
  original: string
  replacement: string
}
interface Run {
  passed: boolean
  /** The properties with a failing test. */
  failed: string[]
  /** Full names of the failing tests. */
  failedTests: string[]
  record: { test?: string | null; file?: string | null; sites: Array<[number, boolean, boolean]>; maxHits: number; exceeded: boolean }[]
  seconds: number
  note?: string
}

const out = path.join(TARGET, 'runs', new Date().toISOString().replace(/[:.]/g, '-'))
mkdirSync(out, { recursive: true })

// The macro writes a function's mutants to the table only when it expands,
// and cargo does not expand it again for a crate it finds fresh (one built
// before, with or without this script). So the table is checked against the
// keys in the sources: a source file whose keys are missing is touched and
// built again; a key still missing after that stops the run.
const REPO = path.resolve(ROOT, '..')
const keyed = new Map<string, string>()
const scan = (dir: string) => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (['target', 'node_modules', '.git', 'oracles'].includes(e.name)) continue
    const f = path.join(dir, e.name)
    if (e.isDirectory()) scan(f)
    else if (e.name.endsWith('.rs'))
      for (const m of readFileSync(f, 'utf8').matchAll(/schemata_macro::mutate\("([^"]+)"\)/g)) keyed.set(m[1], f)
  }
}
scan(REPO)
// The macro writes one file per key, `a::b` as `a__b.json`, empty when the
// function has no mutable site.
const tabled = () =>
  new Set((existsSync(TABLE) ? readdirSync(TABLE) : []).map((f) => f.replace(/\.json$/, '').replaceAll('__', '::')))
const buildHarness = () => {
  const build = spawnSync(
    'cargo',
    ['build', '-q', '--features', 'schemata,postgres', '--manifest-path', 'harness/Cargo.toml', '--target-dir', TARGET],
    // No incremental cache: it is as large as the build and is not reused
    // across instrumented builds.
    { cwd: ROOT, env: { ...process.env, SCHEMATA_TABLE_DIR: TABLE, CARGO_INCREMENTAL: '0' }, stdio: 'inherit' },
  )
  if (build.status !== 0) process.exit(2)
}
// A key no longer in the sources (its function lost `#[mutate]`, or was
// renamed) leaves its file in the table: its mutants would count as not
// reached on every run. Its file goes.
for (const key of tabled()) {
  if (!keyed.has(key)) {
    console.log(`schemata: dropping ${key} from the table: no longer in the sources`)
    rmSync(path.join(TABLE, `${key.replaceAll('::', '__')}.json`))
  }
}
console.log('schemata: building the harness with the mutants compiled in')
buildHarness()
const missing = () => [...keyed.keys()].filter((k) => !tabled().has(k))
if (missing().length > 0) {
  const files = new Set(missing().map((k) => keyed.get(k) as string))
  console.log(`schemata: ${missing().length} keys not in the table (their crates were not expanded again); rebuilding ${[...files].map((f) => path.relative(REPO, f)).join(', ')}`)
  const now = new Date()
  for (const f of files) utimesSync(f, now, now)
  buildHarness()
  if (missing().length > 0) {
    console.log(`schemata: keys still not in the table: ${missing().join(', ')}`)
    process.exit(2)
  }
}

const mutants: Mutant[] = readdirSync(TABLE)
  .flatMap((f) => readFileSync(path.join(TABLE, f), 'utf8').split('\n').filter(Boolean))
  .map((l) => JSON.parse(l) as Mutant)
  .sort((a, b) => a.function.localeCompare(b.function) || a.id - b.id)

/** The tests a mutant runs on: a name pattern and the files that hold them. */
interface Tests {
  pattern: string
  files: string[]
}

function runOracles(name: string, env: Record<string, string>, bail = true, tests: Tests = { pattern: PROPERTIES, files: ORACLES }): Promise<Run> {
  const report = path.join(out, `${name}.json`)
  const record = path.join(out, `${name}.record`)
  const started = Date.now()
  return new Promise((resolve) => {
    const child = spawn(
      'pnpm',
      ['exec', 'vitest', 'run', ...tests.files, '-t', tests.pattern, ...(bail ? ['--bail=1'] : []), `--maxWorkers=${Math.min(jobs, tests.files.length)}`, '--reporter=json', `--outputFile=${report}`],
      {
        cwd: ROOT,
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, DRIZZLE_ORACLE_HARNESS: BINARY, ...env, SCHEMATA_RECORD: record },
      },
    )
    let note: string | undefined
    const timer = setTimeout(() => {
      note = 'timeout'
      if (child.pid) process.kill(-child.pid, 'SIGKILL')
    }, RUN_MS)
    child.on('exit', () => {
      clearTimeout(timer)
      const failed = new Set<string>()
      const failedTests: string[] = []
      let passed = false
      let unrun = 0
      if (existsSync(report)) {
        const r = JSON.parse(readFileSync(report, 'utf8')) as {
          success: boolean
          testResults: { assertionResults: { ancestorTitles: string[]; title: string; status: string }[] }[]
        }
        passed = r.success
        for (const f of r.testResults)
          for (const a of f.assertionResults) {
            if (a.status === 'pending') unrun++
            if (a.status === 'failed') {
              failed.add(a.ancestorTitles[0])
              failedTests.push(`${a.ancestorTitles[0]} ${a.title}`)
            }
          }
        // --bail can stop a run before the JSON report records the failure
        // that stopped it: the rest is `pending`, and nothing failed. Such a
        // run judged nothing; the caller runs it again without --bail.
        if (unrun > 0 && failed.size === 0) {
          passed = false
          note ??= 'cancelled'
        }
      }
      const rec = existsSync(record)
        ? readFileSync(record, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Run['record'][number])
        : []
      resolve({ passed, failed: [...failed], failedTests, record: rec, seconds: (Date.now() - started) / 1000, note })
    })
  })
}

console.log(`schemata: ${mutants.length} mutants in ${new Set(mutants.map((m) => m.function)).size} functions; baseline run`)
const first = await runOracles('baseline-all', {}, false)
if (first.failedTests.length > 0) {
  // A test that fails only in the instrumented build is a fault of the
  // instrumentation (a site that panics where the original does not), not of
  // the code: judging without it would hide the sites it reaches.
  const plainBuild = spawnSync('cargo', ['build', '-q', '--features', 'postgres', '--manifest-path', 'harness/Cargo.toml'], { cwd: ROOT, stdio: 'inherit' })
  if (plainBuild.status !== 0) process.exit(2)
  const plain = await runOracles('baseline-plain', { DRIZZLE_ORACLE_HARNESS: path.join(ROOT, 'harness/target/debug/drizzle-oracle-harness') }, false)
  const onlyInstrumented = first.failedTests.filter((t) => !plain.failedTests.includes(t))
  if (onlyInstrumented.length > 0) {
    console.log(`schemata: ${onlyInstrumented.length} tests fail only with the mutants compiled in; fix the instrumentation:`)
    for (const t of onlyInstrumented) console.log(`  ${t}`)
    process.exit(2)
  }
  PROPERTIES = `^(?!(?:${first.failedTests.map(escape).join('|')})$)drizzle-(?:push|migrate|query|pg-query)-(?!.*random seed)`
  console.log(`schemata: ${first.failedTests.length} tests fail with no mutant active and judge nothing:`)
  for (const t of first.failedTests) console.log(`  ${t}`)
}
// The baseline is the first run, without its failing tests: the record is
// per test, so their sites are dropped by name instead of running the rest
// once more.
if (first.note) {
  console.log(`schemata: the baseline run was ${first.note}; nothing judged`)
  process.exit(1)
}
const failing = new Set(first.failedTests)
const base: Run = { ...first, record: first.record.filter((r) => !r.test || !failing.has(r.test)) }
const reached = new Set<number>()
const infected = new Set<number>()
let maxHits = 0
for (const r of base.record) {
  maxHits = Math.max(maxHits, r.maxHits)
  for (const [id, re, inf] of r.sites) {
    if (re) reached.add(id)
    if (inf) infected.add(id)
  }
}
const budget = Math.max(100_000, maxHits * 50)
// Per mutant, the tests whose histories infected its site: with the mutant
// active, a test that never changed the value there runs exactly as with
// none, so it cannot kill it. The record says which test, per test (see
// src/harness.ts); a line with no test (what a harness held when it exited)
// makes every test judge the sites it names.
const testsOf = new Map<number, Map<string, string>>()
let wholeRun = false
for (const r of base.record) {
  for (const [id, , inf] of r.sites) {
    if (!inf) continue
    if (!r.test || !r.file) {
      wholeRun ||= r.sites.length > 0
      continue
    }
    const m = testsOf.get(id) ?? new Map<string, string>()
    m.set(r.test, r.file)
    testsOf.set(id, m)
  }
}
const narrow = !process.argv.includes('--all-tests')
// A pattern that matches no test would make every mutant a gap: each name
// recorded must be one the baseline ran.
const ran = new Set(
  (JSON.parse(readFileSync(path.join(out, 'baseline-all.json'), 'utf8')) as { testResults: { assertionResults: { fullName: string; status: string }[] }[] }).testResults.flatMap((f) =>
    f.assertionResults.filter((a) => a.status === 'passed').map((a) => a.fullName),
  ),
)
const unknown = [...new Set([...testsOf.values()].flatMap((m) => [...m.keys()]))].filter((t) => !ran.has(t))
if (narrow && unknown.length > 0) {
  console.log(`schemata: ${unknown.length} recorded test names are not tests the baseline ran, e.g. ${unknown[0]}`)
  process.exit(2)
}
const testsFor = (id: number): Tests => {
  const m = testsOf.get(id)
  if (!narrow || !m || wholeRun) return { pattern: PROPERTIES, files: ORACLES }
  return { pattern: `^(?:${[...m.keys()].map(escape).join('|')})$`, files: [...new Set(m.values())].sort() }
}

console.log(`schemata: baseline ${first.seconds.toFixed(1)}s, ${reached.size} sites reached, most sites per request ${maxHits}, budget ${budget}`)

type Outcome = { mutant: Mutant; outcome: string; laws: string[]; seconds: number; tests?: string[]; ran?: string[] }
const results: Outcome[] = []
const todo: Mutant[] = []
for (const m of mutants) {
  if (only && !only.includes(m.id)) continue
  if (!reached.has(m.id)) results.push({ mutant: m, outcome: 'not reached', laws: [], seconds: 0 })
  else if (!infected.has(m.id)) results.push({ mutant: m, outcome: 'not infected', laws: [], seconds: 0 })
  else todo.push(m)
}

// --- vitest kept running ---

interface Resident {
  vitest: Vitest
  control: string
  end?: { reason: string; errors: number }
}
const startResident = async (k: number): Promise<Resident> => {
  const control = path.join(out, `control-${k}.json`)
  writeFileSync(control, '{}')
  const r: Resident = { vitest: undefined as unknown as Vitest, control }
  r.vitest = await createVitest(
    'test',
    {
      root: ROOT,
      watch: false,
      bail: 1,
      maxWorkers: 1,
      testNamePattern: PROPERTIES,
      reporters: [{ onTestRunEnd: (_m, errors, reason) => void (r.end = { reason, errors: errors.length }) }],
      env: { DRIZZLE_ORACLE_HARNESS: BINARY, SCHEMATA_CONTROL: control, SCHEMATA_BUDGET: String(budget) },
    },
    {},
  )
  return r
}
const idle: Resident[] = []

/** One mutant run on a vitest kept running, with the same result as `runOracles` with --bail. */
async function runResident(name: string, active: number, tests: Tests): Promise<Run> {
  const r = idle.pop() ?? (await startResident(idle.length))
  const record = path.join(out, `${name}.record`)
  const started = Date.now()
  writeFileSync(r.control, JSON.stringify({ active: String(active), record }))
  r.end = undefined
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<'timeout'>((res) => {
    timer = setTimeout(() => res('timeout'), RUN_MS)
  })
  r.vitest.setGlobalTestNamePattern(tests.pattern)
  const specs = await r.vitest.getRelevantTestSpecifications(tests.files)
  const result = await Promise.race([r.vitest.runTestSpecifications(specs), timeout])
  clearTimeout(timer)
  const seconds = (Date.now() - started) / 1000
  const rec = existsSync(record)
    ? readFileSync(record, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Run['record'][number])
    : []
  if (result === 'timeout') {
    // The instance is stuck in the run: leave it, and start another.
    void r.vitest.close()
    idle.push(await startResident(idle.length + jobs))
    return { passed: false, failed: [], failedTests: [], record: rec, seconds, note: 'timeout' }
  }
  idle.push(r)
  const failed = new Set<string>()
  const failedTests: string[] = []
  // The result holds every module the instance has run, earlier runs' too:
  // read only the files of this run.
  const thisRun = new Set(specs.map((sp) => sp.moduleId))
  for (const m of result.testModules.filter((x) => thisRun.has(x.moduleId))) {
    if (m.state() === 'failed' && [...m.children.allTests()].length === 0) failed.add(`(${path.basename(m.moduleId)} did not load)`)
    for (const t of m.children.allTests('failed')) {
      const [property, ...rest] = t.fullName.split(' > ')
      failed.add(property)
      failedTests.push(`${property} ${rest.join(' > ')}`)
    }
  }
  const end = r.end as { reason: string; errors: number } | undefined
  const passed = end?.reason === 'passed' && failed.size === 0 && end.errors === 0
  // As with --bail spawned: a run the bail cut short with no failure
  // recorded judged nothing; the caller runs it again without the bail.
  const note = !passed && failed.size === 0 && end?.reason === 'interrupted' ? 'cancelled' : undefined
  return { passed, failed: [...failed], failedTests, record: rec, seconds, note }
}

if (!spawned) {
  const t = Date.now()
  for (let k = 0; k < jobs; k++) idle.push(await startResident(k))
  console.log(`schemata: ${jobs} vitest instances started in ${((Date.now() - t) / 1000).toFixed(1)}s`)
}

const mutantPhase = Date.now()
let next = 0
let done = 0
await Promise.all(
  Array.from({ length: jobs }, async () => {
    for (let m = todo[next++]; m; m = todo[next++]) {
      const env = { SCHEMATA_ACTIVE: String(m.id), SCHEMATA_BUDGET: String(budget) }
      const tests = testsFor(m.id)
      let r = spawned ? await runOracles(String(m.id), env, true, tests) : await runResident(String(m.id), m.id, tests)
      if (r.note === 'cancelled') r = await runOracles(`${m.id}-whole`, env, false, tests)
      const exceeded = r.record.some((x) => x.exceeded)
      const outcome =
        r.note === 'timeout' ? 'killed (timeout)' : r.note === 'cancelled' ? 'unjudged (cancelled twice)' : r.passed ? 'gap' : exceeded ? 'killed (budget)' : 'killed'
      results.push({ mutant: m, outcome, laws: r.failed, seconds: r.seconds, tests: r.failedTests, ran: tests.files })
      done++
      console.log(`  [${done}/${todo.length}] ${m.id} ${m.function} ${m.operator}: ${outcome}${r.failed.length ? ` by ${r.failed.join(', ')}` : ''} (${r.seconds.toFixed(0)}s)`)
    }
  }),
)

console.log(`schemata: ${todo.length} mutant runs in ${((Date.now() - mutantPhase) / 1000).toFixed(0)}s (${spawned ? 'spawned' : 'resident'}, jobs ${jobs})`)
results.sort((a, b) => a.mutant.function.localeCompare(b.mutant.function) || a.mutant.id - b.mutant.id)
const count = (o: string) => results.filter((r) => r.outcome.startsWith(o)).length
const summary = [
  `# schemata gap check (${new Date().toISOString()})`,
  '',
  `${results.length} mutants: ${count('killed')} killed, ${count('gap')} gaps, ${count('not infected')} not infected, ${count('not reached')} not reached.`,
  '',
  '| id | function | operator | original | replacement | outcome | laws |',
  '|---|---|---|---|---|---|---|',
  ...results.map(
    (r) =>
      `| ${r.mutant.id} | ${r.mutant.function} | ${r.mutant.operator} | \`${r.mutant.original.replace(/\|/g, '\\|').slice(0, 90)}\` | \`${r.mutant.replacement.replace(/\|/g, '\\|').slice(0, 60)}\` | ${r.outcome} | ${r.laws.join(', ')} |`,
  ),
].join('\n')
writeFileSync(path.join(out, 'summary.md'), `${summary}\n`)
writeFileSync(path.join(out, 'results.json'), JSON.stringify(results, null, 2))
await Promise.all(idle.map((r) => r.vitest.close()))
console.log(summary.split('\n').slice(0, 3).join('\n'))
console.log(`schemata: report ${path.join(out, 'summary.md')}`)
// Keep the newest runs only; a run worth keeping goes elsewhere (for
// example harness/target/schemata-build/reference/).
const KEEP = 5
const runs = readdirSync(path.join(TARGET, 'runs')).sort().reverse()
for (const old of runs.slice(KEEP)) rmSync(path.join(TARGET, 'runs', old), { recursive: true, force: true })
console.log('schemata: done')
process.exit(0)

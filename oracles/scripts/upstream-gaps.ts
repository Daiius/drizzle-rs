// Runs every mutant of the schemata build against drizzle-rs's own tests
// (`cargo test --workspace --exclude bench-runner --features
// "rusqlite,uuid,schemata"`), to compare what they kill with what the oracles
// kill. Not part of the gap check.
//
//   CARGO_PROFILE_TEST_DEBUG=0 CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 \
//   cargo test ... --no-run --message-format=json --target-dir <dir>  (list the binaries in <dir>/binaries.txt)
// Without the variables the workspace's `debug = true` and the incremental
// cache made <dir> about 8.5 GB (each test binary ~250 MB, ~200 MB of it debug
// info); only the exit codes are read here.
//   pnpm exec tsx scripts/upstream-gaps.ts <dir> [oracle results.json] [--cpu 0.5] [--mem 1024]
//
// A mutant is killed when a test binary exits non-zero (stopping at the
// first), or runs past the time limit (the upstream tests do not mark calls,
// so the work budget cannot stop a loop), or runs past the memory limit: some
// mutants make a test allocate without end, which took the whole host's memory
// and swap within the time limit and brought in the OOM killer (twice). Each
// binary runs in its own systemd scope with MemoryMax and no swap (`--mem`,
// MiB). Binaries that do not pass with no
// mutant active are left out and listed.

import { spawn } from 'node:child_process'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { availableParallelism, setPriority } from 'node:os'
import path from 'node:path'

const [dir, oracleResults] = process.argv.slice(2).filter((a, i, all) => !a.startsWith('--') && !['--cpu', '--mem'].includes(all[i - 1]))
if (!dir) throw new Error('usage: upstream-gaps.ts <target dir> [oracle results.json]')
const cpuArg = process.argv.indexOf('--cpu')
const cpu = cpuArg < 0 ? 0.5 : Number(process.argv[cpuArg + 1])
const THREADS = 2
const jobs = Math.max(1, Math.floor((availableParallelism() * cpu) / THREADS))
const LIMIT_MS = 120_000
const memArg = process.argv.indexOf('--mem')
const MEM_MB = memArg < 0 ? 1024 : Number(process.argv[memArg + 1])
setPriority(19)

interface Mutant {
  id: number
  function: string
  operator: string
  original: string
  replacement: string
}
const table = path.join(dir, 'table')
const mutants: Mutant[] = readdirSync(table)
  .flatMap((f) => readFileSync(path.join(table, f), 'utf8').split('\n').filter(Boolean))
  .map((l) => JSON.parse(l) as Mutant)
let binaries = readFileSync(path.join(dir, 'binaries.txt'), 'utf8').split('\n').filter(Boolean)

const runBinary = (bin: string, active: number) =>
  new Promise<{ code: number | null; timeout: boolean; memory: boolean; failed: string[]; seconds: number }>((resolve) => {
    const started = Date.now()
    // `--scope` runs the binary in place (same pid), so the process group kill below still reaches it.
    const scope = ['--user', '--scope', '--quiet', '-p', `MemoryMax=${MEM_MB}M`, '-p', 'MemorySwapMax=0', '--', bin]
    const child = spawn('systemd-run', scope, {
      cwd: path.dirname(bin),
      detached: true,
      env: { ...process.env, RUST_TEST_THREADS: String(THREADS), SCHEMATA_ACTIVE: String(active) },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (d: Buffer) => (out += d.toString()))
    child.stderr.resume()
    let timeout = false
    const timer = setTimeout(() => {
      timeout = true
      if (child.pid) process.kill(-child.pid, 'SIGKILL')
    }, LIMIT_MS)
    child.on('error', () => undefined)
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      const failed = [...out.matchAll(/^test (\S+) \.\.\. FAILED$/gm)].map((m) => m[1])
      // A SIGKILL we did not send is the scope's OOM killer.
      const memory = !timeout && signal === 'SIGKILL'
      resolve({ code, timeout, memory, failed, seconds: (Date.now() - started) / 1000 })
    })
  })

// Baseline: keep the binaries that pass with no mutant active; order them
// fastest first, so a kill comes as early as it can.
const base: { b: string; r: Awaited<ReturnType<typeof runBinary>> }[] = []
for (const b of binaries) base.push({ b, r: await runBinary(b, 0) })
const dropped = base.filter((x) => x.r.code !== 0).map((x) => path.basename(x.b))
binaries = base
  .filter((x) => x.r.code === 0)
  .sort((x, y) => x.r.seconds - y.r.seconds)
  .map((x) => x.b)
console.log(`upstream: ${binaries.length} binaries pass with no mutant; left out: ${dropped.join(', ') || 'none'}; ${jobs} jobs`)

type Result = { id: number; function: string; outcome: string; binary?: string; tests?: string[]; seconds: number }
const results: Result[] = []
let next = 0
const started = Date.now()
await Promise.all(
  Array.from({ length: jobs }, async () => {
    for (let m = mutants[next++]; m; m = mutants[next++]) {
      const t = Date.now()
      let res: Result = { id: m.id, function: m.function, outcome: 'gap', seconds: 0 }
      for (const b of binaries) {
        const r = await runBinary(b, m.id)
        if (r.code === 0 && !r.timeout) continue
        res = { ...res, outcome: r.timeout ? 'killed (timeout)' : r.memory ? 'killed (memory)' : 'killed', binary: path.basename(b).replace(/-[0-9a-f]{16}$/, ''), tests: r.failed }
        break
      }
      res.seconds = (Date.now() - t) / 1000
      results.push(res)
      if (results.length % 20 === 0) console.log(`  ${results.length}/${mutants.length}`)
    }
  }),
)
console.log(`upstream: ${mutants.length} mutants in ${((Date.now() - started) / 1000).toFixed(0)}s`)
writeFileSync(path.join(dir, 'upstream-results.json'), JSON.stringify(results, null, 2))

const killed = new Set(results.filter((r) => r.outcome.startsWith('killed')).map((r) => r.id))
console.log(`upstream tests kill ${killed.size} of ${mutants.length}`)
if (oracleResults) {
  const oracle = JSON.parse(readFileSync(oracleResults, 'utf8')) as { mutant: Mutant; outcome: string }[]
  const status = new Map(oracle.map((o) => [o.mutant.id, o.outcome.split(' ')[0]]))
  const rows = new Map<string, number>()
  for (const m of mutants) {
    const o = status.get(m.id) ?? '?'
    const key = `oracle ${o === 'not' ? 'not reached/infected' : o}, upstream ${killed.has(m.id) ? 'killed' : 'gap'}`
    rows.set(key, (rows.get(key) ?? 0) + 1)
  }
  for (const [k, n] of [...rows].sort()) console.log(`  ${n}\t${k}`)
  const byFn = new Map<string, [number, number, number, number]>()
  for (const m of mutants) {
    const o = status.get(m.id) === 'killed'
    const u = killed.has(m.id)
    const row = byFn.get(m.function) ?? [0, 0, 0, 0]
    row[o && u ? 0 : o ? 1 : u ? 2 : 3]++
    byFn.set(m.function, row)
  }
  console.log('  function: both / oracle only / upstream only / neither')
  for (const [f, r] of [...byFn].sort()) console.log(`  ${f}: ${r.join(' / ')}`)
}
process.exit(0)

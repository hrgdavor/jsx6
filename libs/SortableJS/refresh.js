#!/usr/bin/env bun
/**
 * Maintenance script for the vendored Sortable copy in this folder.
 *
 * The files here are a cut-down copy of upstream `src/` (SortableJS, MIT). Two jobs keep that copy
 * honest:
 *
 * 1. Guard the cut copy itself: every upstream-derived file's bytes are recorded as a WyHash in
 *    UPSTREAM.json (`cutHashes`). `--check` (the default) verifies the files still match the
 *    record, so an accidental edit to vendored code fails a gate instead of shipping silently.
 * 2. Report upstream drift: shallow-cloning an upstream tag into a scratch directory outside the
 *    repository and diffing every cut file against the upstream original with
 *    `git diff --no-index --numstat`, plus listing upstream modules the cut does not know about.
 *    Drift against the recorded tag is expected (the cuts ARE the difference), so it is a work
 *    report, never a failure; drift against ANOTHER tag is what tells a maintainer what to re-cut.
 *
 *   bun refresh.js                 verify the cut copy against the recorded hashes
 *   bun refresh.js --check [tag]   same; with a tag, also report upstream-vs-cut drift for it
 *   bun refresh.js --upstream <tag>  report upstream-vs-cut drift for <tag> only
 *   bun refresh.js --status        print the local-change ledger and how the recorded upstream
 *                                  point compares with the newest upstream tags (ls-remote only)
 *   bun refresh.js --adopt <tag>   record <tag> as the upstream point, re-record the cut hashes,
 *                                  and print the drift report as the re-cut work list
 *   bun refresh.js --record        re-record the cut hashes after a deliberate re-cut
 *
 * `--adopt` does NOT re-apply the cuts: the two passes in README.md are manual surgery, so the
 * drift report is the work list. After re-cutting, run `--record` so the gate follows the new
 * bytes. Exit code is 1 whenever the cut copy does not match the record; every other mode exits 0
 * once its report is printed.
 *
 * The clone lives in the system temp directory, never inside the repository: a scratch clone in
 * the tree would show up in `git status` and invite committing vendored upstream bytes twice.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const recordPath = join(here, 'UPSTREAM.json')

/** The cut files, each derived from `src/<name>` upstream. */
const CUT_FILES = ['Sortable.js', 'utils.js', 'Animation.js', 'EventDispatcher.js', 'BrowserInfo.js']
/** Upstream modules the cut knows about but deliberately does not carry. */
const KNOWN_ABSENT = ['PluginManager.js']

const record = JSON.parse(readFileSync(recordPath, 'utf8'))
const args = process.argv.slice(2)
const valueOf = flag => {
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : undefined
}
const mode = valueOf('--adopt') ? 'adopt' : args.includes('--record') ? 'record' : 'check'
const tag = valueOf('--adopt') || valueOf('--upstream') || valueOf('--check') || args[0]

/** `--status` is its own mode: it never clones and never touches the record. */
if (args.includes('--status')) {
  const git = (cmd, cwd) =>
    execFileSync('git', cmd, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })

  // Ledger validation: every entry must carry the fields the report and the re-cut workflow read.
  const KINDS = ['cut', 'patch', 'pr']
  const STATUSES = ['included', 'candidate', 'rejected']
  const changes = record.localChanges || []
  const problems = []
  changes.forEach((entry, index) => {
    const at = `localChanges[${index}]${entry?.id ? ` (${entry.id})` : ''}`
    if (!entry?.id) problems.push(`${at}: missing id`)
    if (!KINDS.includes(entry?.kind)) problems.push(`${at}: kind must be one of ${KINDS.join('/')}`)
    if (!STATUSES.includes(entry?.status)) problems.push(`${at}: status must be one of ${STATUSES.join('/')}`)
    if (!entry?.summary) problems.push(`${at}: missing summary`)
    if (!Array.isArray(entry?.files)) problems.push(`${at}: files must be an array`)
    if (entry?.kind === 'pr' && !entry?.pr?.number) problems.push(`${at}: kind pr needs pr.number`)
  })
  const ids = new Set()
  for (const entry of changes) {
    if (entry?.id && ids.has(entry.id)) problems.push(`duplicate id ${entry.id}`)
    ids.add(entry?.id)
  }

  console.log(`refresh: upstream point recorded: ${record.tag} at ${String(record.commit).slice(0, 12)} (${record.fetchedAt})`)
  console.log(`refresh: local-change ledger (${changes.length} entries)`)
  for (const status of STATUSES) {
    const group = changes.filter(entry => entry?.status === status)
    if (!group.length) continue
    console.log(`  ${status} (${group.length}):`)
    for (const entry of group) {
      const pr = entry.pr?.number ? `  PR #${entry.pr.number}` : ''
      const files = entry.files?.length ? `  [${entry.files.join(', ')}]` : ''
      console.log(`    ${String(entry.id).padEnd(22)} ${String(entry.kind).padEnd(5)}${pr}${files}`)
      console.log(`      ${entry.summary}`)
    }
  }
  if (problems.length) {
    for (const problem of problems) console.log(`  ledger problem: ${problem}`)
  }

  // Freshness: ls-remote needs no clone. Tags newer than the recorded one are the update surface.
  try {
    const tagsOut = git(['ls-remote', '--tags', record.upstream], process.cwd())
    const tags = tagsOut
      .split('\n')
      .map(line => line.split('\t')[1])
      .filter(Boolean)
      .map(ref => ref.replace('refs/tags/', ''))
      .filter(ref => !ref.endsWith('^{}'))
    const parts = version => version.split('.').map(Number)
    const isNewer = candidate => {
      if (!/^\d+\.\d+\.\d+$/.test(candidate) || !/^\d+\.\d+\.\d+$/.test(record.tag)) return false
      const [a, b] = [parts(candidate), parts(record.tag)]
      for (let i = 0; i < 3; i++) {
        if (a[i] !== b[i]) return a[i] > b[i]
      }
      return false
    }
    const newer = tags.filter(isNewer)
    if (newer.length) {
      console.log(`refresh: upstream carries newer tags than the recorded ${record.tag}: ${newer.join(', ')}`)
    } else {
      console.log(`refresh: no newer upstream tag than the recorded ${record.tag}`)
    }
    const head = git(['ls-remote', record.upstream, 'HEAD'], process.cwd()).split('\t')[0]
    if (head) console.log(`refresh: upstream default-branch HEAD ${head}`)
  } catch (error) {
    console.log(`refresh: could not reach upstream (${error.message.split('\n')[0]}); the ledger above stands alone`)
  }
  process.exit(problems.length ? 1 : 0)
}

const hashOf = file => {
  const bytes = readFileSync(join(here, file))
  return Bun.hash.wyhash(bytes, 0n).toString(16)
}

const verifyHashes = () => {
  let bad = false
  const hashes = record.cutHashes || {}
  for (const name of CUT_FILES) {
    const actual = hashOf(name)
    if (hashes[name] !== actual) {
      console.log(`  ${name.padEnd(20)} hash ${hashes[name] || 'unrecorded'} != recorded ${actual}`)
      bad = true
    } else {
      console.log(`  ${name.padEnd(20)} matches the record`)
    }
  }
  return bad
}

const writeRecord = () => writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`)

const recordHashes = () => {
  record.cutHashes = record.cutHashes || {}
  for (const name of CUT_FILES) record.cutHashes[name] = hashOf(name)
}

if (mode === 'record') {
  recordHashes()
  writeRecord()
  console.log('refresh: cut hashes re-recorded')
  process.exit(0)
}

let hashBad = false
if (mode === 'check') {
  console.log('refresh: verifying the cut copy against the recorded hashes')
  hashBad = verifyHashes()
}

if (!tag) {
  if (hashBad) {
    console.log('refresh: the cut copy no longer matches the record; re-cut deliberately, then --record')
    process.exit(1)
  }
  console.log('refresh: the cut copy matches the record')
  process.exit(0)
}

const cloneDir = mkdtempSync(join(tmpdir(), 'jsx6-sortable-'))
const git = (cmd, cwd) =>
  execFileSync('git', cmd, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })

console.log(`refresh: fetching ${record.upstream}@${tag} into a scratch clone`)
git(['clone', '--depth', '1', '--branch', tag, record.upstream, cloneDir], process.cwd())
const commit = git(['rev-parse', 'HEAD'], cloneDir).trim()
console.log(`refresh: upstream commit ${commit}`)

const upstreamSrc = join(cloneDir, record.sourceDir || 'src')
const upstreamFiles = readdirSync(upstreamSrc).filter(name => name.endsWith('.js'))

const unknownUpstream = upstreamFiles.filter(
  name => !CUT_FILES.includes(name) && !KNOWN_ABSENT.includes(name),
)
const missingUpstream = CUT_FILES.filter(name => !upstreamFiles.includes(name))
const missingAbsent = KNOWN_ABSENT.filter(name => !upstreamFiles.includes(name))

let drift = false
for (const name of CUT_FILES) {
  const cutPath = join(here, name)
  const upstreamPath = join(upstreamSrc, name)
  let stat = 'identical'
  try {
    const out = git(['diff', '--no-index', '--numstat', '--', cutPath, upstreamPath], process.cwd())
    if (out.trim()) {
      const [added, deleted] = out.trim().split('\t')
      stat = `drift (${Number(added)} added, ${Number(deleted)} deleted upstream)`
      drift = true
    }
  } catch (error) {
    // git diff --no-index exits 1 when the files differ; stdout still carries the numstat.
    const out = String(error.stdout || '')
    if (out.trim()) {
      const [added, deleted] = out.trim().split('\t')
      stat = `drift (${Number(added)} added, ${Number(deleted)} deleted upstream)`
      drift = true
    } else {
      stat = `unreadable (${error.message})`
      drift = true
    }
  }
  console.log(`  ${name.padEnd(20)} ${stat}`)
}
for (const name of missingUpstream) {
  console.log(`  ${name.padEnd(20)} upstream no longer carries it: the cut file is stale surgery`)
  drift = true
}
for (const name of unknownUpstream) {
  console.log(`  ${name.padEnd(20)} new upstream module the cut does not know about: review it`)
  drift = true
}
for (const name of missingAbsent) {
  console.log(`  ${name.padEnd(20)} expected-absent module is gone upstream: update KNOWN_ABSENT in refresh.js`)
}

if (mode === 'adopt') {
  record.version = tag
  record.tag = tag
  record.commit = commit
  record.fetchedAt = new Date().toISOString().slice(0, 10)
  recordHashes()
  writeRecord()
  console.log(`refresh: UPSTREAM.json recorded ${tag} at ${commit}`)
  if (drift) {
    console.log(
      'refresh: drift against the new tag above is the re-cut work list (README.md cut list); ' +
        'after re-cutting run --record',
    )
  }
} else if (drift && tag !== record.tag) {
  console.log(`refresh: drift against ${tag} shown above; adopting re-cuts onto that tag`)
}

rmSync(cloneDir, { recursive: true, force: true })
process.exit(hashBad ? 1 : 0)

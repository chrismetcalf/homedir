// bin/otto-agents-publish, driven end to end against a FAKE otto root.
//
// The script has no module.exports and runs on require, so these drive the
// real binary with OTTO_ROOT and TMARCHY_AGENTS_DIR pointed at a sandbox --
// which is also the only way to prove the wiring, since a unit test of the
// age helper would pass happily while collect() ignored it.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const BIN = path.join(__dirname, '..', '..', 'bin', 'otto-agents-publish')

// Everything this suite writes lives under one root, made once. A stray
// absolute path here would publish into the REAL agents.d and the bar would
// start reporting fixtures.
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'otto-agents-test-'))
process.on('exit', () => fs.rmSync(ROOT, { recursive: true, force: true }))

// `lanes` is the fleetStatus() answer; `registry` is slug -> record.
function publish({ lanes, registry = {}, outside = {} }) {
  const dir = fs.mkdtempSync(path.join(ROOT, 'case-'))
  const lib = path.join(dir, 'otto', 'scripts', 'lib')
  const reg = path.join(dir, 'otto', 'data', 'goal-registry')
  fs.mkdirSync(lib, { recursive: true })
  fs.mkdirSync(reg, { recursive: true })

  fs.writeFileSync(path.join(lib, 'relay-fleet.js'),
    `exports.fleetStatus = async () => (${JSON.stringify({ lanes })})\n`)
  // Every realtime lane answers "not ok", so realtimeState() drops it and the
  // goal lanes are the only thing published.
  fs.writeFileSync(path.join(lib, 'container-relay.js'),
    'exports.socketPath = () => "/nonexistent.sock"\n' +
    'exports.supervisorStatusAt = async () => ({ ok: false })\n')
  fs.writeFileSync(path.join(lib, 'relay-secret.js'),
    'exports.relaySecretFor = () => null\n')

  for (const [slug, rec] of Object.entries(registry)) {
    fs.writeFileSync(path.join(reg, `${slug}.json`), JSON.stringify(rec))
  }
  // Bait for the traversal case, written where `../<name>.json` from inside
  // the registry directory actually lands. Planting it in a sibling sandbox
  // is what made that assertion pass with the slug check deleted.
  for (const [name, rec] of Object.entries(outside)) {
    fs.writeFileSync(path.join(dir, 'otto', 'data', `${name}.json`), JSON.stringify(rec))
  }

  const out = path.join(dir, 'agents.d')
  execFileSync(BIN, [], {
    env: Object.assign({}, process.env, { OTTO_ROOT: path.join(dir, 'otto'), TMARCHY_AGENTS_DIR: out }),
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  return JSON.parse(fs.readFileSync(path.join(out, 'otto.json'), 'utf8'))
}

const WAITING = (slug) => ({ slug, state: 'absent', goal: { status: 'waiting-feedback', objective: 'x' } })

test('a waiting goal with no container still reports an age', () => {
  // The bug: fleetStatus() gives an `absent` lane no supervisor at all, so
  // laneSince() had nothing to read and the widget drew a bare "-" against a
  // goal that had been waiting five days.
  const updated = '2026-11-23T02:07:10.196Z'
  const got = publish({
    lanes: [WAITING('gift-scout')],
    registry: { 'gift-scout': { slug: 'gift-scout', status: 'waiting-feedback', updated } },
  })
  const row = got.agents.find((a) => a.key === 'goal:gift-scout')
  assert.strictEqual(row.state, 'wait')
  assert.strictEqual(row.since, Date.parse(updated),
    'the goal registry is the only timestamp an absent lane has; without it the row shows no age')
})

test('a supervisor timestamp still wins over the registry', () => {
  // The registry date is the LOOSE one -- a record write, not the moment the
  // wait began -- so it must never displace a real turn boundary.
  const got = publish({
    lanes: [{
      slug: 'gift-scout',
      state: 'running',
      goal: { status: 'waiting-feedback', objective: 'x' },
      sup: { ok: true, busy: false, lastTurn: { endedAt: 1795900000000 } },
    }],
    registry: { 'gift-scout': { updated: '2020-01-01T00:00:00.000Z' } },
  })
  assert.strictEqual(got.agents.find((a) => a.key === 'goal:gift-scout').since, 1795900000000,
    'the supervisor knows when the turn ended; the registry only knows when a file changed')
})

test('a goal with no registry record reports no age rather than a wrong one', () => {
  const got = publish({ lanes: [WAITING('gift-scout')], registry: {} })
  assert.strictEqual(got.agents.find((a) => a.key === 'goal:gift-scout').since, null,
    'an invented age would read as measured')
})

test('a slug that is not slug-shaped reads no file at all', () => {
  // The slug becomes a path component, so a traversing one must not be able to
  // date a row off a file outside the registry. `outside` plants the bait at
  // exactly where `../elsewhere.json` resolves to from inside it.
  const got = publish({
    lanes: [WAITING('../elsewhere')],
    outside: { elsewhere: { updated: '2020-01-01T00:00:00.000Z' } },
  })
  const row = got.agents.find((a) => /elsewhere/.test(a.key))
  assert.strictEqual(row.since, null,
    'a traversing slug must not be able to date a row off a file outside the registry')
})

test('the goal branch is the only one that consults the registry', () => {
  // Structural: realtime lanes have real supervisors and no registry record,
  // so a fallback wired into their push would read 46 files a minute for
  // nothing and date them off whatever happened to share their name.
  const src = fs.readFileSync(BIN, 'utf8')
  const hits = src.match(/goalRegistrySince\(/g) || []
  assert.strictEqual(hits.length, 2,
    'exactly one definition and one call site: the goal lane push')
  const split = src.indexOf('for (const lane of REALTIME_LANES)')
  assert.ok(split > 0, 'the realtime loop is the boundary this test divides on')
  assert.ok(src.slice(0, split).includes('since: laneSince(lane.sup, state) ?? goalRegistrySince(lane.slug)'),
    'the call site must be the goal push, below laneSince and never replacing it')
  assert.ok(!src.slice(split).includes('goalRegistrySince'),
    'a realtime lane has a real supervisor and no registry record')
})

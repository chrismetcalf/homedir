// roster.test.js -- the merged agent roster.
//
// mergeRoster is pure on purpose, so every merge case below runs without a
// tmux server or a real agents.d directory. The one impure function,
// liveRoster, is covered by the end-to-end check in tmarchy-selftest.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const { mergeRoster } = require('../lib/roster')

const pane = (o) => Object.assign(
  { pane: '%1', state: 'busy', windowId: '@0', since: 1000, detail: '' }, o)
const prov = (o) => Object.assign(
  { key: 'otto:goal:x', label: 'goal-x', state: 'wait', subagents: 0, pane: null,
    agentType: 'claude', producer: 'otto', icon: '' }, o)
const NAMES = new Map([['@0', 'homedir'], ['@1', 'otto']])

test('a waiting provider agent reaches the roster -- the blind spot this closes', () => {
  const got = mergeRoster({
    panes: [pane({ state: 'busy' })],
    providers: [prov({ state: 'wait' })],
    windowNames: NAMES,
  })
  assert.deepStrictEqual(got.filter((a) => a.state === 'wait').map((a) => a.label), ['goal-x'],
    'a provider agent in wait must appear in the roster; the bar and the sidebar both miss it')
})

test('a waiting provider agent still sorts after a pane agent with a known age', () => {
  const got = mergeRoster({
    panes: [pane({ state: 'wait', since: 5000 })],
    providers: [prov({ state: 'wait' })],
    windowNames: NAMES,
  })
  assert.deepStrictEqual(got.map((a) => a.label), ['homedir', 'goal-x'],
    'an ageless provider agent must not outrank a pane agent known to have waited')
})

test('a pane row takes its label from the window name, and its pane id when there is none', () => {
  const got = mergeRoster({
    panes: [pane({ windowId: '@0' }), pane({ pane: '%9', windowId: '@7' })],
    windowNames: NAMES,
  })
  assert.deepStrictEqual(got.map((a) => a.label), ['homedir', '%9'],
    'an unknown windowId must fall back to the pane id, never to an empty label')
})

test('a window name that is ENTIRELY control bytes falls back to the pane id', () => {
  const got = mergeRoster({
    panes: [pane({ pane: '%8', windowId: '@2' })],
    windowNames: new Map([['@2', '\u0001\u0002']]),
  })
  assert.strictEqual(got[0].label, '%8',
    'a name that flattens to nothing must fall back to the pane id, never to an empty label')
})

test('a control byte in a window name cannot reach the label', () => {
  const got = mergeRoster({
    panes: [pane({ windowId: '@0' })],
    windowNames: new Map([['@0', 'home\u001bdir']]),
  })
  assert.strictEqual(got[0].label, 'home dir',
    'an escape sequence in a window name must be flattened before it is ever served')
})

test('a provider naming a pane scout already reported is ONE agent, not two', () => {
  const got = mergeRoster({
    panes: [pane({ pane: '%1', state: 'busy' })],
    providers: [prov({ pane: '%1', state: 'wait' })],
    windowNames: NAMES,
  })
  assert.strictEqual(got.length, 1, 'a pane claimed by both sources must be deduped to one row')
  assert.strictEqual(got[0].state, 'busy', 'scout owns the state of a pane it can see')
})

test('seconds is null when the age is unknown, never 0 and never negative', () => {
  const got = mergeRoster({ providers: [prov()] })
  assert.strictEqual(got[0].seconds, null,
    'an unknown age must be null, so a display can omit it rather than print 0s')
  // The order assertion above CANNOT see a fabricated age: a made-up `now` is
  // larger than any real old timestamp, so it still sorts last. Only the raw
  // value catches it.
  assert.strictEqual(got[0].since, null,
    'a provider agent must carry no timestamp AT ALL, not a fabricated now')
})

test('seconds is derived from since against the clock passed in', () => {
  const got = mergeRoster({ panes: [pane({ since: 10000 })], windowNames: NAMES, now: 70000 })
  assert.strictEqual(got[0].seconds, 60, 'seconds must be (now - since) in whole seconds')
})

test('mergeRoster is pure: it reads no files and runs no tmux', () => {
  const src = fs.readFileSync(require.resolve('../lib/roster'), 'utf8')
  const body = src.slice(src.indexOf('function mergeRoster'), src.indexOf('function liveRoster'))
  assert.ok(body.length > 200, 'the slice must actually cover mergeRoster, or this asserts nothing')
  assert.ok(!/readFileSync|execFileSync|spawnSync|tmux\(/.test(body),
    'mergeRoster must take data as arguments so the suite never touches the live tmux server')
})

test('the merged roster leads with the most recently updated agent in each state', () => {
  // The direction a human asked for, asserted on the surface a human reads:
  // the device and the sidebar both take this array verbatim. Pinned HERE as
  // well as in scout.test.js because a comparator test passing while the
  // caller ignores it is this repo's recorded failure mode -- the structural
  // grep below proves the call, this proves the ANSWER.
  const got = mergeRoster({
    panes: [
      pane({ pane: '%1', state: 'wait', since: 1000 }),
      pane({ pane: '%2', state: 'wait', since: 9000 }),
      pane({ pane: '%3', state: 'busy', since: 9500 }),
    ],
    windowNames: NAMES,
  })
  assert.deepStrictEqual(got.map((a) => a.pane), ['%2', '%1', '%3'],
    'within the waits the newest leads, and %3 -- the newest timestamp of all -- '
    + 'must still rank below both waits, because being blocked outranks being recent')
})

test('mergeRoster orders via the shared comparator, not a private copy', () => {
  const src = fs.readFileSync(require.resolve('../lib/roster'), 'utf8')
  assert.ok(/\.sort\(compareAgents\)/.test(src),
    'roster.js must sort with scout.js compareAgents so every surface agrees on order')
})

test('liveRoster reads scoutRows() as an ARRAY, not as an object with .rows', () => {
  const src = fs.readFileSync(require.resolve('../lib/roster'), 'utf8')
  assert.ok(/scoutRows\(\)\s*\|\|\s*\[\]/.test(src),
    'scoutRows() returns the rows array; reading .rows off it yields a silently EMPTY roster')
})

test('a provider that reports when it entered the state gets a real age', () => {
  const got = mergeRoster({ providers: [prov({ since: 40000 })], now: 100000 })
  assert.strictEqual(got[0].since, 40000, 'the provider instant must reach the row')
  assert.strictEqual(got[0].seconds, 60, 'and the age must be derived from it, not invented')
})

test('a provider that reports nothing still shows no age at all', () => {
  const got = mergeRoster({ providers: [prov()], now: 100000 })
  assert.strictEqual(got[0].seconds, null,
    'an absent timestamp must stay absent; "0s" would read as a measurement')
})

// ------------------------------------------------- the herdr source (2026-12-27)

const hrd = (o) => Object.assign(
  { pane: 'w1:p1', state: 'busy', since: 1000, seconds: 5, label: 'homedir',
    detail: 'wiring herdr in' }, o)

test('a waiting herdr agent reaches the roster -- the blind spot the migration reopened', () => {
  const got = mergeRoster({
    panes: [pane({ state: 'idle' })],
    herdrAgents: [hrd({ state: 'wait' })],
    providers: [prov({ state: 'idle' })],
    windowNames: NAMES,
  })
  assert.deepStrictEqual(got.filter((a) => a.state === 'wait').map((a) => a.label), ['homedir'],
    'a herdr agent in wait must appear; before this source the board served ten agents and none of the twelve herdr ones')
})

test('a herdr agent carries the detail a tmux pane agent never had', () => {
  const [row] = mergeRoster({ herdrAgents: [hrd({ detail: '3D printer skills access' })] })
  assert.strictEqual(row.detail, '3D printer skills access',
    "detail was '' for every agent served before this, so the device's with-detail row was dead weight")
})

test('a herdr agent is a PANE agent, not a provider row', () => {
  const [row] = mergeRoster({ herdrAgents: [hrd()] })
  assert.strictEqual(row.producer, null,
    'tagging a producer would make the device draw a herdr agent as an otto goal')
  assert.strictEqual(row.pane, 'w1:p1', 'and the pane id must survive for `herdr agent focus`')
})

test('a provider naming a herdr pane dedupes against it', () => {
  const got = mergeRoster({
    herdrAgents: [hrd({ pane: 'w4:p1', state: 'busy' })],
    providers: [prov({ pane: 'w4:p1', key: 'otto:dup', label: 'dup', state: 'wait' })],
  })
  assert.strictEqual(got.length, 1, 'the same pane described twice is one agent')
  assert.strictEqual(got[0].state, 'busy', 'and the pane reading wins, as it does for scout')
})

test('herdr and tmux pane ids coexist without claiming each other', () => {
  const got = mergeRoster({
    panes: [pane({ pane: '%13', state: 'idle' })],
    herdrAgents: [hrd({ pane: 'w1:p1', state: 'wait' })],
    windowNames: NAMES,
  })
  assert.strictEqual(got.length, 2,
    'a tmux pane and a herdr pane are different agents; %13 must not claim w1:p1')
  assert.deepStrictEqual(got.map((a) => a.state), ['wait', 'idle'], 'and wait still sorts first')
})

test('a herdr agent with no measured age sorts after one with an age', () => {
  const got = mergeRoster({
    herdrAgents: [
      hrd({ pane: 'w1:p1', state: 'wait', since: null, seconds: null, label: 'unknown-age' }),
      hrd({ pane: 'w2:p1', state: 'wait', since: 5000, seconds: 50, label: 'known-age' }),
    ],
    now: 55000,
  })
  assert.deepStrictEqual(got.map((a) => a.label), ['known-age', 'unknown-age'],
    '"we have not seen it twice yet" must never outrank a measured wait')
})

test('a null seconds from the clock is carried through, not recomputed as zero', () => {
  const [row] = mergeRoster({ herdrAgents: [hrd({ since: null, seconds: null })] })
  assert.strictEqual(row.seconds, null, 'the device renders null as "-"; zero would read as "just now"')
  assert.strictEqual(row.since, null)
})

test('a control byte in a herdr label or detail is flattened before it is served', () => {
  const [row] = mergeRoster({
    herdrAgents: [hrd({ label: 'ho\x07me', detail: 'de\x1b[31mtail' })],
  })
  assert.ok(!/[\x00-\x08\x0b-\x1f]/.test(row.label), `label still carries a control byte: ${JSON.stringify(row.label)}`)
  assert.ok(!/[\x00-\x08\x0b-\x1f]/.test(row.detail), `detail still carries a control byte: ${JSON.stringify(row.detail)}`)
})

test('liveRoster distinguishes a supplied herdr array from an absent one', () => {
  const src = fs.readFileSync(require.resolve('../lib/roster'), 'utf8')
  const body = src.slice(src.indexOf('function liveRoster'))
  assert.ok(body.length > 200, 'the slice must actually cover liveRoster, or this asserts nothing')
  assert.ok(/herdrAgents = null/.test(body),
    'the default must be null, not []: an empty array is a caller saying "herdr has no agents", and defaulting to it would make the dashboard silently stop reading herdr')
  assert.ok(/herdr === null/.test(body),
    'and the null case is what triggers the one-shot sync read')
})

// herdr.test.js -- the third agent source and the clock it carries.
//
// advanceClock and herdrRows are pure, so every case here runs with no herdr
// server and no socket. The impure half (session.snapshot, pane.report_metadata
// over the unix socket) is covered by the wiring checks in tmarchy-selftest,
// which exercise a real socket.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  mapStatus, advanceClock, herdrRows, sinceLabel, loadClock, saveClock,
} = require('../lib/herdr')

const agent = (o) => Object.assign(
  { pane_id: 'w1:p1', agent_status: 'idle', workspace_id: 'w1',
    terminal_title_stripped: 'homedir' }, o)
const snap = (agents, workspaces) => ({
  agents,
  workspaces: workspaces || [{ workspace_id: 'w1', label: 'homedir' }],
})

// ------------------------------------------------------------ the enum map

test('blocked maps to wait -- the state the whole board exists for', () => {
  assert.strictEqual(mapStatus('blocked'), 'wait',
    "herdr's `blocked` means a human is being asked something; that is tmarchy's `wait`")
})

test('every herdr agent_status maps to a state tmarchy has a colour for', () => {
  const states = ['wait', 'busy', 'done', 'idle']
  for (const s of ['blocked', 'working', 'done', 'idle', 'unknown']) {
    assert.ok(states.includes(mapStatus(s)), `herdr status ${s} must map into ${states}`)
  }
})

test('an unrecognised status falls to idle rather than through', () => {
  assert.strictEqual(mapStatus('wedged'), 'idle',
    'a herdr release adding a status must not produce a state with no colour')
  assert.strictEqual(mapStatus(undefined), 'idle', 'a missing status must not throw')
})

// ---------------------------------------------------------------- the clock

test('an unchanged state KEEPS its original since -- the age must not reset', () => {
  const first = advanceClock({ agents: [agent({ agent_status: 'blocked' })], now: 1000 })
  const later = advanceClock({ clock: first, agents: [agent({ agent_status: 'blocked' })], now: 99000 })
  assert.strictEqual(later['w1:p1'].since, 1000,
    'a pane still in the same state must keep its first timestamp; resetting it reads exactly like a fresh transition')
})

test('a changed state restamps since to now', () => {
  const first = advanceClock({ agents: [agent({ agent_status: 'working' })], now: 1000 })
  const later = advanceClock({ clock: first, agents: [agent({ agent_status: 'blocked' })], now: 5000 })
  assert.strictEqual(later['w1:p1'].since, 5000, 'a transition must restamp the clock')
  assert.strictEqual(later['w1:p1'].state, 'wait', 'and must record the new state')
})

test('a transition we WATCHED is marked observed; a first sighting is not', () => {
  const first = advanceClock({ agents: [agent({ agent_status: 'working' })], now: 1000 })
  assert.strictEqual(first['w1:p1'].observed, false,
    'a pane seen for the first time carries a lower bound, not a measurement')
  const later = advanceClock({ clock: first, agents: [agent({ agent_status: 'blocked' })], now: 5000 })
  assert.strictEqual(later['w1:p1'].observed, true,
    'a transition seen between two polls is exact, and must say so')
})

test('a vanished pane is dropped, so a long-lived clock cannot grow forever', () => {
  const first = advanceClock({ agents: [agent(), agent({ pane_id: 'w2:p1' })], now: 1000 })
  assert.deepStrictEqual(Object.keys(first).sort(), ['w1:p1', 'w2:p1'])
  const later = advanceClock({ clock: first, agents: [agent()], now: 2000 })
  assert.deepStrictEqual(Object.keys(later), ['w1:p1'],
    'a closed workspace must leave the clock, or it accumulates one entry per pane ever seen')
})

test('an agent with no pane_id is skipped rather than keyed as undefined', () => {
  const got = advanceClock({ agents: [{ agent_status: 'blocked' }], now: 1000 })
  assert.deepStrictEqual(got, {}, 'a row with no pane id has nothing to key a clock on')
})

// ----------------------------------------------------------------- the rows

test('the row label is the WORKSPACE, not the tab or the agent name', () => {
  const [row] = herdrRows({ snapshot: snap([agent()]), clock: {}, now: 1000 })
  assert.strictEqual(row.label, 'homedir',
    'tab is "1" and agent is "claude" for every agent on this host; the workspace is the project')
})

test('the row detail is what the agent is doing', () => {
  const [row] = herdrRows({
    snapshot: snap([agent({ terminal_title_stripped: '3D printer skills access' })]),
    clock: {}, now: 1000,
  })
  assert.strictEqual(row.detail, '3D printer skills access',
    'detail was the empty string for every agent served before this source existed')
})

test('seconds is computed from the clock, not invented per call', () => {
  const clock = { 'w1:p1': { state: 'wait', since: 10000, observed: true } }
  const [row] = herdrRows({
    snapshot: snap([agent({ agent_status: 'blocked' })]), clock, now: 70000,
  })
  assert.strictEqual(row.seconds, 60, '70000 - 10000 is 60 seconds')
  assert.strictEqual(row.since, 10000, 'and the raw instant is carried for compareAgents')
})

test('a pane the clock has never seen reports a null age, not zero', () => {
  const [row] = herdrRows({ snapshot: snap([agent()]), clock: {}, now: 1000 })
  assert.strictEqual(row.seconds, null,
    '"we do not know how long" and "it just changed" are different answers, and 0 is the dangerous guess')
  assert.strictEqual(row.since, null)
})

test('an unlabelled workspace falls back to something actionable', () => {
  const [row] = herdrRows({
    snapshot: { agents: [agent({ workspace_id: 'wZ' })], workspaces: [] },
    clock: {}, now: 1000,
  })
  assert.strictEqual(row.label, 'wZ', 'the id beats an empty label, and still identifies the agent')
})

test('the pane id is carried through, because it is what agent focus takes', () => {
  const [row] = herdrRows({ snapshot: snap([agent({ pane_id: 'w7:p2' })]), clock: {}, now: 1000 })
  assert.strictEqual(row.pane, 'w7:p2')
})

test('a herdr pane id cannot collide with a tmux pane id', () => {
  const [row] = herdrRows({ snapshot: snap([agent()]), clock: {}, now: 1000 })
  assert.ok(!/^%/.test(row.pane),
    'tmux panes are %13; herdr panes are w1:p1. mergeRoster claims panes by id, so an overlap would silently drop a provider row')
})

// ------------------------------------------------------------ the $since label

test('sinceLabel reads in the unit a human would say', () => {
  assert.strictEqual(sinceLabel(0), '0s')
  assert.strictEqual(sinceLabel(45), '45s', 'the first minute of a blocked agent is the one being stared at')
  assert.strictEqual(sinceLabel(60), '1m')
  assert.strictEqual(sinceLabel(3599), '59m')
  assert.strictEqual(sinceLabel(3600), '1h')
  assert.strictEqual(sinceLabel(86400), '1d')
})

test('sinceLabel is empty for an unknown age, so no token is written at all', () => {
  assert.strictEqual(sinceLabel(null), '', 'an unknown age must not render as "0s"')
  assert.strictEqual(sinceLabel(undefined), '')
  assert.strictEqual(sinceLabel(NaN), '')
})

test('the label changes slowly enough to keep the socket quiet', () => {
  // The write-back fires only when this string changes. Within one minute of a
  // busy agent, that must be at most one write per second -- not per poll.
  const labels = new Set()
  for (let s = 600; s < 660; s++) labels.add(sinceLabel(s))
  assert.strictEqual(labels.size, 1,
    'a whole minute at ten minutes in must render as ONE string, or twelve agents become twelve socket writes per poll')
})

// ----------------------------------------------------------- persistence

test('the clock round-trips through disk so a pm2 bounce does not reset every age', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-clock-'))
  const prev = process.env.TMARCHY_HERDR_CLOCK
  process.env.TMARCHY_HERDR_CLOCK = path.join(dir, 'c.json')
  try {
    const clock = { 'w1:p1': { state: 'wait', since: 12345, observed: true } }
    assert.strictEqual(saveClock(clock), true, 'saveClock must report success')
    assert.deepStrictEqual(loadClock(), clock, 'the clock must survive a restart')
  } finally {
    if (prev === undefined) delete process.env.TMARCHY_HERDR_CLOCK
    else process.env.TMARCHY_HERDR_CLOCK = prev
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a corrupt clock file reads as empty rather than throwing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-clock-'))
  const prev = process.env.TMARCHY_HERDR_CLOCK
  process.env.TMARCHY_HERDR_CLOCK = path.join(dir, 'c.json')
  try {
    fs.writeFileSync(path.join(dir, 'c.json'), '{not json')
    assert.deepStrictEqual(loadClock(), {}, 'a truncated write must cost the ages, never the service')
    fs.writeFileSync(path.join(dir, 'c.json'), JSON.stringify({ 'w1:p1': { state: 'wait' } }))
    assert.deepStrictEqual(loadClock(), {},
      'an entry with no numeric since is unusable and must be dropped, not carried as NaN')
  } finally {
    if (prev === undefined) delete process.env.TMARCHY_HERDR_CLOCK
    else process.env.TMARCHY_HERDR_CLOCK = prev
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('the clock file is written 0600 -- umask here is 002', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-clock-'))
  const prev = process.env.TMARCHY_HERDR_CLOCK
  process.env.TMARCHY_HERDR_CLOCK = path.join(dir, 'c.json')
  try {
    saveClock({ 'w1:p1': { state: 'wait', since: 1, observed: true } })
    const mode = fs.statSync(path.join(dir, 'c.json')).mode & 0o777
    assert.strictEqual(mode, 0o600, `expected 0600, got 0${mode.toString(8)}`)
  } finally {
    if (prev === undefined) delete process.env.TMARCHY_HERDR_CLOCK
    else process.env.TMARCHY_HERDR_CLOCK = prev
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

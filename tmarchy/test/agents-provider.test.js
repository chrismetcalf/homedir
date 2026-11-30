// External agent providers -- tmarchy/lib/agents.js.
//
// The module's whole job is to accept records from code this repo does not
// control, so nearly every test here is a REFUSAL: the interesting behaviour
// is what it declines to believe. Each names the sabotage that makes it fail,
// because an assertion about a guard is worthless until the guard has been
// removed once and watched to break it.
'use strict'

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const agents = require(path.join(__dirname, '..', 'lib', 'agents.js'))

const NOW = 1789400000000

function doc(over = {}) {
  return JSON.stringify({
    generatedAt: NOW, ttlMs: 30000,
    agents: [{ key: 'goal:hf', label: 'hf-manpack', state: 'wait' }],
    ...over,
  })
}

// A directory of provider files, torn down by the caller.
function withDir(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmarchy-agentsd-'))
  for (const [name, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), body)
  }
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

// --- the happy path ---------------------------------------------------------

// Sabotage: in normaliseAgent return `key: raw.key` instead of the prefixed
// form -- the key stops being namespaced and the first assertion fails.
test('a fresh file yields its agents, keyed by the FILENAME', () => {
  const got = agents.parseProvider(doc(), 'otto', NOW)
  assert.strictEqual(got.length, 1)
  assert.strictEqual(got[0].key, 'otto:goal:hf')
  assert.strictEqual(got[0].producer, 'otto')
  assert.strictEqual(got[0].label, 'hf-manpack')
  assert.strictEqual(got[0].state, 'wait')
  assert.strictEqual(got[0].pane, null)
  assert.strictEqual(got[0].subagents, 0)
})

// The filename is the identity, so a file cannot claim to be someone else --
// which is what stops one producer forging another's keys, and what makes a
// collision with a tmux pane id (`%12`) impossible.
//
// Sabotage: in readProviders pass `doc.producer || producer` down to
// parseProvider -- the forged name wins and this fails.
test('a file cannot claim a producer name other than its own', () => {
  const { dir, cleanup } = withDir({ 'otto.json': doc({ producer: 'scout' }) })
  try {
    const got = agents.readProviders({ dir, now: NOW })
    assert.strictEqual(got.length, 1)
    assert.strictEqual(got[0].producer, 'otto')
    assert.ok(got[0].key.startsWith('otto:'), `key was ${got[0].key}`)
  } finally { cleanup() }
})

// --- rule 1: the TTL is mandatory -------------------------------------------

// Sabotage: delete the `if (now > at + ...) return []` line -- the expired
// file's agent comes back and this fails.
test('an expired file yields nothing', () => {
  assert.deepStrictEqual(agents.parseProvider(doc(), 'otto', NOW + 30001), [])
  // ...and is still live one millisecond before it expires, so the test is
  // about expiry rather than about the file being unreadable.
  assert.strictEqual(agents.parseProvider(doc(), 'otto', NOW + 29999).length, 1)
})

// A producer with no timestamp at all is the same case as a dead one: there is
// no way to tell whether the file is current, so it is not believed.
//
// Sabotage: change the guard to `if (!Number.isFinite(ttl) || ttl <= 0)` --
// the file with no generatedAt is accepted and the first assertion fails.
test('a file with no generatedAt or no ttlMs yields nothing', () => {
  assert.deepStrictEqual(agents.parseProvider(doc({ generatedAt: undefined }), 'o', NOW), [])
  assert.deepStrictEqual(agents.parseProvider(doc({ ttlMs: undefined }), 'o', NOW), [])
  assert.deepStrictEqual(agents.parseProvider(doc({ ttlMs: 0 }), 'o', NOW), [])
  assert.deepStrictEqual(agents.parseProvider(doc({ generatedAt: 'now' }), 'o', NOW), [])
})

// The two ways a producer could opt out of expiring: claim an enormous ttl, or
// stamp itself in the future. Both have to be closed, because either one alone
// leaves a file that lives for ever -- and a phantom agent pins the
// screensaver's breath and raises a banner about work that is not happening.
//
// Sabotage A: in parseProvider use `at + ttl` instead of
// `at + Math.min(ttl, MAX_TTL_MS)` -- the first assertion fails.
// Sabotage B: delete the `at > now + FUTURE_SKEW_MS` line -- the second fails.
// Each half is independent: removing one leaves the other still holding, so
// both sabotages are named rather than one standing in for the pair.
test('a huge ttl and a future timestamp are both refused', () => {
  const huge = doc({ ttlMs: 999999999 })
  assert.deepStrictEqual(agents.parseProvider(huge, 'o', NOW + agents.MAX_TTL_MS + 1), [],
    'a ttl past the ceiling must not keep an old file alive')
  const ahead = doc({ generatedAt: NOW + agents.FUTURE_SKEW_MS + 1000 })
  assert.deepStrictEqual(agents.parseProvider(ahead, 'o', NOW), [],
    'a file stamped in the future can never expire, so it is refused outright')
  // A little skew is normal and must still work, or every producer on a host
  // with a slightly fast clock goes silent.
  assert.strictEqual(agents.parseProvider(doc({ generatedAt: NOW + 5000 }), 'o', NOW).length, 1)
})

// --- rule 4: nothing unvalidated reaches a command line ---------------------

// `pane` is passed to `tmux -t`, so it must look exactly like a pane id.
// Sabotage: in normaliseAgent drop the `PANE_RE.test(raw.pane)` term -- the
// shell-ish value survives as a pane and the second assertion fails.
test('pane is accepted only as a tmux pane id', () => {
  const ok = agents.normaliseAgent({ key: 'a', label: 'a', state: 'busy', pane: '%17' }, 'p')
  assert.strictEqual(ok.pane, '%17')
  for (const bad of ['main:0.1', '$(id)', '-X', 'x; tmux kill-server', '%1x', '', 42]) {
    const got = agents.normaliseAgent({ key: 'a', label: 'a', state: 'busy', pane: bad }, 'p')
    assert.strictEqual(got.pane, null, `pane ${JSON.stringify(bad)} should not be accepted`)
  }
})

// A label is drawn into the saver's character grid and handed to tmux for the
// toast, so a control byte is the same class of problem tmux-gen guards at the
// prompt. Stripped rather than rejected: a label is cosmetic, and losing a real
// agent over one stray byte is the worse failure.
//
// Sabotage: in sanitiseLabel drop the `[\x00-\x1f\x7f]` replace -- the escape
// survives into the label and this fails.
// Sabotage: drop the `THREAD_RE.test(raw.thread)` term in normaliseAgent --
// `a thread is taken only as a slack permalink` then names every payload it
// let through. This is the field that reaches a command line, so the gate is
// here, where a producer's file becomes repo data.
test('a thread is taken only as a slack permalink', () => {
  const ok = 'https://metcalf.slack.com/archives/C0BJZQ31R34/p1795865945966909'
  const got = agents.normaliseAgent({ key: 'a', label: 'a', state: 'wait', thread: ok }, 'p')
  assert.strictEqual(got.thread, ok, 'a real permalink must survive the gate')

  for (const bad of [
    'https://x/;id',                                                  // not slack at all
    'https://evil.com/archives/C0BJZQ31R34/p1795865945966909',        // wrong host
    'http://metcalf.slack.com/archives/C0BJZQ31R34/p1795865945966909', // not https
    'https://metcalf.slack.com/archives/C0BJZQ31R34/p1795865945966909 x', // trailing junk
    'https://metcalf.slack.com/archives/C0B/p1',                      // too short to be real
    'https://metcalf.slack.com/archives/C0BJZQ31R34/p179586594596690a', // not all digits
    'https://metcalf.slack.com/archives/C0BJZQ31R34/p1795865945966909\n`id`', // newline + payload
    42, null, {},
  ]) {
    const g = agents.normaliseAgent({ key: 'a', label: 'a', state: 'wait', thread: bad }, 'p')
    assert.strictEqual(g.thread, null,
      `a thread that is not a permalink must become null, not pass through: ${JSON.stringify(bad)}`)
  }
})

// A realtime lane has no thread of its own, and "absent" must read as null
// rather than as undefined: the sidebar's wire format writes `r.thread || ''`,
// and a row carrying the string "undefined" would be validated, rejected, and
// silently unclickable for a reason nobody could see.
test('a record with no thread reports null, not undefined', () => {
  const got = agents.normaliseAgent({ key: 'a', label: 'a', state: 'idle' }, 'p')
  assert.strictEqual(got.thread, null, 'an absent thread must be null')
})

test('control bytes are stripped from a label, not carried', () => {
  const got = agents.sanitiseLabel('a\u001b[31mred \u0007 goal')
  assert.ok(!/[\u0000-\u001f\u007f]/.test(got),
    `label still holds a control byte: ${JSON.stringify(got)}`)
  assert.strictEqual(got, 'a [31mred goal')
  // A label that was nothing but control bytes has nothing left to show, and a
  // blank row would be worse than no row.
  assert.strictEqual(agents.normaliseAgent(
    { key: 'a', label: '\u001b\u0007', state: 'busy' }, 'p'), null)
})

// --- one bad record, or one bad file, must not cost the rest ----------------

// Sabotage: in normaliseAgent replace the `STATES.has(raw.state)` guard with
// `raw.state` -- 'exploded' is accepted, the length goes to 3, and this fails.
test('a record with an unknown state or no key is dropped, siblings survive', () => {
  const body = JSON.stringify({
    generatedAt: NOW, ttlMs: 30000,
    agents: [
      { key: 'a', label: 'first', state: 'busy' },
      { key: 'b', label: 'bad state', state: 'exploded' },
      { label: 'no key', state: 'wait' },
      { key: 'c', label: 'last', state: 'idle' },
    ],
  })
  const got = agents.parseProvider(body, 'p', NOW)
  assert.deepStrictEqual(got.map((a) => a.label), ['first', 'last'])
})

// Sabotage: remove the try/catch around JSON.parse in parseProvider --
// readProviders throws on the broken file and never reaches the good one.
test('a corrupt file costs only its own rows', () => {
  const { dir, cleanup } = withDir({
    'broken.json': '{ not json at all',
    'otto.json': doc(),
  })
  try {
    const got = agents.readProviders({ dir, now: NOW })
    assert.deepStrictEqual(got.map((a) => a.key), ['otto:goal:hf'])
  } finally { cleanup() }
})

// Sabotage: in producerFor return the stem unconditionally instead of testing
// PRODUCER_RE -- the odd filenames become producers and the count rises.
test('only conforming filenames are read', () => {
  const { dir, cleanup } = withDir({
    'otto.json': doc(),
    'Otto.json': doc(),          // capitals are not in the producer alphabet
    'notes.txt': doc(),          // not json
    'has space.json': doc(),
  })
  try {
    const got = agents.readProviders({ dir, now: NOW })
    assert.deepStrictEqual(got.map((a) => a.producer), ['otto'])
  } finally { cleanup() }
})

// A producer listing one agent twice would double it in every count that SUMS
// -- the screensaver's breath, the subagent rollup -- rather than merely
// showing a duplicate row.
//
// Sabotage: delete the `seen` set in parseProvider -- two records come back
// and this fails.
test('a repeated key is counted once', () => {
  const body = JSON.stringify({
    generatedAt: NOW, ttlMs: 30000,
    agents: [
      { key: 'a', label: 'first', state: 'busy', subagents: 3 },
      { key: 'a', label: 'again', state: 'wait', subagents: 5 },
    ],
  })
  const got = agents.parseProvider(body, 'p', NOW)
  assert.strictEqual(got.length, 1)
  assert.strictEqual(got[0].label, 'first')
})

// A missing directory is the normal case -- nobody has installed a producer --
// and must read as "no agents", never as an error on the frame loop.
// Sabotage: remove the try/catch around readdirSync -- this throws.
test('a missing directory is simply no providers', () => {
  assert.deepStrictEqual(
    agents.readProviders({ dir: path.join(os.tmpdir(), 'tmarchy-nope-' + Date.now()) }), [])
})

// Bounds, so a runaway producer cannot make the data tick walk a huge list.
// Sabotage: drop the `.slice(0, MAX_RECORDS)` in parseProvider -- 200 records
// come back and this fails.
test('a file is bounded to MAX_RECORDS agents', () => {
  const many = Array.from({ length: 200 }, (_, i) => ({ key: 'k' + i, label: 'a' + i, state: 'idle' }))
  const body = JSON.stringify({ generatedAt: NOW, ttlMs: 30000, agents: many })
  assert.strictEqual(agents.parseProvider(body, 'p', NOW).length, agents.MAX_RECORDS)
})

// --- icons ------------------------------------------------------------------

// An icon must be SINGLE-COLUMN. The saver draws into a fixed character grid,
// so a double-width glyph overflows every row it lands on and shoves the panel
// sideways -- the same failure the rain renderer hit with full-width katakana,
// and one that reads as a layout bug rather than a width bug.
//
// Sabotage A: in normaliseIcon `return raw` instead of testing ICON_RANGES --
// the emoji and the CJK character are accepted and this fails.
// Sabotage B: drop the `cps.length !== 1` guard -- 'ab' is accepted and this
// fails. Independent of A: a two-character string is inside no range either
// way, so each guard has to be removed on its own to see it break.
test('an icon is accepted only if it occupies one column', () => {
  // Every glyph this repo already draws, so the allowlist cannot be narrower
  // than what tmux-cmd and tmux-goto already put on screen.
  for (const g of ['\u{f03eb}', '\u{f06a9}', '\u{f10ac}', '◉', '→', '*']) {
    assert.strictEqual(agents.normaliseIcon(g), g, `${JSON.stringify(g)} should be usable`)
  }
  for (const bad of ['\u{1F916}', '一', 'Ａ', 'ab', '', ' ', '\u0007', 42, null]) {
    assert.strictEqual(agents.normaliseIcon(bad), null,
      `${JSON.stringify(bad)} is not one usable column and must be refused`)
  }
})

// Sabotage: in normaliseAgent drop the `icon: normaliseIcon(raw.icon)` line --
// the provider's icon never arrives and the first assertion fails.
test("a provider's icon rides on the record, a wide one does not", () => {
  const good = agents.normaliseAgent(
    { key: 'a', label: 'a', state: 'busy', icon: '\u{f03eb}' }, 'p')
  assert.strictEqual(good.icon, '\u{f03eb}')
  // A bad icon costs the icon, never the agent: it is cosmetic, exactly like a
  // label, and dropping a live agent over a glyph is the worse bug.
  const wide = agents.normaliseAgent(
    { key: 'a', label: 'a', state: 'busy', icon: '\u{1F916}' }, 'p')
  assert.strictEqual(wide.icon, null)
  assert.strictEqual(wide.state, 'busy', 'the agent itself must survive a bad icon')
})

// Precedence: the agent's own icon, then one for its kind, then whatever the
// caller was drawing anyway.
//
// Sabotage A: in iconFor put `TYPE_ICONS[agent.agentType]` first -- an agent
// carrying both loses its own icon and the first assertion fails.
// Sabotage B: add a `claude` entry to TYPE_ICONS -- the deliberate absence is
// gone and the third assertion fails.
test('iconFor prefers the agent, then its kind, then the fallback', () => {
  assert.strictEqual(
    agents.iconFor({ icon: '\u{f03eb}', agentType: 'codex' }, 'X'), '\u{f03eb}',
    "an agent's own icon outranks one picked for its kind")
  assert.strictEqual(agents.iconFor({ agentType: 'codex' }, 'X'), agents.TYPE_ICONS.codex)
  // claude is deliberately NOT in the map: it is very nearly every row on this
  // host, and an icon on every row distinguishes nothing, so that slot goes on
  // carrying the state glyph.
  assert.strictEqual(agents.iconFor({ agentType: 'claude' }, 'X'), 'X')
  assert.strictEqual(agents.iconFor({}, 'X'), 'X')
  assert.strictEqual(agents.iconFor(null, 'X'), 'X')
})

// Every icon in the type map has to pass the same width rule providers are
// held to, or tmarchy ships the very thing it refuses from others.
// Sabotage: put an emoji in TYPE_ICONS -- this fails.
test('tmarchy own type icons obey the same width rule', () => {
  for (const [type, glyph] of Object.entries(agents.TYPE_ICONS)) {
    assert.strictEqual(agents.normaliseIcon(glyph), glyph,
      `TYPE_ICONS.${type} is not one column`)
  }
})

// --- the optional `since` ---------------------------------------------------
// Added 2026-11-28: provider rows showed "-" for their age because the schema
// had no time field at all. The producer is the only thing that knows when an
// otto goal started waiting, so it may now say.
test('a sane since is accepted and carried through', () => {
  const t = Date.now() - 60000
  const a = agents.normaliseAgent({ key: 'goal:x', label: 'x', state: 'wait', since: t }, 'otto')
  assert.strictEqual(a.since, t, 'a past instant must survive normalisation')
})

test('a FUTURE since is rejected, because it renders as a negative age', () => {
  const a = agents.normaliseAgent(
    { key: 'goal:x', label: 'x', state: 'wait', since: Date.now() + 3600000 }, 'otto')
  assert.strictEqual(a.since, null, 'a clock-skewed producer must not make a row count backwards')
})

test('a zero or missing since is null, not 1970', () => {
  for (const v of [0, -1, null, undefined, 'yesterday', NaN]) {
    const a = agents.normaliseAgent({ key: 'goal:x', label: 'x', state: 'wait', since: v }, 'otto')
    assert.strictEqual(a.since, null, `since=${JSON.stringify(v)} must normalise to null`)
  }
})

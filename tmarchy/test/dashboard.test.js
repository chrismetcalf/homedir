// dashboard.test.js -- the GET /agents wire payload.
//
// Everything here is pure shaping. The one thing this module must NOT do is
// sort: that rule lives in scout.js compareAgents and roster.js applies it, so
// there is an assertion below that payload() leaves the order alone.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { payload, readPalette, DETAIL_COLS } = require('../lib/dashboard')

const A = (o) => Object.assign(
  { id: 'pane:%1', state: 'busy', since: 1000, seconds: 5, label: 'x', detail: '',
    pane: '%1', producer: null, subagents: 0 }, o)
const PAL = { bg: '#1a1b26', wait: '#f7768e' }
const base = { sourceAge: 3, palette: PAL, now: 1700000000000 }

test('detail is truncated to the width the screen can draw, with an ellipsis', () => {
  const got = payload(Object.assign({ agents: [A({ detail: 'Bash: ' + 'x'.repeat(80) })] }, base))
  assert.strictEqual(got.agents[0].detail.length, DETAIL_COLS,
    `detail must be exactly ${DETAIL_COLS} chars once truncated, so the firmware never has to`)
  // '...' and not a one-character ellipsis: the device's font is ASCII, and a
  // glyph it lacks renders as a box, which reads as corruption, not as a cut.
  assert.ok(got.agents[0].detail.endsWith('...'),
    'a truncated detail must end in an ASCII ellipsis so the cut is visible on the device')
})

test('a detail that fits is left exactly as it is', () => {
  const got = payload(Object.assign({ agents: [A({ detail: 'Bash: npm test' })] }, base))
  assert.strictEqual(got.agents[0].detail, 'Bash: npm test',
    'a short detail must not be padded, trimmed or ellipsised')
})

test('a label too long for the screen is truncated like a detail', () => {
  const got = payload(Object.assign({ agents: [A({ label: 'w'.repeat(60) })] }, base))
  assert.strictEqual(got.agents[0].label.length, DETAIL_COLS,
    'a long window name must be cut server-side too, not left for the device')
})

test('counts cover every state and name what did not fit', () => {
  const agents = [A({ state: 'wait' }), A({ state: 'wait' }), A({ state: 'busy' }), A({ state: 'idle' })]
  const got = payload(Object.assign({ agents, limit: 3 }, base))
  assert.deepStrictEqual(got.counts, { wait: 2, busy: 1, done: 0, idle: 1, hidden: 1 },
    'counts must describe the whole roster, including the rows the limit cut')
  assert.strictEqual(got.agents.length, 3,
    'and the limit must actually cap the array it reports on')
})

test('payload preserves the order it was given, because sorting is not its job', () => {
  const agents = [A({ state: 'idle', label: 'first' }), A({ state: 'wait', label: 'second' })]
  const got = payload(Object.assign({ agents }, base))
  assert.deepStrictEqual(got.agents.map((a) => a.label), ['first', 'second'],
    'payload must not reorder: compareAgents owns that rule and roster.js already applied it')
})

test('source_age rides through, because a frozen status.json must be visible', () => {
  const got = payload(Object.assign({ agents: [A()] }, base, { sourceAge: 404 }))
  assert.strictEqual(got.source_age, 404,
    'source_age must reach the device so it can refuse to draw stale state as current')
})

test('a null source_age is reported as null, not as zero', () => {
  const got = payload(Object.assign({ agents: [] }, base, { sourceAge: null }))
  assert.strictEqual(got.source_age, null,
    'unknown freshness must be null; 0 would read as "measured this second"')
})

test('the palette rides through so the firmware hardcodes no colours', () => {
  const got = payload(Object.assign({ agents: [A()] }, base))
  assert.strictEqual(got.palette.wait, '#f7768e',
    'the served palette must carry TMARCHY_WAIT so tmarchy-theme sync moves the display too')
})

test('detail:false omits command text entirely, for a LAN you do not trust', () => {
  const got = payload(Object.assign(
    { agents: [A({ detail: 'Bash: cat ~/.ssh/id_ed25519' })] }, base, { detail: false }))
  assert.strictEqual(got.agents[0].detail, '',
    'with detail disabled no command text may appear in the detail field')
  assert.ok(!JSON.stringify(got).includes('id_ed25519'),
    'and it must not survive in any other field either')
})

test('a control byte cannot reach the wire even via the detail field', () => {
  const got = payload(Object.assign({ agents: [A({ detail: 'a\u001fb\u001ec' })] }, base))
  assert.strictEqual(got.agents[0].detail, 'a b c',
    'separator bytes must be flattened: this payload feeds a terminal-adjacent consumer too')
})

test('readPalette parses the live state file shape', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmarchy-pal-'))
  const f = path.join(dir, 'current.sh')
  fs.writeFileSync(f, "TMARCHY_THEME='gruvbox'\nTMARCHY_WAIT='#abcdef'\nTMARCHY_BG='#123456'\n")
  const got = readPalette(f)
  assert.strictEqual(got.wait, '#abcdef', 'readPalette must map TMARCHY_WAIT to wait')
  assert.strictEqual(got.bg, '#123456', 'and carry bg through')
  assert.notStrictEqual(got.wait, readPalette('/nonexistent').wait,
    'and the parsed value must differ from the fallback, or this test proves nothing')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('readPalette falls back to a COMPLETE palette when the file is missing', () => {
  const got = readPalette('/nonexistent/current.sh')
  for (const k of ['bg', 'fg', 'dim', 'border', 'accent', 'wait', 'busy', 'done', 'idle']) {
    assert.ok(/^#[0-9a-f]{6}$/i.test(got[k]),
      `the fallback palette must define ${k} as a hex colour, or the device draws black on black`)
  }
})

test('a glyph the device cannot draw is folded away, not sent as a box', () => {
  // otto-agents-publish prefixes its labels with a nerd-font robot. The panel
  // draws with TFT_eSPI font 2, which is ASCII: a glyph it lacks renders as a
  // BOX, and a box reads as corruption rather than as a marker. Provider
  // agents stay distinguishable on the device via the `producer` field, which
  // needs no font at all.
  const got = payload(Object.assign({ agents: [A({ label: '\u{f06a9} gift-scout' })] }, base))
  assert.strictEqual(got.agents[0].label, 'gift-scout',
    'the nerd-font robot must not reach a panel whose font is ASCII')
  assert.ok(!/[^\x20-\x7e]/.test(JSON.stringify(got)),
    'and nothing else in the payload may be non-ASCII either')
})

test('a provider agent still carries what the device marks it with', () => {
  const got = payload(Object.assign(
    { agents: [A({ label: '\u{f06a9} opus', producer: 'otto' })] }, base))
  assert.strictEqual(got.agents[0].producer, 'otto',
    'folding the glyph must not also remove the only thing left that says "not a pane"')
})

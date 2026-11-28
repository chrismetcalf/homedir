# tmarchy-dashboard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A 240x320 ESP32 display on the LAN that shows which coding agents are waiting on you, served by a tmarchy HTTP service under pm2.

**Architecture:** Three new node modules in tmarchy — a merged agent roster, a pure payload shaper, and a long-lived HTTP service — plus an Arduino sketch that polls it every 2s. The service reuses tmarchy's existing classifiers rather than re-deriving state, and caches behind a floor so any number of displays cost at most one recompute per interval.

**Tech Stack:** node 22 (no dependencies), pm2, Arduino + TFT_eSPI, ESP32-2432S028R.

**Spec:** `docs/superpowers/specs/2026-11-28-tmarchy-dashboard-design.md`

## Global Constraints

- **Every new assertion is sabotage-proved, with the failing assertion NAMED, and each sabotage also shown to PASS against correct code.** Assert something positive — a value, an exit code, a message — never an absence.
- **A predicate gets one home.** Never add a second copy of a classifier, comparator, or sanitiser. Extract and share.
- **A unit test of a predicate passes while its caller ignores it.** Prove the wiring, or grep for it structurally.
- **Sandbox every path a suite writes, exported once at the top of the suite**, before anything that resolves it is sourced.
- **Resolve overrides at call time, not source time.**
- **node runs at most once per interval.** No design may spawn a process per request or per redraw.
- umask here is 002, so a plain write lands 0664. Anything holding a secret needs an explicit `0600`.
- In the Bash tool's shell `tmux` and `cat` are oh-my-zsh aliases: use `/usr/bin/tmux` and `/usr/bin/cat`.
- Tests run as `node --test tmarchy/test/*.js` (the glob; the bare directory fails with MODULE_NOT_FOUND on node 22).
- Port **8787**. 3458 and 3459 are taken by `cardputer-bridge` and `otto-imessage`.
- **`tmarchy-selftest` conventions, verified before execution.** The suite
  defines exactly `pass "<name>"`, `fail "<name>" "<expected>" "<actual>"` and
  `assert_eq "<name>" "<expected>" "<actual>"` — **the name comes FIRST**.
  There is no `section`, no `ok`, no `assert_match` and no `assert_no_match`;
  sections are a plain `echo "name"` plus a `# --- name ---` comment, and the
  file ends `exit "$FAILED"`. Tasks 4-6 add `assert_match` and
  `assert_no_match` beside `assert_eq`, in that same name-first shape. Waiting
  uses `sleep 0.1` inside a poll loop, as `render_status` at :167 already does
  — `read -t 0.1 </dev/null` does NOT sleep, it returns at once on EOF.
- Palette tokens come from `~/.local/state/tmarchy/current.sh`; the firmware hardcodes no colours.

## Correction to the spec, found while planning

The spec says `lib/dashboard.js` sorts. **It must not.** The exact sort the spec
describes already exists inside `scout.js`'s `encodeAgentRows` — state rank, then
longest-in-state, with a missing timestamp sorting LAST ("we do not know" is not
"has waited longest"). A second copy in `dashboard.js` would let the display order
agents differently from the sidebar. Task 1 extracts it instead.

Two shapes also differ more than the spec assumed, and Task 2 must reconcile them:

| | `paneRows()` | `readProviders()` |
| --- | --- | --- |
| identity | `pane` | `key` (producer-prefixed) |
| label | **absent** — resolved by the caller from `windowNames` | present, already sanitised |
| age | `since` (epoch ms, or `null`) | **absent entirely** |
| extras | `windowId`, `detail` | `subagents`, `agentType`, `icon`, `producer` |

A provider agent therefore has **no age**, and the roster must not invent one —
same reasoning that kept `lastToolError` off the sidebar. It sorts last within its
state group, which the extracted comparator already does correctly.

---

### Task 1: Extract the agent comparator and detail sanitiser

`roster.js` and `dashboard.js` both need the ordering rule and the control-byte
sanitiser that currently live as module-private helpers inside `scout.js`.
Exporting them is a prerequisite for every later task, and `encodeAgentRows`
must keep using them so the sidebar and the display can never disagree.

**Files:**
- Modify: `tmarchy/lib/scout.js` (`AGENT_RANK` at :402, the sort inside `encodeAgentRows` at :444-455, `flattenDetail`)
- Test: `tmarchy/test/scout.test.js`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `AGENT_RANK: { wait: 0, busy: 1, done: 2, idle: 3 }`
  - `compareAgents(a, b) -> number` — orders `{state, since}` objects. State rank ascending; within a state, smaller `since` first; a falsy `since` sorts last.
  - `flattenDetail(raw) -> string` — collapses control bytes and runs of whitespace to single spaces, trims, truncates to `DETAIL_MAX` (160).

- [ ] **Step 1: Write the failing test**

Add to `tmarchy/test/scout.test.js`:

```js
const { compareAgents, AGENT_RANK, flattenDetail } = require('../lib/scout')

test('compareAgents is the ONE ordering rule: wait first, longest in state first', () => {
  const rows = [
    { state: 'idle', since: 1000 },
    { state: 'wait', since: 5000 },
    { state: 'wait', since: 2000 },
    { state: 'busy', since: 9000 },
  ]
  const got = rows.slice().sort(compareAgents).map((r) => `${r.state}@${r.since}`)
  assert.deepStrictEqual(got, ['wait@2000', 'wait@5000', 'busy@9000', 'idle@1000'],
    'compareAgents must rank by state then put the longest-waiting first')
})

test('compareAgents sorts an unknown age LAST in its group, because we-do-not-know is not longest', () => {
  const rows = [
    { state: 'wait', since: null },
    { state: 'wait', since: 8000 },
  ]
  const got = rows.slice().sort(compareAgents).map((r) => r.since)
  assert.deepStrictEqual(got, [8000, null],
    'a provider agent with no timestamp must not outrank a pane agent that has waited')
})

test('encodeAgentRows orders via the SHARED comparator, not a private copy', () => {
  const src = fs.readFileSync(require.resolve('../lib/scout'), 'utf8')
  const body = src.slice(src.indexOf('function encodeAgentRows'))
  assert.ok(/\.sort\(compareAgents\)/.test(body),
    'encodeAgentRows must call .sort(compareAgents) so the sidebar and the dashboard cannot diverge')
})

test('flattenDetail is exported and replaces control bytes rather than deleting them', () => {
  assert.strictEqual(flattenDetail('rm /x\nand more'), 'rm /x and more',
    'a newline must become a space, so two words do not fuse into one')
  assert.strictEqual(flattenDetail('a\u001fb'), 'a b',
    'the row separator itself must not survive inside a field')
})
```

- [ ] **Step 2: Run the tests to verify they fail**

```bash
cd /home/krezel/.homedir && node --test tmarchy/test/scout.test.js 2>&1 | tail -20
```

Expected: FAIL — `compareAgents is not a function`, and the structural test fails because `encodeAgentRows` still has an inline comparator.

- [ ] **Step 3: Extract the comparator and export both helpers**

In `tmarchy/lib/scout.js`, beside `AGENT_RANK`:

```js
// The ONE ordering rule for agent rows. Extracted from encodeAgentRows so the
// sidebar, the bar and tmarchy-dashboard cannot order agents differently --
// the invisible kind of drift, where the display says "2 waiting" in a
// different order than prefix + A does.
function compareAgents(a, b) {
  const r = (AGENT_RANK[a.state] ?? 9) - (AGENT_RANK[b.state] ?? 9)
  if (r) return r
  // Longest in state first. A missing timestamp sorts LAST within its group,
  // not first: "we do not know" is not "has waited longest". A provider agent
  // from agents.d has no timestamp at all, which is exactly this case.
  return (a.since || Infinity) - (b.since || Infinity)
}
```

Replace the inline sort in `encodeAgentRows` with `.sort(compareAgents)`, deleting the arrow function and its comment (the comment moves to `compareAgents`).

Add `compareAgents`, `AGENT_RANK` and `flattenDetail` to `module.exports`.

- [ ] **Step 4: Run the tests to verify they pass**

```bash
cd /home/krezel/.homedir && node --test tmarchy/test/*.js 2>&1 | tail -8
```

Expected: all pass, including the pre-existing `an unknown timestamp sorts last in its group, not first`, which protects this refactor.

- [ ] **Step 5: Sabotage-prove each assertion**

Run each sabotage, confirm the NAMED assertion fails, then revert and confirm green.

| Sabotage | Must fail |
| --- | --- |
| In `compareAgents`, change `(a.since \|\| Infinity)` to `(a.since \|\| 0)` | `compareAgents sorts an unknown age LAST in its group…` |
| In `compareAgents`, `return r` → `return -r` | `compareAgents is the ONE ordering rule…` |
| In `encodeAgentRows`, restore an inline `.sort((a,b) => ...)` copy | `encodeAgentRows orders via the SHARED comparator…` |
| In `flattenDetail`, `replace(/[\x00-\x1f\x7f]+/g, ' ')` → `, '')` | `flattenDetail is exported and replaces control bytes…` |

- [ ] **Step 6: Commit**

```bash
cd /home/krezel/.homedir
git add tmarchy/lib/scout.js tmarchy/test/scout.test.js
git commit -m "scout: the agent ordering rule and detail sanitiser get one home"
```

---

### Task 2: lib/roster.js — the merged agent roster

The blind spot this project exists to close: a waiting provider agent appears in
neither the bar nor the sidebar, because only `bin/tmarchy-saver` concatenates
`readProviders()` with scout's panes. This is that merge, as one function.

**Files:**
- Create: `tmarchy/lib/roster.js`
- Test: `tmarchy/test/roster.test.js`

**Interfaces:**
- Consumes: `compareAgents`, `flattenDetail` (Task 1); `scoutRows` and `readProviders` as sources, called only from `liveRoster`.
- Produces:
  - `mergeRoster({ panes, providers, windowNames, now }) -> Agent[]`, pure, sorted by `compareAgents`.
  - `liveRoster({ now }) -> { agents, sourceAge }` — gathers from scout, `readProviders()` and tmux window names, then calls `mergeRoster`.
  - `Agent = { id, state, since, seconds, label, detail, pane, producer, subagents }`, where `seconds` is `null` when `since` is null and `id` is the provider `key` or `pane:<paneId>`.

- [ ] **Step 1: Write the failing test**

Create `tmarchy/test/roster.test.js`:

```js
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const { mergeRoster } = require('../lib/roster')

const pane = (o) => Object.assign({ pane: '%1', state: 'busy', windowId: '@0', since: 1000, detail: '' }, o)
const prov = (o) => Object.assign({ key: 'otto:goal:x', label: 'goal-x', state: 'wait', subagents: 0, pane: null, agentType: 'claude', producer: 'otto', icon: '' }, o)
const NAMES = new Map([['@0', 'homedir'], ['@1', 'otto']])

test('a waiting provider agent reaches the roster — the blind spot this closes', () => {
  const got = mergeRoster({ panes: [pane({ state: 'busy' })], providers: [prov({ state: 'wait' })], windowNames: NAMES })
  const waiting = got.filter((a) => a.state === 'wait').map((a) => a.label)
  assert.deepStrictEqual(waiting, ['goal-x'],
    'a provider agent in wait must appear in the roster; the bar and sidebar both miss it')
})

test('a waiting provider agent still sorts after a pane agent that has a known age', () => {
  const got = mergeRoster({
    panes: [pane({ state: 'wait', since: 5000 })],
    providers: [prov({ state: 'wait' })],
    windowNames: NAMES,
  })
  assert.deepStrictEqual(got.map((a) => a.label), ['homedir', 'goal-x'],
    'an ageless provider agent must not outrank a pane agent known to have waited')
})

test('a pane row takes its label from the window name, and its pane id when there is none', () => {
  const got = mergeRoster({ panes: [pane({ windowId: '@0' }), pane({ pane: '%9', windowId: '@7' })], windowNames: NAMES })
  assert.deepStrictEqual(got.map((a) => a.label), ['homedir', '%9'],
    'an unknown windowId must fall back to the pane id, never to an empty label')
})

test('a control byte in a window name cannot reach the label', () => {
  const got = mergeRoster({ panes: [pane({ windowId: '@0' })], windowNames: new Map([['@0', 'home\u001bdir']]) })
  assert.strictEqual(got[0].label, 'home dir',
    'an escape sequence in a window name must be flattened before it is served')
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
    'an unknown age must be null, so the display can omit it rather than print 0s')
})

test('seconds is derived from since against the clock passed in', () => {
  const got = mergeRoster({ panes: [pane({ since: 10000 })], windowNames: NAMES, now: 70000 })
  assert.strictEqual(got[0].seconds, 60, 'seconds must be (now - since) in whole seconds')
})

test('mergeRoster is pure: it reads no files and calls no tmux', () => {
  const src = fs.readFileSync(require.resolve('../lib/roster'), 'utf8')
  const body = src.slice(src.indexOf('function mergeRoster'), src.indexOf('function liveRoster'))
  assert.ok(!/readFileSync|execFileSync|spawnSync/.test(body),
    'mergeRoster must take data as arguments so the suite never touches the live tmux server')
})

test('mergeRoster orders via the shared comparator, not a private copy', () => {
  const src = fs.readFileSync(require.resolve('../lib/roster'), 'utf8')
  assert.ok(/compareAgents/.test(src),
    'roster.js must sort with scout.js compareAgents so every surface agrees on order')
})
```

- [ ] **Step 2: Run the test to verify it fails**

```bash
cd /home/krezel/.homedir && node --test tmarchy/test/roster.test.js 2>&1 | tail -15
```

Expected: FAIL — `Cannot find module '../lib/roster'`.

- [ ] **Step 3: Write the implementation**

Create `tmarchy/lib/roster.js`:

```js
// roster.js -- THE merged list of every agent, with a pane or without one.
//
// tmarchy has had two agent sources and no merged view: lib/scout.js for
// agents with a tmux pane, and lib/agents.js readProviders() for the
// agents.d/<producer>.json drop directory. Only bin/tmarchy-saver
// concatenated them, so on 2026-11-28 an otto goal agent sat in `wait` while
// @bar-agents said "1 busy" and the sidebar's @agents-rows listed five panes,
// none waiting. README.md:285 names the seam; this file closes it.
//
// mergeRoster is PURE -- it takes data, never sources -- so the suite can
// exercise every merge case without a tmux server or a real drop directory.
// liveRoster is the thin gatherer that feeds it.
const { compareAgents, flattenDetail, scoutRows } = require('./scout')
const { readProviders } = require('./agents')
const { tmux } = require('./tmux')

// A label is drawn on a terminal AND on a device framebuffer, so a control
// byte in a window name is flattened before it is ever served -- the
// bin/tmux-files lesson, which applies twice over here.
function labelFor(row, windowNames) {
  const raw = windowNames.get(row.windowId) || row.pane || ''
  return flattenDetail(raw) || String(row.pane || '?')
}

function mergeRoster({ panes = [], providers = [], windowNames = new Map(), now = Date.now() } = {}) {
  const out = []
  const claimed = new Set()

  // Scout first: it owns the state of any pane it can see. A provider that
  // names the same pane is the same agent described twice, and the pane
  // reading is the fresher of the two.
  for (const r of panes) {
    if (r.pane) claimed.add(r.pane)
    out.push({
      id: `pane:${r.pane}`,
      state: r.state,
      since: r.since || null,
      seconds: r.since ? Math.max(0, Math.floor((now - r.since) / 1000)) : null,
      label: labelFor(r, windowNames),
      detail: flattenDetail(r.detail),
      pane: r.pane || null,
      producer: null,
      subagents: 0,
    })
  }

  for (const a of providers) {
    if (a.pane && claimed.has(a.pane)) continue
    out.push({
      id: a.key,
      state: a.state,
      // Providers carry no timestamp, and one is NOT invented here. An age
      // this file made up would read exactly like a measured one -- the same
      // reasoning that kept lastToolError off the sidebar.
      since: null,
      seconds: null,
      label: flattenDetail(a.label),
      detail: '',
      pane: a.pane || null,
      producer: a.producer || null,
      subagents: a.subagents || 0,
    })
  }

  return out.sort(compareAgents)
}

// Everything impure, in one place: scout's panes, the drop directory, and the
// window names that turn a windowId into a label.
function liveRoster({ now = Date.now() } = {}) {
  // scoutRows() returns the rows ARRAY, or null when scout's libraries will
  // not load. NOT an object with a .rows -- reading `.rows` off the array
  // yields undefined and therefore a silently EMPTY roster, which on a
  // dashboard reads as the reassuring "nothing needs you".
  const panes = scoutRows() || []

  const windowNames = new Map()
  for (const line of String(tmux(['list-windows', '-a', '-F', '#{window_id} #{window_name}']) || '')
    .trim().split('\n')) {
    if (!line) continue
    const sp = line.indexOf(' ')
    if (sp > 0) windowNames.set(line.slice(0, sp), line.slice(sp + 1))
  }

  let providers = []
  // readProviders never throws, but a require-time failure of agents.js would,
  // and one bad producer must never blank the whole roster.
  try { providers = readProviders({ now }) } catch { providers = [] }

  const agents = mergeRoster({ panes, providers, windowNames, now })

  // The age of the freshest thing we know, so a frozen status.json cannot be
  // served as a confident "all idle".
  const newest = agents.reduce((m, a) => (a.since && a.since > m ? a.since : m), 0)
  const sourceAge = newest ? Math.max(0, Math.floor((now - newest) / 1000)) : null

  return { agents, sourceAge }
}

module.exports = { mergeRoster, liveRoster, labelFor }
```

- [ ] **Step 4: Run the test to verify it passes**

```bash
cd /home/krezel/.homedir && node --test tmarchy/test/*.js 2>&1 | tail -8
```

- [ ] **Step 5: Sabotage-prove each assertion**

| Sabotage | Must fail |
| --- | --- |
| Drop the `for (const a of providers)` loop | `a waiting provider agent reaches the roster — the blind spot this closes` |
| In the provider branch, `since: null` → `since: now` | `a waiting provider agent still sorts after a pane agent that has a known age` |
| In `labelFor`, drop the `\|\| String(row.pane \|\| '?')` fallback | `a pane row takes its label from the window name, and its pane id when there is none` |
| In `labelFor`, `flattenDetail(raw)` → `String(raw)` | `a control byte in a window name cannot reach the label` |
| Delete the `if (a.pane && claimed.has(a.pane)) continue` guard | `a provider naming a pane scout already reported is ONE agent, not two` |
| In the provider branch, `seconds: null` → `seconds: 0` | `seconds is null when the age is unknown, never 0 and never negative` |
| `Math.floor((now - r.since) / 1000)` → `/ 100` | `seconds is derived from since against the clock passed in` |
| Add `fs.readFileSync('/etc/hostname')` inside `mergeRoster` | `mergeRoster is pure: it reads no files and calls no tmux` |
| `out.sort(compareAgents)` → `out.sort(() => 0)` | `mergeRoster orders via the shared comparator…` |

- [ ] **Step 6: Verify against the live blind spot**

```bash
cd /home/krezel/.homedir && node -e '
const { liveRoster } = require("./tmarchy/lib/roster");
const { agents } = liveRoster();
console.log(agents.map(a => `${a.state} ${a.label} ${a.seconds ?? "-"}s ${a.producer ?? "pane"}`).join("\n"));
'
/usr/bin/tmux show-option -gqv @bar-agents
```

Expected: the roster lists every pane agent AND any live provider agent, waiting first — including a waiting provider the bar line omits.

- [ ] **Step 7: Commit**

```bash
cd /home/krezel/.homedir
git add tmarchy/lib/roster.js tmarchy/test/roster.test.js
git commit -m "tmarchy: one roster for agents with a pane and agents without"
```

---

### Task 3: lib/dashboard.js — the wire payload

Pure shaping: truncation, counts, palette, and the `hidden` count. No sorting
(Task 1 owns that) and no I/O beyond reading the palette file.

**Files:**
- Create: `tmarchy/lib/dashboard.js`
- Test: `tmarchy/test/dashboard.test.js`

**Interfaces:**
- Consumes: `Agent[]` and `sourceAge` from `liveRoster` (Task 2); `flattenDetail` (Task 1).
- Produces:
  - `DETAIL_COLS = 30`
  - `payload({ agents, sourceAge, palette, now, detail, limit }) -> object` — the `GET /agents` body.
  - `readPalette(statePath) -> object` — parses `TMARCHY_*` assignments out of `current.sh`.

- [ ] **Step 1: Write the failing test**

Create `tmarchy/test/dashboard.test.js`:

```js
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { payload, readPalette, DETAIL_COLS } = require('../lib/dashboard')

const A = (o) => Object.assign({ id: 'pane:%1', state: 'busy', since: 1000, seconds: 5, label: 'x', detail: '', pane: '%1', producer: null, subagents: 0 }, o)
const PAL = { bg: '#1a1b26', wait: '#f7768e' }
const base = { sourceAge: 3, palette: PAL, now: 1700000000000 }

test('detail is truncated to the width the screen can draw, with an ellipsis', () => {
  const long = 'Bash: ' + 'x'.repeat(80)
  const got = payload(Object.assign({ agents: [A({ detail: long })] }, base))
  assert.strictEqual(got.agents[0].detail.length, DETAIL_COLS,
    `detail must be exactly ${DETAIL_COLS} chars once truncated, so the firmware never has to`)
  assert.ok(got.agents[0].detail.endsWith('…'),
    'a truncated detail must end in an ellipsis so the cut is visible on the device')
})

test('a detail that fits is left exactly as it is', () => {
  const got = payload(Object.assign({ agents: [A({ detail: 'Bash: npm test' })] }, base))
  assert.strictEqual(got.agents[0].detail, 'Bash: npm test',
    'a short detail must not be padded, trimmed or ellipsised')
})

test('counts cover every state and name what did not fit', () => {
  const agents = [A({ state: 'wait' }), A({ state: 'wait' }), A({ state: 'busy' }), A({ state: 'idle' })]
  const got = payload(Object.assign({ agents, limit: 3 }, base))
  assert.deepStrictEqual(got.counts, { wait: 2, busy: 1, done: 0, idle: 1, hidden: 1 },
    'counts must describe the whole roster, including the rows the limit cut')
  assert.strictEqual(got.agents.length, 3, 'the limit must actually cap the array it reports on')
})

test('source_age rides through, because a frozen status.json must be visible', () => {
  const got = payload(Object.assign({ agents: [A()] }, base, { sourceAge: 404 }))
  assert.strictEqual(got.source_age, 404,
    'source_age must reach the device so it can refuse to draw stale state as current')
})

test('a null source_age is reported as null, not as zero', () => {
  const got = payload(Object.assign({ agents: [] }, base, { sourceAge: null }))
  assert.strictEqual(got.source_age, null,
    'unknown freshness must be null; 0 would read as "measured just now"')
})

test('the palette rides through so the firmware hardcodes no colours', () => {
  const got = payload(Object.assign({ agents: [A()] }, base))
  assert.strictEqual(got.palette.wait, '#f7768e',
    'the served palette must carry TMARCHY_WAIT so tmarchy-theme sync moves the display too')
})

test('detail:false omits command text entirely, for a LAN you do not trust', () => {
  const got = payload(Object.assign({ agents: [A({ detail: 'Bash: cat ~/.ssh/id_ed25519' })] }, base, { detail: false }))
  assert.strictEqual(got.agents[0].detail, '',
    'with detail disabled no command text may appear anywhere in the payload')
  assert.ok(!JSON.stringify(got).includes('id_ed25519'),
    'and it must not survive in some other field either')
})

test('a control byte cannot reach the wire even via the detail field', () => {
  const got = payload(Object.assign({ agents: [A({ detail: 'a\u001fb\u001ec' })] }, base))
  assert.strictEqual(got.agents[0].detail, 'a b c',
    'separator bytes must be flattened: this payload also feeds a terminal-adjacent consumer')
})

test('readPalette parses the live state file shape', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmarchy-pal-'))
  const f = path.join(dir, 'current.sh')
  fs.writeFileSync(f, "TMARCHY_THEME='tokyo-night'\nTMARCHY_WAIT='#f7768e'\nTMARCHY_BG='#1a1b26'\n")
  const got = readPalette(f)
  assert.strictEqual(got.wait, '#f7768e', 'readPalette must map TMARCHY_WAIT to wait')
  assert.strictEqual(got.bg, '#1a1b26', 'and carry bg through')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('readPalette falls back to a complete palette when the file is missing', () => {
  const got = readPalette('/nonexistent/current.sh')
  for (const k of ['bg', 'fg', 'wait', 'busy', 'done', 'idle']) {
    assert.ok(/^#[0-9a-f]{6}$/i.test(got[k]), `the fallback palette must define ${k} as a hex colour`)
  }
})
```

- [ ] **Step 2: Run the test to verify it fails**

```bash
cd /home/krezel/.homedir && node --test tmarchy/test/dashboard.test.js 2>&1 | tail -15
```

Expected: FAIL — `Cannot find module '../lib/dashboard'`.

- [ ] **Step 3: Write the implementation**

Create `tmarchy/lib/dashboard.js`:

```js
// dashboard.js -- the GET /agents payload, as a pure function.
//
// This file does three jobs the FIRMWARE should not have to: it truncates to
// the width the screen can draw, it strips control bytes, and it counts. A
// 240x320 device with no allocator to spare should receive text it can blit.
//
// It deliberately does NOT sort. The ordering rule lives in scout.js
// compareAgents, which roster.js already applied -- a second sort here is how
// the display and prefix + A would come to disagree.
const fs = require('fs')
const { flattenDetail } = require('./scout')

const DETAIL_COLS = 30
const STATES = ['wait', 'busy', 'done', 'idle']

// What a host with no tmarchy state renders. Tokyo-night, matching the bar,
// nvim and bat -- so a missing state file degrades to the right look rather
// than to black on black.
const FALLBACK_PALETTE = {
  bg: '#1a1b26', fg: '#c0caf5', dim: '#565f89', border: '#3b4261',
  accent: '#7aa2f7', wait: '#f7768e', busy: '#e0af68', done: '#9ece6a',
  idle: '#565f89',
}

const KEYS = {
  TMARCHY_BG: 'bg', TMARCHY_FG: 'fg', TMARCHY_DIM: 'dim', TMARCHY_BORDER: 'border',
  TMARCHY_ACCENT: 'accent', TMARCHY_WAIT: 'wait', TMARCHY_BUSY: 'busy',
  TMARCHY_DONE: 'done',
}

// Resolved at CALL time, never at require time: tmarchy-theme sync rewrites
// this file, and a palette captured when the service started would pin the
// display to whatever theme was live at boot (the tmux-gen CLAUDE_BIN lesson).
function readPalette(statePath) {
  const out = Object.assign({}, FALLBACK_PALETTE)
  let text
  try { text = fs.readFileSync(statePath, 'utf8') } catch { return out }
  for (const line of text.split('\n')) {
    const m = /^([A-Z_]+)='?(#[0-9a-fA-F]{6})'?\s*$/.exec(line.trim())
    if (!m) continue
    const key = KEYS[m[1]]
    if (key) out[key] = m[2]
  }
  out.idle = out.dim
  return out
}

function truncate(s, n) {
  const flat = flattenDetail(s)
  return flat.length <= n ? flat : flat.slice(0, n - 1) + '…'
}

function payload({ agents = [], sourceAge = null, palette = FALLBACK_PALETTE, now = Date.now(), detail = true, limit = 24 } = {}) {
  const counts = { wait: 0, busy: 0, done: 0, idle: 0, hidden: 0 }
  for (const a of agents) if (STATES.includes(a.state)) counts[a.state]++

  const shown = agents.slice(0, limit)
  counts.hidden = agents.length - shown.length

  return {
    generated_at: Math.floor(now / 1000),
    // null, not 0: "we do not know how fresh this is" and "measured this
    // second" are different answers, and 0 is the dangerous one to guess.
    source_age: sourceAge === null || sourceAge === undefined ? null : sourceAge,
    counts,
    palette,
    agents: shown.map((a) => ({
      state: a.state,
      seconds: a.seconds === null || a.seconds === undefined ? null : a.seconds,
      label: truncate(a.label, DETAIL_COLS),
      detail: detail ? truncate(a.detail, DETAIL_COLS) : '',
      pane: a.pane || null,
      producer: a.producer || null,
    })),
  }
}

module.exports = { payload, readPalette, truncate, DETAIL_COLS, FALLBACK_PALETTE }
```

- [ ] **Step 4: Run the test to verify it passes**

```bash
cd /home/krezel/.homedir && node --test tmarchy/test/*.js 2>&1 | tail -8
```

- [ ] **Step 5: Sabotage-prove each assertion**

| Sabotage | Must fail |
| --- | --- |
| `truncate`: drop the `+ '…'` | `detail is truncated to the width the screen can draw, with an ellipsis` |
| `truncate`: always `slice(0, n - 1)` | `a detail that fits is left exactly as it is` |
| `counts.hidden = 0` | `counts cover every state and name what did not fit` |
| `agents.slice(0, limit)` → `agents.slice()` | `counts cover every state and name what did not fit` (its length assertion) |
| `source_age: 0` | `source_age rides through…` |
| `sourceAge === null ? 0 : sourceAge` | `a null source_age is reported as null, not as zero` |
| Drop `palette` from the returned object | `the palette rides through…` |
| `detail ? … : ''` → always include | `detail:false omits command text entirely…` |
| `truncate`: `flattenDetail(s)` → `String(s)` | `a control byte cannot reach the wire even via the detail field` |
| `readPalette`: regex `[A-Z_]+` → `[A-Z]+` | `readPalette parses the live state file shape` |
| `readPalette`: `catch { return {} }` | `readPalette falls back to a complete palette when the file is missing` |

- [ ] **Step 6: Commit**

```bash
cd /home/krezel/.homedir
git add tmarchy/lib/dashboard.js tmarchy/test/dashboard.test.js
git commit -m "tmarchy: the dashboard wire payload, shaped once on the server"
```

---

### Task 4: tmarchy/bin/tmarchy-dashboard — the service

Long-lived HTTP server: `GET /agents`, token-gated `GET /health`, a cache floor
that holds the fork-storm invariant, and bearer auth copied from
`cardputer-bridge`.

**Files:**
- Create: `tmarchy/bin/tmarchy-dashboard` (mode 0755)
- Modify: `tmarchy/bin/tmarchy-selftest` (new section at the end)

**Interfaces:**
- Consumes: `liveRoster` (Task 2); `payload`, `readPalette` (Task 3).
- Produces: `GET /agents` and `GET /health`. Env: `TMARCHY_DASHBOARD_PORT` (8787), `_BIND`, `_TOKENS`, `_MIN_INTERVAL`, `_DETAIL`, `_STATE`.

- [ ] **Step 1: Write the implementation**

Create `tmarchy/bin/tmarchy-dashboard`:

```js
#!/usr/bin/env node
// tmarchy-dashboard -- serves the agent roster to the ESP32 displays on the LAN.
//
//   GET /agents    -> the roster payload        (Authorization: Bearer <token>)
//   GET /health    -> { ok: true }              (token-gated, like cardputer-bridge)
//
// WHY A LONG-LIVED PROCESS. The obvious version shells out to
// tmux-agents-rows --json per request. At a 2s poll from three displays that
// is a node spawn every ~700ms forever -- the 2026-08-21 fork-storm shape,
// whose governing invariant is that node runs at most once per interval. So
// this process holds the roster and serves it from a cache with a floor: any
// number of devices polling at any rate cost at most one recompute per
// MIN_INTERVAL. Same reasoning as tmarchy-tick-guard.
//
// AUTH is lifted from /opt/otto/scripts/cardputer-bridge.js, which already
// solved this for the Cardputer and the StickS3: per-device bearer tokens in
// their own file, re-read per request so revoking takes effect without a
// restart, failing CLOSED when the file is unreadable, and never logging the
// token itself. The counter-example is in this house too --
// smart-weather-clock serves an unauthenticated UI with its API key in the
// page body, written up as a defect in ai-host-management.
//
// Run:  pm2 start bin/tmarchy-dashboard --name tmarchy-dashboard && pm2 save
const http = require('http')
const fs = require('fs')
const path = require('path')
const os = require('os')

const HERE = path.dirname(fs.realpathSync(__filename))
const { liveRoster } = require(path.join(HERE, '..', 'lib', 'roster'))
const { payload, readPalette } = require(path.join(HERE, '..', 'lib', 'dashboard'))

const PORT = parseInt(process.env.TMARCHY_DASHBOARD_PORT || '8787', 10)
const BIND = process.env.TMARCHY_DASHBOARD_BIND || '0.0.0.0'
const TOKENS = process.env.TMARCHY_DASHBOARD_TOKENS ||
  path.join(os.homedir(), '.config', 'tmarchy', 'dashboard-tokens.json')
const MIN_INTERVAL = parseInt(process.env.TMARCHY_DASHBOARD_MIN_INTERVAL || '2000', 10)
const WANT_DETAIL = process.env.TMARCHY_DASHBOARD_DETAIL !== '0'
const STATE = process.env.TMARCHY_DASHBOARD_STATE ||
  path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'),
    'tmarchy', 'current.sh')

// --- auth ------------------------------------------------------------------
// Re-read per request ON PURPOSE: revoking a device must not need a restart.
// Returns the device name for a valid token, else null. A missing or
// unreadable file means NO valid tokens -- fail closed, never fail open.
function deviceFor(token) {
  if (!token) return null
  let map
  try { map = JSON.parse(fs.readFileSync(TOKENS, 'utf8')) } catch { return null }
  if (!map || typeof map !== 'object') return null
  const entry = map[token]
  if (!entry || typeof entry !== 'object') return null
  return typeof entry.device === 'string' && entry.device ? entry.device : 'unnamed'
}

function bearer(req) {
  const h = req.headers.authorization || ''
  const m = /^Bearer\s+(.+)$/i.exec(h.trim())
  return m ? m[1].trim() : ''
}

// --- the cache floor -------------------------------------------------------
let cache = null, cachedAt = 0
function roster(now) {
  if (cache && now - cachedAt < MIN_INTERVAL) return cache
  cache = liveRoster({ now })
  cachedAt = now
  return cache
}

const json = (res, code, body) => {
  const text = JSON.stringify(body)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  })
  res.end(text)
}

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0]
  const device = deviceFor(bearer(req))

  if (!device) {
    // The token is NEVER echoed or logged -- only that one was refused.
    process.stdout.write(`[auth] refused ${req.method} ${url}\n`)
    return json(res, 401, { error: 'unauthorized' })
  }
  if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })

  if (url === '/health') return json(res, 200, { ok: true, device })

  if (url === '/agents') {
    const now = Date.now()
    const { agents, sourceAge } = roster(now)
    return json(res, 200, payload({
      agents, sourceAge, now, detail: WANT_DETAIL, palette: readPalette(STATE),
    }))
  }

  return json(res, 404, { error: 'not found' })
})

server.listen(PORT, BIND, () => {
  process.stdout.write(
    `tmarchy-dashboard on ${BIND}:${PORT}  tokens=${TOKENS}  floor=${MIN_INTERVAL}ms  detail=${WANT_DETAIL}\n`)
})
```

Then: `chmod 755 tmarchy/bin/tmarchy-dashboard`

- [ ] **Step 2: Write the failing selftest section**

Append to `tmarchy/bin/tmarchy-selftest`, using the file's existing `section`/`assert_eq`/`assert_match` helpers and its sandbox discipline (every path exported at the top, before anything resolves it). Add `assert_no_match` beside `assert_match`, in the same reporting shape, if it does not exist.

```bash
# --- tmarchy-dashboard ------------------------------------------------------
# The service holds two properties no unit test can reach: that the cache floor
# really floors (the fork-storm invariant), and that auth fails CLOSED.
section "tmarchy-dashboard"

DASH_DIR="$TMPROOT/dash"
mkdir -p "$DASH_DIR"
DASH_TOKENS="$DASH_DIR/tokens.json"
printf '%s\n' '{"t0k3n":{"device":"cyd-1"}}' > "$DASH_TOKENS"
chmod 600 "$DASH_TOKENS"
DASH_PORT=18787

TMARCHY_DASHBOARD_PORT="$DASH_PORT" \
TMARCHY_DASHBOARD_BIND=127.0.0.1 \
TMARCHY_DASHBOARD_TOKENS="$DASH_TOKENS" \
TMARCHY_DASHBOARD_MIN_INTERVAL=60000 \
TMARCHY_DASHBOARD_FW="$DASH_DIR/cyd.bin" \
	"$DIR/bin/tmarchy-dashboard" > "$DASH_DIR/out.log" 2>&1 &
DASH_PID=$!
trap 'kill "$DASH_PID" 2>/dev/null' EXIT

# Wait for the port rather than sleeping: a fixed margin tuned on an idle box
# is the flake this repo has already paid for.
for _ in $(seq 1 50); do
	curl -sf -o /dev/null "http://127.0.0.1:$DASH_PORT/health" \
		-H 'Authorization: Bearer t0k3n' && break
	read -r -t 0.1 </dev/null 2>/dev/null || :
done

code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$DASH_PORT/agents")"
assert_eq "401" "$code" "a request with no token is refused"

code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$DASH_PORT/agents" \
	-H 'Authorization: Bearer wrongtoken')"
assert_eq "401" "$code" "a request with a wrong token is refused"

code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$DASH_PORT/health")"
assert_eq "401" "$code" "/health is token-gated too, not an open liveness probe"

body="$(curl -s "http://127.0.0.1:$DASH_PORT/agents" -H 'Authorization: Bearer t0k3n')"
assert_match '"counts"' "$body" "a request with a good token gets the roster payload"
assert_match '"source_age"' "$body" "and the payload carries source_age"
assert_match '"wait":"#' "$body" "and the served palette, so the firmware hardcodes no colours"

assert_no_match 'wrongtoken' "$(/usr/bin/cat "$DASH_DIR/out.log")" \
	"a refused token is never written to the log"
assert_match 'refused' "$(/usr/bin/cat "$DASH_DIR/out.log")" \
	"but the refusal itself IS logged"

# The floor: with MIN_INTERVAL=60s, two requests must report the SAME
# generated_at, proving the second was served from cache rather than
# recomputing. This is the fork-storm invariant, asserted.
a="$(curl -s "http://127.0.0.1:$DASH_PORT/agents" -H 'Authorization: Bearer t0k3n' |
	sed -n 's/.*"generated_at":\([0-9]*\).*/\1/p')"
b="$(curl -s "http://127.0.0.1:$DASH_PORT/agents" -H 'Authorization: Bearer t0k3n' |
	sed -n 's/.*"generated_at":\([0-9]*\).*/\1/p')"
assert_eq "$a" "$b" "two requests inside the floor are served from one computation"

# Fail CLOSED: an unreadable token file must deny, never allow.
chmod 000 "$DASH_TOKENS"
code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$DASH_PORT/agents" \
	-H 'Authorization: Bearer t0k3n')"
assert_eq "401" "$code" "an unreadable token file denies every request"
chmod 600 "$DASH_TOKENS"

# And revoking takes effect with no restart, which is why the file is re-read.
printf '%s\n' '{}' > "$DASH_TOKENS"
code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$DASH_PORT/agents" \
	-H 'Authorization: Bearer t0k3n')"
assert_eq "401" "$code" "a revoked token stops working without restarting the service"
printf '%s\n' '{"t0k3n":{"device":"cyd-1"}}' > "$DASH_TOKENS"
```

Leave `DASH_PID` running and the trap in place: Task 5 appends its OTA checks to this same section and kills the service at the end.

- [ ] **Step 3: Run the selftest**

```bash
cd /home/krezel/.homedir && tmarchy/bin/tmarchy-selftest 2>&1 | tail -25
```

Expected: every new check ok, 0 FAIL.

- [ ] **Step 4: Sabotage-prove each assertion**

| Sabotage | Must fail |
| --- | --- |
| `deviceFor`: `catch { return 'cyd-1' }` | `an unreadable token file denies every request` |
| `deviceFor`: return a device for any token | `a request with a wrong token is refused` |
| Move the `/health` branch above the `if (!device)` check | `/health is token-gated too…` |
| Log `` `refused ${bearer(req)}` `` | `a refused token is never written to the log` |
| `roster()`: drop the floor, always recompute | `two requests inside the floor are served from one computation` |
| Memoize `deviceFor` in a module-level Map | `a revoked token stops working without restarting the service` |
| Call `payload()` without `palette` | `and the served palette, so the firmware hardcodes no colours` |

- [ ] **Step 5: Commit**

```bash
cd /home/krezel/.homedir
git add tmarchy/bin/tmarchy-dashboard tmarchy/bin/tmarchy-selftest
git commit -m "tmarchy: a dashboard service for the LAN displays"
```

---

### Task 5: OTA — GET /firmware/cyd.bin

With several units this is the difference between one physical visit per device
ever and unplugging three displays to change a font.
`ai-host-management/smart-weather-clock/CLAUDE.md` records the absence of an
update path as a defect; `cardputer-bridge` already solved it.

**Files:**
- Modify: `tmarchy/bin/tmarchy-dashboard`
- Modify: `tmarchy/bin/tmarchy-selftest` (same section as Task 4)

**Interfaces:**
- Produces: `GET /firmware/cyd.bin` (token-gated, `application/octet-stream`) and `X-Latest-FW` + `X-FW-MD5` on **every** response, so a device learns about an update on the poll it already makes.

- [ ] **Step 1: Write the implementation**

Add after the auth block in `tmarchy/bin/tmarchy-dashboard`:

```js
const crypto = require('crypto')
const FW_BIN = process.env.TMARCHY_DASHBOARD_FW ||
  path.join(os.homedir(), '.local', 'share', 'tmarchy', 'firmware', 'cyd.bin')
const FW_VERSION = process.env.TMARCHY_DASHBOARD_FW_VERSION || '0.1.0'

// md5 of the published image, cached by mtime+size so a 1MB file is not
// re-hashed on every 2s poll from every device.
let fwStamp = '', fwMd5 = ''
function firmwareMd5() {
  let st
  try { st = fs.statSync(FW_BIN) } catch { return '' }
  const stamp = `${st.mtimeMs}:${st.size}`
  if (stamp === fwStamp) return fwMd5
  try { fwMd5 = crypto.createHash('md5').update(fs.readFileSync(FW_BIN)).digest('hex') }
  catch { return '' }
  fwStamp = stamp
  return fwMd5
}
```

Add the two headers inside `json()`, after `cache-control`:

```js
    // Advertised on EVERY response, so a device learns about a new build on
    // its ordinary poll and never needs a separate version check.
    'x-latest-fw': FW_VERSION,
    'x-fw-md5': firmwareMd5(),
```

And the route, beside `/agents`:

```js
  if (url === '/firmware/cyd.bin') {
    let buf
    try { buf = fs.readFileSync(FW_BIN) } catch { return json(res, 404, { error: 'no firmware published' }) }
    process.stdout.write(`[ota] ${device} pulled ${FW_VERSION} (${buf.length} bytes)\n`)
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': buf.length,
      'x-latest-fw': FW_VERSION,
      'x-fw-md5': firmwareMd5(),
    })
    return res.end(buf)
  }
```

- [ ] **Step 2: Write the failing selftest checks**

Append to the dashboard section (the service is already running with `TMARCHY_DASHBOARD_FW="$DASH_DIR/cyd.bin"`, which does not yet exist):

```bash
# OTA. A device must learn about a new build from the poll it already makes.
hdrs="$(curl -sD - -o /dev/null "http://127.0.0.1:$DASH_PORT/agents" \
	-H 'Authorization: Bearer t0k3n')"
assert_match 'x-latest-fw:' "$hdrs" "every response advertises the firmware version"

code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$DASH_PORT/firmware/cyd.bin" \
	-H 'Authorization: Bearer t0k3n')"
assert_eq "404" "$code" "with no image published the firmware route 404s rather than serving empty"

code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$DASH_PORT/firmware/cyd.bin")"
assert_eq "401" "$code" "the firmware route is token-gated like everything else"

# Publish an image; no restart, because the route reads it per request.
printf 'FAKEFIRMWARE' > "$DASH_DIR/cyd.bin"
got="$(curl -s "http://127.0.0.1:$DASH_PORT/firmware/cyd.bin" -H 'Authorization: Bearer t0k3n')"
assert_eq "FAKEFIRMWARE" "$got" "the published image is served byte for byte"

want="$(printf 'FAKEFIRMWARE' | md5sum | cut -d' ' -f1)"
hdrs="$(curl -sD - -o /dev/null "http://127.0.0.1:$DASH_PORT/agents" \
	-H 'Authorization: Bearer t0k3n')"
assert_match "$want" "$hdrs" "the advertised md5 matches the served bytes"

kill "$DASH_PID" 2>/dev/null
trap - EXIT
```

- [ ] **Step 3: Run the selftest**

```bash
cd /home/krezel/.homedir && tmarchy/bin/tmarchy-selftest 2>&1 | tail -30
```

- [ ] **Step 4: Sabotage-prove each assertion**

| Sabotage | Must fail |
| --- | --- |
| Drop `x-latest-fw` from `json()` | `every response advertises the firmware version` |
| Firmware route: `catch { return json(res, 200, {}) }` | `with no image published the firmware route 404s…` |
| Put the firmware route above the auth check | `the firmware route is token-gated like everything else` |
| Serve `buf.slice(0, -1)` | `the published image is served byte for byte` |
| `firmwareMd5()`: return a constant | `the advertised md5 matches the served bytes` |

The `firmwareMd5()` mtime+size cache is a **performance** property with no
assertion here. Say so in the commit message rather than implying it is covered.

- [ ] **Step 5: Commit**

```bash
cd /home/krezel/.homedir
git add tmarchy/bin/tmarchy-dashboard tmarchy/bin/tmarchy-selftest
git commit -m "tmarchy-dashboard: OTA, so a display needs one physical visit ever

The md5 mtime+size cache is a performance property and is not asserted."
```

---

### Task 6: PATH symlink, pm2, and docs

**Files:**
- Create: `bin/tmarchy-dashboard` (symlink to `../tmarchy/bin/tmarchy-dashboard`)
- Create: `tmarchy/dashboard/README.md`
- Modify: `tmarchy/README.md`, `docs/claude/tmux.md`, `.gitignore`
- Test: `tmarchy/bin/tmarchy-selftest`

- [ ] **Step 1: Create the symlink and the ignore rule**

```bash
cd /home/krezel/.homedir
ln -s ../tmarchy/bin/tmarchy-dashboard bin/tmarchy-dashboard
printf '%s\n' 'tmarchy/dashboard/firmware/secrets.h' >> .gitignore
readlink bin/tmarchy-dashboard
```

- [ ] **Step 2: Write the failing structural checks**

Append to the dashboard section of `tmarchy/bin/tmarchy-selftest`:

```bash
assert_eq "../tmarchy/bin/tmarchy-dashboard" "$(readlink "$DIR/../bin/tmarchy-dashboard")" \
	"bin/tmarchy-dashboard is the committed PATH symlink, like bin/tmarchy-theme"
assert_match 'tmarchy/dashboard/firmware/secrets.h' "$(/usr/bin/cat "$DIR/../.gitignore")" \
	"the firmware's wifi credentials are gitignored"
if [ -x "$DIR/bin/tmarchy-dashboard" ]; then
	ok "the service is executable"
else
	fail "the service is executable"
fi
```

- [ ] **Step 3: Write the docs**

`tmarchy/dashboard/README.md`: what the device is; the pm2 line; the token file and its 0600; every env var with its default; the cardy flash path and why cardy cannot compile; the ILI9341-vs-ST7789 trap; and that `design/` holds the generated mocks.

`tmarchy/README.md`, a new section after "How to publish agents that are not tmux panes": `lib/roster.js` is the merged view, `readProviders()` alone is the raw source, and the bar's segment still counts **windows** so it still does not see provider agents.

`docs/claude/tmux.md`, sub-bullets recording: the blind spot and the date it was verified; that the ordering rule became `compareAgents` and why a second copy would be invisible drift; the cache floor as the fork-storm invariant applied to HTTP; and that cardy has 352 MB RAM and cannot compile.

- [ ] **Step 4: Run the full suite**

```bash
cd /home/krezel/.homedir
tmarchy/bin/tmarchy-selftest 2>&1 | tail -8
node --test tmarchy/test/*.js 2>&1 | tail -6
bin/homedir-doctor --quiet
```

- [ ] **Step 5: Start it under pm2**

```bash
cd /home/krezel/.homedir
mkdir -p ~/.config/tmarchy
node -e 'const c=require("crypto");console.log(JSON.stringify({[c.randomBytes(24).toString("base64url")]:{device:"cyd-1"}},null,2))' \
  > ~/.config/tmarchy/dashboard-tokens.json
chmod 600 ~/.config/tmarchy/dashboard-tokens.json   # umask is 002; be explicit
pm2 start bin/tmarchy-dashboard --name tmarchy-dashboard && pm2 save
pm2 logs tmarchy-dashboard --lines 5 --nostream
```

Verify end to end with the real token:

```bash
tok="$(node -e 'console.log(Object.keys(require(process.env.HOME+"/.config/tmarchy/dashboard-tokens.json"))[0])')"
curl -s "http://192.168.1.151:8787/agents" -H "Authorization: Bearer $tok" | head -c 400
```

- [ ] **Step 6: Commit**

```bash
cd /home/krezel/.homedir
git add bin/tmarchy-dashboard .gitignore tmarchy/dashboard/README.md \
        tmarchy/README.md docs/claude/tmux.md tmarchy/bin/tmarchy-selftest
git commit -m "tmarchy-dashboard: on PATH, under pm2, and documented"
```

---

### Task 7: fake-server — drive the display through every state

Built before the firmware so the firmware can be developed against it. It
produces the states that otherwise take days to observe.

**Files:**
- Create: `tmarchy/dashboard/firmware/fake-server` (mode 0755)

**Interfaces:**
- Produces: the same `GET /agents` contract as Task 4, on `:8788`, with `?scene=` selecting a fixture and `--die-after <n>` going silent after n requests.

- [ ] **Step 1: Write it**

```js
#!/usr/bin/env node
// fake-server -- serves fixed rosters so a real display can be driven through
// every state without waiting for one to occur. Each scene is a case the
// firmware must get right:
//
//   waiting   two waiting agents, the hero case
//   quiet     nobody waiting; busy rows take the slack
//   overflow  fourteen agents, so +N more is exercised
//   frozen    source_age 3600 -- the link is fine, scout is not
//   long      over-long labels and details, to prove truncation is server work
//   utf8      multi-byte names and a nerd-font glyph
//   theme     a different palette, to prove nothing is hardcoded
//   empty     no agents at all
//   providers an ageless provider agent beside a pane agent
//
//   ./fake-server                  # :8788, scene from ?scene=
//   ./fake-server --die-after 5    # answers 5 requests then goes silent,
//                                  # which is how NO LINK gets tested
const http = require('http')
const PORT = parseInt(process.env.FAKE_PORT || '8788', 10)
const dieAfter = (() => {
  const i = process.argv.indexOf('--die-after')
  return i > 0 ? parseInt(process.argv[i + 1], 10) : Infinity
})()

const PAL = { bg: '#1a1b26', fg: '#c0caf5', dim: '#565f89', border: '#3b4261',
  accent: '#7aa2f7', wait: '#f7768e', busy: '#e0af68', done: '#9ece6a', idle: '#565f89' }
const GRUV = { bg: '#282828', fg: '#ebdbb2', dim: '#928374', border: '#504945',
  accent: '#83a598', wait: '#fb4934', busy: '#fabd2f', done: '#b8bb26', idle: '#928374' }

const a = (state, label, seconds, detail = '', producer = null) =>
  ({ state, label, seconds, detail, pane: producer ? null : '%1', producer })

const many = () => {
  const out = []
  for (let i = 0; i < 4; i++) out.push(a('wait', `agent-${i}`, 60 * (i + 1), `Bash: step ${i}`))
  for (let i = 0; i < 4; i++) out.push(a('busy', `worker-${i}`, 30 + i, `Read: file-${i}.js`))
  for (let i = 0; i < 6; i++) out.push(a('idle', `quiet-${i}`, 3600 * (i + 1)))
  return out
}

const SCENES = {
  waiting: { source_age: 2, palette: PAL, agents: [
    a('wait', 'homedir', 184, 'Bash: npm test -- --watch'),
    a('wait', 'otto', 12, 'Edit: relay-governor.mjs'),
    a('busy', 'sylvies', 45, 'Read: scout.js'),
    a('idle', 'config', 32400), a('idle', 'Metcalf', 79200), a('idle', 'Metcalf', 79200)] },
  quiet: { source_age: 3, palette: PAL, agents: [
    a('busy', 'homedir', 61, 'Bash: git log --oneline'),
    a('busy', 'ai-host-mgmt', 20, 'Grep: cardputer-bridge'),
    a('done', 'otto', 240), a('idle', 'config', 32400), a('idle', 'Metcalf', 79200)] },
  overflow: { source_age: 1, palette: PAL, agents: many() },
  frozen: { source_age: 3600, palette: PAL, agents: [a('idle', 'homedir', 3600)] },
  long: { source_age: 2, palette: PAL, agents: [
    a('wait', 'a-very-long-window-name-indeed-yes', 90,
      'Bash: timeout 200 bin/some-really-long-command --with --flags')] },
  utf8: { source_age: 2, palette: PAL, agents: [
    a('wait', 'óäü-café-テスト', 45, 'Edit: über.js')] },
  theme: { source_age: 2, palette: GRUV, agents: [
    a('wait', 'homedir', 184, 'Bash: npm test'), a('busy', 'otto', 20, 'Read: x.js')] },
  empty: { source_age: null, palette: PAL, agents: [] },
  providers: { source_age: 2, palette: PAL, agents: [
    a('wait', 'goal-hf-manpack', null, '', 'otto'),
    a('busy', 'homedir', 30, 'Bash: make')] },
}

let served = 0
http.createServer((req, res) => {
  // Go SILENT rather than 500: a device must be driven into NO LINK by the
  // absence of an answer, which is what a dead server actually looks like.
  if (++served > dieAfter) { req.socket.destroy(); return }
  const u = new URL(req.url, 'http://x')
  const scene = SCENES[u.searchParams.get('scene') || 'waiting'] || SCENES.waiting
  const counts = { wait: 0, busy: 0, done: 0, idle: 0, hidden: 0 }
  for (const x of scene.agents) counts[x.state]++
  const shown = scene.agents.slice(0, 24)
  counts.hidden = scene.agents.length - shown.length
  const body = JSON.stringify({
    generated_at: Math.floor(Date.now() / 1000),
    source_age: scene.source_age, counts, palette: scene.palette, agents: shown,
  })
  res.writeHead(200, { 'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    'x-latest-fw': '0.1.0', 'x-fw-md5': '0'.repeat(32) })
  res.end(body)
}).listen(PORT, () => process.stdout.write(
  `fake-server on :${PORT}  scenes: ${Object.keys(SCENES).join(' ')}  die-after=${dieAfter}\n`))
```

Then: `chmod 755 tmarchy/dashboard/firmware/fake-server`

- [ ] **Step 2: Verify every scene answers**

```bash
cd /home/krezel/.homedir/tmarchy/dashboard/firmware
./fake-server & FP=$!
for s in waiting quiet overflow frozen long utf8 theme empty providers; do
  printf '%-10s ' "$s"
  curl -s "http://127.0.0.1:8788/agents?scene=$s" |
    node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);
      console.log(`agents=${j.agents.length} hidden=${j.counts.hidden} age=${j.source_age}`)})'
done
kill $FP
```

Expected: nine lines; `overflow` with `hidden` above 0, `frozen` with `age=3600`, `empty` with `age=null`.

- [ ] **Step 3: Commit**

```bash
cd /home/krezel/.homedir
git add tmarchy/dashboard/firmware/fake-server
git commit -m "tmarchy-dashboard: a fake server, so every display state is reachable in seconds"
```

---

### Task 8: Firmware — wifi, poll, draw, and the staleness rule

**Files:**
- Create: `tmarchy/dashboard/firmware/tmarchy-dashboard.ino`
- Create: `tmarchy/dashboard/firmware/secrets.h.example`
- Create: `tmarchy/dashboard/firmware/User_Setup_CYD.h` (vendored, provenance in a comment)

**Interfaces:**
- Consumes: the `GET /agents` contract (Tasks 4 and 7).
- Produces: a flashable image. Layout constants must equal those in
  `tmarchy/dashboard/design/make-mocks.js`: `HEAD 38`, `BODY_Y 40`, `BODY_H 253`,
  `FOOT 27`, `ROW1 18`, `ROW2 36`, `BAR 4`, `PAD 9`, `DETAIL_COLS 30`.

**Before writing code:** confirm the controller on the actual unit. Units sold
as ESP32-2432S028R ship with either an ILI9341 or an ST7789, and a generic
`User_Setup.h` gives a **white screen rather than an error**. Start from
`Setup303_CYD_ESP32-2432S028R.h` in `witnessmenow/ESP32-Cheap-Yellow-Display`.

- [ ] **Step 1: Write `secrets.h.example`**

```c
// Copy to secrets.h (gitignored) and fill in. secrets.h is never committed.
#define WIFI_SSID     "your-ssid"
#define WIFI_PASSWORD "your-password"
// The service, and this device's token from ~/.config/tmarchy/dashboard-tokens.json
#define DASH_HOST     "192.168.1.151"
#define DASH_PORT     8787
#define DASH_TOKEN    "paste-one-token-here"
#define FW_VERSION    "0.1.0"
```

- [ ] **Step 2: Write the sketch**

In this order, carrying the reasoning comments from the spec:

1. Includes, `secrets.h`, `TFT_eSPI tft`, and the layout `#define`s with a comment naming `design/make-mocks.js` as their source of truth.
2. `struct Palette` and `uint16_t rgb565(const char *hex)` converting `#rrggbb`, defaulting to tokyo-night per field — so the served palette drives every colour and nothing is hardcoded.
3. `struct Agent { char state[6]; char label[34]; char detail[34]; long seconds; }` and `Agent agents[14]`. Fixed buffers, no heap: truncation already happened on the server, which is why 34 bytes is enough.
4. `bool fetchRoster()` — `HTTPClient`, `Authorization: Bearer DASH_TOKEN`, 3s timeout, `ArduinoJson` into the fixed array. Returns false on any failure **without touching the existing array**, so a failed poll keeps the last good frame.
5. `drawHeader()`, `drawBody()`, `drawFooter()` — each repainting only its own band. `drawBody` implements the agents-first budget: commit one line per agent, then spend what is left on detail lines, `wait` first and `busy` second, and count the rest into `+N more`. A waiting agent is never cut to keep a quiet one.
6. **The staleness rule.** `lastOkMs`, `failCount`. Past 15s or 3 consecutive failures: repaint the body dimmed and draw the `NO LINK` band naming the host and the outage duration. Separately, a large `source_age` draws a `SOURCE STALE` band — the link being fine does not mean the data is. This is the firmware's most important correctness property.
7. `setup()` — `tft.init()`, `setRotation(0)`, backlight on GPIO 21, `WiFi.setAutoReconnect(true)`, and a visible "connecting" frame rather than a blank screen.
8. `loop()` — poll every `POLL_MS` (2000), repaint only bands whose content changed, `delay(50)`.

- [ ] **Step 3: Compile**

```bash
cd /home/krezel/.homedir/tmarchy/dashboard/firmware
arduino-cli compile --fqbn esp32:esp32:esp32 . 2>&1 | tail -20
```

Expected: `Sketch uses NNNNNN bytes`. Fix compile errors before flashing — a sketch that does not compile cannot be debugged on the device.

- [ ] **Step 4: Drive it against fake-server**

Point `DASH_HOST`/`DASH_PORT` at this box on `:8788`, then step through every scene and compare against `design/*.svg`:

| Scene | Must show |
| --- | --- |
| `waiting` | Two 2-line red rows above the rest; matches `state-waiting.svg` |
| `quiet` | No red; busy rows carry detail lines; matches `state-quiet.svg` |
| `overflow` | Every waiting row present, `+N more` at the bottom, no waiting agent cut |
| `long` | No text crosses the right edge; the server's ellipsis is visible |
| `utf8` | Multi-byte labels draw without garbage glyphs |
| `theme` | Every colour changes; nothing stays tokyo-night |
| `frozen` | `SOURCE STALE`, even though the link is healthy |
| `empty` | A designed empty state, not a blank screen |
| `--die-after 3` | `NO LINK` within 15s, old rows dimmed, outage duration counting up |

- [ ] **Step 5: Commit**

```bash
cd /home/krezel/.homedir
git add tmarchy/dashboard/firmware/tmarchy-dashboard.ino \
        tmarchy/dashboard/firmware/secrets.h.example \
        tmarchy/dashboard/firmware/User_Setup_CYD.h
git status --short tmarchy/dashboard/firmware/   # secrets.h must NOT appear
git commit -m "tmarchy-dashboard: the CYD firmware, with the staleness rule"
```

---

### Task 9: LED, touch, and the flash tool

**Files:**
- Modify: `tmarchy/dashboard/firmware/tmarchy-dashboard.ino`
- Create: `tmarchy/dashboard/tools/tmarchy-dashboard-flash` (mode 0755)

- [ ] **Step 1: Add the LED**

GPIO 4 red, 16 green, 17 blue. **Confirm the polarity on the first flash rather than assuming active-low:** drive red alone, look at the panel, then set the constant.

```c
// Red has exactly two meanings: an agent wants you, or the screen is lying
// (no link, or a stale source). Nothing else ever turns it red -- a red LED
// on a healthy system is a claim the device cannot walk back.
void setLed(bool anyWaiting, bool untrustworthy);
```

- [ ] **Step 2: Add touch, in two tiers**

```c
// Tier 1 needs NO calibration, because "was the screen touched" has no
// coordinates. Works on every unit out of the box:
//   - backlight dims to DIM_PWM after IDLE_MS (120000)
//   - ANY touch restores full brightness and consumes that tap
//
// Tier 2 needs per-unit calibration in NVS (Preferences, key "cyd.touchcal")
// so it survives a reflash:
//   - a tap on a row expands it: untruncated detail, pane id, exact age
//   - a second tap, or 10s, collapses it
//
// There is NO write path. A tap never changes anything on the box.
```

Enter calibration by holding the screen during boot; write the four points to NVS.

- [ ] **Step 3: Write the flash tool**

```bash
#!/usr/bin/env bash
# tmarchy-dashboard-flash -- compile here, flash there.
#
# cardy (M5Stack CardputerZero, Pi CM0, Debian 13 arm64) is the jump host but
# NOT the build host: 352 MB RAM with ~99 MB available will not run the xtensa
# toolchain. Compiling happens on this box; only the image crosses.
#
# Reached as `cardy` over Tailscale, NOT 192.168.1.117 -- ai-host-management
# records no DHCP reservation for it. `pi` is already in dialout, so no sudo,
# which cardy would prompt for anyway.
#
# Prerequisite the USER runs once (pip install is denied to the agent):
#   ssh cardy 'pipx install esptool || pip3 install --user --break-system-packages esptool'
set -euo pipefail
HOST="${CYD_FLASH_HOST:-cardy}"
PORT="${CYD_FLASH_PORT:-/dev/ttyUSB0}"
```

Then, in order: compile with `arduino-cli`; **refuse to continue if no `.bin` was produced**; `ssh "$HOST" 'command -v esptool'` and print the install line if it is missing; check the serial device exists on the host and name it if not; `scp` the image; `esptool --chip esp32 --port "$PORT" write_flash 0x10000 <image>`; and finally copy the image to `~/.local/share/tmarchy/firmware/cyd.bin` so OTA serves the same build that was just flashed.

- [ ] **Step 4: Verify it refuses safely before it is used for real**

```bash
cd /home/krezel/.homedir
CYD_FLASH_HOST=nonexistent-host tmarchy/dashboard/tools/tmarchy-dashboard-flash; echo "exit=$?"
```

Expected: a message naming the unreachable host and a non-zero exit — not a partial flash and not a stack trace.

- [ ] **Step 5: Full suite, then commit**

```bash
cd /home/krezel/.homedir
tmarchy/bin/tmarchy-selftest 2>&1 | tail -5
node --test tmarchy/test/*.js 2>&1 | tail -5
for f in bin/*-selftest tmarchy/bin/tmarchy-selftest; do
  printf '%-34s ' "$(basename "$f")"; "$f" 2>&1 | tail -1
done
bin/homedir-doctor --quiet
git add tmarchy/dashboard/firmware/tmarchy-dashboard.ino \
        tmarchy/dashboard/tools/tmarchy-dashboard-flash
git commit -m "tmarchy-dashboard: LED, read-only touch, and flashing through cardy"
```

---

## Self-review

**Spec coverage.** Each spec section maps to a task: the blind spot and
`roster.js` to Task 2; shaping, truncation and the palette to Task 3; the cache
floor, auth and `source_age` to Task 4; OTA to Task 5; pm2, the symlink and the
docs to Task 6; `fake-server` to Task 7; layout, the staleness rule and the
agents-first budget to Task 8; LED, touch and the cardy flash path to Task 9.
`design/` was complete before planning. The spec's **Open** items are out of
scope and listed below.

**One spec correction, recorded at the top:** the sort belongs to the extracted
`compareAgents` in `scout.js`, not to `dashboard.js`. Task 1 exists only because
of that, and the spec's shaping description should be read as *no sorting*.

**Type consistency.** The `Agent` shape from `mergeRoster` — `id`, `state`,
`since`, `seconds`, `label`, `detail`, `pane`, `producer`, `subagents` — is what
`payload()` consumes in Task 3, and `fake-server` in Task 7 emits that shape
minus the server-only fields. `seconds: null` means *unknown* in all three.
`compareAgents` is the one name used in Tasks 1 and 2. `DETAIL_COLS = 30` is the
single width in Tasks 3, 7 and 8. The selftest's `DASH_PID` and `DASH_DIR` are
created in Task 4 and reused in Tasks 5 and 6, which is why Task 4 leaves the
service running.

**Known untested property**, stated rather than hidden: the `firmwareMd5()`
mtime+size cache in Task 5 is a performance property with no assertion, and
Task 5 says so in its sabotage table and its commit message.

## Deferred

From the spec's **Open** section, none of it in this plan:

- Switching `bin/tmarchy-saver` onto `roster.js`, deleting its local
  concatenation. One call-site change, but it touches the screensaver.
- Pointing the bar's `segments.d/agents.js` at the roster, which would close
  the blind spot on the bar itself. Larger: that segment counts **windows**
  deliberately, and provider agents have no window.
- A `cyd/CLAUDE.md` in `ai-host-management` once units are running.
- **A third classifier path, found during Task 4.** `bin/tmux-agents-rows`
  reads `status.json` itself rather than going through `scout.js`, so it lists
  agents `paneRows()` drops: measured 2026-11-28, `liveRoster()` reported 2
  agents while `--json` reported 6, the difference being panes whose scout
  session has ended but which are still `idle`. The dashboard therefore agrees
  with the SIDEBAR, which is the consistency that matters, but `prefix + A`
  shows a longer list than the display will. Not a regression and not in
  scope here; it is the same "a predicate gets one home" seam as the roster,
  one level down.

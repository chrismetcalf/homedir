const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

// paneStates() runs its pane-content fallback through a real `tmux capture-pane`.
// The fixture pane ids below (%1, %2, %3) are exactly the ids a freshly started
// tmux server hands out, so on a developer's own machine this file could capture
// a LIVE pane and, if that pane happened to be showing an approval dialog, flip
// an assertion. Point this process at an empty socket directory first: tmux then
// fails to connect, lib/tmux.js returns '', and the fallback is inert.
delete process.env.TMUX
const sockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmarchy-scout-test-'))
process.env.TMUX_TMPDIR = sockDir
process.on('exit', () => fs.rmSync(sockDir, { recursive: true, force: true }))

const {
  paneIsPrompting, paneStates, windowStates, scoutStates, resetScoutStates, sessionState,
  encodeAgentRows,
  paneRows,
  stateSince,
  AGENT_RS,
  AGENT_FS,
  agentDetail,
  tmuxEnvValue,
  ensureTmuxEnv,
} = require('../lib/scout')

// Field 3 is the label. Named rather than inlined, because every assertion
// below that used to read `r.split(' ')[2]` kept passing as a DIFFERENT field
// once a field was inserted ahead of it.
const labelOf = (row) => row.split(AGENT_FS)[3]

test('detects a live approval dialog', () => {
  const pane = ['some output', '  ❯ 1. Yes', '    2. No', 'Esc to cancel'].join('\n')
  assert.strictEqual(paneIsPrompting(pane), true)
})

test('ignores dialog text merely quoted in scrollback', () => {
  const quoted = ['❯ 1. Yes', 'Esc to cancel', ...Array(20).fill('later output')].join('\n')
  assert.strictEqual(paneIsPrompting(quoted), false)
})

test('needs both a selector and a footer', () => {
  assert.strictEqual(paneIsPrompting('  ❯ 1. Yes\nsomething else'), false)
})

test('wait outranks busy on the same pane', () => {
  const states = paneStates([
    { tmuxPane: '%1', phase: 'running' },
    { tmuxPane: '%1', needsAttention: true },
  ])
  assert.strictEqual(states.get('%1'), 'wait')
})

test('falls back to status when phase is absent', () => {
  const states = paneStates([{ tmuxPane: '%2', status: 'completed' }])
  assert.strictEqual(states.get('%2'), 'done')
})

test('leaves a crashed session untinted', () => {
  const states = paneStates([{ tmuxPane: '%3', phase: 'crashed' }])
  assert.strictEqual(states.has('%3'), false)
})

// A failed query and a genuine zero must not look alike. The ticker unsets
// @scout-state for any window the Map does not mention — right when scout says
// "nothing is running", wrong when scout merely failed to answer, because it
// would clear tints on the strength of no information. null means "no answer";
// an empty Map means "the answer is none".
test('an empty list-panes is a failure, not an answer', () => {
  assert.strictEqual(windowStates('', new Map()), null)
  assert.strictEqual(windowStates('   \n', new Map()), null)
})

test('a live pane list with no agent states is a genuine zero', () => {
  const states = windowStates('@1 %1\n@2 %2\n', new Map())
  assert.ok(states instanceof Map)
  assert.strictEqual(states.size, 0)
})

test('window state takes the highest-priority pane in the window', () => {
  const panes = new Map([['%1', 'busy'], ['%2', 'wait'], ['%3', 'idle']])
  const states = windowStates('@1 %1\n@1 %2\n@2 %3\n', panes)
  assert.strictEqual(states.get('@1'), 'wait')
  assert.strictEqual(states.get('@2'), 'idle')
})

// The tab colours and the agents summary must be the same numbers from the same
// snapshot, not two readings of a file another process rewrites continuously.
// One memo per process; the process exits after a few hundred ms, so there is
// no cross-tick staleness to worry about.
test('scoutStates is computed once per process', () => {
  resetScoutStates()
  const first = scoutStates()
  assert.strictEqual(scoutStates(), first) // identity, not just equality
  resetScoutStates()
  assert.notStrictEqual(scoutStates(), first)
})

test('sessionState: each of the four wait signals', () => {
  assert.equal(sessionState({ needsAttention: true }), 'wait')
  assert.equal(sessionState({ pendingInteraction: {} }), 'wait')
  assert.equal(sessionState({ phase: 'waitingForApproval' }), 'wait')
  assert.equal(sessionState({ phase: 'waitingForAnswer' }), 'wait')
})

test('sessionState: phase beats status when both are present', () => {
  // status can lag behind phase; phase is authoritative.
  assert.equal(sessionState({ phase: 'running', status: 'idle' }), 'busy')
  assert.equal(sessionState({ phase: 'idle', status: 'working' }), 'idle')
})

test('sessionState: falls back to status when phase is absent', () => {
  assert.equal(sessionState({ status: 'working' }), 'busy')
  assert.equal(sessionState({ status: 'completed' }), 'done')
  assert.equal(sessionState({ status: 'idle' }), 'idle')
})

test('sessionState: unknown phase is null, not a guess', () => {
  assert.equal(sessionState({ phase: 'crashed' }), null)
  assert.equal(sessionState({ phase: 'interrupted' }), null)
  assert.equal(sessionState({}), null)
})

test('sessionState: wait wins over any phase', () => {
  assert.equal(sessionState({ needsAttention: true, phase: 'running' }), 'wait')
})

test('next-wait does not carry its own copy of the predicate', () => {
  // The predicate lived in two places and stayed in sync by luck. If someone
  // re-inlines it, CLAUDE.md's "same criteria" claim silently goes false again.
  const fs = require('node:fs')
  const path = require('node:path')
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'bin', 'tmux-scout-next-wait'), 'utf8')
  assert.equal(/needsAttention\s*\|\|/.test(src), false,
    'bin/tmux-scout-next-wait inlines the wait predicate again; call sessionState() instead')
})

// --- isStale: the pane list beats the flag ----------------------------------
//
// scout says a session is gone by setting staleReason, and that flag can be
// wrong in BOTH directions. It lags (36 dead entries once accumulated in a 587K
// file), and it also declares live sessions dead when scout asks a tmux server
// that does not have the pane -- observed for real when this repo's own e2e
// test pointed a tick at a throwaway socket without isolating HOME, and scout
// wrote "pane %2 no longer exists" about the pane the session was running in.
// One of eight flags was wrong, and it was the only session doing anything.
const { isStale } = require('../lib/scout')

// Sabotage: in isStale delete the `claimsPaneGone(...) && livePanes.has(...)`
// clause -- a live session that scout has wrongly flagged stays hidden from the
// screensaver's banner and the triage picker, and this fails.
test('a live pane refutes a paneGone flag', () => {
  const live = new Set(['%2'])
  assert.strictEqual(
    isStale({ tmuxPane: '%2', staleReason: 'pane %2 no longer exists', terminalKind: 'paneGone' }, live),
    false, 'the pane is right there; the flag is wrong')
  // Older scout builds set no terminalKind, so the reason text has to carry it.
  assert.strictEqual(
    isStale({ tmuxPane: '%2', staleReason: 'pane %2 no longer exists' }, live),
    false, 'the reason text alone should be enough')
})

// The refutation is NARROW on purpose: only a claim about the pane existing can
// be refuted by the pane existing. Sabotage: in isStale drop the
// `claimsPaneGone(session) &&` guard so any staleReason is refuted -- a session
// scout called stale for some other reason comes back to life, and this fails.
test('a stale reason that is not about the pane still stands', () => {
  const live = new Set(['%2'])
  assert.strictEqual(
    isStale({ tmuxPane: '%2', staleReason: 'no hooks for 30m', terminalKind: 'stale' }, live),
    true, 'this flag is not a claim the pane list can refute')
})

// Sabotage: in isStale replace `if (session.endedAt) return true` with
// `if (false) return true` -- a finished session reappears and this fails.
test('a genuinely gone session stays gone', () => {
  const live = new Set(['%2'])
  assert.strictEqual(
    isStale({ tmuxPane: '%9', staleReason: 'pane %9 no longer exists', terminalKind: 'paneGone' }, live),
    true, 'the pane really is absent')
  assert.strictEqual(isStale({ tmuxPane: '%2', endedAt: 123 }, live), true,
    'endedAt is a different claim and the pane list cannot refute it')
  assert.strictEqual(isStale({ staleReason: null }, live), true, 'no pane at all')
})

// No pane list means nothing to refute the flag WITH, so the flag is believed.
// Sabotage: in isStale change the clause to `if (claimsPaneGone(session))
// return false` (dropping the livePanes check) -- every flagged session is
// resurrected on a host where the tmux query failed, and this fails.
test('with no pane list the flag is believed', () => {
  const s = { tmuxPane: '%2', staleReason: 'pane %2 no longer exists', terminalKind: 'paneGone' }
  assert.strictEqual(isStale(s, null), true, 'nothing to refute it with')
  assert.strictEqual(isStale(s, undefined), true)
  assert.strictEqual(isStale({ tmuxPane: '%2' }, null), false, 'unflagged is still live')
})

// --- subagents --------------------------------------------------------------
//
// scout records Task subagents in `activeSubagents`, and THAT ARRAY LEAKS: it
// never clears entries when the parent finishes. Measured on a real host, 20
// records claimed `phase: "running"` and 19 of them belonged to sessions that
// were already dead. Counting the array as written would peg every consumer at
// maximum permanently.
const { subagentCount, windowSums, SUBAGENT_FRESH_MS } = require('../lib/scout')

const fresh = (over = {}) => ({ phase: 'running', updatedAt: Date.now(), ...over })

// Sabotage: in subagentCount delete the
// `if (!sub.updatedAt || now - sub.updatedAt > SUBAGENT_FRESH_MS) continue`
// line -- yesterday's leaked records all count again and this fails.
test('a subagent that has not reported recently is not running', () => {
  const now = Date.now()
  const s = {
    activeSubagents: [
      fresh(),
      fresh({ updatedAt: now - 5000 }),
      { phase: 'running', updatedAt: now - 24 * 3600 * 1000 },   // yesterday's leak
      { phase: 'running', updatedAt: now - SUBAGENT_FRESH_MS - 1 },
      { phase: 'running' },                                       // no timestamp at all
    ],
  }
  assert.strictEqual(subagentCount(s, now), 2, 'only the two recent ones are running')
})

// Sabotage: in subagentCount replace `if (!sub || sub.phase !== 'running')`
// with `if (!sub)` -- finished subagents are counted as working and this fails.
test('only running subagents count', () => {
  const now = Date.now()
  const s = {
    activeSubagents: [
      fresh(),
      fresh({ phase: 'completed' }),
      fresh({ phase: 'failed' }),
      fresh({ phase: undefined }),
    ],
  }
  assert.strictEqual(subagentCount(s, now), 1)
})

// Sabotage: in subagentCount replace the `Array.isArray(...)` guard with
// `session.activeSubagents || []` -- a session whose field is an object throws
// and this fails.
test('a session with no subagents, or nonsense in the field, counts zero', () => {
  assert.strictEqual(subagentCount({}), 0)
  assert.strictEqual(subagentCount(null), 0)
  assert.strictEqual(subagentCount({ activeSubagents: null }), 0)
  assert.strictEqual(subagentCount({ activeSubagents: {} }), 0)
  assert.strictEqual(subagentCount({ activeSubagents: 'three' }), 0)
  assert.strictEqual(subagentCount({ activeSubagents: [null, undefined] }), 0)
})

// Counts SUM across a window's panes, unlike states, which take the highest
// priority. Two agent panes running two subagents each is four, not two.
// Sabotage: in windowSums replace the accumulate with
// `out.set(winId, n)` -- the second pane overwrites the first and this fails.
test('subagent counts sum across a window rather than replacing', () => {
  const panes = '@1 %1\n@1 %2\n@2 %3\n'
  const perPane = new Map([['%1', 2], ['%2', 2], ['%3', 1]])
  const sums = windowSums(panes, perPane)
  assert.strictEqual(sums.get('@1'), 4, 'two panes with two each is four')
  assert.strictEqual(sums.get('@2'), 1)
})

// A window with no subagents must have no entry at all, not an entry of zero:
// the tick writes `subs.get(id) || null` and a null UNSETS the option, so a
// zero entry and a missing one behave the same there -- but the sidebar reads
// the option directly and would render a "+0" tag. Sabotage: in windowSums
// replace `const n = paneCount.get(paneId); if (n)` with
// `const n = paneCount.get(paneId) || 0; if (n !== undefined)` -- every window
// gains a zero entry and this fails.
test('windowSums reports nothing for panes with no subagents', () => {
  assert.strictEqual(windowSums('', new Map()).size, 0)
  const sums = windowSums('@1 %1\n@2 %2\n', new Map([['%1', 0]]))
  assert.strictEqual(sums.size, 0, 'a zero count must not create a window entry')
})

// --- paneIsWorking: the busy half of the pane-content fallback --------------
//
// scout learns what a session is doing only from hooks, and a session it found
// by SCANNING TMUX PANES has never fired one. Those carry `phase: 'idle'` as a
// default -- it means "never heard from", not "not working" -- and every
// surface believed it. Measured on this host: five of six live agents had
// `lastHookAt: null`, so an agent that was genuinely running read as idle,
// tinted no tab, and did not move the screensaver's spin or breath.
const { paneIsWorking } = require('../lib/scout')

// The real shape, captured from a pane mid-turn.
//
// Two independent things exclude the finished line -- the leading ellipsis and
// the requirement that the clock be PARENTHESISED -- so removing either alone
// leaves the other holding and this test still passes. Sabotage: remove BOTH,
// i.e. reduce the pattern to `/(?:\d+h\s*)?(?:\d+m\s*)?\d+s\b/` -- then
// "Worked for 1m 16s" matches and this fails. Named honestly because the
// obvious one-line sabotage (dropping just the ellipsis) does nothing.
test('a live status line reads as working, a finished one does not', () => {
  const box = ['─────', '❯ ', '─────',
    '  krezel@host /repo (master) Opus 5 ctx:40%',
    '  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents']

  const working = ['  some output', '· Frolicking… (1m 43s · ↓ 4.6k tokens)', ...box]
  assert.strictEqual(paneIsWorking(working.join('\n')), true, 'live spinner line')

  // The finished line stays on screen after a turn ends and must NOT count.
  const finished = ['  some output', '✻ Worked for 1m 16s · done 8:36 PM', ...box]
  assert.strictEqual(paneIsWorking(finished.join('\n')), false, '"Worked for ... done"')

  assert.strictEqual(paneIsWorking(box.join('\n')), false, 'a bare prompt')
})

// Some builds print the interrupt hint instead. Sabotage: drop the
// `|| /esc to interrupt/i.test(l)` alternative -- this fails.
test('the interrupt hint also counts as working', () => {
  assert.strictEqual(
    paneIsWorking('✻ Thinking (4s · esc to interrupt)\n❯ '), true)
})

// THE non-vacuity test. A transcript that merely QUOTES a status line must not
// count as live -- the pane is full of text the agent wrote, and this repo has
// already been bitten by the same thing on the prompting side. The window is
// what saves it. Sabotage: in paneIsWorking replace `.slice(-12)` with
// `.slice(0)` -- the quoted copy higher up starts counting and this fails.
test('a status line quoted in the transcript is not a live one', () => {
  const lines = [
    '  I printed this example earlier in the conversation:',
    '    · Frolicking… (1m 43s · ↓ 4.6k tokens)   <- working',
    '  ...and it is still on screen.',
    // Twelve lines of ordinary transcript push it out of the window.
    ...Array.from({ length: 12 }, (_, i) => `  transcript line ${i}`),
    '✻ Worked for 2m 3s · done 9:01 PM',
    '─────', '❯ ', '─────',
  ]
  assert.strictEqual(paneIsWorking(lines.join('\n')), false,
    'a quoted status line outside the window must not read as live')
})


// --- the sidebar's AGENTS rows ----------------------------------------------
// Encoded here rather than in tmarchy-tick so these two properties are
// reachable without a tmux server: the ORDER (which is what makes a trim to fit
// safe) and the SANITISING (which keeps a window name from reaching a terminal
// as an escape sequence).

const A = (state, since, windowId) => ({ state, since, windowId, pane: '%9' })

test('waiting agents lead, then most recently updated first', () => {
  const names = new Map([['@1', 'w-new'], ['@2', 'w-old'], ['@3', 'b-new'], ['@4', 'd']])
  const out = encodeAgentRows([
    A('done', 5000, '@4'),
    A('busy', 9000, '@3'),
    A('wait', 9500, '@1'),
    A('wait', 1000, '@2'),
  ], names).split(AGENT_RS)
  assert.deepStrictEqual(out.map(labelOf), ['w-new', 'w-old', 'b-new', 'd'],
    'waits first, and within the waits the one that moved most recently leads -- '
    + 'and b-new, the newest timestamp of all, still sits below both waits')
})

test('an unknown timestamp sorts last in its group, not first', () => {
  const names = new Map([['@1', 'known'], ['@2', 'unknown']])
  const out = encodeAgentRows([
    A('wait', null, '@2'),
    A('wait', 8000, '@1'),
  ], names).split(AGENT_RS)
  assert.deepStrictEqual(out.map(labelOf), ['known', 'unknown'],
    '"we do not know when" must not outrank a measured instant')
})

test('fields are positional, so a label AND a detail may contain spaces', () => {
  // This replaces "the label is last". It was last, and that could protect
  // exactly one field -- which is why adding a detail needed a separator
  // rather than another space-delimited field.
  const out = encodeAgentRows(
    [{ state: 'busy', since: 7000, windowId: '@1', pane: '%9', detail: 'Edit: a b c' }],
    new Map([['@1', 'my long name']]))
  assert.deepStrictEqual(out.split(AGENT_FS),
    ['busy', '7', '%9', 'my long name', 'Edit: a b c', ''],
    'a pane agent has no thread, and the field must be EMPTY rather than absent '
    + 'so the sixth position means the same thing on every row')
})

test('the pane id travels, because it is what makes a row clickable', () => {
  // bin/tmux-sidebar-click maps a click to this id. Without it the sidebar
  // fell back to row arithmetic over list-windows, which selected the wrong
  // window as soon as the window list was truncated.
  const out = encodeAgentRows([A('wait', 3000, '@1')], new Map([['@1', 'w']]))
  assert.strictEqual(out.split(AGENT_FS)[2], '%9')
})

test('a detail is flattened, never welded', () => {
  // scout writes real newlines into stateReason. Deleting them instead of
  // replacing them joins two tokens into one word that reads as a different
  // command: `/x` + `and more` must not become `/xand more`.
  const out = encodeAgentRows(
    [{ state: 'busy', since: 1000, windowId: '@1', pane: '%9', detail: 'rm /x\nand more' }],
    new Map([['@1', 'w']]))
  assert.strictEqual(out.split(AGENT_FS)[4], 'rm /x and more')
})

test('a detail cannot forge a field or a row boundary', () => {
  const out = encodeAgentRows(
    [{ state: 'busy', since: 1000, windowId: '@1', pane: '%9',
       detail: `a${AGENT_FS}b${AGENT_RS}c\x1bd` }],
    new Map([['@1', 'w']]))
  assert.strictEqual(out.split(AGENT_RS).length, 1, 'one row, not two')
  assert.strictEqual(out.split(AGENT_FS).length, 6, 'six fields, not eight')
})

test('a provider thread travels in the sixth field, which is what makes that row clickable', () => {
  // The pane field is EMPTY for an otto goal -- it owns no pane -- so until
  // this field existed bin/tmux-sidebar-click had nothing to act on and a
  // click on such a row was a documented no-op.
  const link = 'https://metcalf.slack.com/archives/C0BJZQ31R34/p1795865945966909'
  const out = encodeAgentRows(
    [{ state: 'wait', since: 1000, pane: '', label: 'gift-scout', detail: '', thread: link }],
    new Map())
  const f = out.split(AGENT_FS)
  assert.strictEqual(f[2], '', 'a goal agent has no pane id')
  assert.strictEqual(f[5], link, 'and its thread is what the sidebar maps the click to')
})

test('the thread is APPENDED, so a row written by the previous tick still parses', () => {
  // @agents-rows is a tmux option that outlives the process that wrote it.
  // Asserted as the POSITION of the fields that existed before, because
  // inserting the thread anywhere earlier would shift the label and the
  // detail under a sidebar that has not been restarted -- a row would render
  // its own timestamp as its name.
  const out = encodeAgentRows(
    [{ state: 'busy', since: 2000, pane: '%4', label: 'homedir', detail: 'Edit: x' }],
    new Map())
  const f = out.split(AGENT_FS)
  assert.deepStrictEqual([f[0], f[1], f[2], f[3], f[4]],
    ['busy', '2', '%4', 'homedir', 'Edit: x'],
    'the first five fields must keep the meanings the previous format gave them')
})

test('agentDetail answers per state, and says nothing rather than "stop"', () => {
  const s = { stateReason: 'stop', pendingToolUse: { details: 'Bash: ls' },
              lastToolError: 'Exit code 2' }
  assert.strictEqual(agentDetail(s, 'wait'), 'Bash: ls', 'what it is asking to do')
  assert.strictEqual(agentDetail({ stateReason: 'Edit: x' }, 'busy'), 'Edit: x')
  // A finished agent's stateReason IS "stop". A second line costing a row to
  // say "stop" is worse than no second line. lastToolError is deliberately not
  // used: it carries no timestamp, so it cannot tell a failure that just
  // happened from a recovered warning an hour ago.
  assert.strictEqual(agentDetail(s, 'done'), '')
  assert.strictEqual(agentDetail(s, 'idle'), '')
  assert.strictEqual(agentDetail(null, 'busy'), '')
})

test('control bytes are stripped from the label', () => {
  // A window name is not ours: it reaches a terminal verbatim, where an ESC
  // would be executed rather than printed, and a stray 0x1f would forge a row
  // boundary.
  const out = encodeAgentRows([A('wait', 3000, '@1')],
    new Map([['@1', 'a\x1bb\x1fc\x07d']]))
  assert.strictEqual(labelOf(out), 'abcd')
  assert.ok(!out.includes('\x1b'), 'no escape byte may survive')
  assert.ok(out.indexOf(AGENT_RS) === -1, 'no forged row separator may survive')
})

test('a label that sanitises to nothing falls back to the pane id', () => {
  const out = encodeAgentRows([A('idle', 2000, '@1')], new Map([['@1', '\x1b\x1b']]))
  assert.strictEqual(labelOf(out), '%9', 'an empty label would make the row unreadable')
})

test('the value is always one line', () => {
  const out = encodeAgentRows([
    A('wait', 3000, '@1'), A('busy', 4000, '@2'), A('done', 5000, '@3'),
  ], new Map([['@1', 'a\nb'], ['@2', 'c'], ['@3', 'd']]))
  assert.ok(!out.includes('\n'),
    'a newline would put half a row where the next tmux field belongs')
})

test('no rows encodes to an empty value, not to a stray separator', () => {
  assert.strictEqual(encodeAgentRows([], new Map()), '')
  assert.strictEqual(encodeAgentRows(null, new Map()), '')
})

test('paneRows keeps panes separate where window states roll them up', () => {
  // The whole reason the section is not just the WINDOWS list: one window, two
  // agents, two different states. windowStates must answer "wait" for the tab;
  // paneRows must answer with both panes.
  const panesRaw = '@1 %1\n@1 %2\n'
  const active = [
    { tmuxPane: '%1', phase: 'running', turnStartedAt: 1000 },
    { tmuxPane: '%2', phase: 'running', turnStartedAt: 2000 },
  ]
  const paneState = new Map([['%1', 'wait'], ['%2', 'busy']])
  const rows = paneRows(panesRaw, paneState, active)
  assert.strictEqual(rows.length, 2, 'two agent panes in one window are two rows')
  assert.deepStrictEqual(rows.map((r) => r.windowId), ['@1', '@1'])
})

test('stateSince reads a different field per state', () => {
  // One clock would be tidier and wrong: a busy agent updates constantly, so
  // lastUpdated is ~0s for exactly the rows where the number matters most.
  const s = { lastHookAt: 10, turnStartedAt: 20, turnEndedAt: 30, lastUpdated: 40 }
  assert.strictEqual(stateSince(s, 'wait'), 10)
  assert.strictEqual(stateSince(s, 'busy'), 20)
  assert.strictEqual(stateSince(s, 'done'), 30)
  assert.strictEqual(stateSince({ lastUpdated: 40 }, 'wait'), 40,
    'a pane promoted by the content scrape has no hook time and must still get a duration')
})

// Structural, and it is the only thing that catches a re-fork: bin/tmux-agents-rows
// had this clock inline and the sidebar now needs the identical one. Every
// behavioural test above passes against a second, drifting copy.
test('bin/tmux-agents-rows does not re-inline the state clock', () => {
  const fs = require('node:fs')
  const src = fs.readFileSync(require('node:path').join(__dirname, '..', '..', 'bin', 'tmux-agents-rows'), 'utf8')
  assert.ok(!/function\s+since\s*\(/.test(src),
    'the clock must come from scout.js, not be redefined here')
  assert.ok(/stateSince/.test(src), 'and it must actually import it')
})

// Structural for the same reason as tmarchy/test/segments.test.js' option list:
// the encoder can be perfect and the option never written, which looks exactly
// like "no agents" on screen with nothing to explain it.
test('tmarchy-tick actually writes @agents-rows', () => {
  const fs = require('node:fs')
  const src = fs.readFileSync(require('node:path').join(__dirname, '..', 'bin', 'tmarchy-tick'), 'utf8')
  assert.ok(/'@agents-rows'/.test(src), 'the tick must push the option')
  assert.ok(/encodeAgentRows\(/.test(src), 'and build it with the shared encoder')
})

// --- the shared ordering rule ----------------------------------------------
// compareAgents and flattenDetail were module-private helpers inside
// encodeAgentRows. tmarchy-dashboard needs both, and a second copy of either
// is how the display and the sidebar would come to disagree -- the invisible
// kind of drift. These assert the rule itself AND that encodeAgentRows still
// goes through it.
const { compareAgents, flattenDetail: flatten } = require('../lib/scout')

test('compareAgents is the ONE ordering rule: wait first, most recently updated first', () => {
  const rows = [
    { state: 'idle', since: 1000 },
    { state: 'wait', since: 5000 },
    { state: 'wait', since: 2000 },
    { state: 'busy', since: 9000 },
  ]
  const got = rows.slice().sort(compareAgents).map((r) => `${r.state}@${r.since}`)
  assert.deepStrictEqual(got, ['wait@5000', 'wait@2000', 'busy@9000', 'idle@1000'],
    'compareAgents must rank by state, then put the most recently updated first -- '
    + 'busy@9000 is the newest of all and must still rank below every wait')
})

test('compareAgents sorts an unknown age LAST in its group, because we-do-not-know is not just-updated', () => {
  const rows = [
    { state: 'wait', since: null },
    { state: 'wait', since: 8000 },
  ]
  const got = rows.slice().sort(compareAgents).map((r) => r.since)
  assert.deepStrictEqual(got, [8000, null],
    'a provider agent with no timestamp must sort last: the newest-first comparison '
    + 'needs a 0 fallback, and an Infinity left over from the old direction floats it to the top')
})

test('encodeAgentRows orders via the SHARED comparator, not a private copy', () => {
  const src = fs.readFileSync(require.resolve('../lib/scout'), 'utf8')
  const body = src.slice(src.indexOf('function encodeAgentRows'))
  assert.ok(/\.sort\(compareAgents\)/.test(body),
    'encodeAgentRows must call .sort(compareAgents) so the sidebar and the dashboard cannot diverge')
})

test('flattenDetail is exported and replaces control bytes rather than deleting them', () => {
  assert.strictEqual(flatten('rm /x\nand more'), 'rm /x and more',
    'a newline must become a space, so two words do not fuse into one')
  assert.strictEqual(flatten('a\u001fb'), 'a b',
    'the row separator itself must not survive inside a field')
})

// --- freshness --------------------------------------------------------------
// statusAge answers "how long since scout WROTE its state", which is NOT the
// same as "how long since an agent changed state". Measuring the latter read
// 1346s on a healthy box with nothing happening, which would have had every
// display declaring the data stale on a quiet afternoon.
const { statusAge } = require('../lib/scout')

test('statusAge reads the state file own lastUpdated', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scout-age-'))
  const f = path.join(dir, 'status.json')
  const now = 1700000000000
  fs.writeFileSync(f, JSON.stringify({ lastUpdated: now - 42000, sessions: [] }))
  assert.strictEqual(statusAge({ now, file: f }), 42,
    'statusAge must report seconds since the file said it was last written')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('statusAge does NOT measure how long ago an agent changed state', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scout-age-'))
  const f = path.join(dir, 'status.json')
  const now = 1700000000000
  // Written just now, but the only session changed state an hour ago. A quiet
  // healthy system looks exactly like this, and must read FRESH.
  fs.writeFileSync(f, JSON.stringify({
    lastUpdated: now - 1000,
    sessions: [{ state: 'busy', lastUpdated: now - 3600000 }],
  }))
  assert.strictEqual(statusAge({ now, file: f }), 1,
    'a freshly written file with an old transition is FRESH, not an hour stale')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('statusAge falls back to the mtime when lastUpdated is absent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scout-age-'))
  const f = path.join(dir, 'status.json')
  fs.writeFileSync(f, JSON.stringify({ sessions: [] }))
  const got = statusAge({ file: f })
  assert.ok(got !== null && got < 5,
    'a file with no lastUpdated must still report a fresh age from its mtime')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('statusAge is null when the state file cannot be read at all', () => {
  assert.strictEqual(statusAge({ file: '/nonexistent/status.json' }), null,
    'unknown freshness must be null, never 0, which would read as "written just now"')
})

test('liveRoster takes its freshness from statusAge, not from the newest transition', () => {
  const src = fs.readFileSync(require.resolve('../lib/roster'), 'utf8')
  assert.ok(/sourceAge: statusAge\(/.test(src),
    'deriving sourceAge from agent timestamps makes a quiet healthy system look stale')
})

// --- live-but-idle agents ---------------------------------------------------
// scout's getActiveSessions keeps only the sessions it considers foreground, so
// a claude sitting idle -- discovered by pane scan, no hook events since -- is
// not in it. Five such agents were missing from the sidebar on 2026-11-28 while
// their processes were alive and nothing had been closed.
const { idleAgentSessions } = require('../lib/scout')

const sess = (o) => Object.assign({ tmuxPane: '%1', endedAt: null, lastUpdated: 1000 }, o)
const live = (...p) => new Set(p)

test('a live pane whose session scout omits is recovered as an agent', () => {
  const got = idleAgentSessions({ a: sess({ tmuxPane: '%1' }) }, live('%1', '%2'), new Map())
  assert.deepStrictEqual(got.map((s) => s.tmuxPane), ['%1'],
    'an idle session on a live pane must be recovered; otherwise a live agent vanishes')
})

test('a pane scout already has an opinion about is left to scout', () => {
  const got = idleAgentSessions({ a: sess({ tmuxPane: '%1' }) }, live('%1'),
    new Map([['%1', 'busy']]))
  assert.deepStrictEqual(got, [],
    'recovering a pane scout already rates would overwrite busy with idle')
})

test('an ENDED session is not recovered, because it really did finish', () => {
  const got = idleAgentSessions({ a: sess({ endedAt: 123 }) }, live('%1'), new Map())
  assert.deepStrictEqual(got, [],
    'endedAt is scout saying the agent exited; that is not the case this fixes')
})

test('a session whose PANE is gone is not recovered', () => {
  const got = idleAgentSessions({ a: sess({ tmuxPane: '%9' }) }, live('%1'), new Map())
  assert.deepStrictEqual(got, [],
    'a pane that no longer exists must not produce a row for a closed window')
})

test('two sessions on one pane recover as ONE agent, not two', () => {
  const got = idleAgentSessions(
    { a: sess({ tmuxPane: '%1', lastUpdated: 1 }), b: sess({ tmuxPane: '%1', lastUpdated: 2 }) },
    live('%1'), new Map())
  assert.strictEqual(got.length, 1, 'a pane with several idle sessions is still one agent')
})

test('computeScoutStates gives paneRows the UNIONED sessions, not just the active set', () => {
  const src = fs.readFileSync(require.resolve('../lib/scout'), 'utf8')
  const body = src.slice(src.indexOf('function computeScoutStates'))
  assert.ok(/rows: paneRows\(panesRaw, paneState, known\)/.test(body),
    'paneRows drops any pane it has no session for, so passing `active` would undo the recovery')
  assert.ok(/idleAgentSessions\(cached\.status\.sessions/.test(body),
    'and the union must actually be computed from the status file')
})

// --- the sidebar gets the MERGED roster -------------------------------------
// The drop directory holds agents with no tmux pane. Until the tick merged
// them, the sidebar listed 7 agents while the CYD display listed 12.
const { encodeAgentRows: encodeRows, AGENT_RS: RS, AGENT_FS: FS } = require('../lib/scout')

test('a row that already carries a label keeps it, pane or no pane', () => {
  const out = encodeRows([{ state: 'wait', since: 0, pane: null, label: 'gift-scout', detail: '' }],
    new Map())
  assert.strictEqual(out.split(RS)[0].split(FS)[3], 'gift-scout',
    'a provider agent has no windowId and no pane, so its label is the only name it has')
})

test('a pane row with no label still resolves one from the window names', () => {
  const out = encodeRows([{ state: 'busy', since: 1, pane: '%4', windowId: '@2', detail: '' }],
    new Map([['@2', 'homedir']]))
  assert.strictEqual(out.split(RS)[0].split(FS)[3], 'homedir',
    'honouring a pre-resolved label must not break the rows that have none')
})

test('a labelled row still falls back when the label is empty', () => {
  const out = encodeRows([{ state: 'idle', since: 1, pane: '%9', label: '', detail: '' }], new Map())
  assert.strictEqual(out.split(RS)[0].split(FS)[3], '%9',
    'an empty label must not win over the pane id and leave the row nameless')
})

test('the ticker publishes the MERGED roster, not scout panes alone', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'bin', 'tmarchy-tick'), 'utf8')
  assert.ok(/mergeRoster\(\{\s*panes/.test(src),
    'the tick must merge providers, or the sidebar lists fewer agents than the display')
  assert.ok(/readProviders\(\)/.test(src),
    'and it must actually read the drop directory to have anything to merge')
})

// --- $TMUX for a caller that is not a pane ----------------------------------
// The bug these cover: with $TMUX unset, scout's sync marks every tracked pane
// session ENDED and writes that to status.json, so a cron job or a pm2 service
// reading the roster saw 6 agents where a pane saw 12 -- and saw NO waiting
// pane agents at all, which is the only state the widget exists to report.

test('a reported server becomes the TMUX value for a caller outside tmux', () => {
  assert.strictEqual(tmuxEnvValue('', '/tmp/tmux-1000/default,1772389,0\n'),
    '/tmp/tmux-1000/default,1772389,0',
    'without this the cron widget under-reports the roster and reports no waiting panes')
})

test('a caller already inside a pane keeps its own TMUX', () => {
  const env = { TMUX: '/tmp/tmux-1000/default,999,7' }
  assert.strictEqual(tmuxEnvValue(env.TMUX, '/tmp/tmux-1000/default,1772389,0'), null,
    'that value names the client its own session, and overriding it is strictly worse')
  ensureTmuxEnv(env)
  assert.strictEqual(env.TMUX, '/tmp/tmux-1000/default,999,7',
    'ensureTmuxEnv must leave an existing pane environment exactly as it found it')
})

test('no server answering leaves TMUX as it was', () => {
  const env = { TMUX: '' }
  assert.strictEqual(ensureTmuxEnv(env), null,
    'with no tmux server there is nothing to point at')
  assert.strictEqual(env.TMUX, '',
    'and nothing may be invented: an unparseable $TMUX makes tmux itself refuse')
})

test('an error message is not a socket', () => {
  assert.strictEqual(tmuxEnvValue('', 'no server running on /tmp/tmux-1000/default'), null,
    'tmux writes failures to stdout too, so the shape has to be checked')
  assert.strictEqual(tmuxEnvValue('', '/tmp/tmux-1000/default,1772389'), null,
    'socket,pid with no session id is not a $TMUX value')
})

test('only the first line of the report is used', () => {
  assert.strictEqual(tmuxEnvValue('', '/tmp/a,1,0\n/tmp/b,2,0\n'), '/tmp/a,1,0',
    'display-message can answer per session; the first server is the answer')
})

test('computeScoutStates resolves TMUX before it reads anything', () => {
  // The predicate above passes happily while its caller ignores it, and that
  // caller is the only reason it exists -- so assert the wiring structurally.
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'scout.js'), 'utf8')
  const body = src.slice(src.indexOf('function computeScoutStates() {'))
  const head = body.slice(0, body.indexOf('const scoutDir'))
  assert.ok(/ensureTmuxEnv\(\)/.test(head),
    'ensureTmuxEnv must run BEFORE the first tmux read, or scout is asked the question with the wrong environment')
})

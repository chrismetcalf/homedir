// Scout state per window. Behaviour moved verbatim from the old
// bin/tmux-scout-window-tint (now tmarchy/bin/tmarchy-tick); only the early
// exits and the tmux call style changed, since this is now a library rather
// than a script. The `phase`-over-`status` precedence and the pane-content
// fallback are both scar tissue from real bugs — see CLAUDE.md — so they are
// reproduced as they were, not tidied.
const fs = require('node:fs')
const path = require('node:path')
const { tmux } = require('./tmux')

const PRIO = { wait: 4, busy: 3, done: 2, idle: 1 }

// Match only a LIVE dialog at the bottom of the screen, not prose higher up
// that merely quotes a prompt — an agent pane can print dialog-looking text.
// Claude's dialog draws a "❯ <n>." selector plus a footer hint; require both,
// within the last ~12 non-empty lines.
function paneIsPrompting(text) {
  const tail = text.split('\n').map(l => l.replace(/\s+$/, '')).filter(Boolean).slice(-12)
  const hasSelector = tail.some(l => /^\s*❯\s*\d+\.\s/.test(l))
  const hasFooter = tail.some(l =>
    /Esc to (cancel|reject)|Tab to amend|shift\+tab\)|allow all edits|don.t ask again/.test(l))
  return hasSelector && hasFooter
}

// The single definition of what an agent session's state IS. Three consumers
// call it: paneStates() below, bin/tmux-scout-next-wait, and bin/tmux-agents-rows.
//
// It lived in two places before -- here and in next-wait -- byte-identical,
// comment included, and stayed in sync by luck. Drift would be invisible in the
// worst way: the bar tints a window red while the picker calls it idle.
//
// Deliberately NOT a pendingToolUse-age heuristic. That painted merely-busy
// panes red: a long-running tool is not the user being asked something.
//
// Pure function of one session object -- no tmux calls, no file reads -- so a
// consumer needs only JSON.parse, not scout's own sync/render modules.
function sessionState(s) {
  const phase = s.phase || ''
  if (s.needsAttention || s.pendingInteraction
    || phase === 'waitingForApproval' || phase === 'waitingForAnswer') return 'wait'
  if (phase) {
    // phase is authoritative when present (status can lag behind it)
    if (phase === 'running') return 'busy'
    if (phase === 'completed') return 'done'
    if (phase === 'idle') return 'idle'
    return null // crashed/stale/interrupted — not an answer
  }
  if (s.status === 'working') return 'busy'
  if (s.status === 'completed') return 'done'
  if (s.status === 'idle') return 'idle'
  return null
}

// Is this session gone? scout says so by setting staleReason, and that flag CAN
// BE WRONG in the direction that hurts: it marks a pane gone whenever the
// tmux server it happened to ask did not have that pane. Ask a different
// server -- a scratch one from a test, a second socket -- and every live
// session on the real one is declared dead. Observed for real: this repo's own
// end-to-end test pointed a tick at a throwaway socket without isolating HOME,
// and scout wrote `pane %2 no longer exists` about the pane the session was
// actively running in. One of eight stale flags was wrong, and it was the only
// session doing anything.
//
// The pane list is AUTHORITATIVE for existence, so a live pane refutes the
// claim. Deliberately narrow: only a paneGone claim is refuted, because scout
// has other reasons for calling a session stale and those are not about
// whether a pane exists. `endedAt` is a different assertion -- the session
// finished -- and stands regardless.
//
// livePanes may be null (no tmux, or the query failed), in which case there is
// nothing to refute the flag with and it is believed, which is the old
// behaviour and the right fallback.
// Duration is measured from a DIFFERENT field per state. One clock would be
// tidier and wrong: a busy agent updates constantly, so lastUpdated is ~0s for
// exactly the rows where the number matters most.
//
// It lives HERE rather than in bin/tmux-agents-rows, which is where it was
// written, because the sidebar's AGENTS section needs the identical clock and
// this repo has already paid for the alternative: sessionState existed as two
// byte-identical copies that stayed in sync by luck, and a drift there would
// have had the bar and a picker disagreeing about the same pane.
function stateSince(s, state) {
  // A row promoted to wait by the pane-content fallback has no lastHookAt at
  // all -- scout never saw a hook fire for it, that's the whole reason it
  // needed the fallback. Falling back to lastUpdated (the session record is
  // still being written while the pane sits on a dialog) gives it a real
  // duration instead of ms=-1, which would render as "--" and, worse, sort it
  // dead last among the waits -- burying exactly the row that most needs
  // surfacing.
  if (state === 'wait') return s.lastHookAt || s.lastUpdated
  if (state === 'busy') return s.turnStartedAt
  return s.turnEndedAt || s.lastUpdated
}

function claimsPaneGone(session) {
  return session.terminalKind === 'paneGone' ||
    /no longer exists/.test(String(session.staleReason || ''))
}

function isStale(session, livePanes) {
  if (!session || !session.tmuxPane) return true
  if (session.endedAt) return true
  if (!session.staleReason) return false
  if (claimsPaneGone(session) && livePanes && livePanes.has(session.tmuxPane)) return false
  return true
}

// How many subagents a session is actually running.
//
// scout records them in `activeSubagents`, and THAT ARRAY LEAKS. It never
// clears entries when the parent finishes, so a session that ended yesterday
// still lists its Task subagents as `phase: "running"` forever. Measured on
// this host: 20 records claiming to be running, of which **19 belonged to
// sessions that were already dead**. Counting the array as written would peg
// every consumer at maximum permanently -- the screensaver's solid would
// breathe flat out on an idle machine.
//
// Two filters, and both are needed. The caller must already have established
// that the PARENT is live (isStale above), because a finished session's
// subagents are finished by definition and that is where 19 of the 20 came
// from. And each record must have reported activity recently: a subagent that
// has not touched a tool in two minutes is either done or wedged, and either
// way is not something to animate.
const SUBAGENT_FRESH_MS = 2 * 60 * 1000

function subagentCount(session, now = Date.now()) {
  const subs = session && Array.isArray(session.activeSubagents) ? session.activeSubagents : []
  let n = 0
  for (const sub of subs) {
    if (!sub || sub.phase !== 'running') continue
    if (!sub.updatedAt || now - sub.updatedAt > SUBAGENT_FRESH_MS) continue
    n++
  }
  return n
}

// Is this pane's agent mid-turn? The counterpart to paneIsPrompting, and it
// exists for the same reason: scout only learns what a session is doing from
// hooks, and a session it found by SCANNING TMUX PANES has never fired one.
// Those get `phase: 'idle'` as a DEFAULT -- it means "never heard from", not
// "not working" -- and every surface believed it. Measured here: five of six
// live agents had `lastHookAt: null` and `lastEvent.type: 'discovered'`, so an
// agent that was genuinely running read as idle, tinted nothing, and did not
// move the screensaver's spin or breath.
//
// The marker is the live status line Claude Code draws while a turn is in
// flight:
//
//     · Frolicking… (1m 43s · ↓ 4.6k tokens)      <- working
//     ✻ Worked for 1m 16s · done 8:36 PM          <- finished, and stays on screen
//
// So the test is the ELLIPSIS followed by a parenthesised running clock, which
// the finished line does not have. Matching the spinner glyph would be wrong --
// Claude Code cycles through several and they appear on the finished line too --
// and matching a duration alone would match the finished line exactly.
//
// Only the last dozen non-blank lines, exactly as paneIsPrompting does, so a
// transcript quoting one of these does not count as live.
function paneIsWorking(text) {
  const tail = text.split('\n').map((l) => l.replace(/\s+$/, '')).filter(Boolean).slice(-12)
  return tail.some((l) =>
    /\u2026\s*\((?:\d+h\s*)?(?:\d+m\s*)?\d+s\b/.test(l) || /esc to interrupt/i.test(l))
}

function paneStates(active) {
  const paneState = new Map()
  for (const s of active) {
    if (!s.tmuxPane) continue
    // tmux-scout >= the 2025 refactor expresses state via `phase`; older builds
    // only set `status`. Map both so tinting survives the upgrade.
    const state = sessionState(s)
    if (!state) continue

    const prev = paneState.get(s.tmuxPane)
    if (!prev || PRIO[state] > PRIO[prev]) paneState.set(s.tmuxPane, state)
  }

  // Pane-content fallback: scout only learns what a session is doing from its
  // hooks, which never fire for a session started before the hook existed or
  // one scout discovered by scanning panes. ONE capture-pane per agent pane per
  // tick, feeding BOTH tests -- capturing twice would double the fork cost this
  // whole design exists to avoid, and would read two different moments.
  for (const s of active) {
    const pane = s.tmuxPane
    if (!pane || paneState.get(pane) === 'wait') continue
    const text = tmux(['capture-pane', '-p', '-t', pane])
    if (paneIsPrompting(text)) {
      paneState.set(pane, 'wait')
      continue
    }
    // Only ever an UPGRADE: a session scout can see is running stays running,
    // and one it calls done is not demoted because its finished line scrolled
    // off. This rescues exactly the case the scrape exists for -- idle-by-
    // default, or no opinion at all.
    const known = paneState.get(pane)
    if ((!known || known === 'idle') && paneIsWorking(text)) paneState.set(pane, 'busy')
  }
  return paneState
}

// Roll pane states up to their windows, highest priority winning. Returns null
// when the pane list is empty, which is not an answer: a live tmux server always
// has at least one pane, so an empty result means the query failed.
function windowStates(panesRaw, paneState) {
  const raw = panesRaw.trim()
  if (!raw) return null

  const winState = new Map()
  for (const line of raw.split('\n')) {
    const [winId, paneId] = line.split(' ')
    if (!winId) continue
    const state = paneState.get(paneId)
    if (!state) continue
    const prev = winState.get(winId)
    if (!prev || PRIO[state] > PRIO[prev]) winState.set(winId, state)
  }
  return winState
}

// Returns a Map<windowId, state>, or null when scout could not be read at all.
//
// The distinction matters because callers unset @scout-state for every window
// the Map does not mention. That is right for a genuine zero ("scout is
// installed and nothing is running", "scout is not installed at all") and wrong
// for a failure ("scout blipped this tick"), where clearing every tint means
// acting on no information. Unsetting stays the DEFAULT — a frozen `wait` tint
// is worse than a five-second flicker, because prefix+~ navigates by wait state
// and a stale red tab sends you to a pane that is not asking anything, the same
// failure class that got the pendingToolUse heuristic deleted (see CLAUDE.md).
// null is reserved for the cases where we genuinely learned nothing.
// Panes holding a LIVE agent that scout's active set leaves out.
//
// render.getActiveSessions() picks ONE session per pane and keeps only the ones
// it considers foreground, so a claude that has been sitting idle is not in it:
// scout creates such a session by PANE DISCOVERY ("claude process discovered in
// tmux pane %N") and it never receives a hook event afterwards, so its phase
// stays `idle` and getActiveSessions passes over it.
//
// Measured 2026-11-28. Five panes each held a live `claude --resume` process,
// every session with endedAt UNSET and phase `idle`, and all five were absent
// from @agents-rows while prefix + A listed them. The agents had not gone
// anywhere and nothing had been closed -- the sidebar was showing scout's
// FOREGROUND set and calling it the agent list. An agent list that silently
// omits a live agent is worse than no list, because the thing you would check
// it for is whether anything is waiting on you.
//
// Pure: takes the session map, the set of panes that still exist, and the
// states scout already has an opinion about.
function idleAgentSessions(sessions, livePanes, paneState) {
  const out = []
  const seen = new Set()
  for (const s of Object.values(sessions || {})) {
    if (!s || !s.tmuxPane) continue
    if (s.endedAt) continue                   // genuinely finished
    if (paneState.has(s.tmuxPane)) continue   // scout already speaks for it
    if (!livePanes.has(s.tmuxPane)) continue  // the PANE is gone, not just idle
    if (seen.has(s.tmuxPane)) continue        // one row per pane
    seen.add(s.tmuxPane)
    out.push(s)
  }
  return out
}

// A $TMUX value for a caller that is not inside a pane.
//
// MEASURED, and it is not cosmetic: with $TMUX unset, scout's sync concludes
// that every tracked pane session has ENDED and rewrites status.json saying so
// -- `terminalReason: "pane %1 no longer exists"` on panes that tmux itself
// lists in the same second. On this box that turned a 12-agent roster into 6
// and dropped every waiting PANE agent, which is the one thing the widget and
// the displays exist to show. Isolated to this single variable: identical
// `env -i` runs differing only in TMUX gave 7 rows and 1 row, repeatedly.
//
// So every caller that is NOT a tmux pane -- the cron widget, the pm2
// dashboard service, any future job -- needs this, and it lives HERE because
// a fix in one caller leaves the others silently short. The pm2 service is
// currently correct only by accident: it inherited $TMUX from the pane pm2 was
// started in, and would start under-reporting the first time it is restarted
// from anywhere else.
//
// Pure, so the shape can be asserted without a tmux server: `current` is the
// caller's own $TMUX and `reported` is what tmux says. Returns null for "leave
// it alone", which covers both already-inside-tmux and no-server.
function tmuxEnvValue(current, reported) {
  // Inside a pane already: never override. That value identifies the client's
  // own server and session, and guessing over it would be worse than useless.
  if (current) return null
  const v = String(reported || '').trim().split('\n')[0].trim()
  // socket,pid,session -- anything else means no server answered, and an
  // unparseable value exported as $TMUX would make tmux itself refuse.
  if (!/^\/[^,]+,[0-9]+,[0-9]+$/.test(v)) return null
  return v
}

// `display-message -p` rather than `list-sessions`: it answers with no client
// attached and without a session argument, which is exactly the position a
// cron job is in.
function ensureTmuxEnv(env = process.env) {
  const v = tmuxEnvValue(env.TMUX, tmux(['display-message', '-p', '#{socket_path},#{pid},0']))
  if (v) env.TMUX = v
  return v
}

function computeScoutStates() {
  ensureTmuxEnv()
  const scoutDir = tmux(['show-env', '-g', 'SCOUT_DIR']).replace(/^SCOUT_DIR=/m, '').trim()
  // Scout absent, rather than unreadable: a genuine zero. Any tint still on a
  // window is left over from a scout that is no longer there, so clear it.
  if (!scoutDir || !fs.existsSync(scoutDir)) return { states: new Map(), subs: new Map() }

  let sync, render
  try {
    sync = require(path.join(scoutDir, 'scripts/picker/sync'))
    render = require(path.join(scoutDir, 'scripts/picker/render'))
  } catch {
    return null // scout is there but its libraries would not load
  }

  const statusFile = statusPath()
  let cached
  try {
    cached = sync.run(statusFile)
  } catch {
    return null // torn read, bad JSON, transient I/O — no information
  }
  if (!cached || !cached.status) return null

  const active = render.getActiveSessions(cached.status, cached.panes)
  const paneState = paneStates(active)

  // ONE list-panes for all THREE rollups AND the liveness test below. Two
  // calls would be two forks and, worse, two snapshots of a pane list another
  // process is changing underneath us.
  const panesRaw = tmux(['list-panes', '-a', '-F', '#{window_id} #{pane_id}'])
  const livePanes = new Set()
  for (const line of String(panesRaw || '').trim().split('\n')) {
    const pane = line.split(' ')[1]
    if (pane) livePanes.add(pane)
  }

  // Union in the live-but-idle agents scout's foreground set omits, as `idle`.
  // They are added to paneState so the window tints see them too -- `idle` is
  // the lowest priority, so a window with a busy pane still reads busy.
  const idle = idleAgentSessions(cached.status.sessions, livePanes, paneState)
  for (const s of idle) paneState.set(s.tmuxPane, 'idle')
  const known = idle.length ? active.concat(idle) : active

  // Subagents per pane, rolled up from the same snapshot the tints come from.
  // getActiveSessions has already dropped the sessions scout considers finished,
  // which is the parent-liveness half of subagentCount's filter.
  const paneSubs = new Map()
  for (const s of active) {
    if (!s.tmuxPane) continue
    const n = subagentCount(s)
    if (n) paneSubs.set(s.tmuxPane, (paneSubs.get(s.tmuxPane) || 0) + n)
  }

  return {
    states: windowStates(panesRaw, paneState),
    subs: windowSums(panesRaw, paneSubs),
    // `known`, not `active`: paneRows needs a session for every pane in
    // paneState or it drops the row again at its own `if (!chosen) continue`.
    rows: paneRows(panesRaw, paneState, known),
  }
}

// Per-PANE rows for the sidebar's AGENTS section: one entry per agent pane with
// its state and the moment it entered that state.
//
// Window states cannot answer this. They roll panes up by highest priority, so
// a split holding a waiting agent and a busy one reports one window and one
// state -- which is right for a tab colour and wrong for a list of agents. This
// keeps the panes separate and carries the windowId so a caller that wants a
// human label can look one up without this file learning about window names.
//
// The timestamp travels, not the duration. A consumer redrawing once a second
// off a value written once per status-interval would show an age frozen for
// five seconds at a time and up to five seconds stale; given the instant it
// started, it can tick its own clock. Same reason the screensaver's banner
// keeps the time an agent FIRST asked rather than a running total.
function paneRows(panesRaw, paneState, active) {
  const winOf = new Map()
  for (const line of String(panesRaw || '').trim().split('\n')) {
    const [win, pane] = line.split(' ')
    if (win && pane) winOf.set(pane, win)
  }

  // A pane may carry several scout sessions. Prefer one whose own state IS the
  // pane's final state, so the clock is read off the record that produced it --
  // a pane promoted to `wait` by the content scrape has no such session, and
  // then any of them gives a usable lastUpdated.
  const byPane = new Map()
  for (const s of active) {
    if (!s.tmuxPane) continue
    const list = byPane.get(s.tmuxPane)
    if (list) list.push(s)
    else byPane.set(s.tmuxPane, [s])
  }

  const out = []
  for (const [pane, state] of paneState) {
    const sessions = byPane.get(pane) || []
    const exact = sessions.find((s) => sessionState(s) === state)
    const chosen = exact || sessions[0]
    if (!chosen) continue
    const ts = stateSince(chosen, state)
    out.push({
      pane,
      state,
      windowId: winOf.get(pane) || null,
      // null, never a sentinel: a -1 a consumer has to know about is one that
      // eventually renders an agent as having waited negative time, which is
      // the reasoning tmux-agents-rows' --json already records for `seconds`.
      since: typeof ts === 'number' && ts > 0 ? ts : null,
      // Read off the SAME session the clock was read from, never a second
      // lookup: a detail describing one session while the age describes
      // another is the drift this whole file is arranged to prevent.
      detail: agentDetail(chosen, state),
    })
  }
  return out
}

// Roll per-pane counts up to their windows by SUMMING -- unlike states, which
// take the highest priority. A window with two agent panes running two
// subagents each is running four, not two.
function windowSums(panesRaw, paneCount) {
  const raw = panesRaw.trim()
  if (!raw) return new Map()
  const out = new Map()
  for (const line of raw.split('\n')) {
    const [winId, paneId] = line.split(' ')
    if (!winId) continue
    const n = paneCount.get(paneId)
    if (n) out.set(winId, (out.get(winId) || 0) + n)
  }
  return out
}

// Memoized for the life of the process. The ticker and the agents segment both
// want this, and two calls ~130ms apart would take two independent snapshots of
// a file another process rewrites continuously, plus two independent
// capture-pane sweeps — so the tab colours and the summary would share a
// mapping but not a snapshot, and could disagree. One call per tick makes them
// literally the same numbers, and halves the ticker's fork count into the
// bargain. There is no cross-tick cache: a tick exits in a few hundred ms.
//
// A LONG-LIVED consumer must call resetScoutStates() itself, once per refresh.
// tmarchy-dashboard did not, and "once per process" became once per three DAYS:
// started 16s after the 2026-12-17 reboot, before any tmux server existed, it
// memoized the legitimate "scout absent" zero and served no pane agents until
// it was restarted. The providers beside them stayed correct, because
// readProviders reads a file and is not memoized -- so it looked like a scout
// bug rather than a caching one.
let memo // undefined = not computed yet; null is a legitimate computed value

function scoutAll() {
  if (memo === undefined) memo = computeScoutStates()
  return memo
}

// Kept returning a bare Map (or null) because every existing caller expects
// one: the tick's tints, the agents segment, the pickers. The subagent counts
// ride alongside in the same memoized snapshot rather than in a second read,
// so the two can never describe different moments.
function scoutStates() {
  const all = scoutAll()
  return all === null ? null : all.states
}

function scoutSubagents() {
  const all = scoutAll()
  return all === null ? null : all.subs
}

// Rows -> the single-line value bin/tmux-window-sidebar reads as @agents-rows.
//
// Here rather than in tmarchy-tick so it is reachable by a test with no tmux
// server and no scout file: the ordering and the sanitising below are the two
// things most worth pinning and both were unreachable while this was eight
// lines inside the tick.
//
// SORTED HERE, waiting first and then most recently updated -- see compareAgents.
// The consumer trims to fit by dropping from the tail, so this ordering is what
// makes it impossible for a trim to drop an agent that needs you; the sidebar
// deliberately does not re-sort.
//
// SINGLE LINE: the consumer reads it out of a tmux format, so a newline would
// put half a row where the next field belongs. Rows are separated by US (0x1f)
// and within a row the LABEL IS LAST, space-separated, because it is the only
// field that may contain spaces.
//
// Control bytes are stripped from the label, which does two jobs at once: it
// makes the row separator unambiguous, and it stops an escape sequence in a
// window name being executed by the terminal the sidebar writes to -- the
// bin/tmux-files lesson, where a path's control bytes had to be stripped before
// they reached a header.
const AGENT_RS = '\x1f'
// scout's own state file, and how fresh it is. One home for the path, because
// a second copy is a second thing to fix the day scout moves it.
function statusPath(home) {
  return path.join(home || process.env.HOME || '', '.tmux-scout/status.json')
}

// Seconds since scout last WROTE its state, or null when that cannot be known.
//
// This is the freshness signal, and it is deliberately not "how long since an
// agent last changed state". Those differ: on a healthy box where nothing has
// happened for an hour the newest state transition is an hour old while the
// file is milliseconds old. Using the transition age would make any consumer
// declare the data stale on a perfectly healthy quiet system -- which is worse
// than useless, because the one thing a staleness warning must not do is cry
// wolf. It reads the file's own lastUpdated, falling back to its mtime.
function statusAge({ now = Date.now(), file } = {}) {
  const f = file || statusPath()
  let stamp = 0
  try {
    const doc = JSON.parse(fs.readFileSync(f, 'utf8'))
    if (Number.isFinite(doc && doc.lastUpdated)) stamp = doc.lastUpdated
  } catch { /* unreadable or unparseable -- fall through to the mtime */ }
  if (!stamp) {
    try { stamp = fs.statSync(f).mtimeMs } catch { return null }
  }
  return Math.max(0, Math.floor((now - stamp) / 1000))
}

const AGENT_RANK = { wait: 0, busy: 1, done: 2, idle: 3 }

// The ONE ordering rule for agent rows. Extracted from encodeAgentRows so the
// sidebar, the bar and tmarchy-dashboard cannot order agents differently --
// the invisible kind of drift, where a display reports the same "2 waiting" as
// prefix + A but in a different order.
function compareAgents(a, b) {
  const r = (AGENT_RANK[a.state] ?? 9) - (AGENT_RANK[b.state] ?? 9)
  if (r) return r
  // MOST RECENTLY UPDATED first, within the state group -- the thing that just
  // happened is the thing you are most likely to be looking for. The state rank
  // above still dominates, so a busy agent that moved a second ago stays below
  // an agent that has been waiting on you for a week: red at the top is the
  // whole point of the display, and recency must never outrank being blocked.
  //
  // A missing timestamp sorts LAST within its group, not first: "we do not
  // know when" is not "just updated". A provider agent out of agents.d may
  // carry no timestamp at all, which is exactly this case. That is why the
  // fallback is 0 and not Infinity -- flipping the comparison without also
  // flipping the fallback would float every unknown age to the TOP of its
  // group, which is the one mistake this line can make silently.
  return (b.since || 0) - (a.since || 0)
}

// Fields WITHIN a row, as AGENT_RS separates rows. A second separator exists
// because the row now carries TWO fields that may contain spaces (the label
// and the detail), and the old "the last field may contain spaces" rule can
// only ever protect one of them.
const AGENT_FS = '\x1e'

// One home for the detail line, so the sidebar, the screensaver panel and any
// later picker cannot disagree about what an agent is doing.
//
// PER STATE, because a fixed field would be wrong for most of them: `busy`
// wants the command in flight, `wait` wants the thing being asked, and for a
// finished agent scout writes stateReason "stop" -- a second line reading
// "stop" costs a row to say nothing.
//
// lastToolError is DELIBERATELY NOT USED here. It is the last error of the
// session, carrying no timestamp of its own, so a `done` agent that hit a
// recovered warning an hour ago is indistinguishable from one that just
// failed -- and a red second line on a healthy agent is a lie the row cannot
// walk back. It becomes usable the day the state contract timestamps it.
const DETAIL_MAX = 160
function agentDetail(s, state) {
  if (!s) return ''
  const pending = (s.pendingToolUse && s.pendingToolUse.details) || ''
  let raw = ''
  if (state === 'wait') raw = pending || s.stateReason || ''
  else if (state === 'busy') raw = s.stateReason || pending
  return flattenDetail(raw)
}

// Control bytes become spaces rather than vanishing: scout's reasons carry real
// newlines (`Bash: node -e '<newline>const fs = ...`), and deleting them welds
// two tokens into one word that reads as a different command. This also keeps
// both separators out of a field, which is what makes the row unambiguous --
// the same job the label's strip has always done.
function flattenDetail(raw) {
  /* eslint-disable-next-line no-control-regex */
  return String(raw == null ? '' : raw).replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, DETAIL_MAX)
}

function encodeAgentRows(rows, windowNames) {
  if (!rows || !rows.length) return ''
  const names = windowNames || new Map()
  return rows
    .slice()
    .sort(compareAgents)
    .map((r) => {
      // A row that already carries a label wins: roster rows are labelled by
      // the merge (a provider agent has no windowId and no pane, so there is
      // nothing here to resolve one from), while scout's pane rows are not.
      const raw = r.label || names.get(r.windowId) || r.pane || ''
      /* eslint-disable-next-line no-control-regex */
      const label = String(raw).replace(/[\x00-\x1f\x7f]/g, '').trim() || String(r.pane || '?')
      const ts = r.since ? Math.floor(r.since / 1000) : 0
      // state FS ts FS pane FS label FS detail. The pane id is what makes a
      // row clickable -- the sidebar used to map a click back to a window by
      // ROW ARITHMETIC, which broke the moment this section was added below
      // the window list. Fields are fixed-position now, so neither the label
      // nor the detail has to be last and both may contain spaces.
      return [r.state, ts, r.pane || '', label, flattenDetail(r.detail)].join(AGENT_FS)
    })
    .join(AGENT_RS)
}

function scoutRows() {
  const all = scoutAll()
  return all === null ? null : all.rows
}

function resetScoutStates() {
  memo = undefined
}

module.exports = {
  tmuxEnvValue,
  ensureTmuxEnv,
  scoutStates,
  scoutRows,
  paneRows,
  encodeAgentRows,
  AGENT_RS,
  AGENT_FS,
  agentDetail,
  compareAgents,
  flattenDetail,
  statusAge,
  statusPath,
  idleAgentSessions,
  stateSince,
  scoutSubagents,
  windowSums,
  resetScoutStates,
  computeScoutStates,
  windowStates,
  paneIsPrompting,
  paneIsWorking,
  paneStates,
  sessionState,
  isStale,
  claimsPaneGone,
  subagentCount,
  SUBAGENT_FRESH_MS,
  PRIO,
}

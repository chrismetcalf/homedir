// herdr.js -- the third agent source, and the only clock any of them has.
//
// tmarchy grew up with two sources, both of which roster.js already merges:
//
//   lib/scout.js   agents that own a TMUX pane
//   lib/agents.js  readProviders(), the agents.d/<producer>.json drop directory
//
// The migration to herdr added a third world and nothing read it. Measured on
// 2026-12-27: `herdr api snapshot` reported twelve agents (one working, one
// done) while GET /agents served ten -- seven otto providers and three idle
// tmux panes -- so every agent the human actually worked in was invisible to
// the display built to watch them. That is the same shape as the 2026-11-28
// incident in roster.js's header, one layer up.
//
// Two things here, kept apart on purpose:
//
//   herdrRows()    PURE. A snapshot plus a clock becomes roster rows.
//   advanceClock() PURE. Observed statuses become the next clock.
//
// Everything impure is the socket, at the bottom. The clock is pure because it
// is the part that can be wrong in a way nobody notices: an age that silently
// resets to zero reads exactly like an agent that just changed state.
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')

// herdr's agent_status enum, verbatim from its shipped API schema, mapped onto
// tmarchy's four states. `blocked` is the one that matters: it means a human is
// being asked something, which is tmarchy's `wait` and the whole reason the
// board is red at the top.
//
// `unknown` folds to idle rather than to a fifth state. A display with a state
// tmarchy has no colour for would render it in the fallback grey anyway, and
// "we are not sure" is operationally the same as "nothing in flight".
const STATUS_TO_STATE = {
  blocked: 'wait',
  working: 'busy',
  done: 'done',
  idle: 'idle',
  unknown: 'idle',
}

function mapStatus(status) {
  return STATUS_TO_STATE[String(status || '')] || 'idle'
}

// ---------------------------------------------------------------- the clock
//
// herdr reports `state_change_seq`, a COUNTER. There is no timestamp anywhere
// in a snapshot, so elapsed time cannot be derived from one -- it has to be
// observed across two. That is this function's whole job.
//
// Semantics, which matter because the honest answer and the useful answer
// differ here:
//
//   - A pane whose state is unchanged keeps its existing `since`.
//   - A pane whose state CHANGED gets `since = now`, exact to the poll
//     interval.
//   - A pane seen for the FIRST time gets `since = now` and `observed: false`,
//     meaning "it has been in this state at least this long". It is a lower
//     bound, not a measurement, and it is marked so a consumer that cares can
//     tell. It is not null, because the alternative -- an agent that has been
//     blocked for an hour showing "-" forever because the service restarted
//     while it sat there -- is worse than a bound that is only ever an
//     understatement.
//   - A pane that vanished is dropped, so a long-lived clock cannot grow
//     without bound as workspaces come and go.
function advanceClock({ clock = {}, agents = [], now = Date.now() } = {}) {
  const next = {}
  for (const a of agents) {
    const id = a && a.pane_id
    if (!id) continue
    const state = mapStatus(a.agent_status)
    const prev = clock[id]
    if (prev && prev.state === state) {
      next[id] = { state, since: prev.since, observed: prev.observed === true }
    } else {
      next[id] = { state, since: now, observed: Boolean(prev) }
    }
  }
  return next
}

// ------------------------------------------------------------------- rows
//
// Shaped to roster.js's row contract, so mergeRoster treats a herdr agent
// exactly like a scout pane and nothing downstream needs to know the
// difference.
//
// label is the WORKSPACE, not the tab or the agent name. Measured across all
// twelve live agents: `tab` was "1" for every one of them and `agent` was
// "claude" for every one of them, while the workspace is the project -- which
// is what a human reads a status board for.
//
// detail is terminal_title_stripped. Claude Code parks the pane title on what
// it is doing while a turn is live ("3D printer skills access") and lets it
// decay to the directory name when idle. That is informative exactly when
// there is something to be informed about, and it is why the device's 36px
// with-detail row stops being dead weight: every agent served before this
// carried detail: ''.
function herdrRows({ snapshot = {}, clock = {}, now = Date.now() } = {}) {
  const labels = new Map()
  for (const w of snapshot.workspaces || []) {
    if (w && w.workspace_id) labels.set(w.workspace_id, w.label)
  }

  const rows = []
  for (const a of snapshot.agents || []) {
    if (!a || !a.pane_id) continue
    const entry = clock[a.pane_id]
    const since = entry && entry.since ? entry.since : null
    rows.push({
      pane: a.pane_id,
      state: mapStatus(a.agent_status),
      since,
      seconds: since ? Math.max(0, Math.floor((now - since) / 1000)) : null,
      // A workspace may be unlabelled; the pane id is a worse name than the
      // workspace but a better one than empty, and it is what `herdr agent
      // focus` takes, so it stays actionable.
      label: labels.get(a.workspace_id) || a.workspace_id || a.pane_id,
      detail: a.terminal_title_stripped || '',
      observed: Boolean(entry && entry.observed),
    })
  }
  return rows
}

// How the $since token reads in herdr's own sidebar. Minute granularity above a
// minute: the value is pushed back over the socket only when this STRING
// changes, which is what keeps a twelve-agent roster from becoming twelve
// writes every poll. Seconds below a minute, because the first minute of a
// blocked agent is the one a human is most likely to be staring at.
function sinceLabel(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return ''
  const s = Math.max(0, Math.floor(seconds))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86400)}d`
}

// --------------------------------------------------------------- the socket
//
// Newline-delimited JSON over a unix socket -- the same protocol the shipped
// ~/.claude/hooks/herdr-agent-state.sh speaks in python. Both directions run
// over it rather than through `herdr` the binary, and that is a deliberate
// cost decision: reading once per cache floor would be one fork per 2s, but
// writing $since for twelve panes would be twelve, and a per-pane fork on a
// timer is the 2026-08-21 fork storm with extra steps.
//
// `params` is REQUIRED even when empty -- omitting it fails with
// "invalid request: missing field `params`", not with a default.
function socketPath() {
  return process.env.HERDR_SOCKET_PATH
    || path.join(os.homedir(), '.config', 'herdr', 'herdr.sock')
}

function call(method, params = {}, { timeoutMs = 2000, sock = null } = {}) {
  return new Promise((resolve) => {
    const target = sock || socketPath()
    let settled = false
    const done = (v) => { if (!settled) { settled = true; resolve(v) } }

    let client
    try {
      client = net.createConnection(target)
    } catch {
      return done(null)
    }
    client.setTimeout(timeoutMs)

    let buf = ''
    const finish = (v) => { try { client.destroy() } catch {} ; done(v) }

    client.on('connect', () => {
      const id = `tmarchy:${Date.now()}:${Math.floor(Math.random() * 1e6)}`
      client.write(`${JSON.stringify({ id, method, params })}\n`)
    })
    client.on('data', (d) => {
      buf += d.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      try { finish(JSON.parse(buf.slice(0, nl))) } catch { finish(null) }
    })
    // Every failure mode resolves null rather than throwing. A herdr server
    // that is not running is the normal state on a host that never migrated,
    // and it must cost this source's rows and nothing else -- never the roster.
    client.on('error', () => finish(null))
    client.on('timeout', () => finish(null))
    client.on('close', () => done(null))
  })
}

async function readSnapshot(opts = {}) {
  const r = await call('session.snapshot', {}, opts)
  const snap = r && r.result && r.result.snapshot
  return snap && Array.isArray(snap.agents) ? snap : null
}

// ttl_ms is what makes a stale value disappear instead of sitting there lying:
// if this service dies, herdr drops the token rather than showing an age frozen
// at the moment of death.
async function reportSince(paneId, label, { ttlMs = 300000, ...opts } = {}) {
  if (!paneId) return false
  const params = { pane_id: paneId, source: 'tmarchy', seq: Date.now() * 1e6, ttl_ms: ttlMs }
  if (label) params.tokens = { since: label }
  else params.clear_tokens = ['since']
  const r = await call('pane.report_metadata', params, opts)
  return Boolean(r && r.result)
}

// The one-shot path. A long-lived service holds the socket open and keeps the
// clock; a CLI that runs once (bin/tmarchy-widget) cannot, and node has no
// convenient synchronous unix-socket read. So it forks `herdr api snapshot`
// exactly once -- measured below the 10ms timer resolution across five runs --
// which is a fork a one-shot process was always going to pay anyway.
//
// It is deliberately NOT what the dashboard uses: one fork per device request
// behind a 2s cache floor is tolerable, but the service also needs the clock to
// advance when no device is asking, which a request-driven read cannot do.
function readSnapshotSync({ bin = process.env.HERDR_BIN || 'herdr', timeoutMs = 2000 } = {}) {
  try {
    const out = require('child_process').execFileSync(bin, ['api', 'snapshot'], {
      timeout: timeoutMs, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 8 * 1024 * 1024,
    })
    const snap = JSON.parse(out).result.snapshot
    return snap && Array.isArray(snap.agents) ? snap : null
  } catch { return null }
}

// ------------------------------------------------------------ persistence
//
// The clock survives a restart, because without it every agent's age resets to
// a fresh lower bound whenever pm2 bounces the service -- and pm2 has bounced
// it twice already. Written to the same state directory tmarchy-theme uses.
function clockPath() {
  return process.env.TMARCHY_HERDR_CLOCK
    || path.join(os.homedir(), '.local', 'state', 'tmarchy', 'herdr-clock.json')
}

function loadClock() {
  try {
    const d = JSON.parse(fs.readFileSync(clockPath(), 'utf8'))
    if (!d || typeof d !== 'object') return {}
    const out = {}
    for (const [k, v] of Object.entries(d)) {
      if (v && typeof v.state === 'string' && Number.isFinite(v.since)) {
        out[k] = { state: v.state, since: v.since, observed: v.observed === true }
      }
    }
    return out
  } catch { return {} }
}

function saveClock(clock) {
  try {
    const p = clockPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    const tmp = `${p}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(clock), { mode: 0o600 })
    fs.renameSync(tmp, p)
    return true
  } catch { return false }
}

module.exports = {
  mapStatus, advanceClock, herdrRows, sinceLabel,
  call, readSnapshot, readSnapshotSync, reportSince, socketPath,
  loadClock, saveClock, clockPath,
  STATUS_TO_STATE,
}

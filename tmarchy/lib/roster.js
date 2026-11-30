// roster.js -- THE merged list of every agent, with a pane or without one.
//
// tmarchy has had two agent sources and no merged view:
//
//   lib/scout.js      agents that own a tmux pane
//   lib/agents.js     readProviders(), the agents.d/<producer>.json drop
//                     directory, for agents that do not (otto's goals and
//                     containers, published by bin/otto-agents-publish on cron)
//
// Only bin/tmarchy-saver ever concatenated them. So on 2026-11-28 an otto goal
// agent sat in `wait` while @bar-agents reported "1 busy" and the sidebar's
// @agents-rows listed five panes, none of them waiting: an agent was waiting on
// a human and the two surfaces a human actually looks at both said otherwise.
// README.md names that seam and leaves it to "whichever consumer needs it";
// this file is the consumer, so the merge lands here once instead of a third
// time.
//
// mergeRoster is PURE -- it takes data, never sources -- so the suite exercises
// every merge case with no tmux server and no real drop directory. liveRoster
// is the thin impure gatherer that feeds it.
const { compareAgents, flattenDetail, scoutRows, statusAge } = require('./scout')
const { readProviders } = require('./agents')
const { tmux } = require('./tmux')

// A label is drawn on a terminal AND, now, on a device framebuffer, so a
// control byte in a window name is flattened before it is ever served. That is
// the bin/tmux-files lesson, and it applies twice over here: the sidebar writes
// to a tty, and an escape sequence reaching a 240x320 panel is garbage glyphs
// at best.
function labelFor(row, windowNames) {
  const raw = windowNames.get(row.windowId) || row.pane || ''
  return flattenDetail(raw) || String(row.pane || '?')
}

function mergeRoster({ panes = [], providers = [], windowNames = new Map(), now = Date.now() } = {}) {
  const out = []
  const claimed = new Set()

  // Scout first: it owns the state of any pane it can see. A provider naming
  // the same pane is the same agent described twice, and the pane reading is
  // the fresher of the two -- scout watches hooks, a producer runs on a timer.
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
      // A pane agent is reached by selecting its pane, so it needs no link.
      thread: null,
      subagents: 0,
    })
  }

  for (const a of providers) {
    if (a.pane && claimed.has(a.pane)) continue
    out.push({
      id: a.key,
      state: a.state,
      // A producer MAY supply the instant the agent entered this state; it is
      // the only thing that knows. When it does not, the age stays null and
      // the row shows "-" -- an age invented here would be indistinguishable
      // from a measured one, which is the reasoning that kept lastToolError
      // off the sidebar. compareAgents sorts a null age last within its state
      // group, so "we do not know" never outranks "has waited eight minutes".
      since: a.since || null,
      seconds: a.since ? Math.max(0, Math.floor((now - a.since) / 1000)) : null,
      label: flattenDetail(a.label),
      detail: '',
      pane: a.pane || null,
      producer: a.producer || null,
      // Where a human talks to this agent. A provider agent has no pane to
      // select, so without this a click on its row has nothing to act on --
      // which is exactly what it did until now.
      thread: a.thread || null,
      subagents: a.subagents || 0,
    })
  }

  return out.sort(compareAgents)
}

// Everything impure, in one place: scout's panes, the drop directory, and the
// window names that turn a windowId into a label.
function liveRoster({ now = Date.now() } = {}) {
  // scoutRows() returns the rows ARRAY, or null when scout's libraries will not
  // load (it resolves them from the tmux server's SCOUT_DIR, which is frozen at
  // server start). It is NOT an object with a .rows -- reading `.rows` off the
  // array yields undefined and therefore a silently EMPTY roster, which on a
  // dashboard renders as the reassuring "nothing needs you".
  const panes = scoutRows() || []

  const windowNames = new Map()
  const raw = String(tmux(['list-windows', '-a', '-F', '#{window_id} #{window_name}']) || '')
  for (const line of raw.trim().split('\n')) {
    if (!line) continue
    // A window name may contain spaces, so split on the FIRST space only.
    const sp = line.indexOf(' ')
    if (sp > 0) windowNames.set(line.slice(0, sp), line.slice(sp + 1))
  }

  // readProviders never throws by design -- a producer writing garbage costs
  // that producer's rows and nothing else. The try is for a require-time or
  // permission failure, because one bad producer must never blank the roster.
  let providers = []
  try { providers = readProviders({ now }) } catch { providers = [] }

  const agents = mergeRoster({ panes, providers, windowNames, now })

  // How long since scout WROTE its state, so a frozen status.json cannot be
  // served as a confident "all idle". Measured live at 1346s on a healthy box
  // when this was the age of the newest state TRANSITION instead -- which
  // would have had every display crying stale on a quiet afternoon.
  return { agents, sourceAge: statusAge({ now }) }
}

module.exports = { mergeRoster, liveRoster, labelFor }

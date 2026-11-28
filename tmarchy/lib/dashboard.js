// dashboard.js -- the GET /agents payload, as a pure function.
//
// This file does three jobs the FIRMWARE should not have to: it truncates to
// the width the screen can draw, it strips control bytes, and it counts. A
// 240x320 device with fixed buffers and no allocator to spare should receive
// text it can blit, not text it has to measure.
//
// It deliberately does NOT sort. The ordering rule lives in scout.js
// compareAgents and roster.js has already applied it; a second sort here is
// exactly how the display and prefix + A would come to disagree about the
// order of the same agents. There is a test asserting the order is preserved.
const fs = require('fs')
const { flattenDetail } = require('./scout')

// The device's drawable width in characters at its body font. Shared with
// tmarchy/dashboard/design/make-mocks.js, which draws the mocks at the same
// width, and with the firmware's fixed row buffers.
const DETAIL_COLS = 30
const STATES = ['wait', 'busy', 'done', 'idle']

// What a host with no tmarchy state renders: tokyo-night, matching the bar,
// nvim and bat. A missing state file must degrade to the right LOOK rather
// than to an empty palette, which on the device is black text on black.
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

// Resolved at CALL time, never at require time. `tmarchy-theme sync` rewrites
// this file, and a palette captured when the service started would pin every
// display to whatever theme happened to be live at boot -- the tmux-gen
// CLAUDE_BIN lesson, which cost that suite weeks of billing real queries.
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
  // There is no TMARCHY_IDLE; idle has always rendered as the dim colour, and
  // naming it separately here keeps that mapping in one place rather than in
  // each consumer.
  out.idle = out.dim
  return out
}

// The device draws with TFT_eSPI's built-in font 2, which is ASCII. A glyph it
// lacks renders as a BOX, and a box is worse than a missing character: it looks
// like corruption. So the payload is folded to ASCII here rather than hoping
// the panel copes -- the nerd-font robot otto-agents-publish puts in front of
// its labels is exactly the case that showed this.
//
// Provider agents are still distinguishable on the device: it marks them from
// the `producer` field, which needs no font at all.
function asciiOnly(s) {
  /* eslint-disable-next-line no-control-regex */
  return String(s == null ? '' : s).replace(/[^\x20-\x7e]+/g, ' ').replace(/\s+/g, ' ').trim()
}

function truncate(s, n) {
  const flat = asciiOnly(flattenDetail(s))
  return flat.length <= n ? flat : flat.slice(0, n - 3) + '...'
}

function payload({ agents = [], sourceAge = null, palette = FALLBACK_PALETTE,
  now = Date.now(), detail = true, limit = 24 } = {}) {
  const counts = { wait: 0, busy: 0, done: 0, idle: 0, hidden: 0 }
  for (const a of agents) if (STATES.includes(a.state)) counts[a.state]++

  const shown = agents.slice(0, limit)
  // What the limit cut. The device reports it as "+N more" so a crowded roster
  // never silently loses agents off the bottom of the screen.
  counts.hidden = agents.length - shown.length

  return {
    generated_at: Math.floor(now / 1000),
    // null, never 0: "we do not know how fresh this is" and "measured this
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

#!/usr/bin/env node
// Emits the 240x320 CYD dashboard mocks as SVG.
//
// The layout CONSTANTS here are the same ones the firmware uses. They live in
// one place on purpose: a mock that drifts from the firmware is worse than no
// mock, because it is the thing you check the firmware against. If you move a
// band, move it here and re-run; the generated SVGs are the review artifact.
//
//   node make-mocks.js            # writes *.svg beside this file
const fs = require('fs'), path = require('path')

// tmarchy tokyo-night, read from ~/.local/state/tmarchy/current.sh. The device
// mirrors the bar so "red means someone needs you" is ONE language across the
// tmux bar, the sidebar and this screen.
const C = {
  bg: '#1a1b26', fg: '#c0caf5', fgMuted: '#a9b1d6', dim: '#565f89',
  border: '#3b4261', wait: '#f7768e', busy: '#e0af68', done: '#9ece6a',
  idle: '#565f89', accent: '#7aa2f7', alert: '#ff9e64',
}
const W = 240, H = 320
const HEAD = 38, FOOT = 27                 // header / footer band heights
const BODY_Y = HEAD + 2, BODY_H = H - FOOT - BODY_Y
const ROW1 = 18                            // every row is ONE line
const BAR = 4, PAD = 9                     // state stripe width, text inset
const PIP_X = BAR + 5, PIP_R = 2           // the provider pip, in its own gutter
const LABEL_X = BAR + PAD + 5              // the SAME x for every label
const LBL_CHARS = 20                       // to the age field's left edge
const DETAIL_COLS = 30                     // server truncates to this

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const MONO = "ui-monospace,'DejaVu Sans Mono',Menlo,Consolas,monospace"
const t = (x, y, s, { fill = C.fg, size = 13, anchor = 'start', weight = 400, ls = 0, op = 1 } = {}) =>
  `<text x="${x}" y="${y}" fill="${fill}" font-family="${MONO}" font-size="${size}" font-weight="${weight}"` +
  `${ls ? ` letter-spacing="${ls}"` : ''}${op !== 1 ? ` opacity="${op}"` : ''} text-anchor="${anchor}">${esc(s)}</text>`
const rect = (x, y, w, h, fill, op) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}"${op !== undefined ? ` opacity="${op}"` : ''}/>`

const trunc = (s, n) => (s.length <= n ? s : s.slice(0, n - 1) + '…')

function render({ clock, counts, rows, footer, overlay, dimBody }) {
  const o = [`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img">`]
  o.push(rect(0, 0, W, H, C.bg))

  // --- header: what it is, and how fresh -----------------------------------
  o.push(t(PAD, 16, 'AGENTS', { fill: C.accent, size: 12, weight: 700, ls: 1.6 }))
  o.push(t(W - PAD, 16, clock, { fill: C.dim, size: 12, anchor: 'end' }))
  o.push(t(PAD, 32, counts.text, { fill: counts.fill, size: 12 }))
  o.push(rect(0, HEAD, W, 1, C.border))

  // --- body: ONE LINE PER AGENT -------------------------------------------
  // The detail is on demand: tap a row and the device draws the expanded
  // overlay (state-expanded.svg). Two-line rows spent the body on three or
  // four agents and moved the layout whenever one changed state, which is the
  // opposite of what a glance wants -- a row in the same place every time, and
  // fourteen of them instead of seven.
  //
  // "+N more" is DERIVED from real capacity, never hand-set: a mock claiming
  // "+6 more" while the body holds fourteen rows would be lying about the one
  // rule it exists to demonstrate.
  const MORE_H = 14
  let fit = [], used = 0
  for (const r of rows) {
    if (used + ROW1 > BODY_H) break
    fit.push(r); used += ROW1
  }
  while (fit.length < rows.length && used + MORE_H > BODY_H) { fit.pop(); used -= ROW1 }
  const left = rows.length - fit.length

  const g = []
  let y = BODY_Y
  for (const r of fit) {
    g.push(rect(0, y + 1, BAR, ROW1 - 2, C[r.state]))
    // The pip gets its OWN COLUMN and every label starts at LABEL_X, pip or
    // not. Offsetting the text instead indented provider rows past the others
    // and made the list look ragged.
    if (r.producer) g.push(`<circle cx="${PIP_X}" cy="${y + ROW1 / 2}" r="${PIP_R}" fill="${C[r.state]}"/>`)
    g.push(t(LABEL_X, y + 13, trunc(r.label, LBL_CHARS), { fill: C.fg, size: 13 }))
    g.push(t(W - PAD, y + 13, r.age, { fill: C[r.state], size: 12, anchor: 'end' }))
    y += ROW1
  }
  if (left) g.push(t(BAR + PAD, y + 12, `+${left} more`, { fill: C.dim, size: 11 }))
  o.push(dimBody ? `<g opacity="0.28">${g.join('')}</g>` : g.join(''))

  // --- overlay: the one state that must never be mistaken for fresh data ---
  if (overlay) {
    const oy = BODY_Y + 86
    o.push(rect(0, oy, W, 54, C.bg, 0.92))
    o.push(rect(0, oy, W, 54, C.wait, 0.14))
    o.push(rect(0, oy, W, 2, C.wait), rect(0, oy + 52, W, 2, C.wait))
    o.push(t(W / 2, oy + 24, overlay.title, { fill: C.wait, size: 17, weight: 700, anchor: 'middle', ls: 2 }))
    o.push(t(W / 2, oy + 42, overlay.sub, { fill: C.fgMuted, size: 11, anchor: 'middle' }))
  }

  // --- footer: where it came from, and how long ago ------------------------
  o.push(rect(0, H - FOOT, W, 1, C.border))
  o.push(t(PAD, H - 9, footer.left, { fill: C.dim, size: 11 }))
  o.push(`<circle cx="${W - PAD - 30}" cy="${H - 13}" r="3.2" fill="${footer.dot}"/>`)
  o.push(t(W - PAD, H - 9, footer.right, { fill: footer.dot, size: 11, anchor: 'end' }))
  o.push('</svg>')
  return o.join('\n')
}

const ok = { dot: C.done }
const bad = { dot: C.wait }

const MOCKS = {
  // The case the device exists for.
  'state-waiting': {
    clock: '14:32', counts: { text: '2 WAIT  1 BUSY  3 IDLE', fill: C.wait },
    rows: [
      { state: 'wait', label: 'homedir', age: '3m', detail: 'Bash: npm test -- --watch' },
      { state: 'wait', label: 'otto', age: '12s', detail: 'Edit: relay-governor.mjs' },
      { state: 'busy', label: 'sylvies', age: '45s', detail: 'Read: scout.js' },
      { state: 'idle', label: 'config', age: '9h' },
      { state: 'idle', label: 'Metcalf', age: '22h' },
      { state: 'idle', label: 'Metcalf', age: '22h' },
    ],
    footer: Object.assign({ left: '192.168.1.151', right: '2s' }, ok),
  },
  // What it looks like most of the time. Nothing wants you; busy rows take the
  // slack for a second line because no waiting agent needs it.
  'state-quiet': {
    clock: '09:04', counts: { text: '0 WAIT  2 BUSY  4 IDLE', fill: C.dim },
    rows: [
      { state: 'busy', label: 'homedir', age: '1m', detail: 'Bash: git log --oneline' },
      { state: 'busy', label: 'ai-host-mgmt', age: '20s', detail: 'Grep: cardputer-bridge' },
      { state: 'done', label: 'otto', age: '4m' },
      { state: 'idle', label: 'config', age: '9h' },
      { state: 'idle', label: 'Metcalf', age: '22h' },
      { state: 'idle', label: 'sylvies', age: '1d' },
    ],
    footer: Object.assign({ left: '192.168.1.151', right: '3s' }, ok),
  },
  // The failure mode. Last known rows stay readable but are plainly history --
  // a dashboard that shows stale state as current is the one bug that makes
  // you stop trusting the device.
  'state-stale': {
    clock: '14:36', counts: { text: 'LAST SEEN 14:33', fill: C.wait },
    rows: [
      { state: 'wait', label: 'homedir', age: '3m', detail: 'Bash: npm test -- --watch' },
      { state: 'busy', label: 'sylvies', age: '45s', detail: 'Read: scout.js' },
      { state: 'idle', label: 'config', age: '9h' },
      { state: 'idle', label: 'Metcalf', age: '22h' },
    ],
    overlay: { title: 'NO LINK', sub: 'no answer from 192.168.1.151 for 2m14s' },
    footer: Object.assign({ left: 'retry 4 of ∞', right: '2m14s' }, bad),
  },
  // More agents than the screen holds. A waiting agent is never cut to keep a
  // quiet one -- same rule as the tmux sidebar's agent_section.
  'state-overflow': {
    clock: '11:08', counts: { text: '4 WAIT  3 BUSY  5 IDLE', fill: C.wait },
    rows: [
      { state: 'wait', label: 'homedir', age: '8m', detail: 'Bash: npm test -- --watch' },
      { state: 'wait', label: 'otto', age: '5m', detail: 'approve edit to .env?' },
      { state: 'wait', label: 'meshie-bbs', age: '2m', detail: 'Write: packet-router.py' },
      { state: 'wait', label: 'ai-host-mgmt', age: '31s', detail: 'Bash: ssh cardy uname -a' },
      { state: 'busy', label: 'sylvies', age: '1m' },
      { state: 'busy', label: 'digipack', age: '3m' },
      { state: 'busy', label: 'otto', age: '4m' },
      { state: 'idle', label: 'config', age: '9h' },
      { state: 'idle', label: 'Metcalf', age: '22h' },
      { state: 'idle', label: 'Metcalf', age: '22h' },
      { state: 'idle', label: 'print-server', age: '2d' },
      { state: 'idle', label: 'graywolf', age: '3d' },
    ],
    footer: Object.assign({ left: '192.168.1.151', right: '1s' }, ok),
  },
  // Tap a row: the untruncated detail, and which pane it is.
  'state-expanded': {
    clock: '14:33', counts: { text: '2 WAIT  1 BUSY  3 IDLE', fill: C.wait },
    rows: [
      { state: 'wait', label: 'homedir  %11', age: '3m04s', detail: 'Bash: npm test -- --watch --reporter' },
      { state: 'wait', label: 'otto', age: '12s' },
      { state: 'busy', label: 'sylvies', age: '45s' },
      { state: 'idle', label: 'config', age: '9h' },
      { state: 'idle', label: 'Metcalf', age: '22h' },
      { state: 'idle', label: 'Metcalf', age: '22h' },
    ],
    footer: Object.assign({ left: 'main:3  tap to close', right: '2s' }, ok),
  },
}

let n = 0
for (const [name, spec] of Object.entries(MOCKS)) {
  const out = path.join(__dirname, `${name}.svg`)
  fs.writeFileSync(out, render(spec) + '\n')
  console.log(`wrote ${path.basename(out)}`)
  n++
}
console.log(`${n} mocks, ${W}x${H}, palette tokyo-night`)

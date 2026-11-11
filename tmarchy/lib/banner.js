// The word the `demo` screensaver draws in block letters.
//
// Until now that was always os.hostname(), which is the right default and the
// wrong answer on a box whose DNS name is not what you call it. This resolves
// an optional PER-HOST override, in the two-level shape bin/obsidian-vault
// already uses: an environment variable for a one-off, then a file for the
// host's standing preference, then the hostname.
//
//   $TMARCHY_BANNER                      one-off, e.g. for a demo or a test
//   ~/.local/state/tmarchy/banner        one line, per host, out of repo
//   os.hostname().split('.')[0]          the floor, unchanged
//
// The file sits beside `saver-mode` because it is the same kind of thing -- a
// per-host preference for what this host's screensaver does -- and because
// being outside the repo is what stops one host's name being committed for
// every other host. It is deliberately NOT part of homedir-setup's
// `per-host-files` report: absent is the CORRECT state here, not missing
// configuration, so reporting it would be a line of noise on every host.
'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

// 32 is not a guess about taste, it is about the renderer: layout() shrinks the
// glyphs to fit and gives up below 1:1, so a long word is a banner that quietly
// does not appear. The cap keeps a fat-fingered file from costing the whole
// display, and the renderable() gate below catches the rest.
const MAX = 32

// The value is DRAWN, never run, so the hazard here is not injection -- it is a
// control byte written to the terminal verbatim on every frame, which is the
// same reasoning bin/tmarchy-toast's sanitise and bin/tmux-gen's gate record.
// Stripped rather than refused: a screensaver that declines to draw is worse
// than one that draws the printable part.
function sanitise(v) {
  if (typeof v !== 'string') return ''
  // eslint-disable-next-line no-control-regex
  return v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX)
}

function fileValue(stateHome, env) {
  const base = stateHome || env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state')
  try {
    // First line only: this is a hand-written file, and a trailing note on a
    // second line should not become part of the name.
    return fs.readFileSync(path.join(base, 'tmarchy', 'banner'), 'utf8').split('\n')[0]
  } catch {
    // Missing, unreadable, or a directory where a file should be -- all the
    // same answer, and none of them an error.
    return ''
  }
}

// `renderable` is injected rather than imported, for two reasons. The font
// lives with the renderer (bin/tmarchy-demo.js owns the one cached copy), and
// the saver requires that renderer OPTIONALLY -- so the gate has to be allowed
// to be absent, and no gate means no gate applied rather than reject-all.
function resolveBanner({ env = process.env, stateHome = '', hostname = '', renderable = null } = {}) {
  const host = sanitise(hostname || os.hostname()).split('.')[0]
  for (const raw of [env.TMARCHY_BANNER, fileValue(stateHome, env)]) {
    const w = sanitise(raw)
    if (!w) continue
    // A word the font cannot draw at all is a BLANK screensaver: demo.render
    // does `if (!box) return 0`, with nothing on screen to say why. Falling
    // through to the hostname is the one failure mode you can actually read.
    if (renderable && !renderable(w)) continue
    return w
  }
  return host
}

module.exports = { resolveBanner, sanitise, MAX }

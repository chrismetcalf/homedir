// The screensaver's banner word -- tmarchy/lib/banner.js.
//
// The demo mode draws a word in block letters, and until now that word was
// always os.hostname(). This resolves an optional per-host override, so a box
// can introduce itself as something other than its DNS name.
//
// Every assertion names the sabotage that makes it fail.
'use strict'

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { resolveBanner } = require(path.join(__dirname, '..', 'lib', 'banner'))

// Every call passes an explicit stateHome, and that is not tidiness: the
// default is the REAL ~/.local/state/tmarchy/banner, so a suite that let the
// default stand would read whatever this host happens to have chosen -- "no
// override reads as the hostname" would then fail on precisely the host the
// feature is for. The same trap bin/tmux-pane-titles-selftest documents.
function sandbox(contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'banner-test-'))
  if (contents !== undefined) {
    fs.mkdirSync(path.join(dir, 'tmarchy'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'tmarchy', 'banner'), contents)
  }
  return dir
}

// --- precedence -------------------------------------------------------------

// Sabotage: return the hostname unconditionally and this fails.
test('the env override wins', () => {
  assert.strictEqual(
    resolveBanner({ env: { TMARCHY_BANNER: 'OTTO' }, stateHome: sandbox(), hostname: 'docker-host' }),
    'OTTO')
})

// Sabotage: drop the file from the candidate list and this fails while the env
// test above still passes.
test('the state file is used when the env is unset', () => {
  assert.strictEqual(
    resolveBanner({ env: {}, stateHome: sandbox('OTTO\n'), hostname: 'docker-host' }),
    'OTTO')
})

// The env is for a one-off; the file is the host's standing preference, so the
// env has to be able to override it rather than the other way round.
// Sabotage: reverse the candidate order and this fails.
test('the env beats the state file', () => {
  assert.strictEqual(
    resolveBanner({ env: { TMARCHY_BANNER: 'ENV' }, stateHome: sandbox('FILE\n'), hostname: 'h' }),
    'ENV')
})

// Sabotage: return '' instead of the hostname when nothing is set.
test('no override reads as the short hostname', () => {
  assert.strictEqual(
    resolveBanner({ env: {}, stateHome: sandbox(), hostname: 'docker-host' }),
    'docker-host')
})

// A missing file and an unreadable one are the same answer, and neither is an
// error: a screensaver that refuses to draw is worse than one that draws the
// hostname. Sabotage: let the readFileSync throw out of resolveBanner.
test('an unreadable state file is not fatal', () => {
  const dir = sandbox()
  fs.mkdirSync(path.join(dir, 'tmarchy', 'banner'), { recursive: true })  // a DIRECTORY, not a file
  assert.strictEqual(resolveBanner({ env: {}, stateHome: dir, hostname: 'h' }), 'h')
})

// --- sanitising -------------------------------------------------------------

// The value is drawn by a bitmap renderer, not run, so the hazard is not
// injection -- it is a byte the renderer writes to the terminal verbatim.
// Sabotage: drop the [[:cntrl:]] strip and this fails.
test('control bytes are stripped from the override', () => {
  assert.strictEqual(
    resolveBanner({ env: { TMARCHY_BANNER: 'OT\u001b[31mTO' }, stateHome: sandbox(), hostname: 'h' }),
    'OT[31mTO')
})

// Sabotage: drop the slice(0, 32) and this fails.
test('the override is capped at 32 characters', () => {
  const long = 'x'.repeat(100)
  assert.strictEqual(
    resolveBanner({ env: { TMARCHY_BANNER: long }, stateHome: sandbox(), hostname: 'h' }).length,
    32)
})

// Sabotage: drop the `if (!w) continue` and an empty file wins, blanking the
// banner -- this fails with '' instead of the hostname.
test('a whitespace-only file falls back to the hostname', () => {
  assert.strictEqual(
    resolveBanner({ env: {}, stateHome: sandbox('   \n'), hostname: 'docker-host' }),
    'docker-host')
})

// --- the renderable gate ----------------------------------------------------

// demo.render does `if (!box) return 0`, so a word the font cannot draw is a
// BLANK screensaver with nothing on screen to say why. An override of only
// unknown characters therefore has to fall back rather than be honoured.
// Sabotage: drop the renderable() check and this fails, returning 'æø'.
test('an override the font cannot draw falls back to the hostname', () => {
  const renderable = (w) => /[a-z0-9]/i.test(w)        // stands in for the font
  assert.strictEqual(
    resolveBanner({ env: { TMARCHY_BANNER: 'æø' }, stateHome: sandbox(), hostname: 'docker-host' , renderable }),
    'docker-host')
})

// ...and a renderable one is still honoured, so the gate cannot be satisfied by
// refusing everything. Sabotage: make the gate always return false.
test('a renderable override passes the gate', () => {
  const renderable = (w) => /[a-z0-9]/i.test(w)
  assert.strictEqual(
    resolveBanner({ env: { TMARCHY_BANNER: 'OTTO' }, stateHome: sandbox(), hostname: 'h', renderable }),
    'OTTO')
})

// No gate supplied means no gate applied -- the saver passes demo.renderable,
// but demo is an optional require there and may be null.
test('a missing renderable gate does not reject everything', () => {
  assert.strictEqual(
    resolveBanner({ env: { TMARCHY_BANNER: 'OTTO' }, stateHome: sandbox(), hostname: 'h' }),
    'OTTO')
})

# tmarchy

tmarchy is the native tmux status bar for this repo. It replaced
tmux-powerline on 2026-08-25 (design doc:
`docs/superpowers/specs/2026-08-25-tmarchy-design.md`; implementation plan:
`docs/superpowers/plans/2026-08-25-tmarchy.md`). It draws the same kind of
information tmux-powerline did — session, remote host, agent/load/branch/
battery segments, per-window tint for tmux-scout state — but as tmux format
strings plus one rate-limited callout, instead of a shell script forked per
segment per window per redraw.

Ideas not yet built live in [BACKLOG.md](BACKLOG.md); the items scoped out at
the start are in the design doc's "Deferred" table.

## The governing invariant

**Node runs at most once per status-interval.** Under tmux-powerline, with a
dozen agent-worktree windows open, status-bar forks ran at 7.7/sec; under
tmarchy the same session runs 0.5/sec. That number is the whole point of this
rewrite, and every design choice below exists to protect it.

Note the precise claim: *node* runs at most once per interval, not *nothing
forks a shell*. tmux does fork a shell for the `#()` callout on every
invocation — that shell is `tmarchy-tick-guard`, and it's cheap because it
exits on bash builtins alone without ever starting node.

What drives how often that callout runs is not redraws from busy panes. It's
`status-interval` × the number of attached clients, plus one more for every
explicit `refresh-client -S`. Measured: `status-interval 5` idle and
`status-interval 5` with a pane in a tight echo loop both sit at 0.20/sec —
pane output does not move the number at all. `status-interval 1` with 1, 2,
and 3 attached clients measures 1.00/sec, 1.90/sec, and 3.00/sec. And
`status-interval 5` with something calling `refresh-client -S` at 10 Hz
measures 9.60/sec. The 2.0 node spawns/sec that originally motivated this
guard was 2 attached clients on tmux-powerline's `status-interval 1` — not a
redraw storm from a dozen busy panes.

The guard is still worth keeping: a low interval, several attached clients
(tmux over multiple terminals/ShellFish connections, say), or anything
polling with `refresh-client -S` can drive the callout often enough that an
*unguarded* ticker would burn real CPU on node startup alone (~58 MB and
~0.15s per spawn). `status-interval` bounds how fresh the data is; without
the guard, attached-client count and any `refresh-client -S` caller would
still bound how often node actually runs. Only a guard that runs *before* any
expensive process starts can bound that unconditionally.

## The four layers

1. **`tmarchy.tmux`** — the entry point. Loaded by an explicit `run-shell`
   in `.tmux.conf` *after* `tpm`'s `run` line, not registered as a tpm
   `@plugin` — three separate incidents in this repo have come from tpm load
   ordering (tpm resourcing `.tmux.conf` fragments in an order this repo
   doesn't control), and tmarchy owns the top-level entry point instead of
   trusting it. On every load it restores the persisted theme from
   `~/.local/state/tmarchy/theme` (`$XDG_STATE_HOME` if set), falling back to
   `tokyo-night` if that file is missing or names a theme that no longer
   exists on disk, then sources `bar.conf`. Idempotent — safe to run on every
   `prefix + r`.

2. **`bar.conf`** — the bar itself. `status-left`, `status-right`, and both
   window-status formats, entirely as tmux format strings (`#{...}`) reading
   `@theme-*` (colours) and `@bar-*` (segment values) options. Values are one
   `status-interval` stale by design — a value written during a render is
   picked up by the *next* one — which is invisible at the 5s interval this
   repo runs. The **only** shell-out anywhere in this file is the single
   guarded `#()` described next; everything else is pure tmux format
   evaluation, which cannot fork.

3. **`bin/tmarchy-tick-guard` + `bin/tmarchy-tick`** — the ticker,
   split in two specifically so the expensive half never starts unless it's
   going to do work. `tmarchy-tick-guard` is bash, builtins only — no
   `date`, no `cat`, no test binary on the common path — because the cost
   this guard exists to avoid *is* process startup, so the guard itself
   can't pay it. It stamps a per-user file with the last time it let a tick
   through and skips (forking nothing at all) if less than
   `TMARCHY_TICK_MIN_INTERVAL` (default 5s, matching `status-interval`) has
   elapsed. Only a call that survives the guard execs `tmarchy-tick`, a node
   script that queries tmux once, computes everything, and writes the
   results as tmux options (`@scout-state` / `@remote-host` per window,
   `@bar-load` / `@bar-agents` / `@bar-branch` / `@bar-remote` /
   `@bar-battery` globally) for `bar.conf` to render on the next redraw.
   `tmarchy-tick` itself prints nothing — it exists purely for that side
   effect — and is written so a failed tmux query, a failed segment, or an
   uncaught exception all leave the previous option values standing rather
   than blanking or erroring the bar. `tmarchy-tick` is directly runnable on
   its own (that's what `time tmarchy/bin/tmarchy-tick` in
   `CLAUDE.md`'s troubleshooting section does); `tmarchy-tick-guard` is what
   `bar.conf` actually invokes.

4. **`lib/` + `segments.d/`** — the engine `tmarchy-tick` calls into:
   - `lib/tmux.js` — the only place that shells out to `tmux` itself
     (`execFileSync`, batched: every caller accumulates `set-option` ops and
     flushes once rather than one tmux invocation per option).
   - `lib/context.js` — one `tmux display-message` call that returns the
     current pane's path/command/pid as the basis for every segment,
     tab-separated (not space-separated — user paths contain spaces) and
     parsed from the right so a tab embedded in a path can't shift the
     other fields.
   - `lib/scout.js` — per-window tmux-scout state (wait/busy/done/idle),
     moved verbatim from the old `bin/tmux-scout-window-tint` behaviour,
     including the pane-content fallback for hosts where the
     `PermissionRequest` hook hasn't fired yet.
   - `lib/segments.js` — loads every `*.js` file in `segments.d/`, and
     renders each in its own `try`/`catch` so one broken segment can never
     take another, or the bar, down with it.
   - `segments.d/*.js` — the segments themselves: `agents`, `battery`,
     `branch`, `load`, `remote`.

## How to add a theme

Copy an existing file in `themes/` (e.g. `cp themes/tokyo-night.conf
themes/my-theme.conf`) and set its fourteen `@theme-*` options to your
palette:

```
@theme-bg   @theme-fg     @theme-dim    @theme-accent  @theme-accent-alt
@theme-border  @theme-wait  @theme-busy  @theme-done   @theme-remote
@theme-info @theme-accent-muted  @theme-alert  @theme-fg-muted
```

The first ten describe the bar. The last four exist for the **prompt**,
which draws distinctions a status bar does not: a load average merely high
against one that is critical, a truncated path segment against its anchor.
Take them from your palette's own published colours rather than deriving
them from the first ten — derived values collapse saturated darks into grey,
which is the same trap that turned p10k's error red into a dim blue-grey.

Three of them must be pairwise distinct: `@theme-info`, `@theme-remote` and
`@theme-done` render on one prompt line (the load segments, the directory,
and VCS-clean), so reusing a hue there reads as a rendering bug rather than
as a palette choice. A palette short on hues should reach for a *shade* — a
neutral aqua against a bright one — not reuse. `bin/tmarchy-theme-selftest`
enforces this.

Two of the fourteen are names, not colours: `@theme-nvim` and `@theme-bat`
name a real colorscheme and a real bat theme. bat **silently ignores** an
unknown theme name, so the selftest checks the one you write actually
exists.

Nothing else references a theme file by name: `bin/tmarchy-theme` and
`bin/tmux-theme-pick` (the which-key `+Set → Theme…` entry, and one of
tmux's fzf pickers in its own right) both list themes by globbing
`themes/*.conf`, so dropping a new `.conf` in is the whole job — there is no
menu entry to add. (There used to be: a `+Theme` which-key submenu once
listed every theme as its own entry, needing a new one per theme. It was
replaced by `tmux-theme-pick`'s single glob-driven entry for exactly this
reason.) Run `tmarchy/bin/tmarchy-selftest` afterward — it asserts every
theme file defines every required colour and that the theme count matches
what's on disk.

## The quota segment is not like the others

`segments.d/quota.js` is the one segment whose data does not come from the
machine it runs on. It reports how close the account is to its Claude plan
limits, from `GET /api/oauth/usage` — the endpoint `/usage` itself uses,
authenticated with the OAuth token in `~/.claude/.credentials.json`.

Three things about it differ from every other segment, and all three are
deliberate:

- **The network call never happens in the tick.** `bin/tmarchy-usage` is spawned
  *detached* when the cache goes stale and writes
  `~/.local/state/tmarchy/claude-usage.json`; the segment only ever reads that
  file. An HTTP call inside `tmarchy-tick` would stall every redraw whenever the
  network is slow. There is no cron or systemd timer to install — the tick
  spawns it — so a fresh checkout needs no extra setup step.
- **It renders nothing below 80%.** Like `agents.js`, `summarise()` returns a
  string or null, and `bar.conf` hides the whole slot for an unset option. The
  normal state is invisible.
- **The endpoint is undocumented.** It was found by strings-ing the CLI binary,
  so it may change or vanish. Every failure path writes a cache record with
  `ok: false` and renders nothing rather than breaking the bar. Ask it directly
  with `bin/tmarchy-usage --doctor`, which prints the last fetch time, HTTP
  status and parsed buckets — below the threshold a healthy quota and a broken
  refresher look identical, so that flag is the only way to tell them apart.

## How to add a segment

Add one file to `segments.d/` exporting:

```js
module.exports = {
  name: 'mysegment',        // becomes @bar-mysegment
  enabled: (ctx) => true,   // optional; skip the segment entirely when false
  render: (ctx) => 'value', // return null/undefined/'' to suppress this tick
}
```

`ctx` is the object from `lib/context.js` (`panePath`, `paneCommand`,
`panePid`, `hasContext`). `lib/segments.js` picks the file up automatically
— no registration step — and wraps the call in its own `try`/`catch`, so a
throwing segment degrades to "absent" rather than breaking the tick. To
actually render, add a clause to `bar.conf`'s `status-right` following the
existing `#{?#{@bar-<name>},...,}` pattern for the other segments.

## How to publish agents that are not tmux panes

scout answers "what agents are running in this tmux server". Anything without
a pane — a containerised relay, a queue runner, a daemon on another box — is
invisible to it, and tmarchy does not learn about such things one at a time.
It reads a drop directory instead:

```
~/.local/state/tmarchy/agents.d/<producer>.json
```

```json
{
  "generatedAt": 1789400000000,
  "ttlMs": 30000,
  "agents": [
    { "key": "goal:hf-manpack", "label": "hf-manpack", "state": "wait",
      "subagents": 0, "pane": null, "agentType": "claude" }
  ]
}
```

`state` is one of `wait` / `busy` / `done` / `idle` — the same vocabulary the
bar tint and the screensaver already use. `subagents`, `pane`, `agentType` and
`icon` are optional. `bin/otto-agents-publish` is a worked example: it maps
Otto's goal and realtime containers into this shape and is run once a minute
by cron.

### The merged view is `lib/roster.js`

`readProviders()` is the raw source for drop-directory agents, and `scout.js`
is the raw source for agents with a pane. **Neither is the whole list.**
`lib/roster.js` `liveRoster()` is, and anything that wants to answer "is
anything waiting on me" should use it.

That file exists because the two sources had no merged view and only
`bin/tmarchy-saver` concatenated them. On 2026-11-28 an otto goal agent sat in
`wait` while `@bar-agents` reported "1 busy" and the sidebar's `@agents-rows`
listed five panes, none waiting — an agent was waiting on a human and both
surfaces a human looks at said otherwise.

Two things are still true and worth knowing:

- **The bar's `segments.d/agents.js` counts WINDOWS**, deliberately, so that
  its number matches the number of tinted tabs you would go looking at.
  Provider agents have no window, so the bar still does not see them. Closing
  that is a separate decision about what the bar's number means, not a bug in
  the segment.
- **`bin/tmux-agents-rows` reads `status.json` on a third path of its own**, so
  it lists agents `paneRows()` drops — measured the same day, `liveRoster()`
  reported 2 agents where `--json` reported 6, the difference being panes whose
  scout session has ended but which are still `idle`.

A provider agent carries **no timestamp**, and `roster.js` does not invent one:
`since` and `seconds` stay `null`, and `compareAgents` sorts a null age last
within its state group, so "we do not know" never outranks "has waited eight
minutes".

### Icons

The panel's leading glyph is resolved by `iconFor()`: the agent's own `icon`,
then one for its `agentType`, then the state glyph it would have drawn anyway.
Nothing is lost when an identity glyph takes that slot — the state is still
carried by the row's colour and by the word beside the label.

An icon must be **one terminal column**. The saver draws into a fixed
character grid, so a double-width glyph overflows every row it lands on and
shoves the panel sideways — the same failure the rain renderer hit with
full-width katakana, and one that reads as a layout bug rather than a width
bug. The check allowlists narrow ranges rather than blocklisting wide ones:
the set of wide characters grows with every Unicode release, the set of things
worth putting in a 1-column slot does not. ASCII, arrows, maths, geometric
shapes, and both Private Use Areas — which is where every glyph this repo
already draws lives. Measured rather than assumed: tmux reports `cursor_x = 1`
for U+F03EB and `2` for an emoji. A refused icon costs the icon, never the
agent.

`TYPE_ICONS` maps `agentType` to a glyph, and reaches tmux panes as well as
providers because scout records carry an `agentType` too — so a Codex pane and
a Claude pane stop looking identical. **`claude` is deliberately absent**: it
is very nearly every row on this host, and an icon on every row distinguishes
nothing, so that slot goes on carrying the state glyph.

One trap this uncovered: Nerd Font glyphs live in plane 15, where a single
glyph is **two UTF-16 units**. `bin/tmarchy-panel.js`'s `row()` padded with
`.length`, which was correct while every glyph it drew was in the BMP, and
silently short by a column once one was not.

Four rules, each of which exists because the file comes from code this repo
does not control:

1. **The TTL is mandatory.** A file with no fresh `generatedAt` is ignored,
   not trusted, and `ttlMs` is capped at ten minutes so it cannot be used to
   opt out. A `generatedAt` in the future is refused outright — it would never
   expire. A producer that dies has to decay to nothing on its own, because
   tmarchy has no way to ask whether it is still alive, and a phantom agent is
   not cosmetic: it pins the screensaver's breath and raises a banner about
   work that is not happening. `homedir-doctor` reports an expired file,
   because on screen a dead producer and a quiet one look identical.
2. **JSON, never code.** Unlike `segments.d/`, this is data. A JS drop-in
   would give anything that can write the directory a foothold inside the
   frame loop; the worst a malformed JSON file can do is cost its own rows.
   It also means a producer can be bash, python, or a cron job in another
   repo.
3. **The filename is the identity.** `producer` comes from the file's stem,
   never a field inside it, and every key is prefixed with it. So a file
   cannot claim to be another producer, and a provider key can never collide
   with a tmux pane id — which matters, because the key is what the
   screensaver's click handler resolves.
4. **Nothing reaches a command line unvalidated.** `pane` is the only field
   that does, and it must look exactly like a tmux pane id. There is
   deliberately no "command to run to reach me" field; that would reintroduce
   rule 2 through the side door. An agent with no pane gets no click region at
   all, rather than a name that looks live and goes nowhere.

**Which surfaces read it.** The screensaver, today. The bar's `agents` segment
and `prefix + ~` are window-scoped by construction — they count tinted tabs and
navigate to panes — so a paneless agent has nothing to mean there. That is a
property of those surfaces, not a gap in the contract: `lib/agents.js` is a
plain `readProviders()` that any of them can concatenate the day it has
something sensible to do with an agent that is not somewhere you can go.

## What a frame costs

The screensaver is a 20fps full-screen animation, and on a remote client that
is a data bill. Measured on a real backgrounded iPhone client over Tailscale:
**305 KB/s at 52x27 — a gigabyte an hour**, for a picture that was not on
screen. Three things now keep it down, and they are independent:

| | 52x27 | 209x61 |
|---|---|---|
| before | 1068 MB/hr | 4340 MB/hr |
| after | **92 MB/hr** | **1868 MB/hr** |

**Frame diffing** (`writeFrame` in `bin/tmarchy-saver`). Only changed cells are
emitted. SGR state is terminal-global and survives cursor moves, so the
background is set once per full repaint and a foreground only when it actually
changes; nothing is reset mid-frame, because a reset would clear the
background too. A blank cell never sets a colour — a space shows no
foreground, and blanks are most of what changes as the solid turns.

tmux already does this for a pane: the same content through a pane reached a
client at 37.8 KB/s against 303.7 direct, eight times less. But **tmux is not
in the path for the case that matters** — a locked client runs `lock-command`
with its own tty as stdin and stdout (verified: the tty the lock command sees
is the device `list-clients` reports), so for the screensaver nothing is
diffing anything.

**Colour quantisation** is the biggest lever, and that is not obvious.
Measured on one frame at 52x27: **81% of the bytes are colour escapes**, and a
frame emits ~250 of them for only ~76 distinct colours — the same colours
re-established over and over, because a shaded solid scanned row by row puts a
different face in every few cells. Rounding the channels merges neighbouring
shades and a merged neighbour costs nothing at all. Quantising to 16 cut a
20fps phone-sized frame from 170 to 61 KB/s. It is tiered by width, and even
the widest tier rounds to 4 (64 levels per channel, past anything the eye
resolves on a character grid) which is worth 1.7x on a desktop.

**Frame rate by width**: 20fps at 120 columns or more, 12 at 100, 6 below.
`--fps N` overrides. Columns are an honest proxy for "small remote window" and
nothing better is available to a process whose whole world is one tty; a
formula over cell count would only dress the guess up as arithmetic.

**The middle boundary is 100 because of a measurement, not because it is a
round number.** ShellFish on an iPhone reports **84 columns**, so an
80-column break put the device this whole exercise was about one tier too
high: 294 MB/hour where the cheap tier costs 126 at the same size. That was
larger than any other factor left. A window under a hundred columns is a small
window, and the cost of being wrong the other way is a laptop split animating
a little more coarsely.

**Halving the frame rate does not halve the bytes.** Measured at 84x44: 20fps
costs 70.7 KB/s, 12fps 55.4, 6fps 35.4 — ratios of 1.00, 0.78 and 0.50. Fewer
frames each change more of the screen. Worth knowing before reaching for an
even lower rate, and worth knowing when setting a test threshold: a bound
derived from the frame rates alone would be 0.30 and would fail against
correct code.

**Motion is measured in time, not frames.** Everything in the renderers is
tuned in frames — the morph cycle, the banner pulse, the rotation increments —
so a lower rate has to advance *more* per call or the picture does not get
cheaper, it gets slow: at 6fps the solid would turn at less than a third of
its speed. `step` (how many 20fps frames one call represents) scales the
accumulators, and `tmarchy/test/saver-geo.test.js` asserts a second of wall
clock turns and breathes the same amount at any rate.

What did **not** work, so nobody re-derives it: bridging short unchanged gaps
to avoid cursor jumps. Cursor addresses are only 6% of the bytes, and a sweep
from 0 to 32 cells of bridging moved the total by less than 1%.

## Running the tests

Two independent suites:

```bash
node --test tmarchy/test/*.test.js   # unit tests for lib/ and segments.d/
tmarchy/bin/tmarchy-selftest         # end-to-end: real (throwaway) tmux server + render
```

**Use the explicit `*.test.js` glob, not the directory.** On this node
build, `node --test tmarchy/test/` does not glob-search the directory — it
silently reports a bogus `1 test, 1 fail` instead of running the suite.
`node --test tmarchy/test/*.test.js` is the form that actually works.

`tmarchy-selftest` spins up its own throwaway tmux server and
`XDG_STATE_HOME` (never touches a live session or your real persisted
theme), asserts tmarchy loads without error, that theme options and
restore-from-persisted-state both work, that rendering produces the right
SGR codes, that the tick guard actually rate-limits and recovers from a
corrupt stamp file, that the theme switcher lists/sets/rejects themes
correctly, and that every shipped theme defines every required colour.

That last check unsets every `@theme-*` option before sourcing each theme.
All nine go into the same throwaway server, so without the unset a theme
inherits whatever the previously-sourced one set and the assertion is
vacuous for all but the first — deleting a colour from `kanagawa.conf`
passed cleanly, because `jewel.conf` had set it moments earlier.

`bin/tmarchy-theme-selftest` is the other half, and covers what leaves the
bar: that every theme declares all fourteen colours, that the three the
prompt renders together stay distinct, that `current.p10k.zsh` holds only
values p10k understands (`#rrggbb` or a bare index — never tmux's
`colour214`), and that the generated Claude Code theme is valid JSON whose
every token is hex. Both downstream *names* are checked against what bat and
nvim actually have, because both fall back silently rather than erroring.

It exports `XDG_STATE_HOME` **and** `CLAUDE_CONFIG_DIR` into a scratch dir
for the whole run. That is not belt-and-braces: the Claude Code output
writes outside the state dir, and when it was added three of the five `sync`
calls carried only `XDG_STATE_HOME`, so running the suite quietly rewrote
the real `~/.claude/themes/tmarchy.json`.

## Rollback

```
git checkout 2d92d6b^ -- .tmux.conf     # 2d92d6b^ == 85d4fd3
tmux source-file ~/.tmux.conf           # or prefix + r, to apply it live
```

That is the whole rollback. `2d92d6b` (the commit that stood tmarchy up and
retired powerline) touched **`.tmux.conf` and nothing else**, so restoring
that one file to its pre-tmarchy revision restores the pre-tmarchy tmux
config exactly. Verified: exit 0, and the resulting `.tmux.conf` is
byte-identical to the pre-tmarchy one. The `tmarchy/` tree stays on disk but
nothing sources it, so rolling *forward* again is a `git checkout` away too.

Do not revert Task 7 (`9cddda7`) — it updated
`.config/tmux-powerline/segments/tmux_scout.sh` to the renamed ticker path in
its own commit, so powerline's scout segment keeps working either way, and
reverting it isn't needed and isn't harmless.

### Why not `git revert`

**`git revert 2d92d6b` does not apply.** It was the documented instruction
twice, and it has been wrong both times. `f2bbe0c` ("correct the rollback
instruction") rewrote the very comment block `2d92d6b` introduced, so
reverting the earlier commit alone conflicts in `.tmux.conf` — in the
emergency procedure, during the emergency, on a config that lives on three
machines.

`git revert --no-commit f2bbe0c 2d92d6b` *does* apply cleanly today (exit 0,
`.tmux.conf` byte-identical). It is still the wrong thing to document,
because it is a chain that has to be extended by hand every time anything
edits `.tmux.conf` — which is precisely how this instruction broke the first
time. The checkout above has no such coupling: it names a fixed pre-tmarchy
revision of one file and cannot conflict with anything committed after it.

### Why not just uncomment the plugin line

Do **not** "roll back" by uncommenting the `# set -g @plugin
'erikw/tmux-powerline'` line in `.tmux.conf` and leaving the rest alone. That
was the original plan for this rollback and it is wrong — actively dangerous,
not just incomplete. `2d92d6b` didn't only add tmarchy: it also deleted the
native window-status formats and the post-tpm `status-interval 5`
reassertion that were holding tmux-powerline in check. Uncommenting the
plugin line without restoring the rest of the file hands tmux-powerline back
its per-window `#()` callout at `status-interval` 1 — which is the 2026-08-21
fork storm, verbatim (12 windows × 1 Hz × a forked shell, 1,180 forks/sec
measured at 73% idle CPU). This was verified by running exactly that
combination on a throwaway server. `.tmux.conf` documents this at the
commented plugin line; this section exists so the same warning is findable
from here too.

## Things that cost real debugging time here

**`tmux new-window -t <session>` is not the same as `-t <session>:`.** Measured
on a scratch server: `new-window -t t -n x` works while session `t` has one
window and then fails with `create window failed: index 2 in use` once it has
two. The trailing colon pins the target to the session, so tmux picks the next
free index. `bin/tmarchy-saver-selftest` uses the colon form for exactly this
reason — the bare form passed the first time it ran and broke the moment a
second window was added.


- **A running tmux server does not un-apply a deleted `set` line.**
  `source-file` only applies what it currently reads; an option set by a
  line that existed in an *earlier* `.tmux.conf` stays set on an
  already-running server until something explicitly unsets it
  (`set -gu <option>`). `.tmux.conf` does this deliberately for the
  hardcoded colour block tmux-powerline used to own (`status-bg`,
  `status-fg`, etc.) — see the `set -gu` block right before the `tpm` run
  line.
- **`status-bg` / `status-fg` are deprecated aliases that win over
  `status-style`.** If both are set, tmux draws with the alias, not the
  style — a live server that still has `status-bg` set from a pre-tmarchy
  session will visibly ignore `bar.conf`'s `status-style` until `status-bg`
  is explicitly unset (`set -gu status-bg`), which is what `.tmux.conf` does.
- **A `#()` callout re-runs roughly once per `status-interval` *per attached
  client*, plus once per explicit `refresh-client -S` — not once per
  `status-interval` total, and not driven by pane output at all.** This is
  the reason `tmarchy-tick-guard` exists: a ticker that assumes it's called
  once per interval, full stop, is wrong the moment a second client attaches
  (tmux over two terminals, say) or something starts polling with
  `refresh-client -S`. Measured rates are in the README's "governing
  invariant" section above; a dozen busy agent panes producing terminal
  output did not move the callout rate at all.
- **`node --test <directory>` does not glob-search on this node build.**
  It reports a bogus `1 test, 1 fail` instead of an error or a real
  collection failure, which reads exactly like "the suite has one test and
  it's broken" — it isn't. Always pass an explicit glob:
  `node --test tmarchy/test/*.test.js`.

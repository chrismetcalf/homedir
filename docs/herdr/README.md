# herdr

Notes on the herdr config here, and a patch for the tmux converter that
produced its first draft. Written 2026-12-26.

## Where the config lives

`.config/herdr/config.toml` is tracked here, and `~/.config/herdr/config.toml`
is a **symlink to it**, so the live file and the repo copy cannot drift.

`~/.config/herdr/` itself stays a **real directory**, deliberately. gitfix
links `.config/` one entry deep — `~/.config/<name>` becomes a symlink to
`.homedir/.config/<name>` — so linking `herdr` wholesale would put herdr's
sockets, its 340 KB server log, `session.json` and `session-snapshots/`
inside the repo. Linking the single file keeps all of that out, at the
cost of two things worth knowing:

- **`bin/gitfix` prints one line about it every run**: `herdr in
  …/.homedir/.config is also in .`. That is `dircombine` declining to
  replace a real directory with a symlink — verified against its source
  and by running it on a scratch pair: it warns, links genuinely new
  entries as usual, and leaves the existing directory untouched. The line
  is informational, not a failure.
- **A fresh host gets the file symlink from `homedir-setup`**, as of its
  `herdr-config` step. It creates `~/.config/herdr` as a real directory and
  links the single file, which is the arrangement above rather than a
  shortcut to it. Three cases it handles, because the first run of herdr on
  a new box produces the third:

  | what is at `~/.config/herdr/config.toml` | what the step does |
  | --- | --- |
  | nothing, or a link elsewhere | links it into the checkout |
  | a byte-identical copy | replaces it with the link |
  | a **different** file — herdr's own 69-byte default | moves it to `config.toml.bak`, then links |

  It never writes on top of an existing `config.toml.bak`, and it refuses
  rather than repairing when `~/.config/herdr` is **itself** a symlink,
  because undoing that means deciding what to do with the sockets and logs
  already inside it. By hand the equivalent is still:

  ```bash
  mkdir -p ~/.config/herdr
  ln -s ~/.homedir/.config/herdr/config.toml ~/.config/herdr/config.toml
  ```

`.gitignore` carries `.config/herdr/*` with a `!config.toml` exception as a
guard, so that if the whole directory is ever linked in, the sockets and
logs still cannot be committed by accident.

## What is NOT tracked

Everything else in `~/.config/herdr/` is runtime and stays on the host:
`herdr.sock` and `herdr-client.sock`, `herdr.sock.agent` (a symlink into
`~/.ssh/agent/`), `herdr-server.log`, `herdr-client.log`, `session.json`,
`session-snapshots/` and `.plugins.lock`. The previous 69-byte config is
kept beside them as `config.toml.bak`.

`~/.login-multiplexer` is also per-host and untracked — it chooses what
`.zlogin` attaches on SSH login. See the comments in `.zlogin`.

The installed config was generated from `.tmux.conf` and hand-corrected;
the previous 69-byte file is at `~/.config/herdr/config.toml.bak`.
`herdr config check` validates it, and `HERDR_CONFIG_PATH=<file> herdr
config check` validates a candidate **without touching the live one** —
which is how every key spelling in it was verified rather than guessed.

Two findings from that probing, both worth keeping:

- **A key collision silently disables one binding**, and `herdr config
  check` does *not* flag a clash against an unstated **default**. Setting
  `reload_config = "prefix+r"` alone reports `config: ok`, while herdr's
  default `resize_mode` is also on `prefix+r`. Every displaced default
  must therefore be relocated explicitly. Six are, in the config.
- **`prefix+ctrl+a` is reserved** when the prefix is `ctrl+a` — pressing
  it twice sends a literal prefix — so tmux's `bind ^A select-pane` has
  no equivalent and `cycle_pane_next` stays on `prefix+tab`.

## The two Claude-side pieces, which are not the same thing

**The skill** — `.claude/skills/herdr/SKILL.md`, which teaches Claude to
drive panes, tabs and workspaces. It is **generated**, not written:

```bash
herdr --skill > ~/.claude/skills/herdr/SKILL.md
```

It ships its own YAML frontmatter, so the output drops straight in. Being
generated, it goes stale when herdr updates — regenerate it after
`herdr update` and commit the diff. It self-gates on `HERDR_ENV=1` and
refuses to act outside a herdr pane.

**The integration hook** — a different thing with a confusingly similar
name. `herdr integration install claude` writes
`~/.claude/hooks/herdr-agent-state.sh`, which is what reports agent state
(working / blocked / done) into herdr's sidebar. Check it with:

```bash
herdr integration status      # claude: current (v11)
```

Note that hook is currently **untracked**, even though `.gitignore`
whitelists `!.claude/hooks/` precisely so hook scripts ship with the
settings that reference them. A fresh checkout gets the skill but not the
hook, and would need `herdr integration install claude` run by hand.

## `prefix+u` is bin/herdr-goto, not herdr's navigator

`prefix+u` opens **`bin/herdr-goto`**, a popup port of `bin/tmux-goto`.
herdr's own navigator is still there on **`prefix+g`**, its default key.

Why both: the native picker has no frecency ordering and does not start
in search mode. This one does, and promotes agents blocked on a human.

- Rows come from `herdr api snapshot` -- `pane_id`, `workspace_id`,
  `tab_id`, `agent`, `agent_status`, `terminal_title_stripped`.
- Order is two-tier: `blocked` agents first, then frecency, with
  frecency deciding *within* each tier so the tiers cost no ordering.
- States are printed in tmarchy's vocabulary (wait/busy/done/idle), not
  herdr's (blocked/working/done/idle/unknown). A picker that renamed
  them would be the one place in this repo they disagree.
- Jumping is `herdr agent focus <pane_id>`. The CLI's `herdr pane focus`
  is **direction-only** (`--direction left|right|up|down`), which looks
  like arbitrary panes are unreachable; they are not. `agent focus` takes
  a target, and `pane.focus` exists over the socket API.

**It is NOT alt-tab.** `tmux-goto` pins the previously-active window to
row 1, so `prefix+u` Enter is a toggle. Reproducing that needs
focus-change tracking and `herdr api` exposes only `snapshot` and
`schema` -- no event stream. (The socket schema does carry
`subscription_event`, so a daemon could.) Instead the picker EXCLUDES
the focused pane and lets frecency rank the rest, which makes row 1 the
pane you most recently jumped to. A focus change made some other way is
invisible to it.

Two traps recorded while building it, both verified rather than assumed:

- **The key move had to be explicit.** A herdr key collision *silently
  disables* one binding, and `herdr config check` does **not** flag a
  clash against an unstated default. Leaving `goto` implicit on
  `prefix+g` would have been exactly the kind of thing that stops
  working without a word.
- **`local a="$1" b="$a"` dies under `set -u`.** bash marks every name
  in one `local` statement local-and-unset *before* evaluating any
  initializer, so the later initializer sees `a: unbound variable`. This
  bit the suite's own sabotage harness. Split the declaration.

`herdr-goto` resolves bare because the herdr server's cached PATH carries
`/home/krezel/bin` -- checked against `/proc/<pid>/environ`, not assumed.
That PATH is captured at server START, so if it ever stops resolving,
suspect the server environment, not the script.

### `--with-nth` and `--nth` do not compose

The first build searched nothing at all. `--with-nth=2` does not merely
change what is *displayed*: it REPLACES the string fzf works on with
field 2 alone. `--nth=2` then indexes into that already-transformed
string, pointing at a field that no longer exists, so every query
matched zero rows. Use one or the other, not both.

This is a silent failure in the worst way -- fzf reports no error, the
picker opens correctly, rows render, and only typing reveals it.

### Colour comes from tmarchy's generated state

`ansi_for` is reused from `bin/lib/tmux-theme.sh` rather than re-inlined;
it has one home, and byte-identical copies of it once drifted. But
`theme_load` reads `tmux show -g`, and there is no tmux here, so the
palette is sourced from `~/.local/state/tmarchy/current.sh`
(`TMARCHY_WAIT/_BUSY/_DONE/_DIM/_ACCENT`). That means the picker follows
`tmarchy-theme sync` exactly like the bar, nvim, bat and the prompt.

Painting is a SEPARATE stage from row building, on purpose. The rows stay
free of control bytes, which is what lets the suite assert that nothing
escapes from an untrusted pane title -- an assertion that colouring
inside the row builder would make impossible to state.

Tests: `bin/herdr-goto-selftest`, 12 checks each sabotage-proved (24
assertions). Run it after touching either file.

## The Go To picker: press `/` to search

`prefix+u` here (herdr's `goto`, moved off its default `prefix+g` onto
tmarchy's picker key) opens the Go To picker. It does **not** start in
search mode the way an fzf picker does — typing does nothing until you
press `/`. From herdr's keyboard docs: "Press `/` to search names, agent
kinds, tabs, workspaces, branches, or paths".

| key | effect |
| --- | --- |
| `/` | start searching |
| `b` `w` `i` `d` | filter to blocked / working / idle / done agents |
| `a` | show all terminals again |
| `j` `k`, or arrows | move between rows, when not typing a search |
| Esc, `ctrl+[` | leave |

`b` is the one worth remembering: one keystroke narrows the picker to
agents blocked on a human, which with `ui.agent_panel_sort = "priority"`
covers most of what `prefix + ~` did in tmarchy.

**Do not "free up" the letters by clearing `navigate_pane_*`.** herdr
accepts `navigate_pane_left = ""` and friends without complaint — checked
— but it would be wrong twice: those bindings govern navigate mode, not
this picker, and `j`/`k` are the picker's own movement keys.

Two things the docs do **not** settle. The match algorithm is
unspecified: "fuzzy" appears nowhere in reference to this picker, so it
may be plain substring matching — do not promise fzf-style subsequence
search. And while Left/Right are documented as permanent aliases for
pane-left/right navigation, nothing says what pane up/down arrows do.

Either way the picker is **not** `bin/tmux-goto`: no frecency ordering,
no previously-active row pinned to row 1, so `prefix+u` then Enter is not
alt-tab. That gap is the argument for porting the picker properly, using
`herdr api snapshot` and `bin/lib/tmux-frecency.sh`.

## The sidebar's agent rows, and the two ways to add a column

`[ui.sidebar.agents] rows` decides what each agent entry says. herdr's
default is

```toml
rows = [["state_icon", "machine", "workspace", "tab"], ["agent"]]
```

which on this host is mostly blank space. Measured from `herdr api
snapshot` across all twelve live agents: `tab` is `"1"` for every one of
them, `agent` is `"claude"` for every one of them, and `machine` is a
single-machine host. So the default spends a whole second row and part of
the first saying nothing.

What this repo sets instead:

```toml
[ui.sidebar.agents]
rows = [
  ["state_icon", "workspace"],
  ["terminal_title_stripped"],
]
```

Same two-line height, and the second row now carries the one field that
moves. Claude Code keeps the pane title on whatever it is doing while a
turn is live (`3D printer skills access`, `Visible herdr agents`) and lets
it decay to the directory name when idle — so it reads as tmarchy's detail
column, informative exactly when there is something to be informed about.

State stays on the coloured dot rather than a `state_text` word: the
sidebar auto-sizes to 36 columns at most, `working` costs eight of them,
and `[theme.custom]` already paints that dot in tmarchy's wait/busy/done
colours.

**The token list is enforced, and a bad one costs you the whole config.**
`rows = [["cwd"]]` is a parse error — even though `cwd` is right there in
the API snapshot — and it reports:

```
unknown sidebar token `cwd`; custom tokens must start with `$`
; using defaults
```

Note the last clause. A parse error does not skip the offending key, it
falls back to **herdr's defaults for everything**, so one typo in a row
token silently takes the `ctrl+a` prefix, the theme and every displaced
keybinding with it. Validate with `HERDR_CONFIG_PATH=<candidate> herdr
config check` before the live file, and reload with `herdr server
reload-config` — `{"status":"applied","diagnostics":[]}` is the success
shape.

The built-ins are `state_icon`, `state_text`, `machine`, `workspace`,
`tab`, `pane`, `agent`, `terminal_title` and `terminal_title_stripped`.
Any one of them may be styled in place:

```toml
rows = [["state_icon", { token = "workspace", fg = "#7aa2f7", bold = true }]]
```

and `[ui.sidebar.agents.rows_by_agent]` gives a named agent its own rows —
useful once something other than `claude` is running here.

### A column herdr does not have: time in state

Anything else is a `$name` custom token, fed from outside:

```bash
# the positional pane id comes FIRST -- `--help` prints
# `[OPTIONS] <PANE_ID>` and is wrong; options before it are rejected
# with a bare "unknown option: <value>", which reads like a bad flag.
herdr pane report-metadata w1:p1 --source tmarchy \
  --token since=3m --ttl-ms 120000
```

Verified round-tripping: the value appears as `"tokens": {"since": "3m"}`
on the pane in `herdr api snapshot`, and `revision` bumps. `--ttl-ms`
matters — it is what makes a stale value disappear when the feeder dies
rather than sitting there lying. `--state-label blocked=wait` works the
same way and relabels herdr's vocabulary to tmarchy's, per pane.

**This is the one genuine gap, and it is why tmarchy's "how long has it
been waiting" is not here.** herdr reports `state_change_seq`, a counter
with no timestamp, so elapsed time cannot be derived from a snapshot at
all — a feeder would have to watch transitions and keep the clock itself.
The CLI has no event stream (`herdr api` offers only `snapshot` and
`schema`) — but **the socket does**, which the first pass of this note got
wrong by reading the CLI surface as the whole API. `herdr api schema
--json` lists 112 methods and events, among them `events.subscribe`,
`events.wait` and `pane.agent_status_changed`.

Built on 2026-12-27 — see "The dashboard is the clock" below.

## The dashboard is the clock

`tmarchy-dashboard` is the only thing that measures how long an agent has
been in its state, and both surfaces read it: the ESP32 board gets
`seconds`, and herdr's own sidebar gets a `$since` token pushed back.

Why there and not somewhere smaller: herdr reports `state_change_seq`, a
counter with **no timestamp**, so elapsed time cannot be derived from a
snapshot at all — it has to be watched across two. The dashboard service
was already the one long-lived process with a poll discipline, so it keeps
the clock rather than a second daemon existing to do it.

Three properties worth knowing, each of which is a way this goes wrong
quietly:

- **The clock ticks on its own timer, not on device requests.** The roster
  is computed on demand behind a 2000 ms cache floor; an agent that sat
  blocked for an hour while no device polled would come back reading `0s`.
  `TMARCHY_DASHBOARD_HERDR_TICK` (3000 ms) is that timer.
- **It is persisted**, to `~/.local/state/tmarchy/herdr-clock.json` (0600 —
  umask here is 002). pm2 has bounced this service three times; without
  persistence every age resets to a fresh lower bound on each bounce.
- **A first sighting is a lower bound, not a measurement.** A pane seen
  once carries `observed: false` and an age of "at least this long". Only a
  transition watched between two ticks is exact. The alternative — `null`
  until the state next changes — would show `-` forever for an agent that
  has been blocked since before the service started, which is the one row
  you most want an age on.

The write-back is gated on the **rendered string** changing, not on the
tick: `sinceLabel` rounds to minutes above a minute, so fifteen agents cost
at most fifteen socket writes a minute rather than fifteen every three
seconds. Both directions run over the unix socket (`session.snapshot` and
`pane.report_metadata`), never through the binary, so the whole loop forks
nothing. Set `TMARCHY_DASHBOARD_HERDR_FEEDBACK=0` to keep the board's ages
while leaving herdr's sidebar alone.

### What the board shows now, and the one thing still wrong

Before this, `GET /agents` served ten agents — seven otto providers and
three idle tmux panes — while `herdr api snapshot` reported twelve, one of
them working. Every agent the human actually worked in was invisible to the
display built to watch them. It now serves 24: fifteen herdr panes, two
tmux panes and seven providers, and `detail` is populated for the first
time (it was `''` for every agent previously, so the firmware's 36px
with-detail row was dead weight).

**The `+N more` footer now undercounts.** The firmware computes it as
`nAgents - drawn`, where `nAgents` is capped at `MAX_AGENTS` (14) during
parsing — so with 25 agents it reports "+1 more" when twelve are missing.
That is pre-existing and was invisible until today, because the roster had
never exceeded 14. It is cosmetic rather than dangerous: the payload is
sorted wait-first, and all four waiting agents land inside the first 14, so
nothing actionable is hidden. Fixing it properly means either reading the
already-served `counts.hidden` in the firmware or raising `MAX_AGENTS`, and
either way a reflash.

## Narrow screens: one responsive lever, and a pile of global ones

This config is read by a phone as often as by the workstation, and herdr
draws them differently. Secure ShellFish on an iPhone is roughly 40–55
columns in portrait and 80–100 in landscape; the pane area on the big
terminal measures 244×82.

herdr's default `mobile_width_threshold = 64` splits a phone's own range
down the middle — portrait got the single-column mobile layout, landscape
fell back to the **desktop** layout on a screen about 25 rows tall, which
is the worse of the two on the smaller screen. It is set to **100** here,
which covers both orientations of a phone while leaving an iPad and the
workstation on the desktop layout.

**It is the only space lever that is responsive.** It is evaluated against
the terminal's width, so it costs a wide client nothing. Every other one
herdr offers is global, and trimming the big terminal to suit the small one
is a different decision:

| option | saves | global cost |
| --- | --- | --- |
| `pane_outer_borders = false` | 2 cols + 2 rows | no frame on the desktop either |
| `pane_scrollbars = false` | 1 col, and keeps that column out of terminal-native selection | no interactive scrollbar |
| `pane_gaps = false` | space between splits | splits share dividers |
| `sidebar_max_width` (36) | sidebar width | long workspace names truncate |
| `sidebar_collapsed_mode = "hidden"` | the collapsed rail's width | nothing while expanded |

None of those are set. `hide_tab_bar_when_single_tab` is also deliberately
unset although it reclaims a row: it hides the whole tab bar, `tab_bar_right`
included, and almost every workspace here has exactly one tab — so the
load/hostname/clock entries would be hidden nearly always.

Two distinct failure modes when editing any of these, worth keeping straight:

```
mobile_width_threshhold = 90   -> unknown config key ui.…; ignoring key
mobile_width_threshold = "wide" -> config parse error …; using defaults
```

A misspelled **key** is ignored and the rest of the config still loads. A bad
**value** is a parse error, and a parse error takes the whole config down to
herdr's defaults. `0` is accepted and means "never use the mobile layout".

## Clicking stops working — check ShellFish first, not the box

Symptom on 2026-12-26: nothing in herdr's sidebar responded to taps —
the "new" and "menu" buttons, then no click target at all. The giveaway
was that it was **equally dead in tmux**, where the tmarchy sidebar's
click-to-jump binding had always worked.

Cause: the **mouse toggle in Secure ShellFish's keyboard settings**, on
the client. Nothing on this host was involved.

The check that points at the client rather than the server, and that is
worth running before touching any config here:

```bash
tmux show -gv mouse              # on
tmux show -gv allow-passthrough  # on
herdr config check               # config: ok  (ui.mouse_capture is true)
```

All three were already correct while clicking was dead. `mouse_capture`
is a red herring in particular: it defaults to **true**, so finding it
true tells you nothing, and setting it does not fix a client that is not
sending mouse events in the first place. Two different multiplexers
failing the same way is the signal — they share only the terminal.

## tmux2herdr-grammar-fixes.patch

[sohilladhani/tmux2herdr](https://github.com/sohilladhani/tmux2herdr) at
commit `2029da5` ("feat: initial release of tmux2herdr", v0.2.0) could not
parse `.tmux.conf` at all — it aborted on line 26. Its Pest grammar has
four bugs, each of which this repo's tmux config trips. The patch fixes
all four; **it is not upstreamed**, so a fresh clone still has them.

| Fix | Input that breaks without it |
| --- | --- |
| `option_name` accepts `_` | `set -g @override_copy_command '…'`, `@extrakto_grab_area` |
| `set_option` value is optional | `set -gu status-bg` — an unset carries no value |
| `command_body` spans balanced `{ }` | the multi-line `bind -n MouseDown1Pane if -F {…} {…}` block |
| caret notation `^A` == `C-a` | `unbind ^A` / `bind ^A select-pane -t :.+` |

Apply and build:

```bash
git clone https://github.com/sohilladhani/tmux2herdr && cd tmux2herdr
git apply /path/to/tmux2herdr-grammar-fixes.patch
cargo build --release && cargo test   # 116 pass, 0 fail
```

Upstream's own suite stays green with the patch applied (116/116), and
`.tmux.conf` then parses with no preprocessing.

## What the converter gets wrong even once it parses

Its output targets an older herdr schema and is **not valid for 0.9.5** —
do not pipe it straight into a config. `herdr config check` rejects three
of these; the rest are silent:

- emits a `[hooks]` section and `theme.status_bg` / `theme.status_fg`,
  none of which exist in 0.9.5;
- turns `run-shell -b "cmd"` into a command literally starting with `-b`;
- emits raw tmux verbs (`send-prefix`, `last-window`, `break-pane`,
  `if-shell`) as `type = "shell"` — they are tmux commands, and there is
  no tmux inside herdr to receive them;
- skips every `display-popup` binding, though herdr supports popups
  natively via `type = "popup"`;
- reads `set -gu status-bg` (an **unset**, handing the bar to tmarchy) as
  "set to empty".

**`--output` is a plain `fs::write`.** Despite the `# tmux2herdr: start/end`
markers implying a merge, it overwrites the whole target file. The
plugin's packaged `convert` action points at `~/.config/herdr/config.toml`,
so `herdr plugin action invoke convert --plugin tmux2herdr` will destroy
that file rather than update it. Generate to a scratch path and merge by
hand.

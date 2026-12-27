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
- **A fresh host will not create the file symlink.** `homedir-setup` does
  not know about it. Until it does, a new machine needs:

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

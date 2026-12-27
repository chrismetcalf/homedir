# herdr

Notes on the herdr config here, and a patch for the tmux converter that
produced its first draft. Written 2026-12-26.

## Where the config lives — and does NOT live

`~/.config/herdr/config.toml` is a **real file, not a symlink into this
repo**. `gitfix` links the entries of `.homedir/.config/` into
`~/.config/`, and there is no `.config/herdr/` here, so herdr's config is
the one piece of this setup that is neither version-controlled nor backed
up with the rest. Worth knowing before editing it.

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

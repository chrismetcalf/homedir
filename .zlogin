# ~/.zlogin — runs once per LOGIN shell, after .zshrc.
#
# Auto-attach a tmux session named "main" on interactive SSH login.
#
# Why .zlogin and not .zshrc:
#   - Login shells only: env-probe / non-login invocations skip the file
#     entirely, so no false "open terminal" error.
#   - Runs after .zshrc / .zshrc.local; exec'ing tmux here is safe.
#   - exec replaces the shell with tmux so detaching from tmux ends the
#     SSH session cleanly instead of dropping back to a stub shell.
#
# Gated on stdin/stdout actually being ttys: OpenSSH-based clients (mac
# Terminal, iTerm2, ShellFish, ssh-from-terminal) have real PTYs and this
# fires cleanly. Tabby's bundled ssh2-based client doesn't attach to a
# real PTY at .zlogin time — for Tabby, configure the profile's "Initial
# command" to run `tmux new-session -A -s main` directly, bypassing this.

# The $HERDR_PANE_ID guard is the same hazard from the other direction, and
# it is NOT hypothetical: herdr (the session manager in ~/.local/bin) opens
# each of its panes as a login shell, and that pane inherits $SSH_CONNECTION
# and has real ttys while $TMUX is unset. So every condition above held
# INSIDE herdr, and this file exec'd tmux over the pane that had just
# launched it -- herdr started correctly and was then replaced, which looks
# exactly like "the multiplexer setting was ignored". Hit via Secure
# ShellFish's persistence command, set to `herdr`, on 2026-12-26.
# herdr sets HERDR_PANE_ID in every pane it owns; its own skill file
# documents reading it, so it is a supported marker rather than an
# implementation detail.

# WHICH session manager to attach. Default tmux, so this file behaves
# exactly as it always has unless you opt in. To switch:
#
#     echo herdr > ~/.login-multiplexer     # or: none
#     rm ~/.login-multiplexer               # back to tmux
#
# This has to live here rather than in the SSH client. Secure ShellFish's
# "persistence command" is TYPED INTO THE SESSION, not passed as the ssh
# remote command -- so by the time it is typed this file has already
# exec'd tmux, and the typed `herdr` would land in a live pane of the
# `main` session and nest. The client cannot win that race; only .zlogin
# can decide, because it is what runs first.
#
# ESCAPE HATCH, and the reason the fallback below exists: `exec` replaces
# this shell, so a chosen multiplexer that dies on startup would end the
# SSH session instantly -- on every login, including the one you would
# need in order to undo it. Two defences. First, an unknown or
# not-installed choice falls through to tmux rather than failing. Second,
# a remote command skips .zlogin entirely, so this always gets you in:
#
#     ssh docker-host -t 'rm -f ~/.login-multiplexer'

_login_mux=tmux
[ -r "$HOME/.login-multiplexer" ] && read -r _login_mux < "$HOME/.login-multiplexer"

if [ -z "$TMUX" ] && [ -z "$HERDR_PANE_ID" ] && [ -n "$SSH_CONNECTION" ] && [ -t 0 ] && [ -t 1 ]; then
  case "$_login_mux" in
    none)
      unset _login_mux
      ;;
    herdr)
      unset _login_mux
      command -v herdr >/dev/null 2>&1 && exec herdr
      exec tmux new-session -A -s main
      ;;
    *)
      unset _login_mux
      exec tmux new-session -A -s main
      ;;
  esac
fi
unset _login_mux

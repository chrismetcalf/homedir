# tmarchy backlog

Ideas not yet built. The original design doc's "Deferred" table
(`docs/superpowers/specs/2026-08-25-tmarchy-design.md`) holds the items that
were scoped out at the start — layout presets, agent-aware navigation, the
keybinding overhaul. This file is for what came up afterwards.

---

## An agent can read `done` while it is still working

Reported 2026-11-28, about a session that was mid-turn at the time.

**Observed:** tmarchy showed the `.homedir` agent as `done` while it was
actively working.

**What every surface said, queried within a minute of the report:**

| Surface | Said |
| --- | --- |
| `@agents-rows` (the sidebar's AGENTS section) | `busy … %0 homedir` |
| `bin/tmux-agents-rows --json` | `{"pane":"%0","state":"busy","seconds":188}` |
| `@bar-agents` (the bar summary) | `2 busy` |

So it was **not reproducible from the data** a minute later — which is itself
the useful half of the report: the wrong reading is transient, not a stuck
value. Nothing here is a confirmed cause.

**Leading hypothesis, unconfirmed.** A long turn with gaps between tool calls
may be classified `done` in a gap. `done` means "finished its turn", and
nothing in the signal distinguishes *stopped* from *between two tool calls of
one turn*. Two pieces of circumstantial support, both seen the same day:

- `@agents-rows` carried `busy|…|%0|homedir|Bash done` — a row classified
  `busy` whose detail had already been built from a **stop**. The state and the
  detail disagreed inside a single row, which is what a race looks like.
- Every `done` row in `--json` carries `detail: "Bash done"`, so the detail is
  derived from the same stop signal the state is.

**What to establish first: which surface showed it.** The per-window tab tint
comes from `scoutStates()` — windows, with the highest-priority state winning —
while the rows come from `paneRows()`, per pane. If the tab was what read
`done`, the window/pane rollup is where to look. If it was the AGENTS list or
`prefix + A`, it is the classifier itself. These are different bugs and the
report does not yet distinguish them.

**Why it matters more than it used to.** A wrong state on a bar you glance at
is a shrug. On a display whose entire job is *"is anything waiting on me"*
(`docs/superpowers/plans/2026-11-28-tmarchy-dashboard.md`) a false `done` is
precisely the failure that makes you stop trusting the device — the same
reasoning that put the staleness rule in that firmware.

# tmarchy-dashboard — an ESP32 agent monitor on the LAN

**Date:** 2026-11-28
**Status:** design, awaiting approval
**Mocks:** `tmarchy/dashboard/design/*.svg` (generated), review page published 2026-11-28

## The problem

Knowing an agent is waiting on you currently requires looking at the tmux bar,
which means being at a terminal. A 2.8" ESP32 display on the desk answers the
same question without one.

The hardware is the ESP32-2432S028R ("Cheap Yellow Display"): 240x320 portrait
TFT, XPT2046 resistive touch, RGB LED, ESP32-WROOM-32. Several units. They
cannot run Tailscale, so they reach this box over the LAN.

## The blind spot this closes

Verified live on 2026-11-28:

```
readProviders()       → otto goal "update-the-leadership"  state=wait
tmux @bar-agents      → "1 busy"                           ← no mention
sidebar @agents-rows  → 5 pane agents, none waiting
```

tmarchy has two agent sources and no merged view:

- `lib/scout.js` — agents with a tmux pane
- `lib/agents.js` `readProviders()` — the `agents.d/<producer>.json` drop
  directory, for agents without one (otto's goals and containers, via
  `bin/otto-agents-publish` on cron)

Only `bin/tmarchy-saver` concatenates them. The bar's `segments.d/agents.js`
and `bin/tmux-agents-rows` read scout alone, so a waiting provider agent is
invisible on the bar and in the sidebar. `tmarchy/README.md:285` already names
this as a seam left open.

A device whose entire job is *"is anything waiting on me"* must not inherit
that gap. So this work introduces the merge as a single function, rather than
writing a third concatenation.

## Architecture

Four pieces, three of them in tmarchy:

| Piece | Path | Job |
| --- | --- | --- |
| Roster | `tmarchy/lib/roster.js` | THE merge: scout panes + `readProviders()`, deduped, sorted |
| Shaping | `tmarchy/lib/dashboard.js` | Pure: wire payload, truncation, counts, palette |
| Service | `tmarchy/bin/tmarchy-dashboard` | Long-lived HTTP server, run under pm2 |
| Firmware | `tmarchy/dashboard/firmware/` | Arduino + TFT_eSPI sketch |

`bin/tmarchy-dashboard` is a committed symlink into `tmarchy/bin/`, matching
`bin/tmarchy-theme`.

### Why a long-lived process, not a CGI

The naive service runs `tmux-agents-rows --json` per request. At a 2-second
poll that is a node spawn every two seconds forever — the shape of the
2026-08-21 fork storm, whose governing invariant is that *node runs at most
once per `status-interval`*.

So: one long-lived process that `require`s `roster.js` directly and serves from
a cache with a floor (`TMARCHY_DASHBOARD_MIN_INTERVAL`, default 2000ms). Any
number of displays polling at any rate then cost at most one recompute per
floor. Same reasoning as `tmarchy-tick-guard`.

### Wire format

`GET /agents` (bearer token required):

```json
{ "generated_at": 1764300000,
  "source_age": 3,
  "counts":  { "wait": 2, "busy": 1, "done": 0, "idle": 3, "hidden": 0 },
  "palette": { "bg": "#1a1b26", "fg": "#c0caf5", "wait": "#f7768e",
               "busy": "#e0af68", "done": "#9ece6a", "idle": "#565f89",
               "border": "#3b4261", "accent": "#7aa2f7" },
  "agents":  [ { "state": "wait", "seconds": 180, "label": "homedir",
                 "detail": "Bash: npm test -- --watch", "pane": "%11",
                 "producer": null } ] }
```

The server does three jobs the firmware should not:

1. **Sorts** waiting first, then longest in state — so a display trimming the
   list cannot drop an agent that needs you. Same rule as the sidebar's
   `agent_section` and the tick's row sort.
2. **Truncates** `detail` to `DETAIL_COLS` (30) and strips control bytes. The
   `bin/tmux-files` lesson: a window name or tool argument is untrusted text.
3. **Counts**, including `hidden` for rows that did not fit, so the device
   needs no arithmetic.

**`source_age` is load-bearing.** If scout's hooks stop firing, `status.json`
freezes and the classifier reports *idle* forever — a confident wrong answer.
The server reports the age of its own input so the device can refuse to present
stale data as current. This is the same reasoning that kept `lastToolError` off
the sidebar: a reading with no timestamp is a lie waiting to happen.

**`palette` means the firmware hardcodes no colours.** `tmarchy-theme sync`
then moves the display along with the bar, nvim and bat.

### Auth

Copied from `/opt/otto/scripts/cardputer-bridge.js`, which already solved this
for the Cardputer and StickS3:

- Per-device bearer tokens in their own JSON file,
  `~/.config/tmarchy/dashboard-tokens.json`, mode 0600
  (umask here is 002, so the mode is explicit — the `tmux-askpass` lesson)
- Reloaded per request, so revoking a token takes effect without a restart
- Fail closed: unreadable or missing file means no valid tokens
- Device name in logs, never the token
- `GET /health` is token-gated too

Counter-example in the same house: `smart-weather-clock` serves an
unauthenticated UI with its API key in the page body. Its notes record both as
defects.

### OTA

`GET /firmware/cyd.bin`, with `X-Latest-FW` on every response and an md5 the
device compares before pulling. Also copied from `cardputer-bridge`.

Not optional. `smart-weather-clock/CLAUDE.md` closes with *"No exposed update
mechanism… treat this as a fixed-function appliance"*, written up as a defect.
With several units, cardy is the **bootstrap** and OTA is the **steady state** —
one physical visit per device, ever.

## The device

### Poll and staleness

Poll every 2s. On failure keep the last frame but mark it stale; past 15s or 3
consecutive failures, dim the body to 28% and show a `NO LINK` band naming the
address and the outage duration.

**This is the firmware's most important correctness property.** A dashboard
that silently shows yesterday's "all idle" is worse than a blank screen: it is
the one failure that makes you stop trusting the device.

### Layout

240x320 portrait. Constants shared with `tmarchy/dashboard/design/make-mocks.js`,
so a drifted mock is a wrong picture rather than a wrong device.

| Band | y | px | Holds |
| --- | --- | --- | --- |
| Header | 0–38 | 38 | `AGENTS` + clock, then the counts line |
| Body | 40–292 | 253 | Agent rows |
| Footer | 293–320 | 27 | Source address, link dot, data age |

Rows are 36px with a detail line, 18px without. A 4px state stripe at x0, text
inset 9px. 253px holds seven expanded rows, or two expanded plus ten
collapsed; the remainder is counted as `+N more`.

**Agents first, details with the leftovers.** One line per agent is committed
before any second line, so a crowded screen loses detail, never an agent. A
`wait` row always gets its detail line; `busy` gets one only from slack.

### Colour

From the live tmarchy palette, served by the API:

| State | Token | Hex |
| --- | --- | --- |
| wait | `TMARCHY_WAIT` | `#f7768e` |
| busy | `TMARCHY_BUSY` | `#e0af68` |
| done | `TMARCHY_DONE` | `#9ece6a` |
| idle | `TMARCHY_DIM` | `#565f89` |

Red has exactly two meanings: an agent wants you, or the link is dead. Nothing
else ever turns red, on screen or on the LED.

### RGB LED and touch

LED on GPIO 4/16/17 (polarity confirmed on first flash, not assumed): red while
anything waits, red while the link is stale, off otherwise.

Touch is **read-only**, in two tiers:

- **No calibration:** any tap wakes the backlight from its dimmed state. Works
  on every unit out of the box.
- **Per-unit calibration:** a tap on a row expands it to its untruncated
  detail, pane id and exact age. 4-point routine stored in NVS so it survives
  a reflash. A long-press doing anything on the box is explicitly out of scope:
  no write endpoint.

## Build and flash

cardy (M5Stack CardputerZero, Pi CM0, Debian 13 arm64) is the jump host, but
**not** the build host: 352 MB RAM with ~99 MB available will not run the
xtensa toolchain.

```
arduino-cli compile        (this box)
scp firmware.bin cardy:    (over Tailscale: cardy, not 192.168.1.117 — no DHCP reservation)
ssh cardy esptool …        (pi is already in dialout; no sudo, which cardy would prompt for)
```

Wrapped as `tmarchy/dashboard/tools/tmarchy-dashboard-flash`.

One prerequisite the user must run — `esptool` is absent on cardy and
`Bash(pip install:*)` is denied to this agent:

```
ssh cardy 'pipx install esptool || pip3 install --user --break-system-packages esptool'
```

**Start from a CYD-specific TFT_eSPI setup.** Units sold as ESP32-2432S028R
ship with either an ILI9341 or an ST7789, and a generic `User_Setup.h` yields a
white screen rather than an error. Use `Setup303_CYD_ESP32-2432S028R.h` from
`witnessmenow/ESP32-Cheap-Yellow-Display` and confirm the controller per unit.

## Testing

Per this repo's standing requirement: every new assertion is sabotage-proved
with the failing assertion NAMED, and each sabotage is also shown to PASS
against correct code. Assert something positive.

The firmware cannot be unit-tested on this box, so the discipline lands as:

- **`tmarchy/test/roster.test.js`** — the merge: dedup, a provider and a pane
  agent with the same label, TTL expiry, a provider file that will not parse,
  sort order, and that a waiting provider agent appears (the regression this
  work exists to prevent).
- **`tmarchy/test/dashboard.test.js`** — pure shaping: truncation at the
  boundary, control-byte stripping, counts including `hidden`, `source_age`
  propagation, palette passthrough.
- **`tmarchy/bin/tmarchy-selftest`** — service wiring: the cache floor actually
  floors (two requests inside the window recompute once), auth fails closed on
  an unreadable token file, a bad token is rejected and not logged, `/health`
  is token-gated.
- **`tmarchy/dashboard/firmware/fake-server`** — drives a real device through
  every state that is otherwise days of waiting: 12 agents, 40-char labels,
  UTF-8 window names, a frozen `source_age`, a dead link, a palette change.

## Security posture

The endpoint discloses agent labels and tool details — command text and file
paths — to anything on the LAN that holds a token. Accepted, with:

- Bearer token per device, as above
- Bind configurable (`TMARCHY_DASHBOARD_BIND`), default `0.0.0.0`. Binding one
  interface would break the day DHCP moves this box, and the token is the
  control, not the bind address. Narrow it per host if the tailnet and the
  docker bridges should be excluded.
- `detail` omissible entirely (`TMARCHY_DASHBOARD_DETAIL=0`) for names and
  states only
- No write endpoint at all

Plaintext over HTTP: the token stops other software on the network stumbling
in, not someone sniffing the wire. HTTPS on an ESP32 means cert pinning and is
not worth it here. Not exposed through Tailscale Funnel, unlike
`cardputer-bridge`.

## Running it

```
pm2 start bin/tmarchy-dashboard --name tmarchy-dashboard && pm2 save
```

Matching otto's style — all eight existing processes were started directly,
with no ecosystem file. `pm2-krezel.service` is already enabled, so `pm2 save`
is what makes it survive a reboot. Port 8787 (3458 and 3459 are taken by
`cardputer-bridge` and `otto-imessage`).

## Non-goals

- No write endpoint; the device never changes state on this box.
- No MQTT. There is no broker on this box, and standing one up for one display
  is the wrong trade. The payload shape does not preclude adding one later.
- No multi-host merge. One service, this box's roster. The device takes a
  single URL; a second URL is a later change, not a designed-in feature.
- Not added to `cardputer-bridge`, which already has the auth and OTA
  machinery, because `Edit(/opt/otto/scripts/**)` is denied to this agent.

## Open

- Whether to switch `bin/tmarchy-saver` onto `roster.js`. It would delete a
  duplicate concatenation and is a one-line call-site change, but it touches
  the screensaver, which is outside this request. Offered, not assumed.
- Whether the bar's `segments.d/agents.js` should also use the roster, which
  would close the blind spot on the bar itself. Larger: the segment counts
  WINDOWS deliberately, and provider agents have no window.
- A `cyd/CLAUDE.md` in `ai-host-management` once units are running, matching
  the per-device notes every other host there has.

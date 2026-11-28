# tmarchy-dashboard

A 2.8" ESP32 display on the LAN showing which agents are waiting on you.
Hardware is the ESP32-2432S028R, the "Cheap Yellow Display": 240x320 portrait
TFT, XPT2046 resistive touch, RGB LED. They cannot run Tailscale, so they reach
this box over the LAN.

```
~/.tmux-scout/status.json ─┐
                           ├─> lib/roster.js ─> lib/dashboard.js ─> bin/tmarchy-dashboard ─> CYD
~/.local/state/tmarchy/    ┘        (merge)        (wire shape)         (HTTP, pm2)
  agents.d/*.json
```

## Running it

```sh
pm2 start bin/tmarchy-dashboard --name tmarchy-dashboard && pm2 save
```

No ecosystem file, matching the other eight processes on this box, which were
all started directly. `pm2-krezel.service` is already enabled, so **`pm2 save`
is what makes it survive a reboot** — without it the service is gone after the
next restart.

A token per device, mode 0600 because the umask here is 002 and a plain write
lands 0664:

```sh
mkdir -p ~/.config/tmarchy
node -e 'const c=require("crypto");console.log(JSON.stringify(
  {[c.randomBytes(24).toString("base64url")]:{device:"cyd-1"}},null,2))' \
  > ~/.config/tmarchy/dashboard-tokens.json
chmod 600 ~/.config/tmarchy/dashboard-tokens.json
```

The file is re-read **per request**, so adding or revoking a device takes effect
immediately with no restart. An unreadable or malformed file means no valid
tokens at all — it fails closed.

## Environment

| Variable | Default | Notes |
| --- | --- | --- |
| `TMARCHY_DASHBOARD_PORT` | `8787` | 3458 and 3459 are cardputer-bridge and otto-imessage |
| `TMARCHY_DASHBOARD_BIND` | `0.0.0.0` | Narrow it to one interface if you want to exclude tailscale0 and the docker bridges |
| `TMARCHY_DASHBOARD_TOKENS` | `~/.config/tmarchy/dashboard-tokens.json` | 0600 |
| `TMARCHY_DASHBOARD_MIN_INTERVAL` | `2000` | The cache floor, in ms |
| `TMARCHY_DASHBOARD_DETAIL` | on | `0` serves names and states only, no command text |
| `TMARCHY_DASHBOARD_STATE` | `$XDG_STATE_HOME/tmarchy/current.sh` | Where the palette is read from, per request |
| `TMARCHY_DASHBOARD_FW` | `~/.local/share/tmarchy/firmware/cyd.bin` | The image OTA serves |
| `TMARCHY_DASHBOARD_FW_VERSION` | `0.1.0` | Advertised in `X-Latest-FW` |

## Routes

All token-gated, including `/health` — an open liveness probe is still an
oracle telling the LAN this service exists.

| Route | Returns |
| --- | --- |
| `GET /agents` | the roster payload |
| `GET /health` | `{ ok, device }` |
| `GET /firmware/cyd.bin` | the published image, or 404 when none is published |

Every response carries `X-Latest-FW`, `X-FW-MD5` and `X-Roster-Computations`.
The first two mean a device learns about a new build from the poll it already
makes. The third counts actual recomputes, and exists because the cache floor
was otherwise **unassertable**: `generated_at` is whole seconds, so two
requests in the same second compare equal whether or not anything was
recomputed.

## Why it is a long-lived process

The obvious version shells out to `tmux-agents-rows --json` per request. At a
2s poll from three displays that is a node spawn every ~700ms forever, which is
the 2026-08-21 fork-storm shape — 1,180 forks/sec at 73% idle CPU. The
governing invariant in this repo is that **node runs at most once per
interval**, so the roster is cached behind a floor and any number of devices
cost at most one recompute per `MIN_INTERVAL`. Same reasoning as
`tmarchy-tick-guard`.

## What it exposes

Agent labels and tool detail — command text and file paths — to anything on the
LAN holding a token. The token is plaintext over HTTP: it stops other software
on the network stumbling in, **not** someone sniffing the wire. HTTPS on an
ESP32 means cert pinning and is not worth it here. Unlike `cardputer-bridge`
this is not exposed through Tailscale Funnel. Set
`TMARCHY_DASHBOARD_DETAIL=0` if the LAN does not deserve the command text.

The counter-example is in this house: `ai-host-management/smart-weather-clock`
serves an unauthenticated UI with its API key in the page body, and its notes
record both as defects. This design is a reaction to that one.

## Flashing

`tools/tmarchy-dashboard-flash` compiles here and flashes there.

**cardy is the jump host but NOT the build host.** It is a Pi CM0 with 352 MB
RAM and about 99 MB available; the xtensa toolchain will thrash or OOM. So
compiling happens on this box and only the image crosses. Reach it as `cardy`
over Tailscale rather than `192.168.1.117` — `ai-host-management/cardy`
records no DHCP reservation. `pi` is already in `dialout`, so flashing needs no
sudo, which cardy would prompt for anyway.

One prerequisite, once per host:

```sh
ssh cardy 'pipx install esptool || pip3 install --user --break-system-packages esptool'
```

**The display driver is a coin flip and it is the biggest time sink here.**
Units sold as ESP32-2432S028R ship with either an ILI9341 or an ST7789, and a
generic `User_Setup.h` gives a **white screen rather than an error**. Start from
`Setup303_CYD_ESP32-2432S028R.h` in `witnessmenow/ESP32-Cheap-Yellow-Display`
and confirm the controller per unit.

After the first flash, OTA is the steady state: one physical visit per device,
ever.

## design/

`make-mocks.js` generates the five SVG mocks the firmware is checked against,
and **holds the layout constants the firmware uses** — header 0-38, body 40-292
(253px), footer 293-320, rows 36px with a detail line and 18px without. Re-run
it after changing a band:

```sh
node tmarchy/dashboard/design/make-mocks.js
```

It derives each mock's "+N more" from real capacity rather than taking it as a
fixture value, so a mock cannot claim an overflow rule the firmware does not
follow.

## firmware/fake-server

Serves fixed rosters so a display can be driven through every state in seconds
instead of waiting days for one to occur: `waiting`, `quiet`, `overflow`,
`frozen`, `long`, `utf8`, `theme`, `empty`, `providers`. `--die-after N` goes
silent after N requests, which is how the NO LINK path gets tested.

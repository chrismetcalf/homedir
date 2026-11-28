// tmarchy-dashboard -- which agents are waiting on you, on a 240x320 CYD.
//
// Polls GET /agents on tmarchy-dashboard every POLL_MS and draws it. The server
// has already sorted (waiting first, longest in state first), truncated to
// DETAIL_COLS and stripped control bytes, so this file measures nothing and
// allocates nothing: fixed buffers, no String in the draw path.
//
// THE RULE THIS FILE EXISTS TO KEEP: a dashboard that shows stale state as
// current is worse than a blank screen. It is the one failure that makes you
// stop trusting the device, after which it may as well be switched off. So
// there are two separate warnings, because they are different faults:
//
//   NO LINK      we cannot reach the service          (the link is down)
//   SOURCE STALE we reached it, but scout stopped      (the data is old)
//
// The second matters because the service will happily keep answering with a
// frozen roster, and a frozen roster reads as a reassuring "nothing needs you".
//
// Layout constants are copied from ../design/make-mocks.js, which generates the
// mocks this is checked against. Change a band there and here together.
#include <Arduino.h>
#include <WiFi.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <TFT_eSPI.h>
#include "secrets.h"
#include "version.h"
#include <Preferences.h>
#include <Update.h>

// ---- layout (see ../design/make-mocks.js) ----------------------------------
#define SCR_W 240
#define SCR_H 320
#define HEAD   38          // header band height
#define FOOT   27          // footer band height
#define BODY_Y (HEAD + 2)
#define BODY_H (SCR_H - FOOT - BODY_Y)   // 253
#define ROW1   18          // a collapsed row
#define BAR     4          // the state stripe
#define PAD     9          // text inset

// The provider pip gets its OWN COLUMN, and every label starts at LABEL_X
// whether or not the row has a pip. Offsetting the text by the pip's width
// instead indented provider rows past the others, which made the list look
// ragged -- the marker should sit in a gutter, not push the name sideways.
#define PIP_X   (BAR + 5)          // 9: centre of the pip
#define PIP_R   2
#define LABEL_X (BAR + PAD + 5)    // 18: the SAME for every row

// Width, derived rather than guessed. The age field is right-aligned at
// SCR_W - PAD and AGE_CHARS wide, so the label may run to its left edge less a
// space. At 8px per character that is (191 - 8 - LABEL_X) / 8 = 20. The old 23
// put the longest labels under the age.
#define LBL_CHARS 20

#define MAX_AGENTS 14   // BODY_H / ROW1 = 14 single-line rows
#define COLS       31      // DETAIL_COLS (30) + NUL
#define POLL_MS          2000
#define STALE_LINK_MS   15000   // no answer for this long -> NO LINK
// Eight, not three. Measured on the first unit at RSSI -84 dBm: three of four
// fetches timed out before one succeeded, so a three-failure rule flashed NO
// LINK constantly while the data was fine. Time is the honest measure of "you
// should not trust this screen"; a failure count is a noisy proxy for it, so
// this is only a backstop and cannot fire before STALE_LINK_MS does.
#define STALE_FAILS         8
// Age past which the footer tints the reading amber. NOT a warning threshold --
// see the note on SOURCE STALE in loop().
#define SOURCE_OLD_S      300

// ---- the RGB LED (CYD, active LOW) ----------------------------------------
// Red has exactly TWO meanings: an agent wants you, or the screen is lying to
// you. Nothing else ever turns it red -- a red LED on a healthy system is a
// claim the device cannot walk back, and after one of those you stop looking.
#define LED_R 4
#define LED_G 16
#define LED_B 17

// ---- backlight and touch --------------------------------------------------
// Tier one needs NO calibration, because "was the screen touched" has no
// coordinates: it works on every unit straight out of the box.
#define BL_CHANNEL   0
#define BL_FULL    255
#define BL_DIM      18
// 0 disables dimming entirely, which is the default: this is a status display
// whose whole job is to be readable at a glance from across the room, and a
// screen that has dimmed itself is one you have to walk over and touch before
// it can tell you anything. Set a millisecond value here to dim again.
#define IDLE_MS 0
#define EXPAND_MS 10000       // an expanded row collapses itself

static Preferences prefs;

// ---- the device token -----------------------------------------------------
// Kept in NVS, not compiled in, because ONE OTA image is served to EVERY
// display. A compiled-in token would mean every update overwrote each device's
// identity with whichever device's token happened to build the image -- so
// either all displays share one token, losing per-device revocation, or OTA
// breaks them. NVS gives both: one image, one token each.
//
// A virgin device has nothing in NVS, so the token compiled into the flashing
// build is stored on first boot. Every boot after that, and every OTA image,
// reads NVS and ignores whatever was compiled in.
static char dashToken[64] = "";

static void loadDashToken() {
  prefs.begin("tmarchy", true);
  size_t n = prefs.getString("dash.token", dashToken, sizeof(dashToken));
  prefs.end();
  if (n > 1 && dashToken[0]) {
    Serial.printf("[auth] token from NVS (%u chars)\n", (unsigned)strlen(dashToken));
    return;
  }
  // First boot on this unit: adopt the compiled-in token and keep it.
  snprintf(dashToken, sizeof(dashToken), "%s", DASH_TOKEN);
  if (!dashToken[0]) { Serial.println("[auth] NO TOKEN: NVS empty and none compiled in"); return; }
  prefs.begin("tmarchy", false);
  prefs.putString("dash.token", dashToken);
  prefs.end();
  Serial.printf("[auth] provisioned token into NVS (%u chars)\n", (unsigned)strlen(dashToken));
}
static bool touchCalibrated = false;
static uint32_t lastTouchMs = 0;
static bool backlightDim = false;
static int expanded = -1;             // which row is expanded, -1 for none
static uint32_t expandedAtMs = 0;
static int rowTop[MAX_AGENTS];        // y of each drawn row, for hit testing
static int rowBot[MAX_AGENTS];
static int rowsDrawn = 0;

// ---- flicker --------------------------------------------------------------
// Every band used to fillRect itself and redraw unconditionally on each poll,
// which is a visible flash twice a second. Two changes between them remove it:
//
//  1. Text is drawn PADDED to a fixed character width with an opaque
//     background, so a redraw overwrites exactly the pixels the previous one
//     covered and no fillRect is needed to clear stale glyphs.
//  2. Each row, and each band, carries a signature of what it last drew. An
//     unchanged row is not touched at all -- and because ages are coarse
//     ("3m" holds for a minute) most rows are unchanged between polls.
#define AGE_CHARS  5
#define DET_CHARS 29
static char prevRowSig[MAX_AGENTS][72];
static char prevHeadSig[48];
static char prevFootSig[48];
static int prevRowsDrawn = -1;

TFT_eSPI tft = TFT_eSPI();

static void drawPadded(int x, int y, const char *text, int width,
                       uint16_t fg, uint16_t bg) {
  char buf[64];
  if (width > (int)sizeof(buf) - 1) width = sizeof(buf) - 1;
  snprintf(buf, sizeof(buf), "%-*.*s", width, width, text ? text : "");
  tft.setTextDatum(TL_DATUM);
  tft.setTextColor(fg, bg);
  tft.drawString(buf, x, y, 2);
}

static void drawPaddedRight(int x, int y, const char *text, int width,
                            uint16_t fg, uint16_t bg) {
  char buf[64];
  if (width > (int)sizeof(buf) - 1) width = sizeof(buf) - 1;
  snprintf(buf, sizeof(buf), "%*.*s", width, width, text ? text : "");
  tft.setTextDatum(TL_DATUM);
  tft.setTextColor(fg, bg);
  tft.drawString(buf, x, y, 2);
}

// ---- palette ---------------------------------------------------------------
// Served by the API so nothing is compiled in and `tmarchy-theme sync` moves
// the display with the bar. The defaults are tokyo-night, which is what a host
// with no tmarchy state renders -- never black on black.
struct Palette {
  uint16_t bg, fg, dim, border, accent, wait, busy, done, idle;
};
static Palette pal;

static uint16_t rgb565(const char *hex, uint16_t fallback) {
  if (!hex || hex[0] != '#' || strlen(hex) < 7) return fallback;
  long v = strtol(hex + 1, nullptr, 16);
  if (v < 0) return fallback;
  uint8_t r = (v >> 16) & 0xFF, g = (v >> 8) & 0xFF, b = v & 0xFF;
  return tft.color565(r, g, b);
}

static void defaultPalette() {
  pal.bg = rgb565("#1a1b26", TFT_BLACK);
  pal.fg = rgb565("#c0caf5", TFT_WHITE);
  pal.dim = rgb565("#565f89", TFT_DARKGREY);
  pal.border = rgb565("#3b4261", TFT_DARKGREY);
  pal.accent = rgb565("#7aa2f7", TFT_BLUE);
  pal.wait = rgb565("#f7768e", TFT_RED);
  pal.busy = rgb565("#e0af68", TFT_YELLOW);
  pal.done = rgb565("#9ece6a", TFT_GREEN);
  pal.idle = pal.dim;
}

// ---- the roster ------------------------------------------------------------
struct Agent {
  char state[6];
  char label[COLS];
  char detail[COLS];
  char pane[8];      // "%12", or empty for an agent with no pane
  bool provider;     // came from agents.d rather than from a tmux pane
  long seconds;      // -1 means unknown; the server sends null for a provider
};
static Agent agents[MAX_AGENTS];
static int nAgents = 0;
static int cWait = 0, cBusy = 0, cDone = 0, cIdle = 0;
static long sourceAge = -1;      // -1 = the server does not know either

static uint32_t lastOkMs = 0;
static int failCount = 0;
static bool everOk = false;

// OTA state, declared up here because fetchRoster() records the advertised
// version and the loop acts on it.
#define OTA_MIN_OK 3
static char advertisedFw[24] = "";
static bool otaTried = false;
static int okStreak = 0;

static uint16_t colourFor(const char *state) {
  if (!strcmp(state, "wait")) return pal.wait;
  if (!strcmp(state, "busy")) return pal.busy;
  if (!strcmp(state, "done")) return pal.done;
  return pal.idle;
}

// "3m", "12s", "9h", "2d" -- and "-" when the age is unknown, which is a
// provider agent. Printing "0s" for unknown would be a small lie that reads
// exactly like a measured value.
static void ageText(long s, char *out, size_t n) {
  if (s < 0) { snprintf(out, n, "-"); return; }
  if (s < 60) snprintf(out, n, "%lds", s);
  else if (s < 3600) snprintf(out, n, "%ldm", s / 60);
  else if (s < 86400) snprintf(out, n, "%ldh", s / 3600);
  else snprintf(out, n, "%ldd", s / 86400);
}

// ---- fetch -----------------------------------------------------------------
// Returns false on ANY failure without touching the agent array, so a failed
// poll keeps the last good frame on screen rather than blanking it.
static bool fetchRoster() {
  if (WiFi.status() != WL_CONNECTED) {
    Serial.printf("[fetch] skipped: wifi status %d\n", WiFi.status());
    return false;
  }

  char url[160];
  snprintf(url, sizeof(url), "http://%s:%d/agents", DASH_HOST, DASH_PORT);

  HTTPClient http;
  http.setTimeout(3000);
  if (!http.begin(url)) return false;
  http.addHeader("Authorization", String("Bearer ") + dashToken);
  // The server advertises the current build on EVERY response, so learning
  // about an update costs no extra request.
  static const char *wanted[] = {"x-latest-fw"};
  http.collectHeaders(wanted, 1);

  int code = http.GET();
  if (code != 200) {
    Serial.printf("[fetch] %s -> HTTP %d (%s)\n", url, code,
                  http.errorToString(code).c_str());
    http.end();
    return false;
  }

  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, http.getStream());
  http.end();
  if (err) { Serial.printf("[fetch] bad json: %s\n", err.c_str()); return false; }

  // Captured before the body is used, so even a payload we reject still tells
  // us a new build exists.
  {
    String adv = http.header("x-latest-fw");
    if (adv.length() && adv.length() < sizeof(advertisedFw))
      snprintf(advertisedFw, sizeof(advertisedFw), "%s", adv.c_str());
  }

  JsonObject p = doc["palette"];
  if (!p.isNull()) {
    pal.bg = rgb565(p["bg"] | "", pal.bg);
    pal.fg = rgb565(p["fg"] | "", pal.fg);
    pal.dim = rgb565(p["dim"] | "", pal.dim);
    pal.border = rgb565(p["border"] | "", pal.border);
    pal.accent = rgb565(p["accent"] | "", pal.accent);
    pal.wait = rgb565(p["wait"] | "", pal.wait);
    pal.busy = rgb565(p["busy"] | "", pal.busy);
    pal.done = rgb565(p["done"] | "", pal.done);
    pal.idle = rgb565(p["idle"] | "", pal.idle);
  }

  JsonObject c = doc["counts"];
  cWait = c["wait"] | 0;
  cBusy = c["busy"] | 0;
  cDone = c["done"] | 0;
  cIdle = c["idle"] | 0;

  // A null source_age means the server cannot tell either. -1, not 0: zero
  // would claim the data was written this second.
  sourceAge = doc["source_age"].isNull() ? -1 : (long)(doc["source_age"] | 0);

  nAgents = 0;
  for (JsonObject a : doc["agents"].as<JsonArray>()) {  // NOLINT
    if (nAgents >= MAX_AGENTS) break;
    Agent &g = agents[nAgents];
    snprintf(g.state, sizeof(g.state), "%s", a["state"] | "idle");
    snprintf(g.label, sizeof(g.label), "%s", a["label"] | "?");
    snprintf(g.detail, sizeof(g.detail), "%s", a["detail"] | "");
    snprintf(g.pane, sizeof(g.pane), "%s", a["pane"] | "");
    g.provider = strlen(a["producer"] | "") > 0;
    g.seconds = a["seconds"].isNull() ? -1 : (long)(a["seconds"] | 0);
    nAgents++;
  }
  Serial.printf("[fetch] ok: %d agents, %d waiting, source_age %lds\n",
                nAgents, cWait, sourceAge);
  return true;
}

// ---- OTA -------------------------------------------------------------------
// The server half of this (X-Latest-FW, X-FW-MD5, GET /firmware/cyd.bin) was
// built first and tested; this is the device half, without which none of it
// does anything. The partition table is `default`, so there are two 1.25MB app
// slots and Update writes into the one we are not running from.
//
// Guards, because an update that loops is worse than no update:
//   - at least OTA_MIN_OK consecutive good fetches first, so a marginal link
//     cannot start a 1MB download it will drop halfway;
//   - ONE attempt per boot, so a build that keeps failing to apply retries on
//     the next power cycle rather than forever.
static void otaProgress(const char *msg, int pct) {
  tft.fillRect(0, BODY_Y + 86, SCR_W, 54, pal.bg);
  tft.drawFastHLine(0, BODY_Y + 86, SCR_W, pal.accent);
  tft.drawFastHLine(0, BODY_Y + 139, SCR_W, pal.accent);
  tft.setTextDatum(MC_DATUM);
  tft.setTextColor(pal.accent, pal.bg);
  tft.drawString("UPDATING", SCR_W / 2, BODY_Y + 104, 4);
  char line[40];
  if (pct >= 0) snprintf(line, sizeof(line), "%s  %d%%", msg, pct);
  else snprintf(line, sizeof(line), "%s", msg);
  tft.setTextColor(pal.fg, pal.bg);
  tft.drawString(line, SCR_W / 2, BODY_Y + 126, 2);
  tft.setTextDatum(TL_DATUM);
}

static void otaApply(const char *version) {
  char url[160];
  snprintf(url, sizeof(url), "http://%s:%d/firmware/cyd.bin", DASH_HOST, DASH_PORT);
  Serial.printf("[ota] %s -> %s, pulling %s\n", FW_VERSION, version, url);
  otaProgress("starting", -1);

  HTTPClient http;
  http.setTimeout(15000);
  if (!http.begin(url)) { Serial.println("[ota] begin failed"); return; }
  http.addHeader("Authorization", String("Bearer ") + dashToken);

  int code = http.GET();
  int len = http.getSize();
  if (code != 200 || len <= 0) {
    Serial.printf("[ota] HTTP %d, length %d -- aborted\n", code, len);
    otaProgress("download failed", -1);
    http.end();
    return;
  }

  if (!Update.begin(len)) {
    // Almost always "not enough space": the image outgrew the 1.25MB slot.
    Serial.printf("[ota] Update.begin(%d) refused: %s\n", len, Update.errorString());
    otaProgress("no room on device", -1);
    http.end();
    return;
  }

  Update.onProgress([](size_t done, size_t total) {
    static int last = -1;
    int pct = total ? (int)((done * 100) / total) : 0;
    if (pct != last && pct % 5 == 0) { otaProgress("writing", pct); last = pct; }
  });

  size_t written = Update.writeStream(*http.getStreamPtr());
  http.end();

  if (written != (size_t)len) {
    Serial.printf("[ota] wrote %u of %d bytes -- aborting, the running image is untouched\n",
                  (unsigned)written, len);
    Update.abort();
    otaProgress("transfer truncated", -1);
    return;
  }
  if (!Update.end() || !Update.isFinished()) {
    Serial.printf("[ota] finalise failed: %s\n", Update.errorString());
    otaProgress("verify failed", -1);
    return;
  }

  Serial.printf("[ota] ok, %u bytes written; restarting into %s\n",
                (unsigned)written, version);
  otaProgress("rebooting", 100);
  delay(800);
  ESP.restart();
}

// ---- draw ------------------------------------------------------------------
static void drawHeader(bool force) {
  char buf[40];
  snprintf(buf, sizeof(buf), "%d WAIT  %d BUSY  %d IDLE", cWait, cBusy, cDone + cIdle);
  if (!force && !strcmp(buf, prevHeadSig)) return;      // nothing to repaint
  snprintf(prevHeadSig, sizeof(prevHeadSig), "%s", buf);

  if (force) {
    tft.fillRect(0, 0, SCR_W, HEAD, pal.bg);
    drawPadded(PAD, 4, "AGENTS", 10, pal.accent, pal.bg);
    tft.drawFastHLine(0, HEAD, SCR_W, pal.border);
  }
  // The counts line is the summary you read from across the desk, so it takes
  // the wait colour whenever anything is waiting.
  drawPadded(PAD, 21, buf, 28, cWait ? pal.wait : pal.dim, pal.bg);
}

static void drawBody(bool dimmed, bool force) {
  if (force) tft.fillRect(0, BODY_Y, SCR_W, BODY_H, pal.bg);

  // ONE LINE PER AGENT, always. The detail is on demand: tap a row and the
  // expanded overlay shows it. Two-line rows spent the body on three or four
  // agents and made the layout move every time an agent changed state, which
  // is the opposite of what a glance wants -- a row in the same place every
  // time, and 14 of them instead of 7.
  int y = BODY_Y, drawn = 0;
  rowsDrawn = 0;
  for (int i = 0; i < nAgents; i++) {
    // Reserve a line for "+N more" only when there will actually be one.
    int limit = BODY_Y + BODY_H - ((i < nAgents - 1) ? 14 : 0);
    if (y + ROW1 > limit) break;

    uint16_t col = colourFor(agents[i].state);
    uint16_t label = pal.fg;
    if (dimmed) { col = pal.border; label = pal.border; }

    char age[8];
    ageText(agents[i].seconds, age, sizeof(age));

    // Everything this row's pixels depend on. An unchanged row is not touched,
    // which is what removes the twice-a-second flash.
    char sig[72];
    snprintf(sig, sizeof(sig), "%s|%s|%s|%d|%d", agents[i].state, agents[i].label,
             age, agents[i].provider ? 1 : 0, dimmed ? 1 : 0);
    bool changed = force || strcmp(sig, prevRowSig[drawn]) != 0;
    snprintf(prevRowSig[drawn], sizeof(prevRowSig[0]), "%s", sig);

    if (changed) {
      tft.fillRect(0, y + 1, BAR, ROW1 - 2, col);
      // Marks an agent with no tmux pane -- an otto goal or container. Drawn
      // rather than lettered, because font 2 is ASCII and the nerd-font robot
      // the producer puts in the label cannot render here at all.
      // Clear the gutter every time, then draw the pip when there is one, so a
      // row that stops being a provider does not keep a stale dot.
      tft.fillRect(BAR, y + 1, LABEL_X - BAR, ROW1 - 2, pal.bg);
      if (agents[i].provider) {
        tft.fillCircle(PIP_X, y + ROW1 / 2, PIP_R, dimmed ? pal.border : col);
      }
      drawPadded(LABEL_X, y + 2, agents[i].label, LBL_CHARS, label, pal.bg);
      drawPaddedRight(SCR_W - PAD - AGE_CHARS * 8, y + 2, age, AGE_CHARS,
                      dimmed ? pal.border : col, pal.bg);
    }

    // Record what was PAINTED, so a tap maps to a row by the drawing rather
    // than by recomputing the layout.
    if (rowsDrawn < MAX_AGENTS) { rowTop[rowsDrawn] = y; rowBot[rowsDrawn] = y + ROW1; rowsDrawn++; }
    y += ROW1;
    drawn++;
  }

  if (drawn != prevRowsDrawn) { prevRowsDrawn = drawn; }
  if (drawn < nAgents) {
    char more[24];
    snprintf(more, sizeof(more), "+%d more", nAgents - drawn);
    drawPadded(BAR + PAD, y + 1, more, 16, pal.dim, pal.bg);
  }

  if (nAgents == 0) {
    // A designed empty state, not a blank screen: a blank screen is
    // indistinguishable from a dead device.
    tft.setTextDatum(MC_DATUM);
    tft.setTextColor(pal.dim, pal.bg);
    tft.drawString("no agents", SCR_W / 2, BODY_Y + BODY_H / 2, 2);
    tft.setTextDatum(TL_DATUM);
  }
}

// The band that says the screen is not to be trusted. Drawn OVER the dimmed
// body rather than replacing it, so the last known state stays readable while
// being plainly marked as history.
static void drawWarning(const char *title, const char *sub) {
  int y = BODY_Y + 86;
  tft.fillRect(0, y, SCR_W, 54, pal.bg);
  tft.drawFastHLine(0, y, SCR_W, pal.wait);
  tft.drawFastHLine(0, y + 53, SCR_W, pal.wait);
  tft.setTextDatum(MC_DATUM);
  tft.setTextColor(pal.wait, pal.bg);
  tft.drawString(title, SCR_W / 2, y + 18, 4);
  tft.setTextColor(pal.fg, pal.bg);
  tft.drawString(sub, SCR_W / 2, y + 40, 2);
  tft.setTextDatum(TL_DATUM);
}

static void drawFooter(bool linkOk, uint32_t outageMs, bool force) {

  // The age of the DATA, not the time of the last repaint. The whole point is
  // that a frozen screen cannot look current.
  char right[24];
  if (!linkOk) snprintf(right, sizeof(right), "%lus ago", (unsigned long)(outageMs / 1000));
  else if (sourceAge < 0) snprintf(right, sizeof(right), "age ?");
  else snprintf(right, sizeof(right), "%lds", sourceAge);

  uint16_t dot = !linkOk ? pal.wait
               : sourceAge < 0 ? pal.wait
               : sourceAge > SOURCE_OLD_S ? pal.busy
               : pal.done;
  char sig[48];
  snprintf(sig, sizeof(sig), "%s|%u", right, (unsigned)dot);
  if (!force && !strcmp(sig, prevFootSig)) return;
  snprintf(prevFootSig, sizeof(prevFootSig), "%s", sig);

  if (force) {
    tft.fillRect(0, SCR_H - FOOT, SCR_W, FOOT, pal.bg);
    tft.drawFastHLine(0, SCR_H - FOOT, SCR_W, pal.border);
    drawPadded(PAD, SCR_H - FOOT + 6, DASH_HOST, 16, pal.dim, pal.bg);
  }
  tft.fillCircle(SCR_W - PAD - 42, SCR_H - FOOT + 13, 3, dot);
  drawPaddedRight(SCR_W - PAD - AGE_CHARS * 8, SCR_H - FOOT + 6, right,
                  AGE_CHARS + 3, dot, pal.bg);
}

// ---- the LED ---------------------------------------------------------------
// Active LOW on this board: LOW lights the channel. CONFIRM THIS on the first
// flash rather than trusting the comment -- if the LED is on when it should be
// off, invert these two.
static void setLed(bool anyWaiting, bool untrustworthy) {
  bool red = anyWaiting || untrustworthy;
  digitalWrite(LED_R, red ? LOW : HIGH);
  digitalWrite(LED_G, HIGH);
  digitalWrite(LED_B, HIGH);
}

// ---- touch -----------------------------------------------------------------
// Calibration is PER UNIT and lives in NVS so it survives a reflash. Hold the
// screen while booting to redo it. Without calibration the row-accurate tier
// is simply off; the wake-on-any-touch tier still works, because it needs no
// coordinates at all.
static void loadTouchCal() {
  prefs.begin("tmarchy", true);
  size_t n = prefs.getBytesLength("touchcal");
  if (n == sizeof(uint16_t) * 5) {
    uint16_t cal[5];
    prefs.getBytes("touchcal", cal, n);
    tft.setTouch(cal);
    touchCalibrated = true;
  }
  prefs.end();
}

static void calibrateTouch() {
  uint16_t cal[5];
  tft.fillScreen(pal.bg);
  tft.setTextDatum(MC_DATUM);
  tft.setTextColor(pal.accent, pal.bg);
  tft.drawString("touch each corner", SCR_W / 2, SCR_H / 2 - 20, 2);
  tft.setTextColor(pal.dim, pal.bg);
  tft.drawString("once per unit; kept in NVS", SCR_W / 2, SCR_H / 2 + 4, 2);
  tft.setTextDatum(TL_DATUM);
  tft.calibrateTouch(cal, pal.wait, pal.bg, 15);
  prefs.begin("tmarchy", false);
  prefs.putBytes("touchcal", cal, sizeof(cal));
  prefs.end();
  tft.setTouch(cal);
  touchCalibrated = true;
}

static void setBacklight(bool dim) {
  backlightDim = dim;
  uint8_t duty = dim ? BL_DIM : BL_FULL;
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcWrite(TFT_BL, duty);          // core 3.x addresses the PIN
#else
  ledcWrite(BL_CHANNEL, duty);      // core 2.x addresses the CHANNEL
#endif
}

// What a tap shows. NOT the untruncated detail: the server cut it to
// DETAIL_COLS before it ever reached us, so there is no longer text here to
// reveal. What the row cannot fit is the identity -- which pane, which
// producer, and the age in seconds rather than rounded to "3m".
static void drawExpanded(int i) {
  int y = BODY_Y + 60;
  tft.fillRect(0, y, SCR_W, 96, pal.bg);
  tft.drawFastHLine(0, y, SCR_W, pal.accent);
  tft.drawFastHLine(0, y + 95, SCR_W, pal.accent);

  uint16_t col = colourFor(agents[i].state);
  tft.setTextDatum(TL_DATUM);
  tft.setTextColor(col, pal.bg);
  tft.drawString(agents[i].label, PAD, y + 6, 2);

  char line[48];
  tft.setTextColor(pal.fg, pal.bg);
  snprintf(line, sizeof(line), "%s", agents[i].detail[0] ? agents[i].detail : "(no detail)");
  tft.drawString(line, PAD, y + 26, 2);

  tft.setTextColor(pal.dim, pal.bg);
  if (agents[i].seconds < 0) snprintf(line, sizeof(line), "%s - age unknown", agents[i].state);
  else snprintf(line, sizeof(line), "%s for %lds", agents[i].state, agents[i].seconds);
  tft.drawString(line, PAD, y + 46, 2);

  snprintf(line, sizeof(line), "pane %s", agents[i].pane[0] ? agents[i].pane : "-");
  tft.drawString(line, PAD, y + 64, 2);
  tft.drawString("tap again to close", PAD, y + 80, 2);
}

#ifdef COLOUR_PROBE
// A STATIC test card: all four candidate transforms on screen at once, so the
// answer is "quadrant N" with nothing left to misread.
//
// The earlier version cycled every 6 seconds and that was the mistake -- every
// report described a different frame than the one I thought, and "primaries
// look right but the background is light grey" is self-contradictory for any
// single transform. Nothing cycles here.
//
// Both transforms are applied in SOFTWARE, with the panel left in whatever
// state the driver set. That is what lets all four coexist: panel inversion is
// a global command and cannot differ per quadrant. Whichever quadrant reads
// correctly names the compensation the panel needs, which maps to the flags:
//
//   1 plain     -> leave both flags as they are
//   2 invert    -> flip TFT_INVERSION_ON/OFF
//   3 swap      -> flip TFT_RGB_ORDER
//   4 inv+swap  -> flip BOTH
static uint16_t xf(int mode, uint8_t r, uint8_t g, uint8_t b) {
  if (mode & 1) { r = 255 - r; g = 255 - g; b = 255 - b; }
  if (mode & 2) { uint8_t t = r; r = b; b = t; }
  return tft.color565(r, g, b);
}

static void colourProbe() {
  const char *names[4] = {"1 plain", "2 invert", "3 swap", "4 inv+swap"};
  tft.fillScreen(TFT_BLACK);

  for (int q = 0; q < 4; q++) {
    int ox = (q % 2) * 120;
    int oy = (q / 2) * 160;

    // The near-black ground, which is the thing that has to look near-black.
    tft.fillRect(ox, oy, 120, 160, xf(q, 0x1a, 0x1b, 0x26));
    tft.drawRect(ox, oy, 120, 160, tft.color565(0x80, 0x80, 0x80));

    tft.setTextDatum(TL_DATUM);
    tft.setTextColor(xf(q, 0xc0, 0xca, 0xf5), xf(q, 0x1a, 0x1b, 0x26));
    tft.drawString(names[q], ox + 5, oy + 4, 2);

    struct { const char *t; uint8_t r, g, b; } sw[] = {
      {"R", 0xff, 0x00, 0x00}, {"G", 0x00, 0xff, 0x00}, {"B", 0x00, 0x00, 0xff},
      {"wait", 0xf7, 0x76, 0x8e}, {"accent", 0x7a, 0xa2, 0xf7},
    };
    int y = oy + 24;
    for (auto &c : sw) {
      tft.fillRect(ox + 5, y, 44, 24, xf(q, c.r, c.g, c.b));
      tft.setTextColor(xf(q, 0xc0, 0xca, 0xf5), xf(q, 0x1a, 0x1b, 0x26));
      tft.drawString(c.t, ox + 54, y + 5, 2);
      y += 26;
    }
  }
  // Nothing after this: the card is static on purpose.
  while (true) delay(1000);
}
#endif

// ---- wiring ----------------------------------------------------------------
static void splash(const char *msg) {
  tft.fillScreen(pal.bg);
  tft.setTextDatum(MC_DATUM);
  tft.setTextColor(pal.accent, pal.bg);
  tft.drawString("AGENTS", SCR_W / 2, SCR_H / 2 - 16, 4);
  tft.setTextColor(pal.dim, pal.bg);
  tft.drawString(msg, SCR_W / 2, SCR_H / 2 + 10, 2);
  tft.setTextDatum(TL_DATUM);
}

void setup() {
  Serial.begin(115200);
  delay(200);                    // let the USB-serial bridge settle
  Serial.printf("\n[boot] tmarchy-dashboard %s -> http://%s:%d/agents\n",
                FW_VERSION, DASH_HOST, DASH_PORT);
  defaultPalette();

  tft.init();
  tft.setRotation(0);            // portrait, 240x320

  pinMode(LED_R, OUTPUT); pinMode(LED_G, OUTPUT); pinMode(LED_B, OUTPUT);
  setLed(false, false);          // dark until we actually know something

#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcAttach(TFT_BL, 5000, 8);
#else
  ledcSetup(BL_CHANNEL, 5000, 8);
  ledcAttachPin(TFT_BL, BL_CHANNEL);
#endif
  setBacklight(false);

  loadTouchCal();
  loadDashToken();
  lastTouchMs = millis();

#ifdef COLOUR_PROBE
  colourProbe();                 // never returns
#endif

  // A visible frame immediately: a blank screen during a slow DHCP lease is
  // indistinguishable from a device that failed to boot.
  splash("connecting...");

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  // The disconnect REASON is the only thing that distinguishes a wrong
  // password from an SSID that was never seen, and WiFi.status() collapses
  // both to 6 (WL_DISCONNECTED). 15 = 4-way handshake timeout, which in
  // practice means the passphrase is wrong; 201 = no AP found; 2/8 = the AP
  // dropped us after associating.
  WiFi.onEvent([](arduino_event_id_t, arduino_event_info_t info) {
    Serial.printf("[wifi] disconnected, reason %d%s\n",
      info.wifi_sta_disconnected.reason,
      info.wifi_sta_disconnected.reason == 15 ? "  (wrong passphrase)" :
      info.wifi_sta_disconnected.reason == 201 ? "  (no AP with that SSID)" :
      info.wifi_sta_disconnected.reason == 205 ? "  (connection failed)" : "");
  }, ARDUINO_EVENT_WIFI_STA_DISCONNECTED);

  Serial.printf("[wifi] joining \"%s\" (%d chars of passphrase)\n",
                WIFI_SSID, (int)strlen(WIFI_PASSWORD));
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  for (int i = 0; i < 60 && WiFi.status() != WL_CONNECTED; i++) delay(250);
  if (WiFi.status() == WL_CONNECTED) {
    Serial.printf("[wifi] ok: ip %s  rssi %d dBm  gw %s\n",
                  WiFi.localIP().toString().c_str(), WiFi.RSSI(),
                  WiFi.gatewayIP().toString().c_str());
  } else {
    // WL_NO_SSID_AVAIL=1 means the network was not seen at all;
    // WL_CONNECT_FAILED=4 is almost always a wrong password.
    // 6 is WL_DISCONNECTED, which the first run hit: it means "not associated"
    // and says nothing about why. The reason code above is what answers that.
    Serial.printf("[wifi] FAILED, status %d (1=no such ssid, 4=auth failed, "
                  "6=disconnected: see the reason code above)\n", WiFi.status());
    WiFi.disconnect(false, false);     // a scan cannot run mid-association
    int n = WiFi.scanNetworks();
    if (n < 0) {
      Serial.printf("[wifi] scan unavailable (%d); cannot list what this radio sees\n", n);
      n = 0;
    } else {
      Serial.printf("[wifi] %d networks visible to THIS radio:\n", n);
    }
    for (int i = 0; i < n && i < 12; i++) {
      Serial.printf("       %-24s ch%-3d %4d dBm %s\n", WiFi.SSID(i).c_str(),
                    WiFi.channel(i), WiFi.RSSI(i),
                    WiFi.SSID(i) == WIFI_SSID ? "  <-- the one we want" : "");
    }
  }

  // Held during boot: redo the per-unit calibration. Checked AFTER wifi so a
  // finger resting on the panel at power-on does not trigger it.
  uint16_t tx, ty;
  if (tft.getTouchRawZ() > 500 || tft.getTouch(&tx, &ty)) calibrateTouch();

  splash(WiFi.status() == WL_CONNECTED ? "waiting for roster..." : "no wifi");
  lastOkMs = millis();
}

void loop() {
  static uint32_t lastPoll = 0;
  static bool wasTouched = false;
  uint32_t now = millis();

  // --- touch, tier one: ANY contact wakes the backlight. No coordinates, so
  // no calibration, so this works on every unit out of the box. A tap that
  // wakes the screen is CONSUMED -- you should not also hit a row by accident
  // when all you wanted was to see it.
  bool down = tft.getTouchRawZ() > 500;
  if (down && !wasTouched) {
    lastTouchMs = now;
    if (backlightDim) {
      setBacklight(false);
    } else if (touchCalibrated) {
      // --- tier two: which row was painted there. Hit-tested against the
      // recorded geometry, never against a recomputed layout.
      uint16_t tx, ty;
      if (tft.getTouch(&tx, &ty)) {
        int hit = -1;
        for (int i = 0; i < rowsDrawn; i++) if (ty >= rowTop[i] && ty < rowBot[i]) hit = i;
        expanded = (hit >= 0 && hit != expanded) ? hit : -1;
        expandedAtMs = now;
        if (expanded >= 0) drawExpanded(expanded); else lastPoll = 0;  // force a repaint
      }
    }
  }
  wasTouched = down;

  if (expanded >= 0 && now - expandedAtMs > EXPAND_MS) { expanded = -1; lastPoll = 0; }
  if (IDLE_MS && !backlightDim && now - lastTouchMs > IDLE_MS) setBacklight(true);

  if (now - lastPoll >= POLL_MS) {
    lastPoll = now;
    if (fetchRoster()) {
      lastOkMs = now;
      failCount = 0;
      everOk = true;
      if (okStreak < 1000) okStreak++;
    } else if (failCount < 1000) {
      failCount++;
      okStreak = 0;
    }

    // Apply an update only on a link that has proved itself, and only once per
    // boot. advertisedFw is empty until a response has carried the header.
    if (!otaTried && okStreak >= OTA_MIN_OK && advertisedFw[0] &&
        strcmp(advertisedFw, FW_VERSION) != 0) {
      otaTried = true;
      otaApply(advertisedFw);
    }

    uint32_t outage = now - lastOkMs;
    bool linkOk = !(failCount >= STALE_FAILS || outage >= STALE_LINK_MS);

    if (!everOk) {
      splash(linkOk ? "waiting for roster..." : "cannot reach server");
      drawFooter(linkOk, outage, true);
      return;
    }

    // The LED carries the same two facts as the screen's red, from across the
    // room: something wants you, or what you are looking at cannot be trusted.
    // Untrustworthy means the LINK is down, or the server cannot read scout at
    // all. NOT "the data is old" -- see below.
    setLed(cWait > 0, !linkOk || sourceAge < 0);

    // An expanded row owns the screen until it closes; repainting under it
    // would leave half an overlay.
    if (expanded >= 0) { drawFooter(linkOk, outage, false); return; }

    // A full repaint only on the FIRST frame after the splash, or when the
    // warning state flips -- anything that moves pixels a signature cannot
    // describe. Otherwise each band decides for itself whether it changed,
    // which is what stops the twice-a-second flash.
    static bool wasLinkOk = true;
    static bool painted = false;
    bool force = !painted || linkOk != wasLinkOk;
    painted = true;
    wasLinkOk = linkOk;

    drawHeader(force);
    drawBody(!linkOk, force);
    if (!linkOk) {
      char sub[40];
      snprintf(sub, sizeof(sub), "no answer for %lus", (unsigned long)(outage / 1000));
      drawWarning("NO LINK", sub);
    } else if (sourceAge < 0) {
      // SOURCE STALE fires only when the server says it CANNOT READ scout at
      // all, never because the data is merely old.
      //
      // Measured 2026-11-28: scout rewrites status.json only on agent hook
      // events, so its age climbs without bound whenever your agents are
      // quiet -- sampled 1s -> 76s and still rising over a 90s idle window. No
      // time threshold can tell "scout is broken" from "nothing has happened",
      // and a warning that fires every couple of minutes on a healthy desk
      // teaches you to ignore the one that matters. The age is still shown in
      // the footer, tinted amber past SOURCE_OLD_S, which is information
      // without being an alarm.
      drawWarning("NO SOURCE", "server cannot read scout");
    }
    drawFooter(linkOk, outage, force);
  }

  delay(25);
}

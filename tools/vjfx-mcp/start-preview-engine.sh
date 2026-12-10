#!/usr/bin/env bash
# Start (or stop / report on) the VJFX TEST engine that vjfx-mcp previews against.
#
#   tools/vjfx-mcp/start-preview-engine.sh [start|status|stop|show]
#
# The TEST engine is the unique-bundle build `app.vjfx.mac.modepreview` on
# HTTP 5720 / relay 5721 / OSC 9020, launched with -offFront YES (never steals focus)
# and -debugHooks YES (enables /api/native/eval, which preview_mode drives).
# A separate test bundle (unique bundle id, unique ports, offFront, debugHooks) so the app you perform with is never touched.
#
# Why `show`: with -offFront the window sits behind everything, and WebKit stops
# requestAnimationFrame for a fully covered window (document.visibilityState = hidden), so nothing
# renders. `show` parks the window mostly OFF-SCREEN in the bottom-right corner, with a small
# corner still on-screen, via System Events (no activation, no focus change). `start` does it
# automatically; preview_mode calls it again if the page reports hidden.
# Needs Accessibility permission for the host process (the same one preview runs under).
#
# Safety:
#   * Never launches, signals or quits the official app (app.vjfx.mac, 5300/5301/9000).
#   * `stop` only quits the app whose bundle id is app.vjfx.mac.modepreview.
#   * Refuses official ports and the official Modes folder unless VJFX_MCP_ALLOW_OFFICIAL=1.
#   * Idempotent: `start` when the test engine is already up reports it and exits 0.
#
# Environment:
#   VJFX_PREVIEW_APP    path to the VJFX test bundle (required; the downloadable VJFX app does not include one)
#   VJFX_MODES_DIR      Modes folder the test engine loads (default: ~/Documents/VJFX/Modes-sandbox).
#                       Use the same value vjfx-mcp writes to, so previews see your edits.
#   VJFX_PREVIEW_HTTP / _RELAY / _OSC   ports (default 5720 / 5721 / 9020)
#
# stdout: exactly one JSON line {"ok":..,"state":..,...}; progress goes to stderr.
# Original MIT-licensed work for VJFX.
set -u

ACTION="${1:-start}"
BUNDLE_ID="app.vjfx.mac.modepreview"
EXE_NAME="VJFX-modepreview"
APP="${VJFX_PREVIEW_APP:-}"
MODES="${VJFX_MODES_DIR:-$HOME/Documents/VJFX/Modes-sandbox}"
HTTP="${VJFX_PREVIEW_HTTP:-5720}"
RELAY="${VJFX_PREVIEW_RELAY:-5721}"
OSC="${VJFX_PREVIEW_OSC:-9020}"
LOGDIR="$HOME/Library/Logs/vjfx-mcp"
OFFICIAL_MODES="$HOME/Documents/VJFX/Modes"

jstr() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }
emit() { # ok state message
  printf '{"ok":%s,"state":"%s","message":"%s","url":"http://127.0.0.1:%s","ports":{"http":%s,"relay":%s,"osc":%s},"modesDir":"%s","app":"%s","pid":%s}\n' \
    "$1" "$2" "$(jstr "$3")" "$HTTP" "$HTTP" "$RELAY" "$OSC" "$(jstr "$MODES")" "$(jstr "$APP")" "${4:-null}"
}

# Official-engine guard (same ports as scripts/osc-session.mjs and src/modes/engineGuard.ts).
if [ "${VJFX_MCP_ALLOW_OFFICIAL:-}" != "1" ]; then
  for p in "$HTTP" "$RELAY" "$OSC"; do
    case "$p" in 5300|5301|9000) emit false refused "port $p belongs to the official VJFX app; the test engine uses 5720/5721/9020"; exit 3;; esac
  done
  case "${MODES%/}" in "${OFFICIAL_MODES%/}") emit false refused "VJFX_MODES_DIR is the official Modes folder; point it at Modes-sandbox for preview work"; exit 3;; esac
fi

# pid of whatever listens on the test HTTP port ("" if none)
listener_pid() { lsof -nP -iTCP:"$HTTP" -sTCP:LISTEN -Fp 2>/dev/null | sed -n 's/^p//p' | head -1; }
is_test_engine() { ps -p "$1" -o command= 2>/dev/null | grep -q "$EXE_NAME"; }

# Park the TEST window so a corner stays uncovered (never activates, only the test bundle id).
show_window() {
  local b w h
  b="$(osascript -e 'tell application "Finder" to get bounds of window of desktop' 2>/dev/null)" || return 1
  w="$(echo "$b" | awk -F', *' '{print $3}')"; h="$(echo "$b" | awk -F', *' '{print $4}')"
  [ -n "$w" ] && [ -n "$h" ] || return 1
  osascript >/dev/null 2>&1 <<OSA
tell application "System Events"
  set ps to every process whose bundle identifier is "$BUNDLE_ID"
  if (count of ps) is 0 then error "no test process"
  tell item 1 of ps
    if (count of windows) is 0 then error "no window"
    set position of window 1 to {$((w - 360)), $((h - 220))}
  end tell
end tell
OSA
}

case "$ACTION" in
  show)
    pid="$(listener_pid)"
    if [ -z "$pid" ] || ! is_test_engine "$pid"; then emit false stopped "test engine is not running; start it first"; exit 2; fi
    if show_window; then emit true shown "test window parked in the bottom-right corner (not activated)" "$pid"; else emit false show-failed "could not position the test window (Accessibility permission for this process?). Uncover any part of the 'VJFX Test' window manually." "$pid"; exit 6; fi ;;
  status)
    pid="$(listener_pid)"
    if [ -z "$pid" ]; then emit true stopped "test engine is not running"; exit 0; fi
    if is_test_engine "$pid"; then emit true running "test engine is running" "$pid"; exit 0; fi
    emit false conflict "port $HTTP is held by another process (pid $pid), not the test bundle" "$pid"; exit 2 ;;
  stop)
    pid="$(listener_pid)"
    if [ -z "$pid" ]; then emit true stopped "test engine was not running"; exit 0; fi
    if ! is_test_engine "$pid"; then emit false conflict "port $HTTP is held by pid $pid which is NOT the test bundle; not touching it" "$pid"; exit 2; fi
    osascript -e "tell application id \"$BUNDLE_ID\" to quit" >/dev/null 2>&1 || kill -TERM "$pid" 2>/dev/null
    for _ in $(seq 1 40); do kill -0 "$pid" 2>/dev/null || break; sleep 0.25; done
    emit true stopped "test engine quit" ;;
  start)
    pid="$(listener_pid)"
    if [ -n "$pid" ]; then
      if is_test_engine "$pid"; then emit true running "test engine already running (idempotent no-op)" "$pid"; exit 0; fi
      emit false conflict "port $HTTP is held by another process (pid $pid), not the test bundle" "$pid"; exit 2
    fi
    EXE="$APP/Contents/MacOS/$EXE_NAME"
    if [ ! -x "$EXE" ]; then
      emit false missing "test bundle not found (VJFX_PREVIEW_APP=${APP:-unset}). Previews need a separate VJFX test build with bundle id $BUNDLE_ID; set VJFX_PREVIEW_APP to it. Without one you can still author and validate modes." ; exit 4
    fi
    mkdir -p "$MODES" "$LOGDIR"
    echo "launching $EXE_NAME on $HTTP/$RELAY/$OSC, modes: $MODES" >&2
    nohup "$EXE" -httpPort "$HTTP" -relayPort "$RELAY" -oscPort "$OSC" \
      -offFront YES -debugHooks YES -modesDir "$MODES" \
      >"$LOGDIR/preview-engine.log" 2>&1 </dev/null &
    disown 2>/dev/null || true
    for _ in $(seq 1 120); do
      pid="$(listener_pid)"
      if [ -n "$pid" ] && curl -fsS -m 2 "http://127.0.0.1:$HTTP/api/modes" >/dev/null 2>&1; then
        for _ in 1 2 3 4 5 6 7 8; do show_window && break; sleep 0.5; done
        emit true started "test engine started" "$pid"; exit 0
      fi
      sleep 0.25
    done
    emit false timeout "test engine did not answer on $HTTP within 30s; see $LOGDIR/preview-engine.log"; exit 5 ;;
  *)
    emit false usage "usage: start-preview-engine.sh [start|status|stop|show]"; exit 2 ;;
esac

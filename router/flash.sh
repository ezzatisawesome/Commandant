#!/usr/bin/env bash
# Flash the board behind the MAVLink router, in one command:
#
#   router/flash.sh ../mojave-px4/build/px4_fmu-v5x_default/px4_fmu-v5x_default.px4
#
#   1. stops the router service (it owns the board's USB, and the bootloader
#      enumerates on the same device);
#   2. flashes with PX4's own uploader ($PX4_DIR/Tools/px_uploader.py, default
#      the mojave-px4 checkout beside Commandant), which reboots the running
#      PX4 into its bootloader itself;
#   3. ALWAYS starts the router again on exit, flashed, failed or Ctrl-C;
#   4. waits for PX4 to come back through the router (udp 14541) and says the
#      commit it now runs against the image's.
#
# The board's device is the router's own declaration (MAVLINK_BOARD: the plist on
# a Mac, /etc/commandant/mavp2p.env on the Pi), or MAVLINK_BOARD in the
# environment. README.md beside this file.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PX4_DIR="${PX4_DIR:-$HERE/../../mojave-px4}"
LABEL=com.commandant.mavp2p
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
UNIT=mavp2p
UNIT_ENV=/etc/commandant/mavp2p.env
VERIFY_PORT=14541        # router.sh's AircraftSim endpoint: free while no HITL run is up
BACK_TIMEOUT_S=90        # the board's reboot after the flash, plus the router's 2 s reopen

say() { echo "[flash] $*" >&2; }
die() { say "$*"; exit 2; }

# --- refusals, before the router is touched --------------------------------------
[ $# -eq 1 ] || { sed -n '2,4p' "$0" | sed 's/^# //' >&2; exit 2; }
IMAGE="$1"
[ -f "$IMAGE" ] || die "no image file $IMAGE"
case "$IMAGE" in *.px4) ;; *) die "$IMAGE is not a .px4 image (PX4's build/<target>/<target>.px4)" ;; esac
UPLOADER="$PX4_DIR/Tools/px_uploader.py"
[ -f "$UPLOADER" ] || die "no $UPLOADER (set PX4_DIR to the PX4 checkout)"
command -v uv >/dev/null || die "no uv: the uploader and the readback run with uv (docs.astral.sh/uv)"
WANT="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("git_hash", ""))' "$IMAGE")" \
  || die "$IMAGE is not a PX4 image (not JSON)"

OS="$(uname -s)"
if [ -z "${MAVLINK_BOARD:-}" ]; then
  if [ "$OS" = Darwin ] && [ -f "$PLIST" ]; then
    MAVLINK_BOARD="$(plutil -extract EnvironmentVariables.MAVLINK_BOARD raw "$PLIST" 2>/dev/null || true)"
  elif [ -r "$UNIT_ENV" ]; then
    MAVLINK_BOARD="$(sed -n 's/^MAVLINK_BOARD=//p' "$UNIT_ENV" | tail -1)"
  fi
fi
[ -n "${MAVLINK_BOARD:-}" ] || die "MAVLINK_BOARD is not declared (the router's plist or $UNIT_ENV, or set it)"

# --- the router service, by name -------------------------------------------------
loaded() {
  if [ "$OS" = Darwin ]; then launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1
  else systemctl is-active --quiet "$UNIT"; fi
}
stop_router() {
  if ! loaded; then say "the router service is not running: nothing to stop"; return; fi
  say "stopping the router service ($([ "$OS" = Darwin ] && echo "$LABEL" || echo "$UNIT"))"
  if [ "$OS" = Darwin ]; then launchctl bootout "gui/$(id -u)/$LABEL"
  else sudo systemctl stop "$UNIT"; fi
}
start_router() {
  if loaded; then return 0; fi
  if [ "$OS" = Darwin ]; then
    [ -f "$PLIST" ] || { say "no $PLIST: the router service is not installed, nothing to start"; return 1; }
    launchctl bootstrap "gui/$(id -u)" "$PLIST"
  else
    systemctl cat "$UNIT" >/dev/null 2>&1 || { say "no $UNIT.service: not installed, nothing to start"; return 1; }
    sudo systemctl start "$UNIT"
  fi
  sleep 1
  loaded
}

# The commit PX4 reports through the router (AUTOPILOT_VERSION: the first 10 hex
# digits; AircraftSim px4/firmware.py board_git reads it the same way).
readback() {
  uv run --quiet --no-project --with pymavlink python - "$VERIFY_PORT" "$BACK_TIMEOUT_S" <<'PY'
import sys, time
from pymavlink import mavutil
port, timeout = int(sys.argv[1]), float(sys.argv[2])
m = mavutil.mavlink_connection(f"udpin:0.0.0.0:{port}", source_system=255, source_component=190)
deadline = time.time() + timeout
hb = None
while time.time() < deadline and hb is None:
    m.mav.heartbeat_send(mavutil.mavlink.MAV_TYPE_GCS, mavutil.mavlink.MAV_AUTOPILOT_INVALID, 0, 0, 0)
    msg = m.recv_match(type="HEARTBEAT", blocking=True, timeout=1)
    if msg is not None and msg.get_srcSystem() == 1 and msg.type != mavutil.mavlink.MAV_TYPE_GCS:
        hb = msg
if hb is None:
    sys.exit(f"no PX4 heard on udp {port} within {timeout:.0f} s")
while time.time() < deadline:
    m.mav.command_long_send(1, hb.get_srcComponent(), mavutil.mavlink.MAV_CMD_REQUEST_MESSAGE, 0,
                            mavutil.mavlink.MAVLINK_MSG_ID_AUTOPILOT_VERSION, 0, 0, 0, 0, 0, 0)
    v = m.recv_match(type="AUTOPILOT_VERSION", blocking=True, timeout=2)
    if v is not None:
        print(bytes(v.flight_custom_version)[3:8][::-1].hex())
        sys.exit(0)
sys.exit(f"PX4 heartbeats on udp {port} but sent no AUTOPILOT_VERSION")
PY
}

FLASHED=0
finish() {
  local rc=$?
  trap - EXIT
  if start_router; then
    say "router service running again"
  else
    say "FAILED to start the router service again: start it by hand (README.md)"
    exit 1
  fi
  if [ "$FLASHED" != 1 ]; then
    say "FAILED: the flash did not complete (exit $rc); the board runs what it ran before, or sits in its bootloader (power-cycle it)"
    exit "${rc/#0/1}"
  fi
  say "waiting up to ${BACK_TIMEOUT_S} s for PX4 through the router (udp $VERIFY_PORT)…"
  local got
  if ! got="$(readback)"; then
    say "FAILED: flashed, but PX4 did not answer through the router: is the board plugged in? (logs: README.md)"
    exit 1
  fi
  if [ -n "$WANT" ] && [ "$got" != "${WANT:0:10}" ]; then
    say "FAILED: the board runs $got, and the image was built at ${WANT:0:10}"
    exit 1
  fi
  say "flashed $got OK, router running"
}
trap finish EXIT
trap 'exit 130' INT TERM

stop_router
if command -v lsof >/dev/null && held="$(lsof -t "$MAVLINK_BOARD" 2>/dev/null)" && [ -n "$held" ]; then
  die "$MAVLINK_BOARD is still held (pid $(echo "$held" | tr '\n' ' ')): stop that, then flash again"
fi

# On a Mac the bootloader enumerates on the board's own name; on Linux its by-id
# name says BL, so the uploader is given both.
PORTS="$MAVLINK_BOARD"
[ "$OS" = Darwin ] || PORTS="$MAVLINK_BOARD,/dev/serial/by-id/*_BL_*"
say "flashing $IMAGE (built at ${WANT:0:10}) on $MAVLINK_BOARD"
uv run --quiet --no-project --with pyserial python "$UPLOADER" --port "$PORTS" "$IMAGE"
FLASHED=1

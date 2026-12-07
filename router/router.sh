#!/usr/bin/env bash
# The MAVLink router: ONE always-on program (mavp2p v1.3.4) owns the flight
# controller's USB, and every consumer reaches the board on its own fixed UDP
# port, through every reboot and replug. launchd (com.commandant.mavp2p.plist,
# the Mac bench) or systemd (mavp2p.service, the Pi) runs this; to flash the
# board use flash.sh. README.md beside this file.
#
#   MAVLINK_BOARD=/dev/cu.usbmodem01 router/router.sh                  # the board's USB only
#   MAVLINK_BOARD=/dev/cu.usbmodem01 MAVLINK_RADIO=/dev/cu.usbserial-XXXX \
#     MAVLINK_RADIO_BAUD=57600 router/router.sh                          # USB, else the radio
#
# ONE board link at a time: mavp2p forwards every link's traffic to every other, so
# USB and a radio together would push the board's USB-rate stream out over the
# 57600-baud radio and flood it. With a radio declared, the order is declared too:
# the USB whenever the board is plugged in, the radio when it is not. The router
# moves between them on its own, after the link has held for a while (a reboot
# drops the USB for seconds: it must not bounce the run's link onto the radio).
#
# This file is the ONLY place the port table is written. AircraftSim's HITL rigs
# declare the two ports that are theirs (14541, 14570) and its tests check them
# against this file.
set -euo pipefail

VERSION=v1.3.4
# The board's serial device: declared per machine, never searched for.
#   Mac: /dev/cu.usbmodem01   Pi: /dev/serial/by-id/usb-..._PX4_FMU_...-if00
if [ -z "${MAVLINK_BOARD:-}" ]; then
  echo "router.sh: MAVLINK_BOARD is not set: declare the board's serial device" \
       "(Mac: in com.commandant.mavp2p.plist; Pi: /etc/commandant/mavp2p.env," \
       "written by commandant install --board). See router/README.md." >&2
  exit 2
fi
USB_BAUD=115200   # USB CDC ignores the rate
# The fallback radio: its device and its air rate, both declared, or none at all.
RADIO="${MAVLINK_RADIO:-}"
if [ -n "$RADIO" ] && [ -z "${MAVLINK_RADIO_BAUD:-}" ]; then
  echo "router.sh: MAVLINK_RADIO is set without MAVLINK_RADIO_BAUD: declare the radio's air rate (SiK: 57600)" >&2
  exit 2
fi
# How long a change of link must hold before the router follows it, seconds: back to
# the USB quickly; onto the radio only once the board has been gone longer than a reboot.
TO_USB_S=2
TO_RADIO_S=10

# The pinned install: built from the tag on the Mac (no macOS release binary),
# the linux_arm64v8 release on the Pi (commandant install puts it there).
case "$(uname -s)" in
  Darwin) MAVP2P="$HOME/.local/bin/mavp2p" ;;
  *)      MAVP2P=/usr/local/bin/mavp2p ;;
esac
[ -x "$MAVP2P" ] || { echo "router.sh: no $MAVP2P: install mavp2p $VERSION (router/README.md)" >&2; exit 2; }
said="$("$MAVP2P" --version 2>&1 || true)"
[ "$said" = "$VERSION" ] || { echo "router.sh: $MAVP2P is ${said:-no version}, not $VERSION" >&2; exit 2; }

# udpc: the router sends to that port, where the consumer listens, and reads its
# replies on the same socket. udps: the router listens there.
#   --hb-disable         the router is no vehicle: a consumer that locks onto the
#                        first heartbeat it hears (pymavlink) must hear PX4's
#   --streamreq-disable  stream requests are ArduPilot's; they would also drop a
#                        GCS's REQUEST_DATA_STREAM
#   --idle-timeout       an endpoint that never SENDS (fc1 is read-only) is
#                        otherwise closed after 60 s and reopened 2 s later
FLAGS=(--hb-disable --streamreq-disable --idle-timeout=8760h)
ENDPOINTS=(
  udpc:127.0.0.1:14550
  udpc:127.0.0.1:14552
  udpc:127.0.0.1:14541
  udps:127.0.0.1:14570
)
if [ -z "$RADIO" ]; then
  exec "$MAVP2P" "${FLAGS[@]}" "serial:$MAVLINK_BOARD:$USB_BAUD" "${ENDPOINTS[@]}"
fi

# USB, else the radio: one mavp2p at a time, restarted on the other link when the
# choice has held for TO_USB_S / TO_RADIO_S.
wanted() { if [ -e "$MAVLINK_BOARD" ]; then echo usb; elif [ -e "$RADIO" ]; then echo radio; else echo none; fi; }
child=""
link=""
stop_child() { if [ -n "$child" ]; then kill "$child" 2>/dev/null || true; wait "$child" 2>/dev/null || true; child=""; fi; }
start_link() {
  stop_child
  link="$1"
  case "$link" in
    usb)   "$MAVP2P" "${FLAGS[@]}" "serial:$MAVLINK_BOARD:$USB_BAUD" "${ENDPOINTS[@]}" & child=$! ;;
    radio) "$MAVP2P" "${FLAGS[@]}" "serial:$RADIO:$MAVLINK_RADIO_BAUD" "${ENDPOINTS[@]}" & child=$! ;;
  esac
  echo "$(date '+%Y/%m/%d %H:%M:%S') router.sh: board link -> $link" >&2
}
trap 'stop_child; exit 0' TERM INT
start_link "$(wanted)"
pending=""
since=0
while sleep 1; do
  now="$(wanted)"
  if [ -n "$child" ] && ! kill -0 "$child" 2>/dev/null; then
    echo "$(date '+%Y/%m/%d %H:%M:%S') router.sh: mavp2p on $link exited: restarting it" >&2
    child=""
    start_link "$link"
  fi
  if [ "$now" = "$link" ]; then pending=""; continue; fi
  if [ "$now" != "$pending" ]; then pending="$now"; since=$SECONDS; continue; fi
  hold=$TO_RADIO_S; [ "$now" = usb ] && hold=$TO_USB_S
  if [ $((SECONDS - since)) -ge "$hold" ]; then start_link "$now"; pending=""; fi
done
# 14550 Commandant's gs (GS_MAVLINK=udpin:127.0.0.1:14550: loopback, never the LAN)
# 14552 a Guppi rack's fc1 (port udp:14552, forward false): reads only
# 14541 an AircraftSim HITL run: board configuration, then the sim's link
#       (not 14540: a SITL run's PX4 sends there)
# 14570 the AircraftSim JSBSim bridge: HIL_SENSOR/HIL_GPS in, HIL_ACTUATOR_CONTROLS out

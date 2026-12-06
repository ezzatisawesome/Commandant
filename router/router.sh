#!/usr/bin/env bash
# The MAVLink router: ONE always-on program (mavp2p v1.3.4) owns the flight
# controller's USB, and every consumer reaches the board on its own fixed UDP
# port, through every reboot and replug. launchd (com.commandant.mavp2p.plist,
# the Mac bench) or systemd (mavp2p.service, the Pi) runs this; to flash the
# board use flash.sh. README.md beside this file.
#
#   MAVLINK_BOARD=/dev/cu.usbmodem01 router/router.sh                          # the board's USB
#   MAVLINK_BOARD=/dev/cu.usbserial-XXXX MAVLINK_BAUD=57600 router/router.sh   # a telemetry radio
#
# ONE board link at a time, declared: mavp2p forwards every link's traffic to every
# other, so USB and a radio together would push the board's USB-rate stream out
# over the 57600-baud radio and flood it. Bench: the USB. Field: the radio.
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
# The link's rate: USB CDC ignores it, so a USB board declares none; a telemetry
# radio or a UART must declare its air rate (SiK radios: 57600).
BAUD="${MAVLINK_BAUD:-115200}"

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
exec "$MAVP2P" --hb-disable --streamreq-disable --idle-timeout=8760h \
  "serial:$MAVLINK_BOARD:$BAUD" \
  udpc:127.0.0.1:14550 \
  udpc:127.0.0.1:14552 \
  udpc:127.0.0.1:14541 \
  udps:127.0.0.1:14570
# 14550 Commandant's gs (GS_MAVLINK=udpin:127.0.0.1:14550: loopback, never the LAN)
# 14552 a Guppi rack's fc1 (port udp:14552, forward false): reads only
# 14541 an AircraftSim HITL run: board configuration, then the sim's link
#       (not 14540: a SITL run's PX4 sends there)
# 14570 the AircraftSim JSBSim bridge: HIL_SENSOR/HIL_GPS in, HIL_ACTUATOR_CONTROLS out

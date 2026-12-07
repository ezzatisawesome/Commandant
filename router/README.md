# The MAVLink router

One always-on program, [mavp2p](https://github.com/bluenviron/mavp2p) v1.3.4, owns
the flight controller's USB; every consumer reaches the board on its own fixed
UDP port, through every reboot and replug. Nothing hands the USB from program to
program any more: Commandant's gs, a Guppi rack's fc1 and an AircraftSim HITL run
(board configuration, the sim's link and its JSBSim bridge) all stay on their
ports.

Everything about it is in this folder:

| file | what |
|---|---|
| `router.sh` | the one mavp2p command line: the board's link: its USB (`MAVLINK_BOARD`, required, no default) and, optionally, a telemetry radio (`MAVLINK_RADIO` + `MAVLINK_RADIO_BAUD`), in that order: the USB whenever the board is plugged in, the radio when not, one at a time (both would flood the radio with the USB stream); a change must hold 2 s to go back to USB and 10 s to fall back to the radio, so a reboot doesn't bounce the link, the binary, and **the port table** (14550 gs, 14552 Guppi fc1, 14541 an AircraftSim HITL run, 14570 its JSBSim bridge), each flag and port with its reason |
| `flash.sh` | flash the board: stops the router, flashes, starts it again, checks the commit |
| `com.commandant.mavp2p.plist` | the Mac bench's launchd LaunchAgent (sets `MAVLINK_BOARD`) |
| `mavp2p.service` | the Pi's systemd unit (`MAVLINK_BOARD` in `/etc/commandant/mavp2p.env`) |

AircraftSim's HITL rigs declare their two ports (`hitl.link` `{"via": "udp",
"sim_port": 14541, "bridge_port": 14570}`); its unit tests check them against
`router.sh`. A run refuses unless it hears the declared board's PX4 on 14541.

## Mac bench

The mavp2p binary (no macOS release; Go is needed only for this build):

```bash
GOBIN=~/.local/bin CGO_ENABLED=0 go install -ldflags "-X main.version=v1.3.4" github.com/bluenviron/mavp2p@v1.3.4
~/.local/bin/mavp2p --version     # v1.3.4: router.sh refuses anything else
```

The service (edit the plist's paths and `MAVLINK_BOARD` first on another Mac):

```bash
mkdir -p ~/Library/Application\ Support/Commandant
install -m 755 router/router.sh ~/Library/Application\ Support/Commandant/router.sh   # launchd can't run files under ~/Documents
cp router/com.commandant.mavp2p.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$UID ~/Library/LaunchAgents/com.commandant.mavp2p.plist
launchctl print gui/$UID/com.commandant.mavp2p | grep -E 'state|pid'   # state = running
tail -f ~/Library/Logs/commandant-mavp2p.log    # "channel opened: serial:..." once the board is there
```

Stop / remove: `launchctl bootout gui/$UID/com.commandant.mavp2p`.

## Pi

```bash
commandant install --board /dev/serial/by-id/usb-<the board>-if00   # ls -l /dev/serial/by-id/
```

installs mavp2p's pinned linux_arm64v8 release into `/usr/local/bin` (its version
checked), writes `/etc/commandant/mavp2p.env`, enables `mavp2p.service` beside
`gs.service`, and points gs at the router (`GS_MAVLINK=udpin:127.0.0.1:14550`, loopback only)
unless `--radio` says otherwise. `commandant status` / `logs` include it.

## Flashing: one command

```bash
router/flash.sh ../mojave-px4/build/px4_fmu-v5x_default/px4_fmu-v5x_default.px4
```

It stops the router service (the bootloader enumerates on the same device), runs
PX4's own uploader (`$PX4_DIR/Tools/px_uploader.py`, default the `mojave-px4`
checkout beside Commandant; it reboots PX4 into the bootloader itself), **always**
starts the router again on exit, flashed or failed or Ctrl-C, then waits for PX4
through the router and ends with `flashed <commit> OK, router running`, or with
what failed. Do not flash any other way while the router runs: it would reopen
the device under the uploader.

Before it touches the router it refuses an image with no `git_hash` (the commit
could not be checked), and applies gs's rule: the board says it is disarmed and
no console holds command. Run from the Setup page, gs has checked that; run by
hand, it asks gs (`--status`), else the board's own HEARTBEAT through the router,
and refuses if armed, held or unknown. A board that says nothing (a bad flash)
is flashed only with `--not-flying`, the operator's word that it is on the bench.
It also says when the installed router.sh differs from this one (`commandant
status` says it too).

## Notes

- mavp2p reopens a vanished serial port every 2 s, which is what a board reboot
  or a replug is. A consumer that is not listening costs nothing (its endpoint is
  retried every 2 s).
- On macOS the 5X's bootloader appears for a few seconds after every reset on the
  same `/dev/cu.usbmodem01`, and the router passes other endpoints' traffic to it
  then. The bootloader leaves its timeout only on a whole valid command and
  erases only after a sync and a device query, so the worst case is a board that
  stays in its bootloader until power-cycled. On Linux the by-id name differs for
  the bootloader, so the router never opens it.
- mavp2p sends HIL_SENSOR/HIL_GPS from the bridge (no target) to every endpoint:
  about 17 kB/s more to gs, fc1 and the sim during a HITL run.

After editing `router.sh`, install it again and restart the service:
`install -m 755 router/router.sh ~/Library/Application\ Support/Commandant/router.sh && launchctl kickstart -k gui/$UID/com.commandant.mavp2p`.

"""commandant: own the hub lifecycle.

    commandant install   # provision this Linux machine into the hub
    commandant update    # pull + re-run the installer + restart services

The hub autostarts on boot (systemd), so those two are all you need. For health
or debugging, `commandant status` and `commandant logs`.
"""

from __future__ import annotations

import argparse
import subprocess
import sys

from . import __version__, hub
from .hub import DEFAULTS

# verb: (handler, help, takes the install flags, stops gs and so asks whether it flies)
VERBS = {
    "install": (hub.cmd_install, "Provision this Linux machine into the hub", True, False),
    "update": (hub.cmd_update, "Pull + re-run the installer + restart services", True, True),
    "status": (hub.cmd_status, "What is running, and where to look next", True, False),
    "up": (hub.cmd_up, "Start the hub's services", True, False),
    "down": (hub.cmd_down, "Stop them (the WiFi AP stays up)", True, True),
    "logs": (hub.cmd_logs, "Follow the services' journals together", False, False),
    "uninstall": (hub.cmd_uninstall, "Remove the services and AP config", True, True),
}


def _add_provision_opts(p: argparse.ArgumentParser) -> None:
    """The install flags: each falls back to what an earlier install was told, then DEFAULTS."""
    for flag, text in (
            ("repo", f"Monorepo path on the hub (default: {DEFAULTS['repo']})"),
            ("ssid", f"AP WiFi name (default: {DEFAULTS['ssid']})"),
            ("passphrase", "AP WiFi password (default: a placeholder — change it)"),
            ("country", f"WiFi regulatory domain (default: {DEFAULTS['country']})"),
            ("ap-ip", f"Hub's address on its AP (default: {DEFAULTS['ap_ip']})"),
            ("radio", "the vehicle link gs opens, e.g. serial:/dev/serial0:57600 or "
                      "udpin:0.0.0.0:14550. Required on a first install: gs does not search for it"),
            ("board", "the flight controller's USB serial device (/dev/serial/by-id/...): the "
                      "hub runs the MAVLink router on it (router/README.md) and gs reaches "
                      "the board through it (udpin:127.0.0.1:14550, this machine only) unless --radio says otherwise"),
            ("hostname", f"Hub hostname (default: {DEFAULTS['hostname']})"),
            ("user", f"Service user (default: {DEFAULTS['user']})"),
            ("iface", "WiFi interface to run the AP on (default: the machine's only one; "
                      "required when it has several)")):
        p.add_argument(f"--{flag}", help=text)
    p.add_argument("--network", choices=hub.NETWORK_MODES,
                   help="hotspot: the hub makes its own WiFi (default). existing: it "
                        "joins the network this machine is already on (a HITL bench, "
                        "a Starlink router) and makes no WiFi of its own. Remembered.")
    p.add_argument("--skip-packages", action="store_true",
                   help="Don't apt-get install (off apt, install the listed equivalents yourself)")
    p.add_argument("--force", action="store_true",
                   help="Take over the WiFi interface even though it is connected")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="commandant", description=__doc__.split("\n")[0])
    parser.add_argument("--version", action="version", version=f"commandant {__version__}")
    sub = parser.add_subparsers(dest="cmd", required=True)
    for verb, (fn, text, provision, stops_gs) in VERBS.items():
        p = sub.add_parser(verb, help=text)
        p.set_defaults(fn=fn)
        if provision:
            _add_provision_opts(p)
        if stops_gs:
            p.add_argument("--in-flight", action="store_true",
                           help="Go ahead even though gs says the aircraft is armed or flying")
    sub.choices["update"].add_argument("--no-pull", action="store_true",
                                       help="Don't git-pull before re-running")
    sub.choices["logs"].add_argument("-n", "--lines", type=int, default=200, help="History to show")
    sub.choices["logs"].add_argument("-f", "--follow", action="store_true", help="Keep following")
    sub.choices["uninstall"].add_argument("--yes", action="store_true",
                                          help="Required; this is destructive")
    args = parser.parse_args(argv)
    try:
        return args.fn(args)
    except KeyboardInterrupt:
        return 130
    except (subprocess.CalledProcessError, OSError) as e:
        # A failed step is named, with where the run stopped: never a traceback.
        what = (f"`{e.cmd}` exited {e.returncode}" if isinstance(e, subprocess.CalledProcessError)
                else f"{type(e).__name__}: {e}")
        print(f"!! `commandant {args.cmd}` stopped in step \"{hub.STAGE}\": {what}.\n"
              "   The steps printed above it are done; that one and everything after it are "
              "not.\n   Fix the cause and re-run: every step is safe to repeat.", file=sys.stderr)
        return 5


if __name__ == "__main__":
    sys.exit(main())

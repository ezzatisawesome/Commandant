"""The vehicle link is declared, never hunted for.

gs used to default to `--mavlink auto`: probe every USB serial device, then the
UDP GCS port, then TCP, take the first that heartbeats, and probe again on every
reopen. A probe opens the device and reads from it, and its "is another
process using this" check was Linux-only with unknown counted as free. On
2026-12-03, on a Mac, it opened a Pixhawk's USB port out from under the
simulator bridge that owned it.

So gs no longer chooses. The operator states the endpoint (`--mavlink` or
GS_MAVLINK); with none, or with `auto`, gs prints what it can see and the exact
flag for each (`usage`) and exits. Nothing here opens a device: the list is
names only. A serial endpoint another process holds is refused by name and pid
(`refusal`), and when that cannot be checked it is refused too.
"""

from __future__ import annotations

import glob
import os
import shutil
import subprocess

from . import protocol as P

DEFAULT_SERIAL_BAUD = 57600
# Where PX4 SITL or a HITL bridge on another machine sends a ground station's copy; the hub's own router sends to
# loopback (P.ROUTER_GS_ENDPOINT).
CONVENTIONAL_UDP = P.NETWORK_GS_ENDPOINT
# The name gs used to accept as "find one for me". Still recognised, so an old
# unit file or habit gets the list and an exit instead of a pymavlink error.
AUTO = "auto"

# Serial devices an autopilot or its radio shows up as, for the LIST only, with
# the baud to suggest: a flight controller's USB (CDC-ACM, which ignores the
# number), a telemetry radio behind a USB UART (57600 is SiK's default), and a
# radio on a Raspberry Pi's GPIO UART.
SERIAL_PATTERNS = (
    ("/dev/cu.usbmodem*", 115200),
    ("/dev/ttyACM*", 115200),
    ("/dev/cu.usbserial*", DEFAULT_SERIAL_BAUD),
    ("/dev/ttyUSB*", DEFAULT_SERIAL_BAUD),
    ("/dev/serial0", DEFAULT_SERIAL_BAUD),
)
SERIAL_BY_ID_DIR = "/dev/serial/by-id"
LSOF_PATHS = ("/usr/sbin/lsof", "/usr/bin/lsof")
LSOF_TIMEOUT_S = 4.0      # under the watchdog's stall window, with the reopen backoff


class HolderCheckError(Exception):
    """Whether another process holds a device could not be established."""


def serial_device(endpoint: str) -> str | None:
    """The device a serial endpoint names (`serial:<dev>[:baud]` or a bare
    /dev path), None for a network endpoint."""
    if endpoint.startswith("serial:"):
        return endpoint.split(":")[1] or None
    return endpoint if endpoint.startswith("/dev/") else None


def stable_device_path(dev: str, by_id_dir: str | None = None) -> str:
    """The /dev/serial/by-id name of `dev`, if udev made one; else `dev`.

    A kernel name is an enumeration order, not an identity: a USB reset -- a
    brown-out, a loose cable -- brings the Pixhawk back as /dev/ttyACM1. The
    by-id name is made from the device's own USB serial number and follows it,
    so it is the one the list tells the operator to declare."""
    by_id_dir = by_id_dir or SERIAL_BY_ID_DIR
    try:
        target = os.path.realpath(dev)
        names = sorted(os.listdir(by_id_dir))
    except OSError:
        return dev
    for name in names:
        link = os.path.join(by_id_dir, name)
        try:
            if os.path.realpath(link) == target:
                return link
        except OSError:
            continue
    return dev


def _nodes(dev: str) -> list[str]:
    """Every existing device node that is `dev`. A by-id name is a link to the
    kernel's node; macOS gives one port two nodes, /dev/tty.X and /dev/cu.X,
    and a bridge holding one of them holds the port."""
    names = {dev, os.path.realpath(dev)}
    for name in list(names):
        head, base = os.path.split(name)
        for a, b in (("tty.", "cu."), ("cu.", "tty.")):
            if base.startswith(a):
                names.add(os.path.join(head, b + base[len(a):]))
    return sorted(n for n in names if os.path.exists(n))


def _proc_holders(nodes: list[str], proc_root: str) -> tuple[list[tuple[int, str]], list[int]]:
    """(holders, pids that could not be checked). A process that has exited is
    neither; one whose fd table this user may not read (another user's, with gs
    not root) could hold the port, and is returned as unchecked, not as free."""
    targets = {os.path.realpath(n) for n in nodes}
    me, out, unchecked = os.getpid(), [], []
    for pid in sorted(int(d) for d in os.listdir(proc_root) if d.isdigit()):
        fd_dir = os.path.join(proc_root, str(pid), "fd")
        try:
            fds = os.listdir(fd_dir)
        except FileNotFoundError:
            continue            # it exited while we looked
        except OSError:
            unchecked.append(pid)
            continue
        if pid != me and any(_links_to(os.path.join(fd_dir, fd), targets) for fd in fds):
            try:
                with open(os.path.join(proc_root, str(pid), "comm")) as fh:
                    name = fh.read().strip()
            except OSError:
                name = "?"
            out.append((pid, name))
    return out, unchecked


def _links_to(fd_link: str, targets: set[str]) -> bool:
    try:
        return os.path.realpath(fd_link) in targets
    except OSError:
        return False


def _lsof_holders(nodes: list[str], lsof: str) -> list[tuple[int, str]]:
    try:
        # -F pc: one `p<pid>` then `c<command>` per holder. -w drops lsof's
        # warnings about filesystems it cannot stat, which are not about us.
        r = subprocess.run([lsof, "-w", "-F", "pc", *nodes], capture_output=True,
                           text=True, timeout=LSOF_TIMEOUT_S)
    except (OSError, subprocess.SubprocessError) as exc:
        raise HolderCheckError(f"{lsof} did not run ({exc})") from exc
    out: list[tuple[int, str]] = []
    for line in r.stdout.splitlines():
        if line.startswith("p") and line[1:].isdigit():
            out.append((int(line[1:]), "?"))
        elif line.startswith("c") and out:
            out[-1] = (out[-1][0], line[1:])
    # lsof exits 1 both for "nobody has it open" and for a failure; only the
    # failure writes to stderr.
    if not out and r.returncode != 0 and r.stderr.strip():
        raise HolderCheckError(r.stderr.strip().splitlines()[0])
    return [h for h in out if h[0] != os.getpid()]


def device_check(dev: str, proc_root: str = "/proc",
                 lsof: str | None = None) -> tuple[list[tuple[int, str]], list[int]]:
    """The other processes that hold `dev` open, as (pid, name), and the pids
    that could not be checked. Raises HolderCheckError when nothing could be
    found out at all: unknown is not free.

    Linux reads /proc, elsewhere `lsof`. On Linux a process owned by another
    user has an fd table gs cannot read unless it runs as root: those pids are
    the second list, and the caller says so (`caveat`). lsof names no such
    pids, so there the second list is always empty."""
    nodes = _nodes(dev)
    if not nodes:
        return [], []           # no such device: nothing to hold, and the open says so
    if os.path.isdir(proc_root):
        return _proc_holders(nodes, proc_root)
    lsof = lsof or shutil.which("lsof") or next((p for p in LSOF_PATHS if os.path.exists(p)), None)
    if lsof is None:
        raise HolderCheckError(f"there is no {proc_root} and no lsof on this machine")
    return _lsof_holders(nodes, lsof), []


def device_holders(dev: str, proc_root: str = "/proc",
                   lsof: str | None = None) -> list[tuple[int, str]]:
    """`device_check`'s holders alone, for the list of what this machine sees."""
    return device_check(dev, proc_root, lsof)[0]


def check(endpoint: str) -> tuple[str | None, list[int]]:
    """(why gs will not open `endpoint`, or None when it may; the pids that
    could not be checked). Run before every open, the first and each reopen:
    two readers on one serial port split the byte stream and both lose."""
    dev = serial_device(endpoint)
    if dev is None:
        return None, []
    try:
        holders, unchecked = device_check(dev)
    except HolderCheckError as exc:
        return (f"refusing to open {endpoint}: cannot check whether another process holds "
                f"{dev} ({exc}), and gs does not assume a port is free. Install lsof, or "
                f"declare the network endpoint that process forwards to."), []
    if not holders:
        return None, unchecked
    who = ", ".join(f"{name} (pid {pid})" for pid, name in holders)
    return (f"refusing to open {endpoint}: {dev} is held by {who}. Two readers on one "
            f"serial port split the bytes and both lose. Stop that process, or declare "
            f"the network endpoint it forwards to (e.g. --mavlink {CONVENTIONAL_UDP})."), unchecked


def refusal(endpoint: str) -> str | None:
    return check(endpoint)[0]


CAVEAT_PIDS_SHOWN = 8


def caveat(endpoint: str, unchecked: list[int]) -> str | None:
    """What an open that went ahead could not rule out, in words, or None."""
    if not unchecked:
        return None
    pids = ", ".join(map(str, unchecked[:CAVEAT_PIDS_SHOWN]))
    more = len(unchecked) - CAVEAT_PIDS_SHOWN
    return (f"{serial_device(endpoint)} was opened, but gs could not check "
            f"{len(unchecked)} process(es) owned by other users (pid {pids}"
            f"{f' and {more} more' if more > 0 else ''}): one of them could hold the same "
            "port. gs took an exclusive lock on it; if telemetry is garbled, look there "
            "first, or run the check as root.")


def _usb_names() -> dict[str, str]:
    """Device node -> what the USB device calls itself, from pyserial."""
    try:
        from serial.tools import list_ports
        ports = list(list_ports.comports())
    except Exception:
        return {}               # no pyserial, or a platform it cannot list
    out = {}
    for p in ports:
        ident = f"{p.vid:04x}:{p.pid:04x}" if p.vid is not None and p.pid is not None else ""
        words = [w for w in (p.manufacturer, p.product or p.description, ident) if w and w != "n/a"]
        if words:
            out[os.path.realpath(p.device)] = " ".join(dict.fromkeys(words))
    return out


def serial_candidates() -> list[tuple[str, int, str, str]]:
    """The serial devices worth listing: (stable path, suggested baud, USB
    name, who holds it). Names only; nothing is opened."""
    names, seen, out = _usb_names(), set(), []
    for pattern, baud in SERIAL_PATTERNS:
        for dev in sorted(glob.glob(pattern)):
            real = os.path.realpath(dev)
            if real in seen:
                continue        # /dev/serial0 is a link to a UART listed already
            seen.add(real)
            try:
                holders = device_holders(dev)
                held = (", ".join(f"held by {n} (pid {p})" for p, n in holders)
                        or "not held by any process gs can see")
            except HolderCheckError as exc:
                held = f"cannot tell whether it is held ({exc})"
            out.append((stable_device_path(dev), baud, names.get(real, "no USB name"), held))
    return out


def usage(given: str | None) -> str:
    """What gs prints, and exits on, when no endpoint was declared."""
    why = (f"`--mavlink {AUTO}` no longer connects: gs does not search for the vehicle."
           if given == AUTO else
           "gs needs to be told which link the vehicle is on, and none was given.")
    lines = [why, "Declare it with --mavlink <endpoint> (or GS_MAVLINK=<endpoint>).",
             "", "What this machine can see (nothing was opened to make this list):", "",
             "  serial devices"]
    found = serial_candidates()
    for dev, baud, name, held in found:
        lines += [f"    {dev}", f"      {name}; {held}",
                  f"      --mavlink serial:{dev}:{baud}"]
    if not found:
        lines.append("    none plugged in")
    lines += ["", "  network",
              f"    UDP {P.MAVLINK_GCS_PORT}, where PX4 SITL and a HITL bridge send to a ground station",
              f"      --mavlink {CONVENTIONAL_UDP}",
              "    the hub's MAVLink router (router/router.sh), on this machine only",
              f"      --mavlink {P.ROUTER_GS_ENDPOINT}", "",
              "The baud shown is the usual one (a flight controller's USB ignores it; a SiK",
              "radio ships at 57600): change it if yours is set otherwise."]
    return "\n".join(lines)

"""Hub lifecycle: provision, update, run and inspect the hub.

The hub is any systemd Linux machine. What install needs is checked directly
(systemd, a WiFi interface, NetworkManager or dhcpcd running), not inferred from
the board. Config ships as templates beside this module; `install` renders them
into place, is idempotent, and is all that `update` re-runs. The failure behind
each step is in README.md, "Why install does what it does".
"""

from __future__ import annotations

import ipaddress
import json
import os
import pwd
import re
import secrets
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
from pathlib import Path
from typing import Any

TEMPLATES = Path(__file__).parent / "templates"

# Flag defaults. The literals also appear in the templates: _render replaces them.
DEFAULTS = {
    "repo": "/opt/commandant",
    "ssid": "commandant",
    "passphrase": "changeme-commandant",
    "country": "US",
    "ap_ip": "192.168.50.1",
    "radio": "",        # none: gs opens the one link it is told (_declared_radio)
    "board": "",        # none: no MAVLink router; its home is ROUTER_ENV
    "hostname": "commandant",
    "user": "commandant",
    "iface": "",        # none: the machine's one WiFi interface, or --iface among several
    "network": "hotspot",   # or "existing": join the machine's network, make no WiFi
}
NETWORK_MODES = ("hotspot", "existing")
SERVICES = ("gs.service", "console.service")

# What install was told, so a bare `update` does not put every default back (it
# reset the WiFi passphrase to the placeholder). The passphrase is root-only; the
# rest is readable, for `status`. The radio's home is gs.env.
SAVED = "/etc/commandant/hub.json"
SAVED_SECRET = "/etc/commandant/hub.psk"
GS_ENV = "/etc/commandant/gs.env"
SAVED_KEYS = tuple(k for k in DEFAULTS if k not in ("radio", "board"))

# The MAVLink router (router/ in the repo: its README.md, the unit, router.sh with
# the port table): installed when the hub declares a board on USB (--board).
ROUTER_UNIT = "mavp2p.service"
ROUTER_ENV = "/etc/commandant/mavp2p.env"
# router.sh sends gs's copy to this machine only, so gs listens on loopback for it, never the LAN. The same as
# gs protocol.ROUTER_GS_ENDPOINT (gs tests/test_ports.py holds this file to it; the CLI does not import gs).
ROUTER_GS_LINK = "udpin:127.0.0.1:14550"
WS_PORT = "8790"                             # gs protocol.WS_PORT, when gs.env names none
MAVP2P_VERSION = "v1.3.4"
MAVP2P_BIN = "/usr/local/bin/mavp2p"        # where router.sh runs it on Linux
MAVP2P_URL = ("https://github.com/bluenviron/mavp2p/releases/download/"
              f"{MAVP2P_VERSION}/mavp2p_{MAVP2P_VERSION}_linux_arm64v8.tar.gz")

NETWORKMANAGER = "networkmanager"
DHCPCD = "dhcpcd"
NM_CONNECTION = "commandant-ap"
AP_FILES = ("/etc/hostapd/hostapd.conf", "/etc/dnsmasq.d/commandant.conf",
            "/etc/NetworkManager/dnsmasq-shared.d/commandant.conf")

# Debian names. Off apt, these are what to install by hand (--skip-packages).
COMMON_PACKAGES = ("avahi-daemon", "python3", "python3-venv", "python3-pip",
                   "nodejs", "npm", "rfkill")
# dnsmasq-base, not dnsmasq: the full package starts a system instance that holds
# port 53 and stops NetworkManager's own from serving the AP's DHCP.
AP_PACKAGES = {NETWORKMANAGER: ("dnsmasq-base", "iw"), DHCPCD: ("hostapd", "dnsmasq")}
NODE_MIN = (18, 18)     # Next 15's floor; Bullseye and Ubuntu 22.04 ship 12
PYTHON_MIN = (3, 11)    # gs's requires-python; Ubuntu 22.04 ships 3.10

FLYING_LANDED_STATES = ("in_air", "takeoff", "landing")
STAGE = ""      # the step install is in, for main's report of a command that failed


# --- running things ------------------------------------------------------------

def _stage(title: str) -> None:
    global STAGE
    STAGE = title
    print(f"== {title} ==")


def _run(cmd: list[str], *, check: bool = True, quiet: bool = False, label: str = "",
         **kw: Any) -> int:
    """Run a step. `label` stands in for a command line that carries a secret."""
    shown = label or " ".join(cmd)
    if not quiet:
        print(f"   $ {shown}")
    try:
        return subprocess.run(cmd, check=check, **kw).returncode
    except subprocess.CalledProcessError as e:
        raise subprocess.CalledProcessError(e.returncode, shown) from None


def _sudo(cmd: list[str], **kw: Any) -> int:
    """Prefix with sudo unless already root."""
    return _run(cmd if os.geteuid() == 0 else ["sudo", *cmd], **kw)


def _as_user(user: str, cmd: list[str], *, cwd: Path | None = None, check: bool = True) -> int:
    """Run a build step AS `user` with that user's HOME (npm's cache needs it). As
    root it is runuser, not sudo: a Debian server with a root password has no sudo."""
    if _current_user() == user:
        full = cmd
    elif os.geteuid() == 0:
        full = ["runuser", "-u", user, "--", "env", f"HOME={pwd.getpwnam(user).pw_dir}", *cmd]
    else:
        full = ["sudo", "-u", user, "-H", *cmd]
    try:
        return _run(full, check=check, cwd=str(cwd) if cwd else None)
    except OSError:
        if check:
            raise
        return 126


def _probe(cmd: list[str], timeout: float = 10.0) -> subprocess.CompletedProcess | None:
    """A read-only question to the machine: its answer, or None if it could not be
    asked (no such tool, or no reply within `timeout`)."""
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired):
        return None


def _current_user() -> str:
    try:
        return pwd.getpwuid(os.geteuid()).pw_name
    except KeyError:
        return ""


def _read(path: str, elevate: bool) -> str:
    try:
        return Path(path).read_text()
    except FileNotFoundError:
        return ""
    except PermissionError:
        if not elevate:
            return ""
        return subprocess.run(["sudo", "cat", path], capture_output=True, text=True).stdout


def _install_text(text: str, dest: str, mode: str) -> None:
    with tempfile.NamedTemporaryFile("w", suffix=".tmp", delete=False) as f:
        f.write(text)
    try:
        _sudo(["install", "-D", "-m", mode, f.name, dest], quiet=True, label=f"install {dest}")
    finally:
        Path(f.name).unlink(missing_ok=True)    # it may hold the passphrase or a token
    print(f"   installed {dest}")


def _install_file(rel: str, dest: str, mode: str, o: dict[str, str]) -> None:
    _install_text(_render(rel, o), dest, mode)


# --- what this machine is --------------------------------------------------------

def _wifi_ifaces() -> list[str]:
    """Every interface with an nl80211 radio (wlan0 on a Pi, wlp2s0 elsewhere)."""
    return sorted(p.parent.name for p in Path("/sys/class/net").glob("*/phy80211"))


def _active(unit: str) -> bool:
    r = _probe(["systemctl", "is-active", "--quiet", unit])
    return r is not None and r.returncode == 0


def _network_backend() -> str:
    """Who manages networking, by which daemon is RUNNING: Pi OS Bookworm keeps
    dhcpcd's config under NetworkManager and Ubuntu 24.04 ships an idle dhcpcd, and
    a static IP written for a dhcpcd nobody runs leaves the AP with no address."""
    if shutil.which("nmcli") and _active("NetworkManager"):
        return NETWORKMANAGER
    return DHCPCD if _active("dhcpcd") else ""


def _iface_addresses(iface: str) -> list[str]:
    """IPv4 addresses on `iface`, without the prefix length."""
    r = _probe(["ip", "-4", "-o", "addr", "show", "dev", iface]) if iface else None
    fields = [line.split() for line in (r.stdout if r else "").splitlines()]
    return [f[f.index("inet") + 1].split("/")[0] for f in fields if "inet" in f]


def _version(binary: str) -> tuple[int, ...] | None:
    """(major, minor) of `binary --version`: `v20.11.1` (node), `Python 3.11.2`."""
    r = _probe([binary, "--version"]) if shutil.which(binary) else None
    try:
        return tuple(int(x) for x in (r.stdout or r.stderr).split()[-1].lstrip("v").split(".")[:2])
    except (AttributeError, ValueError, IndexError):
        return None


def _nm_has_connection() -> bool:
    r = _probe(["nmcli", "-t", "-f", "NAME", "connection", "show"])
    return r is not None and NM_CONNECTION in r.stdout.splitlines()


def _system_regdom() -> str:
    """The WiFi stack's country, or "" for none (the world domain, 00)."""
    r = _probe(["iw", "reg", "get"]) if shutil.which("iw") else None
    for line in (r.stdout if r else "").splitlines():
        if line.startswith("country "):
            cc = line.split()[1].rstrip(":")
            return "" if cc == "00" else cc
    return ""


def _has_dhcpcd_block() -> bool:
    try:
        return "# commandant-hub" in Path("/etc/dhcpcd.conf").read_text()
    except OSError:
        return False


def _unit_state(unit: str) -> tuple[str, str]:
    """(active-state, enabled-state) for a unit, without needing root."""
    def ask(verb: str) -> str:
        r = _probe(["systemctl", verb, unit])
        if r is None:   # no systemctl (a Mac), or one that hangs: that is not "running"
            return "no answer" if shutil.which("systemctl") else "no systemd"
        text = (r.stdout or r.stderr).strip()
        # systemd not running (a container, a chroot): one plain answer, not its apology.
        if "not been booted with systemd" in text or "Failed to connect to bus" in text:
            return "no systemd"
        return (text.splitlines() or ["unknown"])[0]
    return ask("is-active"), ask("is-enabled")


# --- settings: defaults, what install was told, this command's flags ------------

def _flags(args: Any) -> dict[str, str]:
    """The settings given on this command line."""
    return {k: v for k in DEFAULTS if (v := getattr(args, k, None))}


def _saved(elevate: bool = False) -> dict[str, str]:
    """What earlier installs were told. The passphrase is root-only, so only
    install/update (which elevate anyway) get it."""
    try:
        d = json.loads(_read(SAVED, elevate) or "{}")
    except ValueError:
        d = {}
    if not isinstance(d, dict):
        d = {}
    if psk := _read(SAVED_SECRET, elevate).strip():
        d["passphrase"] = psk
    return {k: v for k, v in d.items() if k in SAVED_KEYS and isinstance(v, str) and v}


def _opts(args: Any, saved: dict[str, str] | None = None) -> dict[str, str]:
    """DEFAULTS, then what earlier installs were told, then this command's flags.
    The AP's interface is the machine's only WiFi one; among several it is never
    picked here (the connected one is the uplink) and --iface must say."""
    flags = _flags(args)
    out = {**DEFAULTS, **(_saved() if saved is None else saved), **flags}
    if flags.get("board") and not flags.get("radio"):
        out["radio"] = ROUTER_GS_LINK       # a board on the router: gs reaches it there
    found = _wifi_ifaces()
    if not out["iface"] and len(found) == 1:
        out["iface"] = found[0]
    return out


def _env_value(text: str, key: str) -> str:
    """The value of `key=` in an env file's text, "" if unset or commented."""
    for line in text.splitlines():
        if line.startswith(f"{key}="):
            return line.split("=", 1)[1].strip()
    return ""


def _dhcp_pool(ap_ip: str) -> str:
    """Ninety-one client addresses in the AP's /24, clear of the AP itself."""
    net, host = ap_ip.rsplit(".", 1)
    lo = 110 if 10 <= int(host) <= 100 else 10
    return f"{net}.{lo},{net}.{lo + 90}"


def console_origins(o: dict[str, str]) -> str:
    """The page origins the hub serves the console from (console.service, :80): its names and its access-point
    address. gs refuses a browser socket from any other page (GS_CONSOLE_ORIGINS)."""
    return ",".join(f"http://{h}" for h in (f"{o['hostname']}.local", o["hostname"], o["ap_ip"]))


def _render(rel: str | Path, o: dict[str, str]) -> str:
    """A template (or a file in the repo, by its Path), its default literals
    replaced by the chosen values."""
    text = (TEMPLATES / rel if isinstance(rel, str) else rel).read_text()
    for old, new in (
            ("ssid=commandant", f"ssid={o['ssid']}"),
            ("wpa_passphrase=changeme-commandant", f"wpa_passphrase={o['passphrase']}"),
            ("country_code=US", f"country_code={o['country']}"),
            # The pool is held out of the address replace: run over it, 10.0.0.254
            # made "10.0.0.2540" and dnsmasq refused the whole file.
            ("dhcp-range=192.168.50.10,192.168.50.100,", "dhcp-range=@POOL@,"),
            ("192.168.50.1", o["ap_ip"]),
            ("@POOL@", _dhcp_pool(o["ap_ip"])),
            ("\nGS_MAVLINK=\n", f"\nGS_MAVLINK={o['radio']}\n"),
            ("\nGS_CONSOLE_ORIGINS=\n", f"\nGS_CONSOLE_ORIGINS={console_origins(o)}\n"),
            ("/opt/commandant/", f"{o['repo'].rstrip('/')}/"),
            ("User=commandant", f"User={o['user']}"),
            ("Group=commandant", f"Group={o['user']}"),
            ("address=/commandant/", f"address=/{o['hostname']}/"),
            ("address=/commandant.local/", f"address=/{o['hostname']}.local/"),
            ("interface=wlan0", f"interface={o['iface'] or 'wlan0'}")):
        text = text.replace(old, new)
    return text


def hosts_with_hostname(text: str, hostname: str) -> str:
    """/etc/hosts with its 127.0.1.1 line (Debian's name for the machine itself)
    naming `hostname`, added if there is none."""
    want = f"127.0.1.1\t{hostname}"
    lines = text.splitlines()
    for i, line in enumerate(lines):
        fields = line.split("#")[0].split()
        if fields[:1] == ["127.0.1.1"]:
            if fields[1:] == [hostname]:
                return text
            lines[i] = want
            return "\n".join(lines) + "\n"
    return (text.rstrip("\n") + "\n" if text.strip() else "") + want + "\n"


# --- refusals: checked before anything is changed --------------------------------

def _preflight(o: dict[str, str], force: bool) -> str:
    """Refuse a machine that cannot be this hub, with every problem at once, and
    return the network backend. Then refuse to turn a CONNECTED interface into the
    AP (that drops the connection, and an ssh session on it) unless forced; an
    address that is already the AP's own is a re-run."""
    problems = []
    if os.geteuid() != 0 and not shutil.which("sudo"):
        problems.append("not root, and there is no sudo: run this as root.")
    if not Path("/run/systemd/system").exists():
        problems.append("systemd is not running; the hub's services are systemd units.")
    if o["network"] not in NETWORK_MODES:
        problems.append(f"--network must be one of {', '.join(NETWORK_MODES)}.")
    # What hostnamectl accepts and mDNS can announce as <name>.local.
    if not re.fullmatch(r"[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?", o["hostname"]):
        problems.append(f"--hostname {o['hostname']!r} must be letters, digits and "
                        "inner hyphens, at most 63 characters.")
    hotspot = o["network"] == "hotspot"
    backend = _network_backend()
    if hotspot:     # an existing network has no AP: none of these apply
        problems += _hotspot_problems(o, backend)
    if problems:
        print("Not ready to become a hub:\n" + "\n".join(f"  - {p}" for p in problems),
              file=sys.stderr)
        raise SystemExit(2)
    in_use = [a for a in _iface_addresses(o["iface"]) if a != o["ap_ip"]] if hotspot else []
    if in_use and not force:
        print(f"{o['iface']} is connected right now ({', '.join(in_use)}). Making it "
              "the access point will drop that connection -- and this session, if "
              "you are on it.\nRe-run with --force if that is intended, --iface "
              "to use another interface, or --network existing to stay on the "
              "network it is on.", file=sys.stderr)
        raise SystemExit(2)
    return backend


def _hotspot_problems(o: dict[str, str], backend: str) -> list[str]:
    """What stops this machine running the hub's own access point."""
    problems = []
    wifi = _wifi_ifaces()
    if not o["iface"] and len(wifi) > 1:
        problems.append(f"{len(wifi)} WiFi interfaces here ({', '.join(wifi)}) and none is "
                        "declared: pass --iface for the one that becomes the access point.")
    elif not o["iface"]:
        problems.append("no WiFi interface found (nothing under /sys/class/net/*/phy80211); "
                        "pass --iface if there is one, or --network existing to use the "
                        "network this machine is on.")
    elif o["iface"] not in wifi:    # a typo, a wired interface, an unplugged dongle
        problems.append(f"{o['iface']} is not a WiFi interface here (WiFi: "
                        f"{', '.join(wifi) or 'none'}).")
    try:
        ap = ipaddress.IPv4Address(o["ap_ip"])
        if not ap.is_private or int(ap) & 0xFF in (0, 255):
            raise ValueError
    except ValueError:
        problems.append(f"--ap-ip {o['ap_ip']} must be a private IPv4 host address "
                        "(the hub's own, on a /24), e.g. 192.168.50.1.")
    if not backend:
        problems.append("neither NetworkManager nor dhcpcd manages networking here. "
                        "Install NetworkManager (apt install network-manager) and re-run.")
    # WPA2's limits, caught here and not by nmcli mid-install or hostapd at boot.
    if not 8 <= len(o["passphrase"]) <= 63:
        problems.append(f"the WiFi passphrase must be 8-63 characters (got "
                        f"{len(o['passphrase'])}).")
    if not 1 <= len(o["ssid"].encode()) <= 32:
        problems.append(f"the SSID must be 1-32 bytes (got {len(o['ssid'].encode())}).")
    # hostapd takes the interface and a system dnsmasq the DHCP/DNS ports: either
    # makes NetworkManager's AP fail with nothing said.
    for unit in ("hostapd", "dnsmasq") if backend == NETWORKMANAGER else ():
        if _active(unit):
            problems.append(f"{unit}.service is running and will keep "
                            f"NetworkManager's access point from working. If "
                            f"nothing else needs it: systemctl disable --now {unit}")
    return problems


def _declared_radio(o: dict[str, str]) -> bool:
    """Is the vehicle link declared, by --radio or in an existing gs.env? gs exits
    without one, so an install would leave a hub whose daemon never starts."""
    kept = _env_value(_read(GS_ENV, elevate=True), "GS_MAVLINK")
    if (o["radio"] or kept) not in ("", "auto"):
        return True
    was = (f"{GS_ENV} says GS_MAVLINK={kept}, which gs no longer accepts" if kept
           else "No vehicle link is declared")
    print(f"!! {was}: gs opens the one link it is told and does not search for it.\n"
          "   Re-run with --radio <endpoint>, for example:\n"
          "     --radio serial:/dev/serial/by-id/<the radio>:57600   (ls -l /dev/serial/by-id/)\n"
          "     --radio serial:/dev/serial0:57600                    (a radio on a Pi's UART)\n"
          "     --radio udpin:0.0.0.0:14550                          (SITL, or a HITL bridge on another machine)\n"
          "   `python -m gs --vehicle mavlink` with no --mavlink lists what this machine can see.",
          file=sys.stderr)
    return False


def flight_state(status: dict[str, Any] | None) -> str:
    """Why a gs status says the aircraft is flying, or "" if it does not."""
    if not status:
        return ""
    if status.get("armed"):
        return "armed"
    landed = status.get("landedState")
    return landed if landed in FLYING_LANDED_STATES else ""


def _gs_status(o: dict[str, str]) -> dict[str, Any] | None:
    """The running gs's status, or None if there is none to ask."""
    py = Path(o["repo"]) / "packages/gs/.venv/bin/python"
    if not py.exists():
        return None
    port = _env_value(_read(GS_ENV, elevate=True), "GS_WS_PORT") or WS_PORT
    r = _probe([str(py), "-m", "gs", "--status", "--json", "--ws-port", port], timeout=20)
    for line in reversed(r.stdout.splitlines() if r else []):
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if isinstance(d, dict) and d.get("type") == "status":
            return d
    return None


def _refuse_in_flight(o: dict[str, str], args: Any, verb: str) -> bool:
    """True (and says why) if `verb` would cut the link to an aircraft that is
    flying, or that a running gs will not answer for: unknown is not landed."""
    if getattr(args, "in_flight", False):
        return False
    status = _gs_status(o)
    why = flight_state(status).replace("_", " ")
    if why:
        what = f"The aircraft is {why} (gs says so)."
    elif status is None and _active(SERVICES[0]):
        what = ("Whether the aircraft is flying is unknown: gs.service is running but gave "
                "no answer to `gs --status`.")
    else:
        return False
    print(f"!! {what} `commandant {verb}` stops gs, which drops every console's link and "
          "command; PX4 will count the data link lost.\n   Land and disarm first, or re-run "
          "with --in-flight if this is really intended.", file=sys.stderr)
    return True


# --- install -----------------------------------------------------------------------

def cmd_install(args: Any) -> int:
    """Provision this machine into the hub. Idempotent: `update` re-runs it."""
    saved = _saved(elevate=True)
    flags = _flags(args)
    o = _opts(args, saved)
    if not _declared_radio(o):
        return 2
    backend = _preflight(o, args.force)
    repo, user, hotspot = Path(o["repo"]), o["user"], o["network"] == "hotspot"
    _stage("commandant install")
    print(f"   repo={repo}  AP={o['ap_ip']} ({o['iface']}, {backend})  host={o['hostname']} "
          f"-> http://{o['hostname']}.local/  radio={o['radio']}")
    if not repo.exists():
        print(f"!! {repo} not found — put the Commandant monorepo there first "
              f"(git clone), then re-run.", file=sys.stderr)
        return 3
    if not _install_packages(backend, getattr(args, "skip_packages", False)):
        return 4

    # Only what was ever given explicitly: a saved default would read as a choice
    # next time (a saved "US" would override a country raspi-config set).
    remember = {k: v for k, v in {**saved, **flags}.items() if k in SAVED_KEYS}
    psk = remember.pop("passphrase", "")
    _install_text(json.dumps(remember, indent=2) + "\n", SAVED, "0644")
    if psk:
        _install_text(psk + "\n", SAVED_SECRET, "0600")

    _stage("service user")
    try:
        pwd.getpwnam(user)
    except KeyError:
        _sudo(["useradd", "--system", "--create-home", "--shell", "/usr/sbin/nologin", user])
    _sudo(["usermod", "-aG", "dialout", user])
    _ensure_home(user)

    _stage("hostname + mDNS")
    _sudo(["hostnamectl", "set-hostname", o["hostname"]])
    # hostnamectl leaves /etc/hosts naming the OLD host; with no uplink every sudo
    # then waits on a DNS lookup and says "unable to resolve host".
    hosts = _read("/etc/hosts", elevate=True)
    if (fixed := hosts_with_hostname(hosts, o["hostname"])) != hosts:
        _install_text(fixed, "/etc/hosts", "0644")
    _install_file("avahi/commandant.service", "/etc/avahi/services/commandant.service", "0644", o)
    _sudo(["systemctl", "enable", "--now", "avahi-daemon"])

    if not hotspot:
        _stage("network: joining the existing one (no access point)")
        _remove_ap()
    else:
        _stage(f"access point on {o['iface']} ({backend})")
        if shutil.which("rfkill"):
            _sudo(["rfkill", "unblock", "wlan"], check=False)
        if backend == NETWORKMANAGER:
            _ap_networkmanager(o, set_country="country" in flags or "country" in saved)
        else:
            _ap_hostapd(o)

    _stage("build gs (venv) + console (production)")
    _sudo(["chown", "-R", f"{user}:{user}", str(repo)])
    gs = repo / "packages/gs"
    py = gs / ".venv/bin/python"
    # `venv` over a venv whose python does not run leaves it broken, and gs.service
    # fails at boot. Only Python answers 42: env runs an empty file through sh, 0.
    clear = py.exists() and _as_user(user, [str(py), "-c", "raise SystemExit(42)"],
                                     check=False) != 42
    if clear:
        print("   the gs venv's python does not run; rebuilding it")
    _as_user(user, ["python3", "-m", "venv", *(["--clear"] if clear else []), str(gs / ".venv")])
    # Pinned to what the suites ran (uv.lock, exported). MEASURED 2026-11-11:
    # unpinned, a fresh hub took websockets 17.4 against the tested 17.2.
    pins = gs / "constraints.txt"
    _as_user(user, [str(gs / ".venv/bin/pip"), "install",
                    *(["-c", str(pins)] if pins.exists() else []), "-e", str(gs)])
    _as_user(user, ["npm", "install"], cwd=repo)
    _as_user(user, ["npm", "run", "build", "--workspace", "console"], cwd=repo)

    board = _declared_board(o)
    if board:
        _stage(f"MAVLink router on {board}")
        _install_router(o, repo, board_given="board" in flags)

    _stage("systemd units")
    new_token = _install_gs_env(o, radio_given="radio" in flags or "board" in flags)
    for unit in SERVICES:
        _install_file(f"systemd/{unit}", f"/etc/systemd/system/{unit}", "0644", o)
    _sudo(["systemctl", "daemon-reload"])
    _sudo(["systemctl", "enable", *SERVICES, *([ROUTER_UNIT] if board else [])])

    if hotspot and o["passphrase"] == DEFAULTS["passphrase"]:
        print("\n!! The WiFi passphrase is still the placeholder. Re-run with "
              "--passphrase before taking this to a field.")
    if new_token:
        print(f"\n   COMMAND TOKEN: {new_token}\n   The console asks for it before "
              f"anyone can arm. Shown once; it is kept in {GS_ENV}.")
    elif not _env_value(_read(GS_ENV, elevate=True), "GS_COMMAND_TOKEN"):
        print(f"\n!! No GS_COMMAND_TOKEN in {GS_ENV}: gs refuses to serve the hub's "
              "WiFi without one (anyone on it could arm the aircraft). Set one there and restart gs.")
    print(f"\n== done ==\nReview {GS_ENV} (radio), then: sudo reboot")
    if hotspot:
        print(f"After reboot: join WiFi '{o['ssid']}' and open http://{o['hostname']}.local/")
    else:
        print(f"After reboot: from any device on this machine's network, open "
              f"http://{o['hostname']}.local/ (or its IP). Anyone on that network can "
              "load the console; the command token is what stands between them and "
              "the aircraft.")
    return 0


def _install_packages(backend: str, skip: bool) -> bool:
    """apt where there is apt; elsewhere, say what is needed. A Node already new
    enough is left alone: apt's `nodejs npm` over NodeSource's is a conflict that
    fails the whole install."""
    have_node = (_version("node") or (0,)) >= NODE_MIN
    needed = tuple(pkg for pkg in (*COMMON_PACKAGES, *AP_PACKAGES.get(backend, ()))
                   if not (have_node and pkg in ("nodejs", "npm")))
    if skip:
        print("== packages: skipped (--skip-packages) ==")
    elif not shutil.which("apt-get"):
        print("!! No apt-get here. Install the equivalents of these (Debian names) "
              f"with your package manager, then re-run with --skip-packages:\n   "
              f"{' '.join(needed)}", file=sys.stderr)
        return False
    else:
        _stage("apt packages")
        # Never stops to ask: -y does not cover conffile prompts (install edits
        # /etc/default/hostapd). Through `env`: sudo drops DEBIAN_FRONTEND.
        apt = ["env", "DEBIAN_FRONTEND=noninteractive", "apt-get"]
        _sudo([*apt, "update"])
        # The recommends of python3-pip and npm are a compiler and X11: ~640
        # packages on a bare bookworm. Nothing here builds native code.
        _sudo([*apt, "install", "-y", "--no-install-recommends",
               "-o", "Dpkg::Options::=--force-confdef",
               "-o", "Dpkg::Options::=--force-confold", *needed])
    # Checked here, before the network is touched, not discovered at the build.
    ok = True
    for who, name, binary, need, fix in (
            ("The console", "Node", "node", NODE_MIN, "e.g. NodeSource's nodejs 20"),
            ("gs", "Python", "python3", PYTHON_MIN, "e.g. from the deadsnakes PPA, as python3")):
        have = _version(binary)
        if have is None or have < need:
            print(f"!! {who} needs {name} >= {'.'.join(map(str, need))}; found "
                  f"{'.'.join(map(str, have)) if have else 'none'}. "
                  f"Install a newer one ({fix}) and re-run.", file=sys.stderr)
            ok = False
    return ok


def _ensure_home(user: str) -> None:
    """The build needs a writable home (npm's cache), and useradd only makes one
    for a user it creates: one that already existed without it failed npm, EACCES."""
    home = pwd.getpwnam(user).pw_dir
    if not Path(home).is_dir():
        _sudo(["install", "-d", "-m", "0750", "-o", user, "-g", user, home])


def _declared_board(o: dict[str, str]) -> str:
    """The board's serial device the router opens: --board, else what an earlier
    install wrote to ROUTER_ENV; "" for a hub with no router."""
    return o["board"] or _env_value(_read(ROUTER_ENV, elevate=True), "MAVLINK_BOARD")


def _services() -> tuple[str, ...]:
    """The hub's units: gs and the console, and the router where it is installed."""
    return SERVICES + ((ROUTER_UNIT,) if Path(f"/etc/systemd/system/{ROUTER_UNIT}").exists()
                       else ())


def _install_router(o: dict[str, str], repo: Path, board_given: bool) -> None:
    """mavp2p's pinned release, MAVLINK_BOARD and the unit from the repo's router/
    (its ExecStart is router.sh there, which holds the port table)."""
    unit = repo / "router" / ROUTER_UNIT
    if not unit.exists():
        raise OSError(f"no {unit}: this checkout predates the router (git pull)")
    _install_mavp2p()
    if board_given:
        _install_text(f"MAVLINK_BOARD={o['board']}\n", ROUTER_ENV, "0644")
    _install_text(_render(unit, o), f"/etc/systemd/system/{ROUTER_UNIT}", "0644")


def _mavp2p_version() -> str:
    r = _probe([MAVP2P_BIN, "--version"]) if Path(MAVP2P_BIN).exists() else None
    return r.stdout.strip() if r else ""


def _install_mavp2p() -> None:
    """mavp2p's pinned linux_arm64v8 release into MAVP2P_BIN, and its version
    checked; one that already reports the pinned version is kept."""
    if _mavp2p_version() == MAVP2P_VERSION:
        print(f"   kept {MAVP2P_BIN} ({MAVP2P_VERSION})")
        return
    if os.uname().machine not in ("aarch64", "arm64"):
        raise OSError(f"mavp2p's pinned release is linux_arm64v8, and this machine is "
                      f"{os.uname().machine}: put mavp2p {MAVP2P_VERSION} at {MAVP2P_BIN} "
                      "yourself and re-run")
    print(f"   $ fetch {MAVP2P_URL}")
    with tempfile.TemporaryDirectory() as d:
        with urllib.request.urlopen(MAVP2P_URL, timeout=60) as r, \
                tarfile.open(fileobj=r, mode="r|gz") as tf:
            for member in tf:
                if member.name.lstrip("./") == "mavp2p" and member.isfile():
                    (Path(d) / "mavp2p").write_bytes(tf.extractfile(member).read())
                    break
        if not (Path(d) / "mavp2p").exists():
            raise OSError(f"no mavp2p binary in {MAVP2P_URL}")
        _sudo(["install", "-m", "0755", str(Path(d) / "mavp2p"), MAVP2P_BIN])
    said = _mavp2p_version()
    if said != MAVP2P_VERSION:
        raise OSError(f"{MAVP2P_BIN} reports {said or 'no version'}, not {MAVP2P_VERSION}")
    print(f"   installed {MAVP2P_BIN} ({said})")


def _install_gs_env(o: dict[str, str], radio_given: bool) -> str:
    """Write gs.env once, 0600 (it holds the command token and the relay's); after
    that it is the operator's file, and --radio changes only its own line. The
    first write generates the command token and returns it, to be shown once."""
    if not Path(GS_ENV).exists():
        token = secrets.token_urlsafe(12)
        _install_text(_render("gs.env", o).replace("GS_COMMAND_TOKEN=\n",
                                                   f"GS_COMMAND_TOKEN={token}\n"), GS_ENV, "0600")
        return token
    current = _read(GS_ENV, elevate=True)
    lines = current.splitlines()
    # gs exits without GS_VEHICLE; a hub's is the autopilot on its declared radio,
    # so a file from before the setting existed gains that one line.
    added = not _env_value(current, "GS_VEHICLE")
    if added:
        lines.append("GS_VEHICLE=mavlink")
        print(f"   added GS_VEHICLE=mavlink to {GS_ENV}: gs must be told what the vehicle "
              "is, and this hub's is the autopilot on its declared radio")
    # gs refuses a browser socket from a page it was not told about: a file from before the setting existed
    # gains the hub's own origins, said once.
    if not _env_value(current, "GS_CONSOLE_ORIGINS"):
        lines = [l for l in lines if not l.startswith("GS_CONSOLE_ORIGINS=")] + [f"GS_CONSOLE_ORIGINS={console_origins(o)}"]
        print(f"   added GS_CONSOLE_ORIGINS={console_origins(o)} to {GS_ENV}: gs refuses a console page "
              "served from anywhere else")
        added = True
    if radio_given:
        if not any(l.startswith("GS_MAVLINK=") for l in lines):
            lines.append("GS_MAVLINK=")     # deleted or commented out: --radio still lands
        lines = [f"GS_MAVLINK={o['radio']}" if l.startswith("GS_MAVLINK=") else l for l in lines]
    if radio_given or added:
        _install_text("\n".join(lines) + "\n", GS_ENV, "0600")
    else:
        _sudo(["chmod", "0600", GS_ENV], check=False, quiet=True)   # older installs: 0644
        print(f"   kept {GS_ENV} (--radio to change the radio)")
    return ""


# --- the access point ----------------------------------------------------------------

def _ap_networkmanager(o: dict[str, str], set_country: bool = True) -> None:
    """The AP as one NetworkManager connection; `ipv4.method shared` makes it run
    DHCP and DNS for the clients. An existing connection is MODIFIED, never deleted
    and re-added: `update` runs over this very AP, and a delete drops the session
    running it mid-install. Settings apply at the reboot install asks for."""
    _sudo(["nmcli", "device", "set", o["iface"], "managed", "yes"], check=False)
    verb = (["modify", NM_CONNECTION] if _nm_has_connection()
            else ["add", "type", "wifi", "con-name", NM_CONNECTION])
    _sudo(["nmcli", "connection", *verb,
           "connection.interface-name", o["iface"], "connection.autoconnect", "yes",
           # Above a client profile for the same interface (Raspberry Pi Imager's
           # "preconfigured"), or NetworkManager may join that at boot instead.
           "connection.autoconnect-priority", "100",
           "802-11-wireless.ssid", o["ssid"], "802-11-wireless.mode", "ap",
           # 2.4 GHz, channel 7, as the hostapd template: phones at range in a field.
           "802-11-wireless.band", "bg", "802-11-wireless.channel", "7",
           "ipv4.method", "shared", "ipv4.addresses", f"{o['ap_ip']}/24",
           "ipv6.method", "disabled",
           "wifi-sec.key-mgmt", "wpa-psk", "wifi-sec.psk", o["passphrase"],
           "wifi-sec.proto", "rsn", "wifi-sec.pairwise", "ccmp", "wifi-sec.group", "ccmp"],
          label=f"nmcli connection {verb[0]} {NM_CONNECTION} (ssid={o['ssid']}, "
                f"{o['ap_ip']}/24 shared, WPA2)")
    # The bare-hostname fallback, for the dnsmasq that NetworkManager runs.
    _install_file("nm-dnsmasq-shared.conf", AP_FILES[2], "0644", o)
    # NetworkManager has no country setting. Only when asked, or when the machine
    # has none: a Pi that raspi-config set to GB must not be quietly moved to US.
    regdom = "" if set_country else _system_regdom()
    if regdom:
        print(f"   regulatory domain left at {regdom} (--country to change)")
        return
    _install_text(f"options cfg80211 ieee80211_regdom={o['country']}\n",
                  "/etc/modprobe.d/commandant-regdom.conf", "0644")
    if shutil.which("iw"):
        _sudo(["iw", "reg", "set", o["country"]], check=False)


def _ap_hostapd(o: dict[str, str]) -> None:
    """The AP where dhcpcd owns networking: a static IP on the interface, hostapd
    for the radio, dnsmasq for DHCP."""
    if _has_dhcpcd_block():
        print("   dhcpcd static IP already present")
    else:
        block = (f"\n# commandant-hub\ninterface {o['iface']}\n"
                 f"static ip_address={o['ap_ip']}/24\nnohook wpa_supplicant\n")
        _sudo(["tee", "-a", "/etc/dhcpcd.conf"], input=block.encode(),
              stdout=subprocess.DEVNULL)
    _install_file("hostapd.conf", AP_FILES[0], "0600", o)     # 0600: the passphrase
    _sudo(["sed", "-i", 's|^#\\?DAEMON_CONF=.*|DAEMON_CONF="/etc/hostapd/hostapd.conf"|',
           "/etc/default/hostapd"], check=False)
    _install_file("dnsmasq.conf", AP_FILES[1], "0644", o)
    _sudo(["systemctl", "unmask", "hostapd"])
    _sudo(["systemctl", "enable", "hostapd", "dnsmasq"])
    print(f"   WiFi passphrase is in {AP_FILES[0]}")


def _remove_ap() -> None:
    """Take down the AP an earlier install made (uninstall, or a switch to
    --network existing). By what install left behind, not by which daemon runs
    now: a stopped NetworkManager still has the connection saved."""
    if shutil.which("nmcli"):
        _sudo(["nmcli", "connection", "delete", NM_CONNECTION], check=False)
    if Path(AP_FILES[0]).exists():
        _sudo(["systemctl", "disable", "--now", "hostapd", "dnsmasq"], check=False)
    _sudo(["rm", "-f", *AP_FILES])


# --- the rest of the lifecycle -----------------------------------------------------------

def cmd_update(args: Any) -> int:
    """Pull if the repo is a git checkout, re-run the installer, restart services."""
    o = _opts(args, _saved(elevate=True))   # elevated: the pull must be the saved repo's
    # The radio is checked before the pull too: a hub that fails it must not be
    # left on new code it then refuses to install.
    if _refuse_in_flight(o, args, "update") or not _declared_radio(o):
        return 2
    repo = Path(o["repo"])
    if (repo / ".git").exists() and not args.no_pull:
        _stage("git pull")
        if _as_user(o["user"], ["git", "pull", "--ff-only"], cwd=repo, check=False) != 0:
            print("!! git pull failed (no internet here, or local changes in the "
                  f"repo: `git -C {repo} status`). Nothing was changed. To reinstall "
                  "what is already checked out: commandant update --no-pull",
                  file=sys.stderr)
            return 3
    rc = cmd_install(args)
    if rc == 0:
        _stage("restart services")
        _sudo(["systemctl", "restart", *_services()])
    return rc


def router_copy_note(unit_text: str, repo: Path) -> str:
    """Whether the router.sh the installed unit runs is the repo's own file: "" when it is (or there is no router),
    else a line saying they differ. A copy edited apart from the repo routes ports nobody reads in router.sh."""
    exec_line = next((l for l in unit_text.splitlines() if l.startswith("ExecStart=")), "")
    words = exec_line.removeprefix("ExecStart=").split()
    installed = Path(words[0]) if words else None
    ours = repo / "router" / "router.sh"
    if installed is None or not ours.exists():
        return ""
    try:
        same = installed.read_bytes() == ours.read_bytes()
    except OSError as exc:
        return f"   router.sh: cannot read the installed copy {installed} ({exc.strerror})"
    return "" if same else f"   router.sh: the router runs {installed}, which differs from {ours}"


def cmd_status(args: Any) -> int:
    """What is running, and where to look next. Read-only; nonzero if anything is down."""
    o = _opts(args)
    existing = o["network"] == "existing"
    # hostapd and dnsmasq are this hub's only where dhcpcd owns its networking.
    ap_units = (() if existing
                else ("NetworkManager",) if _network_backend() == NETWORKMANAGER
                else ("hostapd", "dnsmasq"))
    print("== commandant hub ==")
    worst = 0
    for unit in (*_services(), *ap_units, "avahi-daemon"):
        active, enabled = _unit_state(unit)
        if unit in _services():
            flag = "" if active == "active" else "   <-- not running"
            print(f"   {unit:18s} {active:10s} ({enabled}){flag}")
        else:
            print(f"   {unit:18s} {active}")
        if active not in ("active", "no systemd"):
            worst = 1
    if existing:
        print(f"\n   on an existing network: http://{o['hostname']}.local/ from any device on it")
    else:
        addrs = ", ".join(_iface_addresses(o["iface"])) or "no address — the AP is not up"
        print(f"\n   {o['iface']:7s} {addrs}" if o["iface"]
              else "\n   no WiFi interface declared (--iface) or found")
        print(f"   expect  {o['ap_ip']}/24, and http://{o['hostname']}.local/")
    unit = Path(f"/etc/systemd/system/{ROUTER_UNIT}")
    note = router_copy_note(unit.read_text(), Path(o["repo"])) if unit.exists() else ""
    if note:
        print("\n" + note)
    # gs's own view is pointed at, not duplicated: one source for that answer.
    print(f"\n   the daemon's own view:  {o['repo']}/packages/gs/.venv/bin/python -m gs --status"
          "\n   recent logs:            commandant logs")
    return worst


def cmd_up(args: Any) -> int:
    """Start the hub's services (the AP and mDNS are left to systemd at boot)."""
    _stage("start services")
    _sudo(["systemctl", "start", *_services()])
    return cmd_status(args)


def cmd_down(args: Any) -> int:
    """Stop the services. The AP stays up, so a hub you are standing next to does
    not drop its WiFi out from under your laptop."""
    if _refuse_in_flight(_opts(args), args, "down"):
        return 2
    _stage("stop services")
    _sudo(["systemctl", "stop", *_services()])
    return cmd_status(args)


def cmd_logs(args: Any) -> int:
    """Both services' journals together: the only view where a console error and
    the daemon's reaction to it appear in order."""
    return _sudo(["journalctl", *(a for u in _services() for a in ("-u", u)), "-n", str(args.lines),
                  *(["-f"] if args.follow else [])], check=False)


def cmd_uninstall(args: Any) -> int:
    """Remove what install added, and nothing else: the repo and the service
    user's home stay. The AP config goes, so nothing is left broadcasting."""
    o = _opts(args)
    if not args.yes:
        print("This stops and removes the commandant services, the WiFi access "
              "point, the mDNS record and the saved install settings.\n"
              f"The repo at {o['repo']} is NOT touched.\n"
              "Re-run with --yes to proceed.", file=sys.stderr)
        return 2
    if _refuse_in_flight(o, args, "uninstall"):
        return 2
    _stage("stopping services")
    _sudo(["systemctl", "disable", "--now", *SERVICES, ROUTER_UNIT], check=False)
    _stage("removing the access point")
    _remove_ap()
    _stage("removing files")
    _sudo(["rm", "-f", *(f"/etc/systemd/system/{u}" for u in (*SERVICES, ROUTER_UNIT)),
           ROUTER_ENV, MAVP2P_BIN,
           "/etc/avahi/services/commandant.service",
           "/etc/modprobe.d/commandant-regdom.conf", SAVED, SAVED_SECRET])
    _sudo(["systemctl", "daemon-reload"], check=False)
    print("\n== done ==")
    if _has_dhcpcd_block():
        print("The static-IP block in /etc/dhcpcd.conf is marked `# commandant-hub` "
              "and was left in place; remove it by hand if you want the interface "
              "back on DHCP.")
    return 0

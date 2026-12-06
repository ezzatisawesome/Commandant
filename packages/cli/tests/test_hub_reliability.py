"""Installer faults, each failing on the code before its fix. `m` is the fake
machine in conftest.py."""

from __future__ import annotations

import json
import re
import subprocess
import tomllib
from pathlib import Path

import pytest

from commandant_cli import hub
from commandant_cli import main as cli_main

GS = Path(__file__).resolve().parents[2] / "gs"
RADIO = ["--radio", "udpin:0.0.0.0:14550"]


# --- what a fresh hub installs ---------------------------------------------------

def test_gs_constraints_are_the_lockfile():
    """MEASURED: an unpinned `pip install -e packages/gs` took websockets 17.4
    while the suites ran 17.2. The constraints must say what uv.lock says."""
    lock = tomllib.loads((GS / "uv.lock").read_text())
    locked = {p["name"]: p["version"] for p in lock["package"] if p["name"] != "gs"
              and "source" in p and "editable" not in p["source"]}
    pins = dict(m.groups() for line in (GS / "constraints.txt").read_text().splitlines()
                if (m := re.fullmatch(r"([A-Za-z0-9_.-]+)==(\S+)", line.strip())))
    pins = {name.lower(): version for name, version in pins.items()}
    assert {"pymavlink", "pyserial", "websockets"} <= set(pins)
    for name, version in pins.items():
        assert locked.get(name) == version, (
            f"{name}: constraints {version}, uv.lock {locked.get(name)} -- regenerate "
            "with `uv export --frozen --no-hashes --no-dev --no-emit-project`")


def test_install_pins_gs_to_the_constraints(m):
    pins = m.repo / "packages/gs/constraints.txt"
    pins.parent.mkdir(parents=True)
    pins.write_text("websockets==17.2\n")
    m.install()
    pip = next(c for c in m.built if "pip" in c[0] and "install" in c)
    assert pip[pip.index("-c") + 1] == str(pins)


# --- /etc/hosts ---------------------------------------------------------------------

PI_HOSTS = ("127.0.0.1\tlocalhost\n::1\t\tlocalhost ip6-localhost ip6-loopback\n"
            "ff02::1\t\tip6-allnodes\n\n127.0.1.1\t\traspberrypi\n")


def test_hosts_names_the_new_hostname():
    """hostnamectl leaves Pi OS's `127.0.1.1 raspberrypi`; the new name then
    goes to DNS, which in a field with no uplink cannot answer."""
    out = hub.hosts_with_hostname(PI_HOSTS, "commandant")
    assert "raspberrypi" not in out
    assert "127.0.1.1\tcommandant" in out.splitlines()
    assert out.count("127.0.1.1") == 1 and "localhost ip6-localhost" in out
    assert hub.hosts_with_hostname(out, "commandant") == out, "rewrote a file already right"


@pytest.mark.parametrize("before, after", [
    ("127.0.0.1 localhost\n", "127.0.0.1 localhost\n127.0.1.1\thub\n"),
    ("", "127.0.1.1\thub\n"),
    ("#127.0.1.1 old\n", "#127.0.1.1 old\n127.0.1.1\thub\n"),   # a comment is not the name
])
def test_hosts_without_the_line_gains_it(before, after):
    assert hub.hosts_with_hostname(before, "hub") == after


# --- not while it flies ---------------------------------------------------------------

@pytest.mark.parametrize("status, flying", [
    (None, ""),
    ({"armed": False, "landedState": "on_ground"}, ""),
    ({"armed": None, "landedState": None}, ""),
    ({"armed": True}, "armed"),
    ({"armed": False, "landedState": "in_air"}, "in_air"),  # disarmed in the air: a glide
])
def test_flight_state_reads_armed_and_landed_state(status, flying):
    assert hub.flight_state(status) == flying


@pytest.mark.parametrize("argv", [["update", "--no-pull"], ["down"], ["uninstall", "--yes"]])
def test_update_down_uninstall_refuse_while_flying(m, capsys, argv):
    """Each stops or restarts gs: the operator's link and command, mid-flight."""
    m.idle({"type": "status", "armed": True})
    assert cli_main.main(argv) == 2
    assert m.calls == []
    assert "aircraft is armed" in capsys.readouterr().err


@pytest.mark.parametrize("argv", [["update", "--no-pull"], ["down"], ["uninstall", "--yes"]])
def test_a_running_gs_that_does_not_answer_is_not_taken_for_landed(m, capsys, argv):
    """No status meant "nothing to protect", so a gs that was running but wedged
    or slow to answer was stopped mid-flight without a word. Unknown is refused."""
    m.idle(None)
    m.patch(_active=lambda unit: unit == "gs.service")
    assert cli_main.main(argv) == 2
    assert m.calls == []
    assert "unknown" in capsys.readouterr().err
    assert cli_main.main([*argv, "--in-flight"]) == 0 and m.calls


def test_in_flight_flag_overrides_and_no_gs_means_proceed(m):
    m.idle({"type": "status", "armed": True})
    assert cli_main.main(["down", "--in-flight"]) == 0
    assert m.calls[-1][:2] == ["systemctl", "stop"]
    m.idle(None)        # gs not running: nothing to protect, so no refusal
    assert cli_main.main(["update", "--no-pull"]) == 0
    assert ["install"] in m.calls


def test_gs_status_reads_the_json_line_past_other_output(m):
    py = m.repo / "packages/gs/.venv/bin/python"
    py.parent.mkdir(parents=True)
    py.write_text("")
    m.stdout = '2026 gs 0.1.0\n{"type": "status", "armed": true}\n'
    m.gs_env.write_text("GS_WS_PORT=8791\n")
    assert hub._gs_status({"repo": str(m.repo)}) == {"type": "status", "armed": True}
    assert m.calls[-1][-4:] == ["--status", "--json", "--ws-port", "8791"]


def test_update_with_no_uplink_says_what_to_do(m, capsys):
    """In a field with no internet the pull fails; that was a traceback."""
    (m.repo / ".git").mkdir()
    m.idle()
    m.patch(_as_user=lambda u, cmd, **k: m.calls.append(cmd) or 1)
    assert cli_main.main(["update", "--repo", str(m.repo)]) == 3
    assert ["install"] not in m.calls
    assert "--no-pull" in capsys.readouterr().err


# --- joining an existing network (a HITL bench, a Starlink router) -------------------

def _bench(m, argv, *, has_ap=False, rc=0, **kw):
    """Install on a machine with no WiFi at all and a wired network up."""
    exists = hub.Path.exists
    m.which(True)
    m.patch(_wifi_ifaces=lambda: [], _network_backend=lambda: hub.NETWORKMANAGER,
            _nm_has_connection=lambda: has_ap)
    answers = {hub.AP_FILES[0]: has_ap, "/run/systemd/system": True}
    m.mp.setattr(hub.Path, "exists", lambda self: answers.get(str(self), exists(self)))
    return m.install([*RADIO, *argv], preflight=True, rc=rc, **kw)


def test_existing_network_needs_no_wifi_and_builds_no_hotspot(m, capsys):
    """A HITL bench is on the lab network, often wired, and must stay on it: the
    hotspot path refused a machine with no WiFi, and took over one that had it."""
    written = _bench(m, ["--network", "existing"])
    assert m.ap == {}
    assert json.loads(written[hub.SAVED][0])["network"] == "existing"
    out = capsys.readouterr().out
    assert "join WiFi" not in out and "this machine's network" in out
    assert "placeholder" not in out


def test_hotspot_mode_still_refuses_a_machine_with_no_wifi(m):
    with pytest.raises(SystemExit):
        _bench(m, [])


def test_switching_to_existing_takes_the_old_hotspot_down(m):
    """Left up, a one-radio Pi would keep broadcasting and never join."""
    _bench(m, ["--network", "existing"], has_ap=True)
    assert ["nmcli", "connection", "delete", hub.NM_CONNECTION] in m.calls
    assert ["systemctl", "disable", "--now", "hostapd", "dnsmasq"] in m.calls
    assert ["rm", "-f", *hub.AP_FILES] in m.calls


def test_existing_is_remembered_by_update(m):
    _bench(m, [], saved={"network": "existing"})
    assert m.ap == {}


def test_status_on_an_existing_network_checks_no_hotspot(m, capsys):
    m.patch(_saved=lambda elevate=False: {"network": "existing"},
            _unit_state=lambda u: ("active", "enabled"))
    assert cli_main.main(["status"]) == 0
    out = capsys.readouterr().out
    assert "hostapd" not in out and "NetworkManager" not in out
    assert "existing network" in out


# --- a step that fails is named, and nothing is left half-said ----------------------

@pytest.mark.parametrize("argv, fails, step", [
    (["up"], "start", "start services"),
    (["uninstall", "--yes"], "rm", "removing the access point"),
    (["install", *RADIO], "hostnamectl", "hostname + mDNS"),
    (["install", *RADIO, "--passphrase", "s3cret-pass"], "nmcli", "access point on wlp2s0"),
])
def test_a_failed_step_is_named_with_where_it_stopped(m, tmp_path, capsys, argv, fails, step):
    """check=True raised CalledProcessError out of main: the operator got a
    traceback, with the WiFi passphrase in it when the step was nmcli, and no
    word on what was and was not done. And uninstall's `rm` was unchecked."""
    m.ready(tmp_path)
    m.which(True)
    m.patch(_install_packages=lambda b, skip: True, _ensure_home=lambda user: None,
            _saved=lambda elevate=False: {}, _unit_state=lambda u: ("active", "enabled"))
    m.rc = lambda cmd: 1 if fails in cmd and "is-active" not in cmd else 0
    if argv[0] == "install":
        argv = [*argv, "--repo", str(m.repo)]
    assert cli_main.main(argv) == 5
    err = capsys.readouterr().err
    assert f'stopped in step "{step}' in err and "exited 1" in err and fails in err
    assert "s3cret-pass" not in err and "safe to repeat" in err
    after = [c for c in m.calls[[fails in c for c in m.calls].index(True) + 1:]]
    assert not any(c[0] in ("npm", "systemctl", "runuser") for c in after), "carried on past it"


def test_a_failed_write_leaves_no_secret_in_tmp(m):
    """The file being installed goes through a temp file, which was removed only
    on success: a failed `install` left the WiFi passphrase or the command token
    behind in /tmp."""
    m.rc = lambda cmd: 1
    with pytest.raises(subprocess.CalledProcessError):
        hub._install_text("s3cret-pass\n", hub.SAVED_SECRET, "0600")
    tmp = m.calls[-1][-2]
    assert tmp.endswith(".tmp") and not Path(tmp).exists()


def test_the_dhcpcd_static_ip_is_written_or_the_install_stops(m):
    """The block was piped to `tee -a` through a Popen nobody checked: a failed
    append left hostapd up on an interface with no address, and install said done."""
    m.patch(_has_dhcpcd_block=lambda: False, _install_text=lambda *a: None)
    m.rc = lambda cmd: 1 if "tee" in cmd else 0
    with pytest.raises(subprocess.CalledProcessError):
        hub._ap_hostapd(dict(hub.DEFAULTS, iface="wlan0"))
    assert m.calls == [["tee", "-a", "/etc/dhcpcd.conf"]], "carried on to hostapd"
    assert b"static ip_address=192.168.50.1/24" in m.kw[0]["input"]


def test_radio_flag_lands_in_a_gs_env_that_has_no_radio_line(m):
    """--radio rewrote the GS_MAVLINK= line and only that: with the line deleted
    or commented out, install passed its radio check on the flag, wrote nothing,
    and left a gs.service that starts with an empty --mavlink for ever."""
    edited = "#GS_MAVLINK=serial:/dev/ttyUSB0:57600\nGS_VEHICLE=mavlink\nGS_COMMAND_TOKEN=k\nGS_CONSOLE_ORIGINS=http://x\n"
    text, mode = m.install(RADIO, gs_env=edited)[str(m.gs_env)]
    assert text == edited + "GS_MAVLINK=udpin:0.0.0.0:14550\n" and mode == "0600"


def test_a_tool_that_hangs_cannot_hang_status(m, capsys):
    """Every question asked of the machine (systemctl, ip, nmcli, iw, --version)
    ran with no timeout, so one wedged tool hung `status` or the install for ever.
    A unit that gives no answer is reported as that, and counts as down."""
    m.which(True)
    m.rc = lambda cmd: subprocess.TimeoutExpired(cmd, 10)
    m.patch(_saved=lambda elevate=False: {"iface": "wlan0"})
    assert cli_main.main(["status"]) == 1
    assert "no answer" in capsys.readouterr().out
    assert hub._version("node") is None and not hub._nm_has_connection()
    assert hub._system_regdom() == "" and hub._iface_addresses("wlan0") == []
    assert m.calls and all(kw.get("timeout") for kw in m.kw)

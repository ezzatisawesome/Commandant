"""The hub installer's logic, as far as it can be checked off the hub: what is
decided before any command is issued, and the argv of every command that is.
`m` is the fake machine in conftest.py."""

from __future__ import annotations

import json
import os
import pwd
import tomllib
from pathlib import Path
from types import SimpleNamespace

import pytest

from commandant_cli import hub
from commandant_cli import main as cli_main

RADIO = ["--radio", "udpin:0.0.0.0:14550"]
VENV_CHECK = ["-c", "raise SystemExit(42)"]


def _o(**kw):
    return {**hub.DEFAULTS, "iface": "wlp2s0", **kw}


def _args(**kw):
    return SimpleNamespace(**kw)


# --- who a command runs as --------------------------------------------------------

@pytest.mark.parametrize("uid, invoker, prefix", [
    # As `pi` with sudo, the documented flow: the build ran as the INVOKER, just
    # after chown had handed the repo to the service user. -H: npm needs HOME.
    (1000, "pi", ["sudo", "-u", "commandant", "-H"]),
    # Root drops to the service user without sudo: a Debian server may have none.
    (0, "root", ["runuser", "-u", "commandant", "--", "env", "HOME=/home/commandant"]),
    (1000, "commandant", []),
])
def test_as_user_runs_as_the_service_user_not_the_invoker(m, monkeypatch, uid, invoker, prefix):
    m.user(uid, invoker)
    monkeypatch.setattr(pwd, "getpwnam", lambda u: SimpleNamespace(pw_dir=f"/home/{u}"))
    hub._as_user("commandant", ["npm", "install"])
    assert m.calls == [[*prefix, "npm", "install"]]


def test_sudo_prefixes_only_when_not_root(m):
    m.user(1000, "pi")
    hub._sudo(["systemctl", "daemon-reload"])
    assert m.calls[-1] == ["sudo", "systemctl", "daemon-reload"]
    m.user(0, "root")
    hub._sudo(["systemctl", "daemon-reload"])
    assert m.calls[-1] == ["systemctl", "daemon-reload"]


def test_as_user_can_report_failure_instead_of_raising(m):
    m.user(1000, "commandant")
    m.rc = lambda cmd: 3
    assert hub._as_user("commandant", ["false"], check=False) == 3
    m.rc = lambda cmd: OSError(8, "Exec format error")
    assert hub._as_user("commandant", ["/broken/python"], check=False) == 126
    with pytest.raises(OSError):
        hub._as_user("commandant", ["/broken/python"])


# --- templates ----------------------------------------------------------------------

def test_render_substitutes_every_default_it_claims_to():
    """A default that stops appearing in a template silently stops being
    configurable: the flag is accepted and ignored."""
    subs = _o(ssid="fieldnet", passphrase="s3cret-pass", country="GB", ap_ip="10.9.8.1",
              radio="serial:/dev/ttyUSB0:115200")
    out = hub._render("hostapd.conf", subs)
    assert "ssid=fieldnet" in out and "wpa_passphrase=s3cret-pass" in out
    assert "country_code=GB" in out
    assert "changeme-commandant" not in out, "the default passphrase survived"
    assert "interface=wlp2s0" in out and "wlan0" not in out
    dns = hub._render("dnsmasq.conf", subs)
    assert "10.9.8.1" in dns and "192.168.50.1" not in dns
    assert "interface=wlp2s0" in dns and "wlan0" not in dns
    nm = hub._render("nm-dnsmasq-shared.conf", subs)
    assert "10.9.8.1" in nm and "192.168.50.1" not in nm
    assert "serial:/dev/ttyUSB0:115200" in hub._render("gs.env", subs)


def test_repo_user_and_hostname_reach_every_file_that_names_them():
    """All three were accepted and ignored: `--repo /srv/cmdt` built there while
    the units ran /opt/commandant as a user install never created."""
    subs = dict(hub.DEFAULTS, repo="/srv/cmdt/", user="hub", hostname="fieldhub", iface="wlan0")
    for unit in hub.SERVICES:
        out = hub._render(f"systemd/{unit}", subs)
        assert "/opt/commandant" not in out, unit
        assert "/srv/cmdt/packages/" in out, unit
        assert "User=hub" in out and "User=commandant" not in out, unit
    assert "Group=hub" in hub._render("systemd/console.service", subs)
    assert "Group=dialout" in hub._render("systemd/gs.service", subs), "serial access"
    for conf in ("dnsmasq.conf", "nm-dnsmasq-shared.conf"):
        out = hub._render(conf, subs)
        assert "address=/fieldhub/" in out and "address=/fieldhub.local/" in out
        assert "address=/commandant" not in out


@pytest.mark.parametrize("ap_ip, pool", [
    ("192.168.50.1", "192.168.50.10,192.168.50.100"),
    ("10.0.0.254", "10.0.0.10,10.0.0.100"),
    ("192.168.50.50", "192.168.50.110,192.168.50.200"),
])
def test_the_dhcp_pool_follows_any_ap_address(ap_ip, pool):
    """The pool was the AP address text-replaced inside "192.168.50.10":
    10.0.0.254 made "10.0.0.2540" and dnsmasq refused the whole file."""
    out = hub._render("dnsmasq.conf", dict(hub.DEFAULTS, ap_ip=ap_ip, iface="wlan0"))
    line = next(l for l in out.splitlines() if l.startswith("dhcp-range="))
    assert line == f"dhcp-range={pool},255.255.255.0,12h"
    assert f"dhcp-option=3,{ap_ip}" in out


def test_templates_referenced_by_install_all_exist():
    """A missing template is a mid-install crash, after the networking changes."""
    for rel in ("hostapd.conf", "dnsmasq.conf", "nm-dnsmasq-shared.conf", "gs.env",
                "avahi/commandant.service", "systemd/gs.service", "systemd/console.service"):
        assert (hub.TEMPLATES / rel).exists(), f"missing template: {rel}"


def _unit(rel: str) -> str:
    return (hub.TEMPLATES / "systemd" / rel).read_text()


def _gs_env_template() -> str:
    return (hub.TEMPLATES / "gs.env").read_text()


@pytest.mark.parametrize("rel", ["gs.service", "console.service"])
def test_restart_always_actually_means_always(rel):
    """systemd's default start limit is 5 starts per 10 s and RestartSec=2 hits
    exactly that: a unit that crash-loops for ten seconds at boot enters `failed`
    and STAYS there until somebody ssh's in."""
    u = _unit(rel)
    assert "Restart=always" in u
    # It has to be in [Unit]; systemd ignores it under [Service].
    assert "StartLimitIntervalSec=0" in u.split("[Service]")[0]


def test_gs_unit_restarts_a_hung_daemon_too():
    """Restart=always sees a crash, not a hang: gs pings the watchdog only while
    its loops turn, so the unit must set one."""
    service = _unit("gs.service").split("[Service]")[1]
    line = next(ln for ln in service.splitlines() if ln.startswith("WatchdogSec="))
    assert 0 < int(line.split("=")[1]) < 60
    # NotifyAccess defaults to `main`: ExecStart must BE gs, not a shell that runs it.
    assert "ExecStart=/opt/commandant/packages/gs/.venv/bin/python -m gs" in service
    assert "NotifyAccess=none" not in service


def test_gs_unit_names_no_device_and_keeps_dialout():
    """/dev/serial0 exists only on a Pi, and gs retries the declared endpoint
    until it appears, so the unit orders on no device."""
    u = _unit("gs.service")
    assert not any("serial0" in l for l in u.splitlines() if not l.startswith("#"))
    assert "Group=dialout" in u
    assert "User=commandant" in u, "the daemon must not run as root"


def test_gs_logs_reach_the_journal_as_they_happen():
    """Block-buffered stdout kept gs's lines out of `commandant logs`."""
    assert "Environment=PYTHONUNBUFFERED=1" in _unit("gs.service")


def test_console_unit_binds_80_without_running_as_root():
    u = _unit("console.service")
    assert "User=commandant" in u
    assert "AmbientCapabilities=CAP_NET_BIND_SERVICE" in u
    assert "-p 80" in u


def test_the_radio_has_no_default_and_the_template_names_none():
    """gs opens the link it is told, so neither the template nor DEFAULTS may
    carry an endpoint (or `auto`): install writes the one --radio declared."""
    env = _gs_env_template()
    assert "\nGS_MAVLINK=\n" in env and hub.DEFAULTS["radio"] == ""
    assert hub._env_value(env, "GS_WS_PORT")
    env = hub._render("gs.env", dict(hub.DEFAULTS, radio="serial:/dev/ttyUSB0:57600"))
    assert "\nGS_MAVLINK=serial:/dev/ttyUSB0:57600\n" in env


def test_the_flight_log_has_somewhere_to_go_without_a_provisioning_step():
    """gs.service passes --log-dir ${GS_LOG_DIR} unquoted: unset, argparse gets a
    bare flag and the daemon will not start. StateDirectory creates it."""
    log_dir = hub._env_value(_gs_env_template(), "GS_LOG_DIR")
    assert log_dir, "GS_LOG_DIR ships empty"
    unit = _unit("gs.service")
    assert "--log-dir ${GS_LOG_DIR}" in unit, "the unit never passes it"
    assert "StateDirectory=commandant" in unit, "nothing creates the directory"
    assert log_dir.startswith("/var/lib/commandant"), f"{log_dir} is not what StateDirectory creates"


# --- preflight: what the installer needs, checked directly ---------------------------

@pytest.mark.parametrize("backend", [hub.NETWORKMANAGER, hub.DHCPCD])
def test_preflight_accepts_any_linux_box_not_only_a_pi(m, tmp_path, backend):
    m.ready(tmp_path, backend=backend)
    assert hub._preflight(_o(), force=False) == backend
    assert hub._preflight(_o(ssid="Field Net 2", hostname="hub-2"), force=False) == backend


def test_preflight_refuses_to_take_over_a_connected_interface(m, tmp_path, capsys):
    """Turning a connected WiFi into an AP drops the connection, and the ssh
    session on a Pi set up over WiFi. Explicit --force is allowed."""
    m.ready(tmp_path, addrs=["10.0.0.23"])
    with pytest.raises(SystemExit) as e:
        hub._preflight(_o(), force=False)
    assert e.value.code == 2
    assert "10.0.0.23" in capsys.readouterr().err
    assert hub._preflight(_o(), force=True) == hub.NETWORKMANAGER


def test_preflight_lets_a_rerun_through(m, tmp_path):
    """The interface already holding the AP's own address is the hub being
    re-installed (`commandant update`), not a connection in use."""
    m.ready(tmp_path, addrs=[hub.DEFAULTS["ap_ip"]])
    assert hub._preflight(_o(), force=False) == hub.NETWORKMANAGER


def test_preflight_reports_every_problem_at_once(m, tmp_path, capsys):
    m.ready(tmp_path, systemd=False, backend="", wifi=())
    with pytest.raises(SystemExit) as e:
        hub._preflight(_o(iface=""), force=True)    # --force does not skip these
    assert e.value.code == 2
    err = capsys.readouterr().err
    assert "systemd" in err and "WiFi interface" in err and "NetworkManager" in err


@pytest.mark.parametrize("setting, value, says", [
    # WPA2's limits: nmcli would fail mid-install, hostapd at boot with nothing said.
    ("passphrase", "short", "8-63 characters"),
    ("passphrase", "x" * 64, "8-63 characters"),
    # A typo, a wired interface or an unplugged dongle: an AP that never comes up.
    ("iface", "eth0", "eth0 is not a WiFi interface"),
    ("iface", "wlp2s9", "wlp2s9 is not a WiFi interface"),
    ("ap_ip", "8.8.8.8", "--ap-ip"),
    ("ap_ip", "192.168.50", "--ap-ip"),
    ("ap_ip", "10.0.0.255", "--ap-ip"),
    ("ap_ip", "nonsense", "--ap-ip"),
    # nmcli refuses a 33-byte SSID; hostnamectl a name with a space.
    ("ssid", "x" * 33, "SSID"),
    ("ssid", "", "SSID"),
    ("hostname", "my hub", "--hostname"),
    ("hostname", "hub_1", "--hostname"),
    ("hostname", "-hub", "--hostname"),
])
def test_preflight_refuses_what_the_tools_would_refuse_later(m, tmp_path, capsys,
                                                             setting, value, says):
    m.ready(tmp_path)
    with pytest.raises(SystemExit):
        hub._preflight(_o(**{setting: value}), force=True)
    assert says in capsys.readouterr().err


@pytest.mark.parametrize("unit", ["hostapd", "dnsmasq"])
def test_preflight_names_a_daemon_that_would_break_the_nm_access_point(m, tmp_path, capsys, unit):
    m.ready(tmp_path, active=(unit,))
    with pytest.raises(SystemExit):
        hub._preflight(_o(), force=True)
    assert f"systemctl disable --now {unit}" in capsys.readouterr().err
    m.ready(tmp_path, backend=hub.DHCPCD, active=(unit,))   # the path that RUNS them
    assert hub._preflight(_o(), force=False) == hub.DHCPCD


def test_wifi_interface_is_detected_whatever_it_is_named(m, tmp_path):
    """wlan0 on a Pi, wlp2s0 elsewhere: detection keys on the nl80211 radio."""
    net = tmp_path / "net"
    for name in ("eth0", "wlp2s0/phy80211", "lo"):
        (net / name).mkdir(parents=True)
    real_path = hub.Path
    m.patch(Path=lambda p, *a: net if p == "/sys/class/net" else real_path(p, *a))
    assert hub._wifi_ifaces() == ["wlp2s0"]


def test_an_explicit_iface_wins_over_detection(m):
    m.patch(_wifi_ifaces=lambda: ["wlan0"])
    assert hub._opts(_args(iface="wlx00c0ca"))["iface"] == "wlx00c0ca"
    assert hub._opts(_args())["iface"] == "wlan0"


def test_with_two_wifi_interfaces_the_access_point_must_be_declared(m, tmp_path, capsys):
    """A hub that stays online has two WiFi interfaces, the AP and the uplink.
    Which is which was guessed (the one with no address, else the first); a wrong
    guess makes the uplink the AP. Now it is refused, naming both, until told."""
    m.ready(tmp_path, wifi=("wlan0", "wlan1"))
    o = hub._opts(_args(), {})
    assert o["iface"] == "", "picked one of two interfaces by itself"
    with pytest.raises(SystemExit):
        hub._preflight(o, force=True)
    err = capsys.readouterr().err
    assert "wlan0, wlan1" in err and "--iface" in err
    # Declared (by flag now, from hub.json on every later run), it is taken.
    assert hub._preflight(hub._opts(_args(iface="wlan1"), {}), force=False)
    assert hub._opts(_args(), {"iface": "wlan1"})["iface"] == "wlan1"


@pytest.mark.parametrize("active, backend", [
    # Pi OS Bookworm ships dhcpcd's config, but NetworkManager owns the network.
    (("NetworkManager", "dhcpcd"), hub.NETWORKMANAGER),
    # Ubuntu 24.04 ships an idle dhcpcd binary: a static IP for it is read by nobody.
    ((), ""),
    (("dhcpcd",), hub.DHCPCD),
])
def test_the_network_backend_is_the_daemon_that_is_running(m, active, backend):
    m.which(True)
    m.patch(_active=lambda unit: unit in active)
    assert hub._network_backend() == backend


# --- packages --------------------------------------------------------------------------

def _versions(m, node=(20, 11), python=(3, 11)):
    m.patch(_version={"node": node, "python3": python}.get)


def test_versions_parse_what_node_and_python_actually_print(m):
    m.which(True)
    for printed, binary, version in (("v20.11.1\n", "node", (20, 11)),
                                     ("Python 3.10.12\n", "python3", (3, 10)),
                                     ("", "node", None)):
        m.stdout = printed
        assert hub._version(binary) == version


@pytest.mark.parametrize("node, python, apt, skip, says", [
    # gs requires 3.11; Ubuntu 22.04 ships 3.10. The venv build is a late step.
    ((20, 11), (3, 10), False, True, "Python >= 3.11"),
    # Bullseye and Ubuntu 22.04 ship Node 12 from apt; Next 15 needs 18.18.
    ((12, 22), (3, 11), True, False, "Node >= 18.18"),
    (None, (3, 11), True, True, "Node >= 18.18"),
])
def test_a_runtime_too_old_stops_before_the_network_changes(m, capsys, node, python, apt,
                                                            skip, says):
    m.which(apt)
    _versions(m, node, python)
    assert hub._install_packages(hub.DHCPCD, skip=skip) is False
    assert says in capsys.readouterr().err


def test_packages_off_apt_say_what_is_needed_instead_of_guessing(m, capsys):
    m.which(False)
    _versions(m)
    assert hub._install_packages(hub.NETWORKMANAGER, skip=False) is False
    err = capsys.readouterr().err
    assert "--skip-packages" in err and "avahi-daemon" in err
    assert m.calls == []
    assert hub._install_packages(hub.NETWORKMANAGER, skip=True) is True


def _apt_install(m, backend, ok=True, **versions) -> list[str]:
    m.which(True)
    _versions(m, **versions)
    assert hub._install_packages(backend, skip=False) is ok
    return next(c for c in m.calls if "install" in c)


def test_a_new_enough_node_is_not_reinstalled_from_apt(m):
    """NodeSource's nodejs plus apt's `npm` is a dependency conflict that fails
    the whole apt-get install."""
    install = _apt_install(m, hub.DHCPCD)
    assert "nodejs" not in install and "npm" not in install
    assert "avahi-daemon" in install


def test_apt_never_stops_to_ask(m):
    """-y does not answer conffile prompts; an `update` that pulls a newer
    hostapd over the edited /etc/default/hostapd would wait forever."""
    m.user(1000, "pi")
    install = _apt_install(m, hub.DHCPCD)
    for c in (c for c in m.calls if "apt-get" in c):
        assert c[:3] == ["sudo", "env", "DEBIAN_FRONTEND=noninteractive"], \
            "sudo would drop it from the environment"
    assert "Dpkg::Options::=--force-confold" in install
    assert "--no-install-recommends" in install, "a compiler and X11 onto the SD card"


def test_networkmanager_path_never_installs_the_dnsmasq_service(m):
    """The full `dnsmasq` package starts a system instance that holds port 53,
    and NetworkManager's own, serving the AP's DHCP, then cannot start."""
    install = _apt_install(m, hub.NETWORKMANAGER, ok=False, node=(12, 22))
    assert "dnsmasq" not in install and "hostapd" not in install
    assert "dnsmasq-base" in install and "nodejs" in install


# --- building the access point -----------------------------------------------------------

def _nm_ap(m, o, *, exists=False, **kw) -> dict[str, str]:
    """Run the NetworkManager AP step; return what it installed, {dest: text}."""
    written = {}
    m.which(False)
    m.patch(_install_text=lambda text, dest, mode: written.update({dest: text}),
            _nm_has_connection=lambda: exists)
    hub._ap_networkmanager(o, **kw)
    return written


def test_networkmanager_ap_is_a_shared_wpa2_access_point(m, capsys):
    _nm_ap(m, _o(passphrase="s3cret-pass", country="GB"))
    add = next(c for c in m.calls if c[:3] == ["nmcli", "connection", "add"])
    assert add[3:7] == ["type", "wifi", "con-name", hub.NM_CONNECTION]
    kv = dict(zip(add[7::2], add[8::2]))
    assert kv["connection.interface-name"] == "wlp2s0"
    assert kv["802-11-wireless.mode"] == "ap"
    assert int(kv["connection.autoconnect-priority"]) > 0, \
        "a saved client network on the same interface could win at boot"
    assert kv["ipv4.method"] == "shared", "nobody would hand clients an address"
    assert kv["ipv4.addresses"] == f"{hub.DEFAULTS['ap_ip']}/24"
    assert kv["wifi-sec.key-mgmt"] == "wpa-psk" and kv["wifi-sec.psk"] == "s3cret-pass"
    out = capsys.readouterr().out
    assert "$ nmcli connection add" in out and "s3cret-pass" not in out, "echoed the passphrase"


def test_a_rerun_never_takes_the_live_access_point_down(m):
    """`update` runs in the field over the hub's own WiFi. Deleting the
    connection to re-add it drops that network, and the session, mid-install."""
    _nm_ap(m, _o(passphrase="s3cret-pass"), exists=True)
    nm = [c for c in m.calls if c[:2] == ["nmcli", "connection"]]
    assert not any(c[2] in ("delete", "down", "up") for c in nm), nm
    mod = next(c for c in nm if c[2] == "modify")
    kv = dict(zip(mod[4::2], mod[5::2]))
    assert mod[3] == hub.NM_CONNECTION
    assert kv["802-11-wireless.mode"] == "ap" and kv["wifi-sec.psk"] == "s3cret-pass"


REGDOM = "/etc/modprobe.d/commandant-regdom.conf"


@pytest.mark.parametrize("country, asked, system, written", [
    ("GB", True, "US", "GB"),     # --country is applied: NetworkManager has no such setting
    ("US", False, "GB", None),    # `US` is a default: a Pi raspi-config set to GB keeps GB
    ("US", False, "", "US"),      # and a machine with no country gets the default
])
def test_the_country_is_set_when_asked_or_when_there_is_none(m, country, asked, system, written):
    m.patch(_system_regdom=lambda: system)
    files = _nm_ap(m, _o(country=country), set_country=asked)
    assert (REGDOM in files) is bool(written)
    assert written is None or f"ieee80211_regdom={written}" in files[REGDOM]


def test_system_regdom_treats_the_world_domain_as_unset(m):
    m.which(True)
    m.stdout = "global\ncountry 00: DFS-UNSET\n\t(2402 - 2472 @ 40), (6, 20)\n"
    assert hub._system_regdom() == ""
    m.stdout = "global\ncountry GB: DFS-ETSI\n"
    assert hub._system_regdom() == "GB"


# --- the rest of the lifecycle ---------------------------------------------------------

def test_every_verb_the_package_description_claims_actually_exists():
    """pyproject's description listed seven verbs when two existed, so `commandant
    status`, typed when the page does not load, was an argparse error."""
    described = tomllib.loads((Path(__file__).parent.parent / "pyproject.toml").read_text())
    claimed = [w.strip() for w in
               described["project"]["description"].split("(")[1].rstrip(")").split("/")]
    assert len(claimed) == 7, claimed
    for verb in claimed:
        with pytest.raises(SystemExit) as e:
            cli_main.main([verb, "--help"])
        assert e.value.code == 0, f"`commandant {verb}` is not a command"


def test_uninstall_refuses_without_an_explicit_yes(m, capsys):
    assert cli_main.main(["uninstall"]) == 2
    err = capsys.readouterr().err
    assert "--yes" in err
    assert "NOT touched" in err, "say what it will not delete"
    assert m.calls == []


def test_uninstall_leaves_the_repo_alone(m):
    """It takes the hub apart; it does not delete work."""
    m.which(True)
    m.patch(_active=lambda unit: False)
    assert cli_main.main(["uninstall", "--yes"]) == 0
    flat = m.flat()
    assert "/opt/commandant" not in flat, "touched the repo"
    assert "gs.service" in flat and "hostapd.conf" in flat
    assert f"connection delete {hub.NM_CONNECTION}" in flat, "left the AP broadcasting"


def test_status_reports_nonzero_when_something_is_not_running(m):
    """So it can be used as a check, not only read."""
    m.patch(_unit_state=lambda u: ("inactive", "enabled"))
    assert cli_main.main(["status"]) == 1
    m.patch(_unit_state=lambda u: ("active", "enabled"))
    assert cli_main.main(["status"]) == 0


def test_down_leaves_the_access_point_up(m):
    """Stopping the services must not drop the WiFi out from under the laptop
    of whoever is standing next to the hub."""
    m.idle()
    assert cli_main.main(["down"]) == 0
    flat = m.flat([c for c in m.calls if "stop" in c])
    assert "gs.service" in flat
    assert "hostapd" not in flat, "stopped the access point"


def test_logs_follows_both_units_together(m):
    """A console error and the daemon's reaction appear in order in one view."""
    cli_main.main(["logs", "-f", "-n", "50"])
    assert m.calls[-1] == ["journalctl", "-u", "gs.service", "-u", "console.service",
                           "-n", "50", "-f"]


# --- install, end to end on the fake -----------------------------------------------------

@pytest.mark.parametrize("gs_env, says", [
    (None, "No vehicle link is declared"),
    ("GS_MAVLINK=\n", "No vehicle link is declared"),
    ("GS_MAVLINK=auto\nGS_WS_PORT=8790\n", "GS_MAVLINK=auto, which gs no longer accepts"),
])
def test_install_refuses_without_a_declared_radio(m, capsys, gs_env, says):
    """gs exits on an empty or `auto` endpoint: an install that left either is a
    hub whose daemon never starts. Refused before anything is changed."""
    assert m.install([], gs_env=gs_env, rc=2) == {}
    err = capsys.readouterr().err
    assert says in err
    assert "does not search for it" in err and "--radio udpin:0.0.0.0:14550" in err


def test_update_keeps_the_passphrase_install_was_given(m):
    """`update` re-runs install with no flags. With no record of what install was
    told, that reset the WiFi passphrase to the published placeholder."""
    written = m.install(["--passphrase", "s3cret-pass", "--ssid", "fieldnet", *RADIO])
    text, mode = written[hub.SAVED]
    assert mode == "0644", "status, run without sudo, must be able to read it"
    saved = json.loads(text)
    assert "passphrase" not in saved, "the WiFi passphrase in a world-readable file"
    assert saved["ssid"] == "fieldnet"
    psk, mode = written[hub.SAVED_SECRET]
    assert mode == "0600" and psk.strip() == "s3cret-pass"
    m.install(saved={**saved, "passphrase": psk.strip()})       # `update`
    assert m.ap["o"]["passphrase"] == "s3cret-pass"
    assert m.ap["o"]["ssid"] == "fieldnet"


def test_only_explicit_settings_are_remembered(m):
    """A saved default would read as a choice next time: a remembered "US" would
    then override the country raspi-config set."""
    saved = json.loads(m.install(["--passphrase", "s3cret-pass", *RADIO])[hub.SAVED][0])
    assert "country" not in saved and "ap_ip" not in saved
    assert m.ap["set_country"] is False
    m.install(saved={"country": "GB"})
    assert m.ap["set_country"] is True and m.ap["o"]["country"] == "GB"


def test_update_leaves_hand_edits_to_gs_env_alone(m, capsys):
    """The relay token and GS_EVENTS_META are set by editing gs.env, and the
    command token is what operators know: re-rendering on update wiped them."""
    written = m.install(gs_env="GS_MAVLINK=udpin:0.0.0.0:14550\nGS_VEHICLE=mavlink\n"
                               "GS_COMMAND_TOKEN=keepme-0123456789\nCOMMANDANT_RELAY_TOKEN=abc\n"
                               "GS_CONSOLE_ORIGINS=http://commandant.local\n")
    assert str(m.gs_env) not in written
    out = capsys.readouterr().out
    assert "COMMAND TOKEN:" not in out and "No GS_COMMAND_TOKEN" not in out


def test_an_older_gs_env_gains_the_vehicle_declaration_and_nothing_else(m, capsys):
    """gs exits without GS_VEHICLE: a gs.env from before it existed gains the one
    line, install says so, and every hand edit stays."""
    edited = ("GS_MAVLINK=serial:/dev/ttyUSB0:57600\nGS_WS_PORT=8790\nCOMMANDANT_RELAY_TOKEN=abc123\n"
              "GS_CONSOLE_ORIGINS=http://commandant.local\n")
    text, mode = m.install(gs_env=edited)[str(m.gs_env)]
    assert text == edited + "GS_VEHICLE=mavlink\n" and mode == "0600"
    assert "added GS_VEHICLE=mavlink" in capsys.readouterr().out


def test_radio_flag_changes_only_its_own_line(m):
    edited = "GS_MAVLINK=auto\nGS_WS_PORT=8790\nCOMMANDANT_RELAY_TOKEN=abc123\nGS_CONSOLE_ORIGINS=http://x\n"
    text, mode = m.install(["--radio", "serial:/dev/ttyUSB0:57600"], gs_env=edited)[str(m.gs_env)]
    assert text == edited.replace("auto", "serial:/dev/ttyUSB0:57600") + "GS_VEHICLE=mavlink\n"
    assert mode == "0600"


def test_a_first_install_renders_gs_env_and_turns_on_the_command_token(m, capsys):
    """No install ever set a token, so on a real hub anyone on the WiFi could arm
    the aircraft. The first write generates one and shows it once."""
    text, mode = m.install()[str(m.gs_env)]
    assert "\nGS_MAVLINK=udpin:0.0.0.0:14550\n" in text and "\nGS_VEHICLE=mavlink\n" in text
    assert mode == "0600", "the command token in a world-readable file"
    token = hub._env_value(text, "GS_COMMAND_TOKEN")
    assert len(token) >= 16, "no token, or a guessable one"
    assert token in capsys.readouterr().out, "generated and never shown"
    again = hub._env_value(m.install()[str(m.gs_env)][0], "GS_COMMAND_TOKEN")
    assert again and again != token, "the same token on every hub"


def test_an_existing_gs_env_without_a_token_is_called_out(m, capsys):
    """Hand-edited files are left alone, so an old one stays tokenless, but not
    silently."""
    m.install(gs_env="GS_MAVLINK=udpin:0.0.0.0:14550\nGS_COMMAND_TOKEN=\n")
    assert "No GS_COMMAND_TOKEN" in capsys.readouterr().out


def test_a_venv_whose_python_does_not_run_is_rebuilt(m):
    """`python3 -m venv` over a broken bin/python left it broken, and gs.service
    failed at boot with Exec format error. Exit 0 proves nothing: env's execvp
    runs an EMPTY file through sh, which exits 0. Only Python answers 42."""
    py = m.repo / "packages/gs/.venv/bin/python"
    py.parent.mkdir(parents=True)
    py.write_text("")
    for health, rebuilt in ((0, True), (42, False)):
        m.install(as_user=lambda cmd: health if cmd[-2:] == VENV_CHECK else 0)
        venv = next(c for c in m.built if c[:3] == ["python3", "-m", "venv"])
        assert ("--clear" in venv) is rebuilt, "kept a broken venv, or rebuilt a healthy one"


def test_update_checks_the_declared_radio_before_it_pulls(m, capsys):
    """The check sat in install, which update runs AFTER `git pull`: a hub with
    no declared radio was moved onto new code and then refused."""
    (m.repo / ".git").mkdir()
    ran, declared_radio = [], hub._declared_radio
    m.idle()
    m.patch(_declared_radio=declared_radio,
            _as_user=lambda user, cmd, **k: ran.append(cmd) or 0,
            cmd_install=lambda args: ran.append("install") or 0)
    m.gs_env.write_text("GS_MAVLINK=auto\n")
    assert cli_main.main(["update", "--repo", str(m.repo)]) == 2
    assert ran == [] and "which gs no longer accepts" in capsys.readouterr().err
    m.gs_env.write_text("GS_MAVLINK=udpin:0.0.0.0:14550\n")
    assert cli_main.main(["update", "--repo", str(m.repo)]) == 0
    assert ran == [["git", "pull", "--ff-only"], "install"]


# --- settings ----------------------------------------------------------------------------

def test_env_value_ignores_comments_and_blanks():
    text = "#GS_COMMAND_TOKEN=commented\nGS_WS_PORT=8790\nGS_COMMAND_TOKEN= abc \n"
    assert hub._env_value(text, "GS_COMMAND_TOKEN") == "abc"
    assert hub._env_value("#GS_COMMAND_TOKEN=x\n", "GS_COMMAND_TOKEN") == ""


def test_saved_settings_layer_under_flags(m):
    m.patch(_wifi_ifaces=lambda: [])
    o = hub._opts(_args(ssid="flagnet"), {"ssid": "savednet", "passphrase": "s3cret-pass"})
    assert o["ssid"] == "flagnet" and o["passphrase"] == "s3cret-pass"
    assert o["country"] == hub.DEFAULTS["country"]


@pytest.fixture
def saved_files(monkeypatch, tmp_path):
    monkeypatch.setattr(hub, "SAVED", str(tmp_path / "hub.json"))
    monkeypatch.setattr(hub, "SAVED_SECRET", str(tmp_path / "hub.psk"))
    return tmp_path / "hub.json", tmp_path / "hub.psk"


@pytest.mark.parametrize("text, saved", [
    (None, {}),
    ("not json", {}),
    ("[1, 2]", {}),
    (json.dumps({"ssid": "x", "radio": "auto", "evil": "1", "user": 5}), {"ssid": "x"}),
])
def test_saved_ignores_junk(saved_files, text, saved):
    if text is not None:
        saved_files[0].write_text(text)
    assert hub._saved() == saved


def test_status_sees_saved_settings_without_the_passphrase(saved_files):
    """`status` runs without sudo and must show the configured AP address; the
    passphrase file it cannot read is simply absent from what it gets."""
    if os.geteuid() == 0:
        pytest.skip("root reads a mode-0 file")
    settings, psk = saved_files
    settings.write_text(json.dumps({"ap_ip": "10.9.8.1"}))
    psk.write_text("s3cret-pass\n")
    psk.chmod(0)
    assert hub._saved() == {"ap_ip": "10.9.8.1"}
    psk.chmod(0o600)
    assert hub._saved()["passphrase"] == "s3cret-pass"


def test_a_service_user_without_a_home_gets_one(m, monkeypatch, tmp_path):
    """The user existed with no home, useradd was skipped, and npm died with
    EACCES at the build, after the network had been reconfigured."""
    home = tmp_path / "home" / "commandant"
    monkeypatch.setattr(pwd, "getpwnam", lambda u: SimpleNamespace(pw_dir=str(home)))
    hub._ensure_home("commandant")
    assert m.calls == [["install", "-d", "-m", "0750", "-o", "commandant",
                        "-g", "commandant", str(home)]]
    home.mkdir(parents=True)
    hub._ensure_home("commandant")
    assert len(m.calls) == 1, "touched a home that was already there"


# --- the MAVLink router (router/ in the repo) ------------------------------------------

ROUTER = Path(__file__).resolve().parents[3] / "router"


def test_the_router_unit_restarts_always_and_renders_like_the_others():
    u = (ROUTER / hub.ROUTER_UNIT).read_text()
    assert "Restart=always" in u and "StartLimitIntervalSec=0" in u.split("[Service]")[0]
    assert f"EnvironmentFile={hub.ROUTER_ENV}" in u, "MAVLINK_BOARD has no home"
    out = hub._render(ROUTER / hub.ROUTER_UNIT, dict(hub.DEFAULTS, repo="/srv/cmdt", user="hub"))
    assert "ExecStart=/srv/cmdt/router/router.sh" in out and "User=hub" in out
    assert "Group=dialout" in out, "serial access"


def test_a_declared_board_installs_the_router_and_points_gs_at_it(m):
    (m.repo / "router").mkdir()
    (m.repo / "router" / hub.ROUTER_UNIT).write_text((ROUTER / hub.ROUTER_UNIT).read_text())
    fetched = []
    m.patch(_install_mavp2p=lambda: fetched.append(1))
    board = "/dev/serial/by-id/usb-Auterion_PX4_FMU_v6X.x_0-if00"
    written = m.install(["--board", board])
    assert written[hub.ROUTER_ENV] == (f"MAVLINK_BOARD={board}\n", "0644")
    unit, _ = written[f"/etc/systemd/system/{hub.ROUTER_UNIT}"]
    assert f"ExecStart={m.repo}/router/router.sh" in unit
    assert f"\nGS_MAVLINK={hub.ROUTER_GS_LINK}\n" in written[str(m.gs_env)][0]
    assert fetched == [1]
    assert any(c[-1] == hub.ROUTER_UNIT and "enable" in c for c in m.calls)


def test_no_board_no_router(m):
    m.patch(_install_mavp2p=lambda: (_ for _ in ()).throw(AssertionError("fetched")))
    written = m.install()
    assert hub.ROUTER_ENV not in written
    assert not any(hub.ROUTER_UNIT in c for c in m.calls)


def test_the_gs_endpoint_is_router_sh_s():
    """The port table is written once, in router.sh: gs's default link must be in it."""
    port = hub.ROUTER_GS_LINK.rsplit(":", 1)[1]
    assert f"udpc:127.0.0.1:{port}" in (ROUTER / "router.sh").read_text()


def test_gs_is_told_the_consoles_own_origins():
    """gs refuses a browser socket from any page it was not told about: the hub's names and its AP address."""
    env = hub._render("gs.env", dict(hub.DEFAULTS, hostname="field1", ap_ip="10.0.0.1"))
    assert hub._env_value(env, "GS_CONSOLE_ORIGINS") == "http://field1.local,http://field1,http://10.0.0.1"


def test_an_existing_gs_env_gains_the_console_origins(m, capsys):
    m.install(gs_env="GS_MAVLINK=udpin:127.0.0.1:14550\nGS_VEHICLE=mavlink\nGS_COMMAND_TOKEN=k\n")
    out = capsys.readouterr().out
    assert "added GS_CONSOLE_ORIGINS=" in out


def test_status_says_when_the_installed_router_sh_differs_from_the_repos(tmp_path):
    repo = tmp_path / "repo"
    (repo / "router").mkdir(parents=True)
    (repo / "router" / "router.sh").write_text("exec mavp2p udpc:127.0.0.1:14550\n")
    assert hub.router_copy_note(f"[Service]\nExecStart={repo}/router/router.sh\n", repo) == ""
    other = tmp_path / "copy.sh"
    other.write_text("exec mavp2p udpc:0.0.0.0:14550\n")
    assert "differs from" in hub.router_copy_note(f"ExecStart={other}\n", repo)
    assert hub.router_copy_note("[Service]\n", repo) == ""

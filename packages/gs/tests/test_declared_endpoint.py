"""The vehicle link is declared, never hunted for (endpoint.py).

`--mavlink auto` used to probe every serial device and take the first that
heartbeat. On 2026-12-03 it opened a Pixhawk's USB port out from under the
simulator bridge that owned it: its "in use" check read /proc, which a Mac does
not have, and counted unknown as free.
"""

from __future__ import annotations

import os
import stat
import sys

import pytest

from gs import bridge as bridgemod
from gs import endpoint
from gs.__main__ import main
from gs.bridge import Bridge


def _run_main(monkeypatch, *argv: str, env: str | None = None) -> int:
    monkeypatch.setattr(sys, "argv", ["gs", *argv])
    monkeypatch.delenv("GS_MAVLINK", raising=False)
    if env is not None:
        monkeypatch.setenv("GS_MAVLINK", env)
    monkeypatch.setattr(Bridge, "run", lambda self: pytest.fail("gs started a link"))
    return main()


@pytest.fixture
def one_serial_device(tmp_path, monkeypatch):
    """A machine with one USB serial device, held by pid 4242."""
    dev = tmp_path / "ttyACM0"
    dev.write_text("")
    monkeypatch.setattr(endpoint, "SERIAL_PATTERNS", ((str(tmp_path / "ttyACM*"), 115200),))
    monkeypatch.setattr(endpoint, "_usb_names", lambda: {os.path.realpath(dev): "Holybro Pixhawk6X 3185:0038"})
    monkeypatch.setattr(endpoint, "device_holders", lambda d, *a, **k: [(4242, "jsbsim_bridge")])
    return dev


def test_no_endpoint_lists_what_it_can_see_and_exits(monkeypatch, capsys, one_serial_device):
    assert _run_main(monkeypatch) == 2
    err = capsys.readouterr().err
    assert "gs needs to be told which link the vehicle is on, and none was given." in err
    assert "Holybro Pixhawk6X 3185:0038; held by jsbsim_bridge (pid 4242)" in err
    assert f"--mavlink serial:{one_serial_device}:115200" in err
    assert "--mavlink udpin:0.0.0.0:14550" in err
    assert "nothing was opened" in err


def test_auto_lists_and_exits(monkeypatch, capsys, one_serial_device):
    assert _run_main(monkeypatch, "--mavlink", "auto") == 2
    err = capsys.readouterr().err
    assert "`--mavlink auto` no longer connects" in err
    assert f"--mavlink serial:{one_serial_device}:115200" in err
    assert _run_main(monkeypatch, env="auto") == 2          # the env spelling too


def test_the_bridge_itself_refuses_auto_and_a_missing_endpoint():
    """Not only the CLI: day_in_the_life and the tests build a Bridge directly."""
    with pytest.raises(ValueError, match="no longer connects"):
        Bridge(mavlink_endpoint="auto")
    with pytest.raises(ValueError, match="none was given"):
        Bridge().run()


def test_an_endpoint_from_the_environment_is_a_declaration(monkeypatch):
    started = []
    monkeypatch.setattr(sys, "argv", ["gs", "--no-log"])
    monkeypatch.setenv("GS_MAVLINK", "udpin:127.0.0.1:1")
    monkeypatch.setattr(Bridge, "run", lambda self: started.append(self.mavlink_endpoint))
    assert main() == 0 and started == ["udpin:127.0.0.1:1"]


def test_a_held_serial_port_is_refused_by_name_and_pid_before_anything_starts(
        monkeypatch, capsys, one_serial_device):
    assert _run_main(monkeypatch, "--mavlink", f"serial:{one_serial_device}:115200") == 2
    err = capsys.readouterr().err
    assert f"refusing to open serial:{one_serial_device}:115200" in err
    assert "is held by jsbsim_bridge (pid 4242)" in err
    assert "--mavlink udpin:0.0.0.0:14550" in err


def test_a_port_that_cannot_be_checked_is_refused_not_assumed_free(tmp_path, monkeypatch):
    """No /proc and no lsof: unknown, which used to count as free."""
    dev = tmp_path / "cu.usbmodem01"
    dev.write_text("")
    monkeypatch.setattr(endpoint.shutil, "which", lambda name: None)
    monkeypatch.setattr(endpoint, "LSOF_PATHS", ())
    with pytest.raises(endpoint.HolderCheckError, match="no lsof"):
        endpoint.device_holders(str(dev), proc_root=str(tmp_path / "no-proc"))


def test_the_refusal_says_the_check_could_not_run(monkeypatch):
    def cannot(dev):
        raise endpoint.HolderCheckError("there is no /proc and no lsof on this machine")
    monkeypatch.setattr(endpoint, "device_holders", cannot)
    why = endpoint.refusal("/dev/cu.usbmodem01")
    assert "cannot check whether another process holds /dev/cu.usbmodem01" in why
    assert "does not assume a port is free" in why
    assert endpoint.refusal("udpin:0.0.0.0:14550") is None      # nothing to hold


def test_linux_finds_the_holder_in_proc(tmp_path):
    dev = tmp_path / "ttyACM0"
    dev.write_text("")
    by_id = tmp_path / "usb-Holybro_Pixhawk6X-if00"
    by_id.symlink_to(dev)
    proc = tmp_path / "proc"
    (proc / "4242" / "fd").mkdir(parents=True)          # the JSBSim bridge
    (proc / "4242" / "fd" / "7").symlink_to(dev)
    (proc / "4242" / "comm").write_text("jsbsim_bridge\n")
    (proc / str(os.getpid()) / "fd").mkdir(parents=True)
    (proc / str(os.getpid()) / "fd" / "3").symlink_to(dev)      # gs itself does not count
    (proc / "self-ish").mkdir()
    # Declared by its stable name, held by its kernel name: the same device.
    assert endpoint.device_holders(str(by_id), str(proc)) == [(4242, "jsbsim_bridge")]
    free = tmp_path / "ttyUSB0"
    free.write_text("")
    assert endpoint.device_holders(str(free), str(proc)) == []


def test_macos_asks_lsof_about_both_nodes_of_the_port(tmp_path):
    """/dev/tty.X and /dev/cu.X are one port: a bridge on cu.X holds tty.X."""
    tty, cu = tmp_path / "tty.usbmodem01", tmp_path / "cu.usbmodem01"
    tty.write_text("")
    cu.write_text("")
    asked = tmp_path / "asked"
    lsof = tmp_path / "lsof"
    lsof.write_text(f'#!/bin/sh\necho "$@" > {asked}\n'
                    f'printf "p4242\\ncjsbsim_bridge\\nf7\\np{os.getpid()}\\ncpython\\n"\n')
    lsof.chmod(lsof.stat().st_mode | stat.S_IXUSR)
    holders = endpoint.device_holders(str(tty), proc_root=str(tmp_path / "no-proc"), lsof=str(lsof))
    assert holders == [(4242, "jsbsim_bridge")]
    assert str(cu) in asked.read_text() and str(tty) in asked.read_text()

    lsof.write_text("#!/bin/sh\nexit 1\n")                       # nobody has it open
    assert endpoint.device_holders(str(tty), proc_root=str(tmp_path / "no-proc"), lsof=str(lsof)) == []
    lsof.write_text("#!/bin/sh\necho 'lsof: cannot read kernel' >&2\nexit 1\n")
    with pytest.raises(endpoint.HolderCheckError, match="cannot read kernel"):
        endpoint.device_holders(str(tty), proc_root=str(tmp_path / "no-proc"), lsof=str(lsof))


def test_a_reopen_opens_the_declared_endpoint_again_and_nothing_else(monkeypatch):
    opened = []
    monkeypatch.setattr(bridgemod, "open_connection",
                        lambda e, baud: opened.append(e) or type("C", (), {"write": lambda self, b: 0})())
    b = Bridge(mavlink_endpoint="udpin:127.0.0.1:1")
    b.last_mav_at = 5                   # the link had been delivering, then dropped
    for _ in range(3):
        b._open_with_retry()
    assert opened == ["udpin:127.0.0.1:1"] * 3
    assert b.status()["endpoint"] == "udpin:127.0.0.1:1" and "configuredEndpoint" not in b.status()


def test_a_reopen_does_not_take_a_port_someone_grabbed_meanwhile(monkeypatch, tmp_path):
    """After a drop the port may have a new owner. gs waits, saying why, and
    opens only once the holder has let go."""
    monkeypatch.setattr(bridgemod, "LINK_REOPEN_MIN_S", 0.001)
    dev = tmp_path / "ttyACM0"
    dev.write_text("")
    holders = [[(4242, "jsbsim_bridge")], [(4242, "jsbsim_bridge")], []]
    monkeypatch.setattr(endpoint, "device_holders", lambda d: holders.pop(0))
    opened, said = [], []
    monkeypatch.setattr(bridgemod, "open_connection",
                        lambda e, baud: opened.append(len(holders)) or type("C", (), {"write": lambda self, b: 0})())
    b = Bridge(mavlink_endpoint=f"serial:{dev}:115200")
    b._broadcast = said.append
    b._open_with_retry()
    assert opened == [0], "opened while another process still held the port"
    assert len(said) == 1 and "is held by jsbsim_bridge (pid 4242)" in said[0]["text"]


def test_the_session_records_the_declared_endpoint_and_the_vehicle(tmp_path, monkeypatch):
    import json
    from test_flight_ready import RecordingConn, _heartbeat
    monkeypatch.setattr(bridgemod, "open_connection", lambda e, baud: RecordingConn())
    b = Bridge(mavlink_endpoint="udpin:127.0.0.1:1", log_dir=str(tmp_path))
    b.flight_log.start()
    b._record("session", text="gs started", endpoint=b.mavlink_endpoint)
    conn = b._open_with_retry()
    b._on_mav(conn, _heartbeat())
    lines = [json.loads(l) for l in b.flight_log.events_path.read_text().splitlines()]
    b.flight_log.stop()
    assert [l["kind"] for l in lines] == ["session", "link", "link"]
    assert all(l["endpoint"] == "udpin:127.0.0.1:1" for l in lines)
    assert (lines[2]["sysid"], lines[2]["compid"]) == (1, 1)
    assert b.status()["vehicle"] == [1, 1]

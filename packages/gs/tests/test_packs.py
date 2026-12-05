"""Pack failures reach the operator, named and saved (packs.py): gs used to ignore PX4's "BMS"
DEBUG_FLOAT_ARRAY, so the operator saw six phrases for 26 faults."""

from __future__ import annotations

import asyncio
import json
import os
import re

os.environ.setdefault("MAVLINK20", "1")

import pytest                                                    # noqa: E402
from pymavlink.dialects.v20 import common as m                   # noqa: E402

import gs.bridge as B                                            # noqa: E402
from gs import packs                                             # noqa: E402
from gs.bridge import Bridge                                     # noqa: E402

from _helpers import RecordingConn                               # noqa: E402
from _helpers import heartbeat as _heartbeat, msg as _msg        # noqa: E402

ON = packs.F_CHARGE | packs.F_DISCHARGE
STAYS_OFF = "This pack stays off. Land on the remaining packs. Do not re-enable it in flight."


@pytest.fixture
def t(monkeypatch):
    """gs's duration clock, driven by hand: `t[0] += ms`."""
    now = [B._mono_ms()]
    monkeypatch.setattr(B, "_mono_ms", lambda: now[0])
    return now


def _data(state=1, flags=ON, faults=0, uptime=600, version=1, resets=0,
          cells=(4012, 4010, 4015, 4009, 4011, 3998), temps=(21, 22, -128, -128)):
    """mojave-px4 BMS_STATUS.hpp, layout 1."""
    return ([version, 0, state, flags, faults & 0xFFFF, faults >> 16, *cells, *temps,
             31, 0, 0, 0, 0, resets, uptime] + [0.0] * 35)


def _bit(name: str) -> int:
    return 1 << [f[0] for f in packs.FAULTS].index(name)


def _bridge(tmp_path=None):
    b = Bridge(mavlink_endpoint="udpin:127.0.0.1:1", log_dir=str(tmp_path) if tmp_path else None)
    said = []
    real = b._broadcast
    b._broadcast = lambda obj: (said.append(obj), real(obj))[1]
    conn = RecordingConn()
    b._on_mav(conn, _heartbeat())
    return b, conn, said


def _hear(b, conn, node=41, **kw):
    b._on_mav(conn, _msg("DEBUG_FLOAT_ARRAY", name="BMS", array_id=node, data=_data(**kw)))


def _events(said):
    return [(e["event"], e["codes"].get("fault")) for e in said if e.get("source") == "pack"]


def test_a_frame_built_by_pymavlink_decodes_into_the_packs_keys():
    """Through the wire encoding: float32 millivolts, name padding, the 16-bit fault-word split."""
    tx, rx = m.MAVLink(None, srcSystem=1, srcComponent=1), m.MAVLink(None)
    hb = rx.parse_char(m.MAVLink_heartbeat_message(
        m.MAV_TYPE_FIXED_WING, m.MAV_AUTOPILOT_PX4, 0, 1 << 16, m.MAV_STATE_ACTIVE, 3).pack(tx))
    faults = _bit("OV") | _bit("IMBALANCE") | _bit("THERM_FAIL")
    frame = m.MAVLink_debug_float_array_message(
        0, b"BMS", 42, _data(flags=packs.F_DISCHARGE | packs.F_BALANCING, faults=faults,
                             uptime=812, resets=3)).pack(tx)
    b, conn, said = _bridge()
    b._on_mav(conn, hb)
    b._on_mav(conn, rx.parse_char(frame))

    L = b.latest
    assert L["pack3Node"] == 42                      # unit = node - 39, never arrival order
    assert L["pack3State"] == "active"
    assert (L["pack3ChargeOn"], L["pack3DischargeOn"]) == (False, True)
    assert L["pack3Faults"] == ["OV", "IMBALANCE", "THERM_FAIL"] and L["pack3FaultBits"] == faults
    assert (L["pack3CellMinV"], L["pack3CellMaxV"], L["pack3CellSpreadV"]) == (3.998, 4.015, 0.017)
    assert L["pack3TempsC"] == [21, 22, None, None] and L["pack3DieTempC"] == 31
    assert (L["pack3UptimeS"], L["pack3ChipResets"]) == (812, 3)
    assert "pack3" in b._src_at and "pack1Node" not in L
    assert set(packs.frame_keys(42, packs.decode(_data()))) == {f"pack3{k}" for k in packs.FRAME_KEYS}
    json.dumps(b.latest)                             # the frame still serialises


def test_a_pack_is_the_same_key_whichever_speaks_first():
    """The MPPT slots renumber when a lower node id turns up later; packs do not."""
    b, conn, _ = _bridge()
    _hear(b, conn, node=42)
    assert b.latest["pack3Node"] == 42
    _hear(b, conn, node=40)
    assert (b.latest["pack3Node"], b.latest["pack1Node"]) == (42, 40)


def test_an_array_that_cannot_be_read_is_not_shown_and_is_said_once(tmp_path):
    """A layout below version 1, a non-finite or short array, a node id that is
    no pack's: none is guessed at, and none is dropped quietly. Each is told to
    the consoles and saved, once per session."""
    b, conn, said = _bridge(tmp_path)
    b.flight_log.start()
    for _ in range(2):
        _hear(b, conn, version=0)
        b._on_mav(conn, _msg("DEBUG_FLOAT_ARRAY", name="BMS", array_id=41, data=[float("nan")] * 58))
        b._on_mav(conn, _msg("DEBUG_FLOAT_ARRAY", name="BMS", array_id=41, data=[1.0] * 5))
        _hear(b, conn, node=7)
    assert packs.decode(_data(version=0)) is None
    assert packs.decode(_data(version=2) + [7.0]) is not None        # the layout only grows
    assert not any(k.startswith("pack") for k in b.latest) and _events(said) == []
    assert b.handler_errors == 0
    tail = (" Its state and faults are NOT shown or announced. Check that the flight "
            "controller's firmware and this gs are the same release. Said once.")
    assert [(s["severity"], s["text"]) for s in said] == [
        (3, "gs: pack 2's BMS status cannot be read: its layout version is 0 and this gs "
            "reads 1 and later." + tail),
        (3, "gs: pack 2's BMS status cannot be read: it holds a value that is not a number "
            "(NaN or infinity)." + tail),
        (3, "gs: pack 2's BMS status cannot be read: it has 5 values and the layout needs 23."
            + tail),
        (4, "gs: a BMS status array came from node 7. Packs are nodes 40 to 51, so it is not "
            "shown as a pack and its faults are not announced. Said once.")]
    b.flight_log.flush_events()
    saved = [json.loads(l)["text"] for l in b.flight_log.events_path.read_text().splitlines()]
    b.flight_log.stop()
    assert saved == [s["text"] for s in said]


def test_an_autopilot_with_another_sysid_on_the_link_is_said_once():
    b, conn, said = _bridge()
    for _ in range(3):
        b._on_mav(conn, _heartbeat(src=(2, 1), base_mode=128))
        b._on_mav(conn, _heartbeat(src=(255, 190), type=m.MAV_TYPE_GCS, custom_mode=0,
                                   autopilot=m.MAV_AUTOPILOT_INVALID))    # another GCS is not news
    assert b._vehicle == (1, 1) and not b.latest.get("armed")
    assert [(s["severity"], s["text"]) for s in said] == [(3, (
        "gs: an autopilot with system id 2 is also on this link. gs is locked to system id 1 "
        "and shows only that one; nothing from 2 is displayed or commanded. If 2 is the "
        "aircraft you mean to fly, restart gs on a link that carries it alone. Said once."))]


def test_each_change_is_an_event_with_what_now_and_do():
    b, conn, said = _bridge()
    _hear(b, conn)                                               # first sight, healthy
    assert _events(said) == [("state", None)]
    first = said[-1]
    assert first["type"] == "statustext" and first["severity"] == packs.INFO
    assert first["pack"] == 2 and first["node"] == 41
    assert first["what"] == "Pack 2 heard for the first time: it is on."
    assert first["now"] == "On: both switches closed."
    assert first["text"] == f"{first['what']} Now: {first['now']} Do: {first['do']}"
    assert first["codes"] == {"state": 1, "flags": 3, "faults": 0, "uptimeS": 600, "chipResets": 0}
    _hear(b, conn)                                               # nothing changed: nothing said
    assert len(_events(said)) == 1

    # A short circuit: the fault, then the lockout the pack reports.
    _hear(b, conn, state=2, flags=0, faults=_bit("SC"), uptime=601)
    assert _events(said)[1:] == [("state", None), ("fault_raised", "SC")]
    lockout, sc = said[-2], said[-1]
    assert lockout["severity"] == packs.CRITICAL and "locked out" in lockout["what"]
    assert lockout["now"] == "Locked out: both switches open."
    assert lockout["do"] == "It was cut by SC. " + STAYS_OFF and sc["do"] == STAYS_OFF
    assert sc["what"].startswith("Pack 2 raised SC: short circuit on discharge")
    assert sc["codes"]["bit"] == 6 and sc["codes"]["faults"] == 64 and sc["severity"] == packs.CRITICAL

    # The fault clears and the lockout ends: the pack is off, and says so.
    _hear(b, conn, state=0, flags=0, uptime=640)
    assert _events(said)[3:] == [("state", None), ("fault_cleared", "SC")]
    # The fault that cut it is gone from the status; the advice is not.
    assert "is off" in said[-2]["what"]
    assert said[-2]["do"] == said[-1]["do"] == "It was cut by SC. " + STAYS_OFF

    # A fault this gs has no name for is still said, by its bit.
    _hear(b, conn, state=0, flags=0, faults=1 << 30, uptime=641)
    assert _events(said)[-1] == ("fault_raised", "BIT30") and said[-1]["codes"]["bit"] == 30


@pytest.mark.parametrize("armed,severity", [(128, packs.CRITICAL), (0, packs.WARNING)])
def test_off_in_the_air_is_critical_and_on_the_ground_a_warning(armed, severity):
    b, conn, said = _bridge()
    b._on_mav(conn, _heartbeat(base_mode=armed))
    _hear(b, conn)
    _hear(b, conn, state=0, flags=0)
    assert said[-1]["event"] == "state" and said[-1]["severity"] == severity


def test_a_restart_is_uptime_going_backwards():
    b, conn, said = _bridge()
    _hear(b, conn, uptime=812)
    _hear(b, conn, uptime=813)
    _hear(b, conn, uptime=1, state=0, flags=0)       # rebooted, and stayed off
    assert _events(said)[1:] == [("restart", None), ("state", None)]
    restart = said[-2]
    assert "uptime went from 813 s to 1 s" in restart["what"]
    assert restart["do"].endswith("Send on if it stayed off.")
    assert restart["codes"]["uptimeBeforeS"] == 813 and restart["now"] == "Off: both switches open."


def test_the_charge_switch_opening_on_a_charge_only_fault(t):
    b, conn, said = _bridge()
    _hear(b, conn)
    t[0] += 1000
    _hear(b, conn, faults=_bit("NTC_CHG"))           # raised; the switch opens 0.3 s later
    t[0] += 1000
    _hear(b, conn, faults=_bit("NTC_CHG"), flags=packs.F_DISCHARGE)
    assert _events(said)[1:] == [("fault_raised", "NTC_CHG"), ("charge_open", None)]
    ev = said[-1]
    assert ev["severity"] == packs.NOTICE and "(NTC_CHG)" in ev["what"]
    assert ev["now"] == "On: discharge switch closed, charge switch open."
    assert ev["do"] == "Nothing. Charging resumes at 3 C."
    # The pack retries the switch every 30 s; a retry that fails is not said again.
    t[0] += 30_000
    _hear(b, conn, faults=_bit("NTC_CHG"))
    t[0] += 1000
    _hear(b, conn, faults=_bit("NTC_CHG"), flags=packs.F_DISCHARGE)
    assert len(_events(said)) == 3
    # A switch that opens for no charge-only fault is not this event.
    b2, conn2, said2 = _bridge()
    _hear(b2, conn2)
    _hear(b2, conn2, flags=packs.F_DISCHARGE)
    assert _events(said2) == [("state", None)]


def test_a_pack_going_silent_and_returning(t):
    b, conn, said = _bridge()

    def tick(ms, packs_heard=()):
        t[0] += ms
        b._on_mav(conn, _heartbeat())                # the vehicle link itself stays up
        for node in packs_heard:
            _hear(b, conn, node=node)
        b._service_packs()

    tick(0, (40, 41))
    for _ in range(6):
        tick(1000, (40,))                            # pack 2 (node 41) stops reporting
    assert _events(said)[2:] == [("silent", None)]
    silent = said[-1]
    assert silent["pack"] == 2 and silent["severity"] == packs.ERROR
    assert "went silent" in silent["what"] and "Silence says nothing about its switches" in silent["now"]
    assert "over its USB" in silent["do"]
    tick(1000, (40,))
    assert len(_events(said)) == 3, "said again every second"
    tick(1000, (40, 41))
    assert _events(said)[3:] == [("returned", None)]
    assert "reporting again after 8 s" in said[-1]["what"]

    # The whole link dying is the link's failure, not every pack's.
    t[0] += 60_000
    b._service_packs()
    assert len(_events(said)) == 4
    tick(0)                                          # the link is back; packs get their 5 s again
    tick(3000)
    assert len(_events(said)) == 4
    tick(3000)
    assert [e for e, _ in _events(said)[4:]] == ["silent", "silent"]


def test_a_reopened_link_keeps_the_packs_unless_another_vehicle_locks(t):
    """B4. A reopen cleared PackWatch: after a radio drop a pack that locked out meanwhile came
    back "heard for the first time" instead of as a change."""
    b, conn, said = _bridge()
    _hear(b, conn)
    _hear(b, conn, node=40)
    n = len(said)
    b._on_reopen()
    assert b.latest["pack2State"] == "active" and set(b._pack_watch.packs) == {40, 41}
    t[0] += 20_000
    b._on_mav(conn, _heartbeat())                    # the same sysid locks again
    _hear(b, conn, state=2, flags=0, faults=_bit("OT"), uptime=640)
    assert _events(said[n:]) == [("state", None), ("fault_raised", "OT")]
    assert "changed state: it is locked out" in said[n]["what"]
    # Pack 1 has 5 s of the new link to speak before it is called silent.
    b._service_packs()
    t[0] += 5_500
    b._on_mav(conn, _heartbeat())
    b._service_packs()
    assert sorted((e["event"], e["pack"]) for e in said[n + 2:]) == [("silent", 1), ("silent", 2)]

    b._on_reopen()
    b._on_mav(conn, _heartbeat(src=(9, 1)))
    assert not any(k.startswith("pack") for k in b.latest) and not b._pack_watch.packs


def test_a_flapping_fault_is_said_once_and_cannot_bury_a_lockout(t):
    """B2. A fault chattering at 1 Hz was 60 alerts a minute, and the console shows three."""
    b, conn, said = _bridge()
    _hear(b, conn)
    up = False
    for _ in range(40):                              # OV raising and clearing every second
        t[0] += 1000
        up = not up
        _hear(b, conn, faults=_bit("OV") if up else 0)
    assert _events(said)[1:] == [("fault_raised", "OV"), ("fault_cleared", "OV"),
                                 ("fault_flapping", "OV")]
    flap = said[-1]
    assert flap["severity"] == packs.WARNING and flap["what"] == (
        "Pack 2 keeps raising and clearing OV (a cell is too full (4.25 V)): 3 changes in 60 s. "
        "It is raised now. Its changes are not announced again until it has held one state "
        "for 60 s; a change of pack state always is.")
    # Still flapping, and the pack locks out on something else: said at once.
    t[0] += 1000
    _hear(b, conn, state=2, flags=0, faults=_bit("OV") | _bit("OT"))
    assert _events(said)[4:] == [("state", None), ("fault_raised", "OT")]
    assert said[-2]["severity"] == packs.CRITICAL
    # 60 s in one state ends it, and says which state that is.
    t[0] += 59_000
    b._service_packs()
    assert len(_events(said)) == 6
    t[0] += 2_000
    b._on_mav(conn, _heartbeat())
    b._service_packs()
    settled = [e for e in said if e.get("event") == "fault_settled"]
    assert len(settled) == 1 and settled[0]["what"] == (
        "Pack 2 has stopped changing OV (a cell is too full (4.25 V)): it has been raised for 60 s.")
    _hear(b, conn, state=2, flags=0, faults=_bit("OT"))
    assert _events(said)[-1] == ("fault_cleared", "OV")      # announced normally again


def test_the_advice_is_what_the_firmware_does():
    """B5, against bms-fsw protection.py: the six _HARD_FAULTS stay off until the ground decides;
    leaving lockout clears the latches, so there is no "clear faults" step."""
    words = {n: (does, sev, do) for n, _m, does, sev, do in packs.FAULTS}
    assert packs.STAYS_OFF == {"SC", "DRIVER", "VDD_UV", "3V3_UV", "OTP_CRC", "AFE_CUT"}
    for name in packs.STAYS_OFF:
        assert words[name][1:] == (packs.CRITICAL, STAYS_OFF)
    assert not any("clear faults" in do.lower() and n != "FET_FAIL" for n, (_d, _s, do) in words.items())
    assert not any("send on" in do.lower() for n, (_d, _s, do) in words.items()
                   if n in ("UV", "PACK_UV", "OC_DIS", "PCB_HOT", "MISMATCH") or n in packs.STAYS_OFF)
    assert words["OT"][2] == ("Wait out the lockout (5 to 60 s), then send on; "
                              "on is allowed while armed.")
    assert words["MISMATCH"] == (
        "stops charge and refuses on while it is up; the measurement chip may cut the pack "
        "at 0.30 V, and that locks it out (AFE_CUT)", packs.CRITICAL,
        "Expect to lose this pack: plan to land on the remaining packs. If it cuts: " + STAYS_OFF)

    # A pack cut by the chip, then off with its faults cleared, is not offered "send on".
    b, conn, said = _bridge()
    _hear(b, conn)
    _hear(b, conn, state=2, flags=0, faults=_bit("AFE_CUT") | _bit("UV"), uptime=601)
    _hear(b, conn, state=0, flags=0, uptime=640)
    for ev in said[1:]:
        assert "send on" not in ev["do"].lower(), ev["do"]
    assert said[-1]["do"] == "It was cut by AFE_CUT. " + STAYS_OFF
    _hear(b, conn, uptime=700)                       # switched on again, on the ground
    _hear(b, conn, state=0, flags=0, uptime=701)
    assert "send on if it should be on" in said[-1]["do"]


def test_a_chip_reset_is_an_event_because_its_fault_bit_lasts_one_reading():
    b, conn, said = _bridge()
    _hear(b, conn, resets=2)
    _hear(b, conn, resets=2, uptime=601)
    _hear(b, conn, resets=3, uptime=602)
    assert _events(said) == [("state", None), ("chip_reset", None)]
    ev = said[-1]
    assert ev["severity"] == packs.WARNING and ev["codes"]["chipResetsBefore"] == 2
    assert ev["what"] == (
        "Pack 2 had its measurement chip lose its settings and be set up again (chip resets "
        "went from 2 to 3). Both switches open while that happens; the pack switches back on "
        "by itself if it was on.")
    _hear(b, conn, resets=0, uptime=3)               # a restart zeroes the count: not a reset
    assert [e for e, _ in _events(said)[2:]] == ["restart"]


def test_a_pack_silent_while_armed_is_critical(t):
    b, conn, said = _bridge()
    b._on_mav(conn, _heartbeat(base_mode=m.MAV_MODE_FLAG_SAFETY_ARMED))
    _hear(b, conn)
    b._service_packs()
    t[0] += 5_500
    b._on_mav(conn, _heartbeat(base_mode=m.MAV_MODE_FLAG_SAFETY_ARMED))
    b._service_packs()
    assert said[-1]["event"] == "silent" and said[-1]["severity"] == packs.CRITICAL


FIRMWARE_FAULT_NAMES = os.path.join(os.path.dirname(__file__), *[".."] * 4,
                                    "mojave-fsw", "tools", "dut-driver", "px4_bms.py")


def test_every_fault_has_words(tmp_path):
    """Held to mojave-fsw's own table (px4_bms.py _FAULT_NAMES), in ITS bit order, not to a
    copy here: a fault added to the firmware fails this test."""
    import ast
    if not os.path.exists(FIRMWARE_FAULT_NAMES):
        pytest.skip(f"no mojave-fsw checkout beside this repo ({os.path.normpath(FIRMWARE_FAULT_NAMES)}): "
                    "the firmware's fault table cannot be compared")
    with open(FIRMWARE_FAULT_NAMES) as fh:
        tree = ast.parse(fh.read())
    firmware = next(ast.literal_eval(node.value) for node in tree.body
                    if isinstance(node, ast.Assign)
                    and getattr(node.targets[0], "id", None) == "_FAULT_NAMES")
    assert tuple(f[0] for f in packs.FAULTS) == firmware
    assert all(meaning and does and do.endswith(".") for _n, meaning, does, _s, do in packs.FAULTS)
    assert packs.CHARGE_ONLY == {"OV", "PACK_OV", "OC_CHG", "SC_CHG", "NTC_CHG"}
    assert packs.fault_names(_bit("3V3_UV") | 1) == ["OV", "3V3_UV"]


def test_the_event_log_keeps_pack_events_status_texts_and_refusals(tmp_path):
    """One JSON object per line beside the tlog, on disk as each is written."""
    import asyncio
    b, conn, said = _bridge(tmp_path)
    b.flight_log.start()
    path = b.flight_log.events_path
    assert path.parent == tmp_path and path.name == b.flight_log.path.stem + ".events.jsonl"

    _hear(b, conn, state=2, flags=0, faults=_bit("SC"))
    b._emit_statustext(2, "Cell fault. Land now!")
    # A command the vehicle turned down, and one gs turned down itself.
    sent = []

    class Ws:
        async def send(self, payload):
            sent.append(json.loads(payload))

    async def refuse():
        ws = Ws()
        b._commander = ws
        await b._on_ws_message(ws, json.dumps({"type": "command", "id": "a1", "name": "arm"}))
        await b._send(ws, {"type": "ack", "id": "a1", "ok": False, "result": 4, "text": "denied"})
        await b._on_ws_message(object(), "{}")
        await b._on_ws_message(Ws(), json.dumps({"type": "param_set", "id": "p1",
                                                 "name": "FW_AIRSPD_TRIM", "value": 15}))
        await b._send(ws, {"type": "ack", "id": "ok1", "ok": True, "result": 0, "text": "accepted"})
    asyncio.run(refuse())

    # Read while gs is still running, with nothing closed: each line was flushed.
    b.flight_log.flush_events()
    lines = [json.loads(l) for l in path.read_text().splitlines()]
    # Each console write is a "command" line too (docs/ws-contract.md, cmd_log).
    assert [l["kind"] for l in lines] == ["pack", "pack", "statustext", "command", "refusal",
                                          "command", "refusal"]
    for l in lines:
        assert l["t"] > 1_600_000_000_000 and l["time"].endswith("Z") and l["tUs"] > 0
    lockout, sc, text, arm_sent, denied, set_refused, not_commander = lines
    assert (arm_sent["phase"], arm_sent["cmd"], arm_sent["mavCmd"]) == ("sent", "a1", 400)
    assert (set_refused["phase"], set_refused["cmd"], set_refused["text"]) == ("refused", "p1", "not commander")
    assert (sc["event"], sc["pack"], sc["codes"]["fault"]) == ("fault_raised", 2, "SC")
    assert sc["what"] and sc["now"] and sc["do"] and sc["severity"] == packs.CRITICAL
    assert lockout["event"] == "state" and "type" not in lockout
    assert (text["severity"], text["text"]) == (2, "Cell fault. Land now!")
    assert (denied["asked"], denied["text"], denied["result"], denied["reply"]) == ("command arm", "denied", 4, "ack")
    assert (not_commander["asked"], not_commander["text"]) == ("param_set FW_AIRSPD_TRIM", "not commander")
    st = b.flight_log.status()
    assert st["eventsPath"] == str(path) and st["eventRecords"] == 7
    b.flight_log.stop()
    b.flight_log.write_event("statustext", text="after the log closed")     # dropped, not raised
    assert len(path.read_text().splitlines()) == 7


# --- commanding a pack -----------------------------------------------------------

@pytest.mark.parametrize("args,why", [
    ({"node": 39, "action": "on"}, "pack node id 39 is outside 40..51"),
    ({"node": 52, "action": "on"}, "pack node id 52 is outside 40..51"),
    ({"node": 41.0, "action": "on"}, "pack needs an integer node id, got 41.0"),
    ({"node": True, "action": "on"}, "pack needs an integer node id, got True"),
    ({"action": "on"}, "pack needs an integer node id, got None"),
    ({"node": 41, "action": "enable"}, "pack action must be one of off, on, clear, got 'enable'"),
    ({"node": 41}, "pack action must be one of off, on, clear, got None"),
])
def test_a_pack_command_gs_can_prove_wrong_is_refused(args, why):
    with pytest.raises(ValueError, match=f"^{re.escape(why)}$"):
        B.build_command("pack", args)


@pytest.mark.parametrize("action,code", [("off", 0), ("on", 1), ("clear", 2)])
def test_a_pack_command_is_the_relays_user_2(action, code):
    """mojave-px4 bms_control.hpp: param1 the node id, param2 OutputCmd COMMAND_*."""
    assert B.build_command("pack", {"node": 51, "action": action}) == (31011, [51.0, float(code), 0, 0, 0, 0, 0])


@pytest.mark.parametrize("asked,ack,said", [
    ((41, 1), (0, 1, 1), (True, "Pack 2 (node 41) on: accepted; it is now on")),
    ((41, 0), (0, 1, 0), (True, "Pack 2 (node 41) off: accepted; it is now off")),
    ((40, 2), (0, 1, 2), (True, "Pack 1 (node 40) clear faults: accepted; it is now locked out")),
    ((41, 1), (2, 2, 0), (False, "Pack 2 (node 41) on: the pack's interlocks blocked it (a fault, "
                                 "LOCKOUT or a silent AFE); it is now off")),
    ((41, 1), (4, 0, 0), (False, "Pack 2 (node 41) on: the pack rejected the request or did not answer")),
    # (2, 0): PX4 refused before the pack heard it, and result_param2 is its reason.
    ((41, 0), (2, 0, 2), (False, "Pack 2 (node 41) off: the vehicle is armed and PX4 does not switch "
                                 "a pack off while armed; disarm first")),
    ((41, 0), (2, 0, 7), (False, "Pack 2 (node 41) off: the pack is under load (its current is above "
                                 "UAVCAN_BMS_OFF_A); remove the load, or use the pack's own USB to "
                                 "isolate it")),
    ((41, 1), (2, 0, 3), (False, "Pack 2 (node 41) on: PX4 does not hear this pack on CAN; check its "
                                 "power, its CAN cable and its node id")),
    ((41, 1), (2, 0, 99), (False, "Pack 2 (node 41) on: PX4 refused it (reason 99, newer than this gs)")),
    ((41, 1), (1, 0, 0), (False, "Pack 2 (node 41) on: PX4 is busy with the previous pack request; try again")),
    ((41, 1), (3, 0, 0), (False, "Pack 2 (node 41) on: not supported by this PX4 build (no mojave-px4 "
                                 "pack relay)")),
])
def test_a_pack_commands_ack_reads_as_what_happened(asked, ack, said):
    params = [float(asked[0]), float(asked[1]), 0, 0, 0, 0, 0]
    assert packs.ack_text(params, *ack) == said


def _pack_px4(acks, seen):
    """A fake PX4 that answers each USER_2 with the next (result, progress, result_param2), or not at all."""
    def on_msg(px4, got):
        if got.get_type() == "COMMAND_LONG" and got.command == packs.MAV_CMD_PACK:
            seen.append((got.param1, got.param2, got.confirmation))
            if acks:
                result, progress, state = acks.pop(0)
                px4.mav.command_ack_send(got.command, result, progress, state, 255, 0)
    return on_msg


def test_a_pack_command_goes_out_once_and_its_ack_comes_back_in_words(ports):
    from _helpers import ack_for, claim, run_ws, send, start_px4, ws_bridge
    seen = []
    bridge = ws_bridge(ports)
    stop = start_px4(ports["mav"], _pack_px4([(0, 1, 1)], seen))

    async def scenario(ws):
        assert (await claim(ws))["ok"] is True
        await send(ws, type="command", id="k1", name="pack", args={"node": 42, "action": "on"})
        ack = await ack_for(ws, "k1", "ack", tries=200)
        assert (ack["ok"], ack["result"], ack["text"]) == (True, 0, "Pack 3 (node 42) on: accepted; it is now on")
        # A refusal from PX4 is ok:false with its reason, not "denied".
        await send(ws, type="command", id="k2", name="pack", args={"node": 99, "action": "on"})
        bad = await ack_for(ws, "k2", "ack", tries=200)
        assert (bad["ok"], bad["text"]) == (False, "pack node id 99 is outside 40..51")

    run_ws(bridge, ports, scenario, settle=0.4, stop=stop)
    assert seen == [(42.0, 1.0, 0)]
    assert bridge._pack_cmd is None


def test_a_pack_command_with_no_answer_is_not_resent_and_holds_the_next_back(ports, monkeypatch):
    """PX4 answers a resend "busy" while the pack is still deciding, and that ack
    would be matched to the first: one send, one wait, one at a time."""
    from _helpers import ack_for, claim, run_ws, send, start_px4, ws_bridge
    monkeypatch.setattr(packs, "ACK_WAIT_MS", 800)
    import gs.bridge as gs_bridge
    monkeypatch.setattr(gs_bridge, "LATE_ACK_WINDOW_MS", 600)
    seen = []
    bridge = ws_bridge(ports)
    stop = start_px4(ports["mav"], _pack_px4([], seen))

    async def scenario(ws):
        assert (await claim(ws))["ok"] is True
        await send(ws, type="command", id="k1", name="pack", args={"node": 41, "action": "off"})
        await send(ws, type="command", id="k2", name="pack", args={"node": 43, "action": "on"})
        held = await ack_for(ws, "k2", "ack", tries=200)
        assert (held["ok"], held["text"]) == (False, "a pack command is still waiting for its answer "
                                                     "(up to 6 s), or for a late answer after it timed "
                                                     "out (up to 10 s); send this one after it")
        ack = await ack_for(ws, "k1", "ack", tries=200)
        assert ack["ok"] is False and ack["result"] == -1
        assert ack["text"].startswith("Pack 2 (node 41) off: no answer from PX4 in 1 s.")
        # Timed out: its late ack may still come and would be taken for the next
        # command's, so the next one waits out the late window...
        await send(ws, type="command", id="k3", name="pack", args={"node": 43, "action": "on"})
        assert (await ack_for(ws, "k3", "ack", tries=200))["ok"] is False
        await asyncio.sleep(0.7)
        # ...and then goes.
        await send(ws, type="command", id="k4", name="pack", args={"node": 43, "action": "on"})
        assert (await ack_for(ws, "k4", "ack", tries=200))["text"].startswith("Pack 4 (node 43) on: no answer")

    run_ws(bridge, ports, scenario, settle=0.4, stop=stop)
    assert seen == [(41.0, 0.0, 0), (43.0, 1.0, 0)]


def test_a_console_without_command_cannot_switch_a_pack(ports):
    from _helpers import ack_for, run_ws, send, ws_bridge

    async def scenario(ws):
        await send(ws, type="command", id="k1", name="pack", args={"node": 41, "action": "on"})
        ack = await ack_for(ws, "k1", "ack", tries=200)
        assert (ack["ok"], ack["text"]) == (False, "not commander")

    run_ws(ws_bridge(ports), ports, scenario)

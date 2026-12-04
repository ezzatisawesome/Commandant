"""Pack failures reach the operator, named and saved (packs.py).

PX4 sends each pack's BMS status as a DEBUG_FLOAT_ARRAY named "BMS", which gs
used to ignore: the operator saw PX4's six phrases for 26 faults, "failed to
arm" for every reason a pack was off, and nothing at all for a pack that had
stopped charging.
"""

from __future__ import annotations

import json
import os

os.environ.setdefault("MAVLINK20", "1")

from pymavlink.dialects.v20 import common as m                   # noqa: E402

from gs import packs                                             # noqa: E402
from gs.bridge import Bridge                                     # noqa: E402

from test_flight_ready import RecordingConn, _heartbeat, _msg    # noqa: E402

ON = packs.F_CHARGE | packs.F_DISCHARGE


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
    """Through the wire encoding, not a stand-in object: float32 millivolts,
    the name's padding and the 16-bit split of the fault word included."""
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


def test_a_layout_below_version_1_is_ignored_without_error(capsys):
    b, conn, said = _bridge()
    _hear(b, conn, version=0)
    b._on_mav(conn, _msg("DEBUG_FLOAT_ARRAY", name="BMS", array_id=41, data=[float("nan")] * 58))
    b._on_mav(conn, _msg("DEBUG_FLOAT_ARRAY", name="BMS", array_id=41, data=[1.0] * 5))
    assert packs.decode(_data(version=0)) is None
    assert packs.decode(_data(version=2) + [7.0]) is not None        # the layout only grows
    assert not any(k.startswith("pack") for k in b.latest) and _events(said) == []
    assert b.handler_errors == 0
    _hear(b, conn, node=7)                           # not a pack's node id: said once, not shown
    _hear(b, conn, node=7)
    assert capsys.readouterr().out.count("ignoring a BMS array from node 7") == 1
    assert not any(k.startswith("pack") for k in b.latest)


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
    assert "Wait out the lockout" in lockout["do"] and "allowed while armed" in lockout["do"]
    assert sc["what"].startswith("Pack 2 raised SC: short circuit on discharge")
    assert sc["codes"]["bit"] == 6 and sc["codes"]["faults"] == 64 and sc["severity"] == packs.CRITICAL

    # The fault clears and the lockout ends: the pack is off, and says so.
    _hear(b, conn, state=0, flags=0, uptime=640)
    assert _events(said)[3:] == [("state", None), ("fault_cleared", "SC")]
    assert "is off" in said[-2]["what"] and "send on" in said[-2]["do"]
    assert said[-1]["do"] == "Send on if it should be on."

    # A fault this gs has no name for is still said, by its bit.
    _hear(b, conn, state=0, flags=0, faults=1 << 30, uptime=641)
    assert _events(said)[-1] == ("fault_raised", "BIT30") and said[-1]["codes"]["bit"] == 30


def test_off_in_the_air_is_critical_and_on_the_ground_a_warning():
    for armed, severity in ((128, packs.CRITICAL), (0, packs.WARNING)):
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


def test_the_charge_switch_opening_on_a_charge_only_fault(monkeypatch):
    import gs.bridge as B
    t = [B._mono_ms()]
    monkeypatch.setattr(B, "_mono_ms", lambda: t[0])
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


def test_a_pack_going_silent_and_returning(monkeypatch):
    import gs.bridge as B
    t = [B._mono_ms()]
    monkeypatch.setattr(B, "_mono_ms", lambda: t[0])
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


def test_a_reopened_link_forgets_the_last_vehicles_packs():
    b, conn, said = _bridge()
    _hear(b, conn)
    b._on_reopen()
    assert not any(k.startswith("pack") for k in b.latest) and not b._pack_watch.packs


def test_every_fault_has_words(tmp_path):
    """26 faults in the firmware's bit order, each with a meaning and an action."""
    assert [f[0] for f in packs.FAULTS][:8] == ["OV", "UV", "PACK_OV", "PACK_UV", "OC_CHG", "OC_DIS", "SC", "OT"]
    assert len(packs.FAULTS) == 26 and packs.FAULTS[25][0] == "THERM_FAIL" and packs.FAULTS[16][0] == "3V3_UV"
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
    lines = [json.loads(l) for l in path.read_text().splitlines()]
    assert [l["kind"] for l in lines] == ["pack", "pack", "statustext", "refusal", "refusal"]
    for l in lines:
        assert l["t"] > 1_600_000_000_000 and l["time"].endswith("Z") and l["tUs"] > 0
    lockout, sc, text, denied, not_commander = lines
    assert (sc["event"], sc["pack"], sc["codes"]["fault"]) == ("fault_raised", 2, "SC")
    assert sc["what"] and sc["now"] and sc["do"] and sc["severity"] == packs.CRITICAL
    assert lockout["event"] == "state" and "type" not in lockout
    assert (text["severity"], text["text"]) == (2, "Cell fault. Land now!")
    assert (denied["asked"], denied["text"], denied["result"], denied["reply"]) == ("command arm", "denied", 4, "ack")
    assert (not_commander["asked"], not_commander["text"]) == ("param_set FW_AIRSPD_TRIM", "not commander")
    st = b.flight_log.status()
    assert st["eventsPath"] == str(path) and st["eventRecords"] == 5
    b.flight_log.stop()
    b.flight_log.write_event("statustext", text="after the log closed")     # dropped, not raised
    assert len(path.read_text().splitlines()) == 5

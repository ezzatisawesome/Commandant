"""The Setup page's commands as gs sends them, and what gs refuses: a calibration and an actuator test only while
disarmed, an MPPT output off only while disarmed, a Setup param write only while disarmed, one MPPT request in
flight, and an MPPT setting counted done only when the MPPT reports back the value sent."""

from __future__ import annotations

import asyncio

import pytest
from pymavlink.dialects.v20 import common as m

import gs.bridge as B
from gs import mppt
from gs import protocol as P

from _helpers import RecordingConn, heartbeat, msg as _msg, stub_bridge


# --- what goes out -----------------------------------------------------------------------------------------
@pytest.mark.parametrize("what,params", [
    ("gyro", [1, 0, 0, 0, 0, 0, 0]), ("mag", [0, 1, 0, 0, 0, 0, 0]), ("accel", [0, 0, 0, 0, 1, 0, 0]),
    ("level", [0, 0, 0, 0, 2, 0, 0]), ("airspeed", [0, 0, 0, 0, 0, 2, 0]),
])
def test_each_calibration_is_px4s_preflight_calibration(what, params):
    assert B.build_command("calibrate", {"what": what}) == (241, [float(p) for p in params])


def test_cancelling_a_calibration_is_all_zeros_and_an_unknown_one_is_refused():
    assert B.build_command("calibrate_cancel", {}) == (241, [0.0] * 7)
    with pytest.raises(ValueError, match="calibrate what"):
        B.build_command("calibrate", {"what": "compass_motor"})


@pytest.mark.parametrize("kind,n,func", [("motor", 1, 1), ("motor", 8, 8), ("servo", 1, 33), ("servo", 6, 38)])
def test_an_actuator_test_names_the_mavlink_output_function(kind, n, func):
    cmd, p = B.build_command("actuator_test", {"kind": kind, "n": n, "value": 0.5, "seconds": 2,
                                               "confirm": P.MOTOR_TEST_CONFIRM})
    assert (cmd, p) == (310, [0.5, 2.0, 0, 0, float(func), 0, 0])


@pytest.mark.parametrize("args,why", [
    ({"kind": "motor", "n": 1, "value": -0.5}, "motor value must be 0..1"),
    ({"kind": "servo", "n": 1, "value": 1.5}, "servo value must be -1..1"),
    ({"kind": "servo", "n": 9, "value": 0}, "servo 1..8"),
    ({"kind": "servo", "n": 1, "value": 0, "seconds": 4}, "seconds must be above 0 and at most 3"),
    ({"kind": "esc", "n": 1, "value": 0}, "kind must be motor or servo"),
])
def test_an_actuator_test_gs_can_prove_wrong_is_refused(args, why):
    with pytest.raises(ValueError, match=why):
        B.build_command("actuator_test", args)


@pytest.mark.parametrize("name,args", [
    ("calibrate", {"what": "accel"}), ("calibrate_cancel", {}),
    ("actuator_test", {"kind": "servo", "n": 1, "value": 0}),
    ("mppt", {"node": 124, "field": "output", "value": 0}),
    ("mppt", {"node": 124, "field": "vout_set", "value": 25.0}),
    ("mppt", {"node": 124, "field": "cvt_set", "value": 20.0}),
    ("mppt", {"node": 124, "field": "algorithm", "value": 2}),
    ("mppt", {"node": 124, "field": "dcdc_en", "value": 0}),
    ("pack", {"node": 41, "action": "off"}),
])
def test_what_moves_or_cuts_power_is_refused_unless_known_disarmed(name, args):
    assert B.armed_refusal(name, args, False) is None
    assert "armed" in B.armed_refusal(name, args, True)
    assert "not known to be disarmed" in B.armed_refusal(name, args, None)


def test_flying_commands_and_switching_power_back_on_are_not_held_to_disarmed():
    assert B.armed_refusal("rtl", {}, True) is None
    assert B.armed_refusal("mppt", {"node": 124, "field": "output", "value": 1}, True) is None
    assert B.armed_refusal("mppt", {"node": 124, "field": "dcdc_en", "value": 1}, True) is None
    assert B.armed_refusal("pack", {"node": 41, "action": "on"}, True) is None       # a recovery
    assert B.armed_refusal("pack", {"node": 41, "action": "clear"}, True) is None


# --- the MPPTs ---------------------------------------------------------------------------------------------
@pytest.mark.parametrize("field,value,code", [("output", 1, 1), ("vout_set", 25.0, 2), ("dcdc_en", 0, 3),
                                              ("algorithm", 3, 4), ("cvt_set", 24.5, 5)])
def test_an_mppt_command_is_the_relays_user_1(field, value, code):
    assert B.build_command("mppt", {"node": 124, "field": field, "value": value}) == \
        (31010, [124.0, float(code), float(value), 0, 0, 0, 0])


@pytest.mark.parametrize("args,why", [
    ({"node": 0, "field": "output", "value": 1}, "node id 1..127"),
    ({"node": 124, "field": "vmax", "value": 1}, "field must be one of"),
    ({"node": 124, "field": "output", "value": 2}, "1 \\(on\\) or 0 \\(off\\)"),
    ({"node": 124, "field": "algorithm", "value": 1}, "algorithm must be one of 0, 2, 3"),
    ({"node": 124, "field": "vout_set", "value": float("nan")}, "finite number"),
])
def test_an_mppt_command_gs_can_prove_wrong_is_refused(args, why):
    with pytest.raises(ValueError, match=why):
        B.build_command("mppt", args)


def test_an_mppt_setting_is_confirmed_only_by_the_value_it_reports_back():
    p = [124.0, 2.0, 25.0, 0, 0, 0, 0]
    assert mppt.ack_text(p, 0, 25000) == (True, "MPPT 124 vout_set = 25 V: confirmed, the MPPT reports 25")
    ok, text = mppt.ack_text(p, 0, 24800)
    assert not ok and "PX4 accepted it but the MPPT reports 24.8 (24800), not 25 (25000)" in text


def test_px4s_denial_is_said_with_its_own_words():
    ok, text = mppt.ack_text([124.0, 2.0, 26.0, 0, 0, 0, 0], 2, 0, "MPPT 124: vout_set 26.0 above UAVCAN_MPPT_VMAX 25.2")
    assert not ok
    assert text.startswith("MPPT 124 vout_set = 26 V: PX4 denied it")
    assert text.endswith("PX4 said: MPPT 124: vout_set 26.0 above UAVCAN_MPPT_VMAX 25.2")
    assert mppt.ack_text([124.0, 1.0, 1.0, 0, 0, 0, 0], 4, 0)[1].endswith(
        "the MPPT did not answer (a wrong node id, or the MPPT is off the bus)")


def _mppt_px4(acks, seen):
    """A fake PX4 that answers each USER_1 with the next (result, result_param2), or not at all."""
    def on_msg(px4, got):
        if got.get_type() == "COMMAND_LONG" and got.command == P.MAV_CMD_MPPT:
            seen.append((got.param1, got.param2, got.param3, got.confirmation))
            if acks:
                result, value = acks.pop(0)
                px4.mav.command_ack_send(got.command, result, 1, value, 255, 0)
    return on_msg


def test_an_mppt_command_goes_out_once_and_is_judged_by_its_readback(ports, monkeypatch):
    from _helpers import ack_for, claim, run_ws, send, start_px4, ws_bridge
    monkeypatch.setattr(mppt, "ACK_WAIT_MS", 800)
    seen = []
    bridge = ws_bridge(ports)
    stop = start_px4(ports["mav"], _mppt_px4([(0, 25000), (0, 24000)], seen))

    async def scenario(ws):
        assert (await claim(ws))["ok"] is True
        await asyncio.sleep(0.4)          # a heartbeat says disarmed
        await send(ws, type="command", id="m1", name="mppt", args={"node": 124, "field": "vout_set", "value": 25.0})
        # One MPPT request at a time: the second is refused while the first waits.
        await send(ws, type="command", id="m2", name="mppt", args={"node": 125, "field": "vout_set", "value": 25.0})
        held = await ack_for(ws, "m2", "ack", tries=200)
        assert held["ok"] is False and held["text"].startswith("the previous MPPT command is still waiting")
        ok = await ack_for(ws, "m1", "ack", tries=200)
        assert (ok["ok"], ok["text"]) == (True, "MPPT 124 vout_set = 25 V: confirmed, the MPPT reports 25")
        await send(ws, type="command", id="m3", name="mppt", args={"node": 124, "field": "cvt_set", "value": 25.0})
        bad = await ack_for(ws, "m3", "ack", tries=200)
        assert bad["ok"] is False and "reports 24 (24000), not 25 (25000)" in bad["text"]

    run_ws(bridge, ports, scenario, settle=0.4, stop=stop)
    assert [s[:3] for s in seen] == [(124.0, 2.0, 25.0), (124.0, 5.0, 25.0)]
    assert all(s[3] == 0 for s in seen)      # sent once each, never resent


def test_a_calibration_is_refused_while_armed_and_never_reaches_px4(ports):
    from _helpers import ack_for, claim, run_ws, send, start_px4, ws_bridge
    seen = []
    bridge = ws_bridge(ports)
    stop = start_px4(ports["mav"], lambda px4, got: seen.append(got.get_type()) if got.get_type() == "COMMAND_LONG"
                     and got.command == 241 else None, base_mode=m.MAV_MODE_FLAG_SAFETY_ARMED)

    async def scenario(ws):
        assert (await claim(ws))["ok"] is True
        await asyncio.sleep(0.4)
        await send(ws, type="command", id="c1", name="calibrate", args={"what": "accel"})
        ack = await ack_for(ws, "c1", "ack", tries=200)
        assert (ack["ok"], ack["text"]) == (False, "refused: the vehicle is armed; calibrate only while disarmed")
        await send(ws, type="param_set", id="p1", name="RC1_MIN", value=1000, ptype=9)
        pa = await ack_for(ws, "p1", "param_ack", tries=200)
        assert pa["ok"] is False and pa["text"] == "refused: the vehicle is armed; RC1_MIN is written only while disarmed"

    run_ws(bridge, ports, scenario, settle=0.4, stop=stop)
    assert seen == []


def test_a_console_without_command_cannot_calibrate_or_set_an_mppt(ports):
    from _helpers import ack_for, run_ws, send, ws_bridge

    async def scenario(ws):
        for i, (name, args) in enumerate([("calibrate", {"what": "gyro"}),
                                          ("mppt", {"node": 124, "field": "output", "value": 1}),
                                          ("actuator_test", {"kind": "servo", "n": 1, "value": 0})]):
            await send(ws, type="command", id=f"x{i}", name=name, args=args)
            ack = await ack_for(ws, f"x{i}", "ack", tries=200)
            assert (ack["ok"], ack["text"]) == (False, "not commander")

    run_ws(ws_bridge(ports), ports, scenario)


# --- the radio, in the frame -------------------------------------------------------------------------------
def test_rc_channels_reach_the_frame_raw_with_no_value_as_null():
    b = stub_bridge()
    conn = RecordingConn()
    chans = {f"chan{i}_raw": 0 for i in range(1, 19)}
    chans.update(chan1_raw=1500, chan2_raw=1000, chan3_raw=2000, chan4_raw=65535)
    b._on_mav(conn, _msg("RC_CHANNELS", chancount=3, rssi=200, **chans))
    L = b.latest
    assert (L["rcCount"], L["rcRssi"], L["rc1"], L["rc2"], L["rc3"], L["rc4"]) == (3, 200, 1500, 1000, 2000, None)
    b._on_mav(conn, _msg("RC_CHANNELS", chancount=0, rssi=255, **{f"chan{i}_raw": 0 for i in range(1, 19)}))
    assert (b.latest["rcCount"], b.latest["rcRssi"], b.latest["rc1"]) == (0, None, None)


def _rc_channels(**over):
    chans = {f"chan{i}_raw": 0 for i in range(1, 19)}
    chans.update(over)
    return _msg("RC_CHANNELS", chancount=8, rssi=90, **chans)


def _rc_requests(conn):
    return [args[5] for args in conn.mav.of("command_long_send")
            if args[2] == m.MAV_CMD_SET_MESSAGE_INTERVAL and int(args[4]) == m.MAVLINK_MSG_ID_RC_CHANNELS]


def test_gs_asks_for_the_radio_at_rc_hz_until_it_arrives(monkeypatch):
    """PX4 sends a GCS RC_CHANNELS at 5 Hz at most: gs asks for RC_HZ itself, and stops once the sticks arrive."""
    t = [100_000]
    monkeypatch.setattr(B, "_mono_ms", lambda: t[0])
    b = stub_bridge()
    conn = RecordingConn()
    b._on_mav(conn, heartbeat(), now=t[0])
    assert _rc_requests(conn) == [int(1e6 / B.RC_HZ)]
    for _ in range(5):                       # arriving: no re-ask however many heartbeats follow
        t[0] += 60_000
        b._on_mav(conn, _rc_channels(chan1_raw=1500), now=t[0])
        b._on_mav(conn, heartbeat(), now=t[0])
    assert len(_rc_requests(conn)) == 1


def test_the_radio_requests_ack_is_gss_own_not_an_operators(monkeypatch):
    """gs's RC_CHANNELS request is a SET_MESSAGE_INTERVAL like an operator's `stream`: its ACK must not answer
    the operator's command sent after it."""
    from _helpers import bridge_with_loop
    t = [100_000]
    monkeypatch.setattr(B, "_mono_ms", lambda: t[0])
    b, emitted = bridge_with_loop(mavlink_endpoint="udpin:127.0.0.1:1")
    conn = RecordingConn()
    b._on_mav(conn, heartbeat(), now=t[0])
    assert _rc_requests(conn), "gs did not ask for RC_CHANNELS"
    own = len(b._internal_sent[m.MAV_CMD_SET_MESSAGE_INTERVAL])
    t[0] += 10
    b._cmd_queue.put({"id": "op", "mav_cmd": m.MAV_CMD_SET_MESSAGE_INTERVAL,
                      "params": [float(m.MAVLINK_MSG_ID_ATTITUDE), 1e5, 0, 0, 0, 0, 0]})
    b._service_commands(conn)
    for _ in range(own):
        b._on_command_ack(conn, t[0], _ack(m.MAV_CMD_SET_MESSAGE_INTERVAL, m.MAV_RESULT_ACCEPTED))
    assert not _reports(emitted) and "op" in b._pending
    b._on_command_ack(conn, t[0], _ack(m.MAV_CMD_SET_MESSAGE_INTERVAL, m.MAV_RESULT_ACCEPTED))
    assert [r["id"] for r in _reports(emitted)] == ["op"]


def test_the_sticks_reach_a_console_with_their_age(monkeypatch):
    """Forwarded: the frame carries every channel raw, the RSSI and the `rc` age a console calls RC lost by."""
    t = [100_000]
    monkeypatch.setattr(B, "_mono_ms", lambda: t[0])
    b = stub_bridge()
    conn = RecordingConn()
    b._on_mav(conn, heartbeat(), now=t[0])
    b._on_mav(conn, _rc_channels(chan1_raw=1100, chan2_raw=1900, chan5_raw=2000), now=t[0])
    t[0] += 700
    f = b._frame()
    assert (f["rc1"], f["rc2"], f["rc5"], f["rc9"], f["rcCount"], f["rcRssi"]) == (1100, 1900, 2000, None, 8, 90)
    assert f["ages"]["rc"] == 700


def test_the_rc_receiver_as_px4_sees_it():
    b = stub_bridge()
    conn = RecordingConn()
    rc = m.MAV_SYS_STATUS_SENSOR_RC_RECEIVER
    for present, health, said in ((0, 0, None), (rc, rc, "ok"), (rc, 0, "fail")):
        b._on_mav(conn, _msg("SYS_STATUS", onboard_control_sensors_present=present, onboard_control_sensors_enabled=0,
                             onboard_control_sensors_health=health, battery_remaining=-1))
        assert b.latest["rcReceiver"] == said


@pytest.mark.parametrize("name", ["CAL_ACC0_XOFF", "SENS_BOARD_X_OFF", "SENS_DPRES_OFF", "RC1_MIN", "RC12_REV",
                                  "RC_MAP_FLTMODE", "COM_FLTMODE3", "PWM_MAIN_FUNC1", "PWM_AUX_DIS2",
                                  "HIL_ACT_FUNC4", "CA_SV_CS0_TYPE"])
def test_a_param_that_changes_what_flies_is_refused_by_name_unless_known_disarmed(name):
    assert B.param_armed_refusal(name, False) is None
    assert "armed; " + name in B.param_armed_refusal(name, True)
    assert "not known to be disarmed" in B.param_armed_refusal(name, None)


@pytest.mark.parametrize("name", ["FW_AIRSPD_TRIM", "NAV_RCL_ACT", "COM_RC_LOSS_T", "MPC_XY_VEL_MAX"])
def test_a_tuning_param_is_not_held_to_disarmed(name):
    assert B.param_armed_refusal(name, True) is None


def test_param_set_while_armed_is_refused_without_any_client_flag():
    import json

    class Sock:
        remote_address = ("127.0.0.1", 1)

        def __init__(self):
            self.sent = []

        async def send(self, raw):
            self.sent.append(json.loads(raw))

    async def scenario():
        b = stub_bridge()
        b._loop = asyncio.get_running_loop()
        b.latest["armed"] = True
        pilot = Sock()
        await b._on_ws_message(pilot, json.dumps({"type": "claim", "id": "c1"}))
        await b._on_ws_message(pilot, json.dumps({"type": "param_set", "id": "p1", "name": "RC_MAP_ROLL", "value": 2}))
        assert pilot.sent[-1]["ok"] is False and "RC_MAP_ROLL is written only while disarmed" in pilot.sent[-1]["text"]
        assert b._param_queue.empty()
        await b._on_ws_message(pilot, json.dumps({"type": "param_set", "id": "p2", "name": "FW_AIRSPD_TRIM", "value": 12}))
        assert b._param_queue.get_nowait()["name"] == "FW_AIRSPD_TRIM"

    asyncio.run(scenario())


def test_a_motor_test_needs_its_confirmation_from_gs_itself():
    with pytest.raises(ValueError, match="PROPOFF"):
        B.build_command("actuator_test", {"kind": "motor", "n": 1, "value": 0.2, "seconds": 2})
    with pytest.raises(ValueError, match="PROPOFF"):
        B.build_command("actuator_test", {"kind": "motor", "n": 1, "value": 0.2, "seconds": 2, "confirm": "yes"})
    B.build_command("actuator_test", {"kind": "servo", "n": 1, "value": 0.2, "seconds": 2})    # a servo needs none


def test_a_resent_actuator_test_asks_only_for_what_is_left_of_its_one_hold(monkeypatch):
    b = stub_bridge()
    conn = RecordingConn()
    clock = [10_000]
    monkeypatch.setattr(B, "_mono_ms", lambda: clock[0])
    cmd, params = B.build_command("actuator_test", {"kind": "motor", "n": 1, "value": 0.2, "seconds": 3,
                                                    "confirm": P.MOTOR_TEST_CONFIRM})
    b._cmd_queue.put({"id": "t1", "mav_cmd": cmd, "params": params})
    sent = lambda: [c for c in conn.mav.of("command_long_send")]
    b._service_commands(conn)
    clock[0] += B.CMD_RETRY_MS
    b._service_commands(conn)
    clock[0] += B.CMD_RETRY_MS
    b._service_commands(conn)
    holds = [c[4 + 1] for c in sent()]           # param2 (seconds) of each send
    assert len(holds) >= 2 and holds[0] == 3.0
    assert all(h <= 3.0 - (i * B.CMD_RETRY_MS) / 1000 + 1e-9 for i, h in enumerate(holds))
    # Past the one hold nothing more goes out, and the command times out.
    clock[0] += 5_000
    b._service_commands(conn)
    n = len(sent())
    clock[0] += B.CMD_RETRY_MS
    b._service_commands(conn)
    assert len(sent()) == n and "t1" not in b._pending


# --- whose ack is it --------------------------------------------------------------------------------------
def _ack(cmd, result):
    return _msg("COMMAND_ACK", command=cmd, result=result, target_system=255, target_component=190)


def _reports(emitted):
    return [args[0] for fn, args in emitted if fn == "_emit_ack"]


def test_a_cancel_told_busy_by_commander_waits_for_the_calibrations_own_answer():
    from _helpers import bridge_with_loop
    b, emitted = bridge_with_loop()
    conn = RecordingConn()
    b._emit_statustext(6, "[cal] calibration started: 2 accel")
    b._cmd_queue.put({"id": "cancel", "mav_cmd": 241, "params": [0.0] * 7})
    b._service_commands(conn)
    b._on_command_ack(conn, 0, _ack(241, m.MAV_RESULT_TEMPORARILY_REJECTED))
    reports = _reports(emitted)
    assert reports[-1]["final"] is False and "cancel pending" in reports[-1]["text"]
    assert "cancel" in b._pending
    b._on_command_ack(conn, 0, _ack(241, m.MAV_RESULT_ACCEPTED))
    reports = _reports(emitted)
    assert reports[-1]["ok"] is True and reports[-1]["final"] is True and "cancel" not in b._pending


def test_a_cancel_is_done_when_px4_says_the_calibration_was_cancelled():
    from _helpers import bridge_with_loop
    b, emitted = bridge_with_loop()
    conn = RecordingConn()
    b._emit_statustext(6, "[cal] calibration started: 2 gyro")
    b._cmd_queue.put({"id": "cancel", "mav_cmd": 241, "params": [0.0] * 7})
    b._service_commands(conn)
    b._on_command_ack(conn, 0, _ack(241, m.MAV_RESULT_TEMPORARILY_REJECTED))
    b._emit_statustext(6, "[cal] calibration cancelled")
    reports = _reports(emitted)
    assert reports[-1] == {"id": "cancel", "ok": True, "result": 0, "text": "calibration cancelled", "final": True}


def test_gs_own_stream_requests_do_not_answer_an_operators_command(monkeypatch):
    from _helpers import bridge_with_loop
    b, emitted = bridge_with_loop()
    conn = RecordingConn()
    clock = [5_000]
    monkeypatch.setattr(B, "_mono_ms", lambda: clock[0])
    b._request_message(conn, 1, 1, 33)                 # gs's own SET_MESSAGE_INTERVAL
    clock[0] += 10
    mav_cmd, params = B.build_command("set_message_interval", {"msgId": 30, "hz": 10})
    b._cmd_queue.put({"id": "op", "mav_cmd": mav_cmd, "params": params})
    b._service_commands(conn)
    b._on_command_ack(conn, clock[0], _ack(mav_cmd, m.MAV_RESULT_DENIED))      # gs's own request's answer
    assert "op" in b._pending
    b._on_command_ack(conn, clock[0], _ack(mav_cmd, m.MAV_RESULT_ACCEPTED))
    reports = _reports(emitted)
    assert reports[-1]["id"] == "op" and reports[-1]["ok"] is True

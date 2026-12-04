"""Faults found reviewing gs for multi-day runs (2026-12-03); each test fails before its fix."""

from __future__ import annotations

import asyncio

import pytest

from gs import bridge as bridgemod
from gs.bridge import SIM_TRUTH_KEYS

from _helpers import RecordingConn, bridge_with_loop, m, msg, recv_until
from test_practice import console, feed_sim, run_bridge


def _failed(emitted):
    return [a[0] for _fn, a in emitted if a and isinstance(a[0], dict) and a[0].get("ok") is False]


# --- a write queued for a link that was not there ----------------------------

def test_writes_queued_while_the_link_was_down_are_refused_not_sent_later():
    """An arm pressed at a dead link waited in the queue and was carried out minutes later, on
    whichever aircraft answered when a link came up."""
    b, emitted = bridge_with_loop()
    conn = RecordingConn()
    b._cmd_queue.put({"id": "arm", "mav_cmd": m.MAV_CMD_COMPONENT_ARM_DISARM, "params": [1] + [0] * 6})
    b._param_queue.put({"kind": "set", "id": "p", "name": "FW_AIRSPD_TRIM", "value": 15.0, "ptype": 9})
    b._mission_queue.put({"kind": "push", "id": "u", "items": [{"kind": "rtl"}],
                          "mtype": m.MAV_MISSION_TYPE_MISSION, "rtype": "mission",
                          "ack_type": "mission_ack"})
    b._mission_queue.put({"kind": "set_current", "id": "s", "seq": 3})
    b._misc_queue.put({"kind": "stream", "msgId": 30, "hz": 10})

    b._on_reopen()                      # what _open_with_retry does once a link is up
    for service in (b._service_commands, b._service_params, b._service_misc, b._service_missions):
        service(conn)

    sent = set(conn.mav.names())
    assert not sent & {"command_long_send", "param_set_send", "mission_count_send",
                       "mission_set_current_send"}, sent
    assert b._pending == {} and b._param_set_pending == {} and b._mission is None
    # Each was answered, so no console is left waiting on a verdict.
    assert {e["id"] for e in _failed(emitted)} == {"arm", "p", "u", "s"}, emitted


def test_reads_queued_while_the_link_was_down_still_run():
    """A read is harmless late, and a console asks for the parameters and the plan as it connects."""
    b, emitted = bridge_with_loop()
    conn = RecordingConn()
    b._param_queue.put({"kind": "refresh"})
    b._mission_queue.put({"kind": "pull", "mtype": m.MAV_MISSION_TYPE_FENCE,
                          "rtype": "fence", "ack_type": "fence_ack"})
    b._on_reopen()
    b._service_params(conn)
    b._service_missions(conn)
    assert {"param_request_list_send", "mission_request_list_send"} <= set(conn.mav.names())


# --- a value kept from a stream that stopped ---------------------------------

def test_heading_climb_and_groundspeed_each_have_one_owner_and_no_timer(monkeypatch):
    """Sources used to swap on a 5 s freshness timer: when PX4 lost its global position the
    frame showed the climb rate of the last fix as current (MAVLINK_OWNER)."""
    clock = [bridgemod._mono_ms()]
    monkeypatch.setattr(bridgemod, "_mono_ms", lambda: clock[0])
    b, _ = bridge_with_loop()
    conn = RecordingConn()
    b._on_mav(conn, msg("GLOBAL_POSITION_INT", time_boot_ms=600000, lat=373985511,
                         lon=-1221488530, alt=233400, relative_alt=124400, hdg=9000,
                         vx=1500, vy=0, vz=-300))
    hud = dict(airspeed=15.0, throttle=60, alt=233.0)
    b._on_mav(conn, msg("VFR_HUD", groundspeed=9.0, climb=-2.0, heading=270, **hud))
    assert (b.latest["groundspeed"], b.latest["climb"], b.latest["heading"]) == (15.0, -2.0, 270)

    clock[0] += bridgemod.STREAM_STALE_MS + 1       # ...and then the position stops
    b._on_mav(conn, msg("VFR_HUD", groundspeed=9.0, climb=-1.0, heading=280, **hud))
    assert (b.latest["groundspeed"], b.latest["climb"], b.latest["heading"]) == (15.0, -1.0, 280)
    assert clock[0] - b._src_at["position"] > bridgemod.STREAM_STALE_MS     # and its age says so
    assert set(bridgemod.MAVLINK_OWNER) == {"heading", "climb", "groundspeed",
                                            "aileron", "elevator", "rudder"}
    assert not hasattr(bridgemod, "HIL_CONTROLS_FRESH_MS")


def test_heading_follows_vfr_hud_on_a_vehicle_with_no_position():
    """Before GPS lock PX4 sends no GLOBAL_POSITION_INT, and VFR_HUD's heading was taken once
    and never again: the compass frozen at its first reading."""
    b, _ = bridge_with_loop()
    conn = RecordingConn()
    hud = dict(airspeed=0.0, throttle=0, alt=10.0, groundspeed=0.0, climb=0.0)
    b._on_mav(conn, msg("VFR_HUD", heading=10, **hud))
    b._on_mav(conn, msg("VFR_HUD", heading=200, **hud))
    assert b.latest["heading"] == 200 and "groundspeed" not in b.latest


# --- the blind drill ----------------------------------------------------------

def test_the_history_a_crew_console_gets_on_connect_is_blind_too(ports):
    """The `history` sent on connect carried the COMMANDER's last two minutes of frames: a
    drill's modelled wind and irradiance, handed to anyone who reloaded the page."""
    async def scenario(ws, bridge, seen):
        assert await recv_until(ws, lambda x: x.get("type") == "telemetry" and x.get("connected"))
        await feed_sim(ports, windN=3.0, windE=-1.0, windD=0.0, irradiance=420.0, genW=80.0)
        assert await recv_until(ws, lambda x: x.get("type") == "telemetry" and "irradiance" in x)
        await asyncio.sleep(0.6)        # at least two history frames carry it now
        async with console(ports) as crew:
            history = await recv_until(crew, lambda x: x.get("type") == "history")
        assert history is not None and history["frames"], history
        assert any("genW" in f for f in history["frames"]), "the feed never reached the history"
        leaked = {k for f in history["frames"] for k in f} & SIM_TRUTH_KEYS
        assert not leaked, f"the crew's history carried the sim's truth: {sorted(leaked)}"
    run_bridge(ports, True, scenario)


# --- an error path that throws -------------------------------------------------

def test_an_mppt_report_with_a_non_finite_fault_word_is_not_a_handler_error():
    """`int(nan)` raised out of the state fold on every report: a traceback a second for the
    whole flight, and that MPPT's readings never shown."""
    b, _ = bridge_with_loop()
    data = [1.0, float("nan"), 41.5, 30.1, 4.2, 126.4, 25.0, 5.0, 125.0] + [0.0] * 49
    b.mppts = (42,)
    b._on_mav(RecordingConn(), msg("DEBUG_FLOAT_ARRAY", name="MPPT", array_id=42, data=data))
    assert b.latest["mppt1Node"] == 42 and b.latest["mppt1InV"] == 30.1
    assert b.latest["mppt1Faults"] is None


def test_a_mission_item_that_is_not_an_object_is_refused_in_words():
    """The type check sat after the first `item.get(...)`: a string in `items` came back to
    the console as "'str' object has no attribute 'get'"."""
    with pytest.raises(ValueError, match="mission item must be an object"):
        bridgemod.mission_item_fields(0, "waypoint")


# --- an owed echo that never comes ---------------------------------------------

def _cmd_ack(command, result=m.MAV_RESULT_ACCEPTED):
    return msg("COMMAND_ACK", command=command, result=result, target_system=0, target_component=0)


def test_an_echo_that_never_comes_costs_one_retry_not_every_command_after(monkeypatch):
    """The echo ACK owed to a command resolved on its second send never comes when the first
    SEND was lost; the stale entry swallowed the next arm/disarm's genuine ACK, and so on:
    every one after a single lost frame went out twice."""
    monkeypatch.setattr(bridgemod, "CMD_RETRY_MS", 0)
    b, emitted = bridge_with_loop()
    conn = RecordingConn()
    arm = m.MAV_CMD_COMPONENT_ARM_DISARM
    sends = lambda: len(conn.mav.of("command_long_send"))

    b._cmd_queue.put({"id": "arm", "mav_cmd": arm, "params": [1] + [0] * 6})
    b._service_commands(conn)            # lost on the air
    b._service_commands(conn)            # the retry
    b._on_mav(conn, _cmd_ack(arm))       # its one and only ACK
    assert "arm" not in b._pending

    b._cmd_queue.put({"id": "disarm", "mav_cmd": arm, "params": [0] * 7})
    b._service_commands(conn)
    b._on_mav(conn, _cmd_ack(arm))       # taken for the echo: one retry, as designed
    b._service_commands(conn)
    b._on_mav(conn, _cmd_ack(arm))
    assert "disarm" not in b._pending

    before = sends()
    b._cmd_queue.put({"id": "arm2", "mav_cmd": arm, "params": [1] + [0] * 6})
    b._service_commands(conn)
    b._on_mav(conn, _cmd_ack(arm))
    assert "arm2" not in b._pending, "the third command's ACK was swallowed too"
    assert sends() == before + 1

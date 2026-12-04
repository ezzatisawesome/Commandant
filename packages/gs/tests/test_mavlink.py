"""MAVLink -> WS decode path: synthesize real MAVLink 2 packets with pymavlink,
feed them to the daemon's UDP input, and assert the decoded WebSocket frame.

Exercises the exact ingest path (recv_match on real bytes, per-message decode,
source arbitration) without needing Docker/PX4. Mirrors how PX4 SITL unicasts its
GCS stream to the daemon's port.
"""

from __future__ import annotations

import asyncio
import json
import math
import threading
import struct
import time

import websockets

# Importing the bridge first sets MAVLINK20=1, so pymavlink loads the v2 dialect.
from gs.bridge import Bridge
from pymavlink import mavutil

GS_MAV_PORT = 14998
GS_WS_PORT = 8798


def _sender():
    return mavutil.mavlink_connection(
        f"udpout:127.0.0.1:{GS_MAV_PORT}", source_system=1, source_component=1
    )


def test_mavlink_to_ws_decode():
    bridge = Bridge(
        mavlink_endpoint=f"udpin:127.0.0.1:{GS_MAV_PORT}",
        json_port=14997,  # unused here
        ws_port=GS_WS_PORT,
    )
    threading.Thread(target=bridge._mav_loop, daemon=True).start()

    async def scenario():
        serve_task = asyncio.create_task(bridge._serve())
        await asyncio.sleep(0.3)
        tx = _sender()

        def blast(boot_ms: int) -> None:
            mav = tx.mav
            # AUTO.LOITER (main=4, sub=3), armed.
            custom_mode = (4 << 16) | (3 << 24)
            mav.heartbeat_send(
                mavutil.mavlink.MAV_TYPE_FIXED_WING,
                mavutil.mavlink.MAV_AUTOPILOT_PX4,
                mavutil.mavlink.MAV_MODE_FLAG_SAFETY_ARMED, custom_mode,
                mavutil.mavlink.MAV_STATE_ACTIVE,
            )
            mav.global_position_int_send(
                boot_ms, int(37.4 * 1e7), int(-122.1 * 1e7),
                1000 * 1000, 50 * 1000, 0, 0, 0, int(90.0 * 100),
            )
            mav.attitude_send(boot_ms, 0.1, -0.2, 1.57, 0, 0, 0)
            mav.vfr_hud_send(14.2, 15.0, 90, 42, 100.0, 0.0)
            # voltages[0]=24300 mV -> 24.3 V; current 250 cA = 2.5 A out of the
            # pack, which the contract writes as -2.5 A (charge-positive); 87 %.
            mav.battery_status_send(
                0, mavutil.mavlink.MAV_BATTERY_FUNCTION_ALL,
                mavutil.mavlink.MAV_BATTERY_TYPE_LIPO, 32767,
                [24300] + [65535] * 9, 250, -1, -1, 87,
            )
            # The vehicle states its output map, as PX4 does when asked (gs reads
            # it rather than assuming channel positions): rev6's SITL wiring,
            # channels 6/7/8 = servos 1/2/3 = left aileron, right aileron, elevator.
            for name, value in (("SYS_HITL", 0),
                                ("PWM_MAIN_FUNC6", 201), ("PWM_MAIN_FUNC7", 202),
                                ("PWM_MAIN_FUNC8", 203), ("CA_SV_CS0_TYPE", 1),
                                ("CA_SV_CS1_TYPE", 2), ("CA_SV_CS2_TYPE", 3)):
                mav.param_value_send(name.encode(), struct.unpack("<f", struct.pack("<i", value))[0],
                                     mavutil.mavlink.MAV_PARAM_TYPE_INT32, 1000, 65535)
            # idx5=1500µs(0%), idx6=2000µs(+100%) -> aileron 50; idx7=1000µs -> elevator -100.
            actuator = [0.0] * 32
            actuator[5], actuator[6], actuator[7] = 1500.0, 2000.0, 1000.0
            mav.actuator_output_status_send(int(time.time() * 1e6), 0xFF, actuator)

        async with websockets.connect(f"ws://127.0.0.1:{GS_WS_PORT}") as ws:
            got = {}
            boot = 1000
            for _ in range(40):
                blast(boot)
                boot += 100
                try:
                    got = json.loads(await asyncio.wait_for(ws.recv(), timeout=0.5))
                except asyncio.TimeoutError:
                    continue
                if got.get("type") != "telemetry":  # skip interleaved link/ack messages
                    continue
                if got.get("mode") == "AUTO.LOITER" and got.get("lat") is not None:
                    # give the burst a moment so later messages (battery/actuator) land
                    await asyncio.sleep(0.1)
                    blast(boot); boot += 100
                    # read until the next telemetry frame (not a link/ack message)
                    for _ in range(10):
                        got = json.loads(await asyncio.wait_for(ws.recv(), timeout=0.5))
                        if got.get("type") == "telemetry":
                            break
                    break

        serve_task.cancel()
        return got

    got = asyncio.run(scenario())

    assert got.get("mode") == "AUTO.LOITER"
    assert got.get("armed") is True
    assert abs(got["lat"] - 37.4) < 1e-4
    assert abs(got["lon"] - (-122.1)) < 1e-4
    assert abs(got["alt"] - 1000.0) < 1e-3
    # Height above HOME, which is NOT the same number: the frame above carries
    # alt 1000 m MSL and relative_alt 50 m. Mission items upload as
    # GLOBAL_RELATIVE_ALT_INT, so this is the one the plan is authored in —
    # seeding a waypoint from `alt` put it 950 m higher than intended here, and
    # that is exactly the bug that flew authored altitudes wrong.
    assert abs(got["relativeAlt"] - 50.0) < 1e-3
    assert got["alt"] != got["relativeAlt"]
    assert abs(got["roll"] - 0.1) < 1e-3
    assert abs(got["pitch"] - (-0.2)) < 1e-3
    assert abs(got["airspeed"] - 14.2) < 1e-2
    assert abs(got["voltage"] - 24.3) < 1e-3
    assert abs(got["current"] - (-2.5)) < 1e-3
    assert got["batteryRemaining"] == 87
    assert abs(got["aileron"] - 50.0) < 1e-6
    assert abs(got["elevator"] - (-100.0)) < 1e-6
    assert got["connected"] is True


def _mppt_msg(node: int, name: str = "MPPT", version: float = 1.0, out_w: float = 0.0):
    # mojave-px4 MPPT_STATUS.hpp: version, faults, degC, in V/A/W, out V/A/W.
    data = [version, 2.0, 31.0, 23.1, 4.0, 92.4, 25.2, out_w / 25.2, out_w] + [0.0] * 49
    return mavutil.mavlink.MAVLink_debug_float_array_message(0, name.encode(), node, data)


def test_mppts_are_the_declared_slots_each_with_its_own_age():
    """A slot is the MPPT's place in --mppts, not its place among the nodes
    heard so far: in ascending-id order, node 41 speaking late moved 42 and 43
    to other slots mid-flight."""
    bridge = Bridge(mavlink_endpoint="udpin:127.0.0.1:0", json_port=0, ws_port=0, mppts=(42, 43))
    said = []
    bridge._broadcast = said.append

    def hear(now: int, msg) -> None:
        with bridge._lock:
            bridge._on_mav_state(now, "DEBUG_FLOAT_ARRAY", msg)
        bridge._say_pack_events()

    # The second slot speaks first; it is slot 2 before the first is heard.
    hear(1000, _mppt_msg(43, out_w=80.0))
    assert bridge.latest["mppt2Node"] == 43 and "mppt1Node" not in bridge.latest
    hear(1500, _mppt_msg(42, out_w=60.0))
    # An undeclared node, even a lower one, takes no slot and is said once.
    hear(1550, _mppt_msg(41, out_w=10.0))
    hear(1560, _mppt_msg(41, out_w=10.0))
    assert [s["text"] for s in said] == [
        "gs: MPPT node 41 is reporting but is not declared, so it is not shown. Declared: "
        "42, 43. To show it, start gs with --mppts listing it (GS_MPPTS). Said once."]
    # PX4's BMS rides the same message under another name: not an MPPT. A layout
    # older than this one is not read, and that is said once too.
    hear(1600, _mppt_msg(7, name="BMS"))
    hear(1600, _mppt_msg(42, version=0.0))
    hear(1600, _mppt_msg(42, version=0.0))
    assert [s["text"] for s in said[1:]] == [
        "gs: a BMS status array came from node 7. Packs are nodes 40 to 51, so it is not "
        "shown as a pack and its faults are not announced. Said once.",
        "gs: MPPT node 42's status cannot be read: its layout version is 0 and this gs reads "
        "1 and later. It is not shown. Said once."]
    hear(2000, _mppt_msg(43, out_w=85.0))

    L = bridge.latest
    assert (L["mppt1Node"], L["mppt2Node"]) == (42, 43)
    assert abs(L["mppt1OutW"] - 60.0) < 1e-3 and abs(L["mppt2OutW"] - 85.0) < 1e-3
    assert abs(L["mppt1InV"] - 23.1) < 1e-3 and abs(L["mppt1InW"] - 92.4) < 1e-3
    assert L["mppt1Faults"] == 2 and L["mppt1TempC"] == 31.0
    assert "mppt3Node" not in L
    # Node 42 went quiet at 1500 while 43 kept talking: its age says so.
    assert (bridge._src_at["mppt1"], bridge._src_at["mppt2"]) == (1500, 2000)


def test_mppts_are_declared_as_a_list_of_node_ids():
    import pytest
    from gs.bridge import parse_mppts
    assert parse_mppts("") == () and parse_mppts("124, 125") == (124, 125)
    for bad in ("124,124", "0", "200", "a,b", "1,2,3,4,5"):
        with pytest.raises(ValueError, match="--mppts"):
            parse_mppts(bad)

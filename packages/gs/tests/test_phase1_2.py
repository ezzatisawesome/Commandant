"""Phase 1 (commands, health, STATUSTEXT) and Phase 2 (params) against synthetic-PX4 endpoints."""

from __future__ import annotations

import math
import threading
import time

import pytest

from _helpers import ack_for, claim, m, px4_link, recv_until, run_ws, send, spawn, start_px4, ws_bridge
from gs import bridge as bridgemod
from gs.bridge import build_command, open_connection

GCS = {"source_system": bridgemod.GCS_SYSTEM, "source_component": bridgemod.GCS_COMPONENT}


@pytest.mark.parametrize("endpoint,kw,opened", [
    ("serial:/dev/ttyUSB0:921600", {}, ("/dev/ttyUSB0", {"baud": 921600, **GCS})),
    ("serial:/dev/ttyUSB0", {"baud": 57600}, ("/dev/ttyUSB0", {"baud": 57600, **GCS})),
    ("/dev/ttyACM0", {"baud": 115200}, ("/dev/ttyACM0", {"baud": 115200, **GCS})),
    ("udpin:0.0.0.0:14550", {}, ("udpin:0.0.0.0:14550", GCS)),
])
def test_open_connection_routes_transports(monkeypatch, endpoint, kw, opened):
    calls = []

    def fake_conn(endpoint, **kwargs):
        calls.append((endpoint, kwargs))
        return object()

    monkeypatch.setattr(bridgemod.mavutil, "mavlink_connection", fake_conn)
    open_connection(endpoint, **kw)
    assert calls == [opened]


def test_build_command_verbs():
    cmd, p = build_command("takeoff", {"alt": 40})
    assert cmd == m.MAV_CMD_NAV_TAKEOFF and p[6] == 40.0 and all(math.isnan(x) for x in p[3:6])

    assert build_command("land", {})[0] == m.MAV_CMD_NAV_LAND
    assert build_command("rtl", {})[0] == m.MAV_CMD_NAV_RETURN_TO_LAUNCH

    hcmd, hp = build_command("hold", {})
    assert hcmd == m.MAV_CMD_DO_SET_MODE and hp[1] == 4 and hp[2] == 3  # AUTO.LOITER

    rcmd, rp = build_command("reposition", {"lat": 37.4, "lon": -122.1, "alt": 120})
    assert rcmd == m.MAV_CMD_DO_REPOSITION and rp[4] == 37.4 and rp[5] == -122.1 and rp[6] == 120.0


# --- health + STATUSTEXT ingest ---------------------------------------------

def _fake_px4_health(port: int, stop: threading.Event) -> None:
    px4 = px4_link(port)
    while not stop.is_set():
        px4.mav.heartbeat_send(m.MAV_TYPE_FIXED_WING, m.MAV_AUTOPILOT_PX4, 0, 0, m.MAV_STATE_ACTIVE)
        px4.mav.sys_status_send(1, 1, 1, 250, 24000, 500, 73, 0, 0, 0, 0, 0, 0)
        px4.mav.gps_raw_int_send(0, 3, 374000000, -1221000000, 100000, 100, 100, 0, 0, 12)
        px4.mav.ekf_status_report_send(
            m.ESTIMATOR_ATTITUDE | m.ESTIMATOR_VELOCITY_HORIZ | m.ESTIMATOR_POS_HORIZ_ABS,
            0.1, 0.1, 0.1, 0.1, 0.1)
        # Resent each cycle: STATUSTEXT reaches only the clients connected at the time.
        px4.mav.statustext_send(m.MAV_SEVERITY_WARNING, b"takeoff rejected")
        time.sleep(0.1)


def test_health_fields_and_statustext(ports):
    bridge = ws_bridge(ports)
    stop = threading.Event()
    spawn(_fake_px4_health, ports["mav"], stop)

    async def scenario(ws):
        tele = await recv_until(ws, lambda x: x.get("type") == "telemetry"
                                and x.get("gpsSats") == 12 and x.get("ekfOk") is True, tries=200)
        assert tele is not None, "health fields never populated"
        assert tele["gpsFix"] == 3
        assert tele["sysHealthy"] is True
        assert tele["batteryWarning"] is None
        st = await recv_until(ws, lambda x: x.get("type") == "statustext", tries=200)
        assert st is not None and "takeoff rejected" in st["text"]
        assert st["severity"] == m.MAV_SEVERITY_WARNING

    run_ws(bridge, ports, scenario, stop=stop)


# --- params ------------------------------------------------------------------

_PARAMS = [("FW_AIRSPD_TRIM", 15.0), ("MPC_XY_P", 0.95), ("NAV_ACC_RAD", 10.0)]


def _param_server():
    """An `on_msg` that serves _PARAMS: list, read by index, and set with an echo."""
    store = dict(_PARAMS)
    names = [n for n, _ in _PARAMS]

    def value(px4, i):
        px4.mav.param_value_send(names[i].encode(), store[names[i]], m.MAV_PARAM_TYPE_REAL32,
                                 len(names), i)

    def on_msg(px4, got):
        t = got.get_type()
        if t == "PARAM_REQUEST_LIST":
            for i in range(len(names)):
                value(px4, i)
        elif t == "PARAM_REQUEST_READ" and 0 <= got.param_index < len(names):
            value(px4, got.param_index)
        elif t == "PARAM_SET":
            pid = got.param_id
            name = pid.decode("ascii", "replace") if isinstance(pid, bytes) else str(pid)
            name = name.rstrip("\x00")
            if name in store:
                store[name] = got.param_value
                value(px4, names.index(name))
    return on_msg


def test_param_refresh_and_set(ports):
    bridge = ws_bridge(ports)
    stop = start_px4(ports["mav"], _param_server())

    async def scenario(ws):
        await claim(ws)
        await send(ws, type="param_refresh")
        # PARAM_VALUEs arrive coalesced in `params` batches (see PARAM_BATCH_MS).
        batch = await recv_until(ws, lambda x: x.get("type") == "params"
                                 and any(i["name"] == "FW_AIRSPD_TRIM" for i in x["items"]), tries=200)
        assert batch is not None
        trim = next(i for i in batch["items"] if i["name"] == "FW_AIRSPD_TRIM")
        assert abs(trim["value"] - 15.0) < 1e-4
        assert trim["count"] == len(_PARAMS)
        done = await recv_until(ws, lambda x: x.get("type") == "param_progress" and x.get("done"),
                                tries=200)
        assert done is not None and done["received"] == len(_PARAMS) and "error" not in done

        await send(ws, type="param_set", id="p1", name="FW_AIRSPD_TRIM", value=18.5,
                   ptype=m.MAV_PARAM_TYPE_REAL32)
        ack = await ack_for(ws, "p1", "param_ack", tries=200)
        assert ack is not None and ack["ok"] is True
        assert abs(ack["value"] - 18.5) < 1e-4

    run_ws(bridge, ports, scenario, settle=0.4, stop=stop)


def test_param_set_not_commander(ports):
    async def scenario(ws):
        await send(ws, type="param_set", id="p9", name="FW_AIRSPD_TRIM", value=1.0)
        ack = await ack_for(ws, "p9", "param_ack", tries=200)
        assert ack is not None and ack["ok"] is False and ack["text"] == "not commander"

    run_ws(ws_bridge(ports), ports, scenario)

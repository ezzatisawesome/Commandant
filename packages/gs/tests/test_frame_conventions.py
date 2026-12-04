"""What a telemetry field means, where MAVLink and the contract differ:
the battery current's sign, an unknown satellite count, and the frame a
setpoint's altitude is measured in (docs/ws-contract.md)."""

from __future__ import annotations

from types import SimpleNamespace

from gs import bridge as B
from gs.bridge import Bridge
from pymavlink import mavutil

m = mavutil.mavlink


def _msg(mtype: str, src=(1, 1), **fields):
    ns = SimpleNamespace(**fields)
    ns.get_type = lambda: mtype
    ns.get_srcSystem = lambda: src[0]
    ns.get_srcComponent = lambda: src[1]
    return ns


class _Mav:
    def __getattr__(self, name):
        return lambda *a, **k: None


def _bridge() -> tuple[Bridge, SimpleNamespace]:
    b = Bridge(mavlink_endpoint="udpin:127.0.0.1:1", json_port=0, ws_port=0)
    conn = SimpleNamespace(mav=_Mav())
    b._on_mav(conn, _msg("HEARTBEAT", type=m.MAV_TYPE_FIXED_WING, autopilot=m.MAV_AUTOPILOT_PX4,
                         base_mode=0, custom_mode=1 << 16, system_status=m.MAV_STATE_ACTIVE))
    return b, conn


def _battery(current_cA: int):
    return _msg("BATTERY_STATUS", voltages=[25200] + [65535] * 9,
                current_battery=current_cA, battery_remaining=80)


# --- battery current: charge-positive, whatever the source -------------------

def test_px4s_discharge_positive_current_is_reported_charge_positive():
    """MAVLink's current_battery is positive while the pack DISCHARGES. The
    contract, the sim's feed and the BMS are charge-positive. Passed through,
    "Net amps" flipped sign whenever the source changed."""
    b, conn = _bridge()
    b._on_mav(conn, _battery(412))          # 4.12 A out of the pack
    assert b.latest["current"] == -4.12
    b._on_mav(conn, _battery(-150))         # 1.5 A into it: the array has a surplus
    assert b.latest["current"] == 1.5
    assert b.latest["voltage"] == 25.2      # nothing else about the message moved


def test_several_packs_read_as_one_bus_and_a_quiet_one_leaves():
    """Two BMS on the flight controller's CAN are two BATTERY_STATUS ids. Taken
    last-writer-wins, the readout showed one pack's current and flipped between
    their voltages."""
    b, conn = _bridge()

    def pack(i, mv, cA, pct):
        return _msg("BATTERY_STATUS", id=i, voltages=[mv] + [65535] * 9,
                    current_battery=cA, battery_remaining=pct)
    b._on_mav(conn, pack(42, 24000, 300, 80))
    b._on_mav(conn, pack(43, 23400, 100, 50))
    assert (b.latest["voltage"], b.latest["current"], b.latest["batteryRemaining"]) == (23.7, -4.0, 65)
    b._on_mav(conn, pack(42, 65535, -1, -1))        # PX4: pack 42 went quiet
    assert (b.latest["voltage"], b.latest["current"], b.latest["batteryRemaining"]) == (23.4, -1.0, 50)


def test_the_same_pack_reads_the_same_sign_from_either_source():
    """AircraftSim injects its pack into PX4 as BATTERY_STATUS with
    current_battery = -current_A * 100 (discharge-positive, as MAVLink asks) and
    sends `current` = current_A on its JSON feed. Both must land as one number."""
    sim_current_A = -3.4                     # the sim's convention: discharging
    b, conn = _bridge()
    b._on_mav(conn, _battery(int(round(-sim_current_A * 100))))
    from_px4 = b.latest["current"]
    b._apply_json({"current": sim_current_A, "voltage": 25.1})
    assert b.latest["current"] == sim_current_A == from_px4


def test_an_unreported_current_stays_unreported():
    b, conn = _bridge()
    b._on_mav(conn, _battery(-1))            # MAVLink: -1 = the autopilot does not measure it
    assert b.latest.get("current") is None


# --- gpsSats: 255 is "unknown", not a count ----------------------------------

def test_255_satellites_is_unknown_not_a_count():
    b, conn = _bridge()
    b._on_mav(conn, _msg("GPS_RAW_INT", fix_type=3, satellites_visible=14))
    assert b.latest["gpsSats"] == 14
    b._on_mav(conn, _msg("GPS_RAW_INT", fix_type=3, satellites_visible=255))
    assert b.latest["gpsSats"] is None, "255 (MAVLink's unknown) was reported as a satellite count"
    assert b.latest["gpsFix"] == 3
    b._on_mav(conn, _msg("GPS_RAW_INT", fix_type=0, satellites_visible=0))
    assert b.latest["gpsSats"] == 0          # none in view is a count


# --- targetAlt: which frame ---------------------------------------------------

def _target(frame: int, alt: float, type_mask: int = 0):
    return _msg("POSITION_TARGET_GLOBAL_INT", coordinate_frame=frame, type_mask=type_mask,
                lat_int=374000000, lon_int=-1221500000, alt=alt)


def test_a_setpoints_altitude_says_what_it_is_measured_from():
    b, conn = _bridge()
    b._on_mav(conn, _target(m.MAV_FRAME_GLOBAL_INT, 166.0))
    assert (b.latest["targetAlt"], b.latest["targetAltFrame"]) == (166.0, "amsl")
    b._on_mav(conn, _target(m.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT, 120.0))
    assert (b.latest["targetAlt"], b.latest["targetAltFrame"]) == (120.0, "home")
    b._on_mav(conn, _target(m.MAV_FRAME_GLOBAL_TERRAIN_ALT_INT, 80.0))
    assert b.latest["targetAltFrame"] == "terrain"


def test_the_frame_goes_when_the_setpoint_does():
    b, conn = _bridge()
    b._on_mav(conn, _target(m.MAV_FRAME_GLOBAL_INT, 166.0))
    b._on_mav(conn, _target(m.MAV_FRAME_LOCAL_NED, 5.0))
    assert "targetAlt" not in b.latest and "targetAltFrame" not in b.latest


def test_the_sims_target_carries_no_frame_it_did_not_state(monkeypatch):
    """With no PX4 setpoint the sim's JSON target draws the overlay. Its
    altitude's frame is not stated, so a frame left over from PX4 must not be
    attached to it."""
    b, conn = _bridge()
    b._on_mav(conn, _target(m.MAV_FRAME_GLOBAL_INT, 166.0))
    assert b.latest["targetAltFrame"] == "amsl"
    monkeypatch.setattr(B, "TARGET_SOURCE_TTL_MS", -1)      # PX4's setpoint has gone quiet
    b._apply_json({"targetLat": 37.4, "targetLon": -122.15, "targetAlt": 120.0})
    assert b.latest["targetAlt"] == 120.0
    assert "targetAltFrame" not in b.latest

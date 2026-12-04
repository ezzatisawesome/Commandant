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


def test_the_battery_has_one_source_and_the_frame_says_which():
    """BATTERY_STATUS only. The simulator's pack reaches gs as PX4's battery
    id 255; real packs are their CAN node id - 1. The simulated one is shown
    only while no real pack has been reported, `batterySource` says which is on
    screen, and the feed's own battery keys are never shown: the readout used
    to pass between PX4 and the feed on a 3 s timer with nothing saying so."""
    b, conn = _bridge()
    b._broadcast = lambda obj: None

    def pack(i, mv, cA, pct):
        return _msg("BATTERY_STATUS", id=i, voltages=[mv] + [65535] * 9,
                    current_battery=cA, battery_remaining=pct)
    assert "batterySource" not in b.latest
    b._on_mav(conn, pack(B.PX4_INSTANCE0_BATTERY_ID, 25100, 340, 90))
    assert (b.latest["batterySource"], b.latest["voltage"], b.latest["current"]) == ("px4_instance0", 25.1, -3.4)
    b._apply_json({"current": 9.9, "voltage": 1.0, "batteryRemaining": 3, "genW": 50.0})
    assert (b.latest["voltage"], b.latest["current"], b.latest["batteryRemaining"]) == (25.1, -3.4, 90)
    b._on_mav(conn, pack(39, 24000, 300, 80))       # a real pack: unit 1, node 40
    assert (b.latest["batterySource"], b.latest["voltage"], b.latest["current"]) == ("packs", 24.0, -3.0)
    b._on_mav(conn, pack(B.PX4_INSTANCE0_BATTERY_ID, 25100, 340, 90))
    assert (b.latest["batterySource"], b.latest["voltage"]) == ("packs", 24.0)
    # A real pack going quiet does not hand the readout back to instance 0, and
    # does not leave its last numbers up either: blank.
    b._on_mav(conn, pack(39, 65535, -1, -1))
    assert (b.latest["batterySource"], b.latest["voltage"]) == ("packs", None)
    assert b.status()["batterySource"] == "packs"
    b._on_reopen()                                  # the same vehicle back: still its packs
    assert b.latest["batterySource"] == "packs"
    b._on_mav(conn, _msg("HEARTBEAT", type=m.MAV_TYPE_FIXED_WING, autopilot=m.MAV_AUTOPILOT_PX4,
                         base_mode=0, custom_mode=0, system_status=3, src=(9, 1)))
    assert "batterySource" not in b.latest          # another vehicle: not its battery


def test_quiet_batteries_leave_the_bus_and_an_empty_bus_is_blank_and_said(monkeypatch):
    """B1. A battery id PX4 stopped sending stayed in the sum for ever, and with
    every real pack quiet the last voltage, current and remaining stayed on
    screen with nothing said."""
    t = [B._mono_ms()]
    monkeypatch.setattr(B, "_mono_ms", lambda: t[0])
    b, conn = _bridge()
    said = []
    b._broadcast = said.append

    def pack(i, mv=24000, cA=300, pct=80):
        return _msg("BATTERY_STATUS", id=i, voltages=[mv] + [65535] * 9,
                    current_battery=cA, battery_remaining=pct)

    def tick(ms, *ids):
        t[0] += ms
        b._on_mav(conn, _msg("ATTITUDE", roll=0.0, pitch=0.0, yaw=0.0))   # the link stays up
        for i in ids:
            b._on_mav(conn, pack(i))
        b._service_packs()

    tick(0, 255)
    assert b.latest["batterySource"] == "px4_instance0"
    tick(1000, 255, 39, 40)
    assert [s["text"] for s in said] == [
        "gs: the battery shown is now the real packs. Until now it was PX4's battery "
        "instance 0, which is not a pack. Voltage, current and remaining may step."]
    assert (b.latest["batterySource"], b.latest["current"]) == ("packs", -6.0)
    for _ in range(6):
        tick(1000, 39)                              # id 40 (pack 2) and instance 0 stop
    texts = [s["text"] for s in said[1:]]
    assert texts == [
        "gs: PX4 has sent no battery report for pack 2 (battery id 40) for 5 s. It is dropped "
        "from the voltage, current and remaining shown, which now cover only the batteries "
        "still reporting.",
        "gs: PX4 has sent no battery report for PX4's battery instance 0 for 5 s. It is dropped "
        "from the voltage, current and remaining shown, which now cover only the batteries "
        "still reporting."]
    assert (b.latest["current"], b.latest["voltage"]) == (-3.0, 24.0) and set(b._packs) == {39}
    for _ in range(6):
        tick(1000)                                  # ...and then the last real pack
    assert said[-1]["severity"] == 2 and said[-1]["text"] == (
        "gs: no real pack is reporting a measurement. Voltage, current and battery remaining "
        "are blank until one does; no other battery is shown in their place.")
    assert [b.latest[k] for k in B.BATTERY_KEYS] == [None, None, None]
    assert b.latest["batterySource"] == "packs", "fell back to another battery"
    n = len(said)
    tick(1000, 255)                                 # instance 0 speaking again changes nothing
    assert b.latest["voltage"] is None and len(said) == n
    tick(1000, 39)
    assert b.latest["voltage"] == 24.0
    # A dead link is the link's failure: nothing is dropped for it.
    t[0] += 60_000
    b._service_packs()
    assert set(b._packs) == {39, 255} and len(said) == n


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

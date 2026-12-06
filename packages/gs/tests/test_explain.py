"""PX4's words, in plain words with the fix for this aircraft (explain.py), and on the wire beside the original."""

from __future__ import annotations

import pytest

from gs.explain import Context, FailingChecks, explain, is_check

from _helpers import captured_bridge


@pytest.mark.parametrize("text,why,fix", [
    ("Preflight Fail: vertical velocity unstable", "not settled", "Wait"),
    ("Vertical velocity unstable", "not settled", "Wait"),
    ("No valid data from Accelerometer 0", "accelerometer", "bridge"),
    ("No valid data from Gyro 1", "gyro", "router"),
    ("No valid data from barometer 0", "barometer", "bridge"),
    ("No valid data from Compass 0", "compass", "bridge"),
    ("MAG #0 failed:  TIMEOUT!", "compass", "bridge"),
    ("BARO #0 failed:  TIMEOUT!", "barometer", "router"),
    ("Baro sensor #0 failure: timeout", "barometer", "bridge"),
    ("Preflight Fail: Airspeed invalid", "airspeed", "pitot"),
    ("Airspeed sensor failure detected. Return to launch (RTL) is advised", "airspeed", "recalibrate"),
    ("Manual control lost", "RC transmitter", "transmitter on"),
    ("Connection to ground control station lost", "ground station", "telemetry radio"),
    ("Geofence: exceeding maximum distance to Home", "geofence", "inside"),
    ("Geofence violation: approaching or outside geofence", "geofence", "inside"),
    ("Low battery level, return advised", "low", "land"),
    ("Critical battery level, land now", "critically", "Land"),
    ("Emergency battery level, land immediately", "emergency", "Land now"),
    ("Preflight Fail: Flight termination active", "termination", "Reboot"),
    ("Mission rejected: Landing waypoint/pattern required", "MIS_TKO_LAND_REQ", "landing"),
    ("Mission rejected: Takeoff or Landing item missing", "MIS_TKO_LAND_REQ", "upload"),
    ("Switching to Mission is currently not available", "Mission", "line just before"),
    ("Preflight Fail: Accel 0 uncalibrated", "accelerometer is not calibrated", "Setup → Sensors"),
    ("Compass 1 uncalibrated", "compass is not calibrated", "Setup → Sensors"),
    ("[cal] calibration failed: reading sensor", "calibration failed: reading sensor", "again"),
])
def test_each_message_gets_a_plain_sentence_and_a_fix(text, why, fix):
    said = explain(text)
    assert said is not None, text
    assert why.lower() in said["why"].lower()
    assert fix.lower() in said["fix"].lower()


def test_a_pack_failing_to_arm_names_the_pack_that_is_off():
    ctx = Context(packs={1: "active", 2: "disabled"})
    said = explain("Battery 2: failed to arm. ", ctx)
    assert "battery 2" in said["why"].lower()
    assert said["fix"] == "Switch Pack 2 On (its tile in Commandant → On)."


def test_a_pack_failing_to_arm_with_every_pack_on_says_what_else_it_is():
    said = explain("Battery 1: failed to arm. ", Context(packs={1: "active", 2: "active"}))
    assert "UAVCAN_BMS_MIN" in said["fix"]
    assert "No pack has reported" in explain("Battery 1: failed to arm. ", Context())["fix"]


def test_a_sensor_without_data_points_at_the_bridge_only_in_hitl():
    assert "bridge" in explain("No valid data from Gyro 0", Context(hitl=True))["fix"]
    real = explain("No valid data from Gyro 0", Context(hitl=False))["fix"]
    assert "bridge" not in real and "cable" in real


def test_a_health_refusal_lists_the_checks_px4_named_with_their_fixes():
    ctx = Context(packs={1: "disabled"}, failing=("Battery 1: failed to arm. ", "Vertical velocity unstable"))
    said = explain("Arming denied: Resolve system health failures first", ctx)
    assert "battery 1" in said["why"].lower() and "not settled" in said["why"]
    assert "Switch Pack 1 On" in said["fix"] and "Wait 30–60 s" in said["fix"]


def test_a_health_refusal_with_no_check_heard_points_at_preflight():
    said = explain("Arming denied: Resolve system health failures first", Context())
    assert "Preflight" in said["fix"]


@pytest.mark.parametrize("text", [
    "Takeoff detected", "Armed by external command", "gs: the link is back",
    "practice: gust fired", "[cal] progress <40>", "Geofence imported", "",
])
def test_anything_else_passes_through_unchanged(text):
    assert explain(text) is None


def test_which_messages_are_failing_checks():
    assert is_check("Preflight Fail: anything at all")
    assert is_check("Battery 2: failed to arm. ")
    assert is_check("No valid data from Compass 0")
    assert not is_check("Arming denied: Resolve system health failures first")
    assert not is_check("Takeoff detected")


def test_failing_checks_are_the_recent_ones_each_once():
    f = FailingChecks()
    f.heard("Preflight Fail: vertical velocity unstable", 1000)
    f.heard("Vertical velocity unstable", 1100)      # the EVENT twin of the STATUSTEXT: one check
    f.heard("Battery 1: failed to arm. ", 1200)
    assert f.recent(1300) == ("Vertical velocity unstable", "Battery 1: failed to arm.")
    assert f.recent(1200 + 6000) == ()


# --- on the wire -----------------------------------------------------------------------------------------------
def test_the_statustext_carries_why_and_fix_beside_px4s_own_text():
    b, out = captured_bridge()
    b._emit_statustext(2, "Preflight Fail: vertical velocity unstable")
    st = [m for m in out if isinstance(m, dict) and m.get("type") == "statustext"][-1]
    assert st["text"] == "Preflight Fail: vertical velocity unstable"
    assert "settled" in st["why"] and "Wait" in st["fix"]


def test_a_health_refusal_on_the_wire_carries_the_checks_px4_listed():
    b, out = captured_bridge()
    with b._lock:
        b.latest.update({"pack1State": "active", "pack2State": "disabled"})
    b._emit_statustext(0, "Battery 2: failed to arm. ")
    b._emit_statustext(2, "Arming denied: Resolve system health failures first")
    st = [m for m in out if isinstance(m, dict) and m.get("type") == "statustext"][-1]
    assert st["checks"] == ["Battery 2: failed to arm."]
    assert "Switch Pack 2 On" in st["fix"]


def test_an_unknown_message_goes_out_as_it_came():
    b, out = captured_bridge()
    b._emit_statustext(6, "Takeoff detected")
    st = [m for m in out if isinstance(m, dict) and m.get("type") == "statustext"][-1]
    assert "why" not in st and "fix" not in st and st["text"] == "Takeoff detected"

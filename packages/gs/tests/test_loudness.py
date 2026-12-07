"""How loud each message is (gs/loudness.py), on the real words from the 2026-12-06 HITL bench
(logs/commandant-20261206-142930/153348.events.jsonl): red only for what needs action now."""

from __future__ import annotations

import pytest

from gs.loudness import Repeats, Situation, by_severity, classify, same_key, tag

GROUND = Situation(armed=False, settled=True)
AIR = Situation(armed=True, settled=True)
ARMING = Situation(armed=False, arming=True, settled=True)
ARMING_EARLY = Situation(armed=False, arming=True, settled=False)

PREFLIGHT = [
    (2, "Preflight Fail: Airspeed invalid"),
    (2, "Preflight Fail: vertical velocity unstable"),
    (2, "Preflight Fail: High Accelerometer Bias"),
    (2, "Preflight Fail: Imbalanced propeller detected"),
    (2, "Arming denied: Resolve system health failures first"),
    (2, "Preflight Fail: Gyro Sensor 0 missing"),
    (2, "Preflight Fail: ekf2 missing data"),
    (2, "Preflight Fail: Flight termination active"),
    (0, "Battery 1: failed to arm."),
    (0, "MAG #0 failed:  TIMEOUT!"),
    (0, "BARO #0 failed:  TIMEOUT!"),
    (2, "Airspeed sensor failure detected. Check connection and reboot."),
    (2, "Geofence: approaching or outside geofence"),
    (2, "Failsafe activated"),
]


def st(sev: int, text: str, **more):
    return {"severity": sev, "text": text, **more}


@pytest.mark.parametrize("sev,text", PREFLIGHT)
def test_px4_on_the_ground_with_nobody_arming_is_amber(sev, text):
    level, why = classify(st(sev, text), GROUND)
    assert level == "warning" and why and "disarmed" in why


@pytest.mark.parametrize("sev,text", PREFLIGHT)
def test_px4_in_flight_keeps_its_red(sev, text):
    assert classify(st(sev, text), AIR) == ("error", None)


def test_an_arm_the_operator_asked_for_refused_after_the_grace_is_red():
    assert classify(st(2, "Arming denied: Resolve system health failures first"), ARMING) == ("error", None)


def test_an_arm_refused_while_the_estimator_settles_is_amber():
    level, why = classify(st(2, "Preflight Fail: vertical velocity unstable"), ARMING_EARLY)
    assert level == "warning" and "estimator" in why


def test_armed_unknown_keeps_px4s_severity():
    assert classify(st(2, "Preflight Fail: Airspeed invalid"), Situation()) == ("error", None)


def test_px4_info_and_warning_untouched():
    assert classify(st(6, "Armed by external command"), GROUND) == ("info", None)
    assert classify(st(4, "gs: MPPT node 125 is reporting but is not declared, so it is not shown."), GROUND) \
        == ("warning", None)


def pack(event: str, sev: int, text: str):
    return {"severity": sev, "text": text, "source": "pack", "event": event, "pack": 5}


SILENT = pack("silent", 3, "Pack 5 went silent: no status for 5 s while the vehicle link is up. Now: Unknown.")
SILENT_ARMED = pack("silent", 2, SILENT["text"])
RESTART = pack("restart", 4, "Pack 5 restarted (its uptime went from 678 s to 1 s): a watchdog, a crash or a "
                             "power glitch.")


def test_a_pack_silent_on_the_ground_is_amber_and_armed_red():
    assert classify(SILENT, GROUND)[0] == "warning"
    assert classify(SILENT_ARMED, AIR) == ("error", None)


def test_a_pack_restart_after_a_reboot_we_saw_is_info_else_amber():
    assert classify(RESTART, Situation(armed=False, rebooting=True))[0] == "info"
    assert classify(RESTART, GROUND) == ("warning", None)


def test_a_pack_returning_is_info():
    ev = pack("returned", 6, "Pack 5 is reporting again after 9 s of silence. Now: Off: both switches open.")
    assert classify(ev, GROUND) == ("info", None)


def test_gs_pack_dropped_notes_on_the_ground():
    dropped = st(3, "gs: PX4 has sent no battery report for pack 5 (battery id 43) for 5 s. It is dropped from "
                    "the voltage, current and remaining shown")
    blank = st(2, "gs: no real pack is reporting a measurement. Voltage, current and battery remaining are blank")
    assert classify(dropped, GROUND)[0] == "info"
    assert classify(blank, GROUND)[0] == "warning"
    assert classify(dropped, AIR) == ("error", None)
    assert classify(blank, AIR) == ("error", None)


def test_by_severity():
    assert [by_severity(s) for s in range(8)] == ["error"] * 4 + ["warning", "info", "info", "quiet"]


def test_the_9_s_silent_flap_collapses_into_one_line_with_a_count():
    # Pack 5 on 2026-12-06 23:33-00:05: silent, back 9 s later, silent again, 194 times.
    r = Repeats()
    counts = [tag(SILENT, GROUND, r, i * 9_000)["repeat"] for i in range(194)]
    assert counts == list(range(1, 195))
    back = tag(SILENT, GROUND, r, 194 * 9_000 + 700_000)        # quiet past REPEAT_MS: new again
    assert back["repeat"] == 1


def test_durations_do_not_split_a_repeat_but_the_pack_and_the_level_do():
    a = pack("returned", 6, "Pack 5 is reporting again after 9 s of silence.")
    b = pack("returned", 6, "Pack 5 is reporting again after 8 s of silence.")
    assert same_key(a, "info") == same_key(b, "info")
    assert same_key(a, "info") != same_key({**a, "pack": 4}, "info")
    assert same_key(SILENT, "warning") != same_key(SILENT, "error")


def test_tag_keeps_px4s_severity_and_says_why_it_changed():
    out = tag(st(0, "MAG #0 failed:  TIMEOUT!"), GROUND, Repeats(), 0)
    assert out["severity"] == 0 and out["level"] == "warning" and out["levelWhy"]
    plain = tag(st(6, "Takeoff detected"), GROUND, Repeats(), 0)
    assert plain["level"] == "info" and "levelWhy" not in plain

"""Preflight go / no-go (preflight.py): each check's logic, the gate the Preflight page's Arm goes through, and gs
holding an arm from the page to the same list."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

import json

from gs import aircraft as AC
from gs import preflight as PF
from gs.calstore import board_commit
from gs.packs import parse_packs

from _helpers import ack_for, claim, run_ws, send, ws_bridge

CAL = {"CAL_GYRO0_ID": 2490378, "CAL_ACC0_ID": 2490378, "CAL_MAG0_ID": 396809, "CAL_MAG0_PRIO": 50,
       "SENS_BOARD_X_OFF": 0.4, "SENS_BOARD_Y_OFF": 0.0, "SENS_DPRES_OFF": 1.7}
# The bench's radio after a calibration: X8R SBUS 982..2006, throttle on ch 1 trimmed at its bottom.
RADIO = {"RC_CHAN_CNT": 16, "RC_MAP_THROTTLE": 1, "RC_MAP_ROLL": 2, "RC_MAP_PITCH": 3, "RC_MAP_YAW": 4,
         "RC_MAP_FLTMODE": 5, "RC1_MIN": 982, "RC1_TRIM": 982, "RC1_MAX": 2006,
         **{f"RC{n}_{k}": v for n in (2, 3, 4, 5) for k, v in (("MIN", 982), ("TRIM", 1494), ("MAX", 2006))}}
BOARD = {**CAL, **RADIO, "COM_RC_IN_MODE": 0, "FW_AIRSPD_TRIM": 11.0}


OWNED = {"prefixes": ["CAL_", "TC_", "SENS_BOARD_"], "except": ["CAL_AIR_"]}


def answer(params=None, owned=None) -> str:
    """What AircraftSim's `board params --json` prints."""
    return json.dumps({"aircraft": "rev7", "file": "/x/config/aircraft/rev7/px4.toml",
                       "params": {"FW_AIRSPD_TRIM": 11.0, "COM_RC_IN_MODE": 0} if params is None else params,
                       "board_owned": OWNED if owned is None else owned})


def toml(tmp_path: Path, said: str | Exception | None = None) -> AC.AircraftParams:
    """The declared aircraft, with AircraftSim's answer stood in by `said` (an exception: it failed)."""
    d = tmp_path / "config" / "aircraft" / "rev7"
    d.mkdir(parents=True, exist_ok=True)
    (d / "px4.toml").write_text("# AircraftSim reads this; gs only watches its mtime\n")
    calls = []

    def runner(dir_, name):
        calls.append((dir_, name))
        if isinstance(said, Exception):
            raise said
        return answer() if said is None else said
    t = AC.AircraftParams(str(tmp_path), "rev7", runner=runner)
    t.refresh(wait=True)
    t.calls = calls
    return t


def ready(tmp_path: Path, **over) -> PF.Inputs:
    """Everything go."""
    i = PF.Inputs(
        link="alive",
        frame={"pack1State": "active", "pack2State": "active", "pack1Faults": [], "pack2Faults": [],
               "gpsFix": 3, "gpsSats": 14, "rcReceiver": "ok", "rcCount": 16,
               "windSpeed": 3.2, "windFromDeg": 270.0},
        ages={"pack1": 200, "pack2": 300, "gps": 100, "health": 100, "wind": 100},
        packs_declared=(40, 41), pack_volts={1: 25.10, 2: 25.25},
        board=dict(BOARD), params_complete=True, cal_saved=dict(CAL), toml=toml(tmp_path),
        commit="a1b2c3d4e5", mission_count=6, mission_current=True, fence_count=5, prearm_ok=True)
    for k, v in over.items():
        setattr(i, k, v)
    return i


def by_key(i: PF.Inputs) -> dict[str, dict]:
    return {c["key"]: c for c in PF.checks(i)}


def test_everything_known_good_is_go(tmp_path):
    cs = PF.checks(ready(tmp_path))
    assert [c["key"] for c in cs] == ["link", "packs", "calibration", "params", "firmware", "gps", "rc",
                                      "radio", "mission", "fence", "px4", "wind"]
    assert PF.blocking(cs) == []
    assert all(c["state"] == "go" for c in cs), [c for c in cs if c["state"] != "go"]
    assert by_key(ready(tmp_path))["packs"]["text"] == "both on · 25.10 V, 25.25 V · 0.15 V apart"


def test_a_dead_link_says_only_that(tmp_path):
    cs = PF.checks(ready(tmp_path, link="stale"))
    assert [(c["key"], c["state"]) for c in cs] == [("link", "nogo")]


# --- packs ----------------------------------------------------------------------------------------------------
def test_a_pack_switched_off_is_no_go_with_the_fix_naming_it(tmp_path):
    i = ready(tmp_path)
    i.frame["pack2State"] = "disabled"
    c = by_key(i)["packs"]
    assert (c["state"], c["text"]) == ("nogo", "Pack 2 is off")
    assert c["fix"] == "Switch Pack 2 On (its tile → On)."
    assert c["do"] == [{"label": "Pack 2 On", "command": "pack", "args": {"node": 41, "action": "on"}}]


@pytest.mark.parametrize("change,text", [
    (lambda i: i.ages.pop("pack1"), "Pack 1 not heard"),
    (lambda i: i.ages.update(pack1=9000), "Pack 1 silent 9 s"),
    (lambda i: i.frame.update(pack1State="lockout"), "Pack 1 locked out"),
    (lambda i: i.frame.update(pack1Faults=["OV"]), "Pack 1: OV"),
])
def test_a_pack_quiet_locked_out_or_faulted_is_no_go(tmp_path, change, text):
    i = ready(tmp_path)
    change(i)
    assert (by_key(i)["packs"]["state"], by_key(i)["packs"]["text"]) == ("nogo", text)


def test_packs_more_than_0_3_v_apart_are_no_go_and_the_low_one_is_named(tmp_path):
    c = by_key(ready(tmp_path, pack_volts={1: 24.80, 2: 25.20}))["packs"]
    assert c["state"] == "nogo" and "0.40 V apart" in c["text"] and "Charge Pack 1" in c["fix"]
    assert by_key(ready(tmp_path, pack_volts={1: 25.0, 2: 25.29}))["packs"]["state"] == "go"


def test_a_pack_with_no_voltage_yet_is_waited_for_and_undeclared_packs_are_said(tmp_path):
    assert by_key(ready(tmp_path, pack_volts={1: 25.0, 2: None}))["packs"]["state"] == "wait"
    c = by_key(ready(tmp_path, packs_declared=None))["packs"]
    assert c["state"] == "nogo" and "--packs" in c["fix"]


def test_packs_are_declared_by_node_id():
    assert parse_packs("") is None
    assert parse_packs("40, 41") == (40, 41)
    for bad in ("39", "40,40", "a"):
        with pytest.raises(ValueError):
            parse_packs(bad)


# --- calibration -------------------------------------------------------------------------------------------------
def test_calibration_status_from_the_boards_params():
    assert PF.sensor_status("gyro", {"CAL_GYRO0_ID": 2490378, "CAL_GYRO1_ID": 0}) == "calibrated"
    assert PF.sensor_status("accel", {"CAL_ACC0_ID": 0, "CAL_ACC1_ID": 0}) == "not"
    assert PF.sensor_status("gyro", {}) == "unknown"
    assert PF.sensor_status("mag", {"CAL_MAG0_ID": 396809, "CAL_MAG0_PRIO": 0}) == "not"
    assert PF.sensor_status("mag", {"SYS_HAS_MAG": 0, "CAL_MAG0_ID": 0}) == "absent"
    assert PF.sensor_status("level", {"SENS_BOARD_X_OFF": 0, "SENS_BOARD_Y_OFF": 0}) == "not"
    assert PF.sensor_status("airspeed", {"CAL_GYRO0_ID": 1}) == "absent"


def test_an_uncalibrated_sensor_is_no_go(tmp_path):
    i = ready(tmp_path)
    i.board["CAL_ACC0_ID"] = 0
    i.cal_saved = None
    c = by_key(i)["calibration"]
    assert (c["state"], c["text"]) == ("nogo", "not calibrated: accelerometer")
    assert "Setup → Sensors" in c["fix"]


def test_a_calibration_reset_since_it_was_kept_is_no_go(tmp_path):
    i = ready(tmp_path)
    i.board["CAL_GYRO0_ID"] = 0
    i.board["CAL_ACC0_ID"] = 0
    i.board["CAL_MAG0_ID"] = 0
    c = by_key(i)["calibration"]
    assert c["state"] == "nogo"       # not calibrated, said first
    i.board.update(CAL)
    i.board["SENS_BOARD_X_OFF"] = 0.2  # calibrated elsewhere: differs, not wiped
    c = by_key(i)["calibration"]
    assert (c["state"], c["text"]) == ("nogo", "differs from the copy kept (1 values)")
    assert "Restore" in c["fix"]


def test_calibration_waits_for_the_whole_table(tmp_path):
    assert by_key(ready(tmp_path, params_complete=False))["calibration"]["state"] == "wait"


# --- px4.toml -----------------------------------------------------------------------------------------------------
def test_the_board_against_px4_toml(tmp_path):
    assert by_key(ready(tmp_path))["params"]["text"] == "match rev7's px4.toml (2)"
    i = ready(tmp_path)
    i.board["FW_AIRSPD_TRIM"] = 12.0
    c = by_key(i)["params"]
    assert (c["state"], c["text"]) == ("nogo", "1 differ from rev7's px4.toml: FW_AIRSPD_TRIM")


def test_px4_toml_not_configured_is_said_and_does_not_block(tmp_path):
    c = by_key(ready(tmp_path, toml=AC.AircraftParams(None, None)))["params"]
    assert c["state"] == "off" and c["required"] is False and "--aircraftsim-dir" in c["text"]
    assert "params" not in PF.blocking(PF.checks(ready(tmp_path, toml=AC.AircraftParams(None, None))))
    assert "absolute" in AC.AircraftParams("relative/path", "rev7").reason


def test_an_unreadable_px4_toml_blocks(tmp_path):
    i = ready(tmp_path)
    i.toml = toml(tmp_path, ValueError("AircraftSim said: [params] FW_X: unknown field"))
    c = by_key(i)["params"]
    assert c["state"] == "nogo" and "could not be read" in c["text"] and "unknown field" in c["text"]
    i.toml = toml(tmp_path, "not json")
    assert by_key(i)["params"]["state"] == "nogo"


def test_the_set_is_aircraftsims_asked_again_only_when_px4_toml_changes(tmp_path):
    import os
    t = toml(tmp_path)
    assert t.calls == [(str(tmp_path), "rev7")]
    t.refresh(wait=True)
    assert len(t.calls) == 1
    os.utime(t.watch, (1, 1))
    t.refresh(wait=True)
    assert len(t.calls) == 2
    m = t.message()
    assert m["params"] == {"FW_AIRSPD_TRIM": 11.0, "COM_RC_IN_MODE": 0.0} and m["boardOwned"] == OWNED
    assert AC.board_owned("CAL_GYRO0_ID", OWNED) and not AC.board_owned("CAL_AIR_CMODEL", OWNED)
    assert not AC.board_owned("RC1_MIN", OWNED)     # AircraftSim's rule: the radio setup is the plane's
    assert AC.command("/a", "rev7")[-6:] == ["aircraftsim", "board", "params", "--aircraft", "rev7", "--json"]


def test_before_aircraftsim_answers_the_line_waits(tmp_path):
    d = tmp_path / "config" / "aircraft" / "rev7"
    d.mkdir(parents=True)
    (d / "px4.toml").write_text("")
    i = ready(tmp_path, toml=AC.AircraftParams(str(tmp_path), "rev7", runner=lambda *_: answer()))
    assert by_key(i)["params"]["state"] == "wait"


# --- the rest -----------------------------------------------------------------------------------------------------
def test_firmware_gps_rc_mission_fence_px4(tmp_path):
    assert by_key(ready(tmp_path, commit=None))["firmware"]["state"] == "wait"
    i = ready(tmp_path)
    i.frame["gpsFix"] = 2
    assert by_key(i)["gps"]["state"] == "nogo"
    i = ready(tmp_path)
    i.ages["gps"] = 60_000
    assert by_key(i)["gps"]["text"] == "the GPS stopped reporting"
    i = ready(tmp_path)
    i.frame["rcReceiver"] = "fail"
    assert by_key(i)["rc"]["state"] == "nogo"
    i.board["COM_RC_IN_MODE"] = 4
    assert by_key(i)["rc"]["state"] == "off" and by_key(i)["rc"]["required"] is False
    assert by_key(ready(tmp_path, mission_count=0))["mission"]["state"] == "nogo"
    assert by_key(ready(tmp_path, mission_count=None))["mission"]["state"] == "wait"
    assert by_key(ready(tmp_path, mission_current=False))["mission"]["state"] == "wait"
    assert by_key(ready(tmp_path, fence_count=0))["fence"]["state"] == "nogo"
    c = by_key(ready(tmp_path, prearm_ok=False, failing=("Preflight Fail: vertical velocity unstable",)))["px4"]
    assert c["state"] == "nogo" and "settled" in c["text"] and "Wait" in c["fix"]


def test_wind_is_shown_and_never_blocks(tmp_path):
    assert by_key(ready(tmp_path))["wind"]["text"] == "3.2 m/s from 270°"
    i = ready(tmp_path)
    i.ages.pop("wind")
    c = by_key(i)["wind"]
    assert c["state"] == "off" and c["required"] is False


def test_the_firmware_commit_is_autopilot_versions_first_ten_hex_digits():
    raw = bytes.fromhex("a1b2c3d4e5f60718")[::-1]      # PX4: little-endian
    assert board_commit(SimpleNamespace(flight_custom_version=list(raw))) == "a1b2c3d4e5"
    assert board_commit(SimpleNamespace(flight_custom_version=[0] * 8)) is None


# --- the gate -----------------------------------------------------------------------------------------------------
def test_the_gate(tmp_path):
    go = PF.checks(ready(tmp_path))
    assert PF.gate(go, None) is None
    i = ready(tmp_path)
    i.frame["pack2State"] = "disabled"
    cs = PF.checks(i)
    assert PF.blocking(cs) == ["packs"]
    assert PF.gate(cs, None) == "refused: not ready to arm (Packs: Pack 2 is off)"
    assert PF.gate(cs, ["packs"]) is None                    # armed anyway, past exactly that
    assert "changed since you confirmed" in PF.gate(cs, ["gps"])
    link = [PF.link_check(ready(tmp_path, link="lost")), PF.command_check(True, None)]
    assert "not ready" in PF.gate(link, ["link"])            # never past the link
    cmd = [*go, PF.command_check(False, "Ezzat's iPad")]
    assert "not ready" in PF.gate(cmd, ["command"])          # nor past command


# --- gs holds the page's arm to it ----------------------------------------------------------------------------------
def test_an_arm_from_the_page_is_held_to_the_list_and_a_plain_arm_is_not(ports):
    b = ws_bridge(ports, loops=())

    async def scenario(ws):
        await claim(ws)
        with b._lock:
            b.latest["armed"] = False
        sent = []
        orig = b._cmd_queue.put
        b._cmd_queue.put = lambda item: sent.append(item) or orig(item)
        await send(ws, type="command", id="a1", name="arm", args={"preflight": True})
        ack = await ack_for(ws, "a1", "ack")
        assert ack["ok"] is False and ack["text"].startswith("refused: not ready to arm (Link: link")
        assert sent == []
        await send(ws, type="command", id="a2", name="arm", args={"preflight": True, "override": ["link"]})
        assert (await ack_for(ws, "a2", "ack"))["ok"] is False
        await send(ws, type="command", id="a2f", name="arm", args={"preflight": True, "force": True})
        ack = await ack_for(ws, "a2f", "ack")
        assert ack["ok"] is False and "never forced" in ack["text"]
        await send(ws, type="command", id="a3", name="arm", args={})
        for _ in range(50):
            if sent:
                break
            import asyncio
            await asyncio.sleep(0.02)
        assert [s["id"] for s in sent] == ["a3"]              # PX4's own checks decide a plain arm

    run_ws(b, ports, scenario)


def test_every_console_is_sent_its_own_list(ports):
    from _helpers import recv_until
    b = ws_bridge(ports, loops=())

    async def scenario(ws):
        first = await recv_until(ws, lambda m: m.get("type") == "preflight")
        assert [c["key"] for c in first["checks"]] == ["link", "command"]
        assert first["checks"][1]["state"] == "nogo"
        await claim(ws)
        held = await recv_until(ws, lambda m: m.get("type") == "preflight" and m["checks"][1]["state"] == "go")
        assert held["checks"][1]["text"] == "you hold command" and "command" not in held["blocking"]

    run_ws(b, ports, scenario)


# --- the radio ----------------------------------------------------------------------------------------------------
def test_rc_heard_but_uncalibrated_is_not_no_receiver(tmp_path):
    """PX4 reports its RC sensor only once RC is valid (RC_CHAN_CNT > 0): 18 channels arriving with no sensor is a
    receiver heard and not used, and the fix is to calibrate, not to switch the transmitter on."""
    i = ready(tmp_path)
    i.frame.update(rcReceiver=None, rcCount=18)
    i.ages["rc"] = 100
    i.board["RC_CHAN_CNT"] = 0
    c = by_key(i)["rc"]
    assert (c["state"], c["fix"]) == ("nogo", "Setup → Radio → Calibrate.")
    assert "not calibrated" in c["text"] and "no RC receiver" not in c["text"]


def test_no_rc_receiver_only_when_no_channels_arrive(tmp_path):
    for frame, ages in (({"rcReceiver": None, "rcCount": 18}, {}),                 # never heard
                        ({"rcReceiver": None, "rcCount": 18}, {"rc": 60_000}),     # stopped
                        ({"rcReceiver": None, "rcCount": 0}, {"rc": 100})):        # no channels in them
        i = ready(tmp_path)
        i.frame.update(frame)
        i.ages.update(ages)
        c = by_key(i)["rc"]
        assert (c["state"], c["text"]) == ("nogo", "no RC receiver")
        assert "Switch the transmitter on" in c["fix"]


def test_rc_state_is_one_rule_in_the_frame():
    from gs import protocol as P
    assert P.rc_state("ok", 0, None, 5000) == "ok"
    assert P.rc_state("fail", 18, 100, 5000) == "fail"
    assert P.rc_state(None, 18, 100, 5000) == "heard"
    assert P.rc_state(None, 18, 6000, 5000) == "none"
    assert P.rc_state(None, 0, 100, 5000) == "none"


def test_a_calibrated_radio_is_go_with_a_throttle_trimmed_at_its_bottom(tmp_path):
    c = by_key(ready(tmp_path))["radio"]
    assert (c["state"], c["text"], c["required"]) == ("go", "16 channels", True)


def test_rc_chan_cnt_0_is_not_calibrated_whatever_the_ranges_say(tmp_path):
    """The defaults (1000/1500/2000) look calibrated; PX4 still ignores the radio until RC_CHAN_CNT > 0."""
    i = ready(tmp_path)
    i.board.update({"RC_CHAN_CNT": 0, **{f"RC{n}_{k}": v for n in range(1, 6)
                                         for k, v in (("MIN", 1000), ("TRIM", 1500), ("MAX", 2000))}})
    c = by_key(i)["radio"]
    assert (c["state"], c["fix"]) == ("nogo", "Setup → Radio → Calibrate.")
    assert "radio" in PF.blocking(PF.checks(i))


@pytest.mark.parametrize("change,said", [
    ({"RC2_MIN": 700}, "ch 2 (roll) MIN 700 outside 800..1500"),
    ({"RC3_MAX": 2400}, "ch 3 (pitch) MAX 2400 outside 1500..2200"),
    ({"RC4_TRIM": 2100}, "ch 4 (yaw) MIN 982 TRIM 2100 MAX 2006 out of order"),
])
def test_a_mapped_channel_out_of_order_or_bounds_is_named(tmp_path, change, said):
    i = ready(tmp_path)
    i.board.update(change)
    c = by_key(i)["radio"]
    assert (c["state"], c["text"]) == ("nogo", said)


def test_an_unmapped_channel_is_not_held_to_a_calibration(tmp_path):
    i = ready(tmp_path)
    i.board.update({"RC_MAP_YAW": 0, "RC4_MIN": 0})
    assert by_key(i)["radio"]["state"] == "go"


@pytest.mark.parametrize("mode,required", [(0, True), (2, True), (3, True), (1, False), (4, False)])
def test_the_radio_is_required_where_px4_reads_it(tmp_path, mode, required):
    i = ready(tmp_path)
    i.board["COM_RC_IN_MODE"] = mode
    i.board["RC_CHAN_CNT"] = 0
    c = by_key(i)["radio"]
    assert c["required"] is required and c["state"] == ("nogo" if required else "off")

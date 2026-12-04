"""Surfaces are decoded on the vehicle's OWN output map (HIL_ACT_FUNC / PWM_MAIN_FUNC,
CA_SV_CS<k>_TYPE, SYS_HITL), not rev6's fixed indices 5/6/7: on rev7 the console showed the
aileron pinned near -50 % while the aircraft banked 40 deg each way."""
from __future__ import annotations

from gs.bridge import surface_channels, surfaces_pct

from _helpers import msg, stub_bridge

# rev7 as a HITL board reports it: simulated surfaces on HIL_ACT 6-9, the real servos on MAIN 3-6,
# the ESC's MAIN1 unmapped; servos 1-4 = L/R aileron, elevator, rudder.
REV7 = {"HIL_ACT_FUNC5": 101, "HIL_ACT_FUNC6": 201, "HIL_ACT_FUNC7": 202,
        "HIL_ACT_FUNC8": 203, "HIL_ACT_FUNC9": 204,
        "PWM_MAIN_FUNC1": 0, "PWM_MAIN_FUNC3": 201, "PWM_MAIN_FUNC4": 202,
        "PWM_MAIN_FUNC5": 203, "PWM_MAIN_FUNC6": 204,
        "CA_SV_CS0_TYPE": 1, "CA_SV_CS1_TYPE": 2, "CA_SV_CS2_TYPE": 3,
        "CA_SV_CS3_TYPE": 4}


def _mapped(**params):
    b = stub_bridge()
    b._outmap.update(REV7, **params)
    return b


def _hil(b, t_ms, controls):
    """HIL_ACTUATOR_CONTROLS; `controls` is {index: value} over 16 zeros, or the whole list."""
    if isinstance(controls, dict):
        controls = [controls.get(i, 0.0) for i in range(16)]
    b._on_mav_state(t_ms, "HIL_ACTUATOR_CONTROLS", msg("HIL_ACTUATOR_CONTROLS", controls=controls))


def _pwm(b, t_ms, main3to6):
    """ACTUATOR_OUTPUT_STATUS with MAIN3..6 at the given PWMs and every other output at 0."""
    actuator = [0, 0, *main3to6] + [0] * 10
    b._on_mav_state(t_ms, "ACTUATOR_OUTPUT_STATUS", msg("ACTUATOR_OUTPUT_STATUS", actuator=actuator))


def test_the_map_comes_from_the_params():
    assert surface_channels(REV7, "HIL_ACT_FUNC") == {
        "left_aileron": [6], "right_aileron": [7], "elevator": [8], "rudder": [9]}
    assert surface_channels(REV7, "PWM_MAIN_FUNC") == {
        "left_aileron": [3], "right_aileron": [4], "elevator": [5], "rudder": [6]}
    assert surface_channels({}, "PWM_MAIN_FUNC") == {}   # unknown stays unknown


def test_a_missing_surface_is_none_not_zero():
    twin_fins = {k: v for k, v in REV7.items() if k != "PWM_MAIN_FUNC6"}
    s = surfaces_pct(surface_channels(twin_fins, "PWM_MAIN_FUNC"), lambda n: 0.0)
    assert s["rudder"] is None and s["elevator"] == 0.0


def test_hitl_decodes_the_simulated_commands_not_the_real_outputs():
    b = _mapped(SYS_HITL=1)
    # right bank: left aileron -0.6, right +0.6; elevator 0.3; rudder -0.2
    _hil(b, 10_000, {5: -0.6, 6: 0.6, 7: 0.3, 8: -0.2})
    L = b.latest
    assert abs(L["aileron"] - 60.0) < 1e-9 and abs(L["elevator"] - 30.0) < 1e-9
    assert abs(L["rudder"] + 20.0) < 1e-9
    # the board's PWM report right after (its real outputs, all centred) is ignored
    _pwm(b, 10_100, [1500, 1500, 1500, 1500])
    assert abs(L["aileron"] - 60.0) < 1e-9


def test_the_pwm_report_never_takes_the_surfaces_back_on_a_hitl_board():
    """The two used to trade places on a 1 s freshness timer: HIL controls quiet for a second, and
    the board's idle real outputs became the surfaces."""
    b = _mapped(SYS_HITL=1)
    _hil(b, 10_000, {7: 0.3})
    _pwm(b, 70_000, [1500, 1500, 1000, 1500])
    assert abs(b.latest["elevator"] - 30.0) < 1e-9


def test_until_the_vehicle_says_which_bank_flies_neither_is_decoded():
    b = _mapped()                                   # SYS_HITL not read yet
    _hil(b, 10_000, {7: 0.3})
    _pwm(b, 10_100, [1500, 1500, 1600, 1500])
    assert b.latest.get("elevator") is None


def test_without_hitl_the_pwm_bank_is_decoded_on_its_own_map():
    b = _mapped(SYS_HITL=0)
    # HIL controls on a vehicle that is not in HITL are not its surfaces.
    _hil(b, 9_000, [1.0] * 16)
    assert b.latest.get("aileron") is None
    _pwm(b, 10_000, [1250, 1750, 1600, 1500])
    L = b.latest
    assert abs(L["aileron"] - 50.0) < 1e-9          # (right 50 - left -50) / 2
    assert abs(L["elevator"] - 20.0) < 1e-9 and abs(L["rudder"]) < 1e-9


def test_a_reboot_forgets_the_map():
    b = _mapped()
    b._forget_output_map()
    assert b._outmap == {} and b._outmap_tries == 0

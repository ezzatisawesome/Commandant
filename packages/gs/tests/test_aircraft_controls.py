"""The aircraft's control surfaces as AircraftSim exports them (`board params --json` `controls`): gs checks their
shape, carries them in `aircraft_params`, and asks again when airframe.toml changes."""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from gs import aircraft as AC

OWNED = {"prefixes": ["CAL_"], "except": ["CAL_AIR_"]}
STAB = {"name": "stab", "axis": "pitch", "kind": "all_moving", "pwm_us": [1000.0, 1500.0, 2000.0],
        "deflection_deg": [-30.0, 0.0, 30.0], "neutral_deg": 0.0, "pivot_chord_fraction": 0.25,
        "source": "measured 2026-12-06 (actuator test +/-1, angle gauge)", "measured": True,
        "convention": "+ trailing edge down", "output": {"output": "AUX6", "role": "elevator", "min_us": 1000,
                                                         "max_us": 2000, "disarmed_us": 1500, "reversed": True}}
AILERONS = {**STAB, "name": "ailerons", "axis": "roll", "kind": "hinged", "pivot_chord_fraction": None,
            "deflection_deg": [-17.4, 0.0, 17.4], "measured": False, "source": "derived", "output": None}


def answer(controls=None, with_controls=True) -> str:
    doc = {"aircraft": "rev7", "file": "/x/px4.toml", "params": {"FW_AIRSPD_TRIM": 11}, "board_owned": OWNED}
    if with_controls:
        doc["controls"] = {"file": "airframe.toml [[controls.surface]]",
                           "surfaces": [STAB, AILERONS] if controls is None else controls}
    return json.dumps(doc)


def test_the_answer_carries_each_surface_map_with_its_source_and_output():
    c = AC.parse(answer())["controls"]
    stab, ail = c["surfaces"]
    assert stab["pwmUs"] == [1000.0, 1500.0, 2000.0] and stab["deflectionDeg"] == [-30.0, 0.0, 30.0]
    assert stab["kind"] == "all_moving" and stab["pivotChordFraction"] == 0.25 and stab["measured"] is True
    assert stab["output"] == {"output": "AUX6", "role": "elevator", "minUs": 1000, "maxUs": 2000,
                              "disarmedUs": 1500, "reversed": True}
    assert ail["output"] is None and ail["measured"] is False


def test_an_aircraftsim_without_controls_has_no_surface_model():
    assert AC.parse(answer(with_controls=False))["controls"] is None


@pytest.mark.parametrize("bad", [
    {**STAB, "pwm_us": [1000, 2000, 1500]},                  # not ascending
    {**STAB, "deflection_deg": [-30.0, 30.0]},               # not as many deflections as pulses
    {**STAB, "measured": "yes"},
    {**STAB, "axis": "up"},
    {**STAB, "output": {"output": "AUX6", "min_us": 1000, "max_us": 2000, "disarmed_us": 1500}},   # no reversal
])
def test_a_malformed_surface_is_refused(bad):
    with pytest.raises(ValueError, match="stab"):
        AC.parse(answer([bad]))


def test_the_message_carries_the_controls_and_airframe_changes_ask_again(tmp_path: Path):
    d = tmp_path / "config" / "aircraft" / "rev7"
    d.mkdir(parents=True)
    (d / "px4.toml").write_text("")
    (d / "airframe.toml").write_text("")
    calls = []

    def runner(*a):
        calls.append(a)
        return answer()
    t = AC.AircraftParams(str(tmp_path), "rev7", runner=runner)
    t.refresh(wait=True)
    m = t.message()
    assert m["controls"]["surfaces"][0]["name"] == "stab"
    t.refresh(wait=True)
    assert len(calls) == 1
    os.utime(d / "airframe.toml", (1, 1))
    t.refresh(wait=True)
    assert len(calls) == 2, "a changed airframe.toml (the surface maps) is asked again"

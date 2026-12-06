"""gs/protocol.py is the one statement of what gs and the console share; the
console's copy is generated from it and must not go stale."""

from gs import protocol as P
from gs.bridge import build_command, decode_mode


def test_the_consoles_copy_is_current():
    assert P.TS_PATH.read_text() == P.typescript(), (
        "packages/console/src/link/protocol.gen.ts is stale: "
        "cd packages/gs && uv run python -m gs.protocol")


def test_every_mode_word_round_trips_through_the_decoder():
    for word, (main, sub) in P.MODE_WORDS.items():
        assert decode_mode((main << 16) | (sub << 24)) == P.mode_name(main, sub), word


def test_the_named_commands_go_out_as_the_table_says():
    args = {"arm": {}, "disarm": {}, "set_mode": {"main": 4, "sub": 3}, "hold": {},
            "takeoff": {"alt": 20}, "land": {}, "rtl": {}, "reposition": {"lat": 1, "lon": 2},
            "set_message_interval": {"msgId": 30, "hz": 5}, "pack": {"node": 40, "action": "on"},
            "mppt": {"node": 124, "field": "output", "value": 1}, "calibrate": {"what": "gyro"},
            "calibrate_cancel": {}, "actuator_test": {"kind": "servo", "n": 1, "value": 0}}
    assert set(args) == set(P.COMMANDS)
    for name, a in args.items():
        assert build_command(name, a)[0] == P.COMMANDS[name], name
    assert build_command("arm", {"force": True})[1][1] == P.FORCE_ARM_MAGIC

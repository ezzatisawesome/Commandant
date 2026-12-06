"""The board's calibration, kept per board uid (gs/calstore.py): kept after PX4 says a calibration is done and
the table is read back, adopted once from a board that arrives calibrated, never kept from a table that merely
differs, and sent to the consoles to compare. gs never writes it to the board."""

from __future__ import annotations

import json

from _helpers import captured_bridge, msg

from gs import protocol as P
from gs.calstore import CalStore, board_uid

UID2 = bytes(range(1, 19))
TABLE = {"CAL_GYRO0_ID": 2490378, "CAL_GYRO0_XOFF": 0.0123, "CAL_ACC0_ID": 2490378, "CAL_ACC0_XSCALE": 1.01,
         "CAL_MAG0_ID": 396809, "CAL_MAG0_PRIO": 50, "SENS_BOARD_X_OFF": 0.4, "SENS_DPRES_OFF": 1.7,
         "CAL_MAG_SIDES": 63, "FW_AIRSPD_TRIM": 11.0, "SYS_HITL": 0}


def _bridge(tmp_path):
    b, events = captured_bridge(log_dir=str(tmp_path))
    b._vehicle = (1, 1)
    return b, events


def _table(b, values, ptype=9):
    for name, v in values.items():
        b._on_param_value(None, 0, msg("PARAM_VALUE", param_id=name.encode(), param_value=float(v),
                                       param_type=ptype, param_index=65535, param_count=0))
    b._param_done()


def _version(b):
    b._on_autopilot_version(None, 0, msg("AUTOPILOT_VERSION", uid=0x1234, uid2=list(UID2)))


def _cal(events):
    return [e for e in events if isinstance(e, dict) and e.get("type") == "calibration"]


def test_the_uid_is_uid2_where_px4_fills_it():
    assert board_uid(msg("AUTOPILOT_VERSION", uid=0x1234, uid2=list(UID2))) == UID2.hex()
    assert board_uid(msg("AUTOPILOT_VERSION", uid=0x1234, uid2=[0] * 18)) == "0000000000001234"
    assert board_uid(msg("AUTOPILOT_VERSION", uid=0, uid2=[0] * 18)) is None


def test_a_calibrated_board_is_adopted_once_and_settings_stay_out(tmp_path):
    b, events = _bridge(tmp_path)
    _version(b)
    assert _cal(events)[-1]["saved"] is None
    _table(b, TABLE)
    saved = _cal(events)[-1]["saved"]
    assert saved["how"] == "adopted" and saved["params"]["CAL_GYRO0_ID"] == 2490378
    assert "CAL_MAG_SIDES" not in saved["params"] and "FW_AIRSPD_TRIM" not in saved["params"]
    on_disk = json.loads((tmp_path / "calibration" / f"{UID2.hex()}.json").read_text())
    assert on_disk["params"] == saved["params"]
    # A later table that differs (a param reset) is NOT kept by itself: the console asks.
    n = len(_cal(events))
    _table(b, {**TABLE, "CAL_GYRO0_ID": 0, "CAL_ACC0_ID": 0})
    assert len(_cal(events)) == n
    assert CalStore(tmp_path / "calibration").load(UID2.hex())["params"]["CAL_GYRO0_ID"] == 2490378


def test_a_finished_calibration_is_read_back_and_kept(tmp_path):
    b, events = _bridge(tmp_path)
    _version(b)
    _table(b, TABLE)
    b._emit_statustext(6, "[cal] calibration done: gyro")
    assert b._param_queue.get_nowait() == {"kind": "refresh"}    # the table is read back first
    _table(b, {**TABLE, "CAL_GYRO0_XOFF": 0.02})
    saved = _cal(events)[-1]["saved"]
    assert saved["how"] == "calibrated" and abs(saved["params"]["CAL_GYRO0_XOFF"] - 0.02) < 1e-6


def test_an_uncalibrated_board_keeps_nothing_and_the_copy_survives_a_restart(tmp_path):
    b, events = _bridge(tmp_path)
    _version(b)
    _table(b, {"CAL_GYRO0_ID": 0, "CAL_ACC0_ID": 0})
    assert _cal(events)[-1]["saved"] is None
    _table(b, TABLE)
    b2, events2 = _bridge(tmp_path)        # gs restarted: the copy is read back for the same board
    _version(b2)
    assert _cal(events2)[-1]["saved"]["params"]["CAL_MAG0_PRIO"] == 50


def test_without_a_log_dir_nothing_is_kept(tmp_path):
    b, events = captured_bridge()
    b._vehicle = (1, 1)
    _version(b)
    _table(b, TABLE)
    assert _cal(events)[-1] == {"type": "calibration", "uid": UID2.hex(), "stored": False, "saved": None}


def test_keeping_the_boards_calibration_is_the_commanders_click(tmp_path):
    import asyncio

    class Sock:
        remote_address = ("127.0.0.1", 1)

        def __init__(self):
            self.sent = []

        async def send(self, raw):
            self.sent.append(json.loads(raw))

    async def scenario():
        b, events = _bridge(tmp_path)
        b._loop = asyncio.get_running_loop()
        _version(b)
        _table(b, TABLE)
        b._cal_values["CAL_GYRO0_XOFF"] = 0.5          # the board now differs from the copy
        pilot, other = Sock(), Sock()
        await b._on_ws_message(other, json.dumps({"type": "cal_keep", "id": "k0"}))
        assert other.sent[-1] == {"type": "cal_ack", "id": "k0", "ok": False, "text": "not commander"}
        await b._on_ws_message(pilot, json.dumps({"type": "claim", "id": "c1"}))
        await b._on_ws_message(pilot, json.dumps({"type": "cal_keep", "id": "k1"}))
        assert pilot.sent[-1]["ok"] is True
        assert CalStore(tmp_path / "calibration").load(UID2.hex())["params"]["CAL_GYRO0_XOFF"] == 0.5

    asyncio.run(scenario())


class _Sock:
    remote_address = ("127.0.0.1", 1)

    def __init__(self):
        self.sent = []

    async def send(self, raw):
        self.sent.append(json.loads(raw))


def test_a_reboot_forgets_which_board_this_is_and_asks_again(tmp_path):
    b, events = _bridge(tmp_path)
    _version(b)
    _table(b, TABLE)
    b._uid_tries = 99
    b._on_vehicle_reboot(0, 0)
    assert _cal(events)[-1] == {"type": "calibration", "uid": None, "stored": True, "saved": None}
    assert b._board_uid is None and b._cal_values == {} and b._uid_tries == 0   # asked again from the board
    # Another board behind the same router: its "calibration done" keeps ITS copy, not the old board's.
    other = bytes(range(2, 20))
    b._on_autopilot_version(None, 0, msg("AUTOPILOT_VERSION", uid=0x99, uid2=list(other)))
    assert _cal(events)[-1]["uid"] == other.hex() and _cal(events)[-1]["saved"] is None
    _table(b, {**TABLE, "CAL_GYRO0_XOFF": 0.9})
    assert CalStore(tmp_path / "calibration").load(UID2.hex())["params"]["CAL_GYRO0_XOFF"] == 0.0123
    assert CalStore(tmp_path / "calibration").load(other.hex())["params"]["CAL_GYRO0_XOFF"] == 0.9


def test_a_link_reopen_forgets_which_board_this_is(tmp_path):
    b, events = _bridge(tmp_path)
    _version(b)
    b._forget_board()
    assert _cal(events)[-1]["uid"] is None and b._board_uid is None


def test_a_board_in_hitl_is_never_adopted_or_kept(tmp_path):
    b, events = _bridge(tmp_path)
    _version(b)
    _table(b, {**TABLE, "SYS_HITL": 1})
    assert _cal(events)[-1]["saved"] is None
    b._emit_statustext(6, "[cal] calibration done: gyro")
    _table(b, {**TABLE, "SYS_HITL": 1})
    assert not (tmp_path / "calibration" / f"{UID2.hex()}.json").exists()
    no_hitl = {k: v for k, v in TABLE.items() if k != "SYS_HITL"}
    b2, events2 = _bridge(tmp_path / "b2")
    _version(b2)
    _table(b2, no_hitl)                          # SYS_HITL never read: not known to be out of HITL
    assert _cal(events2)[-1]["saved"] is None


def test_a_restore_goes_only_onto_the_board_the_copy_was_kept_for(tmp_path):
    import asyncio

    async def scenario():
        b, events = _bridge(tmp_path)
        b._loop = asyncio.get_running_loop()
        b.latest["armed"] = False
        _version(b)
        _table(b, TABLE)
        pilot = _Sock()
        await b._on_ws_message(pilot, json.dumps({"type": "claim", "id": "c1"}))

        def restore(rid, uid, name="CAL_GYRO0_XOFF"):
            return b._on_ws_message(pilot, json.dumps({"type": "param_set", "id": rid, "name": name, "value": 0.0123,
                                                       P.SETUP_WRITE_FLAG: True, P.CAL_RESTORE_FIELD: uid}))
        await restore("r0", "00ff")
        assert pilot.sent[-1]["ok"] is False and "board 00ff's" in pilot.sent[-1]["text"]
        await restore("r1", UID2.hex(), name="FW_AIRSPD_TRIM")
        assert pilot.sent[-1]["ok"] is False and "not part of a calibration" in pilot.sent[-1]["text"]
        await restore("r2", UID2.hex())
        assert b._param_queue.get_nowait()["name"] == "CAL_GYRO0_XOFF"
        b._on_vehicle_reboot(0, 0)               # not confirmed again since the reboot
        await restore("r3", UID2.hex())
        assert pilot.sent[-1]["ok"] is False and "since it last started" in pilot.sent[-1]["text"]

    asyncio.run(scenario())

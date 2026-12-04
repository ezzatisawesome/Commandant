"""PX4's long STATUSTEXTs arrive in 50-byte pieces sharing an `id`, numbered by `chunk_seq`.

MEASURED against real PX4 (SITL, no barometer, asked to arm):
    sev=2 id=15 chunk_seq=0 'Arming denied: Resolve system health failures firs'
    sev=2 id=15 chunk_seq=1 't'
gs ignored both fields, so the refusals reached the operator broken mid-word.
"""

from __future__ import annotations

import os

os.environ.setdefault("MAVLINK20", "1")

import pytest                                                    # noqa: E402

import gs.bridge as mod                                          # noqa: E402
from gs.bridge import (MSG_ACTUATOR_OUTPUT_STATUS, MSG_WIND_COV,  # noqa: E402
                       STATUSTEXT_RUN_TIMEOUT_MS, STREAM_STALE_MS, _TRIMMABLE)

from _helpers import captured_bridge, heartbeat, m, msg          # noqa: E402

ARM_HEAD, ARM_TAIL = "Arming denied: Resolve system health failures firs", "t"


class Chunk:
    """A STATUSTEXT as pymavlink presents one."""

    def __init__(self, text, sid=0, seq=0, severity=2):
        self.text = text
        self.id = sid
        self.chunk_seq = seq
        self.severity = severity


def _texts(events):
    return [e["text"] for e in events if e.get("type") == "statustext"]


_b = captured_bridge


def _locked():
    """A bridge locked to vehicle (1, 1)."""
    b, _ = captured_bridge()
    b._vehicle = (1, 1)
    return b


@pytest.fixture
def now(monkeypatch):
    """gs's duration clock, driven by hand: `now[0] = ms`."""
    t = [0]
    monkeypatch.setattr(mod, "_mono_ms", lambda: t[0])
    return t


@pytest.mark.parametrize("chunks,joined", [
    # id == 0 means not chunked, the common case: it must not wait for a terminator.
    ([("Switching to Return", 0, 0)], "Switching to Return"),
    # A radio reorders; the sequence number is there to be used.
    ([("B" * 50, 7, 1), ("A" * 50, 7, 0), ("C", 7, 2)], "A" * 50 + "B" * 50 + "C"),
    # The spec allows a NUL inside the 50 bytes as the end marker.
    ([("done\x00", 4, 0)], "done"),
])
def test_chunks_are_joined_in_order_into_one_message(chunks, joined):
    b, events = _b()
    for text, sid, seq in chunks:
        b._on_statustext(Chunk(text, sid=sid, seq=seq))
    assert _texts(events) == [joined]


@pytest.mark.parametrize("first,second", [
    ((ARM_HEAD, 0), (ARM_TAIL, 1)),
    # The terminator used to flush on arrival: "t ...(incomplete)", then the head as a SEPARATE line.
    ((ARM_TAIL, 1), (ARM_HEAD, 0)),
])
def test_the_real_px4_arming_refusal_arrives_as_one_sentence_in_either_order(first, second):
    b, events = _b()
    b._on_statustext(Chunk(first[0], sid=15, seq=first[1]))
    assert _texts(events) == [], "emitted before both chunks arrived"
    b._on_statustext(Chunk(second[0], sid=15, seq=second[1]))
    assert _texts(events) == ["Arming denied: Resolve system health failures first"]


def test_a_lost_chunk_still_delivers_what_arrived_marked_partial():
    """A partial reason beats silence about a refusal; delivered when the run goes quiet, since a
    terminator says where the run ends, not that every chunk before it arrived."""
    b, events = _b()
    b._on_statustext(Chunk("A" * 50, sid=9, seq=0))
    b._on_statustext(Chunk("tail", sid=9, seq=2))      # seq 1 never came
    assert _texts(events) == [], "a hole must not flush early"
    b._text_runs[9]["at"] -= STATUSTEXT_RUN_TIMEOUT_MS + 1
    b._expire_text_runs()
    got = _texts(events)
    assert len(got) == 1, got
    assert got[0].startswith("A" * 50)
    assert "incomplete" in got[0], got[0]


def test_a_full_chunk_of_multibyte_text_is_not_mistaken_for_the_last_one():
    """PX4 fills a chunk to 50 BYTES; measuring characters made one 2-byte character end the run
    mid-sentence, and PX4's own refusal strings carry such characters."""
    b, events = _b()
    head = "Mission rejected: altitude ≥ 120 m above the"
    head += "x" * (50 - len(head.encode()))      # exactly 50 bytes on the wire
    assert len(head.encode()) == 50 and len(head) == 48, (len(head.encode()), len(head))
    b._on_statustext(Chunk(head, sid=21, seq=0))
    assert _texts(events) == [], "a full 50-BYTE chunk is not a terminator"
    b._on_statustext(Chunk("ence", sid=21, seq=1))
    assert _texts(events) == [head + "ence"]


def test_a_run_whose_last_chunk_never_comes_is_flushed_when_it_goes_quiet():
    b, events = _b()
    b._on_statustext(Chunk("A" * 50, sid=11, seq=0))
    assert _texts(events) == []
    b._text_runs[11]["at"] -= STATUSTEXT_RUN_TIMEOUT_MS + 1
    b._expire_text_runs()
    assert _texts(events) == ["A" * 50], "a lost final chunk lost the message"


def test_two_interleaved_runs_do_not_contaminate_each_other():
    """The `id` exists so runs CAN interleave: a new id must not flush a pending one."""
    b, events = _b()
    b._on_statustext(Chunk("A" * 50, sid=1, seq=0))
    b._on_statustext(Chunk("B" * 50, sid=2, seq=0))
    b._on_statustext(Chunk("bee", sid=2, seq=1))
    assert _texts(events) == ["B" * 50 + "bee"], _texts(events)
    b._on_statustext(Chunk("ay", sid=1, seq=1))
    assert _texts(events) == ["B" * 50 + "bee", "A" * 50 + "ay"], _texts(events)


def test_a_sender_that_never_terminates_cannot_grow_memory():
    b, events = _b()
    for i in range(40):
        b._on_statustext(Chunk("x" * 50, sid=3, seq=i))
    assert len(b._text_runs) == 0, "held an unterminated run open"
    assert _texts(events), "never emitted anything"


# --- the other thing real PX4 showed, which the stand-in never could ---------

class _TrimConn:
    def __init__(self):
        self.sent = []
        self.mav = self

    def command_long_send(self, tsys, tcomp, cmd, conf, p1, p2, *rest):
        self.sent.append((cmd, int(p1), int(p2)))


def test_a_stream_that_never_comes_is_not_asked_for_every_second_forever(now):
    """Found against real PX4: gs re-asked for three streams once a second and PX4 ACCEPTED each
    (66 COMMAND_ACKs in 25 s) with no data to send: 201 B/s, 5.8% of a 57600 radio, forever."""
    b = _locked()
    conn = _TrimConn()
    for _ in range(3600):               # one hour of heartbeats, for a stream that never arrives
        now[0] += 1000
        b._mono_now = now[0]
        b._request_message(conn, 1, 1, MSG_WIND_COV)

    # Unbounded would be 3600. Backoff caps it at roughly one a minute.
    assert len(conn.sent) < 80, f"sent {len(conn.sent)} requests in an hour"
    assert len(conn.sent) > 5, "stopped asking altogether; a lost request never recovers"


def test_a_vehicle_reboot_asks_again_promptly_not_at_the_backed_off_rate():
    """A rebooted autopilot never saw our SET_MESSAGE_INTERVALs: old patience must not carry over."""
    b = _locked()
    b._req_tries[MSG_WIND_COV] = 12
    b._last_req_at[MSG_WIND_COV] = 1
    b._on_vehicle_reboot(0, 1234)
    assert b._req_tries == {}, "a reboot inherited the old backoff"


def test_a_reboot_is_noticed_on_a_vehicle_that_never_reports_a_position():
    """MEASURED on real PX4 with no position estimate: 22 SYSTEM_TIME and ZERO GLOBAL_POSITION_INT
    in 25 s, so indoors or before GPS lock gs could not detect a reboot at all."""
    b = _locked()
    for boot in (30_000, 31_000, 32_000):
        b._on_mav_state(0, "SYSTEM_TIME", msg("SYSTEM_TIME", time_boot_ms=boot))
    assert b._reboot_pending is None, "called a rising clock a reboot"
    assert b.latest["bootMs"] == 32_000

    b._on_mav_state(0, "SYSTEM_TIME", msg("SYSTEM_TIME", time_boot_ms=400))   # the vehicle restarted
    assert b._reboot_pending == 400, "a reboot went unnoticed without a position"


def test_the_position_handler_still_refuses_a_reordered_frame():
    """A straggler's POSITION is as stale as its clock, so the frame is dropped whole."""
    b = _locked()

    def gpi(boot, lat):
        return msg("GLOBAL_POSITION_INT", time_boot_ms=boot, lat=int(lat * 1e7), lon=0, alt=0,
                   relative_alt=0, vx=0, vy=0, vz=0, hdg=0)

    for boot, lat in ((30_000, 37.1), (31_000, 37.2)):
        b._on_mav_state(0, "GLOBAL_POSITION_INT", gpi(boot, lat))
    assert b.latest["lat"] == 37.2
    # A straggler from 2 s earlier: below REBOOT_GAP_MS, so it is held as a suspect.
    b._on_mav_state(0, "GLOBAL_POSITION_INT", gpi(29_000, 99.9))
    assert b.latest["lat"] == 37.2, "a reordered frame moved the aircraft"


# --- asking the vehicle to stop sending what gs never reads ------------------

def test_streams_gs_never_reads_are_turned_off_at_the_source():
    """MEASURED against real PX4: 7986 messages in 30 s, half of them (HIGHRES_IMU,
    ATTITUDE_QUATERNION, LOCAL_POSITION_NED, ODOMETRY) decoded and discarded."""
    b = _locked()
    conn = _TrimConn()
    b._trim_stream(conn, "ODOMETRY")
    assert len(conn.sent) == 1, "did not ask the vehicle to stop"
    cmd, msg_id, interval = conn.sent[0]
    assert cmd == 511, "not SET_MESSAGE_INTERVAL"
    assert msg_id == _TRIMMABLE["ODOMETRY"]
    assert interval == -1, "-1 is the value that means stop; anything else is a rate"


@pytest.mark.parametrize("mtype,trim_streams", [
    ("ATTITUDE", True), ("GLOBAL_POSITION_INT", True), ("SYS_STATUS", True), ("STATUSTEXT", True),
    # Not read by gs either, but this airframe's px4-rc.mavlink streams it at 50 Hz for a consumer
    # nobody remembers, and SET_MESSAGE_INTERVAL is per CHANNEL: stopping it stops it for everyone.
    ("LOCAL_POSITION_NED", True),
    # The flight log loses what is trimmed, so whoever is flying can turn trimming off.
    ("ODOMETRY", False),
])
def test_a_stream_gs_reads_or_was_told_to_keep_is_never_trimmed(mtype, trim_streams):
    assert (mtype in _TRIMMABLE) is (not trim_streams)
    b = _locked()
    b.trim_streams = trim_streams
    conn = _TrimConn()
    b._trim_stream(conn, mtype)
    assert conn.sent == [], f"asked to stop a stream gs keeps: {conn.sent}"


def test_a_firmware_that_ignores_the_request_is_not_asked_forever(now):
    """Triggered by RECEIVING the message, so a firmware that ignores it would be asked once per
    arrival: 25 times a second for ODOMETRY, worse than the problem."""
    b = _locked()
    conn = _TrimConn()
    for _ in range(25 * 60):            # a minute of ODOMETRY at 25 Hz
        now[0] += 40
        b._trim_stream(conn, "ODOMETRY")
    assert len(conn.sent) < 12, f"asked {len(conn.sent)} times in a minute"
    assert len(conn.sent) >= 1


def test_px4s_estimator_status_sets_ekf_ok_like_ardupilots_report_does():
    """MEASURED on the live JSBSim rig: 61 ESTIMATOR_STATUS and zero EKF_STATUS_REPORT (ArduPilot's
    message) in two minutes, so `ekfOk` was never set and the EKF chip read unknown all flight."""
    b = _locked()
    good = m.ESTIMATOR_ATTITUDE | m.ESTIMATOR_VELOCITY_HORIZ | m.ESTIMATOR_POS_HORIZ_ABS

    def est(flags):
        return msg("ESTIMATOR_STATUS", flags=flags)

    b._on_mav_state(0, "ESTIMATOR_STATUS", est(good | m.ESTIMATOR_POS_VERT_ABS))
    assert b.latest.get("ekfOk") is True
    assert "ekf" in b._src_at, "the EKF stream age was not stamped"
    b._on_mav_state(0, "ESTIMATOR_STATUS", est(m.ESTIMATOR_ATTITUDE))
    assert b.latest.get("ekfOk") is False


def test_a_stream_that_stops_after_a_reboot_is_asked_for_again(now):
    """MEASURED on the live JSBSim rig: PX4 restarted, ACTUATOR_OUTPUT_STATUS stopped, and gs sent
    no re-request for seventeen minutes: the gate was 'have we ever seen one?'."""
    b = _locked()
    conn = _TrimConn()
    hb = heartbeat(type=1, autopilot=12, custom_mode=0, system_status=4)
    now[0] = 1_000_000
    # Actuators have been arriving: the stream is fresh, so no request.
    b._src_at["actuators"] = b._src_at["wind"] = now[0]
    b.latest["aileron"] = 0.1
    b.latest["windSpeed"] = 2.0                                # the old gate's inputs
    b._on_mav_protocol(conn, now[0], "HEARTBEAT", hb)
    extras = {MSG_ACTUATOR_OUTPUT_STATUS, MSG_WIND_COV}
    assert not [p1 for (_, p1, _) in conn.sent if p1 in extras], \
        f"asked for a stream that is arriving: {conn.sent}"
    # The vehicle reboots; the stream stops; `latest` still holds the old value.
    b._on_vehicle_reboot(now[0], 100)
    now[0] += STREAM_STALE_MS + 1000
    b._on_mav_protocol(conn, now[0], "HEARTBEAT", hb)
    asked = [p1 for (_, p1, _) in conn.sent]
    assert MSG_ACTUATOR_OUTPUT_STATUS in asked, f"never re-asked after the reboot: {conn.sent}"

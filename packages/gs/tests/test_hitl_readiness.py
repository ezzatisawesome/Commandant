"""Faults found reviewing gs against thror's HITL recordings (2026-11-04).

Each test fails on the code before the fix. Those marked MEASURED come straight from thror's logs.
"""

from __future__ import annotations

import asyncio
import io
import json
import lzma
import struct
import time
from types import SimpleNamespace

import pytest

from gs import bridge as bridgemod
from gs import ftp as ftpmod
from gs import relay as relaymod
from gs.__main__ import _StampedLines
from gs.bridge import Bridge, json_value_ok, param_echo_matches
from gs.flightlog import FlightLog
from pymavlink import mavutil

from _helpers import MISSION_MODE as AUTO_MISSION, heartbeat, msg, send_json, spawn, ws_bridge
from test_events import FIX, FRAME_REFUSAL
from test_robustness import AUTO_LOITER, ARM, broadcasts, command, emitted_by, push, pvalue, rig

m = mavutil.mavlink
ARM_ON = [1] + [0] * 6


def _ack(command: int, result: int, target_system: int = 0, target_component: int = 0):
    return msg("COMMAND_ACK", command=command, result=result,
               target_system=target_system, target_component=target_component)


def _results(emitted):
    return [e[1][0] for e in emitted if e[1] and isinstance(e[1][0], dict) and "ok" in e[1][0]]


# --- COMMAND_ACK attribution ------------------------------------------------

def test_ack_addressed_to_another_sender_does_not_resolve_ours():
    """MEASURED: on HITL the host (sysid 100) shares gs's link, so its ACKs arrive too --
    21 "arm denied" in one HITL session. One must not answer the operator's arm."""
    b, emitted, conn = rig()
    command(b, conn, "arm", ARM, ARM_ON)
    b._on_mav(conn, _ack(ARM, m.MAV_RESULT_DENIED, 100, 1))
    assert "arm" in b._pending and _results(emitted) == []
    b._on_mav(conn, _ack(ARM, m.MAV_RESULT_ACCEPTED, bridgemod.GCS_SYSTEM, bridgemod.GCS_COMPONENT))
    assert _results(emitted)[-1]["ok"] is True and b._pending == {}


def test_untargeted_ack_still_resolves():
    """target 0 is a broadcast ACK (and what older stacks send): still ours."""
    b, emitted, conn = rig()
    command(b, conn, "c", m.MAV_CMD_DO_SET_MODE)
    b._on_mav(conn, _ack(m.MAV_CMD_DO_SET_MODE, m.MAV_RESULT_ACCEPTED))
    assert _results(emitted)[-1]["ok"] is True


def test_echo_of_a_retried_arm_does_not_resolve_the_next_disarm(monkeypatch):
    monkeypatch.setattr(bridgemod, "CMD_RETRY_MS", 0)
    b, emitted, conn = rig()
    command(b, conn, "arm", ARM, ARM_ON)
    b._service_commands(conn)            # the ACK was slow: arm sent twice
    monkeypatch.undo()                   # the echo window is CMD_RETRY_MS x tries: 0 expired it at random
    b._on_mav(conn, _ack(ARM, m.MAV_RESULT_ACCEPTED))       # resolves the arm
    assert _results(emitted)[-1]["ok"] is True
    command(b, conn, "disarm", ARM)
    b._on_mav(conn, _ack(ARM, m.MAV_RESULT_ACCEPTED))       # the retried ARM's echo
    assert "disarm" in b._pending, "an arm's echo resolved the disarm"
    b._on_mav(conn, _ack(ARM, m.MAV_RESULT_DENIED))          # the disarm's own verdict
    assert _results(emitted)[-1] == {**_results(emitted)[-1], "id": "disarm", "ok": False}


# --- the JSON feed ----------------------------------------------------------

@pytest.mark.parametrize("key,value,ok", [
    ("sunEpochMs", 1782072615644.1213, True),   # MEASURED: what flightlink sent, refused every frame
    ("sunEpochMs", -5.0, False),
])
def test_sim_sun_clock_is_accepted(key, value, ok):
    assert bool(json_value_ok(key, value)) is ok


def test_huge_json_integer_is_refused_not_raised():
    assert json_value_ok("alt", 10 ** 400) is False


def test_json_feed_survives_a_frame_that_raises(ports, monkeypatch):
    b = ws_bridge(ports, loops=())
    seen = []
    real = b._apply_json

    def apply(obj):
        seen.append(obj)
        if obj.get("boom"):
            raise RuntimeError("bad frame")
        real(obj)

    monkeypatch.setattr(b, "_apply_json", apply)
    spawn(b._json_loop)
    for frame in ({"boom": True}, {"alt": 12.0}):
        time.sleep(0.2)
        send_json(ports["json"], frame, manifest=None)
    deadline = time.time() + 3
    while len(seen) < 2 and time.time() < deadline:
        time.sleep(0.05)
    assert len(seen) == 2, "the JSON thread died on the first frame"
    assert b.json_errors == 1


# --- param echo ---------------------------------------------------------------

def test_param_echo_is_compared_as_float32():
    stored = struct.unpack("<f", struct.pack("<f", 25000.1))[0]
    assert param_echo_matches(stored, 25000.1)          # was a false "rejected"
    assert not param_echo_matches(5e-5, 1e-4)           # was a false "set"
    assert param_echo_matches(1.0, 1.0)


# --- the 25 Hz loop -----------------------------------------------------------

def test_broadcast_tick_exception_does_not_end_the_daemon(ports, monkeypatch):
    b = ws_bridge(ports, loops=())
    calls = []

    def tick():
        calls.append(1)
        if len(calls) == 1:
            raise TypeError("not JSON serialisable")

    monkeypatch.setattr(b, "_broadcast_tick", tick)

    async def scenario():
        task = asyncio.create_task(b._serve())
        await asyncio.sleep(0.6)
        alive = not task.done()
        task.cancel()
        return alive

    assert asyncio.run(scenario())
    assert len(calls) > 3 and b.broadcast_errors == 1


# --- relay uplink ---------------------------------------------------------------

def test_relay_resends_link_and_plan_after_a_reconnect(monkeypatch):
    """The relay clears what it retained when the publisher drops; the next connection must give
    it back the plan and the link state."""
    connects: list[list[str]] = []

    class FakeWS:
        def __init__(self):
            self.sent: list[str] = []

        async def send(self, payload):
            self.sent.append(payload)

    class FakeConnect:
        def __init__(self, *a, **k):
            self.ws = FakeWS()

        async def __aenter__(self):
            connects.append(self.ws.sent)
            return self.ws

        async def __aexit__(self, *exc):
            return False

    monkeypatch.setattr(relaymod.websockets, "connect", FakeConnect)
    monkeypatch.setattr(relaymod, "RECONNECT_MIN_S", 0.0)
    pub = relaymod.RelayPublisher("wss://x/publish", "t", hz=50, flight_id="f")
    pumps = []

    async def pump(ws):
        pumps.append(ws)
        if len(pumps) == 1:
            pub._enqueue(json.dumps({"type": "mission", "count": 2, "items": []}), "event")
            pub._enqueue(json.dumps({"type": "link", "state": "alive"}), "link")
            raise ConnectionError("keepalive ping timeout")
        raise asyncio.CancelledError

    monkeypatch.setattr(pub, "_pump", pump)

    async def scenario():
        try:
            await pub.run()
        except asyncio.CancelledError:
            pass

    asyncio.run(scenario())
    assert [json.loads(p)["type"] for p in connects[1]] == ["flight", "mission", "link"]


def test_relay_holds_telemetry_back_while_the_uplink_is_backlogged():
    sent = []

    class Transport:
        size = relaymod.TELEMETRY_BACKLOG_BYTES + 1

        def get_write_buffer_size(self):
            return self.size

    class WS:
        transport = Transport()

        async def send(self, p):
            sent.append(p)

    pub = relaymod.RelayPublisher("wss://x/publish", "t", hz=100)
    ws = WS()

    async def scenario():
        pub._loop = asyncio.get_running_loop()
        pub._wake = asyncio.Event()
        task = asyncio.create_task(pub._pump(ws))
        pub._enqueue('{"type":"statustext","text":"a"}', "event")
        pub._enqueue('{"type":"telemetry","n":1}', "telemetry")
        await asyncio.sleep(0.15)
        held = list(sent)
        ws.transport.size = 0
        await asyncio.sleep(0.15)
        task.cancel()
        return held

    held = asyncio.run(scenario())
    assert held == ['{"type":"statustext","text":"a"}'], "events are never held back"
    assert sent[-1] == '{"type":"telemetry","n":1}'


# --- the mission protocol on a shared link --------------------------------------

HOST = 100      # the AircraftSim host's sysid on thror


def _mmsg(mtype: str, target_system: int = 0, **fields):
    return msg(mtype, target_system=target_system, target_component=0,
               mission_type=m.MAV_MISSION_TYPE_MISSION, **fields)


def _item(seq: int, target_system: int = 0):
    return _mmsg("MISSION_ITEM_INT", target_system, seq=seq, command=m.MAV_CMD_NAV_WAYPOINT,
                 frame=6, param1=0.0, param2=0.0, param3=0.0, param4=0.0,
                 x=374000000, y=-1221500000, z=120.0)


def _pulling():
    b, emitted, conn = rig()
    b._mission_queue.put({"kind": "pull", "id": "p", "mtype": m.MAV_MISSION_TYPE_MISSION,
                          "rtype": "mission", "ack_type": "mission_ack"})
    b._service_missions(conn)
    return b, emitted, conn


def test_host_mission_request_is_not_answered_during_our_upload():
    """MEASURED on thror's shared HITL link: 11 host uploads' MISSION_REQUESTs reached gs."""
    b, emitted, conn = rig()
    push(b, conn, "u", mtype=m.MAV_MISSION_TYPE_MISSION)
    b._on_mav(conn, _mmsg("MISSION_REQUEST_INT", HOST, seq=0))
    assert not conn.mav.of("mission_item_int_send")
    b._on_mav(conn, _mmsg("MISSION_ACK", HOST, type=m.MAV_MISSION_ACCEPTED))
    assert b._mission is not None, "the host's MISSION_ACK finished our upload"


def test_host_readback_items_do_not_fill_ours():
    b, emitted, conn = _pulling()
    b._on_mav(conn, _mmsg("MISSION_COUNT", HOST, count=1))
    b._on_mav(conn, _item(0, HOST))
    assert b._mission["count"] is None and b._mission["items"] == {}


def test_download_ignores_items_before_count_and_past_it():
    b, emitted, conn = _pulling()
    b._on_mav(conn, _item(0))                    # before MISSION_COUNT
    b._on_mav(conn, _mmsg("MISSION_COUNT", count=2))
    b._on_mav(conn, _item(0))
    b._on_mav(conn, _item(5))                    # past count
    assert broadcasts(emitted, "mission") == [], "declared complete with item 1 missing"
    b._on_mav(conn, _item(1))
    (rb,) = broadcasts(emitted, "mission")
    assert rb["count"] == 2 and len(rb["items"]) == 2


# --- the daemon's own log ---------------------------------------------------------

def test_log_lines_are_stamped_once_each():
    sink = io.StringIO()
    out = _StampedLines(sink)
    print("[gs] one", file=out)
    print("[gs] two\n[gs] three", file=out)
    lines = sink.getvalue().splitlines()
    assert len(lines) == 3
    assert all(l[4] == "-" and l[10] == "T" and l[19:21] == " [" for l in lines), lines


# --- a second set of the same parameter -----------------------------------------

def test_a_superseded_param_set_is_answered_and_its_echo_is_not_a_rejection():
    b, emitted, conn = rig()
    for sid, v in (("s1", 4.0), ("s2", 5.0)):
        b._param_queue.put({"kind": "set", "id": sid, "name": "X", "value": v, "ptype": 9})
        b._service_params(conn)
    acks = lambda: emitted_by(emitted, "_emit_param_ack")
    assert [(a["id"], a["ok"]) for a in acks()] == [("s1", False)]
    assert "superseded" in acks()[0]["text"]
    b._param_set_pending["X"]["tries"] = 1
    b._on_mav(conn, pvalue(b"X", 4.0))            # the FIRST set's echo
    assert len(acks()) == 1 and "X" in b._param_set_pending
    b._on_mav(conn, pvalue(b"X", 5.0))
    assert (acks()[-1]["id"], acks()[-1]["ok"]) == ("s2", True)


# --- the flight log's writer thread ---------------------------------------------

def test_a_non_disk_error_disables_the_log_visibly(tmp_path):
    log = FlightLog(tmp_path).start()

    def closed(*_a):
        raise ValueError("I/O operation on closed file.")

    log._fh = SimpleNamespace(write=closed, flush=lambda: None, tell=lambda: 0,
                              close=lambda: None, fileno=lambda: -1)
    log.write(b"\xfd" + bytes(20))
    deadline = time.time() + 2
    while log.enabled and time.time() < deadline:
        time.sleep(0.02)
    assert not log.enabled and "closed file" in (log.error or "")
    assert log._thread.is_alive(), "the writer thread died instead of reporting"
    log.stop()


# --- a reply after the timeout ----------------------------------------------------

@pytest.fixture
def timed_out_arm(monkeypatch):
    """An arm whose every send went unanswered, and so timed out."""
    monkeypatch.setattr(bridgemod, "CMD_RETRY_MS", 0)
    b, emitted, conn = rig()
    b._cmd_queue.put({"id": "arm", "mav_cmd": ARM, "params": ARM_ON})
    for _ in range(bridgemod.CMD_MAX_TRIES + 1):
        b._service_commands(conn)
    assert _results(emitted)[-1]["text"] == "timeout"
    command(b, conn, "arm2", ARM, ARM_ON)
    return b, emitted, conn


def test_a_late_reply_is_told_to_the_operator_not_given_to_the_next_command(timed_out_arm):
    b, emitted, conn = timed_out_arm
    b._on_mav(conn, _ack(ARM, m.MAV_RESULT_ACCEPTED))       # the first arm, late
    assert "arm2" in b._pending
    notes = broadcasts(emitted, "statustext")
    assert notes and "late reply to MAV_CMD_COMPONENT_ARM_DISARM" in notes[-1]["text"]
    b._on_mav(conn, _ack(ARM, m.MAV_RESULT_ACCEPTED))       # arm2's own
    assert _results(emitted)[-1]["id"] == "arm2" and _results(emitted)[-1]["ok"] is True


def test_lost_replies_cost_the_retry_one_resend_not_its_outcome(timed_out_arm):
    b, emitted, conn = timed_out_arm                        # the first arm's ACKs were LOST
    b._on_mav(conn, _ack(ARM, m.MAV_RESULT_ACCEPTED))       # arm2's 1st: swallowed
    b._service_commands(conn)                               # resend
    b._on_mav(conn, _ack(ARM, m.MAV_RESULT_ACCEPTED))
    assert _results(emitted)[-1]["id"] == "arm2" and _results(emitted)[-1]["ok"] is True


# --- event metadata from the vehicle (MAVLink FTP) --------------------------------

class FakePx4Ftp:
    """PX4's mavlink_ftp.cpp semantics: reply seq = request seq + 1, a resent
    request gets the last reply again, ONE session, EOF as a NAK."""

    def __init__(self, files: dict[str, bytes], drop_every: int = 0):
        self.files, self.drop_every = files, drop_every
        self.fd: bytes | None = None
        self.last_req_seq: int | None = None
        self.last_reply: bytes | None = None
        self.replies = 0
        self.ops: list[int] = []

    def _reply(self, seq, opcode, req_op, data=b"", offset=0):
        # PayloadHeader: seq, session, opcode, size, req_opcode, burst_complete, pad, offset
        head = struct.pack("<HBBBBBxI", seq + 1, 0, opcode, len(data), req_op, 0, offset)
        return (head + data).ljust(ftpmod.PAYLOAD_LEN, b"\0")

    def handle(self, req: bytes) -> bytes | None:
        seq, session, op, size, _r, offset, data = ftpmod.parse(req)
        self.ops.append(op)
        if seq == self.last_req_seq:
            out = self.last_reply                      # a resend
        elif op == ftpmod.OP_OPEN_RO:
            path = data.decode()
            if self.fd is not None:
                out = self._reply(seq, ftpmod.RSP_NAK, op, bytes([ftpmod.ERR_NO_SESSIONS]))
            elif path not in self.files:
                out = self._reply(seq, ftpmod.RSP_NAK, op, bytes([10]))
            else:
                self.fd = self.files[path]
                out = self._reply(seq, ftpmod.RSP_ACK, op, struct.pack("<I", len(self.fd)))
        elif op == ftpmod.OP_READ:
            chunk = self.fd[offset:offset + size] if self.fd is not None else b""
            out = (self._reply(seq, ftpmod.RSP_ACK, op, chunk, offset) if chunk
                   else self._reply(seq, ftpmod.RSP_NAK, op, bytes([ftpmod.ERR_EOF])))
        elif op == ftpmod.OP_TERMINATE:
            self.fd = None
            out = self._reply(seq, ftpmod.RSP_ACK, op)
        else:
            out = self._reply(seq, ftpmod.RSP_NAK, op, bytes([1]))
        self.last_req_seq, self.last_reply = seq, out
        self.replies += 1
        if self.drop_every and self.replies % self.drop_every == 0:
            return None                                # lost on the radio
        return out


def _run(job, server, steps=5000):
    now = 0
    for _ in range(steps):
        if job.finished:
            break
        req = job.request(now)
        if req is not None:
            rep = server.handle(req)
            if rep is not None:
                job.reply(rep)
        now += 300
    return job


def test_ftp_read_survives_lost_replies():
    blob = bytes(range(256)) * 70                          # 17.9 kB, > 70 chunks
    srv = FakePx4Ftp({"/etc/extras/all_events.json.xz": blob}, drop_every=3)
    job = _run(ftpmod.FtpRead("/etc/extras/all_events.json.xz"), srv)
    assert job.state == "done" and bytes(job.data) == blob
    assert srv.fd is None, "the session was left open"


def test_ftp_never_resets_another_clients_session():
    srv = FakePx4Ftp({"/x": b"abc"})
    srv.fd = b"theirs"                                      # QGC mid-transfer
    job = _run(ftpmod.FtpRead("/x"), srv)
    assert job.state == "failed" and "another client" in job.error
    assert ftpmod.OP_TERMINATE not in srv.ops and srv.fd == b"theirs"


def test_ftp_failure_after_open_closes_the_session():
    srv = FakePx4Ftp({"/x": b"a" * 1000})
    job = ftpmod.FtpRead("/x")
    job.request(0)
    job.reply(srv.handle(job._sent))                        # opened
    real = srv.handle
    srv.handle = lambda req: None if ftpmod.parse(req)[2] == ftpmod.OP_READ else real(req)
    job = _run(job, srv)                                    # reads vanish
    assert job.state == "failed" and "no reply to read" in job.error
    assert srv.fd is None, "PX4's one session is still held"


def test_ftp_ignores_a_reply_that_is_not_ours():
    job = ftpmod.FtpRead("/x")
    job.request(0)
    job.reply(ftpmod.payload(99, ftpmod.RSP_ACK, size=4, data=struct.pack("<I", 5)))
    assert job.state == "open" and job.size is None


def _ftp_bridge(monkeypatch, files, explicit=False, **srv_kw):
    """A bridge with a locked vehicle whose FTP requests are answered by a FakePx4Ftp."""
    if explicit:
        monkeypatch.setenv("GS_EVENTS_META", str(FIX))
    else:
        monkeypatch.setattr(bridgemod, "find_metadata", lambda explicit=None: None)
        monkeypatch.delenv("GS_EVENTS_META", raising=False)
    b = Bridge()
    assert explicit or b._events is None
    b._vehicle = (1, 1)
    srv = FakePx4Ftp(files, **srv_kw)
    sent = []

    class Mav:
        def file_transfer_protocol_send(self, net, tsys, tcomp, payload):
            sent.append((tsys, tcomp))
            rep = srv.handle(bytes(payload))
            if rep is not None:
                reply = msg("FILE_TRANSFER_PROTOCOL", target_network=0, payload=list(rep),
                            target_system=bridgemod.GCS_SYSTEM,
                            target_component=bridgemod.GCS_COMPONENT)
                b._on_mav_protocol(conn, 0, "FILE_TRANSFER_PROTOCOL", reply)

        def __getattr__(self, name):
            return lambda *a, **k: None

    conn = SimpleNamespace(mav=Mav())
    clock = [0]
    monkeypatch.setattr(bridgemod, "_mono_ms", lambda: clock[0])

    def service(turns, until=lambda: False):
        for _ in range(turns):
            b._service_event_metadata(conn)
            clock[0] += 300
            if until():
                break
    return b, sent, clock, service


def test_gs_reads_the_vehicles_metadata_and_decodes_with_it(monkeypatch):
    files = {bridgemod.EVENTS_META_FTP_PATH: lzma.compress(FIX.read_bytes())}
    b, sent, _, service = _ftp_bridge(monkeypatch, files, drop_every=4)
    service(400, until=lambda: b._events is not None)
    assert b._events_source == "vehicle" and sent[0] == (1, 1)
    assert b._events.decode(FRAME_REFUSAL)["event"] == "navigator_mis_land_missing"


def test_an_explicit_metadata_file_is_never_overridden(monkeypatch):
    b, sent, _, service = _ftp_bridge(monkeypatch, {}, explicit=True)
    service(1)
    assert sent == [] and b._events_source == "explicit"


def test_a_corrupt_transfer_is_rejected_and_retried_later(monkeypatch):
    good = lzma.compress(FIX.read_bytes())
    files = {bridgemod.EVENTS_META_FTP_PATH: good[:-40] + bytes(40)}
    b, _, clock, service = _ftp_bridge(monkeypatch, files)
    service(100)
    assert b._events is None and b._meta_failures == 1
    assert b._meta_next_try_ms > clock[0], "retried immediately instead of backing off"


# --- a mode command is judged by the mode, not the ACK ---------------------------

def _hb(custom_mode: int):
    return heartbeat(base_mode=128 | 1, custom_mode=custom_mode, mavlink_version=3)


@pytest.fixture
def mode_switch():
    """A set_mode to AUTO.MISSION that PX4 has ACKed as accepted."""
    b, emitted, conn = rig()
    command(b, conn, "s1", m.MAV_CMD_DO_SET_MODE,
            [float(m.MAV_MODE_FLAG_CUSTOM_MODE_ENABLED), 4, 4, 0, 0, 0, 0])
    b._on_mav(conn, _ack(m.MAV_CMD_DO_SET_MODE, m.MAV_RESULT_ACCEPTED))
    return b, emitted, conn


def test_an_accepted_mode_switch_that_px4_then_refuses_is_reported_as_refused(mode_switch, monkeypatch):
    """MEASURED on PX4 1.16 SITL: ACCEPTED, then "Switching to Mission is currently not
    available", and the vehicle stayed in AUTO.LOITER."""
    b, emitted, conn = mode_switch
    first = _results(emitted)[-1]
    assert first["final"] is False and "waiting for AUTO.MISSION" in first["text"]
    b._on_mav(conn, msg("STATUSTEXT", severity=m.MAV_SEVERITY_CRITICAL, id=0, chunk_seq=0,
                        text="Switching to Mission is currently not available"))
    b._on_mav(conn, _hb(AUTO_LOITER))
    monkeypatch.setattr(bridgemod, "MODE_VERIFY_MS", 0)
    b._mode_verify["s1"]["until"] = 0
    b._service_commands(conn)
    verdict = _results(emitted)[-1]
    assert verdict["id"] == "s1" and verdict["ok"] is False and verdict.get("final", True)
    assert "stayed in AUTO.LOITER" in verdict["text"] and "not available" in verdict["text"]


def test_a_mode_switch_is_confirmed_by_the_heartbeat(mode_switch):
    b, emitted, conn = mode_switch
    b._on_mav(conn, _hb(AUTO_LOITER))
    assert "s1" in b._mode_verify                       # not yet
    b._on_mav(conn, _hb(AUTO_MISSION))
    verdict = _results(emitted)[-1]
    assert verdict["ok"] is True and verdict["text"] == "accepted (now AUTO.MISSION)"
    assert b._mode_verify == {}


def test_arm_is_still_answered_by_its_ack():
    b, emitted, conn = rig()
    command(b, conn, "a", ARM, ARM_ON)
    b._on_mav(conn, _ack(ARM, m.MAV_RESULT_ACCEPTED))
    assert _results(emitted)[-1]["ok"] is True and b._mode_verify == {}


# --- a param refresh that PX4 cuts short (it was still booting) -------------------

def test_a_cut_short_list_is_requested_again_then_filled_in_wide_batches(monkeypatch):
    """MEASURED: gs up before PX4 booted; PX4 answered the list with a fragment and
    20-reads-per-quiet-sweep took 72 s to fill a table that floods in 0.8 s."""
    monkeypatch.setattr(bridgemod, "PARAM_GAP_QUIET_MS", 0)
    b, emitted, conn = rig()
    b._param_queue.put({"kind": "refresh"})
    b._service_params(conn)
    for i in (64, 65, 66):                                  # the fragment
        b._on_mav(conn, pvalue(f"P{i}".encode(), 0.0, index=i, count=955))
    conn.mav.sent.clear()
    time.sleep(0.002)
    b._service_params(conn)
    assert conn.mav.names() == ["param_request_list_send"], "re-list first"
    conn.mav.sent.clear()
    time.sleep(0.002)
    b._service_params(conn)                                 # it was cut short again
    assert len(conn.mav.of("param_request_read_send")) == bridgemod.PARAM_GAP_READS
    assert "param_request_list_send" not in conn.mav.names(), "re-list only once"


# --- where the aircraft is, and where it goes home to ------------------------------

def test_landed_state_and_home_reach_the_frame():
    b, _, conn = rig()
    ess = msg("EXTENDED_SYS_STATE", landed_state=2, vtol_state=0)
    b._on_mav(conn, ess)
    b._on_mav(conn, msg("HOME_POSITION", latitude=374000521, longitude=-1221501917, altitude=865500))
    assert b.latest["landedState"] == "in_air"
    assert (b.latest["homeLat"], b.latest["homeLon"], b.latest["homeAlt"]) == \
        (37.4000521, -122.1501917, 865.5)
    assert {"landed", "home"} <= set(b._src_at)
    ess.landed_state = 0                                   # undefined is not a guess
    b._on_mav(conn, ess)
    assert b.latest["landedState"] is None

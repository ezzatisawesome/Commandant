"""Flashing from the Setup page (flash.py): the runner against a fake flash.sh that succeeds, fails and stalls; the
declared folder and script; and gs's gate (command holder, known disarmed, one at a time)."""

from __future__ import annotations

import asyncio
import json
import os
import stat
import time
from pathlib import Path

import pytest

from gs import flash as F

from _helpers import ack_for, claim, recv_until, run_ws, send, ws_bridge

IMAGE = {"board_id": 53, "git_hash": "a1b2c3d4e5f60718293a", "image": "eJw="}


def script(tmp_path: Path, body: str) -> Path:
    """A stand-in for router/flash.sh: prints like it (to stderr, as flash.sh's `say` does)."""
    p = tmp_path / "flash.sh"
    p.write_text("#!/usr/bin/env bash\n" + body)
    p.chmod(p.stat().st_mode | stat.S_IXUSR)
    return p


def images(tmp_path: Path) -> Path:
    d = tmp_path / "fw"
    d.mkdir()
    (d / "px4_fmu-v6x_default.px4").write_text(json.dumps(IMAGE))
    (d / "notes.txt").write_text("not an image")
    (d / "broken.px4").write_text("{")
    return d


SUCCESS = """echo "[flash] stopping the router service" >&2
printf 'Erase  : [====      ] 40.0%%\\rErase  : [==========] 100.0%%\\n'
echo "[flash] router service running again" >&2
echo "[flash] flashed a1b2c3d4e5 OK, router running" >&2
"""
FAILURE = """echo "[flash] stopping the router service" >&2
echo "[flash] router service running again" >&2
echo "[flash] FAILED: the board runs 0000000000, and the image was built at a1b2c3d4e5" >&2
exit 1
"""
# Stops talking, like an uploader waiting on a board that never enumerates; its TERM trap is flash.sh's exit path.
STALL = """trap 'echo "[flash] router service running again" >&2; exit 130' TERM
echo "[flash] flashing" >&2
sleep 30 & wait
"""


def run(coro):
    return asyncio.run(coro)


def test_a_flash_that_says_ok_is_a_success_with_every_line_passed_on(tmp_path):
    lines: list[str] = []
    r = run(F.run(script(tmp_path, SUCCESS), tmp_path / "x.px4", lines.append))
    assert r == {"ok": True, "text": "flashed a1b2c3d4e5 OK, router running", "code": 0, "commit": "a1b2c3d4e5"}
    assert lines[0] == "[flash] stopping the router service"
    assert "Erase  : [==========] 100.0%" in lines and lines[-1].endswith("OK, router running")


def test_a_failed_flash_says_what_failed(tmp_path):
    r = run(F.run(script(tmp_path, FAILURE), tmp_path / "x.px4", lambda _l: None))
    assert r["ok"] is False and r["code"] == 1
    assert r["text"] == "FAILED: the board runs 0000000000, and the image was built at a1b2c3d4e5"


def test_exit_0_without_the_ok_line_is_never_a_success(tmp_path):
    r = run(F.run(script(tmp_path, 'echo "done" >&2\n'), tmp_path / "x.px4", lambda _l: None))
    assert r["ok"] is False and "never said it flashed" in r["text"]


def test_a_stalled_flash_is_stopped_and_its_exit_path_still_runs(tmp_path):
    lines: list[str] = []
    t0 = time.monotonic()
    r = run(F.run(script(tmp_path, STALL), tmp_path / "x.px4", lines.append, silence_s=0.5, grace_s=5))
    assert time.monotonic() - t0 < 10
    assert r["ok"] is False and r["text"].startswith("stopped: no output for")
    assert "[flash] router service running again" in lines      # the TERM trap restarted the router


def test_a_script_that_ignores_term_is_killed(tmp_path):
    body = "trap '' TERM\necho started >&2\nsleep 30\n"
    r = run(F.run(script(tmp_path, body), tmp_path / "x.px4", lambda _l: None, silence_s=0.3, grace_s=0.5))
    assert r["ok"] is False and "was killed" in r["text"]


# --- the declared folder and script ------------------------------------------------------------------------------
def test_nothing_is_guessed_unset_paths_are_refused_by_name(tmp_path):
    fw = F.Firmware(None, None)
    assert "--firmware-dir and --flash-script" in fw.reason() and fw.images() == []
    with pytest.raises(F.FlashError, match="not configured"):
        fw.image("px4_fmu-v6x_default.px4")
    plain = tmp_path / "plain.sh"
    plain.write_text("")
    assert "not an executable" in F.Firmware(str(images(tmp_path)), str(plain)).reason()


def test_images_are_the_px4_files_in_the_folder_by_name_only(tmp_path):
    fw = F.Firmware(str(images(tmp_path)), str(script(tmp_path, SUCCESS)))
    assert fw.reason() is None
    listed = {i["name"]: i for i in fw.images()}
    assert set(listed) == {"px4_fmu-v6x_default.px4", "broken.px4"}
    assert (listed["px4_fmu-v6x_default.px4"]["commit"], listed["px4_fmu-v6x_default.px4"]["boardId"]) == ("a1b2c3d4e5", 53)
    assert fw.image("px4_fmu-v6x_default.px4").name == "px4_fmu-v6x_default.px4"
    for bad in ("../etc/passwd", "/abs/x.px4", "notes.txt", "missing.px4"):
        with pytest.raises(F.FlashError):
            fw.image(bad)
    with pytest.raises(F.FlashError, match="not a PX4 image"):
        fw.image("broken.px4")


# --- gs's gate ----------------------------------------------------------------------------------------------------
def flashing_bridge(ports, tmp_path, body=SUCCESS):
    return ws_bridge(ports, loops=(), firmware_dir=str(images(tmp_path)), flash_script=str(script(tmp_path, body)))


def test_only_the_command_holder_flashes_and_only_while_known_disarmed(ports, tmp_path):
    b = flashing_bridge(ports, tmp_path)

    async def scenario(ws):
        await send(ws, type="flash", id="f1", name="px4_fmu-v6x_default.px4")
        assert (await ack_for(ws, "f1", "flash_ack"))["text"] == "not commander"
        await claim(ws)
        await send(ws, type="flash", id="f2", name="px4_fmu-v6x_default.px4")
        ack = await ack_for(ws, "f2", "flash_ack")
        assert ack["ok"] is False and "not known to be disarmed" in ack["text"]
        b._link_state = lambda *a: "alive"      # the board is talking, and says it is armed
        with b._lock:
            b.latest["armed"] = True
        await send(ws, type="flash", id="f3", name="px4_fmu-v6x_default.px4")
        assert "armed" in (await ack_for(ws, "f3", "flash_ack"))["text"]
        assert b.firmware.running is None and b.firmware.result is None

    run_ws(b, ports, scenario)


def test_a_flash_streams_its_lines_and_its_verdict_to_every_console(ports, tmp_path):
    b = flashing_bridge(ports, tmp_path)
    b._link_state = lambda *a: "alive"
    with b._lock:
        b.latest["armed"] = False

    async def scenario(ws):
        await claim(ws)
        await send(ws, type="firmware_list", id="l1")
        listed = await ack_for(ws, "l1", "firmware")
        assert "px4_fmu-v6x_default.px4" in [i["name"] for i in listed["images"]]
        await send(ws, type="flash", id="f1", name="px4_fmu-v6x_default.px4")
        assert (await ack_for(ws, "f1", "flash_ack"))["ok"] is True
        done = await recv_until(ws, lambda m: m.get("type") == "flash_done", tries=400)
        assert done["ok"] is True and done["text"] == "flashed a1b2c3d4e5 OK, router running"
        assert b.firmware.running is None and b.firmware.result["ok"] is True
        assert any("stopping the router" in ln for ln in b.firmware.lines)

    run_ws(b, ports, scenario)


def test_one_flash_at_a_time(ports, tmp_path):
    b = flashing_bridge(ports, tmp_path, body="echo started >&2\nsleep 2\n")
    b._link_state = lambda *a: "alive"
    with b._lock:
        b.latest["armed"] = False

    async def scenario(ws):
        await claim(ws)
        await send(ws, type="flash", id="f1", name="px4_fmu-v6x_default.px4")
        assert (await ack_for(ws, "f1", "flash_ack"))["ok"] is True
        await send(ws, type="flash", id="f2", name="px4_fmu-v6x_default.px4")
        assert "already flashing" in (await ack_for(ws, "f2", "flash_ack"))["text"]
        done = await recv_until(ws, lambda m: m.get("type") == "flash_done", tries=400)
        assert done["ok"] is False and "never said it flashed" in done["text"]

    run_ws(b, ports, scenario)


def test_gs_tells_the_script_it_gated_the_run(tmp_path):
    body = f'echo "[flash] gate=${F.BY_GS_ENV}" >&2\necho "[flash] flashed a1b2c3d4e5 OK, router running" >&2\n'
    lines: list[str] = []
    run(F.run(script(tmp_path, body), tmp_path / "x.px4", lines.append))
    assert lines[0] == "[flash] gate=1"


def test_an_image_without_a_git_hash_is_refused(tmp_path):
    d = images(tmp_path)
    (d / "nohash.px4").write_text(json.dumps({**IMAGE, "git_hash": ""}))
    fw = F.Firmware(str(d), str(script(tmp_path, SUCCESS)))
    with pytest.raises(F.FlashError, match="no git_hash"):
        fw.image("nohash.px4")


ROUTER = Path(__file__).resolve().parents[3] / "router"


def test_flash_sh_refuses_an_image_without_a_git_hash_before_touching_the_router(tmp_path):
    import subprocess
    px4 = tmp_path / "px4"
    (px4 / "Tools").mkdir(parents=True)
    (px4 / "Tools" / "px_uploader.py").write_text("")
    image = tmp_path / "nohash.px4"
    image.write_text(json.dumps({**IMAGE, "git_hash": ""}))
    r = subprocess.run([str(ROUTER / "flash.sh"), str(image)], capture_output=True, text=True, timeout=30,
                       env={**os.environ, "PX4_DIR": str(px4), "MAVLINK_BOARD": "/dev/null"})
    assert r.returncode == 2 and "has no git_hash" in r.stderr
    assert "stopping the router" not in r.stderr


def test_flash_sh_and_gs_name_the_same_gate_variable():
    assert f"BY_GS_ENV={F.BY_GS_ENV} " in (ROUTER / "flash.sh").read_text()

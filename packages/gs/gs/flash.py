"""Flash the board from the Setup page: list the declared images, run the declared flash script, stream its words.

Both paths are declared, never searched for: the directory the images are in (`--firmware-dir`, GS_FIRMWARE_DIR)
and the script that flashes (`--flash-script`, GS_FLASH_SCRIPT: Commandant's router/flash.sh, which stops the
router, flashes with PX4's uploader, always starts the router again, and ends "flashed <commit> OK, router
running" or says what failed). Unset, the Firmware tab says which to set and nothing can be flashed.

An image is named by its file name in that directory, never a path. The run is the script's: gs starts it in its
own session (so a stall can be stopped as a group, and the script's own trap restarts the router), streams every
line it prints, and calls it a success only when it exits 0 AND printed its OK line. Silence past FLASH_SILENCE_S
is a stall: gs sends SIGTERM, which flash.sh turns into its exit path (router back up), then SIGKILL after a grace.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import signal
import time
from pathlib import Path
from typing import Any, Awaitable, Callable

#: The script's last word on success (router/flash.sh `finish`).
OK_LINE = re.compile(r"flashed (\S+) OK, router running")
#: No output for this long is a stall. flash.sh is quiet for at most its BACK_TIMEOUT_S (90 s) while it waits
#: for PX4 to come back through the router.
FLASH_SILENCE_S = 150.0
#: The whole run, at most: an erase and a write take about a minute, the wait for the board 90 s.
FLASH_MAX_S = 600.0
#: After SIGTERM, how long flash.sh gets to restart the router before the group is killed.
FLASH_STOP_GRACE_S = 30.0
#: A progress bar redrawn with \r is passed on at most this often.
PROGRESS_EVERY_S = 0.25
#: Set in the script's environment by gs's own runner: gs has gated the run (the asker holds command, the board
#: says it is disarmed), so router/flash.sh does not ask gs again. Run by hand, flash.sh applies the same rule itself.
BY_GS_ENV = "COMMANDANT_FLASH_BY_GS"
IMAGE_NAME = re.compile(r"^[A-Za-z0-9_.-]+\.px4$")
LINES_KEPT = 400


class FlashError(Exception):
    """Why a flash is refused before anything runs."""


class Firmware:
    """The declared image directory and flash script, and the one run at a time."""

    def __init__(self, image_dir: str | None, script: str | None) -> None:
        self.image_dir = Path(image_dir) if image_dir else None
        self.script = Path(script) if script else None
        self.running: dict[str, Any] | None = None      # {"name", "since"} while a flash runs
        self.lines: list[str] = []                      # the last run's words, newest last
        self.result: dict[str, Any] | None = None       # the last run's verdict
        self._meta: dict[str, tuple[float, dict[str, Any]]] = {}

    def reason(self) -> str | None:
        """Why nothing can be flashed from the page, or None."""
        missing = [f for f, v in (("--firmware-dir", self.image_dir), ("--flash-script", self.script)) if v is None]
        if missing:
            return (f"not configured: start gs with {' and '.join(missing)} (GS_FIRMWARE_DIR, GS_FLASH_SCRIPT): "
                    "the folder of .px4 images and Commandant's router/flash.sh")
        assert self.image_dir is not None and self.script is not None
        if not self.image_dir.is_dir():
            return f"the firmware folder {self.image_dir} does not exist"
        if not (self.script.is_file() and os.access(self.script, os.X_OK)):
            return f"the flash script {self.script} is not an executable file"
        return None

    def _describe(self, p: Path) -> dict[str, Any]:
        st = p.stat()
        cached = self._meta.get(p.name)
        if cached and cached[0] == st.st_mtime:
            return cached[1]
        info: dict[str, Any] = {"name": p.name, "bytes": st.st_size, "modifiedMs": int(st.st_mtime * 1000)}
        try:
            doc = json.loads(p.read_text())
            commit = doc.get("git_hash")
            info["commit"] = commit[:10] if isinstance(commit, str) and commit else None
            info["boardId"] = doc.get("board_id") if isinstance(doc.get("board_id"), int) else None
            info["valid"] = isinstance(doc.get("image"), str)
        except (OSError, ValueError, AttributeError):
            info.update(commit=None, boardId=None, valid=False)
        self._meta[p.name] = (st.st_mtime, info)
        return info

    def images(self) -> list[dict[str, Any]]:
        """The .px4 images in the declared folder (not below it), newest first."""
        if self.reason() is not None:
            return []
        assert self.image_dir is not None
        found = [p for p in self.image_dir.iterdir() if p.is_file() and IMAGE_NAME.match(p.name)]
        return sorted((self._describe(p) for p in found), key=lambda i: -i["modifiedMs"])

    def image(self, name: Any) -> Path:
        """The image a console named, inside the declared folder, or FlashError."""
        why = self.reason()
        if why:
            raise FlashError(why)
        if not isinstance(name, str) or not IMAGE_NAME.match(name):
            raise FlashError(f"an image is a .px4 file name in the firmware folder, not {name!r}")
        assert self.image_dir is not None
        p = self.image_dir / name
        if not p.is_file():
            raise FlashError(f"no {name} in {self.image_dir}")
        if not self._describe(p).get("valid"):
            raise FlashError(f"{name} is not a PX4 image (no image in its JSON)")
        if not self._describe(p).get("commit"):
            raise FlashError(f"{name} has no git_hash: the board's commit could not be checked against it")
        return p

    def state(self) -> dict[str, Any]:
        """The `firmware` message: what can be flashed, and the run in progress or the last one."""
        return {"type": "firmware", "reason": self.reason(),
                "dir": str(self.image_dir) if self.image_dir else None,
                "script": str(self.script) if self.script else None,
                "images": self.images(), "running": self.running, "lines": self.lines[-LINES_KEPT:],
                "result": self.result}


def _kill(pid: int, sig: int) -> None:
    try:
        os.killpg(pid, sig)
    except (ProcessLookupError, PermissionError):
        pass


async def run(script: Path, image: Path, on_line: Callable[[str], Awaitable[None] | None],
              silence_s: float = FLASH_SILENCE_S, max_s: float = FLASH_MAX_S,
              grace_s: float = FLASH_STOP_GRACE_S) -> dict[str, Any]:
    """Run `script image`, passing each line it prints (stdout and stderr, in order) to `on_line`. Returns the
    verdict: {"ok", "text", "code", "commit"}. ok only on exit 0 with the script's OK line."""
    proc = await asyncio.create_subprocess_exec(
        str(script), str(image), stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT, start_new_session=True, env={**os.environ, BY_GS_ENV: "1"})
    assert proc.stdout is not None
    started = time.monotonic()
    said: list[str] = []
    ok_line: str | None = None
    stalled: str | None = None
    buf = b""
    last_bar = 0.0

    async def emit(line: str) -> None:
        nonlocal ok_line
        said.append(line)
        if OK_LINE.search(line):
            ok_line = line
        r = on_line(line)
        if asyncio.iscoroutine(r):
            await r

    while True:
        left = max_s - (time.monotonic() - started)
        if left <= 0:
            stalled = f"stopped: still running after {max_s:.0f} s"
            break
        try:
            chunk = await asyncio.wait_for(proc.stdout.read(4096), timeout=min(silence_s, left))
        except asyncio.TimeoutError:
            stalled = (f"stopped: no output for {silence_s:.0f} s" if min(silence_s, left) == silence_s
                       else f"stopped: still running after {max_s:.0f} s")
            break
        if not chunk:
            break
        buf += chunk
        # A line ends at \n; a progress bar redraws itself with \r and is passed on only now and then.
        while True:
            m = re.search(rb"[\r\n]", buf)
            if m is None:
                break
            seg, end, buf = buf[:m.start()], buf[m.start():m.end()], buf[m.end():]
            text = seg.decode("utf-8", "replace").rstrip()
            if not text:
                continue
            if end == b"\r":
                now = time.monotonic()
                if now - last_bar < PROGRESS_EVERY_S:
                    continue
                last_bar = now
            await emit(text)
    if buf.strip():
        await emit(buf.decode("utf-8", "replace").rstrip())
    if stalled is not None:
        # flash.sh traps TERM: its exit path starts the router again. The group, so the uploader stops too.
        _kill(proc.pid, signal.SIGTERM)
        try:
            await asyncio.wait_for(proc.wait(), timeout=grace_s)
        except asyncio.TimeoutError:
            _kill(proc.pid, signal.SIGKILL)
            await proc.wait()
            stalled += f"; it did not stop within {grace_s:.0f} s and was killed: check the router is running"
        # Whatever it said on the way out (the router restarting) still counts.
        rest = await proc.stdout.read()
        for seg in re.split(rb"[\r\n]+", rest):
            if seg.strip():
                await emit(seg.decode("utf-8", "replace").rstrip())
    code = await proc.wait()
    if stalled is None and code == 0 and ok_line is not None:
        m = OK_LINE.search(ok_line)
        return {"ok": True, "text": ok_line.removeprefix("[flash] "), "code": code, "commit": m[1] if m else None}
    failed = next((ln for ln in reversed(said) if "FAILED" in ln), None)
    if stalled is not None:
        text = stalled + (f" (last: {said[-1]})" if said else "")
    elif code == 0:
        text = "the script exited 0 but never said it flashed: treat the board as not flashed"
    else:
        text = (failed or (said[-1] if said else f"exited {code} with no output")).removeprefix("[flash] ")
    return {"ok": False, "text": text, "code": code, "commit": None}

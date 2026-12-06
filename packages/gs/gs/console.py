"""What the /console page needs from gs beyond the flight page's protocol: the
operator's raw-command allowlist and the scripts folder (docs/ws-contract.md,
"The console"). Both are declared on the command line; neither is searched for."""

from __future__ import annotations

import math
import re
import time
import tomllib
from pathlib import Path
from typing import Any

from . import protocol as P

SCRIPT_NAME = re.compile(r"^[A-Za-z0-9_.-]+\.cmd$")
SCRIPT_MAX_BYTES = 64 * 1024
LABEL_MAX = {"name": 40, "via": 80}
RAW_PARAMS = 7
# Commands gs sends with checks of their own: the pack relay one at a time
# (its acks name no pack), a stream rate within the link budget.
RAW_NOT_ALLOWED = P.RAW_NOT_ALLOWED


class ConsoleError(ValueError):
    """A console request gs turns down; the text is what the operator is told."""


def label(value: Any, kind: str) -> str | None:
    """A console's `name` or a write's `via`: display text only, bounded."""
    if not isinstance(value, str):
        return None
    text = " ".join(value.split())[:LABEL_MAX[kind]]
    return text or None


def load_raw_allow(path: str) -> dict[int, dict[str, Any]]:
    """The commands `command_raw` may send, as the operator wrote them: each
    `[[allow]]` names a MAV_CMD number, its name and why. Strict: a missing or
    unknown field, or a number listed twice, refuses the file."""
    try:
        doc = tomllib.loads(Path(path).read_text())
    except (OSError, tomllib.TOMLDecodeError) as exc:
        raise ConsoleError(f"--raw-allow {path}: {exc}") from exc
    if set(doc) != {"allow"} or not isinstance(doc["allow"], list) or not doc["allow"]:
        raise ConsoleError(f"--raw-allow {path}: expected one or more [[allow]] tables and nothing else")
    allowed: dict[int, dict[str, Any]] = {}
    for i, entry in enumerate(doc["allow"], 1):
        if not isinstance(entry, dict) or set(entry) != {"command", "name", "reason"}:
            raise ConsoleError(f"--raw-allow {path}: [[allow]] #{i} needs exactly command, name and reason")
        cmd = entry["command"]
        if isinstance(cmd, bool) or not isinstance(cmd, int) or not 0 <= cmd <= 0xFFFF:
            raise ConsoleError(f"--raw-allow {path}: [[allow]] #{i} command must be 0..65535, not {cmd!r}")
        if not all(isinstance(entry[k], str) and entry[k].strip() for k in ("name", "reason")):
            raise ConsoleError(f"--raw-allow {path}: [[allow]] #{i} name and reason must be non-empty text")
        if cmd in allowed:
            raise ConsoleError(f"--raw-allow {path}: command {cmd} is listed twice")
        if cmd in RAW_NOT_ALLOWED:
            raise ConsoleError(f"--raw-allow {path}: command {cmd} has its own verb with guards a raw "
                               f"send would skip: use `{RAW_NOT_ALLOWED[cmd]}`")
        allowed[cmd] = {"name": entry["name"], "reason": entry["reason"]}
    return allowed


def raw_params(value: Any) -> list[float]:
    """`command_raw` params: exactly seven finite numbers."""
    if not isinstance(value, list) or len(value) != RAW_PARAMS:
        raise ConsoleError(f"params must be a list of {RAW_PARAMS} numbers")
    out = []
    for p in value:
        if isinstance(p, bool) or not isinstance(p, (int, float)) or not math.isfinite(p):
            raise ConsoleError(f"params must be {RAW_PARAMS} finite numbers, not {p!r}")
        out.append(float(p))
    return out


class Scripts:
    """The `.cmd` files in the declared folder. A name is a file name in it,
    never a path."""

    def __init__(self, folder: str) -> None:
        self.folder = Path(folder)
        if not self.folder.is_dir():
            raise ConsoleError(f"--scripts {folder}: not a folder")

    def _path(self, name: Any) -> Path:
        if not isinstance(name, str) or not SCRIPT_NAME.fullmatch(name) or name.startswith("."):
            raise ConsoleError(f"a script name is letters, digits, _ . - ending .cmd, not {name!r}")
        return self.folder / name

    def list(self) -> list[dict[str, Any]]:
        items = []
        for p in sorted(self.folder.glob("*.cmd")):
            if not p.is_file() or not SCRIPT_NAME.fullmatch(p.name):
                continue
            try:
                with p.open("rb") as f:     # bounded: a huge file must not stall the loop
                    head = f.read(SCRIPT_MAX_BYTES)
                items.append({"name": p.name, "lines": len(head.splitlines()),
                              "modifiedMs": int(p.stat().st_mtime * 1000)})
            except OSError:
                continue
        return items

    def read(self, name: Any) -> str:
        path = self._path(name)
        try:
            if path.stat().st_size > SCRIPT_MAX_BYTES:
                raise ConsoleError(f"{name} is over {SCRIPT_MAX_BYTES // 1024} KiB: not a script this page runs")
            return path.read_text(errors="replace")
        except FileNotFoundError:
            raise ConsoleError(f"no script {name}") from None
        except OSError as exc:
            raise ConsoleError(f"could not read {name}: {exc}") from exc

    def save(self, name: Any, text: Any) -> None:
        path = self._path(name)
        if not isinstance(text, str):
            raise ConsoleError("a script's text must be a string")
        try:
            data = text.encode()
        except UnicodeEncodeError:
            raise ConsoleError("a script's text must be valid Unicode") from None
        if len(data) > SCRIPT_MAX_BYTES:
            raise ConsoleError(f"a script is at most {SCRIPT_MAX_BYTES // 1024} KiB")
        tmp = path.with_name(f".{path.name}.{int(time.time() * 1000)}.tmp")
        try:
            tmp.write_bytes(data)
            tmp.replace(path)       # whole or not at all: a reader never sees half a script
        except OSError as exc:
            tmp.unlink(missing_ok=True)
            raise ConsoleError(f"could not save {name}: {exc}") from exc

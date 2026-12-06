"""Each port is spelled once, in gs/protocol.py. The files that cannot import it (the CLI, which does not depend
on gs; the router's shell script; the hub's env template; the console's package.json) name the same numbers,
and no code in gs or the console spells them again."""

from __future__ import annotations

import re
from pathlib import Path

from gs import protocol as P

ROOT = Path(__file__).resolve().parents[3]


def _read(rel: str) -> str:
    return (ROOT / rel).read_text()


def test_the_files_that_cannot_import_the_ports_name_the_same_ones():
    hub = _read("packages/cli/commandant_cli/hub.py")
    assert f'ROUTER_GS_LINK = "{P.ROUTER_GS_ENDPOINT}"' in hub
    assert f'WS_PORT = "{P.WS_PORT}"' in hub
    assert f"udpc:127.0.0.1:{P.MAVLINK_GCS_PORT}" in _read("router/router.sh")
    assert f"\nGS_WS_PORT={P.WS_PORT}\n" in _read("packages/cli/commandant_cli/templates/gs.env")
    assert f"next dev -p {P.CONSOLE_DEV_PORT}" in _read("packages/console/package.json")
    assert f'GS_WS_PORT="${{GS_WS_PORT:-{P.WS_PORT}}}"' in _read("router/flash.sh")


def test_the_router_endpoint_is_loopback_only():
    assert P.ROUTER_GS_ENDPOINT.startswith("udpin:127.0.0.1:")


def test_no_code_spells_a_port_again():
    spelled = re.compile(rf"\b({P.WS_PORT}|{P.MAVLINK_GCS_PORT})\b")
    found = []
    for base, glob in (("packages/gs/gs", "*.py"), ("packages/console/src", "**/*.ts"),
                       ("packages/console/src", "**/*.tsx")):
        for f in (ROOT / base).glob(glob):
            if f.name in ("protocol.py", "protocol.gen.ts") or ".test." in f.name:
                continue
            for n, line in enumerate(f.read_text().splitlines(), 1):
                code = line.split("#")[0] if f.suffix == ".py" else line.split("//")[0]
                if spelled.search(code):
                    found.append(f"{f.relative_to(ROOT)}:{n}: {line.strip()}")
    assert not found, "a port spelled outside gs/protocol.py:\n" + "\n".join(found)

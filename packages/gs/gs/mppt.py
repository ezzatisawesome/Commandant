"""The Packet Digital solar MPPTs: their status as PX4 relays it, and the settings a ground station may change
through PX4's relay.

Status: PX4 reads each MPPT's mppt::Stream off DroneCAN and sends it as a DEBUG_FLOAT_ARRAY named "MPPT"
(decoded in bridge.py's _fold_array, laid out here).

Commands: MAV_CMD_USER_1 (31010) through mojave-px4's uavcan/mppt_control, the contract in mojave-fsw
docs/mppt-px4-integration.md sections 2-3: param1 the MPPT's node id, param2 the field (protocol.MPPT_FIELDS),
param3 the value. PX4 acks when the MPPT answers: ACCEPTED with result_param2 = the MPPT's value x 1000,
FAILED if it never answered, DENIED out of range or by the output-voltage rule (vout_set and cvt_set at most
UAVCAN_MPPT_VMAX; the output on only after a vout_set at or below it; the constant-voltage algorithm only
after a cvt_set at or below it), TEMPORARILY_REJECTED while one request is out. A command counts as done only
when the value the MPPT reports back is the value sent.
"""

from __future__ import annotations

import math
from typing import Any

from . import protocol as P

# The solar MPPTs: PX4 re-sends each one's DroneCAN status as a DEBUG_FLOAT_ARRAY
# named "MPPT", array_id = its node id, data[0] = the (append-only) layout version.
# The Packet Digital solar MPPTs. PX4 reads each one's mppt::Stream off DroneCAN
# and sends it as the standard DEBUG_FLOAT_ARRAY, name "MPPT", array_id = the
# MPPT's DroneCAN node id, at the 1 Hz the MPPT speaks (mojave-px4
# src/modules/mavlink/streams/MPPT_STATUS.hpp, whose data[] layout this is).
# data[0] is the layout version; the layout is append-only, so a newer one still
# reads here and an older one (or another sender's "MPPT") is refused.
MPPT_ARRAY_NAME = "MPPT"
MPPT_LAYOUT_VERSION = 1
MPPT_SLOTS = 4
# frame key suffix -> index in data[]: `mppt<slot><suffix>`. Faults is a bitmask:
# 1 over-voltage, 2 under-voltage, 4 over-current, 8 over-temperature.
MPPT_FIELDS = {"Faults": 1, "TempC": 2, "InV": 3, "InA": 4, "InW": 5, "OutV": 6, "OutA": 7, "OutW": 8}
MPPT_KEYS = ("Node", *MPPT_FIELDS)
DRONECAN_NODE_MAX = 127


def parse_mppts(text: str) -> tuple[int, ...]:
    """`--mppts 124,125`: the DroneCAN node id of the MPPT in each slot, in
    slot order. Raises ValueError with the reason."""
    try:
        nodes = tuple(int(x) for x in text.replace(" ", "").split(",") if x)
    except ValueError:
        raise ValueError(f"--mppts {text!r}: a comma-separated list of DroneCAN node ids, "
                         "e.g. --mppts 124,125") from None
    if (len(nodes) > MPPT_SLOTS or len(set(nodes)) != len(nodes)
            or not all(1 <= n <= DRONECAN_NODE_MAX for n in nodes)):
        raise ValueError(f"--mppts {text!r}: up to {MPPT_SLOTS} different node ids, "
                         f"each 1..{DRONECAN_NODE_MAX}")
    return nodes


# One MPPT as flat frame keys, `mppt<slot><suffix>`.
#
# A slot is the MPPT's position in the DECLARED list (`--mppts`), so the same
# MPPT is the same slot on every run, whichever speaks first, is missing or
# is added later. Slots used to be positions among the nodes heard so far, in
# ascending id: a lower id speaking late moved every other MPPT's readings to
# another slot mid-flight. Each slot is its own age group (`mppt<slot>`): one
# MPPT going quiet must not be hidden by the other still talking.
def mppt_frame(slot: int, node: int, values: dict[str, float]) -> dict[str, Any]:
    """One MPPT as flat frame keys, `mppt<slot><suffix>`. The slot is its place
    in the DECLARED list, so it never moves with who speaks first."""
    return {f"mppt{slot}Node": node, **{f"mppt{slot}{k}": v for k, v in values.items()}}


# --- commanding an MPPT ----------------------------------------------------------------------
ACK_WAIT_MS = P.MPPT_ACK_WAIT_MS      # sent once, its ack waited this long (PX4 waits for the MPPT)
_WORDS = {"output": "output", "vout_set": "vout_set", "dcdc_en": "dcdc_en (charge while disarmed)",
          "algorithm": "algorithm", "cvt_set": "cvt_set"}
_FIELD_OF = {v: k for k, v in P.MPPT_FIELDS.items()}
_REFUSALS = {1: "PX4 is busy with the previous MPPT request; try again",
             3: "not supported by this PX4 build (no mojave-px4 MPPT relay)",
             4: "the MPPT did not answer (a wrong node id, or the MPPT is off the bus)"}
_DENIED = ("PX4 denied it: out of range, or the output-voltage rule (vout_set and cvt_set at most "
           f"{P.MPPT_VMAX_PARAM}; the output on only after a vout_set at or below it; the constant-voltage "
           "algorithm only after a cvt_set at or below it)")


def command(args: dict[str, Any]) -> tuple[int, list[float]]:
    """A WS `mppt` command's args ({node, field, value}) -> (MAV_CMD, 7 params). The ranges are PX4's to
    refuse; gs refuses only what cannot be a request at all."""
    node, field, value = args.get("node"), args.get("field"), args.get("value")
    if isinstance(node, bool) or not isinstance(node, int) or not 1 <= node <= DRONECAN_NODE_MAX:
        raise ValueError(f"mppt needs a DroneCAN node id 1..{DRONECAN_NODE_MAX}, got {node!r}")
    if field not in P.MPPT_FIELDS:
        raise ValueError(f"mppt field must be one of {', '.join(P.MPPT_FIELDS)}, got {field!r}")
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(f"mppt {field} needs a finite number, got {value!r}")
    if field in ("output", "dcdc_en") and value not in (0, 1):
        raise ValueError(f"mppt {field} is 1 (on) or 0 (off), got {value!r}")
    if field == "algorithm" and int(value) not in P.MPPT_ALGORITHMS:
        raise ValueError(f"mppt algorithm must be one of {', '.join(map(str, P.MPPT_ALGORITHMS))}, got {value!r}")
    return P.MAV_CMD_MPPT, [float(node), float(P.MPPT_FIELDS[field]), float(value), 0, 0, 0, 0]


#: The MPPT changes that cannot lower the charge: switching the output or the converter back on. Every other
#: change (the output or the converter off, a new vout_set or cvt_set, another algorithm) can cut or cap what the
#: array gives the bus, so gs sends it only while the vehicle is known disarmed (bridge.armed_refusal).
SAFE_ARMED = (("output", 1), ("dcdc_en", 1))


def cuts_power(args: dict[str, Any]) -> bool:
    """Can this MPPT change cut or cap the charge it gives the bus?"""
    return (args.get("field"), args.get("value")) not in SAFE_ARMED


def _asked(params: list[float]) -> str:
    field = _FIELD_OF.get(int(params[1]), f"field {int(params[1])}")
    unit = P.MPPT_UNITS.get(field, "")
    return f"MPPT {int(params[0])} {_WORDS.get(field, field)} = {params[2]:g}{(' ' + unit) if unit else ''}"


def ack_text(params: list[float], result: int, param2: int, px4_said: str | None = None) -> tuple[bool, str]:
    """An MPPT command's COMMAND_ACK as (confirmed, what happened in words). ACCEPTED counts only when the
    value the MPPT reports back is the value sent."""
    asked = _asked(params)
    if result == 0:
        want = round(params[2] * P.MPPT_VALUE_SCALE)
        if param2 == want:
            return True, f"{asked}: confirmed, the MPPT reports {param2 / P.MPPT_VALUE_SCALE:g}"
        return False, (f"{asked}: PX4 accepted it but the MPPT reports {param2 / P.MPPT_VALUE_SCALE:g} "
                       f"({param2}), not {params[2]:g} ({want}). The command reached the MPPT; what it reports "
                       "back may be its live state rather than the setting. Read its tile before sending again")
    if result == 2:
        return False, f"{asked}: {_DENIED}" + (f". PX4 said: {px4_said}" if px4_said else "")
    return False, f"{asked}: " + _REFUSALS.get(result, f"MAV_RESULT {result}") + (f". PX4 said: {px4_said}" if px4_said else "")


def readback_differs(result: int, ok: bool) -> bool:
    """PX4 accepted the command but the MPPT's readback is another value: worth knowing (amber), not a refusal."""
    return result == 0 and not ok


def no_answer(params: list[float]) -> str:
    return (f"{_asked(params)}: no answer from PX4 in {ACK_WAIT_MS / 1000:.0f} s; the MPPT may still "
            "have acted, so read its status before sending again")

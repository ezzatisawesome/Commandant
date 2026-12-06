"""PX4 parameters on the wire: the encoding, and what counts as the vehicle confirming a write.

The protocol itself (the list, paced reads, gap sweeps, set-and-confirm) is a state machine in bridge.py:
it runs on gs's duration clock and its timers, which the tests drive in place.
"""

from __future__ import annotations

import struct

from pymavlink import mavutil

M = mavutil.mavlink

# PX4 memcpy's an integer param into the float field: decode and encode by bit pattern.
# PX4 encodes integer params BYTE-WISE into PARAM_VALUE.param_value (the
# MAV_PROTOCOL_CAPABILITY_PARAM_ENCODE_BYTEWISE convention): the int32's bytes are
# memcpy'd into the float field. pymavlink hands us that float, so an INT32 of 1
# arrives as 1.4e-45. Decode/encode through the bit pattern for integer types.
_INT_PTYPES = {
    M.MAV_PARAM_TYPE_UINT8, M.MAV_PARAM_TYPE_INT8, M.MAV_PARAM_TYPE_UINT16,
    M.MAV_PARAM_TYPE_INT16, M.MAV_PARAM_TYPE_UINT32, M.MAV_PARAM_TYPE_INT32,
}


def param_decode(wire: float, ptype: int) -> float:
    """Wire float -> logical value. Integer types come back as an int."""
    if ptype in _INT_PTYPES:
        try:
            return struct.unpack("<i", struct.pack("<f", wire))[0]
        except (struct.error, OverflowError):
            return wire
    return wire


def param_encode(value: float, ptype: int) -> float:
    """Logical value -> wire float for PARAM_SET."""
    if ptype in _INT_PTYPES:
        return struct.unpack("<f", struct.pack("<i", int(round(value))))[0]
    return float(value)



def wire_f32(v: float) -> float:
    """A float as MISSION_ITEM_INT and PARAM_VALUE carry it (float32)."""
    return struct.unpack("<f", struct.pack("<f", float(v)))[0]


# Is a PARAM_VALUE echo the value we set?
#
# PX4 stores a float param as float32, so compare there and not at a fixed
# 1e-4: 25000.1 comes back as 25000.0996 (a false "rejected"), and a gain of
# 1e-4 "matched" a stale echo of 5e-5 (a false "set"). Equal as float32, or
# within a few float32 ulps of each other, is the vehicle's own value.
def param_echo_matches(echoed: float, sent: float, ptype: int | None = None) -> bool:
    """Is a PARAM_VALUE echo the value we set? An integer param (PARAM_VALUE's param_type an integer type, or a
    value param_decode returned as an int, which it does only for those) is compared exactly: as float32 a few
    ulps span several integers above ~2M, so a device id one off "matched". A float param compares as float32,
    within a few ulps."""
    if ptype in _INT_PTYPES or (ptype is None and isinstance(echoed, int) and not isinstance(echoed, bool)):
        try:
            return float(sent) == int(echoed) and float(sent).is_integer()
        except (TypeError, ValueError, OverflowError):
            return False
    try:
        a, b = wire_f32(echoed), wire_f32(sent)
    except (OverflowError, struct.error, TypeError, ValueError):
        return False
    return a == b or abs(a - b) <= 4 * 1.2e-7 * max(abs(a), abs(b))

"""The battery packs' own status, and what changed, in words an operator can act on.

PX4 hears each Mojave BMS pack on DroneCAN and re-sends it as a
DEBUG_FLOAT_ARRAY named "BMS", array_id = the pack's CAN node id (mojave-px4
streams/BMS_STATUS.hpp). PX4 itself turns the pack's 26 faults into six
phrases, says "failed to arm" for every reason a pack is off, and says nothing
at all for a pack that stopped charging. So the array is decoded here
(`decode`, mirroring mojave-fsw tools/dut-driver/px4_bms.py) and every CHANGE
becomes an event (`PackWatch`): what happened, what the pack is doing now, what
to do, and the raw codes. A pack is switched on or off, or its faults cleared,
through PX4's relay (`command`), and the answer said in words (`ack_text`).

The wording of each fault and its advice is the firmware's behaviour as written
up in "How a battery pack's BMS behaves" (4 December 2026). What the pack "is
doing now" is never taken from that table: it is the state and switches the
pack itself just reported.
"""

from __future__ import annotations

import math
from typing import Any

from . import protocol as P

ARRAY_NAME = "BMS"
LAYOUT_VERSION = 1           # the layout only grows: a later one still starts with this
LAYOUT_LEN = 23
NODE_FIRST, NODE_LAST = 40, 51      # units.csv: node = 39 + unit, units 1..12
CELLS, NTCS = 6, 4
TEMP_ABSENT = -128
# No array for this long, while the vehicle link itself is up, is a silent pack.
# PX4 sends each pack at 1 Hz on a radio and gives up on one after 3 s.
SILENT_MS = P.PACK_SILENT_MS
# A charge-only fault opens the charge switch and retries it every 30 s. A
# reopening this soon after a close is that retry failing, not news.
CHARGE_RETRY_MS = 5000

STATES = {0: "disabled", 1: "active", 2: "lockout"}
F_CHARGE, F_DISCHARGE, F_BALANCING, F_CELLS_STALE, F_UNCONFIRMED = 1, 2, 4, 8, 16

# MAV_SEVERITY, as the console's alert policy reads it: 4 and worse interrupt,
# 3 and worse stay up until dismissed.
CRITICAL, ERROR, WARNING, NOTICE, INFO = 2, 3, 4, 5, 6

# A fault that changes 3 times in 60 s is said once as flapping, then not again
# until it has held one state for 60 s: a chattering fault must not bury a
# lockout. State changes are never held back.
FLAP_TRANSITIONS = 3
FLAP_WINDOW_MS = 60_000
FLAP_STABLE_MS = 60_000

# Leaving lockout clears the chip's latched faults itself (bms-fsw protection.py
# tick), so there is no "clear faults" step for the operator.
_LOCKOUT_DO = "Wait out the lockout (5 to 60 s), then send on; on is allowed while armed."
# The hard faults that mean the pack or its protection is damaged
# (protection._HARD_FAULTS, less the ones with their own advice below).
_STAYS_OFF_DO = ("This pack stays off. Land on the remaining packs. "
                 "Do not re-enable it in flight.")
_USB_DO = "Check the pack over its USB before sending on."
_CHARGE_DO = ("Nothing: the pack keeps powering the aircraft and tries its charge "
              "switch again every 30 s.")
# Fault bit -> (name, what it means, what the firmware does about it, severity
# when raised, what the operator should do). Bit order is bms-fsw
# protection._FAULT_BITS, append-only.
FAULTS: tuple[tuple[str, str, str, int, str], ...] = (
    ("OV", "a cell is too full (4.25 V)", "charge only", NOTICE, _CHARGE_DO),
    ("UV", "a cell is too low (warns at 2.80 V, cuts at 2.60 V)", "warns, then locks out on a cut",
     CRITICAL, "This pack is nearly empty. If it cuts: " + _STAYS_OFF_DO),
    ("PACK_OV", "the pack is too full (25.8 V)", "charge only", NOTICE, _CHARGE_DO),
    ("PACK_UV", "the pack voltage is too low (cuts at 15.6 V)", "warns, then locks out on a cut",
     CRITICAL, "This pack is nearly empty. If it cuts: " + _STAYS_OFF_DO),
    ("OC_CHG", "charging too fast (10 A)", "charge only", NOTICE, _CHARGE_DO),
    ("OC_DIS", "discharge current too high (warns at 20 A; cuts at 40 A for 2.5 s or 75 A)",
     "warns, then locks out on a cut", CRITICAL, "Reduce the load. If it cuts: " + _STAYS_OFF_DO),
    ("SC", "short circuit on discharge (100 A)", "locks out", CRITICAL, _STAYS_OFF_DO),
    ("OT", "the measurement chip is too hot (105 C)", "locks out", CRITICAL, _LOCKOUT_DO),
    ("NTC_CHG", "too cold to charge (0 C or below)", "charge only", NOTICE,
     "Nothing. Charging resumes at 3 C."),
    ("NTC_DSG", "cells too hot or too cold to discharge", "nothing: no cell temperature sensors are fitted",
     WARNING, "Not expected: this check is not active. Check the pack over its USB."),
    ("PCB_HOT", "the switch area is hot (warns at 85 C, cuts at 100 C)", "warns, then locks out on a cut",
     CRITICAL, "Reduce the load. If it cuts: " + _STAYS_OFF_DO),
    ("OPEN_WIRE", "a cell sense wire is broken", "blocks on", ERROR, _USB_DO),
    ("MISMATCH", "gross cell imbalance (0.30 V)",
     "stops charge and refuses on while it is up; the measurement chip may cut the pack "
     "at 0.30 V, and that locks it out (AFE_CUT)", CRITICAL,
     "Expect to lose this pack: plan to land on the remaining packs. If it cuts: " + _STAYS_OFF_DO),
    ("DEAD", "a dead cell (under 1.50 V)", "locks out", CRITICAL, _USB_DO),
    ("DRIVER", "the measurement chip reports a switch driver fault", "locks out", CRITICAL, _STAYS_OFF_DO),
    ("VDD_UV", "the measurement chip's supply is low", "locks out", CRITICAL, _STAYS_OFF_DO),
    ("3V3_UV", "the 3.3 V rail is low", "locks out", CRITICAL, _STAYS_OFF_DO),
    ("OTP_CRC", "the measurement chip's factory settings fail their check", "locks out", CRITICAL, _STAYS_OFF_DO),
    ("IMBALANCE", "cells have spread apart (0.15 V)", "warns, and blocks on", WARNING,
     "Nothing in flight. The pack will refuse on while this is up."),
    ("UT", "cells too cold", "nothing: no cell temperature sensors are fitted",
     WARNING, "Not expected: this check is not active. Check the pack over its USB."),
    ("AFE_COMM", "the BMS cannot read its measurement chip", "warns, leaves the switches, blocks on",
     ERROR, _USB_DO),
    ("FET_FAIL", "a switch reads closed when told to open", "locks out, remembered across restarts",
     CRITICAL, "Needs someone at the pack: clear_fet_fail over its USB. Clear faults does not clear this one."),
    ("AFE_CUT", "the measurement chip opened discharge by itself", "locks out", CRITICAL, _STAYS_OFF_DO),
    ("SC_CHG", "short on the charge path (25 A)", "charge only", WARNING, _CHARGE_DO),
    ("AFE_RESET", "the measurement chip lost its settings",
     "repairs itself and switches back on in about 1 s; raised for one reading only, "
     "so the chip reset count is the record", WARNING,
     "Nothing if it comes back on. Send on if it stayed off."),
    ("THERM_FAIL", "a temperature sensor is open or shorted", "warns, and blocks on", WARNING, _USB_DO),
)
CHARGE_ONLY = frozenset(n for n, _m, does, _s, _d in FAULTS if does == "charge only")
STAYS_OFF = frozenset(n for n, _m, _does, _s, do in FAULTS if do == _STAYS_OFF_DO)


def parse_packs(text: str) -> tuple[int, ...] | None:
    """`--packs 40,41`: the CAN node ids of the packs this aircraft flies on, or None when not declared (empty).
    Preflight requires each of them on and reporting. Raises ValueError with the reason."""
    if not text.strip():
        return None
    try:
        nodes = tuple(int(x) for x in text.replace(" ", "").split(",") if x)
    except ValueError:
        raise ValueError(f"--packs {text!r}: a comma-separated list of pack CAN node ids, e.g. --packs 40,41") from None
    if not nodes or len(set(nodes)) != len(nodes) or not all(NODE_FIRST <= n <= NODE_LAST for n in nodes):
        raise ValueError(f"--packs {text!r}: different node ids, each {NODE_FIRST}..{NODE_LAST}")
    return nodes


def unit_of(node: int) -> int:
    return node - 39


def fault_names(bits: int) -> list[str]:
    """The set bits by name; one this gs has no name for is `BIT<n>`."""
    return [FAULTS[b][0] if b < len(FAULTS) else f"BIT{b}"
            for b in range(bits.bit_length()) if bits >> b & 1]


def unreadable(data: Any) -> str | None:
    """Why this array is not read, in words, or None when `decode` reads it."""
    d = list(data[:LAYOUT_LEN])
    if len(d) < LAYOUT_LEN:
        return f"it has {len(d)} values and the layout needs {LAYOUT_LEN}"
    if not all(math.isfinite(x) for x in d):
        return "it holds a value that is not a number (NaN or infinity)"
    if round(d[0]) < LAYOUT_VERSION:
        return (f"its layout version is {round(d[0])} and this gs reads "
                f"{LAYOUT_VERSION} and later")
    return None


def decode(data: Any) -> dict[str, Any] | None:
    """DEBUG_FLOAT_ARRAY "BMS" data -> the pack's status, or None for a layout
    this does not read (`unreadable` says why)."""
    if unreadable(data) is not None:
        return None
    d = [int(round(x)) for x in data[:LAYOUT_LEN]]
    cells = [mv / 1000.0 for mv in d[6:6 + CELLS]]
    temps = [None if t == TEMP_ABSENT else t for t in d[12:12 + NTCS]]
    return {
        "state": d[2], "flags": d[3], "faults": d[4] | d[5] << 16,
        # A zero is a cell the chip has not measured: no min, max or spread then.
        "cells": cells if all(cells) else None,
        "temps": temps, "die": None if d[16] == TEMP_ABSENT else d[16],
        "resets": d[21], "uptime": d[22],
    }


FRAME_KEYS = ("Node", "State", "ChargeOn", "DischargeOn", "Faults", "FaultBits", "CellMinV",
              "CellMaxV", "CellSpreadV", "TempsC", "DieTempC", "UptimeS", "ChipResets")


def frame_keys(node: int, p: dict[str, Any]) -> dict[str, Any]:
    """One pack as flat frame keys, `pack<unit><suffix>` (FRAME_KEYS). Keyed by
    the pack's unit number, which is its CAN node id and nothing else: a pack
    is the same key on every run, whichever speaks first or is missing."""
    cells = p["cells"]
    values = (node, STATES.get(p["state"]), bool(p["flags"] & F_CHARGE),
              bool(p["flags"] & F_DISCHARGE), fault_names(p["faults"]), p["faults"],
              min(cells) if cells else None, max(cells) if cells else None,
              round(max(cells) - min(cells), 3) if cells else None,
              p["temps"], p["die"], p["uptime"], p["resets"])
    return {f"pack{unit_of(node)}{k}": v for k, v in zip(FRAME_KEYS, values)}


def doing(p: dict[str, Any]) -> str:
    """What the pack says it is doing now, from its own state and switches."""
    chg, dsg = p["flags"] & F_CHARGE, p["flags"] & F_DISCHARGE
    switches = ("both switches closed" if chg and dsg else
                "discharge switch closed, charge switch open" if dsg else
                "charge switch closed, discharge switch open" if chg else "both switches open")
    if p["flags"] & F_UNCONFIRMED:
        switches += " (an opening is not yet confirmed)"
    state = {0: "Off", 1: "On", 2: "Locked out"}.get(p["state"], f"State code {p['state']}")
    return f"{state}: {switches}."


class PackWatch:
    """Each pack's last status, and the events its changes make.

    `heard`, `silent` and `settled` return events: dicts with `event`,
    `severity`, `pack`, `node`, `what`, `now`, `do` and `codes`. Times are the
    caller's monotonic ms."""

    def __init__(self) -> None:
        self.packs: dict[int, dict[str, Any]] = {}      # node -> last decode, plus bookkeeping
        self.link_since: int | None = None              # see silent()
        # (node, fault bit) -> {"times": recent transitions, "quiet": held back}
        self._flap: dict[tuple[int, int], dict[str, Any]] = {}

    def clear(self) -> None:
        """Another vehicle's packs. A reopened link to the same vehicle keeps them."""
        self.packs.clear()
        self._flap.clear()
        self.link_since = None

    @staticmethod
    def _on_do(p: dict[str, Any], otherwise: str) -> str:
        """What to say about switching the pack back on: never "send on" after
        a fault that means it must stay off."""
        if not p["cut_by"]:
            return otherwise
        return f"It was cut by {', '.join(sorted(p['cut_by']))}. {_STAYS_OFF_DO}"

    def _event(self, node: int, p: dict[str, Any], event: str, severity: int,
               what: str, do: str, now_text: str | None = None, **codes: Any) -> dict[str, Any]:
        return {"event": event, "severity": severity, "pack": unit_of(node), "node": node,
                "what": f"Pack {unit_of(node)} {what}", "now": now_text or doing(p), "do": do,
                "codes": {"state": p["state"], "flags": p["flags"], "faults": p["faults"],
                          "uptimeS": p["uptime"], "chipResets": p["resets"], **codes}}

    def _state_event(self, node: int, p: dict[str, Any], armed: bool, first: bool) -> dict[str, Any]:
        lead = "heard for the first time: it" if first else "changed state: it"
        s = p["state"]
        if s == 1:
            return self._event(node, p, "state", INFO, f"{lead} is on.", "Nothing.")
        if s == 0:
            # Off is routine on the ground and a lost pack in the air.
            return self._event(
                node, p, "state", CRITICAL if armed else WARNING,
                f"{lead} is off. It was switched off, or stayed off after a restart or a lockout.",
                self._on_do(p, "It stays off until told: send on if it should be on "
                               "(allowed while armed)."))
        if s == 2:
            return self._event(node, p, "state", CRITICAL,
                               f"{lead} is locked out. It never comes back by itself.",
                               self._on_do(p, _LOCKOUT_DO))
        return self._event(node, p, "state", ERROR,
                           f"{lead} reports state code {s}, which this gs does not know.", _USB_DO)

    def heard(self, node: int, p: dict[str, Any], now: int, armed: bool = False) -> list[dict[str, Any]]:
        """Fold one decoded array in and return what changed."""
        old = self.packs.get(node)
        # cut_by: the stay-off faults seen since the pack was last on. They
        # clear when the lockout ends, and the advice must outlive them.
        raised = STAYS_OFF.intersection(fault_names(p["faults"]))
        p = dict(p, at=now, silent=False,
                 chg_closed_at=old["chg_closed_at"] if old else None,
                 cut_by=raised if old is None or (p["state"] == 1 and not raised)
                 else old["cut_by"] | raised)
        self.packs[node] = p
        out: list[dict[str, Any]] = []
        if old is None:
            out.append(self._state_event(node, p, armed, first=True))
            old = dict(p, faults=0)         # so every fault it arrived with is said
        else:
            if old["silent"]:
                out.append(self._event(
                    node, p, "returned", INFO,
                    f"is reporting again after {(now - old['at']) / 1000:.0f} s of silence.",
                    self._on_do(p, "Nothing if it is on. Send on if it should be on and is not.")))
            if p["uptime"] >= old["uptime"] and p["resets"] > old["resets"]:
                # AFE_RESET is raised for one evaluation, which a 1 Hz report
                # mostly misses: the count is what shows it happened.
                out.append(self._event(
                    node, p, "chip_reset", WARNING,
                    f"had its measurement chip lose its settings and be set up again "
                    f"(chip resets went from {old['resets']} to {p['resets']}). Both switches "
                    "open while that happens; the pack switches back on by itself if it was on.",
                    "Nothing if it is on. Send on if it stayed off.",
                    chipResetsBefore=old["resets"]))
            if p["uptime"] < old["uptime"]:
                out.append(self._event(
                    node, p, "restart", WARNING,
                    f"restarted (its uptime went from {old['uptime']} s to {p['uptime']} s): "
                    "a watchdog, a crash or a power glitch.",
                    "Its output is open while it boots, then it follows its saved choice. "
                    "Send on if it stayed off.", uptimeBeforeS=old["uptime"]))
            if p["state"] != old["state"]:
                out.append(self._state_event(node, p, armed, first=False))
        changed = p["faults"] ^ old["faults"]
        for bit in (b for b in range(changed.bit_length()) if changed >> b & 1):
            name, meaning, does, severity, do = (
                FAULTS[bit] if bit < len(FAULTS) else
                (f"BIT{bit}", "a fault newer than this gs knows", "unknown", ERROR, _USB_DO))
            up = p["faults"] >> bit & 1
            flap = self._flap.setdefault((node, bit), {"times": [], "quiet": False})
            flap["times"] = [t for t in flap["times"] if now - t < FLAP_WINDOW_MS] + [now]
            if flap["quiet"]:
                continue
            if len(flap["times"]) >= FLAP_TRANSITIONS:
                flap["quiet"] = True
                out.append(self._event(
                    node, p, "fault_flapping", min(severity, WARNING),
                    f"keeps raising and clearing {name} ({meaning}): {len(flap['times'])} changes "
                    f"in {FLAP_WINDOW_MS / 1000:.0f} s. It is {'raised' if up else 'clear'} now. "
                    f"Its changes are not announced again until it has held one state for "
                    f"{FLAP_STABLE_MS / 1000:.0f} s; a change of pack state always is.",
                    do, fault=name, bit=bit))
            elif up:
                out.append(self._event(node, p, "fault_raised", severity,
                                       f"raised {name}: {meaning}. The firmware's response: {does}.",
                                       do, fault=name, bit=bit))
            else:
                out.append(self._event(
                    node, p, "fault_cleared", INFO, f"cleared {name} ({meaning}).",
                    "Nothing." if p["state"] == 1 else self._on_do(p, "Send on if it should be on."),
                    fault=name, bit=bit))
        chg, was = p["flags"] & F_CHARGE, old["flags"] & F_CHARGE
        if chg and not was:
            p["chg_closed_at"] = now
        why = [n for n in fault_names(p["faults"]) if n in CHARGE_ONLY]
        retry = p["chg_closed_at"] is not None and now - p["chg_closed_at"] < CHARGE_RETRY_MS
        if was and not chg and why and p["flags"] & F_DISCHARGE and not retry:
            out.append(self._event(
                node, p, "charge_open", NOTICE,
                f"opened its charge switch on a charge-only fault ({', '.join(why)}). "
                "It still powers the aircraft but takes no charge.",
                FAULTS[[f[0] for f in FAULTS].index(why[0])][4], faultsCharge=why))
        return out

    def settled(self, now: int) -> list[dict[str, Any]]:
        """Flapping faults that have now held one state for FLAP_STABLE_MS:
        said, with the state they ended in, and announced normally again."""
        out = []
        for (node, bit), flap in list(self._flap.items()):
            if now - flap["times"][-1] < FLAP_STABLE_MS:
                continue
            del self._flap[(node, bit)]
            p = self.packs.get(node)
            if not flap["quiet"] or p is None:
                continue
            name, meaning, _does, severity, do = (
                FAULTS[bit] if bit < len(FAULTS) else
                (f"BIT{bit}", "a fault newer than this gs knows", "unknown", ERROR, _USB_DO))
            up = p["faults"] >> bit & 1
            out.append(self._event(
                node, p, "fault_settled", severity if up else INFO,
                f"has stopped changing {name} ({meaning}): it has been "
                f"{'raised' if up else 'clear'} for {FLAP_STABLE_MS / 1000:.0f} s.",
                do if up else "Nothing.", fault=name, bit=bit))
        return out

    def silent(self, now: int, link_fresh: bool, armed: bool = False) -> list[dict[str, Any]]:
        """Packs that stopped reporting while the vehicle link kept talking. A
        dead link is the link's failure, not every pack's, so a pack's clock
        only runs while the link is up. Armed, a silent pack is CRITICAL:
        nothing says whether it still powers the aircraft."""
        if not link_fresh:
            self.link_since = None
            return []
        if self.link_since is None:
            self.link_since = now
        out = []
        for node, p in self.packs.items():
            if not p["silent"] and now - max(p["at"], self.link_since) > SILENT_MS:
                p["silent"] = True
                out.append(self._event(
                    node, p, "silent", CRITICAL if armed else ERROR,
                    f"went silent: no status for {SILENT_MS / 1000:.0f} s while the vehicle link is up.",
                    "Check the pack over its USB: CAN wiring, or a stalled BMS.",
                    now_text="Unknown. Silence says nothing about its switches; "
                             "the codes are the last it sent."))
        return out


# --- commanding a pack -----------------------------------------------------------
# mojave-px4 relays one command to one pack (bms_control.hpp): MAV_CMD_USER_2,
# param1 the pack's node id, param2 its mojave.bms.OutputCmd COMMAND_*. The
# COMMAND_ACK carries the pack's RESULT_* in `progress` and its state after the
# command in `result_param2`. The wording mirrors mojave-fsw
# tools/dut-driver/px4_bms.py (command_pack).
MAV_CMD_PACK = P.MAV_CMD_PACK                # MAV_CMD_USER_2
ACTIONS = P.PACK_ACTIONS                    # OutputCmd COMMAND_DISABLE / ENABLE / CLEAR_FAULTS
_ACTION_WORDS = {0: "off", 1: "on", 2: "clear faults"}
_STATE_WORDS = {0: "off", 1: "on", 2: "locked out"}
# The pack answers within its 4 s watchdog and PX4 waits 4.5 s for it, so a
# pack command is sent once and its ack waited for this long: a resend inside
# that window only meets PX4 still busy with the first.
ACK_WAIT_MS = P.PACK_ACK_WAIT_MS
# Why PX4 acks a command that was not applied, by (MAV_RESULT, the pack's RESULT_*).
_PACK_REFUSALS = {(2, 2): "the pack's interlocks blocked it (a fault, LOCKOUT or a silent AFE)",
                  (4, 0): "the pack rejected the request or did not answer"}
# (2, 0) is PX4 refusing before anything reached the pack; result_param2 is then
# why (UavcanBmsControl::Refusal). A build from before the reasons sends 0.
_PX4_REFUSALS = {
    0: "PX4 refused it and this PX4 build does not say why: the vehicle is armed, "
       "or PX4 does not hear this pack",
    1: "PX4 refused it as a bad request (the node id or the command)",
    2: "the vehicle is armed and PX4 does not switch a pack off while armed; disarm first",
    3: "PX4 does not hear this pack on CAN; check its power, its CAN cable and its node id",
    4: "PX4 has not heard this pack's status for 3 s; retry once its telemetry is back",
    5: "the pack is in LOCKOUT; wait for the lockout to end, then clear faults and enable again",
    6: "airspeed or ground speed says the vehicle is flying, and PX4 does not switch a pack "
       "off in flight; on the ground, the pack's own USB disable isolates it",
    7: "the pack is under load (its current is above UAVCAN_BMS_OFF_A); remove the load, "
       "or use the pack's own USB to isolate it",
    8: "this PX4 build lacks a threshold parameter a pack switch-off is judged by "
       "(LNDFW_AIRSPD_MAX, LNDFW_VEL_XY_MAX or UAVCAN_BMS_OFF_A), so it does not switch a "
       "pack off; flash a mojave-px4 build that has all three, or use the pack's own USB "
       "to isolate it",
}
_MAV_RESULTS = {0: "accepted", 1: "PX4 is busy with the previous pack request; try again",
                2: "value refused", 3: "not supported by this PX4 build (no mojave-px4 pack relay)",
                4: "the device did not answer"}


def command(args: dict[str, Any]) -> tuple[int, list[float]]:
    """A WS `pack` command's args ({node, action}) -> (MAV_CMD, 7 params)."""
    node, action = args.get("node"), args.get("action")
    if isinstance(node, bool) or not isinstance(node, int):
        raise ValueError(f"pack needs an integer node id, got {node!r}")
    if not NODE_FIRST <= node <= NODE_LAST:
        raise ValueError(f"pack node id {node} is outside {NODE_FIRST}..{NODE_LAST}")
    if action not in ACTIONS:
        raise ValueError(f"pack action must be one of {', '.join(ACTIONS)}, got {action!r}")
    return MAV_CMD_PACK, [float(node), float(ACTIONS[action]), 0, 0, 0, 0, 0]


def _asked(params: list[float]) -> str:
    node = int(params[0])
    return f"Pack {unit_of(node)} (node {node}) {_ACTION_WORDS.get(int(params[1]), 'command')}"


def ack_text(params: list[float], result: int, progress: int, param2: int) -> tuple[bool, str]:
    """A pack command's COMMAND_ACK as (applied, what happened in words)."""
    asked = _asked(params)
    if (result, progress) == (2, 0):        # param2 is PX4's reason here, not a pack state
        return False, f"{asked}: " + _PX4_REFUSALS.get(
            param2, f"PX4 refused it (reason {param2}, newer than this gs)")
    now = f"; it is now {_STATE_WORDS.get(param2, f'in state code {param2}')}"
    if result == 0:
        return True, f"{asked}: accepted{now}"
    if (result, progress) == (2, 2):
        return False, f"{asked}: {_PACK_REFUSALS[(2, 2)]}{now}"
    return False, f"{asked}: " + _PACK_REFUSALS.get(
        (result, progress), _MAV_RESULTS.get(result, f"MAV_RESULT {result}"))


def no_answer(params: list[float]) -> str:
    """A pack command PX4 never acknowledged."""
    return (f"{_asked(params)}: no answer from PX4 in {ACK_WAIT_MS / 1000:.0f} s. The command or "
            "its answer was lost, or this PX4 build has no pack relay; the pack may still have "
            "acted, so read its tile before sending again")


def statustext(ev: dict[str, Any], t_ms: int) -> dict[str, Any]:
    """An event as the `statustext` message consoles already show, with the
    structured parts beside the sentence."""
    return {"type": "statustext", "severity": ev["severity"], "t": t_ms, "source": "pack",
            "text": f"{ev['what']} Now: {ev['now']} Do: {ev['do']}",
            **{k: ev[k] for k in ("event", "pack", "node", "what", "now", "do", "codes")}}

#!/usr/bin/env python3
"""
MFD Hub  -  runs on the gaming PC (standard library only).

 * Receives game data from the mod:
       UDP  JSON object per packet  -> port 49098
       HTTP POST JSON to /api/data  -> port 8080
       HTTP POST RMWS packet to /data -> port 8080 (Arma Reforger RMWS v0.14 straight from the game, PC or console);
       the reply names this hub's screens for the game's "Number of external screens" setting
 * Serves every MFD screen: Raspberry Pi screens, phones/tablets and
   pre-made MFDs (WINWING / MOZA / Thrustmaster Cougar / any monitor).
 * Setup page:  http://localhost:8080/setup
 * Windows only: reads pre-made MFD bezel buttons (as game controllers, or
   straight from the HID driver for panels Windows doesn't show as one, such
   as the MOZA AMPCD) and opens full-screen MFD windows on chosen monitors.
 * MAP picture (RMWS v0.14): builds the game's map from RMWS map captures (!RMWS mapcapture) with mapcap.py
   and serves it as tiles at /maps/<map key>/ for the MAP page.
 * Music (optional): runs the music helper (spotify_ptt_helper.py) and keeps it
   running, shows what it shares in music_status.json, and sends it
   PLAY / NEXT / PREV / volume on UDP.

Each MFD screen is a "display" in config.json, viewed at /?d=<id>.
"""
import ctypes
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import mapcap

VERSION = "2.7.2"
IS_WIN = os.name == "nt"
HERE = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.environ.get("MFD_WEB", os.path.join(HERE, "web"))
HTTP_PORT = int(os.environ.get("MFD_HTTP_PORT", "8080"))
UDP_PORT = int(os.environ.get("MFD_UDP_PORT", "49098"))
MAX_BODY = 256 * 1024
STREAM_MAX_HZ = 60


def _default_data_dir():
    if IS_WIN:
        return os.path.join(os.environ.get("APPDATA") or HERE, "MFD-Hub")
    return os.path.join(os.path.expanduser("~"), ".config", "mfd-hub")


DATA_DIR = os.environ.get("MFD_DATA_DIR", _default_data_dir())
CONFIG_PATH = os.path.join(DATA_DIR, "config.json")
MAPS_DIR = os.environ.get("MFD_MAPS_DIR", os.path.join(os.path.dirname(HERE), "maps"))   # built map pictures
CAPTURE_DIR = os.environ.get("MFD_MAP_CAPTURE", mapcap.default_capture_root())         # RMWS map captures
BROWSER_DIR = os.path.join(os.environ.get("LOCALAPPDATA") or DATA_DIR, "MFD-Hub", "browser") if IS_WIN \
    else os.path.join(DATA_DIR, "browser")

PAGES = ("nav", "rdr", "eng", "wpn", "ins", "sys", "mus",
         "pnl-ovhd", "pnl-ped", "pnl-coll", "pnl-arm")      # hub 2.7.1: UH-1H PANEL sections as start pages
TYPES = ("pi", "mobile", "premade")
MODELS = ("winwing", "moza", "cougar", "generic")
HID_PANELS = {"VID_346E&PID_1302": "MOZA AMPCD"}   # bezels read from the HID driver (winmm can't see their buttons)
MUSIC_PANEL = "VID_346E&PID_1302"   # the music helper reads this panel's volume buttons itself
MUSIC_STALE_S = 6.0
UI_PATH_NAME = "ui.json"            # per-screen choices (page, colour, range...) kept by the hub, not the browser
HID_AXES = {0x30: "x", 0x31: "y", 0x32: "z", 0x33: "rx", 0x34: "ry", 0x35: "rz", 0x36: "slider", 0x37: "dial"}
WINMM_AXES = ("x", "y", "z", "r", "u", "v")


def log(*args):
    print(time.strftime("%H:%M:%S"), *args, flush=True)


# =====================================================================
#  Configuration
# =====================================================================
DEFAULT_MUSIC = {"helper": "", "autostart": True, "status_file": "", "port": 8097, "labels": "all", "strip": True}
DEFAULT_CONFIG = {"version": 2, "callsign": "", "open_premade_on_start": True, "displays": [],
                  "music": dict(DEFAULT_MUSIC)}


def _slug(s):
    s = re.sub(r"[^a-z0-9-]+", "-", str(s).lower()).strip("-")
    return s[:24]


def clean_music(m):
    out = dict(DEFAULT_MUSIC)
    if isinstance(m, dict):
        out["helper"] = str(m.get("helper") or "")[:400].strip().strip('"')
        out["autostart"] = m.get("autostart") is not False
        out["status_file"] = str(m.get("status_file") or "")[:400].strip().strip('"')
        try:
            port = int(m.get("port", 8097))
            out["port"] = port if 1024 <= port <= 65535 else 8097
        except (TypeError, ValueError):
            pass
        out["labels"] = "mus" if m.get("labels") == "mus" else "all"
        out["strip"] = m.get("strip") is not False
    return out


def moza_map():
    """MOZA AMPCD numbering (left 1-5 down, bottom 6-10 across, right 15-11 down, top 20-16 across)
    -> hub OSBs (1 top-left, clockwise): hub = 21 - MOZA. The rockers keep their numbers as hub 21-28:
    22/21 DAY/NGT, 24/23 SYM, 26/25 GAIN, 28/27 CONT (the same jobs as in CB98 MFD)."""
    m = {str(b): 21 - b for b in range(1, 21)}
    m.update({str(b): b for b in range(21, 29)})
    return m


def clean_config(obj):
    """Validate a config from the setup page; raise ValueError with a plain message."""
    if not isinstance(obj, dict):
        raise ValueError("config must be an object")
    out = {
        "version": 2,
        "callsign": str(obj.get("callsign", ""))[:24].strip().upper(),
        "open_premade_on_start": bool(obj.get("open_premade_on_start", True)),
        "displays": [],
        "music": clean_music(obj.get("music")),
    }
    displays = obj.get("displays", [])
    if not isinstance(displays, list) or len(displays) > 16:
        raise ValueError("displays must be a list of up to 16")
    seen = set()
    for i, d in enumerate(displays):
        if not isinstance(d, dict):
            raise ValueError(f"display {i + 1} is not an object")
        did = _slug(d.get("id") or d.get("name") or f"mfd-{i + 1}") or f"mfd-{i + 1}"
        base, n = did, 2
        while did in seen:
            did = f"{base[:21]}-{n}"
            n += 1
        seen.add(did)
        typ = d.get("type")
        if typ not in TYPES:
            raise ValueError(f"display '{did}': unknown type")
        page = d.get("start_page", "nav")
        c = {
            "id": did,
            "name": (str(d.get("name") or did)[:24].strip().upper()) or did.upper(),
            "type": typ,
            "start_page": page if page in PAGES else "nav",
        }
        if typ == "pi":
            c["screen"] = 2 if str(d.get("screen")) == "2" else 1
        if typ == "premade":
            model = d.get("model", "generic")
            c["model"] = model if model in MODELS else "generic"
            c["monitor"] = str(d.get("monitor", ""))[:64]
            c["launch"] = "app" if d.get("launch") == "app" else "kiosk"
            b = d.get("buttons") or {}
            bmap = {}
            for k, v in (b.get("map") or {}).items():
                try:
                    k, v = int(k), int(v)
                except (TypeError, ValueError):
                    continue
                if 1 <= k <= 32 and 1 <= v <= 28:        # 21-28: the rockers (brightness, symbols, range, colour)
                    bmap[str(k)] = v
            c["buttons"] = {"device": str(b.get("device", ""))[:64], "map": bmap}
            # Brightness / on-off from an axis (MOZA AMPCD: its OFF-BRT knob is RX; fully off = screen off)
            dim = d.get("dimmer") if isinstance(d.get("dimmer"), dict) else \
                ({"device": "VID_346E&PID_1302", "axis": "rx"} if c["model"] == "moza" else {})
            axis = str(dim.get("axis", "")).lower()
            c["dimmer"] = {"device": str(dim.get("device", ""))[:64],
                           "axis": axis if axis in HID_AXES.values() or axis in WINMM_AXES else ""}
            # Edge margin in screen pixels: the MOZA AMPCD's bezel hides about 25 px at both sides and more at the
            # bottom (its lip, seen from above). "Show edges" on the setup page checks it.
            m = d.get("margin") if isinstance(d.get("margin"), dict) else \
                ({"left": 32, "top": 0, "right": 32, "bottom": 56} if c["model"] == "moza" else {})
            c["margin"] = {}
            for side in ("left", "top", "right", "bottom"):
                try:
                    c["margin"][side] = max(0, min(200, int(m.get(side, 0))))
                except (TypeError, ValueError):
                    c["margin"][side] = 0
        out["displays"].append(c)
    return out


class Config:
    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()
        self.data = dict(DEFAULT_CONFIG, displays=[])
        try:
            with open(path, "r", encoding="utf-8") as f:
                self.data = clean_config(json.load(f))
            identity = {str(b): b for b in range(1, 21)}
            moza_buttons = {str(b): 21 - b for b in range(1, 21)}
            for d in self.data["displays"]:            # v2.0 filled MOZA bezels with 1->1 ... 20->20: wrong numbering
                if d.get("model") == "moza" and d.get("buttons", {}).get("map") in (identity, moza_buttons):
                    d["buttons"]["map"] = moza_map()
                    log(f"{d['name']}: MOZA button map set (hub OSB = 21 - MOZA button, rockers 21-28)")
        except FileNotFoundError:
            pass
        except (ValueError, OSError) as exc:
            log("config.json unreadable, starting empty:", exc)

    def get(self):
        with self.lock:
            return json.loads(json.dumps(self.data))

    def save(self, obj):
        if isinstance(obj, dict) and "music" not in obj:
            obj = dict(obj, music=self.get().get("music"))
        cleaned = clean_config(obj)
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(cleaned, f, indent=2)
        os.replace(tmp, self.path)
        with self.lock:
            self.data = cleaned
        return cleaned

    def display(self, did):
        for d in self.get()["displays"]:
            if d["id"] == did:
                return d
        return None


CONFIG = Config(CONFIG_PATH)


# =====================================================================
#  Live state + events
# =====================================================================
class State:
    def __init__(self):
        self.cond = threading.Condition()
        self.data = {}
        self.seq = 0
        self.last = 0.0
        self.packets = 0
        self.started = time.time()
        self.events = []        # (seq, kind, display_id or "*", payload)
        self.music = None       # what the music helper shares (see Music), or None
        self.takeover = {}      # bezel device key -> time until which another program owns its buttons
        self.dim = {}           # display id -> brightness knob 0..1 (0 = screen off), when one is bound
        self.ui = {}            # display id -> {choice: value} (page, colour, range...), saved in ui.json
        self.standby = []       # RMWS v0.14: display ids beyond the game's "Number of external screens"
        self.game_time = 0.0    # when the game last sent its screen options
        self.last_crew = 0.0    # when the game last sent flight data (a gap of 5 s = a new flight)
        # hub 2.5 / RMWS v0.15: touchscreen cockpit panels
        self.touch = []         # display ids that show the PANEL page (the game's "Touchscreen cockpit panels")
        # hub 2.6 / RMWS v0.15: the player's "External screens" colours (cfg.theme), kept until the game sends new ones
        self.theme = None
        self.cockpit_time = 0.0 # when the game last sent cockpit switches
        self.ops = []           # [(time, op)] switch operations tapped on a panel, handed to the game in its next reply
        self.held = {}          # release operation of a control held on a panel (START, IDLE REL, RIPPLE, lamp TEST)
                                # -> (display id, since)
        # hub 2.7 / RMWS v0.16: cfg "uh1": 1 the server runs the UH-1H Overhaul, 0 it doesn't, None older RMWS (unknown)
        self.uh1 = None
        try:
            with open(os.path.join(DATA_DIR, UI_PATH_NAME), "r", encoding="utf-8") as f:
                ui = json.load(f)
            self.ui = ui if isinstance(ui, dict) else {}
        except (OSError, ValueError):
            pass

    def set_dim(self, did, level):
        with self.cond:
            self.dim[did] = level
            self._bump()

    def set_ui(self, did, values):
        with self.cond:
            cur = self.ui.setdefault(did, {})
            for k, v in values.items():
                if len(cur) >= 24 and k not in cur:
                    break
                cur[k] = v
            snapshot = json.dumps(self.ui)
        try:
            os.makedirs(DATA_DIR, exist_ok=True)
            tmp = os.path.join(DATA_DIR, UI_PATH_NAME + ".tmp")
            with open(tmp, "w", encoding="utf-8") as f:
                f.write(snapshot)
            os.replace(tmp, os.path.join(DATA_DIR, UI_PATH_NAME))
        except OSError:
            pass

    def set_music(self, payload):
        with self.cond:
            self.music = payload
            self._bump()

    def taken(self, key):
        return self.takeover.get(key, 0) > time.time()

    def _bump(self):
        self.seq += 1
        self.cond.notify_all()

    def update(self, obj, source):
        if not isinstance(obj, dict):
            raise ValueError("a JSON object is required")
        with self.cond:
            self.data.update(obj)
            self.data["_source"] = source
            self.last = time.time()
            self.packets += 1
            self._bump()

    def event(self, kind, did="*", payload=None):
        with self.cond:
            self.events.append((self.seq + 1, kind, did, payload))
            del self.events[:-256]
            self._bump()

    def snapshot(self):
        with self.cond:
            now = time.time()
            return {
                "data": dict(self.data),
                "age": round(now - self.last, 3) if self.last else None,
                "packets": self.packets,
                "uptime": round(now - self.started),
                "seq": self.seq,
                "music": self.music,
                "standby": list(self.standby) if now - self.game_time < 5 else [],
                "touch": list(self.touch) if now - self.game_time < 5 else [],
                "uh1": self.uh1 if now - self.game_time < 5 else None,
                "theme": self.theme,
                "version": VERSION,     # hub 2.7.2: open screens reload themselves when the hub is updated
            }


STATE = State()


# =====================================================================
#  Arma Reforger RMWS (v0.14): packets straight from the game, screen options
# =====================================================================
def rmws_keys(pkt):
    """An RMWS packet in the hub's keys (kt, ft, ft/min; world metres for the map). None when not flying.
    Same conversion as CB98 MFD's hub_keys, plus the damage list for the DMG page."""
    if not isinstance(pkt, dict) or pkt.get("state") != "crew":
        return None
    own = pkt.get("own") or {}

    def num(v):
        return v if isinstance(v, (int, float)) and not isinstance(v, bool) else None

    out = {"src": "RMWS"}
    if num(own.get("hdg")) is not None:
        out["hdg"] = own["hdg"]
    if num(own.get("gs")) is not None:
        out["gs"] = round(own["gs"] / 10 * 1.94384, 1)
    if num(own.get("y")) is not None:
        out["alt"] = round(own["y"] * 3.28084)
    if num(own.get("agl")) is not None:
        out["ralt"] = round(own["agl"] * 3.28084)
    if num(own.get("vs")) is not None:
        out["vs"] = round(own["vs"] / 10 * 196.85)
    for k in ("pitch", "roll", "rpm"):
        if num(own.get(k)) is not None:
            out[k] = own[k]
    if num(own.get("fuel")) is not None and own["fuel"] >= 0:
        out["fuel"] = round(own["fuel"] / 10, 1)
    if num(own.get("x")) is not None and num(own.get("z")) is not None:
        out["pos"] = {"x": own["x"], "z": own["z"]}
    contacts = (pkt.get("radar") or {}).get("contacts") or []
    out["contacts"] = [{k: c[k] for k in ("x", "y", "z", "vx", "vz", "k") if num(c.get(k)) is not None}
                       for c in contacts[:80] if isinstance(c, dict)]
    wpn = {}
    for w in pkt.get("wpn") or []:
        if not isinstance(w, dict):
            continue
        name = str(w.get("ui") or w.get("n") or "?")[:24]
        a, am, m = w.get("a"), w.get("am"), w.get("m")
        text = "%s/%s" % (a, am) if isinstance(a, int) and a >= 0 else "--"
        if isinstance(m, int) and m >= 0:
            text += " +%d" % m
        if w.get("sel"):
            text += " SEL"
        wpn[name] = text
    out["wpn"] = wpn
    out["dmg"] = dmg_list(pkt.get("dmg"))
    m = pkt.get("map")
    if isinstance(m, dict) and m.get("key"):
        out["mapkey"] = mapcap.safe_key(m["key"])
    out["cockpit"] = clean_cockpit(pkt.get("cockpit"))
    return out


# =====================================================================
#  Touchscreen cockpit panels (hub 2.5, RMWS v0.15): the PANEL page sends switch operations, the game's next packet
#  collects them ("ops" in the reply) and does them as the cockpit's own switch entries do (RMWS_Cockpit.c).
# =====================================================================
# The UH-1H Overhaul's operation codes, code + 256 x argument: HH2_RFM_Systems 1-17, armament (HH2_Arm, hub 2.7) 18-21.
# 22 (the mod's cold-start tutorial) is never sent from a panel.
OP_CODES = range(1, 22)
OP_SET, OP_CLEAR, OP_THROTTLE = 2, 3, 10
OP_ARM_MOMENT = 21                  # HH2_Arm.OP_MOMENT: 3 / 4 RIPPLE FIRE held / let go, 5 / 6 lamps TEST held / let go
# Controls held while pressed, released if the screen goes away: press operation -> release operation
HELD = {OP_SET + 256 * 17: OP_CLEAR + 256 * 17,                 # IDLE REL
        OP_SET + 256 * 18: OP_CLEAR + 256 * 18,                 # START
        OP_ARM_MOMENT + 256 * 3: OP_ARM_MOMENT + 256 * 4,       # M130 RIPPLE FIRE
        OP_ARM_MOMENT + 256 * 5: OP_ARM_MOMENT + 256 * 6}       # armament lamps TEST
OP_MAX_AGE = 2.5                    # an operation the game has not collected by then is dropped (no late surprises)
HELD_MAX = 60.0                     # a held control still held after this is let go by the hub


def clean_cockpit(c):
    """The game's "cockpit" part, numbers only (None when absent)."""
    if not isinstance(c, dict):
        return None
    out = {"ac": str(c.get("ac", ""))[:12]}
    for k in ("sw", "sw2", "sw3", "thr", "n1", "egt", "arm", "arm2"):
        v = c.get(k)
        if isinstance(v, int) and not isinstance(v, bool) and -1 <= v < (1 << 31):
            out[k] = v
    return out if "sw" in out else None


def touch_ids(cfg, used, screens):
    """Display ids that show the PANEL page: the game's "touch" option, 0 off, 1-6 that screen, 7 all."""
    try:
        t = int(cfg.get("touch", 0))
    except (TypeError, ValueError):
        return []
    shown = used[:screens]
    if t == 7:
        return shown
    if 1 <= t <= len(shown):
        return [shown[t - 1]]
    return []


def queue_ops(did, ops):
    """Queue switch operations tapped on display 'did'. Raises ValueError with a plain message."""
    if not isinstance(ops, list) or not 1 <= len(ops) <= 16:
        raise ValueError("ops must be a list of 1-16 operations")
    clean = []
    for o in ops:
        if not isinstance(o, int) or isinstance(o, bool) or not 0 < o < (1 << 20) or (o & 255) not in OP_CODES:
            raise ValueError("unknown operation %r" % (o,))
        clean.append(o)
    now = time.time()
    with STATE.cond:
        if STATE.uh1 == 0 and now - STATE.game_time <= 5:
            raise ValueError("this server has no UH-1H Overhaul")
        if did not in STATE.touch or now - STATE.game_time > 5:
            raise ValueError("cockpit panels are not switched on for this screen in the game")
        if now - STATE.cockpit_time > 3:
            raise ValueError("no UH-1H Real-Life at the controls")
        for o in clean:
            code, arg = o & 255, o >> 8
            if code == OP_THROTTLE:      # the twist grip: only the newest position counts
                STATE.ops = [(t, q) for t, q in STATE.ops if q & 255 != OP_THROTTLE]
            if o in HELD:                # pressed: the hub lets go for this screen if it goes away
                STATE.held[HELD[o]] = (did, now)
            elif o in STATE.held:        # let go
                STATE.held.pop(o, None)
            STATE.ops.append((now, o))
        del STATE.ops[:-32]


def release_held(did):
    """A screen went away (stream closed): let go of anything it was holding (START, IDLE REL, RIPPLE, lamp TEST)."""
    with STATE.cond:
        for rel, (d, _t) in list(STATE.held.items()):
            if d == did:
                STATE.held.pop(rel, None)
                STATE.ops.append((time.time(), rel))


def take_ops():
    """The operations for the game's reply (oldest first), and empties the queue."""
    now = time.time()
    with STATE.cond:
        for rel, (_d, since) in list(STATE.held.items()):
            if now - since > HELD_MAX:
                STATE.held.pop(rel, None)
                STATE.ops.append((now, rel))
        ops = [o for t, o in STATE.ops if now - t <= OP_MAX_AGE]
        STATE.ops = []
    return ops


def game_reply():
    """Reply to a game packet: the screen names, plus any panel switch operations."""
    reply = screens_reply()
    ops = take_ops()
    if ops:
        reply["ops"] = ops
    return reply


def dmg_list(dmg):
    """RMWS damage [{"n": hit zone, "h": health % x10}] -> [[name, health %]] for the DMG page (at most 24)."""
    out = []
    for z in (dmg or [])[:24]:
        if isinstance(z, dict) and isinstance(z.get("h"), (int, float)):
            out.append([str(z.get("n") or "?")[:24], round(z["h"] / 10)])
    return out


def screen_list():
    """This hub's screens in setup-page order: [(id, name, model)]."""
    return [(d["id"], d["name"], d.get("model", "")) for d in CONFIG.get()["displays"]]


def screens_reply():
    names = [n for _i, n, _m in screen_list()]
    return {"ok": True, "n": len(names), "names": names, "models": [m for _i, _n, m in screen_list()]}


def clean_theme(t):
    """RMWS v0.15 cfg.theme: colours as 0xRRGGBB numbers, op 0-100, ol 0-2, br 10-100, lw 0-3. None if unusable."""
    if not isinstance(t, dict):
        return None
    out = {"def": 1 if t.get("def") == 1 else 0}
    try:
        for k in ("fr", "en", "in", "mi", "mh", "mo", "ow", "ln", "bg"):
            out[k] = "#%06x" % (int(t[k]) & 0xFFFFFF)
        out["op"] = max(0, min(100, int(t.get("op", 100))))
        out["ol"] = max(0, min(2, int(t.get("ol", 0))))
        out["br"] = max(10, min(100, int(t.get("br", 100))))
        out["lw"] = max(0, min(3, int(t.get("lw", 1))))
    except (KeyError, TypeError, ValueError):
        return None
    return out


def game_packet(keys, cfg, source):
    """Flight data (hub keys, or None on foot) and the game's screen options (RMWS v0.14 "cfg")."""
    now = time.time()
    new_flight = False
    if keys:
        new_flight = now - STATE.last_crew > 5
        STATE.last_crew = now
        if keys.get("cockpit"):
            STATE.cockpit_time = now
        STATE.update(keys, source)
    elif STATE.data.get("cockpit"):
        with STATE.cond:            # on foot: no switches (without counting as flight data)
            STATE.data["cockpit"] = None
    if not isinstance(cfg, dict):
        return
    try:
        screens = max(0, min(6, int(cfg.get("screens", 6))))
    except (TypeError, ValueError):
        screens = 6
    skip = [str(m) for m in cfg.get("skip_models") or [] if isinstance(m, str)]
    used = [i for i, _n, m in screen_list() if m not in skip]
    theme = clean_theme(cfg.get("theme"))
    # hub 2.7 / RMWS v0.16: "uh1" 0 = the server has no UH-1H Overhaul: no PANEL page anywhere (older RMWS: no "uh1")
    uh1 = cfg.get("uh1") if cfg.get("uh1") in (0, 1) and not isinstance(cfg.get("uh1"), bool) else None
    with STATE.cond:
        STATE.standby = used[screens:]
        STATE.touch = touch_ids(cfg, used, screens) if uh1 != 0 else []
        STATE.uh1 = uh1
        STATE.game_time = now
        if theme:
            STATE.theme = theme
    # "Remember last used screen panel? No (Start on NAV panel)": every screen goes to NAV when a flight starts.
    if new_flight and cfg.get("remember") == 0:
        STATE.event("page", "*", {"page": "nav"})
    # Music helper on / off from the game's settings (PC only; consoles send no "music").
    if cfg.get("music") in (0, 1):
        MUSIC.game_setting(cfg["music"] == 1)


class Maps:
    """Map pictures for the MAP page: built from RMWS map captures (see mapcap.py) into MAPS_DIR.
    All captures are checked when the hub starts; a packet naming a map without a picture checks again (every 30 s)."""

    def __init__(self):
        self.lock = threading.Lock()
        self.busy = False
        self.checked = {}

    def start(self):
        threading.Thread(target=self._build_all, daemon=True).start()

    def _build_all(self):
        with self.lock:
            if self.busy:
                return
            self.busy = True
        try:
            built = mapcap.build_all(CAPTURE_DIR, MAPS_DIR, log)
            if built:
                log("map pictures built: " + ", ".join(built))
        except Exception as e:                      # never stop the hub for a map picture
            log("map pictures: %s" % e)
        finally:
            with self.lock:
                self.busy = False

    def has(self, key):
        return os.path.exists(os.path.join(MAPS_DIR, key, "meta.json"))

    def want(self, key):
        """A packet names this map: build its picture if a capture exists and none is built yet."""
        if not key or self.has(key):
            return
        now = time.time()
        if now - self.checked.get(key, 0) < 30:
            return
        self.checked[key] = now
        if os.path.exists(os.path.join(CAPTURE_DIR, key, "capture.txt")):
            threading.Thread(target=self._build_all, daemon=True).start()

    def listing(self):
        out = []
        try:
            for name in sorted(os.listdir(MAPS_DIR)):
                if self.has(name):
                    out.append(name)
        except OSError:
            pass
        return {"maps": out, "busy": self.busy, "maps_dir": MAPS_DIR, "capture_dir": CAPTURE_DIR}


MAPS = Maps()


def udp_loop():
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("0.0.0.0", UDP_PORT))
    while True:
        packet, addr = sock.recvfrom(65535)
        try:
            STATE.update(json.loads(packet.decode("utf-8")), "udp " + addr[0])
        except (ValueError, UnicodeDecodeError):
            pass


def lan_ips():
    ips = []
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("192.0.2.1", 9))   # no packet is sent; picks the main interface
        ips.append(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if ip not in ips and not ip.startswith("127."):
                ips.append(ip)
    except OSError:
        pass
    return ips


# =====================================================================
#  Windows: game-controller buttons (pre-made MFD bezels) via winmm
#  winmm sees up to 16 controllers and 32 buttons each; it keeps
#  working while the game has focus.
# =====================================================================
class Joysticks:
    supported = False

    def __init__(self):
        self.lock = threading.Lock()
        self.devices = []          # [{key, id, name, vid, pid, buttons}]
        self.last_enum = 0.0
        self.prev = {}             # key -> button bitmask
        if not IS_WIN:
            return
        try:
            from ctypes import wintypes  # noqa: F401
            self.winmm = ctypes.WinDLL("winmm")

            class JOYINFOEX(ctypes.Structure):
                _fields_ = [(n, ctypes.c_uint32) for n in (
                    "dwSize", "dwFlags", "dwXpos", "dwYpos", "dwZpos", "dwRpos", "dwUpos",
                    "dwVpos", "dwButtons", "dwButtonNumber", "dwPOV", "dwReserved1", "dwReserved2")]

            class JOYCAPSW(ctypes.Structure):
                _fields_ = [("wMid", ctypes.c_ushort), ("wPid", ctypes.c_ushort),
                            ("szPname", ctypes.c_wchar * 32)] + \
                           [(n, ctypes.c_uint) for n in (
                               "wXmin", "wXmax", "wYmin", "wYmax", "wZmin", "wZmax", "wNumButtons",
                               "wPeriodMin", "wPeriodMax", "wRmin", "wRmax", "wUmin", "wUmax",
                               "wVmin", "wVmax", "wCaps", "wMaxAxes", "wNumAxes", "wMaxButtons")] + \
                           [("szRegKey", ctypes.c_wchar * 32), ("szOEMVxD", ctypes.c_wchar * 260)]

            self.JOYINFOEX, self.JOYCAPSW = JOYINFOEX, JOYCAPSW
            self.winmm.joyGetNumDevs.restype = ctypes.c_uint
            self.winmm.joyGetDevCapsW.argtypes = [ctypes.c_size_t, ctypes.POINTER(JOYCAPSW), ctypes.c_uint]
            self.winmm.joyGetDevCapsW.restype = ctypes.c_uint
            self.winmm.joyGetPosEx.argtypes = [ctypes.c_uint, ctypes.POINTER(JOYINFOEX)]
            self.winmm.joyGetPosEx.restype = ctypes.c_uint
            self.supported = True
        except (OSError, AttributeError) as exc:
            log("Controller buttons unavailable:", exc)

    @staticmethod
    def _oem_name(vid, pid):
        try:
            import winreg
            key = r"System\CurrentControlSet\Control\MediaProperties\PrivateProperties\Joystick\OEM\VID_%04X&PID_%04X" % (vid, pid)
            for hive in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
                try:
                    with winreg.OpenKey(hive, key) as k:
                        return str(winreg.QueryValueEx(k, "OEMName")[0])
                except OSError:
                    continue
        except ImportError:
            pass
        return None

    def _read(self, jid):
        info = self.JOYINFOEX()
        info.dwSize = ctypes.sizeof(info)
        info.dwFlags = 0x80  # JOY_RETURNBUTTONS
        if self.winmm.joyGetPosEx(jid, ctypes.byref(info)) != 0:
            return None
        return info.dwButtons

    def enumerate(self, force=False):
        if not self.supported:
            return []
        with self.lock:
            if not force and time.time() - self.last_enum < 3:
                return list(self.devices)
            found, counts = [], {}
            n = min(16, self.winmm.joyGetNumDevs())
            for jid in range(n):
                caps = self.JOYCAPSW()
                if self.winmm.joyGetDevCapsW(jid, ctypes.byref(caps), ctypes.sizeof(caps)) != 0:
                    continue
                if self._read(jid) is None:
                    continue  # not connected
                base = "VID_%04X&PID_%04X" % (caps.wMid, caps.wPid)
                counts[base] = counts.get(base, 0) + 1
                key = base if counts[base] == 1 else f"{base}#{counts[base]}"
                name = self._oem_name(caps.wMid, caps.wPid) or caps.szPname or base
                ranges = [(caps.wXmin, caps.wXmax), (caps.wYmin, caps.wYmax), (caps.wZmin, caps.wZmax),
                          (caps.wRmin, caps.wRmax), (caps.wUmin, caps.wUmax), (caps.wVmin, caps.wVmax)]
                found.append({"key": key, "id": jid, "name": name, "vid": caps.wMid,
                              "pid": caps.wPid, "buttons": min(32, caps.wNumButtons),
                              "axes": list(WINMM_AXES[:max(0, min(6, caps.wNumAxes))]), "ranges": ranges})
            self.devices = found
            self.last_enum = time.time()
            return list(found)

    def live(self):
        out = []
        for d in self.enumerate():
            mask = self._read(d["id"])
            pressed = [] if mask is None else [b + 1 for b in range(32) if mask & (1 << b)]
            out.append({k: v for k, v in dict(d, pressed=pressed).items() if k != "ranges"})
        return out

    def axis(self, key, name):
        """An axis of a game controller as 0..1, or None."""
        dev = next((d for d in self.enumerate() if d["key"] == key), None)
        if dev is None or name not in dev["axes"]:
            return None
        info = self.JOYINFOEX()
        info.dwSize = ctypes.sizeof(info)
        info.dwFlags = 0xFF  # JOY_RETURNALL
        if self.winmm.joyGetPosEx(dev["id"], ctypes.byref(info)) != 0:
            return None
        i = WINMM_AXES.index(name)
        lo, hi = dev["ranges"][i]
        raw = (info.dwXpos, info.dwYpos, info.dwZpos, info.dwRpos, info.dwUpos, info.dwVpos)[i]
        return max(0.0, min(1.0, (raw - lo) / (hi - lo))) if hi > lo else None

    def poll_loop(self):
        """Turn bezel button presses into OSB events for the display they belong to."""
        while True:
            time.sleep(0.01)
            displays = [d for d in CONFIG.get()["displays"]
                        if d["type"] == "premade" and d.get("buttons", {}).get("device")
                        and d["buttons"]["device"].split("#")[0] not in HID_PANELS]
            if not displays:
                continue
            by_key = {d["key"]: d["id"] for d in self.enumerate()}
            for disp in displays:
                key = disp["buttons"]["device"]
                jid = by_key.get(key)
                if jid is None:
                    continue
                mask = self._read(jid)
                if mask is None:
                    continue
                prev = self.prev.get(key, mask)
                self.prev[key] = mask
                rising = mask & ~prev
                if not rising:
                    continue
                if STATE.taken(key):
                    continue
                for b in range(32):
                    if rising & (1 << b):
                        osb = disp["buttons"]["map"].get(str(b + 1))
                        if osb:
                            STATE.event("osb", disp["id"], {"osb": osb, "physical": True})


JOY = Joysticks()


# =====================================================================
#  Windows: bezels Windows doesn't show as game controllers (MOZA AMPCD),
#  read straight from the HID driver (hid.dll + setupapi.dll).
# =====================================================================
class HidPanels:
    supported = False

    def __init__(self):
        self.state = {}            # key -> {"connected": bool, "pressed": set}
        if not IS_WIN:
            return
        try:
            from ctypes import wintypes
            self.k32 = ctypes.WinDLL("kernel32", use_last_error=True)
            self.setupapi = ctypes.WinDLL("setupapi", use_last_error=True)
            self.hid = ctypes.WinDLL("hid", use_last_error=True)

            class GUID(ctypes.Structure):
                _fields_ = [("Data1", wintypes.DWORD), ("Data2", wintypes.WORD), ("Data3", wintypes.WORD),
                            ("Data4", ctypes.c_ubyte * 8)]

            class IFDATA(ctypes.Structure):
                _fields_ = [("cbSize", wintypes.DWORD), ("InterfaceClassGuid", GUID),
                            ("Flags", wintypes.DWORD), ("Reserved", ctypes.c_size_t)]

            class CAPS(ctypes.Structure):
                _fields_ = [("Usage", wintypes.USHORT), ("UsagePage", wintypes.USHORT),
                            ("InputReportByteLength", wintypes.USHORT), ("OutputReportByteLength", wintypes.USHORT),
                            ("FeatureReportByteLength", wintypes.USHORT), ("Reserved", wintypes.USHORT * 17),
                            ("Counts", wintypes.USHORT * 10)]

            class UP(ctypes.Structure):
                _fields_ = [("Usage", wintypes.USHORT), ("UsagePage", wintypes.USHORT)]

            self.GUID, self.IFDATA, self.CAPS, self.UP = GUID, IFDATA, CAPS, UP
            h, sa, k = self.hid, self.setupapi, self.k32
            h.HidD_GetHidGuid.argtypes = [ctypes.POINTER(GUID)]
            h.HidD_GetPreparsedData.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
            h.HidD_GetPreparsedData.restype = wintypes.BOOLEAN
            h.HidD_FreePreparsedData.argtypes = [ctypes.c_void_p]
            h.HidP_GetCaps.argtypes = [ctypes.c_void_p, ctypes.POINTER(CAPS)]
            h.HidP_GetCaps.restype = ctypes.c_long
            h.HidP_MaxUsageListLength.argtypes = [ctypes.c_int, wintypes.USHORT, ctypes.c_void_p]
            h.HidP_MaxUsageListLength.restype = wintypes.ULONG
            h.HidP_GetUsagesEx.argtypes = [ctypes.c_int, wintypes.USHORT, ctypes.POINTER(UP), ctypes.POINTER(wintypes.ULONG),
                                           ctypes.c_void_p, ctypes.c_void_p, wintypes.ULONG]
            h.HidP_GetUsagesEx.restype = ctypes.c_long

            class VCAPS(ctypes.Structure):                       # HIDP_VALUE_CAPS (72 bytes)
                _fields_ = [("UsagePage", wintypes.USHORT), ("ReportID", ctypes.c_ubyte), ("IsAlias", ctypes.c_ubyte),
                            ("BitField", wintypes.USHORT), ("LinkCollection", wintypes.USHORT),
                            ("LinkUsage", wintypes.USHORT), ("LinkUsagePage", wintypes.USHORT),
                            ("IsRange", ctypes.c_ubyte), ("IsStringRange", ctypes.c_ubyte),
                            ("IsDesignatorRange", ctypes.c_ubyte), ("IsAbsolute", ctypes.c_ubyte),
                            ("HasNull", ctypes.c_ubyte), ("Reserved", ctypes.c_ubyte), ("BitSize", wintypes.USHORT),
                            ("ReportCount", wintypes.USHORT), ("Reserved2", wintypes.USHORT * 5),
                            ("UnitsExp", wintypes.ULONG), ("Units", wintypes.ULONG),
                            ("LogicalMin", ctypes.c_long), ("LogicalMax", ctypes.c_long),
                            ("PhysicalMin", ctypes.c_long), ("PhysicalMax", ctypes.c_long),
                            ("Usage", wintypes.USHORT), ("Reserved1", wintypes.USHORT),
                            ("StringIndex", wintypes.USHORT), ("Reserved3", wintypes.USHORT),
                            ("DesignatorIndex", wintypes.USHORT), ("Reserved4", wintypes.USHORT),
                            ("DataIndex", wintypes.USHORT), ("Reserved5", wintypes.USHORT)]

            self.VCAPS = VCAPS
            h.HidP_GetSpecificValueCaps.argtypes = [ctypes.c_int, wintypes.USHORT, wintypes.USHORT, wintypes.USHORT,
                                                    ctypes.POINTER(VCAPS), ctypes.POINTER(wintypes.USHORT), ctypes.c_void_p]
            h.HidP_GetSpecificValueCaps.restype = ctypes.c_long
            h.HidP_GetUsageValue.argtypes = [ctypes.c_int, wintypes.USHORT, wintypes.USHORT, wintypes.USHORT,
                                             ctypes.POINTER(wintypes.ULONG), ctypes.c_void_p, ctypes.c_void_p, wintypes.ULONG]
            h.HidP_GetUsageValue.restype = ctypes.c_long
            sa.SetupDiGetClassDevsW.argtypes = [ctypes.POINTER(GUID), wintypes.LPCWSTR, wintypes.HWND, wintypes.DWORD]
            sa.SetupDiGetClassDevsW.restype = ctypes.c_void_p
            sa.SetupDiEnumDeviceInterfaces.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(GUID),
                                                       wintypes.DWORD, ctypes.POINTER(IFDATA)]
            sa.SetupDiGetDeviceInterfaceDetailW.argtypes = [ctypes.c_void_p, ctypes.POINTER(IFDATA), ctypes.c_void_p,
                                                            wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p]
            sa.SetupDiDestroyDeviceInfoList.argtypes = [ctypes.c_void_p]
            k.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
                                      wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p]
            k.CreateFileW.restype = ctypes.c_void_p
            k.ReadFile.argtypes = [ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD),
                                   ctypes.c_void_p]
            k.CloseHandle.argtypes = [ctypes.c_void_p]
            self.wintypes = wintypes
            self.invalid = ctypes.c_void_p(-1).value
            self.supported = True
        except (OSError, AttributeError) as exc:
            log("HID bezel buttons unavailable:", exc)

    def start(self):
        if not self.supported:
            return
        for key in HID_PANELS:
            self.state[key] = {"connected": False, "pressed": set(), "axes": {}}
            threading.Thread(target=self._reader, args=(key,), daemon=True).start()

    def _open(self, vid, pid):
        """Handle of the panel's joystick/gamepad HID collection (shared: other programs keep reading it too)."""
        h, sa, k, wt = self.hid, self.setupapi, self.k32, self.wintypes
        guid = self.GUID()
        h.HidD_GetHidGuid(ctypes.byref(guid))
        info = sa.SetupDiGetClassDevsW(ctypes.byref(guid), None, None, 0x12)
        if not info or info == self.invalid:
            return None
        paths = []
        try:
            i = 0
            while True:
                d = self.IFDATA()
                d.cbSize = ctypes.sizeof(d)
                if not sa.SetupDiEnumDeviceInterfaces(info, None, ctypes.byref(guid), i, ctypes.byref(d)):
                    break
                i += 1
                need = wt.DWORD()
                sa.SetupDiGetDeviceInterfaceDetailW(info, ctypes.byref(d), None, 0, ctypes.byref(need), None)
                if need.value < 8:
                    continue
                buf = ctypes.create_string_buffer(need.value)
                ctypes.c_uint32.from_buffer(buf).value = 8 if ctypes.sizeof(ctypes.c_void_p) == 8 else 6
                if sa.SetupDiGetDeviceInterfaceDetailW(info, ctypes.byref(d), ctypes.byref(buf), need, None, None):
                    paths.append(ctypes.wstring_at(ctypes.addressof(buf) + 4))
        finally:
            sa.SetupDiDestroyDeviceInfoList(info)
        tag = "vid_%04x&pid_%04x" % (vid, pid)
        for path in paths:
            if tag not in path.lower():
                continue
            handle = k.CreateFileW(path, 0x80000000, 3, None, 3, 0, None)    # GENERIC_READ, share read+write
            if not handle or handle == self.invalid:
                continue
            pp = ctypes.c_void_p()
            if h.HidD_GetPreparsedData(handle, ctypes.byref(pp)):
                caps = self.CAPS()
                if ((h.HidP_GetCaps(pp, ctypes.byref(caps)) & 0xFFFFFFFF) == 0x00110000 and caps.UsagePage == 1
                        and caps.Usage in (4, 5) and caps.InputReportByteLength):
                    return handle, pp, caps.InputReportByteLength
                h.HidD_FreePreparsedData(pp)
            k.CloseHandle(handle)
        return None

    def _reader(self, key):
        vid, pid = (int(part.split("_")[1], 16) for part in key.split("&"))
        st = self.state[key]
        h, k, wt = self.hid, self.k32, self.wintypes
        while True:
            try:
                dev = self._open(vid, pid)
            except OSError:
                dev = None
            if dev is None:
                st["connected"] = False
                time.sleep(3)
                continue
            handle, pp, n = dev
            st["connected"] = True
            axes = self._axes(pp)                      # usage -> (name, min, max, bits)
            log(f"{HID_PANELS[key]} buttons: connected ({key}); axes: {', '.join(a[0] for a in axes.values()) or 'none'}")
            maxlen = h.HidP_MaxUsageListLength(0, 0, pp) or 256
            ulist = (self.UP * maxlen)()
            buf = ctypes.create_string_buffer(n)
            got = wt.DWORD()
            last = None
            try:
                while k.ReadFile(handle, ctypes.byref(buf), n, ctypes.byref(got), None):
                    raw = buf.raw[:got.value]
                    if raw == last:                    # the panel repeats identical reports - decode changes only
                        continue
                    last = raw
                    count = wt.ULONG(maxlen)
                    if (h.HidP_GetUsagesEx(0, 0, ulist, ctypes.byref(count), pp, ctypes.byref(buf),
                                           got.value) & 0xFFFFFFFF) != 0x00110000:
                        continue
                    now = {u.Usage for u in ulist[:count.value] if u.UsagePage == 9 and 1 <= u.Usage <= 32}
                    for b in sorted(now - st["pressed"]):
                        self._press(key, b)
                    st["pressed"] = now
                    for usage, (name, lo, hi, bits) in axes.items():
                        v = wt.ULONG()
                        if (h.HidP_GetUsageValue(0, 1, 0, usage, ctypes.byref(v), pp, ctypes.byref(buf),
                                                 got.value) & 0xFFFFFFFF) == 0x00110000:
                            raw = v.value
                            if lo < 0 and bits and raw >= 1 << (bits - 1):
                                raw -= 1 << bits
                            st["axes"][name] = max(0.0, min(1.0, (raw - lo) / (hi - lo)))
            finally:
                st["pressed"] = set()
                st["axes"] = {}
                st["connected"] = False
                h.HidD_FreePreparsedData(pp)
                k.CloseHandle(handle)
            log(f"{HID_PANELS[key]} buttons: lost - waiting for it")
            time.sleep(2)

    def _axes(self, pp):
        out = {}
        for usage, name in HID_AXES.items():
            caps = (self.VCAPS * 4)()
            n = self.wintypes.USHORT(4)
            if (self.hid.HidP_GetSpecificValueCaps(0, 1, 0, usage, caps, ctypes.byref(n), pp) & 0xFFFFFFFF) != 0x00110000:
                continue
            if n.value < 1:
                continue
            c = caps[0]
            lo, hi = c.LogicalMin, c.LogicalMax
            if hi <= lo and c.BitSize:                 # some devices leave the range empty: use the bit size
                lo, hi = 0, (1 << c.BitSize) - 1
            if hi > lo:
                out[usage] = (name, lo, hi, c.BitSize)
        return out

    def axis(self, key, name):
        st = self.state.get(key)
        return st["axes"].get(name) if st and st["connected"] else None

    @staticmethod
    def _press(key, button):
        if STATE.taken(key):                           # CB98 MFD is on screen and owns the buttons
            return
        for d in CONFIG.get()["displays"]:
            if d["type"] == "premade" and d.get("buttons", {}).get("device", "").split("#")[0] == key:
                osb = d["buttons"]["map"].get(str(button))
                if osb:
                    STATE.event("osb", d["id"], {"osb": osb, "physical": True})

    def live(self):
        out = []
        for key, st in self.state.items():
            if st["connected"]:
                vid, pid = (int(part.split("_")[1], 16) for part in key.split("&"))
                out.append({"key": key, "id": None, "name": HID_PANELS[key], "vid": vid, "pid": pid, "buttons": 28,
                            "pressed": sorted(st["pressed"]), "hid": True, "axes": sorted(st["axes"]),
                            "axis_values": {k: round(v, 3) for k, v in st["axes"].items()}})
        return out


HID = HidPanels()


def controllers_live():
    """Game controllers (winmm) plus HID panels; a HID panel replaces winmm's entry for the same device."""
    hid = HID.live()
    keys = {d["key"] for d in hid}
    js = [d for d in JOY.live() if d["key"].split("#")[0] not in keys] if JOY.supported else []
    return js + hid


def dimmer_loop():
    """Brightness / on-off knobs bound to displays: publish each display's level when it moves."""
    last = {}
    while True:
        time.sleep(0.05)
        try:
            for d in CONFIG.get()["displays"]:
                dim = d.get("dimmer") or {}
                key, axis = dim.get("device", "").split("#")[0], dim.get("axis", "")
                if d["type"] != "premade" or not key or not axis:
                    if last.pop(d["id"], None) is not None:
                        STATE.set_dim(d["id"], None)
                    continue
                v = HID.axis(key, axis) if key in HID_PANELS else (JOY.axis(dim["device"], axis) if JOY.supported else None)
                prev = last.get(d["id"])
                if v is None and prev is None:
                    continue
                if v is None or prev is None or abs(v - prev) >= 0.004 or (v <= 0.02) != (prev <= 0.02):
                    last[d["id"]] = v
                    STATE.set_dim(d["id"], None if v is None else round(v, 3))
        except Exception as exc:
            log("dimmer:", exc)
            time.sleep(1)


# =====================================================================
#  Music (optional): the music helper writes music_status.json; the hub
#  shows it on the MUS page and sends it commands on UDP 127.0.0.1:<port>.
# =====================================================================
class Music:
    COMMANDS = ("toggle", "next", "previous")

    def __init__(self):
        self.mtime = None
        self.path = None
        self.data = None
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.child = None           # the helper, when this hub started it
        self.down_since = None
        self.last_start = 0.0

    @staticmethod
    def status_path(cfg):
        """music_status.json: as set, or next to the helper script."""
        if cfg["status_file"]:
            return cfg["status_file"]
        if cfg["helper"]:
            return os.path.join(os.path.dirname(cfg["helper"]), "music_status.json")
        return ""

    def game_setting(self, on):
        """RMWS v0.14 "Music Helper" setting: on = start it and keep it running, off = close it and leave it off.
        Acts only when the setting changes, so a helper started by hand stays."""
        cfg = CONFIG.get()
        m = cfg.get("music") or {}
        if bool(m.get("autostart")) == on:
            return
        m["autostart"] = on
        cfg["music"] = m
        try:
            CONFIG.save(cfg)
        except (OSError, ValueError) as exc:
            log("music setting from the game not saved:", exc)
            return
        log("music helper %s (Arma Reforger setting)" % ("on" if on else "off"))
        if not on:
            self.quit_helper()

    @staticmethod
    def quit_helper():
        """Ask the music helper to close (its own named event; it closes itself, nothing is killed)."""
        if not IS_WIN:
            return
        k32 = ctypes.windll.kernel32
        k32.OpenEventW.restype = ctypes.c_void_p
        h = k32.OpenEventW(0x0002, False, "Local\\CB98_MusicHelper_Quit")   # EVENT_MODIFY_STATE
        if h:
            k32.SetEvent(ctypes.c_void_p(h))
            k32.CloseHandle(ctypes.c_void_p(h))

    def supervise(self, cfg, fresh):
        """Start the helper, and start it again if it stops (its status file goes quiet). It has no window; its own
        log is music_helper.log next to it, and anything it prints on a crash goes to music_helper_errors.log in the
        hub's data folder. The helper closes an older copy itself when a new one starts, so one started some other
        way (e.g. a Startup shortcut) is fine."""
        if not (IS_WIN and cfg["helper"] and cfg["autostart"]):
            return
        now = time.time()
        if fresh:
            self.down_since = None
            return
        if self.child is not None and self.child.poll() is None and now - self.last_start < 20:
            return                                     # ours is still starting up
        if self.down_since is None:
            self.down_since = now
        if now - self.down_since < 6 or now - self.last_start < 30:
            return
        if not os.path.isfile(cfg["helper"]):
            log("music helper not found:", cfg["helper"])
            self.last_start = now
            return
        exe = os.path.join(os.path.dirname(sys.executable), "pythonw.exe")
        if not os.path.isfile(exe):
            exe = sys.executable
        try:
            os.makedirs(DATA_DIR, exist_ok=True)
            err = open(os.path.join(DATA_DIR, "music_helper_errors.log"), "a", encoding="utf-8")
            err.write(time.strftime("\n%Y-%m-%d %H:%M:%S  started by the MFD Hub\n"))
            err.flush()
            self.child = subprocess.Popen([exe, cfg["helper"]], cwd=os.path.dirname(cfg["helper"]),
                                          stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=err,
                                          creationflags=0x08000000 | 0x00000200, close_fds=False)
            err.close()
            log("music helper started (pid %d)" % self.child.pid)
        except OSError as exc:
            log("music helper could not start:", exc)
        self.last_start = now

    def _read(self, path):
        try:
            m = os.stat(path).st_mtime
        except OSError:
            self.data, self.mtime = None, None
            return
        if m == self.mtime and path == self.path:
            return
        try:
            with open(path, "r", encoding="utf-8") as f:
                d = json.load(f)
            if isinstance(d, dict):
                self.data, self.mtime, self.path = d, m, path
        except (OSError, ValueError):
            pass                                       # half-written - read it next time

    def payload(self, cfg):
        d = self.data or {}
        try:
            fresh = bool(self.data) and time.time() - float(d.get("t") or 0) < MUSIC_STALE_S
        except (TypeError, ValueError):
            fresh = False
        buttons = {}
        if fresh and isinstance(d.get("buttons"), dict):
            for k, label in d["buttons"].items():      # the helper's MOZA button numbers -> hub OSBs
                try:
                    b = int(k)
                except (TypeError, ValueError):
                    continue
                if 1 <= b <= 20 and isinstance(label, str):
                    buttons[str(21 - b)] = {"label": label[:8], "cmd": f"vol {b}"}

        def level(key):
            v = d.get(key)
            return round(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None

        return {
            "source": bool(self.status_path(cfg)), "ok": fresh,
            "managed": bool(IS_WIN and cfg["helper"] and cfg["autostart"]), "spotify": bool(d.get("spotify")) if fresh else False,
            "playing": bool(d.get("playing")) if fresh else False, "track": str(d.get("track") or "")[:160] if fresh else "",
            "personal": level("personal") if fresh else None, "stream": level("stream") if fresh else None,
            "buttons": buttons, "panel": MUSIC_PANEL, "labels": cfg["labels"], "strip": cfg["strip"],
        }

    def loop(self):
        last = None
        while True:
            try:
                cfg = CONFIG.get()["music"]
                path = self.status_path(cfg)
                if path:
                    self._read(path)
                else:
                    self.data = None
                p = self.payload(cfg)
                self.supervise(cfg, p["ok"])
                if p != last:
                    STATE.set_music(p)
                    last = p
            except Exception as exc:                   # never let the music thread die
                log("music:", exc)
            time.sleep(0.5)

    def command(self, cmd):
        cmd = str(cmd or "").strip().lower()
        cfg = CONFIG.get()
        m = cfg["music"]
        if cmd in ("labels", "strip"):
            if cmd == "labels":
                m["labels"] = "mus" if m["labels"] == "all" else "all"
            else:
                m["strip"] = not m["strip"]
            CONFIG.save(cfg)
            STATE.set_music(self.payload(CONFIG.get()["music"]))
            return
        if cmd.startswith("vol "):
            try:
                b = int(cmd[4:])
            except ValueError:
                raise ValueError("bad volume button")
            if str(b) not in ((self.data or {}).get("buttons") or {}):
                raise ValueError("the music helper has no volume button %d" % b)
        elif cmd not in self.COMMANDS:
            raise ValueError("unknown music command")
        self.sock.sendto(cmd.encode("ascii"), ("127.0.0.1", m["port"]))


MUSIC = Music()


# =====================================================================
#  Windows: monitors and full-screen MFD windows
# =====================================================================
def list_monitors():
    if not IS_WIN:
        return []
    from ctypes import wintypes
    user32 = ctypes.WinDLL("user32")

    class MONITORINFOEXW(ctypes.Structure):
        _fields_ = [("cbSize", wintypes.DWORD), ("rcMonitor", wintypes.RECT), ("rcWork", wintypes.RECT),
                    ("dwFlags", wintypes.DWORD), ("szDevice", ctypes.c_wchar * 32)]

    monitors = []
    PROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HMONITOR, wintypes.HDC,
                              ctypes.POINTER(wintypes.RECT), wintypes.LPARAM)

    def cb(hmon, _hdc, _rect, _lp):
        mi = MONITORINFOEXW()
        mi.cbSize = ctypes.sizeof(mi)
        if user32.GetMonitorInfoW(hmon, ctypes.byref(mi)):
            r = mi.rcMonitor
            monitors.append({"device": mi.szDevice, "x": r.left, "y": r.top,
                             "w": r.right - r.left, "h": r.bottom - r.top,
                             "primary": bool(mi.dwFlags & 1)})
        return True

    user32.EnumDisplayMonitors(None, None, PROC(cb), 0)
    monitors.sort(key=lambda m: (not m["primary"], m["x"], m["y"]))
    for i, m in enumerate(monitors, 1):
        m["number"] = i
    return monitors


def find_browser():
    if not IS_WIN:
        return None
    env = os.environ
    for p in (
        os.path.join(env.get("ProgramFiles(x86)", ""), r"Microsoft\Edge\Application\msedge.exe"),
        os.path.join(env.get("ProgramFiles", ""), r"Microsoft\Edge\Application\msedge.exe"),
        os.path.join(env.get("ProgramFiles", ""), r"Google\Chrome\Application\chrome.exe"),
        os.path.join(env.get("LOCALAPPDATA", ""), r"Google\Chrome\Application\chrome.exe"),
    ):
        if p and os.path.isfile(p):
            return p
    return None


def _close_windows(profile):
    """Close MFD browser windows started earlier with this profile folder."""
    marker = profile.replace("'", "''")
    cmd = ("Get-CimInstance Win32_Process -Filter \"Name='msedge.exe' or Name='chrome.exe'\" | "
           f"Where-Object {{ $_.CommandLine -like '*{marker}*' }} | "
           "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }")
    try:
        subprocess.run(["powershell", "-NoProfile", "-Command", cmd], timeout=20,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       creationflags=0x08000000)  # CREATE_NO_WINDOW
    except (OSError, subprocess.SubprocessError):
        pass


def launch_premade(only_id=None):
    """Open each pre-made MFD full-screen on its monitor. Returns a list of results."""
    if not IS_WIN:
        return [{"ok": False, "msg": "Opening MFD windows only works on Windows."}]
    browser = find_browser()
    if not browser:
        return [{"ok": False, "msg": "Microsoft Edge / Chrome not found."}]
    monitors = {m["device"]: m for m in list_monitors()}
    results = []
    for d in CONFIG.get()["displays"]:
        if d["type"] != "premade" or (only_id and d["id"] != only_id):
            continue
        mon = monitors.get(d.get("monitor"))
        if not mon:
            results.append({"ok": False, "id": d["id"], "msg": f"{d['name']}: monitor not found - pick it again in setup."})
            continue
        profile = os.path.join(BROWSER_DIR, d["id"])
        os.makedirs(profile, exist_ok=True)
        _close_windows(profile)
        url = f"http://127.0.0.1:{HTTP_PORT}/?d={d['id']}"
        args = [browser, f"--user-data-dir={profile}", "--no-first-run", "--disable-features=Translate",
                f"--window-position={mon['x'] + 40},{mon['y'] + 40}"]
        if d.get("launch") == "app":
            args += [f"--app={url}", f"--window-size={mon['w']},{mon['h']}", "--start-fullscreen"]
        else:
            args += ["--kiosk", url, "--edge-kiosk-type=fullscreen"]
        try:
            subprocess.Popen(args, close_fds=True)
            results.append({"ok": True, "id": d["id"], "msg": f"{d['name']}: opened on monitor {mon['number']}."})
        except OSError as exc:
            results.append({"ok": False, "id": d["id"], "msg": f"{d['name']}: {exc}"})
    if not results:
        results.append({"ok": False, "msg": "No pre-made MFDs are set up."})
    return results


def identify_monitors():
    if not IS_WIN:
        return [{"ok": False, "msg": "Only on Windows."}]
    browser = find_browser()
    if not browser:
        return [{"ok": False, "msg": "Microsoft Edge / Chrome not found."}]
    out = []
    for m in list_monitors():
        profile = os.path.join(BROWSER_DIR, f"identify-{m['number']}")
        os.makedirs(profile, exist_ok=True)
        url = f"http://127.0.0.1:{HTTP_PORT}/identify.html?n={m['number']}&r={m['w']}x{m['h']}"
        try:
            subprocess.Popen([browser, f"--user-data-dir={profile}", "--no-first-run",
                              f"--app={url}", f"--window-position={m['x'] + 60},{m['y'] + 60}",
                              "--window-size=460,300"], close_fds=True)
            out.append({"ok": True, "msg": f"Monitor {m['number']}"})
        except OSError as exc:
            out.append({"ok": False, "msg": str(exc)})
    return out


# =====================================================================
#  HTTP
# =====================================================================
LOCAL = ("127.0.0.1", "::1", "::ffff:127.0.0.1")


def read_chunked(rfile, limit):
    """Body sent with Transfer-Encoding: chunked (no Content-Length)."""
    out = b""
    while True:
        size_line = rfile.readline(64)
        if not size_line:
            break
        size = int(size_line.split(b";")[0].strip() or b"0", 16)
        if size == 0:
            while rfile.readline(1024).strip():          # trailers, then the blank line
                pass
            break
        if len(out) + size > limit:
            raise ValueError("body too large")
        out += rfile.read(size)
        rfile.readline(4)                                # CRLF after the chunk
    return out


class QuietServer(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        if isinstance(sys.exc_info()[1], (ConnectionResetError, ConnectionAbortedError, BrokenPipeError)):
            return                                       # a client hanging up is not worth a traceback
        super().handle_error(request, client_address)


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=WEB_DIR, **kwargs)

    def log_message(self, fmt, *args):
        pass

    def end_headers(self):
        self.send_header("Cache-Control", "max-age=86400" if getattr(self, "_cacheable", False) else "no-store")
        super().end_headers()

    def _map_file(self, rel):
        """/maps/<key>/meta.json or /maps/<key>/<level>/<col>_<row>.png from MAPS_DIR."""
        parts = [p for p in rel.split("/") if p]
        if not parts or len(parts) > 3 or any(not re.fullmatch(r"[A-Za-z0-9_.-]+", p) or ".." in p for p in parts):
            return self._json(404, {"ok": False})
        path = os.path.join(MAPS_DIR, *parts)
        if not os.path.isfile(path):
            return self._json(404, {"ok": False})
        with open(path, "rb") as f:
            data = f.read()
        self._cacheable = path.endswith(".png")
        self.send_response(200)
        self.send_header("Content-Type", "image/png" if self._cacheable else "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _json(self, code, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        if "chunked" in (self.headers.get("Transfer-Encoding") or "").lower():
            raw = read_chunked(self.rfile, MAX_BODY)
        else:
            length = int(self.headers.get("Content-Length") or 0)
            if length > MAX_BODY:
                raise ValueError("body too large")
            raw = self.rfile.read(length) if length > 0 else b""
        return json.loads(raw.decode("utf-8")) if raw else {}

    def _local_only(self):
        if self.client_address[0] in LOCAL:
            return True
        self._json(403, {"ok": False, "error": "Only allowed from the PC running the hub (open http://localhost:8080/setup)."})
        return False

    def do_GET(self):
        self._cacheable = False
        u = urlparse(self.path)
        q = parse_qs(u.query)
        if u.path in ("/setup", "/setup/"):
            self.path = "/setup.html"
            return super().do_GET()
        if u.path == "/api/state":
            return self._json(200, STATE.snapshot())
        if u.path == "/api/stream":
            return self._stream((q.get("d") or [""])[0])
        if u.path == "/api/config":
            return self._json(200, CONFIG.get())
        if u.path == "/api/info":
            return self._json(200, {
                "version": VERSION, "windows": IS_WIN, "ips": lan_ips(), "port": HTTP_PORT,
                "udp_port": UDP_PORT, "browser": find_browser(), "buttons": JOY.supported or HID.supported,
                "config_path": CONFIG_PATH, "is_local": self.client_address[0] in LOCAL})
        if u.path == "/api/monitors":
            return self._json(200, list_monitors())
        if u.path == "/api/ui":
            with STATE.cond:
                return self._json(200, dict(STATE.ui.get((q.get("d") or [""])[0], {})))
        if u.path == "/api/controllers":
            return self._json(200, controllers_live())
        if u.path == "/api/maps":
            return self._json(200, MAPS.listing())
        if u.path.startswith("/maps/"):
            return self._map_file(u.path[len("/maps/"):])
        return super().do_GET()

    def do_POST(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        # The game's web requests ask for "100 Continue" before sending a body over 1 KB; without it they wait about
        # a second per packet. This server speaks HTTP/1.0, which never sends it, so answer it here.
        if self.headers.get("Expect", "").lower() == "100-continue":
            self.wfile.write(b"HTTP/1.1 100 Continue\r\n\r\n")
            self.wfile.flush()
        try:
            if u.path == "/data":           # RMWS v0.14 straight from the game (PC or console)
                pkt = self._body()
                if not isinstance(pkt, dict) or not pkt:
                    # empty or unreadable: 400, so the game does not count the hub as answering (radar stays on the HUD)
                    self.close_connection = True
                    return self._json(400, {"ok": False, "error": "empty or unreadable body"})
                if pkt.get("state") != "test":
                    keys = rmws_keys(pkt)
                    game_packet(keys, pkt.get("cfg"), "rmws " + self.client_address[0])
                    if keys:
                        MAPS.want(keys.get("mapkey"))
                    return self._json(200, game_reply())
                return self._json(200, screens_reply())
            if u.path == "/api/data":
                body = self._body()
                if not isinstance(body, dict):
                    raise ValueError("a JSON object is required")
                cfg = body.pop("cfg", None)       # RMWS screen options passed on by CB98 MFD
                source = "http " + self.client_address[0]
                if body.get("src") == "RMWS":
                    if "cockpit" in body:          # hub 2.7: as from the game itself (numbers only)
                        body["cockpit"] = clean_cockpit(body.get("cockpit"))
                    game_packet(body, cfg, source)
                    MAPS.want(body.get("mapkey"))
                else:
                    if body:
                        STATE.update(body, source)
                    game_packet(None, cfg, source)
                return self._json(200, game_reply())
            if u.path == "/api/cockpit":       # hub 2.5: a switch tapped on a PANEL page
                body = self._body()
                queue_ops(_slug(str(body.get("d", ""))), body.get("ops"))
                return self._json(200, {"ok": True})
            if u.path == "/api/reload":
                STATE.event("reload", (q.get("d") or ["*"])[0])
                return self._json(200, {"ok": True})
            if u.path == "/api/osb":
                body = self._body()
                osb = int(body.get("osb", 0))
                if not 1 <= osb <= 28:
                    raise ValueError("osb must be 1-28 (21-28: rockers)")
                STATE.event("osb", str(body.get("d", "*")), {"osb": osb})
                return self._json(200, {"ok": True})
            if u.path == "/api/ui":
                body = self._body()
                did = _slug(body.get("d", ""))
                values = body.get("values")
                if not did or not isinstance(values, dict):
                    raise ValueError("d and values are required")
                clean = {}
                for k, v in list(values.items())[:24]:
                    if isinstance(k, str) and len(k) <= 16 and (isinstance(v, (bool, int, float)) or
                                                                 (isinstance(v, str) and len(v) <= 16)):
                        clean[k] = v
                STATE.set_ui(did, clean)
                return self._json(200, {"ok": True})
            if u.path == "/api/music":
                MUSIC.command(self._body().get("cmd"))
                return self._json(200, {"ok": True})
            if u.path == "/api/takeover":
                if not self._local_only():
                    return None
                body = self._body()
                key = str(body.get("device", "")).upper()[:64]
                secs = max(0.0, min(30.0, float(body.get("seconds", 5))))
                with STATE.cond:
                    STATE.takeover[key] = time.time() + secs
                return self._json(200, {"ok": True})
            if u.path == "/api/config":
                if not self._local_only():
                    return None
                saved = CONFIG.save(self._body())
                STATE.event("config")
                return self._json(200, {"ok": True, "config": saved})
            if u.path == "/api/edges":
                if not self._local_only():
                    return None
                body = self._body()
                payload = {"seconds": max(1, min(60, int(body.get("seconds", 15))))}
                if isinstance(body.get("margin"), dict):
                    payload["margin"] = {k: max(0, min(200, int(body["margin"].get(k, 0))))
                                         for k in ("left", "top", "right", "bottom")}
                STATE.event("edges", str(body.get("d", "*")), payload)
                return self._json(200, {"ok": True})
            if u.path == "/api/launch":
                if not self._local_only():
                    return None
                return self._json(200, {"ok": True, "results": launch_premade((q.get("d") or [None])[0])})
            if u.path == "/api/identify":
                if not self._local_only():
                    return None
                return self._json(200, {"ok": True, "results": identify_monitors()})
        except (ValueError, TypeError, UnicodeDecodeError, OSError) as exc:
            return self._json(400, {"ok": False, "error": str(exc)})
        return self._json(404, {"ok": False, "error": "unknown path"})

    def _stream(self, did):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Connection", "keep-alive")
        self.end_headers()
        with STATE.cond:
            last_seq = -1
            last_event = STATE.events[-1][0] if STATE.events else 0
        gap = 1.0 / STREAM_MAX_HZ
        try:
            while True:
                with STATE.cond:
                    STATE.cond.wait_for(lambda: STATE.seq != last_seq, timeout=1.0)
                    last_seq = STATE.seq
                    new = [e for e in STATE.events if e[0] > last_event]
                    if new:
                        last_event = new[-1][0]
                for _seq, kind, target, payload in new:
                    if target in ("*", did):
                        self.wfile.write(f"event: {kind}\ndata: {json.dumps(payload or {})}\n\n".encode("utf-8"))
                snap = STATE.snapshot()
                snap["dim"] = STATE.dim.get(did)
                self.wfile.write(("data: " + json.dumps(snap) + "\n\n").encode("utf-8"))
                self.wfile.flush()
                time.sleep(gap)
        except (BrokenPipeError, ConnectionResetError, TimeoutError, OSError):
            release_held(did)
            return


def main():
    if IS_WIN:
        try:
            ctypes.windll.kernel32.SetConsoleTitleW("MFD Hub - close this window to stop the hub")
        except (AttributeError, OSError):
            pass
    threading.Thread(target=udp_loop, daemon=True).start()
    if JOY.supported:
        threading.Thread(target=JOY.poll_loop, daemon=True).start()
    HID.start()
    threading.Thread(target=dimmer_loop, daemon=True).start()
    threading.Thread(target=MUSIC.loop, daemon=True).start()
    MAPS.start()
    server = QuietServer(("0.0.0.0", HTTP_PORT), Handler)
    log(f"MFD Hub {VERSION}  setup: http://localhost:{HTTP_PORT}/setup")
    log(f"  game data in: UDP :{UDP_PORT}  or  HTTP POST /api/data :{HTTP_PORT}")
    for ip in lan_ips():
        log(f"  screens on the network: http://{ip}:{HTTP_PORT}/")
    log(f"  config: {CONFIG_PATH}")
    log(f"  map pictures: {MAPS_DIR}  (from RMWS captures in {CAPTURE_DIR})")
    if CONFIG.get().get("open_premade_on_start"):
        threading.Timer(1.5, lambda: [log(r["msg"]) for r in launch_premade()
                                      if r.get("id") or IS_WIN]).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()

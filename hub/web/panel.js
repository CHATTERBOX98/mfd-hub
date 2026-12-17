// Cockpit control panels for touch screens (MFD Hub 2.5, RMWS v0.15; armament: hub 2.7, RMWS v0.16).
// The UH-1H's switches (CHATTERBOX 9-8 UH-1H Overhaul, UH-1H Real-Life flown on its cockpit systems), grouped by the
// panels they sit on in the UH-1H (DCS UH-1H flight manual, Chuck's DCS UH-1H guide): overhead console, pedestal,
// collective switch box and the twist-grip throttle, with the start-up checklist, and the armament (M21 / M23 armament
// panel, M130 flare dispenser, XM60 pilot sight, flexible sight, armament circuit breakers).
// Every switch shows the game's own state. A tap or a flick sends the switch operation to the hub (POST /api/cockpit);
// the game does it with its next packet (the same operation as the cockpit's own action-menu entry) and the new state
// comes back here. Shown only on the screen picked in the game's "Touchscreen cockpit panels" option, and only when the
// server runs the UH-1H Overhaul (the hub then lists this screen in "touch").
(function () {
  "use strict";

  // ---------- the mod's switch operations (HH2_RFM_Systems: code + 256 x argument) ----------
  const OP = { SET: 2, CLEAR: 3, INV: 4, CHIP: 5, VM: 6, AC: 7, AUTO_START: 8, AUTO_STOP: 9, THR: 10, GOV: 11,
               FIELD_SET: 13, RHEO: 15, MOMENT: 16 };
  const op = (code, arg) => code + 256 * (arg || 0);
  // switch word bits
  const B = { BAT: 0, GEN: 1, GEN_COVER: 2, STBY_GEN: 3, NONESS: 4, INV_MAIN: 5, INV_SPARE: 6, PITOT: 7, FUEL: 8,
              GOV_EMER: 9, DEICE: 10, LOWRPM: 11, HYD: 12, FTRIM: 13, CHIP_XMSN: 14, CHIP_TAIL: 15, CAUT_DIM: 16,
              IDLE_REL: 17, START: 18, FIRE_TEST: 19, FUEL_TEST: 20 };
  // second switch word fields: [field number, shift, mask]
  const F = { DOME: [0, 0, 3], POSITION: [1, 2, 3], BRIGHT: [2, 4, 1], ANTICOLL: [3, 5, 1], WIPER_SEL: [4, 6, 3],
              WIPERS: [5, 8, 7], CARGO: [6, 11, 1], BLEED: [7, 12, 7], AFT: [8, 15, 7], NVG: [9, 18, 7],
              AUX_L: [10, 21, 1], AUX_R: [11, 22, 1], CABLE: [12, 23, 1], LDG: [13, 24, 1], SL: [14, 25, 3] };
  // twist grip (HH2_RFM_Systems): fuel cut off below 5 %, start position 26 %, idle stop 30 %
  const THR_CUT = 0.05, THR_START = 0.26, THR_IDLE = 0.30;

  // ---------- armament (HH2_Arm, two words "arm" / "arm2"): codes 18-21 ----------
  const AOP = { SET: 18, STEP: 19, TOGGLE: 20, MOMENT: 21 };
  const AM = { RESET: 1, JETTISON: 2, RIPPLE_ON: 3, RIPPLE_OFF: 4, LAMP_TEST_ON: 5, LAMP_TEST_OFF: 6 };
  const A = { MODE: 0, SEL: 1, GUN: 2, PAIRS: 3, JETT_COVER: 4, SIGHT_DEPLOY: 5, SIGHT_LAMP: 6, SIGHT_INT: 7, SIGHT_ELEV: 8,
              FLEX_LAMP: 9, DISP_ARM: 10, RIPPLE_COVER: 11, MAN_PGRM: 12, FLARE_CNT: 13, CHAFF_CNT: 14, FLEX_INT: 15,
              CB_GUN: 16, CB_RKT_JETT: 17, CB_SIGHT: 18, CB_STORE_JETT: 19, CB_CHAFF: 20 };
  const A_WORD = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1];
  const A_SHIFT = [0, 2, 4, 6, 10, 11, 12, 14, 18, 24, 26, 27, 28, 0, 5, 10, 14, 15, 16, 17, 18];
  const A_BITS = [2, 2, 2, 4, 1, 1, 2, 4, 5, 2, 1, 1, 1, 5, 5, 4, 1, 1, 1, 1, 1];
  const A_MAX = [2, 2, 2, 8, 1, 1, 2, 15, 30, 2, 1, 1, 1, 30, 30, 15, 1, 1, 1, 1, 1];
  const N1_GEN = 45;           // HH2_RFM_Systems: the generators come on line above 45 % N1

  const bit = (s, b) => ((s.sw >>> b) & 1) === 1;
  const field = (s, f) => (s.sw2 >>> f[1]) & f[2];
  const rheo = (s, k) => (s.sw3 >>> (4 * k)) & 15;
  const setBit = (b, on) => [op(on ? OP.SET : OP.CLEAR, b)];
  const setField = (f, v) => [op(OP.FIELD_SET, f[0] * 16 + v)];
  const armGet = (s, f) => ((A_WORD[f] ? s.arm2 : s.arm) >>> A_SHIFT[f]) & ((1 << A_BITS[f]) - 1);
  const armSet = (f, v) => [op(AOP.SET, f * 64 + v)];
  const armStep = (f, down) => op(AOP.STEP, f * 2 + (down ? 1 : 0));
  const armMoment = (m) => op(AOP.MOMENT, m);
  // DC power as the mod works it out (HH2_RFM_Systems.DcPower): battery, or a generator on line
  const dcPower = (s) => bit(s, B.BAT) || ((s.n1 || 0) / 10 > N1_GEN && (bit(s, B.GEN) || bit(s, B.STBY_GEN)));

  // ---------- control definitions ----------
  // lever: pos = labels top to bottom; get(s) -> index; set(i, s) -> ops; spring: indices that spring back
  function onOff(name, b, top, bottom, topIsClear) {
    const inv = !!topIsClear;      // true: the top position is the bit clear (STARTER GEN START, GOV AUTO)
    return { type: "lever", id: "b" + b, name, pos: [top || "ON", bottom || "OFF"],
             get: (s) => (bit(s, b) !== inv ? 0 : 1), set: (i) => setBit(b, (i === 0) !== inv) };
  }
  function fieldLever(name, f, pos, values) {
    return { type: "lever", id: "f" + f[0], name, pos,
             get: (s) => Math.max(0, values.indexOf(field(s, f))), set: (i) => setField(f, values[i]) };
  }
  function fieldKnob(name, f, pos) {
    return { type: "knob", id: "f" + f[0], name, pos, get: (s) => field(s, f), set: (i) => setField(f, i) };
  }
  // knobs that only step (DC / AC voltmeter selectors, wrap round): shortest way to the wanted position
  function stepKnob(name, id, pos, get, code) {
    return { type: "knob", id, name, pos, get, set: (i, s) => {
      const n = pos.length, cur = get(s), fwd = (i - cur + n) % n, back = (cur - i + n) % n;
      return fwd <= back ? Array(fwd).fill(op(code, 0)) : Array(back).fill(op(code, 2));
    } };
  }
  const rheostat = (name, k) => ({ type: "rheo", id: "r" + k, name, get: (s) => rheo(s, k),
                                   up: op(OP.RHEO, k * 2), down: op(OP.RHEO, k * 2 + 1) });
  // armament controls: values in the order of the position names (top to bottom / left to right)
  const armLever = (name, f, pos, values) => ({ type: "lever", id: "a" + f, name, pos,
    get: (s) => Math.max(0, values.indexOf(armGet(s, f))), set: (i) => armSet(f, values[i]) });
  const armKnob = (name, f, pos, span) => ({ type: "knob", id: "a" + f, name, pos, span,
    get: (s) => Math.min(pos.length - 1, armGet(s, f)), set: (i) => armSet(f, i) });
  const armRheo = (name, f) => ({ type: "rheo", id: "a" + f, name, get: (s) => armGet(s, f),
                                  up: armStep(f, false), down: armStep(f, true) });
  const armCounter = (name, f, fmt) => ({ type: "counter", id: "a" + f, name, max: A_MAX[f], fmt,
    get: (s) => armGet(s, f), up: armStep(f, false), down: armStep(f, true) });
  const breaker = (name, f) => ({ type: "breaker", id: "a" + f, name, get: (s) => armGet(s, f) === 1,
                                  set: (pulled) => armSet(f, pulled ? 1 : 0) });
  const armCover = (f) => ({ get: (s) => armGet(s, f) === 1, set: (open) => armSet(f, open ? 1 : 0) });

  const MAIN_GEN = { type: "lever", id: "gen", name: "MAIN GEN", pos: ["ON", "OFF", "RESET"], spring: [2],
    get: (s) => (bit(s, B.GEN) ? 0 : 1),
    set: (i) => (i === 2 ? [op(OP.MOMENT, 1)] : setBit(B.GEN, i === 0)),
    guard: { get: (s) => bit(s, B.GEN_COVER), set: (closed) => setBit(B.GEN_COVER, closed), note: "GUARD HOLDS ON" } };

  const SECTIONS = {
    ovhd: { title: "OVERHEAD CONSOLE", plates: [
      { name: "DC POWER", controls: [
        MAIN_GEN,
        onOff("BAT", B.BAT),
        onOff("STARTER GEN", B.STBY_GEN, "START", "STBY GEN", true),
        onOff("NON-ESS BUS", B.NONESS, "MANUAL ON", "NORMAL ON"),
        stepKnob("DC VM", "vm", ["BAT", "MAIN GEN", "STBY GEN", "ESS BUS", "NON-ESS"], (s) => (s.sw >>> 21) & 7, OP.VM) ] },
      { name: "AC POWER", controls: [
        { type: "lever", id: "inv", name: "INVTR", pos: ["MAIN ON", "OFF", "SPARE ON"],
          get: (s) => (bit(s, B.INV_MAIN) ? 0 : bit(s, B.INV_SPARE) ? 2 : 1), set: (i) => [op(OP.INV, [1, 0, 2][i])] },
        stepKnob("AC PHASE", "ac", ["AB", "AC", "BC"], (s) => (s.sw >>> 24) & 3, OP.AC) ] },
      { name: "EXTERIOR LIGHTS", controls: [
        fieldLever("POSITION", F.POSITION, ["STEADY", "OFF", "FLASH"], [1, 0, 2]),
        fieldLever("POSITION", F.BRIGHT, ["BRIGHT", "DIM"], [1, 0]),
        fieldLever("ANTI-COLL", F.ANTICOLL, ["ON", "OFF"], [1, 0]),
        fieldKnob("NVG POS LTS", F.NVG, ["OFF", "1", "2", "3", "BRT"]) ] },
      { name: "MISC", controls: [
        fieldLever("DOME LT", F.DOME, ["WHITE", "OFF", "GREEN"], [1, 0, 2]),
        onOff("PITOT HTR", B.PITOT),
        fieldLever("CARGO REL", F.CARGO, ["ARM", "OFF"], [1, 0]),
        fieldLever("WIPERS", F.WIPER_SEL, ["PILOT", "BOTH", "COPILOT"], [1, 0, 2]),
        fieldKnob("WIPERS", F.WIPERS, ["OFF", "LOW", "MED", "HIGH", "PARK"]) ] },
      { name: "CABIN HEATING", controls: [
        fieldKnob("BLEED AIR", F.BLEED, ["OFF", "1", "2", "3", "4"]),
        fieldKnob("AFT OUTLET", F.AFT, ["OFF", "1", "2", "3", "4"]) ] },
      { name: "INSTRUMENT LIGHTS", controls: [
        rheostat("CONSOLE", 0), rheostat("PED", 1), rheostat("SEC", 2),
        rheostat("ENGINE", 3), rheostat("COPILOT", 4), rheostat("PILOT", 5) ] },
    ] },
    ped: { title: "PEDESTAL", plates: [
      { name: "ENGINE", controls: [
        onOff("MAIN FUEL", B.FUEL),
        onOff("GOV", B.GOV_EMER, "AUTO", "EMER", true),
        onOff("DE-ICE", B.DEICE),
        onOff("LOW RPM AUDIO", B.LOWRPM) ] },
      { name: "INT AUX FUEL", controls: [
        fieldLever("LEFT", F.AUX_L, ["ON", "OFF"], [1, 0]),
        fieldLever("RIGHT", F.AUX_R, ["ON", "OFF"], [1, 0]) ] },
      { name: "MISC", controls: [
        onOff("HYD CONT", B.HYD),
        onOff("FORCE TRIM", B.FTRIM),
        { type: "lever", id: "chip", name: "CHIP DET", pos: ["XMSN", "BOTH", "TAIL ROTOR"],
          get: (s) => (bit(s, B.CHIP_XMSN) ? 0 : bit(s, B.CHIP_TAIL) ? 2 : 1), set: (i) => [op(OP.CHIP, [1, 0, 2][i])] },
        { type: "cover", id: "cable", name: "CABLE CUT", get: (s) => field(s, F.CABLE) === 0,
          set: (closed) => setField(F.CABLE, closed ? 0 : 1) } ] },
      { name: "CAUTION", controls: [
        onOff("CAUTION LTS", B.CAUT_DIM, "DIM", "BRIGHT"),
        { type: "lever", id: "caut", name: "CAUTION", pos: ["TEST", "", "RESET"], spring: [0, 2],
          get: () => 1, set: (i) => (i === 0 ? [op(OP.MOMENT, 3)] : i === 2 ? [op(OP.MOMENT, 2)] : []) } ] },
      { name: "INSTRUMENT PANEL", controls: [
        { type: "button", id: "fire", name: "FIRE DETECTOR TEST", text: "TEST", ops: [op(OP.MOMENT, 4)], lamp: (s) => bit(s, B.FIRE_TEST) },
        { type: "button", id: "fuelt", name: "FUEL GAUGE TEST", text: "TEST", ops: [op(OP.MOMENT, 5)], lamp: (s) => bit(s, B.FUEL_TEST) } ] },
      { name: "MOD: AUTO SEQUENCES", controls: [
        { type: "button", id: "astart", name: "AUTO START", text: "START", ops: [op(OP.AUTO_START)], hold: 0.8 },
        { type: "button", id: "astop", name: "AUTO SHUTDOWN", text: "STOP", ops: [op(OP.AUTO_STOP)], hold: 0.8 } ] },
    ] },
    coll: { title: "COLLECTIVE + THROTTLE", plates: [
      { name: "THROTTLE (TWIST GRIP)", wide: "thr", controls: [{ type: "throttle", id: "thr" }] },
      { name: "COLLECTIVE SWITCH BOX", controls: [
        { type: "button", id: "start", name: "STARTER", text: "START", hold: true, bit: B.START, cls: "trigger",
          lamp: (s) => bit(s, B.START) },
        { type: "button", id: "idlerel", name: "IDLE REL", text: "IDLE REL", hold: true, bit: B.IDLE_REL,
          lamp: (s) => bit(s, B.IDLE_REL) },
        { type: "rocker", id: "gov", name: "GOV RPM", up: op(OP.GOV, 1), down: op(OP.GOV, 2), pos: ["INCR", "DECR"] },
        fieldLever("LDG LT", F.LDG, ["ON", "OFF"], [1, 0]),
        fieldLever("SEARCH LT", F.SL, ["ON", "OFF", "STOW"], [1, 0, 2]) ] },
      { name: "START-UP (DCS UH-1H MANUAL / CHUCK'S GUIDE)", wide: "list", controls: [{ type: "checklist", id: "list" }] },
    ] },
  };
  // armament (hub 2.7 / RMWS v0.16): DCS UH-1H manual section 8 and Chuck's guide; the mod's HH2_Arm fields
  const armLamp = (s, mode) => dcPower(s) && (armTest || armGet(s, A.MODE) === mode);
  SECTIONS.arm = { title: "ARMAMENT", needs: "arm", plates: [
    { name: "ARMAMENT SUBSYSTEM", controls: [
      { type: "lamps", id: "alamps", name: "", lamps: [["ARMED", "red", (s) => armLamp(s, 2)], ["SAFE", "green", (s) => armLamp(s, 1)]] },
      armLever("ARMAMENT", A.MODE, ["ARMED", "SAFE", "OFF"], [2, 1, 0]),
      armLever("SELECTOR", A.SEL, ["7.62", "2.75", "40 MM"], [0, 1, 2]),
      armLever("GUN SEL", A.GUN, ["LEFT", "ALL", "RIGHT"], [0, 1, 2]),
      { type: "button", id: "atest", name: "LAMPS", text: "TEST", hold: true,
        press: [armMoment(AM.LAMP_TEST_ON)], release: [armMoment(AM.LAMP_TEST_OFF)], down: (on) => { armTest = on; } } ] },
    { name: "ROCKETS", controls: [
      armKnob("ROCKET PAIR", A.PAIRS, ["0", "SGL", "1", "2", "3", "4", "5", "6", "7"], 240),
      { type: "button", id: "areset", name: "ROCKET", text: "RESET", ops: [armMoment(AM.RESET)] },
      { type: "gbutton", id: "ajett", name: "JETTISON", text: "JETT", cls: "trigger", cover: armCover(A.JETT_COVER),
        ops: [armMoment(AM.JETTISON)] } ] },
    { name: "M130 FLARE DISPENSER", controls: [
      armLever("DISP CONT", A.DISP_ARM, ["ARM", "SAFE"], [1, 0]),
      armCounter("FLARE", A.FLARE_CNT),
      { type: "gbutton", id: "aripple", name: "RIPPLE FIRE", text: "RIPPLE", cls: "trigger", cover: armCover(A.RIPPLE_COVER),
        press: [armMoment(AM.RIPPLE_ON)], release: [armMoment(AM.RIPPLE_OFF)] },
      armLever("CHAFF", A.MAN_PGRM, ["MAN", "PGRM"], [0, 1]) ] },
    { name: "XM60 PILOT SIGHT", controls: [
      armLever("SIGHT", A.SIGHT_DEPLOY, ["DEPLOY", "STOW"], [1, 0]),
      armLever("RETICLE LAMP", A.SIGHT_LAMP, ["MAIN", "OFF", "BACKUP"], [1, 0, 2]),
      armRheo("INTENSITY", A.SIGHT_INT),
      armCounter("ELEVATION", A.SIGHT_ELEV, (v) => ((v - 10) * 5 > 0 ? "+" : "") + (v - 10) * 5 + " MIL") ] },
    { name: "FLEX SIGHT (COPILOT)", controls: [
      armLever("LAMP", A.FLEX_LAMP, ["MAIN", "OFF", "BACKUP"], [1, 0, 2]),
      armRheo("INTENSITY", A.FLEX_INT) ] },
    { name: "ARMAMENT CIRCUIT BREAKERS", controls: [
      breaker("7.62 MM GUN", A.CB_GUN), breaker("ROCKET JETT", A.CB_RKT_JETT), breaker("XM60 SIGHT", A.CB_SIGHT),
      breaker("EXT STORE JETT", A.CB_STORE_JETT), breaker("CHAFF", A.CB_CHAFF) ] },
  ] };
  const ORDER = ["ovhd", "ped", "coll", "arm"];
  const SECTION_OSB = { 7: "ovhd", 8: "ped", 9: "coll", 10: "arm" };
  const OSB_TEXT = { ovhd: "OVHD", ped: "PED", coll: "COLL", arm: "ARM" };

  // start-up checks: [step, setting, test(s, d) -> true when done]
  const n1Of = (s) => (typeof s.n1 === "number" ? s.n1 / 10 : null);
  const CHECKS = [
    ["INVTR", "OFF", (s) => !bit(s, B.INV_MAIN) && !bit(s, B.INV_SPARE)],
    ["MAIN GEN", "ON, GUARD DOWN", (s) => bit(s, B.GEN) && bit(s, B.GEN_COVER)],
    ["STARTER GEN", "START", (s) => !bit(s, B.STBY_GEN)],
    ["BAT", "ON", (s) => bit(s, B.BAT)],
    ["GOV", "AUTO", (s) => !bit(s, B.GOV_EMER)],
    ["DE-ICE", "OFF", (s) => !bit(s, B.DEICE)],
    ["MAIN FUEL", "ON", (s) => bit(s, B.FUEL)],
    ["CAUTION LTS", "TEST, THEN RESET", null],
    ["HYD CONT / FORCE TRIM", "ON / ON", (s) => bit(s, B.HYD) && bit(s, B.FTRIM)],
    ["CHIP DET", "BOTH", (s) => !bit(s, B.CHIP_XMSN) && !bit(s, B.CHIP_TAIL)],
    ["THROTTLE", "START POSITION (IDLE REL, JUST BELOW IDLE STOP)", (s) => s.thr >= THR_CUT * 1000 && s.thr < THR_IDLE * 1000 || (n1Of(s) || 0) >= 40],
    ["STARTER", "HOLD - RELEASE AT 40 % N1 (MAX 40 S)", (s) => (n1Of(s) || 0) >= 40 && !bit(s, B.START)],
    ["THROTTLE", "PAST IDLE STOP TO IDLE (N1 68-72 %)", (s) => s.thr >= THR_IDLE * 1000 && (n1Of(s) === null || n1Of(s) >= 60)],
    ["INVTR", "MAIN ON", (s) => bit(s, B.INV_MAIN)],
    ["STARTER GEN", "STBY GEN", (s) => bit(s, B.STBY_GEN)],
    ["THROTTLE", "FULL OPEN", (s) => s.thr >= 980],
    ["RPM", "6600 (GOV RPM INCR / DECR)", (s, d) => typeof d.rpm === "number" && d.rpm >= 97],
  ];

  // ---------- state ----------
  let root = null, section = "ovhd", displayId = "", built = "";
  let state = null, data = {}, live = false;
  const pending = {};          // control id -> { value, until }: shown until the game's state agrees (or 1.5 s)
  const els = {};              // control id -> { el, svg, def }
  let idleRelDown = false;     // IDLE REL held on this screen (the throttle may then close past the idle stop)
  let armTest = false;         // armament lamps TEST held on this screen (the lamps light here at once)
  let thrDrag = null;          // { value, last sent }

  function send(ops) {
    if (!ops || !ops.length || !live) return;
    fetch("/api/cockpit", { method: "POST", headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ d: displayId, ops }) }).catch(() => {});
  }
  function hold(id, value) { pending[id] = { value, until: performance.now() + 1500 }; }
  function shown(id, actual) {
    const p = pending[id];
    if (!p) return actual;
    if (p.value === actual || performance.now() > p.until) { delete pending[id]; return actual; }
    return p.value;
  }

  // ---------- drawing helpers ----------
  const NS = "http://www.w3.org/2000/svg";
  function svgEl(tag, attrs, parent) {
    const e = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, v);
    if (parent) parent.append(e);
    return e;
  }
  function svgText(parent, x, y, text, cls, anchor) {
    const t = svgEl("text", { x, y, class: cls || "", "text-anchor": anchor || "middle", "dominant-baseline": "middle" }, parent);
    t.textContent = text;
    return t;
  }
  function hapticTick() { if (navigator.vibrate) try { navigator.vibrate(12); } catch (e) { /* no vibration */ } }

  // A toggle lever: position names above and below it (a 3-way lever's centre name beside it), as on the real
  // panels. Tap where the lever should go, or flick it there; the lever moves when the game has done it.
  const LV_W = 110, LV_H = 170, LV_X = 55;
  const LEVER_Y = { 2: [46, 124], 3: [40, 85, 130] };
  function buildLever(c, box) {
    const svg = svgEl("svg", { viewBox: `0 0 ${LV_W} ${LV_H}`, class: "lever" }, box);
    const three = c.pos.length === 3, cx = three ? 44 : LV_X;
    svgEl("circle", { cx, cy: 85, r: 17, class: "nut" }, svg);
    svgEl("circle", { cx, cy: 85, r: 10, class: "bush" }, svg);
    const ys = LEVER_Y[c.pos.length];
    const labels = c.pos.map((p, i) => {
      if (i === 0) return svgText(svg, cx, 12, p, "pos");
      if (i === c.pos.length - 1) return svgText(svg, cx, LV_H - 10, p, "pos");
      return svgText(svg, cx + 22, 85, p, "pos small", "start");
    });
    const rod = svgEl("line", { x1: cx, y1: 85, x2: cx, y2: 40, class: "rod" }, svg);
    const ball = svgEl("circle", { cx, cy: 40, r: 10, class: "ball" }, svg);
    let guard = null, guardTab = null;
    if (c.guard) {
      guard = svgEl("g", { class: "guard" }, svg);
      svgEl("rect", { x: cx - 24, y: 26, width: 48, height: 118, rx: 8 }, guard);
      for (let y = 30; y < 140; y += 16) svgEl("line", { x1: cx - 22, y1: y + 12, x2: cx + 22, y2: y - 2, class: "stripe" }, guard);
      guardTab = svgEl("rect", { x: cx - 24, y: 22, width: 48, height: 10, rx: 4, class: "guard-open" }, svg);
    }
    els[c.id] = { def: c, update(s) {
      const closed = c.guard ? shown(c.id + "g", c.guard.get(s)) : false;
      const i = shown(c.id, c.get(s));
      const y = ys[Math.min(i, ys.length - 1)];
      rod.setAttribute("y2", y); ball.setAttribute("cy", y);
      ball.setAttribute("r", three && i === 1 ? 7 : 10);
      labels.forEach((l, k) => l.classList.toggle("on", k === i && c.pos[k] !== ""));
      if (guard) { guard.style.display = closed ? "" : "none"; guardTab.style.display = closed ? "none" : ""; }
    } };
    let downY = null;
    const yAt = (e) => {
      const r = svg.getBoundingClientRect(), sc = Math.min(r.width / LV_W, r.height / LV_H);
      return (e.clientY - r.top - (r.height - LV_H * sc) / 2) / sc;
    };
    svg.addEventListener("pointerdown", (e) => { e.preventDefault(); svg.setPointerCapture(e.pointerId); downY = yAt(e); });
    svg.addEventListener("pointerup", (e) => {
      if (downY === null || !state) return;
      const y = yAt(e), startY = downY; downY = null;
      if (c.guard) {
        const closed = shown(c.id + "g", c.guard.get(state));
        if (closed || startY < 34) {            // closed: any tap lifts the guard; open: its edge at the top closes it
          hold(c.id + "g", !closed); hapticTick(); send(c.guard.set(!closed));
          if (!closed) hold(c.id, 0);            // closing the guard pushes the switch ON
          return;
        }
      }
      // nearest position to where the finger came up (a flick past the end counts as the end)
      let best = 0;
      ys.forEach((py, k) => { if (Math.abs(py - y) < Math.abs(ys[best] - y)) best = k; });
      if (c.pos[best] === "" && c.spring) return;
      const cur = shown(c.id, c.get(state));
      const springs = (c.spring || []).includes(best);
      if (best === cur && !springs) return;
      hapticTick();
      hold(c.id, best);
      if (springs) pending[c.id].until = performance.now() + 450;    // spring-loaded: comes back by itself
      send(c.set(best, state));
    });
    svg.addEventListener("pointercancel", () => { downY = null; });
  }

  // A rotary selector: tap a position name, or the left / right half of the knob to turn it one step.
  function buildKnob(c, box) {
    const svg = svgEl("svg", { viewBox: "0 0 270 150", class: "knob" }, box);
    const n = c.pos.length, cx = 135, cy = 96, span = c.span || (n <= 3 ? 90 : 180);
    const angle = (i) => -span / 2 + (n === 1 ? 0 : (i * span) / (n - 1));
    const pts = c.pos.map((p, i) => {
      const a = (angle(i) - 90) * Math.PI / 180, ca = Math.cos(a), sa = Math.sin(a);
      const tx = cx + ca * 58, ty = cy + sa * 60;
      svgEl("line", { x1: cx + ca * 33, y1: cy + sa * 33, x2: cx + ca * 42, y2: cy + sa * 42, class: "tick" }, svg);
      const anchor = ca < -0.3 ? "end" : ca > 0.3 ? "start" : "middle";
      return { x: tx + (anchor === "end" ? -24 : anchor === "start" ? 24 : 0), y: ty, label: svgText(svg, tx, ty, p, "pos", anchor) };
    });
    svgEl("circle", { cx, cy, r: 28, class: "knob-body" }, svg);
    const ptr = svgEl("line", { x1: cx, y1: cy, x2: cx, y2: cy - 26, class: "pointer" }, svg);
    els[c.id] = { def: c, update(s) {
      const i = shown(c.id, c.get(s));
      ptr.setAttribute("transform", `rotate(${angle(i)} ${cx} ${cy})`);
      pts.forEach((p, k) => p.label.classList.toggle("on", k === i));
    } };
    svg.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      if (!state) return;
      const r = svg.getBoundingClientRect(), sc = Math.min(r.width / 270, r.height / 150);
      const x = (e.clientX - r.left - (r.width - 270 * sc) / 2) / sc, y = (e.clientY - r.top - (r.height - 150 * sc) / 2) / sc;
      const cur = shown(c.id, c.get(state));
      let want = cur, best = -1, bestD = 30;
      pts.forEach((p, k) => { const d = Math.hypot(p.x - x, p.y - y); if (d < bestD) { bestD = d; best = k; } });
      if (best >= 0) want = best;
      else if (Math.hypot(x - cx, y - cy) < 48) want = Math.max(0, Math.min(n - 1, cur + (x < cx ? -1 : 1)));
      if (want === cur) return;
      hapticTick(); hold(c.id, want); send(c.set(want, state));
    });
  }

  // A lighting rheostat (16 steps): left half dimmer, right half brighter; hold to keep turning.
  function buildRheo(c, box) {
    const svg = svgEl("svg", { viewBox: "0 0 120 120", class: "rheo" }, box);
    const cx = 60, cy = 62, r = 38;
    const arc = (a0, a1) => {
      const p = (a) => [cx + Math.cos((a - 90) * Math.PI / 180) * r, cy + Math.sin((a - 90) * Math.PI / 180) * r];
      const [x0, y0] = p(a0), [x1, y1] = p(a1);
      return `M ${x0} ${y0} A ${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1} ${y1}`;
    };
    svgEl("path", { d: arc(-135, 135), class: "track" }, svg);
    const fill = svgEl("path", { d: arc(-135, -134), class: "fill" }, svg);
    svgEl("circle", { cx, cy, r: 24, class: "knob-body" }, svg);
    const ptr = svgEl("line", { x1: cx, y1: cy, x2: cx, y2: cy - 22, class: "pointer" }, svg);
    svgText(svg, 22, 112, "OFF", "pos"); svgText(svg, 98, 112, "BRT", "pos");
    els[c.id] = { def: c, update(s) {
      const v = shown(c.id, c.get(s)), a = -135 + (v / 15) * 270;
      fill.setAttribute("d", arc(-135, Math.max(-134, a)));
      ptr.setAttribute("transform", `rotate(${a} ${cx} ${cy})`);
    } };
    let timer = 0;
    const step = (up) => {
      if (!state) return;
      const cur = shown(c.id, c.get(state)), v = Math.max(0, Math.min(15, cur + (up ? 1 : -1)));
      if (v === cur) return;
      hold(c.id, v); send([up ? c.up : c.down]);
    };
    const stop = () => { clearInterval(timer); timer = 0; };
    svg.addEventListener("pointerdown", (e) => {
      e.preventDefault(); svg.setPointerCapture(e.pointerId);
      const r2 = svg.getBoundingClientRect(), up = e.clientX - r2.left > r2.width / 2;   // centred by the SVG's own fit
      hapticTick(); step(up); stop(); timer = setInterval(() => step(up), 160);
    });
    for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) svg.addEventListener(ev, stop);
  }

  // A push button: momentary (ops once), held (SET bit on press, CLEAR on release) or a guarded press (hold: seconds).
  function buildButton(c, box) {
    const b = document.createElement("button");
    b.className = "pbtn " + (c.cls || ""); b.textContent = c.text;
    const lamp = document.createElement("i"); lamp.className = "lamp"; b.append(lamp);
    box.append(b);
    els[c.id] = { def: c, update(s) { lamp.classList.toggle("lit", !!(c.lamp && (shown(c.id, c.lamp(s)) || b.classList.contains("down") && c.hold === true))); } };
    let downAt = 0, armed = 0;
    const release = () => {
      if (!b.classList.contains("down")) return;
      b.classList.remove("down"); clearTimeout(armed);
      if (c.hold === true) {
        send(c.release || [op(OP.CLEAR, c.bit)]); hold(c.id, false);
        if (c.bit === B.IDLE_REL) idleRelDown = false;
        if (c.down) c.down(false);
      }
    };
    b.addEventListener("pointerdown", (e) => {
      e.preventDefault(); b.setPointerCapture(e.pointerId);
      if (!live) return;
      b.classList.add("down"); downAt = performance.now(); hapticTick();
      if (c.hold === true) {
        send(c.press || [op(OP.SET, c.bit)]); hold(c.id, true);
        if (c.bit === B.IDLE_REL) idleRelDown = true;
        if (c.down) c.down(true);
      } else if (typeof c.hold === "number") {
        // a mod sequence: held for a moment so a brushed finger does not start it
        armed = setTimeout(() => { if (b.classList.contains("down")) { send(c.ops); b.classList.add("fired"); setTimeout(() => b.classList.remove("fired"), 600); } }, c.hold * 1000);
      } else {
        send(c.ops); if (c.lamp) hold(c.id, true);
      }
    });
    for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) b.addEventListener(ev, release);
  }

  // A spring-loaded rocker (GOV RPM INCR / DECR): repeats while held, as the collective switch.
  function buildRocker(c, box) {
    const wrap = document.createElement("div"); wrap.className = "rocker"; box.append(wrap);
    [["incr", c.pos[0], c.up], ["decr", c.pos[1], c.down]].forEach(([k, text, o]) => {
      const b = document.createElement("button"); b.className = "rk rk-" + k; b.textContent = text; wrap.append(b);
      let timer = 0;
      const stop = () => { clearInterval(timer); timer = 0; b.classList.remove("down"); };
      b.addEventListener("pointerdown", (e) => {
        e.preventDefault(); b.setPointerCapture(e.pointerId);
        if (!live) return;
        stop(); b.classList.add("down"); hapticTick(); send([o]);
        timer = setInterval(() => send([o]), 300);
      });
      for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) b.addEventListener(ev, stop);
    });
    els[c.id] = { def: c, update() {} };
  }

  // A guard cover on its own (CABLE CUT): tap to lift or close it.
  function buildCover(c, box) {
    const svg = svgEl("svg", { viewBox: `0 0 ${LV_W} ${LV_H}`, class: "lever" }, box);
    svgEl("circle", { cx: LV_X, cy: 85, r: 14, class: "bush" }, svg);
    const g = svgEl("g", { class: "guard" }, svg);
    svgEl("rect", { x: LV_X - 24, y: 26, width: 48, height: 118, rx: 8 }, g);
    for (let y = 30; y < 140; y += 16) svgEl("line", { x1: LV_X - 22, y1: y + 12, x2: LV_X + 22, y2: y - 2, class: "stripe" }, g);
    const tab = svgEl("rect", { x: LV_X - 24, y: 22, width: 48, height: 10, rx: 4, class: "guard-open" }, svg);
    const t = svgText(svg, LV_X, LV_H - 10, "", "pos on");
    els[c.id] = { def: c, update(s) {
      const closed = shown(c.id, c.get(s));
      g.style.display = closed ? "" : "none"; tab.style.display = closed ? "none" : "";
      t.textContent = closed ? "CLOSED" : "OPEN";
    } };
    svg.addEventListener("pointerdown", (e) => {
      e.preventDefault(); if (!state) return;
      const closed = shown(c.id, c.get(state));
      hapticTick(); hold(c.id, !closed); send(c.set(!closed));
    });
  }

  // A push button under a hinged guard (launcher JETTISON, M130 RIPPLE FIRE): tap the guard to lift it, tap the CLOSE
  // tab to put it down. The button works only with the guard up (as in the mod). Held buttons (RIPPLE) send c.press on
  // touch and c.release when the finger lifts; the hub lets go for it if the screen goes away.
  function buildGuarded(c, box) {
    const wrap = document.createElement("div"); wrap.className = "gbtn"; box.append(wrap);
    const tab = document.createElement("button"); tab.className = "gtab"; tab.textContent = "CLOSE";
    const b = document.createElement("button"); b.className = "pbtn " + (c.cls || ""); b.textContent = c.text;
    const cover = document.createElement("div"); cover.className = "gcover"; cover.textContent = "LIFT GUARD";
    wrap.append(tab, b, cover);
    let open = false;
    els[c.id] = { def: c, update(s) {
      open = !!shown(c.id + "g", c.cover.get(s));
      cover.style.display = open ? "none" : ""; tab.style.visibility = open ? "visible" : "hidden";
      b.classList.toggle("locked", !open);
    } };
    const setCover = (want) => { if (!live) return; hapticTick(); hold(c.id + "g", want); send(c.cover.set(want)); };
    cover.addEventListener("pointerdown", (e) => { e.preventDefault(); setCover(true); });
    tab.addEventListener("pointerdown", (e) => { e.preventDefault(); if (!b.classList.contains("down")) setCover(false); });
    const release = () => {
      if (!b.classList.contains("down")) return;
      b.classList.remove("down");
      if (c.release) send(c.release);
    };
    b.addEventListener("pointerdown", (e) => {
      e.preventDefault(); b.setPointerCapture(e.pointerId);
      if (!live || !open) return;
      b.classList.add("down"); hapticTick();
      send(c.press || c.ops);
    });
    for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) b.addEventListener(ev, release);
  }

  // A counter set by a wheel (M130 FLARE counter, XM60 reticle elevation): the value with + and - (hold to repeat).
  function buildCounter(c, box) {
    const wrap = document.createElement("div"); wrap.className = "counter"; box.append(wrap);
    const up = document.createElement("button"); up.className = "rk"; up.textContent = "+";
    const val = document.createElement("b"); val.className = "cnt";
    const down = document.createElement("button"); down.className = "rk"; down.textContent = "\u2212";
    wrap.append(up, val, down);
    els[c.id] = { def: c, update(s) { const v = shown(c.id, c.get(s)); val.textContent = c.fmt ? c.fmt(v) : String(v); } };
    const step = (isUp) => {
      if (!state || !live) return;
      const cur = shown(c.id, c.get(state)), v = Math.max(0, Math.min(c.max, cur + (isUp ? 1 : -1)));
      if (v === cur) return;
      hold(c.id, v); send([isUp ? c.up : c.down]);
    };
    for (const [btn, isUp] of [[up, true], [down, false]]) {
      let timer = 0;
      const stop = () => { clearInterval(timer); timer = 0; btn.classList.remove("down"); };
      btn.addEventListener("pointerdown", (e) => {
        e.preventDefault(); btn.setPointerCapture(e.pointerId);
        stop(); btn.classList.add("down"); hapticTick(); step(isUp);
        timer = setInterval(() => step(isUp), 200);
      });
      for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) btn.addEventListener(ev, stop);
    }
  }

  // A circuit breaker: pushed in = closed; pulled = the white collar shows. Tap to pull it or push it back in.
  function buildBreaker(c, box) {
    const b = document.createElement("button"); b.className = "cb";
    b.innerHTML = '<i class="cb-collar"></i><i class="cb-cap"></i>';
    const t = document.createElement("small"); t.className = "cb-state";
    box.append(b, t);
    els[c.id] = { def: c, update(s) {
      const pulled = !!shown(c.id, c.get(s));
      b.classList.toggle("pulled", pulled); t.textContent = pulled ? "PULLED" : "IN";
    } };
    b.addEventListener("pointerdown", (e) => {
      e.preventDefault(); if (!state || !live) return;
      const pulled = !!shown(c.id, c.get(state));
      hapticTick(); hold(c.id, !pulled); send(c.set(!pulled));
    });
  }

  // Indicator lamps (armament ARMED / SAFE): lit from the game's state, and at once while TEST is held here.
  function buildLamps(c, box) {
    const wrap = document.createElement("div"); wrap.className = "lamps"; box.append(wrap);
    const items = c.lamps.map(([text, colour, on]) => {
      const l = document.createElement("div"); l.className = "ilamp " + colour; l.textContent = text; wrap.append(l);
      return [l, on];
    });
    els[c.id] = { def: c, update(s) { for (const [l, on] of items) l.classList.toggle("lit", !!on(s)); } };
  }

  // The twist grip as a slider: up = open. The idle stop holds it at idle unless IDLE REL is held
  // (rolling up from below idle needs no release), as in the mod and the real aircraft.
  const TY0 = 20, TY1 = 380;
  const thrY = (v) => TY1 - v * (TY1 - TY0);
  function buildThrottle(c, box) {
    // engine gauges above the grip
    const g = document.createElement("div"); g.className = "thr-gauges";
    g.innerHTML = '<div><label>THR</label><b id="pn-thr">--</b><small>%</small></div><div><label>N1</label><b id="pn-n1">--</b><small>%</small></div>' +
                  '<div><label>EGT</label><b id="pn-egt">--</b><small>&deg;C</small></div><div><label>ROTOR</label><b id="pn-rpm">--</b><small>%</small></div>';
    box.append(g);
    const svg = svgEl("svg", { viewBox: "0 0 200 420", class: "throttle" }, box);
    svgEl("rect", { x: 30, y: TY0, width: 34, height: TY1 - TY0, rx: 6, class: "slot" }, svg);
    svgEl("rect", { x: 31, y: thrY(THR_CUT), width: 32, height: TY1 - thrY(THR_CUT) - 1, rx: 4, class: "cutoff" }, svg);
    const mark = (v, text, cls, dy) => {
      svgEl("line", { x1: 20, y1: thrY(v), x2: 92, y2: thrY(v), class: "mark " + (cls || "") }, svg);
      svgText(svg, 98, thrY(v) + (dy || 0), text, "pos " + (cls || ""), "start");
    };
    mark(1, "FULL OPEN"); mark(THR_IDLE, "IDLE STOP", "stop", -9); mark(THR_START, "START", "startpos", 9); mark(0, "CUT OFF", "cut");
    const grip = svgEl("g", { class: "grip" }, svg);
    svgEl("rect", { x: 10, y: -14, width: 74, height: 28, rx: 7 }, grip);
    for (let k = -7; k <= 7; k += 7) svgEl("line", { x1: 18, y1: k, x2: 76, y2: k, class: "knurl" }, grip);
    const hint = svgText(svg, 100, 408, "", "hint");
    els[c.id] = { def: c, update(s) {
      const actual = Math.max(0, Math.min(1, shown("thrv", s.thr | 0) / 1000));
      const v = thrDrag ? thrDrag.value : actual;
      grip.setAttribute("transform", `translate(0 ${thrY(v)})`);
      const t = document.getElementById("pn-thr"); if (t) t.textContent = String(Math.round(v * 100));
      hint.textContent = thrDrag && thrDrag.stopped ? "IDLE STOP - HOLD IDLE REL" : "DRAG UP TO OPEN";
      hint.classList.toggle("warn", !!(thrDrag && thrDrag.stopped));
    } };
    const valueAt = (e) => {
      const r = svg.getBoundingClientRect(), sc = Math.min(r.width / 200, r.height / 420);
      const y = (e.clientY - r.top - (r.height - 420 * sc) / 2) / sc;
      return Math.max(0, Math.min(1, (TY1 - y) / (TY1 - TY0)));
    };
    const sendThr = (force) => {
      const now = performance.now();
      if (!thrDrag || (!force && now - thrDrag.sentAt < 80)) return;
      const arg = Math.round(thrDrag.value * 1000);
      if (arg === thrDrag.sentArg) return;
      thrDrag.sentAt = now; thrDrag.sentArg = arg;
      send([op(OP.THR, arg)]);
    };
    const move = (e) => {
      if (!thrDrag) return;
      let v = valueAt(e);
      const releaseHeld = idleRelDown || (state && bit(state, B.IDLE_REL));
      thrDrag.stopped = false;
      if (v < THR_IDLE && thrDrag.value >= THR_IDLE - 0.0005 && !releaseHeld) { v = THR_IDLE; thrDrag.stopped = true; }
      thrDrag.value = v;
      sendThr(false);
    };
    svg.addEventListener("pointerdown", (e) => {
      e.preventDefault(); if (!state || !live) return;
      svg.setPointerCapture(e.pointerId);
      thrDrag = { value: Math.max(0, Math.min(1, shown("thrv", state.thr | 0) / 1000)), sentAt: 0, sentArg: -1, stopped: false };
      move(e);
    });
    svg.addEventListener("pointermove", move);
    const end = () => { if (!thrDrag) return; sendThr(true); const v = thrDrag.value; thrDrag = null; hold("thrv", Math.round(v * 1000)); };
    for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) svg.addEventListener(ev, end);
  }

  function buildChecklist(c, box) {
    const ol = document.createElement("ol"); ol.className = "checklist"; box.append(ol);
    const rows = CHECKS.map(([what, set]) => {
      const li = document.createElement("li"); li.innerHTML = "<b></b><span></span>";
      li.children[0].textContent = what; li.children[1].textContent = set; ol.append(li); return li;
    });
    els[c.id] = { def: c, update(s) {
      let next = -1;
      CHECKS.forEach(([, , test], i) => {
        const done = test ? !!test(s, data) : null;
        rows[i].className = done === null ? "manual" : done ? "done" : "";
        if (next < 0 && done === false) next = i;
      });
      if (next >= 0) rows[next].classList.add("next");
    } };
  }

  const BUILD = { lever: buildLever, knob: buildKnob, rheo: buildRheo, button: buildButton, rocker: buildRocker,
                  cover: buildCover, throttle: buildThrottle, checklist: buildChecklist,
                  gbutton: buildGuarded, counter: buildCounter, breaker: buildBreaker, lamps: buildLamps };

  function build() {
    if (built === section) return;
    built = section;
    for (const k of Object.keys(els)) delete els[k];
    const sec = SECTIONS[section];
    root.innerHTML = "";
    root.className = "pnl-" + section;
    const head = document.createElement("div"); head.className = "pnl-head";
    head.innerHTML = '<span class="pnl-title"></span><span class="pnl-tabs"></span><span class="pnl-status" id="pnl-status"></span>';
    head.children[0].textContent = "UH-1H  " + sec.title;
    // section tabs (also OSB 7-9): phones held upright have no side buttons
    for (const k of ORDER) {
      const t = document.createElement("button"); t.className = "pnl-tab" + (k === section ? " on" : ""); t.textContent = OSB_TEXT[k];
      t.addEventListener("pointerdown", (e) => { e.preventDefault(); window.RMWSPanel.show(k); });
      head.children[1].append(t);
    }
    root.append(head);
    const grid = document.createElement("div"); grid.className = "pnl-grid"; root.append(grid);
    for (const plate of sec.plates) {
      const p = document.createElement("div"); p.className = "plate" + (plate.wide ? " wide-" + plate.wide : "");
      const h = document.createElement("div"); h.className = "plate-name"; h.textContent = plate.name; p.append(h);
      const row = document.createElement("div"); row.className = "plate-row"; p.append(row);
      for (const c of plate.controls) {
        const box = document.createElement("div"); box.className = "ctl ctl-" + c.type;
        BUILD[c.type](c, box);
        if (c.name && c.type !== "throttle" && c.type !== "checklist") {
          const n = document.createElement("div"); n.className = "ctl-name"; n.textContent = c.name; box.append(n);
        }
        row.append(box);
      }
      grid.append(p);
    }
    const veil = document.createElement("div"); veil.className = "pnl-veil"; veil.id = "pnl-veil"; root.append(veil);
  }

  // ---------- public ----------
  window.RMWSPanel = {
    init(el, id) { root = el; displayId = id; },
    sections: ORDER,
    show(name) { if (SECTIONS[name]) { section = name; build(); if (typeof this.onSection === "function") this.onSection(name); } },
    section() { return section; },
    osbLabel(n) { const s = SECTION_OSB[n]; return s ? OSB_TEXT[s] : null; },
    isActiveOsb(n) { return SECTION_OSB[n] === section; },
    osb(n) { const s = SECTION_OSB[n]; if (s) { this.show(s); return true; } return false; },
    // cockpit: the game's "cockpit" part (or null); fresh: data younger than the link timeout; d: all flight data
    render(cockpit, fresh, d) {
      build();
      data = d || {};
      const seated = !!(fresh && cockpit && typeof cockpit.sw === "number");
      // the armament section needs the mod's armament words (UH-1H Overhaul with HH2_Arm)
      const missing = seated && SECTIONS[section].needs === "arm" && typeof cockpit.arm !== "number";
      const ok = seated && !missing;
      live = ok;
      if (seated) state = { sw: cockpit.sw | 0, sw2: cockpit.sw2 | 0, sw3: cockpit.sw3 | 0, thr: cockpit.thr | 0,
                            n1: typeof cockpit.n1 === "number" ? cockpit.n1 : null, egt: typeof cockpit.egt === "number" ? cockpit.egt : null,
                            arm: typeof cockpit.arm === "number" ? cockpit.arm | 0 : 0, arm2: typeof cockpit.arm2 === "number" ? cockpit.arm2 | 0 : 0 };
      const veil = document.getElementById("pnl-veil");
      veil.hidden = ok;
      veil.textContent = ok ? "" : missing ? "THIS UH-1H OVERHAUL VERSION HAS NO ARMAMENT PANEL"
        : fresh ? "GET IN THE PILOT OR CO-PILOT SEAT OF A UH-1H REAL-LIFE" : "NO LINK";
      const st = document.getElementById("pnl-status");
      if (st) st.textContent = ok ? "SWITCHES LIVE" : "";
      if (!state) return;
      for (const e of Object.values(els)) e.update(state);
      const n1 = document.getElementById("pn-n1");
      if (n1) {
        n1.textContent = state.n1 === null ? "--" : (state.n1 / 10).toFixed(1);
        document.getElementById("pn-egt").textContent = state.egt === null ? "--" : String(state.egt);
        document.getElementById("pn-rpm").textContent = typeof data.rpm === "number" ? String(Math.round(data.rpm)) : "--";
      }
    },
  };
})();

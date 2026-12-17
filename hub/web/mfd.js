// MFD display page.  Address: /?d=<display id>  (set up at /setup on the hub PC)
// Data keys shown (all optional):
//   hdg  ias gs (kt)  alt ralt (ft)  vs (ft/min)  pitch roll (deg, + = nose up / right wing down)
//   rpm tq tot fuel  wpn{name: text}  pos{x, z} (world metres, z = north)  contacts[{x, z, y, vx, vz, k}]
//   mapkey (RMWS v0.14): the game's map; its picture (built by the hub from !RMWS mapcapture) is drawn under the MAP page
//   cockpit (RMWS v0.15): the UH-1H's switches for the PANEL page (panel.js); snapshot "touch" lists the screens that
//   show it (the game's "Touchscreen cockpit panels" option; hub 2.7: empty when the server has no UH-1H Overhaul,
//   snapshot "uh1" 0). PANEL page OSB 7-10: OVHD, PED, COLL, ARM.
//   snapshot "theme" (hub 2.6 / RMWS v0.15): the player's External screens colours. CONT gets a 5th set, GAME, which
//   draws with them; a screen switches to GAME by itself when the player changes those colours in game.
(function () {
  "use strict";
  const LINK_TIMEOUT = 2.0;
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const displayId = params.get("d") || "";
  let display = null, config = null;
  let snap = { data: {}, age: null, packets: 0, uptime: 0 };
  let hubVersion = null;       // hub 2.7.2: the hub version this page started with (a different one = the hub was updated)
  let music = null;            // from the hub: the music helper's status (null = hub has no music)
  let dim = null;              // brightness knob 0..1 bound to this screen (null = none)
  let received = performance.now(), rate = 0, lastPk = 0, lastRateT = performance.now();

  // ---------- per-screen choices, kept by the hub (the MOZA's kiosk browser forgets its own storage) ----------
  const DEFAULTS = { page: "", brt: 1, col: 0, daycol: 0, sym: 2, rng: 2, mzoom: 4, north: true, rnorth: false, lbl: true, gamesig: "",
                     psec: "" };     // hub 2.7.1: last PANEL section (OVHD / PED / COLL / ARM)
  const ui = Object.assign({}, DEFAULTS);
  let uiDirty = {}, uiTimer = 0;
  function setUi(k, v) {
    ui[k] = v; uiDirty[k] = v;
    clearTimeout(uiTimer); uiTimer = setTimeout(saveUi, 300);
  }
  function saveUi() {
    const values = uiDirty; uiDirty = {};
    if (!displayId || !Object.keys(values).length) return;
    fetch("/api/ui", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ d: displayId, values }) }).catch(() => {});
  }
  function loadUi() {
    if (!displayId) return Promise.resolve();
    return fetch("/api/ui?d=" + encodeURIComponent(displayId), { cache: "no-store" }).then((r) => r.json())
      .then((v) => { for (const k of Object.keys(DEFAULTS)) if (k in v && typeof v[k] === typeof DEFAULTS[k]) ui[k] = v[k]; })
      .catch(() => {});
  }
  let page = "nav";

  // ---------- look: colour presets as CB98 MFD (CONT rocker), symbol size (SYM), brightness (DAY/NGT + knob) ----------
  const COLOURS = [["#e8a000", "#8c6200"], ["#5dff7a", "#2a8a40"], ["#e8e8e8", "#808080"], ["#3f9a4e", "#24572c"]];
  const SYM = { 1: 0.85, 2: 1, 3: 1.2 };
  const KIND_DEFAULT = { friend: "#46c8ff", enemy: "#ff3b30", indfor: "#ffd23f", missile: "#ff2020", hostile: "#ff2020", outbound: "#ffffff", own: null };
  let KIND = Object.assign({}, KIND_DEFAULT);
  // hub 2.6: the game's colours (snapshot "theme") when CONT is on GAME (col 4)
  const look = { game: false, lw: 1, ol: 0 };
  const gameTheme = () => (snap && snap.theme && typeof snap.theme.ln === "string" ? snap.theme : null);
  function shade(hex, k) {
    const n = parseInt(hex.slice(1), 16), f = Math.max(0, Math.min(1, k));
    const c = (v) => Math.round(v * f).toString(16).padStart(2, "0");
    return "#" + c((n >> 16) & 255) + c((n >> 8) & 255) + c(n & 255);
  }
  function applyLook() {
    ui.brt = Math.min(1.3, Math.max(0.2, ui.brt));
    const t = gameTheme();
    look.game = ui.col === 4 && !!t;
    let fg, fgDim, bg = "#000";
    if (look.game) {
      const br = t.br / 100;
      fg = shade(t.ln, br); fgDim = shade(t.ln, br * 0.6); bg = shade(t.bg, t.op / 100);
      KIND = { friend: shade(t.fr, br), enemy: shade(t.en, br), indfor: shade(t.in, br), missile: shade(t.mi, br),
               hostile: shade(t.mh, br), outbound: shade(t.mo, br), own: shade(t.ow, br) };
      look.lw = [0.75, 1, 1.5, 2][t.lw] || 1; look.ol = t.ol;
    } else {
      [fg, fgDim] = COLOURS[ui.col >= 0 && ui.col < 4 ? ui.col : 0];
      KIND = Object.assign({}, KIND_DEFAULT); look.lw = 1; look.ol = 0;
    }
    const st = document.body.style;
    st.setProperty("--fg", fg); st.setProperty("--fg-dim", fgDim); st.setProperty("--bg", bg);
    st.setProperty("--text-edge", look.ol ? `0 0 ${look.ol * 2}px #000, 0 0 ${look.ol}px #000` : "none");
    st.setProperty("--sym", SYM[ui.sym] || 1);
    const knob = dim === null || dim === undefined ? 1 : Math.max(0.12, dim);
    $("bezel").style.filter = `brightness(${(ui.brt * knob).toFixed(3)})`;
    $("off").hidden = !(typeof dim === "number" && dim <= 0.02);
    document.body.classList.toggle("nvg", ui.col === 3);
  }

  // ---------- OSB layout: 1-5 top (L-R), 6-10 right (T-B), 11-15 bottom (R-L), 16-20 left (B-T) ----------
  // Pages on top, one set with RMWS and CB98 MFD: MAP (page id "nav"), RADAR, DMG (page id "eng"), WPN, INS; MUS at the top of the
  // right column; SYS top-left. Bottom row 15 14 . 12 11 is the music's (VOL- VOL+ . ALL- ALL+, as on the MOZA);
  // brightness is on the left.
  const OSB_LABEL = { 1: "MAP", 2: "RADAR", 3: "DMG", 4: "WPN", 5: "INS", 6: "MUS", 20: "SYS", 13: "NVG", 17: "BRT+", 16: "BRT−" };
  const PAGE_OSB = { 1: "nav", 2: "rdr", 3: "eng", 4: "wpn", 5: "ins", 6: "mus", 19: "pnl", 20: "sys" };
  // hub 2.5: the PANEL page (OSB 19) only on the screen the game's "Touchscreen cockpit panels" option picks
  const touchOn = () => Array.isArray(snap.touch) && snap.touch.includes(displayId);
  const MUS_PAGE_OSB = { 7: "toggle", 8: "next", 9: "previous", 10: "strip", 18: "labels" };
  const NAV_PAGE_OSB = { 7: "rng+", 8: "rng-", 9: "lbl", 10: "north" };      // MAP (7/8 = zoom in / out) and RADAR
  // Rockers (pre-made bezels, hub 21-28): corner, label
  const ROCKERS = { 22: ["tl", "BRT+"], 21: ["tl", "BRT−"], 24: ["tr", "SYM+"], 23: ["tr", "SYM−"],
                    26: ["bl", "RNG+"], 25: ["bl", "RNG−"], 28: ["br", "COL+"], 27: ["br", "COL−"] };
  const layout = {
    "osb-top": [1, 2, 3, 4, 5], "osb-right": [6, 7, 8, 9, 10],
    "osb-bottom": [15, 14, 13, 12, 11], "osb-left": [20, 19, 18, 17, 16],
  };
  const osbEl = {};
  for (const [box, list] of Object.entries(layout)) {
    for (const n of list) {
      const b = document.createElement("button");
      b.className = "osb"; b.dataset.osb = n; b.textContent = OSB_LABEL[n] || "";
      b.addEventListener("pointerdown", (e) => { e.preventDefault(); pressOsb(n, false); });
      $(box).append(b); osbEl[n] = b;
    }
  }
  for (const n of [22, 21, 24, 23, 26, 25, 28, 27]) {
    const s = document.createElement("div");
    s.textContent = ROCKERS[n][1]; $("rock-" + ROCKERS[n][0]).append(s); osbEl[n] = s;
  }

  function flash(n) {
    const b = osbEl[n]; if (!b) return;
    b.classList.add("flash"); setTimeout(() => b.classList.remove("flash"), 180);
  }

  // physical = pressed on a pre-made bezel (arrives from the hub), not tapped on screen
  function pressOsb(n, physical) {
    if (PAGE_OSB[n] === "mus" && !(music && music.source)) return;
    if (PAGE_OSB[n] === "pnl" && !touchOn()) return;
    flash(n);
    if (PAGE_OSB[n]) return showPage(PAGE_OSB[n], true);
    if (page === "pnl" && window.RMWSPanel && RMWSPanel.osb(n)) return;
    const act = musicAction(n);
    if (act) {
      // The music helper reads the MOZA's own volume buttons: a press on that panel must not step the volume twice.
      const dev = (display && display.buttons && display.buttons.device || "").split("#")[0];
      if (act.startsWith("vol ") && physical && dev && dev === music.panel) return;
      fetch("/api/music", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cmd: act }) }).catch(() => {});
      return;
    }
    if ((page === "nav" || page === "rdr") && NAV_PAGE_OSB[n]) return navAction(NAV_PAGE_OSB[n]);
    if ((n === 17 && !hasRockers()) || n === 22) setUi("brt", Math.min(1.3, ui.brt + 0.1));
    if ((n === 16 && !hasRockers()) || n === 21) setUi("brt", Math.max(0.2, ui.brt - 0.1));
    if (n === 24) setUi("sym", Math.min(3, ui.sym + 1));
    if (n === 23) setUi("sym", Math.max(1, ui.sym - 1));
    // GAIN rocker: up = more ground shown (RADAR range +, MAP zoom out), down = less
    if (n === 26) navAction(page === "nav" ? "rng-" : "rng+");
    if (n === 25) navAction(page === "nav" ? "rng+" : "rng-");
    if (n === 28 || n === 27) {
      const sets = gameTheme() ? 5 : 4;                       // hub 2.6: GAME (4) while the game sends its colours
      setUi("col", (Math.min(ui.col, sets - 1) + (n === 28 ? 1 : sets - 1)) % sets);
      if (ui.col !== 3) setUi("daycol", ui.col);
    }
    if (n === 13) setUi("col", ui.col === 3 ? ui.daycol : 3);
    applyLook();
  }

  const RANGES = [1, 2, 5, 10, 20, 40];          // RADAR: km from the aircraft to the ring
  const MAP_RANGES = [0.25, 0.5, 1, 2, 5, 10, 20, 40];   // MAP zoom: km from the aircraft to the ring
  function navAction(a) {
    if (page === "nav" && (a === "rng+" || a === "rng-")) {           // MAP: ZOOM+ (7) = in, ZOOM- (8) = out
      const tap = { "rng+": -1, "rng-": 1 }[a];
      return setUi("mzoom", Math.min(MAP_RANGES.length - 1, Math.max(0, ui.mzoom + tap)));
    }
    if (a === "rng+") setUi("rng", Math.min(RANGES.length - 1, ui.rng + 1));
    if (a === "rng-") setUi("rng", Math.max(0, ui.rng - 1));
    if (a === "north" && page === "rdr") setUi("rnorth", !ui.rnorth);
    else if (a === "north") setUi("north", !ui.north);
    if (a === "lbl") setUi("lbl", !ui.lbl);
  }

  function showPage(p, remember) {
    if (!$("page-" + p)) p = "nav";
    if (remember) wantPanel = null;       // a page picked on the screen wins over a waiting PANEL start page
    page = p; if (remember) setUi("page", p);
    document.querySelectorAll(".page").forEach((el) => { el.hidden = el.id !== "page-" + p; });
    for (const [n, pg] of Object.entries(PAGE_OSB)) osbEl[n].classList.toggle("active", pg === p);
    $("page-title").textContent = p === "pick" ? "SETUP" : p === "eng" ? "DMG" : p === "rdr" ? "RADAR" : p === "nav" ? "MAP" : p === "pnl" ? "PANEL" : p.toUpperCase();
  }

  document.addEventListener("contextmenu", (e) => e.preventDefault());
  // phones held upright have no side buttons: the PANEL page from a chip in the header (hub 2.5)
  $("pnl-chip").addEventListener("pointerdown", (e) => { e.preventDefault(); if (touchOn()) showPage(page === "pnl" ? "nav" : "pnl", true); });

  // hub 2.7.1: a PANEL start page ("pnl-arm" ...) or a remembered PANEL page waits for the game: the screen shows MAP until
  // the game turns the touch panel on for it (UH-1H Overhaul server), then opens that section by itself. It does so again
  // after the panel went away (game closed, another server) until a page is picked on the screen.
  let wantPanel = null;       // PANEL section to open when the touch panel becomes available
  function openPage(p) {
    if (typeof p === "string" && p.startsWith("pnl")) {
      wantPanel = p.startsWith("pnl-") ? p.slice(4) : (ui.psec || "ovhd");
      p = "nav";
    }
    showPage(p, false);
  }
  function panelWaiting() {
    if (!wantPanel || !window.RMWSPanel || !touchOn()) return;
    const s = wantPanel; wantPanel = null;
    showPage("pnl", false); RMWSPanel.show(s);
  }

  // ---------- which screen am I? ----------
  function applyConfig(cfg) {
    config = cfg;
    display = (cfg.displays || []).find((x) => x.id === displayId) || null;
    if (!display) return showPicker();
    document.title = "MFD " + display.name;
    $("callsign").textContent = cfg.callsign || display.name;
    $("s-disp").textContent = display.name + " (" + display.id + ")";
    document.body.classList.toggle("physical", display.type === "premade");
    document.body.classList.toggle("touch", display.type !== "mobile");
    document.body.classList.toggle("model-moza", display.type === "premade" && display.model === "moza");
    applyMargin(display.margin);
    if (!applyConfig.done) openPage(ui.page || display.start_page || "nav");
    applyConfig.done = true;
  }

  // Pre-made bezels can hide the panel's edges (MOZA AMPCD: about 25 px at each side): keep everything inside.
  function applyMargin(m) {
    m = display && display.type === "premade" ? m || {} : {};
    const b = $("bezel");
    b.style.padding = display && display.type === "premade" ? `${m.top || 0}px ${m.right || 0}px ${m.bottom || 0}px ${m.left || 0}px` : "";
    for (const side of ["left", "top", "right", "bottom"]) b.style.setProperty("--m" + side[0], (m[side] || 0) + "px");
  }
  let edgesTimer = 0;
  function showEdges(p) {
    const m = p.margin || (display && display.margin) || {};
    applyMargin(m);
    setText("edges-text", `MARGIN  L ${m.left || 0}  T ${m.top || 0}  R ${m.right || 0}  B ${m.bottom || 0}  -  the red frame must be fully visible`);
    $("edges").style.inset = `${m.top || 0}px ${m.right || 0}px ${m.bottom || 0}px ${m.left || 0}px`;
    $("edges").hidden = false;
    clearTimeout(edgesTimer);
    edgesTimer = setTimeout(() => { $("edges").hidden = true; applyMargin(display && display.margin); }, (p.seconds || 15) * 1000);
  }

  function showPicker() {
    document.title = "MFD - choose screen";
    $("callsign").textContent = (config && config.callsign) || "MFD";
    const list = $("pick-list"); list.innerHTML = "";
    for (const d of (config && config.displays) || []) {
      const a = document.createElement("a");
      a.href = "?d=" + encodeURIComponent(d.id); a.textContent = d.name;
      list.append(a);
    }
    $("pick-help").textContent = list.children.length
      ? "Bookmark the screen you pick, or add it to your home screen."
      : "No MFD screens set up yet. On the PC running the MFD Hub open http://localhost:8080/setup";
    showPage("pick");
  }

  function loadConfig() {
    fetch("/api/config", { cache: "no-store" }).then((r) => r.json()).then(applyConfig).catch(() => setTimeout(loadConfig, 2000));
  }

  // Phones: go full screen on the first tap (browsers only allow it after a tap).
  document.addEventListener("pointerdown", function once() {
    if (display && display.type === "mobile" && document.documentElement.requestFullscreen && !document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {});
    }
  }, { once: true });

  // ---------- helpers ----------
  const num = (v) => (typeof v === "number" && isFinite(v) ? v : null);
  const fmt = (v, digits) => (num(v) === null ? "---" : v.toFixed(digits));
  const setText = (id, v) => { const e = $(id); if (e.textContent !== v) e.textContent = v; };
  function linkAge() {
    if (snap.age === null || snap.age === undefined) return null;
    return snap.age + (performance.now() - received) / 1000;
  }
  const FONT = getComputedStyle(document.body).fontFamily;
  function fit(cv) {
    const dpr = window.devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
    if (!w || !h) return null;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    const ctx = cv.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, h);
    // hub 2.6: the game's line thickness and symbol outline (GAME colours) for everything drawn on this canvas
    if (!ctx.__lw) {
      const d = Object.getOwnPropertyDescriptor(CanvasRenderingContext2D.prototype, "lineWidth");
      Object.defineProperty(ctx, "lineWidth", { get() { return d.get.call(this) / (this.__k || 1); }, set(v) { d.set.call(this, v * (this.__k || 1)); } });
      ctx.__lw = true;
    }
    ctx.__k = look.lw;
    ctx.shadowColor = look.ol ? "rgba(0,0,0,0.9)" : "transparent"; ctx.shadowBlur = look.ol * 2.5; ctx.shadowOffsetX = 0; ctx.shadowOffsetY = 0;
    const css = getComputedStyle(document.body);
    return { ctx, w, h, fg: css.getPropertyValue("--fg").trim(), dim: css.getPropertyValue("--fg-dim").trim(), sym: SYM[ui.sym] || 1 };
  }

  // ---------- INS: compass rose ----------
  function drawRose() {
    const g = fit($("rose")); if (!g) return;
    const { ctx, w, h, fg, dim } = g;
    const cx = w / 2, cy = h / 2, r = Math.min(w, h) / 2 - 22 * g.sym;
    const hdg = num(snap.data.hdg);
    ctx.strokeStyle = dim; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.stroke();
    ctx.save(); ctx.translate(cx, cy); ctx.rotate(-((hdg || 0) * Math.PI) / 180);
    ctx.fillStyle = fg; ctx.strokeStyle = fg; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.font = `bold ${Math.round(r * 0.12 * g.sym)}px ${FONT}`;
    for (let d = 0; d < 360; d += 5) {
      const major = d % 30 === 0, mid = d % 10 === 0;
      const len = major ? r * 0.12 : mid ? r * 0.08 : r * 0.04;
      ctx.lineWidth = major ? 3 : 1.5;
      ctx.beginPath(); ctx.moveTo(0, -r); ctx.lineTo(0, -r + len); ctx.stroke();
      if (major) ctx.fillText({ 0: "N", 90: "E", 180: "S", 270: "W" }[d] || String(d / 10), 0, -r + len + r * 0.1);
      ctx.rotate((5 * Math.PI) / 180);
    }
    ctx.restore();
    ctx.fillStyle = fg; ctx.strokeStyle = fg; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(cx, cy - r - 2); ctx.lineTo(cx - 10, cy - r - 18); ctx.lineTo(cx + 10, cy - r - 18); ctx.closePath(); ctx.fill();
    ctx.beginPath(); ctx.moveTo(cx, cy - r * 0.25); ctx.lineTo(cx, cy + r * 0.25);
    ctx.moveTo(cx - r * 0.2, cy - r * 0.02); ctx.lineTo(cx + r * 0.2, cy - r * 0.02);
    ctx.moveTo(cx - r * 0.08, cy + r * 0.22); ctx.lineTo(cx + r * 0.08, cy + r * 0.22); ctx.stroke();
    const bw = r * 0.5, bh = r * 0.2, by = cy + r * 0.45;
    ctx.fillStyle = "#000"; ctx.fillRect(cx - bw / 2, by, bw, bh); ctx.strokeRect(cx - bw / 2, by, bw, bh);
    ctx.fillStyle = fg; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.font = `bold ${Math.round(bh * 0.7)}px ${FONT}`;
    ctx.fillText(hdg === null ? "---" : String(Math.round(((hdg % 360) + 360) % 360) % 360).padStart(3, "0"), cx, by + bh / 2 + 1);
  }

  // ---------- INS: false horizon (attitude indicator) ----------
  function drawAdi() {
    const g = fit($("adi")); if (!g) return;
    const { ctx, w, h, fg, dim } = g;
    const cx = w / 2, cy = h / 2, r = Math.min(w, h) / 2 - 22 * g.sym;
    const pitch = num(snap.data.pitch), roll = num(snap.data.roll);
    const have = pitch !== null && roll !== null;
    const ppd = r / 30;                                 // pixels per degree of pitch (+-30 deg visible)
    ctx.save();
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.clip();
    ctx.translate(cx, cy); ctx.rotate(-((roll || 0) * Math.PI) / 180); ctx.translate(0, (pitch || 0) * ppd);
    ctx.fillStyle = have ? "#0f2f4a" : "#111"; ctx.fillRect(-2 * r, -4 * r, 4 * r, 4 * r);      // sky
    ctx.fillStyle = have ? "#3d2a14" : "#0a0a0a"; ctx.fillRect(-2 * r, 0, 4 * r, 4 * r);         // ground
    ctx.strokeStyle = have ? "#f2f2f2" : dim; ctx.lineWidth = 2.5;
    ctx.beginPath(); ctx.moveTo(-2 * r, 0); ctx.lineTo(2 * r, 0); ctx.stroke();                    // horizon
    ctx.fillStyle = "#f2f2f2"; ctx.font = `${Math.round(r * 0.09 * g.sym)}px ${FONT}`; ctx.textBaseline = "middle";
    for (let p = -60; p <= 60; p += 5) {                                                            // pitch ladder
      if (!p) continue;
      const y = -p * ppd, half = p % 10 === 0 ? r * 0.28 : r * 0.13;
      ctx.lineWidth = 1.5; ctx.beginPath(); ctx.moveTo(-half, y); ctx.lineTo(half, y); ctx.stroke();
      if (p % 10 === 0) { ctx.textAlign = "left"; ctx.fillText(String(Math.abs(p)), half + 4, y); ctx.textAlign = "right"; ctx.fillText(String(Math.abs(p)), -half - 4, y); }
    }
    ctx.restore();
    // bank scale (fixed) and pointer (turns with the bank)
    ctx.save(); ctx.translate(cx, cy);
    ctx.strokeStyle = fg; ctx.fillStyle = fg; ctx.lineWidth = 2;
    for (const b of [-60, -45, -30, -20, -10, 0, 10, 20, 30, 45, 60]) {
      const a = (b * Math.PI) / 180, l = b % 30 === 0 ? r * 0.1 : r * 0.06;
      ctx.beginPath(); ctx.moveTo(Math.sin(a) * r, -Math.cos(a) * r); ctx.lineTo(Math.sin(a) * (r - l), -Math.cos(a) * (r - l)); ctx.stroke();
    }
    ctx.rotate(-((roll || 0) * Math.PI) / 180);
    ctx.beginPath(); ctx.moveTo(0, -r + r * 0.12); ctx.lineTo(-r * 0.05, -r + r * 0.21); ctx.lineTo(r * 0.05, -r + r * 0.21); ctx.closePath(); ctx.fill();
    ctx.restore();
    ctx.strokeStyle = dim; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.stroke();
    // aircraft symbol (fixed)
    ctx.strokeStyle = fg; ctx.lineWidth = 4; ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(cx - r * 0.42, cy); ctx.lineTo(cx - r * 0.14, cy); ctx.lineTo(cx - r * 0.07, cy + r * 0.07);
    ctx.moveTo(cx + r * 0.42, cy); ctx.lineTo(cx + r * 0.14, cy); ctx.lineTo(cx + r * 0.07, cy + r * 0.07);
    ctx.stroke(); ctx.fillStyle = fg; ctx.beginPath(); ctx.arc(cx, cy, 3, 0, Math.PI * 2); ctx.fill(); ctx.lineCap = "butt";
    ctx.font = `bold ${Math.round(r * 0.11 * g.sym)}px ${FONT}`; ctx.textAlign = "center"; ctx.textBaseline = "top";
    ctx.fillStyle = have ? fg : dim;
    ctx.fillText(have ? `P ${pitch >= 0 ? "+" : ""}${pitch.toFixed(0)}°   R ${roll >= 0 ? "+" : ""}${roll.toFixed(0)}°` : "NO ATTITUDE DATA", cx, cy + r + 4);
  }

  // ---------- NAV: live map (own aircraft, track, radar contacts) ----------
  const trail = []; let lastTrailT = 0;
  function sampleTrail() {
    const p = snap.data.pos, now = performance.now();
    if (!p || num(p.x) === null || num(p.z) === null || now - lastTrailT < 1000) return;
    lastTrailT = now;
    const last = trail[trail.length - 1];
    if (last && Math.hypot(p.x - last.x, p.z - last.z) > 3000) trail.length = 0;   // respawned / another aircraft
    if (!trail.length || Math.hypot(p.x - trail[trail.length - 1].x, p.z - trail[trail.length - 1].z) > 15) {
      trail.push({ x: p.x, z: p.z }); if (trail.length > 1200) trail.shift();
    }
  }
  // KIND (contact colours) is set by applyLook (hub 2.6: the game's colours on GAME)

  // ---------- MAP picture: the game's own map (tiles from the hub, /maps/<key>/) ----------
  const mapMeta = {};          // key -> meta object, "loading", or time of the last failed try
  const tileCache = new Map(); // url -> Image (most recently used last)
  function mapMetaFor(key) {
    const m = mapMeta[key];
    if (m && typeof m === "object") return m;
    if (m === "loading" || (typeof m === "number" && performance.now() - m < 20000)) return null;
    mapMeta[key] = "loading";
    fetch("/maps/" + encodeURIComponent(key) + "/meta.json", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
      .then((j) => { mapMeta[key] = j; })
      .catch(() => { mapMeta[key] = performance.now(); });
    return null;
  }
  function mapTile(url) {
    let img = tileCache.get(url);
    if (img) { tileCache.delete(url); tileCache.set(url, img); return img.complete && img.naturalWidth ? img : null; }
    img = new Image(); img.src = url; tileCache.set(url, img);
    while (tileCache.size > 160) tileCache.delete(tileCache.keys().next().value);
    return null;
  }
  // Draws the picture around p at 'scale' (CSS px per metre), turned by 'rot'. Returns true when a picture exists.
  function drawMapPicture(ctx, w, h, cx, cy, scale, rot, p) {
    const key = snap.data.mapkey; if (!key) return false;
    const m = mapMetaFor(key); if (!m || !m.levels || !m.levels.length) return false;
    const dpr = window.devicePixelRatio || 1, wantMpp = 1 / (scale * dpr);
    let lv = m.levels[0];
    for (const l of m.levels) if (l.mpp <= wantMpp * 1.01) lv = l;      // coarsest level still at least screen sharp
    const T = m.tile, mpp = lv.mpp, R = Math.hypot(w, h) / 2 / scale;
    const top = m.oz + m.sz;                                           // world z of picture row 0
    const u0 = Math.max(0, Math.floor((p.x - R - m.ox) / mpp / T)), u1 = Math.min(lv.cols - 1, Math.floor((p.x + R - m.ox) / mpp / T));
    const v0 = Math.max(0, Math.floor((top - (p.z + R)) / mpp / T)), v1 = Math.min(lv.rows - 1, Math.floor((top - (p.z - R)) / mpp / T));
    ctx.save(); ctx.translate(cx, cy); ctx.rotate(rot);
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = "high";
    const k = mpp * scale;
    for (let ty = v0; ty <= v1; ty++) for (let tx = u0; tx <= u1; tx++) {
      const img = mapTile("/maps/" + encodeURIComponent(key) + "/" + lv.level + "/" + tx + "_" + ty + ".png");
      if (!img) continue;
      const dx = (m.ox + tx * T * mpp - p.x) * scale, dy = (ty * T * mpp - (top - p.z)) * scale;
      ctx.drawImage(img, dx, dy, img.naturalWidth * k + 0.5, img.naturalHeight * k + 0.5);
    }
    ctx.restore();
    ctx.fillStyle = "rgba(0,0,0,0.3)"; ctx.fillRect(0, 0, w, h);       // a little darker, so the symbols stand out
    return true;
  }

  function drawMap() {
    const g = fit($("map")); if (!g) return;
    const { ctx, w, h, fg, dim, sym } = g;
    const d = snap.data, p = d.pos, fs = Math.round(Math.min(w, h) / 30 * sym);
    ctx.font = `${fs}px ${FONT}`; ctx.textBaseline = "top"; ctx.fillStyle = dim; ctx.textAlign = "left";
    const km = MAP_RANGES[ui.mzoom] || 5;
    ctx.fillText(`${ui.north ? "N-UP" : "H-UP"}   ZOOM ${km} KM`, 6, 6);
    if (!p || num(p.x) === null || num(p.z) === null) {
      ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.font = `bold ${Math.round(fs * 1.3)}px ${FONT}`;
      ctx.fillText("NO POSITION DATA", w / 2, h / 2);
      ctx.font = `${fs}px ${FONT}`; ctx.fillText("live in Arma Reforger with RMWS and CB98 MFD running", w / 2, h / 2 + fs * 1.8);
      return;
    }
    const cx = w / 2, cy = h / 2, ring = Math.min(w, h) / 2 - fs * 1.2, scale = ring / (km * 1000);
    const hdg = num(d.hdg) || 0, rot = ui.north ? 0 : (-hdg * Math.PI) / 180, cr = Math.cos(rot), sr = Math.sin(rot);
    const toScreen = (x, z) => { const dx = (x - p.x) * scale, dy = -(z - p.z) * scale; return [cx + dx * cr - dy * sr, cy + dx * sr + dy * cr]; };
    const picture = drawMapPicture(ctx, w, h, cx, cy, scale, rot, p);
    // text over the picture gets a dark outline so it stays readable
    const say = (t, x, y) => { if (picture) { ctx.lineWidth = 4; ctx.strokeStyle = "rgba(0,0,0,0.85)"; ctx.lineJoin = "round"; ctx.strokeText(t, x, y); } ctx.fillText(t, x, y); };
    if (picture) { ctx.font = `${fs}px ${FONT}`; ctx.textBaseline = "top"; ctx.textAlign = "left"; ctx.fillStyle = fg; say(`${ui.north ? "N-UP" : "H-UP"}   ZOOM ${km} KM   MAP`, 6, 6); }
    // grid (lines at least ~45 px apart), labelled like the game's grid (hundreds of metres) when north-up
    const spacing = [100, 200, 500, 1000, 2000, 5000, 10000, 20000].find((m) => m * scale >= 45) || 20000;
    const R = Math.hypot(w, h) / 2 / scale;
    ctx.strokeStyle = dim; ctx.lineWidth = 1; ctx.globalAlpha = picture ? 0.3 : 0.55;
    ctx.beginPath();
    for (let x = Math.ceil((p.x - R) / spacing) * spacing; x <= p.x + R; x += spacing) {
      const [x1, y1] = toScreen(x, p.z - R), [x2, y2] = toScreen(x, p.z + R); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2);
    }
    for (let z = Math.ceil((p.z - R) / spacing) * spacing; z <= p.z + R; z += spacing) {
      const [x1, y1] = toScreen(p.x - R, z), [x2, y2] = toScreen(p.x + R, z); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2);
    }
    ctx.stroke(); ctx.globalAlpha = 1;
    if (ui.north) {
      ctx.fillStyle = dim; ctx.font = `${Math.round(fs * 0.8)}px ${FONT}`;
      ctx.textAlign = "center"; ctx.textBaseline = "bottom";
      for (let x = Math.ceil((p.x - R) / spacing) * spacing; x <= p.x + R; x += spacing) {
        const [sx] = toScreen(x, p.z); if (sx > 30 && sx < w - 30) ctx.fillText(String(Math.round(x / 100)).padStart(3, "0"), sx, h - 3);
      }
      ctx.textAlign = "left"; ctx.textBaseline = "middle";
      for (let z = Math.ceil((p.z - R) / spacing) * spacing; z <= p.z + R; z += spacing) {
        const [, sy] = toScreen(p.x, z); if (sy > fs * 3 && sy < h - fs * 2) ctx.fillText(String(Math.round(z / 100)).padStart(3, "0"), 3, sy);
      }
    }
    // range ring
    ctx.strokeStyle = dim; ctx.setLineDash([6, 6]); ctx.beginPath(); ctx.arc(cx, cy, ring, 0, Math.PI * 2); ctx.stroke(); ctx.setLineDash([]);
    // track
    if (trail.length > 1) {
      ctx.strokeStyle = fg; ctx.globalAlpha = 0.5; ctx.lineWidth = 2; ctx.beginPath();
      trail.forEach((t, i) => { const [sx, sy] = toScreen(t.x, t.z); if (i) ctx.lineTo(sx, sy); else ctx.moveTo(sx, sy); });
      const [ex, ey] = toScreen(p.x, p.z); ctx.lineTo(ex, ey); ctx.stroke(); ctx.globalAlpha = 1;
    }
    drawContacts(ctx, d, toScreen, rot, fs, w, h, null);
    // own aircraft
    const a = ui.north ? (hdg * Math.PI) / 180 : 0, L = fs * 1.1;
    ctx.save(); ctx.translate(cx, cy); ctx.rotate(a);
    ctx.strokeStyle = KIND.own || fg; ctx.fillStyle = KIND.own || fg; ctx.lineWidth = 2.5;
    ctx.beginPath(); ctx.moveTo(0, -L); ctx.lineTo(L * 0.6, L * 0.7); ctx.lineTo(0, L * 0.35); ctx.lineTo(-L * 0.6, L * 0.7); ctx.closePath(); ctx.fill();
    ctx.beginPath(); ctx.moveTo(0, -L); ctx.lineTo(0, -ring); ctx.globalAlpha = 0.35; ctx.stroke(); ctx.globalAlpha = 1;
    ctx.restore();
    // readouts
    ctx.font = `${fs}px ${FONT}`; ctx.fillStyle = fg; ctx.textBaseline = "top"; ctx.textAlign = "right";
    say(`GRID ${String(Math.round(p.x / 100)).padStart(3, "0")} ${String(Math.round(p.z / 100)).padStart(3, "0")}`, w - 6, 6);
    say(`HDG ${String(Math.round(((hdg % 360) + 360) % 360) % 360).padStart(3, "0")}   GS ${num(d.gs) === null ? "---" : Math.round(d.gs)}`, w - 6, 6 + fs * 1.3);
  }

  // ---------- RADAR: scope with range rings, heading-up unless N-UP (own choice, separate from NAV) ----------
  function drawRadar() {
    const g = fit($("radar")); if (!g) return;
    const { ctx, w, h, fg, dim, sym } = g;
    const d = snap.data, p = d.pos, fs = Math.round(Math.min(w, h) / 30 * sym);
    const km = RANGES[ui.rng] || 5, north = ui.rnorth;
    ctx.font = `${fs}px ${FONT}`; ctx.textBaseline = "top"; ctx.fillStyle = dim; ctx.textAlign = "left";
    ctx.fillText(`${north ? "N-UP" : "H-UP"}   RNG ${km} KM`, 6, 6);
    const cx = w / 2, cy = h / 2, ring = Math.min(w, h) / 2 - fs * 1.6, scale = ring / (km * 1000);
    const hdg = num(d.hdg) || 0, rot = north ? 0 : (-hdg * Math.PI) / 180, cr = Math.cos(rot), sr = Math.sin(rot);
    // rings, cross and compass ticks
    ctx.strokeStyle = dim; ctx.lineWidth = 1.5;
    for (const k of [1, 0.5]) { ctx.beginPath(); ctx.arc(cx, cy, ring * k, 0, Math.PI * 2); ctx.stroke(); }
    ctx.beginPath(); ctx.moveTo(cx - ring, cy); ctx.lineTo(cx + ring, cy); ctx.moveTo(cx, cy - ring); ctx.lineTo(cx, cy + ring);
    ctx.globalAlpha = 0.5; ctx.stroke(); ctx.globalAlpha = 1;
    ctx.fillStyle = dim; ctx.font = `${Math.round(fs * 0.8)}px ${FONT}`; ctx.textAlign = "left"; ctx.textBaseline = "bottom";
    for (const k of [1, 0.5]) ctx.fillText(String(km * k), cx + ring * k * 0.71 + 3, cy - ring * k * 0.71);
    ctx.font = `bold ${fs}px ${FONT}`; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillStyle = fg;
    for (let deg = 0; deg < 360; deg += 30) {
      const a = (deg * Math.PI) / 180 + rot, sx = Math.sin(a), sy = -Math.cos(a);
      ctx.strokeStyle = dim; ctx.beginPath(); ctx.moveTo(cx + sx * ring, cy + sy * ring); ctx.lineTo(cx + sx * (ring - fs * 0.6), cy + sy * (ring - fs * 0.6)); ctx.stroke();
      if (deg % 90 === 0) ctx.fillText({ 0: "N", 90: "E", 180: "S", 270: "W" }[deg], cx + sx * (ring + fs * 0.8), cy + sy * (ring + fs * 0.8));
    }
    if (!p || num(p.x) === null || num(p.z) === null) {
      ctx.fillStyle = dim; ctx.font = `bold ${Math.round(fs * 1.2)}px ${FONT}`; ctx.fillText("NO RADAR DATA", cx, cy + ring * 0.25);
      return;
    }
    const toScreen = (x, z) => { const dx = (x - p.x) * scale, dy = -(z - p.z) * scale; return [cx + dx * cr - dy * sr, cy + dx * sr + dy * cr]; };
    drawContacts(ctx, d, toScreen, rot, fs, w, h, { cx, cy, ring });
    // own aircraft
    const a = north ? (hdg * Math.PI) / 180 : 0, L = fs * 1.1;
    ctx.save(); ctx.translate(cx, cy); ctx.rotate(a); ctx.fillStyle = KIND.own || fg;
    ctx.beginPath(); ctx.moveTo(0, -L); ctx.lineTo(L * 0.6, L * 0.7); ctx.lineTo(0, L * 0.35); ctx.lineTo(-L * 0.6, L * 0.7); ctx.closePath(); ctx.fill();
    ctx.restore();
    if (!north) {
      ctx.fillStyle = fg; ctx.font = `bold ${fs}px ${FONT}`; ctx.textAlign = "center"; ctx.textBaseline = "top";
      ctx.fillText(String(Math.round(((hdg % 360) + 360) % 360) % 360).padStart(3, "0"), cx, 6);
    }
  }

  // Radar contacts, same symbols as CB98 MFD. scope = {cx, cy, ring}: contacts beyond the ring are left off.
  function drawContacts(ctx, d, toScreen, rot, fs, w, h, scope) {
    const flashOn = Math.floor(performance.now() / 330) % 2 === 0, sz = fs * 0.6;
    for (const c of Array.isArray(d.contacts) ? d.contacts : []) {
      if (!c || num(c.x) === null || num(c.z) === null) continue;
      const [sx, sy] = toScreen(c.x, c.z);
      if (sx < -20 || sy < -20 || sx > w + 20 || sy > h + 20) continue;
      if (scope && Math.hypot(sx - scope.cx, sy - scope.cy) > scope.ring + 2) continue;
      const k = c.k | 0, mv = (c.vx || c.vz) ? Math.atan2(c.vx || 0, c.vz || 0) + rot : null;
      ctx.lineWidth = 2;
      if ([0, 1, 2, 11, 12, 13].includes(k)) {
        const col = [0, 11].includes(k) ? KIND.friend : [1, 12].includes(k) ? KIND.enemy : KIND.indfor;
        ctx.strokeStyle = col; ctx.fillStyle = col; ctx.beginPath();
        if (k <= 2) ctx.arc(sx, sy, sz, 0, Math.PI * 2); else { ctx.moveTo(sx, sy - sz); ctx.lineTo(sx + sz, sy + sz * 0.7); ctx.lineTo(sx - sz, sy + sz * 0.7); ctx.closePath(); }
        ctx.stroke();
        if (mv !== null) { ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(sx + Math.sin(mv) * sz * 2, sy - Math.cos(mv) * sz * 2); ctx.stroke(); }
        if (ui.lbl && num(c.y) !== null && num(d.alt) !== null) {
          ctx.font = `${Math.round(fs * 0.75)}px ${FONT}`; ctx.textAlign = "left"; ctx.textBaseline = "middle";
          const rel = Math.round((c.y * 3.28084 - d.alt) / 100); ctx.fillText((rel >= 0 ? "+" : "") + rel, sx + sz * 1.5, sy);
        }
      } else if ([3, 4, 5].includes(k)) {
        ctx.fillStyle = k === 5 ? KIND.outbound : k === 4 ? KIND.hostile : k === 3 && !flashOn ? "#700000" : KIND.missile;
        const a = mv === null ? 0 : mv; ctx.beginPath();
        ctx.moveTo(sx + Math.sin(a) * sz * 1.3, sy - Math.cos(a) * sz * 1.3);
        ctx.lineTo(sx + Math.sin(a + 2.5) * sz, sy - Math.cos(a + 2.5) * sz); ctx.lineTo(sx + Math.sin(a - 2.5) * sz, sy - Math.cos(a - 2.5) * sz);
        ctx.closePath(); ctx.fill();
      } else if ([6, 7, 8].includes(k)) {
        ctx.strokeStyle = k === 6 ? KIND.friend : k === 7 ? KIND.enemy : KIND.indfor; ctx.beginPath();
        ctx.moveTo(sx, sy - sz); ctx.lineTo(sx + sz, sy + sz * 0.8); ctx.lineTo(sx - sz, sy + sz * 0.8); ctx.closePath(); ctx.stroke();
      } else if ([9, 10].includes(k)) {
        ctx.strokeStyle = k === 9 ? KIND.friend : KIND.enemy; ctx.beginPath();
        ctx.moveTo(sx - sz, sy - sz); ctx.lineTo(sx + sz, sy + sz); ctx.moveTo(sx - sz, sy + sz); ctx.lineTo(sx + sz, sy - sz); ctx.stroke();
      } else if (k === 14) {
        ctx.strokeStyle = "#ffb000"; ctx.setLineDash([3, 2]); ctx.beginPath(); ctx.arc(sx, sy, sz * 1.3, 0, Math.PI * 2); ctx.stroke(); ctx.setLineDash([]);
      }
    }
  }

  // ---------- music ----------
  const pct = (v) => (typeof v === "number" ? v + "%" : "--");
  function labelsShown() { return !!(music && music.ok && (page === "mus" || music.labels === "all")); }
  function musicAction(n) {
    if (!music) return null;
    if (page === "mus" && MUS_PAGE_OSB[n]) return MUS_PAGE_OSB[n];
    if (labelsShown() && music.buttons && music.buttons[n]) return music.buttons[n].cmd;
    return null;
  }
  // a bezel with the DAY/NGT rocker mapped doesn't need the left-column BRT+/BRT- as well
  const hasRockers = () => !!(display && display.buttons && Object.values(display.buttons.map || {}).some((v) => v === 22 || v === 21));
  function labelFor(n) {
    if (n === 6) return music && music.source ? "MUS" : "";
    if (n === 19) return touchOn() ? "PANEL" : "";
    if (page === "pnl" && window.RMWSPanel && RMWSPanel.osbLabel(n)) return RMWSPanel.osbLabel(n);
    if ((n === 16 || n === 17) && hasRockers()) return "";
    if (music && page === "mus" && MUS_PAGE_OSB[n]) {
      return { 7: music.playing ? "PAUSE" : "PLAY", 8: "NEXT", 9: "PREV", 10: music.strip ? "TRK ON" : "TRK OFF",
               18: music.labels === "mus" ? "LBL MUS" : "LBL ALL" }[n];
    }
    if ((page === "nav" || page === "rdr") && NAV_PAGE_OSB[n]) {
      const north = page === "rdr" ? ui.rnorth : ui.north;
      if (page === "nav") return { 7: "ZOOM+", 8: "ZOOM−", 9: ui.lbl ? "LBL" : "NO LBL", 10: north ? "N-UP" : "H-UP" }[n];
      return { 7: "RNG+", 8: "RNG−", 9: ui.lbl ? "LBL" : "NO LBL", 10: north ? "N-UP" : "H-UP" }[n];
    }
    if (labelsShown() && music.buttons && music.buttons[n]) return music.buttons[n].label.replace("-", "−");
    return OSB_LABEL[n] || "";
  }
  function updateLabels() {
    for (let n = 1; n <= 20; n++) { const l = labelFor(n); if (osbEl[n].textContent !== l) osbEl[n].textContent = l; }
    for (const n of [7, 8, 9, 10]) osbEl[n].classList.toggle("active", page === "pnl" && !!window.RMWSPanel && RMWSPanel.isActiveOsb(n));
  }

  document.querySelectorAll("[data-mus]").forEach((el) => el.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    if (!music) return;
    fetch("/api/music", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cmd: el.dataset.mus }) }).catch(() => {});
  }));

  function renderMusicBar() {
    const strip = !!(music && music.ok && music.strip && page !== "mus" && music.spotify && music.track);
    const levels = labelsShown() && Object.keys(music.buttons || {}).length > 0;
    $("mus-bar").hidden = !(strip || levels);
    $("mus-strip").hidden = !strip;
    $("mus-lv").hidden = !levels;
    if (strip) {
      setText("mus-strip", (music.playing ? "▶  " : "II  ") + music.track);
      $("mus-strip").classList.toggle("paused", !music.playing);
    }
    if (levels) { setText("lv-pers", "PERS " + pct(music.personal)); setText("lv-strm", "STRM " + pct(music.stream)); }
  }

  function musicLevel(key, v) {
    setText("mus-" + key, pct(v));
    $("mus-" + key + "-fill").style.width = (typeof v === "number" ? Math.max(0, Math.min(100, v)) : 0) + "%";
  }

  function renderMusicPage() {
    let status = "PAUSED", cls = "dim";
    if (!music || !music.source) { status = "NO MUSIC SOURCE"; cls = "warn"; }
    else if (!music.ok) { status = music.managed ? "MUSIC HELPER STARTING" : "MUSIC HELPER NOT RUNNING"; cls = music.managed ? "warn" : "alert"; }
    else if (!music.spotify) { status = "SPOTIFY NOT RUNNING"; cls = "warn"; }
    else if (music.playing) { status = "PLAYING"; cls = ""; }
    setText("mus-status", status); $("mus-status").className = cls;
    setText("mus-play", music && music.playing ? "PAUSE" : "PLAY");
    const track = music && music.ok && music.spotify ? music.track || "" : "";
    const i = track.indexOf(" - ");
    setText("mus-song", i >= 0 ? track.slice(i + 3) : track);
    let sub = i >= 0 ? track.slice(0, i) : "";
    if (!music || !music.source) sub = "Set the music helper on the hub's setup page.";
    else if (!music.ok) sub = music.managed ? "The hub is starting the music helper..." : "Start the music helper on the hub PC.";
    setText("mus-artist", sub);
    musicLevel("pers", music && music.personal); musicLevel("strm", music && music.stream);
    setText("mus-set-labels", "LBL: VOLUME LABELS ON " + (music && music.labels === "mus" ? "MUS PAGE ONLY" : "EVERY PAGE"));
    setText("mus-set-strip", "TRK: TRACK STRIP ON OTHER PAGES " + (music && music.strip === false ? "OFF" : "ON"));
  }

  // ---------- page updates ----------
  function updateBars() {
    document.querySelectorAll(".bar").forEach((bar) => {
      const v = num(snap.data[bar.dataset.key]), max = parseFloat(bar.dataset.max);
      bar.querySelector("b").textContent = v === null ? "---" : Math.round(v);
      bar.querySelector(".fill").style.height = v === null ? "0%" : Math.max(0, Math.min(100, (v / max) * 100)) + "%";
      const warn = bar.dataset.warn && v !== null && v >= parseFloat(bar.dataset.warn);
      const low = bar.dataset.low && v !== null && v <= parseFloat(bar.dataset.low);
      bar.classList.toggle("warn", !!(warn || low));
    });
  }

  // DMG (page id "eng"): RMWS damage list, most damaged first; other games keep the engine bars.
  let dmgKey = "";
  function updateDmg() {
    const list = Array.isArray(snap.data.dmg) && snap.data.src === "RMWS" ? snap.data.dmg : null;
    $("dmg-table").hidden = !list; $("eng-bars").hidden = !!list;
    if (!list) { dmgKey = ""; updateBars(); return; }
    const key = JSON.stringify(list);
    if (key === dmgKey) return;
    dmgKey = key;
    const t = $("dmg-table"); t.innerHTML = "";
    const rows = list.filter((z) => Array.isArray(z) && z.length >= 2).sort((a, b) => a[1] - b[1]).slice(0, 12);
    if (!rows.length) { const tr = document.createElement("tr"), td = document.createElement("td"); td.textContent = "NO DAMAGE DATA"; tr.append(td); t.append(tr); return; }
    for (const [n, h] of rows) {
      const tr = document.createElement("tr"), a = document.createElement("td"), b = document.createElement("td");
      a.textContent = String(n).toUpperCase(); b.textContent = h <= 0 ? "DEST" : h + "%";
      tr.classList.toggle("warn", h < 67);
      tr.append(a, b); t.append(tr);
    }
  }

  let wpnKey = "";
  function updateWpn() {
    const w = snap.data.wpn, has = w && typeof w === "object" && Object.keys(w).length > 0;
    $("wpn-empty").hidden = has;
    const key = has ? JSON.stringify(w) : "";
    if (key === wpnKey) return;
    wpnKey = key;
    const t = $("wpn-table"); t.innerHTML = "";
    if (!has) return;
    for (const [k, v] of Object.entries(w)) {
      const tr = document.createElement("tr"), a = document.createElement("td"), b = document.createElement("td");
      a.textContent = String(k).toUpperCase(); b.textContent = String(v);
      tr.append(a, b); t.append(tr);
    }
  }

  function render() {
    const d = snap.data, age = linkAge(), ok = age !== null && age < LINK_TIMEOUT;
    $("link").textContent = ok ? "LINK" : "NO LINK"; $("link").className = ok ? "ok" : "nolink";
    updateLabels();
    $("pnl-chip").hidden = !touchOn();
    $("pnl-chip").textContent = page === "pnl" ? "MAP" : "PANEL";
    renderMusicBar();
    if (page === "mus") renderMusicPage();
    if (page === "ins") {
      setText("ias", fmt(d.ias, 0)); setText("gs", fmt(d.gs, 0));
      setText("alt", fmt(d.alt, 0)); setText("ralt", fmt(d.ralt, 0));
      setText("vs", num(d.vs) === null ? "---" : (d.vs > 0 ? "+" : "") + Math.round(d.vs));
    }
    if (page === "eng") updateDmg();
    $("standby").hidden = !(Array.isArray(snap.standby) && snap.standby.includes(displayId));
    if (page === "wpn") updateWpn();
    panelWaiting();
    if (page === "pnl" && window.RMWSPanel) {
      // the game switched the panels off for this screen (or stopped sending): back to the MAP page, and back to this
      // section when the panel returns (hub 2.7.1)
      if (!touchOn() && snap.packets > 0) { showPage("nav", false); wantPanel = RMWSPanel.section(); }
      else RMWSPanel.render(d.cockpit || null, ok, d);
    }
    if (page === "sys") {
      $("s-link").textContent = ok ? "LINK" : "NO LINK";
      $("s-src").textContent = d._source || "---";
      $("s-age").textContent = age === null ? "NEVER" : age.toFixed(1) + " S";
      $("s-rate").textContent = rate.toFixed(0) + " /S";
      $("s-up").textContent = Math.round(snap.uptime / 60) + " MIN";
      $("raw").textContent = JSON.stringify(d, (k, v) => (typeof v === "number" ? Math.round(v * 100) / 100 : v), 1);
    }
  }

  function tick() {
    const now = performance.now();
    if (now - lastRateT >= 1000) { rate = ((snap.packets - lastPk) * 1000) / (now - lastRateT); lastPk = snap.packets; lastRateT = now; }
    $("clock").textContent = new Date().toISOString().substr(11, 8) + "Z";
    sampleTrail();
    if (page === "nav") drawMap();
    if (page === "rdr") drawRadar();
    if (page === "ins") { drawAdi(); drawRose(); }
    render();
    requestAnimationFrame(tick);
  }

  // hub 2.6: when the player changes the External screens colours in game, this screen switches to GAME colours
  let lookSig = "";
  function followGameTheme() {
    const t = gameTheme(), sig = t ? JSON.stringify(t) : "";
    if (sig === lookSig) return;
    lookSig = sig;
    if (t && t.def === 0 && sig !== ui.gamesig) { setUi("gamesig", sig); setUi("col", 4); }
    applyLook();
  }

  // ---------- live data + events from the hub ----------
  function connect() {
    const es = new EventSource("/api/stream?d=" + encodeURIComponent(displayId));
    es.onopen = () => { $("offline").hidden = true; };
    es.onmessage = (ev) => {
      try {
        snap = JSON.parse(ev.data); music = snap.music || null; received = performance.now(); $("offline").hidden = true;
        if (typeof snap.version === "string") {
          if (hubVersion === null) hubVersion = snap.version;
          else if (snap.version !== hubVersion) { location.reload(); return; }   // updated hub: load its new pages
        }
        const nd = typeof snap.dim === "number" ? snap.dim : null;
        if (nd !== dim) { dim = nd; applyLook(); }
        followGameTheme();
      } catch (e) { /* ignore */ }
    };
    es.addEventListener("osb", (ev) => { try { const o = JSON.parse(ev.data); pressOsb(o.osb, !!o.physical); } catch (e) { /* ignore */ } });
    es.addEventListener("edges", (ev) => { try { showEdges(JSON.parse(ev.data)); } catch (e) { /* ignore */ } });
    es.addEventListener("reload", () => location.reload());
    // RMWS v0.14 "Remember last used screen panel? No": every screen back to NAV when a flight starts.
    es.addEventListener("page", (ev) => { try { const o = JSON.parse(ev.data); if (o.page) showPage(o.page, true); } catch (e) { /* ignore */ } });
    es.addEventListener("config", loadConfig);
    es.onerror = () => { $("offline").hidden = false; };
  }

  applyLook();
  if (window.RMWSPanel) { RMWSPanel.init($("pnl"), displayId); RMWSPanel.onSection = (s) => { if (ui.psec !== s) setUi("psec", s); }; }
  showPage("nav");
  loadUi().then(() => { applyLook(); loadConfig(); });
  connect();
  requestAnimationFrame(tick);
})();

// MFD Hub setup page
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const el = (tag, attrs, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === "class") e.className = v;
      else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
      else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? "" : v);
    }
    for (const kid of kids.flat()) if (kid !== null && kid !== undefined) e.append(kid.nodeType ? kid : String(kid));
    return e;
  };

  const TYPE_NAME = { premade: "Pre-made MFD", pi: "Raspberry Pi screen", mobile: "Phone / tablet" };
  const MODELS = {
    winwing: "WINWING MFD + USB display", moza: "MOZA (AMPCD / MGX1000)",
    cougar: "Thrustmaster Cougar MFD", generic: "Any monitor + any button box",
  };
  const MODEL_NOTE = {
    winwing: "Plug the bezel (USB-C at the side) and the USB 3.0 display into this PC. Install WINWING's DisplayLink driver so the display shows up as a monitor.",
    moza: "Connect the panel to this PC (DisplayLink display). The AMPCD's buttons are read straight from the panel (no MOZA software needed) and MOZA's numbering is filled in for you: left 1-5, bottom 6-10, right 15-11, top 20-16.",
    cougar: "Put the Cougar bezel over a small monitor connected to this PC. Its buttons are numbered 1-20 clockwise from top-left, so the standard layout is filled in for you.",
    generic: "Any monitor connected to this PC. Map a button box below, or leave buttons empty and use a touch screen or the mouse.",
  };
  // hub 2.7.1: the UH-1H PANEL sections too (shown once the game turns the touch panel on for that screen; MAP until then)
  const PAGES = { nav: "MAP", rdr: "RADAR", eng: "DMG", wpn: "WPN", ins: "INS", sys: "SYS", mus: "MUS",
                  "pnl-ovhd": "PANEL - OVHD", "pnl-ped": "PANEL - PED", "pnl-coll": "PANEL - COLL", "pnl-arm": "PANEL - ARM" };
  // Hub OSBs are numbered 1 top-left, clockwise. MOZA numbers its bezel differently: hub OSB = 21 - MOZA button.
  const standardMap = (model) => { const m = {}; for (let i = 1; i <= 20; i++) m[String(i)] = model === "moza" ? 21 - i : i; return m; };
  const HAS_STANDARD = ["cougar", "winwing", "moza"];

  let cfg = { callsign: "", open_premade_on_start: true, displays: [] };
  let info = { ips: [], windows: false, buttons: false, is_local: true, port: 8080 };
  let monitors = [], controllers = [];
  let wiz = null;                 // {id, mode: "detect"|"map", osb, prev: {key: [buttons]}}
  const cards = {};               // display id -> {root, live, wizBox, refresh()}

  const getJSON = (u) => fetch(u, { cache: "no-store" }).then((r) => r.json());
  const postJSON = (u, body) => fetch(u, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) })
    .then((r) => r.json().then((j) => { if (!r.ok || j.ok === false) throw new Error(j.error || r.statusText); return j; }));

  function msg(text, cls) { const m = $("save-msg"); m.textContent = text; m.className = cls || ""; }
  function changed() { msg("Unsaved changes", "dirty"); }

  // ---------------------------------------------------------------- load
  function load() {
    Promise.all([getJSON("/api/info"), getJSON("/api/config")]).then(([i, c]) => {
      info = i; cfg = c;
      $("hub-status").textContent = "hub " + i.version + " running"; $("hub-status").className = "ok";
      $("remote-warning").hidden = i.is_local;
      $("btn-save").disabled = !i.is_local; $("btn-launch").disabled = !i.is_local || !i.windows;
      $("hub-urls").innerHTML = "";
      for (const ip of i.ips.length ? i.ips : ["(no network found)"]) {
        $("hub-urls").append(el("code", {}, `http://${ip}:${i.port}/`), " ");
      }
      $("udp-in").textContent = `127.0.0.1:${i.udp_port}`;
      $("http-in").textContent = `http://127.0.0.1:${i.port}/api/data`;
      $("callsign").value = cfg.callsign || "";
      $("open-premade").checked = !!cfg.open_premade_on_start;
      cfg.music = cfg.music || { helper: "", autostart: true, status_file: "", port: 8097, labels: "all", strip: true };
      $("music-helper").value = cfg.music.helper || "";
      $("music-autostart").checked = cfg.music.autostart !== false;
      return i.windows ? getJSON("/api/monitors").then((m) => { monitors = m; }) : null;
    }).then(renderDisplays).catch(() => {
      $("hub-status").textContent = "hub not answering - is 'Start MFD Hub' running?"; $("hub-status").className = "bad";
      setTimeout(load, 3000);
    });
  }

  $("callsign").addEventListener("input", (e) => { cfg.callsign = e.target.value.toUpperCase(); changed(); });
  $("open-premade").addEventListener("change", (e) => { cfg.open_premade_on_start = e.target.checked; changed(); });
  $("music-helper").addEventListener("input", (e) => { cfg.music.helper = e.target.value.trim().replace(/^"|"$/g, ""); changed(); });
  $("music-autostart").addEventListener("change", (e) => { cfg.music.autostart = e.target.checked; changed(); });

  // ---------------------------------------------------------------- add / remove
  function newId(type) {
    const base = type === "pi" ? "pi" : type === "mobile" ? "phone" : "mfd";
    let n = 1; while (cfg.displays.some((d) => d.id === `${base}-${n}`)) n++;
    return `${base}-${n}`;
  }
  function defaultName(type) {
    const same = cfg.displays.filter((d) => d.type === type).length;
    if (type === "premade") return ["LEFT MFD", "RIGHT MFD", "CENTRE MFD"][same] || `MFD ${same + 1}`;
    if (type === "pi") return `PI SCREEN ${same + 1}`;
    return same ? `PHONE ${same + 1}` : "PHONE";
  }
  document.querySelectorAll("[data-add]").forEach((b) => b.addEventListener("click", () => {
    const type = b.dataset.add;
    const d = { id: newId(type), name: defaultName(type), type, start_page: "nav" };
    if (type === "pi") d.screen = 1;
    if (type === "premade") {
      d.model = "winwing"; d.launch = "kiosk";
      d.monitor = (monitors.find((m) => !m.primary) || monitors[0] || {}).device || "";
      d.buttons = { device: "", map: {} };
    }
    cfg.displays.push(d); changed(); renderDisplays();
    cards[d.id] && cards[d.id].root.scrollIntoView({ behavior: "smooth", block: "center" });
  }));

  // ---------------------------------------------------------------- cards
  function renderDisplays() {
    const box = $("displays"); box.innerHTML = "";
    for (const k of Object.keys(cards)) delete cards[k];
    for (const d of cfg.displays) box.append(card(d));
    $("no-displays").hidden = cfg.displays.length > 0;
  }

  function field(label, input) { return el("label", {}, label, input); }
  function select(options, value, onchange) {
    const s = el("select", { onchange: (e) => onchange(e.target.value) });
    for (const [v, t] of Object.entries(options)) s.append(el("option", { value: v, selected: String(v) === String(value) }, t));
    return s;
  }

  function card(d) {
    const root = el("div", { class: "disp" });
    const head = el("div", { class: "disp-head" },
      el("span", { class: "type" }, TYPE_NAME[d.type]),
      el("span", { class: "id" }, "id: " + d.id),
      el("span", { class: "grow" }),
      el("a", { href: "/?d=" + encodeURIComponent(d.id), target: "_blank" }, el("button", { class: "small", type: "button" }, "Preview")),
      el("button", { class: "small danger", type: "button", onclick: () => {
        if (!confirm(`Remove ${d.name}?`)) return;
        cfg.displays = cfg.displays.filter((x) => x !== d); if (wiz && wiz.id === d.id) wiz = null;
        changed(); renderDisplays();
      } }, "Remove"));

    const name = el("input", { value: d.name, maxlength: 24, oninput: (e) => { d.name = e.target.value.toUpperCase(); changed(); } });
    const fields = el("div", { class: "fields" },
      field("Name", name),
      field("Starts on page", select(PAGES, d.start_page, (v) => { d.start_page = v; changed(); })));
    root.append(head, fields);
    const c = { root };
    cards[d.id] = c;

    if (d.type === "pi") {
      fields.append(field("Screen on that Pi", select({ 1: "Main screen", 2: "Second screen" }, d.screen || 1, (v) => { d.screen = Number(v); changed(); })));
      root.append(el("div", { class: "note" },
        "Save, then on this PC run ", el("b", {}, "Add Pi Display.bat"), " and pick this screen. ",
        "For another Pi, add another Raspberry Pi screen and run it again for that Pi."));
    }

    if (d.type === "mobile") {
      const links = info.ips.map((ip) => { const u = `http://${ip}:${info.port}/?d=${encodeURIComponent(d.id)}`; return el("div", {}, el("a", { href: u, target: "_blank" }, u)); });
      root.append(el("div", { class: "note" },
        "Save, then on the phone/tablet (same Wi-Fi as this PC) open:", ...links,
        el("small", {}, "Tap the screen once for full screen. Use the browser's \"Add to Home screen\" for an app-style icon, and set the device's screen timeout to stay on while flying.")));
    }

    if (d.type === "premade") buildPremade(d, root, fields, c);
    return root;
  }

  function buildPremade(d, root, fields, c) {
    d.buttons = d.buttons || { device: "", map: {} };
    if (!info.windows) {
      root.append(el("div", { class: "note" }, "Pre-made MFDs need the hub running on the Windows PC they're plugged into."));
    }
    fields.append(field("Model", select(MODELS, d.model, (v) => {
      d.model = v;
      if (HAS_STANDARD.includes(v) && !Object.keys(d.buttons.map).length) d.buttons.map = standardMap(v);
      changed(); c.refresh(); noteEl.textContent = MODEL_NOTE[v];
    })));
    const monOpts = {};
    for (const m of monitors) monOpts[m.device] = `Monitor ${m.number}: ${m.w}x${m.h}${m.primary ? " (main)" : ""}`;
    if (!monitors.length) monOpts[""] = info.windows ? "No monitors found" : "Windows only";
    if (d.monitor && !monOpts[d.monitor]) monOpts[d.monitor] = "Not connected: " + d.monitor;
    fields.append(field("Show on", select(monOpts, d.monitor, (v) => { d.monitor = v; changed(); })));
    fields.append(field("Window", select({ kiosk: "Full screen (kiosk)", app: "Full screen (app window)" }, d.launch, (v) => { d.launch = v; changed(); })));
    d.margin = d.margin || { left: 0, top: 0, right: 0, bottom: 0 };
    const marginBox = el("span", { class: "margins" });
    for (const side of ["left", "top", "right", "bottom"]) {
      marginBox.append(el("label", { class: "mini" }, side[0].toUpperCase(),
        el("input", { type: "number", min: 0, max: 200, step: 2, value: d.margin[side] || 0,
                      oninput: (e) => { d.margin[side] = Math.max(0, Math.min(200, parseInt(e.target.value || "0", 10))); changed(); } })));
    }
    fields.append(field("Edge margin (px)", marginBox));
    const noteEl = el("div", { class: "note" }, MODEL_NOTE[d.model]);
    root.append(noteEl);
    root.append(el("div", { class: "fields", style: "margin-top:10px" },
      el("button", { type: "button", class: "small", disabled: !info.windows || !info.is_local, onclick: () => postJSON("/api/identify").then(() => msg("Each monitor shows its number for a few seconds.", "ok")).catch((e) => msg(e.message, "bad")) }, "Identify monitors"),
      el("button", { type: "button", class: "small", disabled: !info.windows || !info.is_local, onclick: () => postJSON("/api/launch?d=" + encodeURIComponent(d.id)).then(showResults).catch((e) => msg("Save first: " + e.message, "bad")) }, "Open this screen"),
      el("button", { type: "button", class: "small", disabled: !info.is_local, onclick: () => postJSON("/api/edges", { d: d.id, seconds: 20, margin: d.margin }).then(() => msg("A red frame shows on that MFD for 20 s: change the margins until it is fully visible on every side, then Save.", "ok")).catch((e) => msg(e.message, "bad")) }, "Show edges")));

    // ---- buttons ----
    root.append(el("div", { class: "subhead" }, "Bezel buttons"));
    if (!info.buttons) {
      root.append(el("p", { class: "muted" }, "Button reading needs the hub on Windows. On-screen touch / mouse still works."));
      c.refresh = () => {};
      return;
    }
    const devSel = el("select", { onchange: (e) => { d.buttons.device = e.target.value; changed(); } });
    d.dimmer = d.dimmer || { device: "", axis: "" };
    const dimSel = el("select", { onchange: (e) => { const [dev, ax] = e.target.value.split("|"); d.dimmer = { device: dev || "", axis: ax || "" }; changed(); } });
    const dimLive = el("span", { class: "muted" });
    const live = el("div", { class: "live" }, " ");
    const mapInfo = el("span", { class: "muted" });
    const wizBox = el("div");
    root.append(el("div", { class: "fields" },
      field("Controller", devSel),
      el("button", { type: "button", class: "small", onclick: () => startWizard(d, "detect") }, "Detect: press a button on this MFD"),
      el("button", { type: "button", class: "small", onclick: () => startWizard(d, "map") }, "Map buttons (OSB 1-20)"),
      el("button", { type: "button", class: "small", onclick: () => { d.buttons.map = standardMap(d.model); changed(); c.refresh(); } }, d.model === "moza" ? "Use MOZA numbering" : "Use standard 1-20"),
      el("button", { type: "button", class: "small danger", onclick: () => { d.buttons.map = {}; d.buttons.device = ""; changed(); c.refresh(); } }, "Clear")),
      el("div", { style: "margin-top:8px" }, live, mapInfo), wizBox,
      el("div", { class: "fields", style: "margin-top:10px" },
        field("Brightness / on-off knob", dimSel), dimLive,
        el("span", { class: "muted" }, " Turned fully down = screen off. MOZA: the OFF/BRT knob is RX.")));

    c.live = live; c.wizBox = wizBox; c.dimLive = dimLive;
    c.refresh = () => {
      devSel.innerHTML = "";
      devSel.append(el("option", { value: "" }, "(none - touch/mouse only)"));
      const keys = new Set();
      for (const j of controllers) { keys.add(j.key); devSel.append(el("option", { value: j.key, selected: j.key === d.buttons.device }, `${j.name} (${j.key}, ${j.buttons} buttons)`)); }
      if (d.buttons.device && !keys.has(d.buttons.device)) devSel.append(el("option", { value: d.buttons.device, selected: true }, `Not connected: ${d.buttons.device}`));
      const osbs = new Set(Object.values(d.buttons.map).filter((v) => v <= 20));
      mapInfo.textContent = ` Mapped: ${osbs.size} of 20 OSBs` + (Object.values(d.buttons.map).some((v) => v > 20) ? " + rockers." : ".");
      const want = d.dimmer.device && d.dimmer.axis ? d.dimmer.device + "|" + d.dimmer.axis : "";
      dimSel.innerHTML = ""; dimSel.append(el("option", { value: "" }, "(none)"));
      let found = !want;
      for (const j of controllers) {
        for (const ax of j.axes || []) {
          const v = j.key + "|" + ax; found = found || v === want;
          dimSel.append(el("option", { value: v, selected: v === want }, `${j.name}: ${ax.toUpperCase()}`));
        }
      }
      if (!found) dimSel.append(el("option", { value: want, selected: true }, `Not connected: ${d.dimmer.device} ${d.dimmer.axis.toUpperCase()}`));
      const jd = controllers.find((j) => j.key === d.dimmer.device);
      const val = jd && jd.axis_values ? jd.axis_values[d.dimmer.axis] : undefined;
      dimLive.textContent = typeof val === "number" ? ` now ${Math.round(val * 100)}%` + (val <= 0.02 ? " (off)" : "") : "";
      renderWizard(d, c);
    };
    c.refresh();
  }

  // ---------------------------------------------------------------- wizard
  function startWizard(d, mode) {
    if (mode === "map" && !d.buttons.device) { msg("Pick or detect the controller first.", "bad"); return; }
    const prev = {}; for (const j of controllers) prev[j.key] = j.pressed;
    wiz = { id: d.id, mode, osb: 1, prev, last: "" };
    if (mode === "map") d.buttons.map = {};
    for (const c of Object.values(cards)) c.refresh && c.refresh();
  }

  function miniMfd(map, now) {
    const pos = {};
    [1, 2, 3, 4, 5].forEach((n, i) => { pos[n] = [i + 2, 1]; });
    [6, 7, 8, 9, 10].forEach((n, i) => { pos[n] = [7, i + 2]; });
    [11, 12, 13, 14, 15].forEach((n, i) => { pos[n] = [6 - i, 7]; });
    [16, 17, 18, 19, 20].forEach((n, i) => { pos[n] = [1, 6 - i]; });
    const mapped = new Set(Object.values(map));
    const g = el("div", { class: "mini" });
    for (let n = 1; n <= 20; n++) {
      const [x, y] = pos[n];
      g.append(el("div", { class: "c" + (mapped.has(n) ? " mapped" : "") + (n === now ? " now" : ""), style: `grid-column:${x};grid-row:${y}` }, n));
    }
    g.append(el("div", { class: "screen" }, "OSB 1 = top-left, then clockwise"));
    return g;
  }

  function renderWizard(d, c) {
    if (!c.wizBox) return;
    c.wizBox.innerHTML = "";
    if (!wiz || wiz.id !== d.id) { c.wizBox.append(el("div", { class: "wizard" }, miniMfd(d.buttons.map, 0))); return; }
    let text;
    if (wiz.mode === "detect") text = el("div", { class: "wiz-text" }, el("b", {}, "Press any button on this MFD's bezel"), el("p", {}, "The controller it belongs to will be selected."));
    else text = el("div", { class: "wiz-text" },
      el("b", {}, `Press the button for OSB ${wiz.osb}`),
      el("p", {}, "Highlighted on the left. Press each button once, in order."),
      el("button", { type: "button", class: "small", onclick: () => { wiz.osb++; if (wiz.osb > 20) endWizard(); for (const k of Object.values(cards)) k.refresh && k.refresh(); } }, "Skip this OSB"), " ",
      el("button", { type: "button", class: "small", onclick: endWizard }, "Done"));
    c.wizBox.append(el("div", { class: "wizard" }, miniMfd(d.buttons.map, wiz.mode === "map" ? wiz.osb : 0), text));
  }

  function endWizard() { wiz = null; changed(); for (const c of Object.values(cards)) c.refresh && c.refresh(); }

  let ctlSig = "";
  function handleControllers(list) {
    controllers = list;
    // a controller (or one of its axes) came or went: rebuild the pickers
    const sig = list.map((j) => j.key + ":" + (j.axes || []).join(",")).join(";");
    if (sig !== ctlSig) { ctlSig = sig; for (const c of Object.values(cards)) c.refresh && c.refresh(); }
    for (const d of cfg.displays) {
      const c = cards[d.id];
      if (!c || !c.dimLive || !d.dimmer) continue;
      const jd = list.find((j) => j.key === d.dimmer.device);
      const val = jd && jd.axis_values ? jd.axis_values[d.dimmer.axis] : undefined;
      c.dimLive.textContent = typeof val === "number" ? ` now ${Math.round(val * 100)}%` + (val <= 0.02 ? " (off)" : "") : "";
    }
    const byKey = {}; for (const j of list) byKey[j.key] = j;
    for (const d of cfg.displays) {
      const c = cards[d.id];
      if (!c || !c.live) continue;
      const j = byKey[d.buttons.device];
      if (!j) { c.live.textContent = d.buttons.device ? "Controller not connected." : " "; continue; }
      const osbs = j.pressed.map((b) => d.buttons.map[String(b)] ? `${b}→OSB ${d.buttons.map[String(b)]}` : `${b}`);
      c.live.innerHTML = ""; c.live.append("Held now: ", el("b", {}, osbs.length ? osbs.join(", ") : "none"));
    }
    if (!wiz) return;
    const d = cfg.displays.find((x) => x.id === wiz.id);
    if (!d) { wiz = null; return; }
    for (const j of list) {
      const before = new Set(wiz.prev[j.key] || []);
      const rising = j.pressed.filter((b) => !before.has(b));
      wiz.prev[j.key] = j.pressed;
      if (!rising.length) continue;
      if (wiz.mode === "detect") {
        d.buttons.device = j.key;
        if (!Object.keys(d.buttons.map).length && HAS_STANDARD.includes(d.model)) d.buttons.map = standardMap(d.model);
        endWizard(); msg(`Detected: ${j.name} - press Save.`, "dirty"); return;
      }
      if (wiz.mode === "map" && j.key === d.buttons.device) {
        const b = String(rising[0]);
        for (const [k, v] of Object.entries(d.buttons.map)) if (v === wiz.osb || k === b) delete d.buttons.map[k];
        d.buttons.map[b] = wiz.osb;
        wiz.osb++;
        if (wiz.osb > 20) { endWizard(); msg("All 20 OSBs mapped - press Save.", "dirty"); return; }
        cards[d.id].refresh();
      }
    }
  }

  function pollControllers() {
    const needed = info.buttons && cfg.displays.some((d) => d.type === "premade");
    const p = needed ? getJSON("/api/controllers").then(handleControllers).catch(() => {}) : Promise.resolve();
    p.then(() => setTimeout(pollControllers, wiz ? 60 : 200));
  }

  // ---------------------------------------------------------------- save / launch
  function showResults(r) {
    const lines = (r.results || []).map((x) => x.msg);
    msg(lines.join("  |  ") || "Done.", (r.results || []).every((x) => x.ok) ? "ok" : "bad");
  }
  $("btn-save").addEventListener("click", () => {
    postJSON("/api/config", cfg).then((r) => {
      cfg = r.config; renderDisplays(); msg("Saved. Every MFD screen updates now.", "ok");
    }).catch((e) => msg("Not saved: " + e.message, "bad"));
  });
  $("btn-launch").addEventListener("click", () => {
    postJSON("/api/launch").then(showResults).catch((e) => msg(e.message, "bad"));
  });
  window.addEventListener("beforeunload", (e) => { if ($("save-msg").classList.contains("dirty")) { e.preventDefault(); e.returnValue = ""; } });

  load();
  pollControllers();
})();

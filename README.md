# MFD Hub

Extra MFD screens for **Arma Reforger** with the **Radar and Missile Warning System (RMWS)** mod.

The hub runs on your Windows gaming PC. RMWS sends it live data, and it shows the MFD pages on any mix of:

- **Phones and tablets**: any browser on your home Wi-Fi
- **Raspberry Pi screens**: a Pi 4 or Pi 5 touchscreen, a second screen on the same Pi, or more Pis
- **Pre-made MFDs**: WINWING MFD, MOZA AMPCD / MGX1000, Thrustmaster Cougar MFD, or any monitor with a button box

Pages: **MAP** (the game's own map), **RADAR**, **DMG** (part health), **WPN** (weapons and ammo), **INS** (flight data and false horizon).
Every screen has 20 buttons around the edge (touch, or a real MFD bezel).

RMWS on the Workshop: https://reforger.armaplatform.com/workshop/6B3E91C4D7A25F08

---

## What you need

- Windows 10 or 11 PC with Arma Reforger and RMWS
- Python 3.8 or newer (the setup installs it for you if it's missing)
- Your screens on the same home network as the PC (or plugged into the PC)

Once installed, the hub doesn't use the internet and needs no account. Game data stays on your own network.

---

## 1. Install (one file, does everything)

1. Click **[Install MFD Hub.bat](Install%20MFD%20Hub.bat)** above, then the **Download raw file** button (the down-arrow, top right of the file).
2. Double-click the downloaded file.
   If your browser warns about the download, choose **Keep**. If Windows says "Windows protected your PC", click **More info** > **Run anyway**.
3. Follow the window. It:
   - downloads the MFD Hub into `Documents\MFD-Hub`
   - installs Python if you don't have it (free, needed to run the hub)
   - asks Windows to let phones and Pis on your network connect: click **Yes**
   - adds an **MFD Hub** shortcut on your desktop and an **MFD Hub** folder in the Start menu
   - asks whether to start the hub with Windows (press Enter for yes)
   - starts the hub and opens the setup page: http://localhost:8080/setup

**To update:** Start menu > MFD Hub > **Update MFD Hub** (or run the file again). Your screens and settings are kept.

Your network must be set to **Private** in Windows, or phones and Pis can't connect. The installer tells you if it isn't.

<details><summary>Manual install instead</summary>

**Code > Download ZIP** at the top of this page, extract it anywhere, then double-click **`Setup MFD Hub.bat`**.
If Windows blocks the scripts: right-click the ZIP > **Properties** > tick **Unblock** > OK, then extract again.
</details>

## 2. Every day

Double-click **MFD Hub** on your desktop (or let it start with Windows). It runs in a minimised window; close that window to stop it.

## 3. Add your screens (setup page)

**Phone / tablet**
1. Add "Phone / tablet" and Save.
2. Open the address it shows in the phone's browser (same Wi-Fi).
3. Tap once for full screen. Set the phone's screen timeout so it stays on.

**Pre-made MFD or monitor**
1. Plug its display and its button bezel into the PC. WINWING / MOZA displays need their DisplayLink driver.
2. Add "Pre-made MFD", pick the model and the monitor ("Identify monitors" shows the numbers).
3. Buttons: **Detect**, then press any bezel button. Use **Map buttons** for anything else.
4. Save, then **Open pre-made screens**. The hub opens them each time it starts.

**Raspberry Pi**
1. Add one "Raspberry Pi screen" per screen and Save.
2. Flash **Raspberry Pi OS (64-bit) with desktop** using Raspberry Pi Imager. In its settings set a hostname, username and password, and turn **SSH on**.
3. Start the Pi on its own power supply and wait for the desktop.
4. On the PC (hub running): double-click **`Add Pi Display.bat`**, give the Pi's name or IP and username, and pick its screen(s). The Pi reboots straight into the MFD.

## 4. In game

Settings > **Radar & MWS** tab (after the game's own tabs; press Q / E if you can't see it):

| Setting | Set to |
|---|---|
| Show radar and MFD on | **External screens** |
| External screens | how many of the hub's screens you use (names appear once the hub answers) |
| Hub address (blank on PC) | leave **blank** |

While the hub answers, the radar and MFD leave your HUD; the missile warning line stays on screen.
If the hub stops answering for 3 seconds, they come back on the HUD.

---

## Map pictures

The MAP page can show the game's own map under your aircraft. The game can't send its map, so it is captured once per map:

1. Fly or stand on that map, with the game as the active window.
2. Type in chat: **`!RMWS mapcapture`** (larger maps take about 25 seconds).
3. The hub builds the picture from `Documents\My Games\ArmaReforger\profile\RMWS\mapcapture` when it starts, or as soon as you fly on that map.

Without a picture, MAP shows a grid.

## Colours

Colours changed in game (Settings > Radar & MWS > Colours, External screens) are sent to the hub.
The colour button (COL / CONT) gets a fifth set, **GAME**, which draws with your in-game colours. A screen switches to it by itself when you change them.

## UH-1H touch panel

With the **CHATTERBOX 9-8 UH-1H Overhaul**, a touch screen can show the UH-1H's overhead console, pedestal, throttle and armament. Flip a switch on the screen and it moves in the helicopter.
In game: Settings > Radar & MWS > **UH-1H touch panel**: All screens (the default), one screen, or Off. Those screens get a **PANEL** page with **OVHD**, **PED**, **COLL** and **ARM** (buttons 7-10, or the tabs).
The PANEL page only appears on servers that run the UH-1H Overhaul. The game checks this on your own PC; nothing extra is sent to the server.
A screen can start on a PANEL section: on the setup page, set **Starts on page** to PANEL - OVHD, PED, COLL or ARM. It shows MAP until the game turns the panel on, then opens that section by itself.

## Pi remote control

**`MFD Remote.bat`**: view a Pi's screen (VNC, needs TigerVNC Viewer), open a command window on it, reload screens, restart, reboot or shut down a Pi.
On the Pi itself, type `mfd` for its commands (status, reload, restart, set-hub ...).

---

## Troubleshooting

| Problem | Fix |
|---|---|
| Screen says WAITING FOR MFD HUB | Start the hub. Check the PC's network is **Private**. |
| The game's radar stays on the HUD | Check "Show radar and MFD on" = External screens and the hub window is open. |
| A Pi can't find the hub after the PC's IP changed | On the Pi: `mfd set-hub <PC IP>`. Tip: reserve the PC's IP in your router. |
| Pre-made MFD opens on the wrong monitor | Setup page: pick the monitor again. |
| Bezel buttons do nothing | Setup page: "Held now" shows what the hub sees; map the buttons again. |
| MAP shows a grid | Capture that map once: `!RMWS mapcapture`. |

**Xbox / PlayStation:** RMWS has the same settings on console (type the PC's IP and `:8080` as the hub address), but whether a console can reach a PC on your home network is untested.

---

Made by CHATTERBOX 9-8, with Claude (Anthropic).

**Licence:** free to use, change and build on. Credit CHATTERBOX 9-8 and Claude (Anthropic) with a link back here, don't claim it as your own work, and keep it free. See [LICENSE](LICENSE). Questions: [Discord](https://discord.gg/sdQYmhNSUz).

This project is not affiliated with or authorized by Bohemia Interactive a.s. Arma Reforger and Bohemia Interactive are trademarks of Bohemia Interactive a.s.

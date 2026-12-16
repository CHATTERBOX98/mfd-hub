#!/usr/bin/env bash
# =====================================================================
#  pi-vnc-setup.sh  -  Remote desktop (VNC) for the MFD Raspberry Pi
#
#  Shares the Pi's REAL desktop (what is on its screen) to TigerVNC
#  Viewer on the PC, and makes it start automatically on every boot.
#
#  Two ways to run it:
#   A) Automatic: put it on the SD card with "Prepare SD card.bat" on
#      the PC. The Pi runs it by itself on the next boot, then reboots.
#      Log: pi-vnc-setup.log on the SD card's boot partition.
#   B) By hand on the Pi:  bash pi-vnc-setup.sh   (safe to re-run)
#
#  Wayland desktop (Raspberry Pi OS default) -> wayvnc (Pi's own server)
#  X11 desktop                               -> TigerVNC x0vncserver
# =====================================================================
set -euo pipefail

# ---- Settings -------------------------------------------------------
AUTOLOGIN=yes   # yes = Pi boots straight to the desktop. Needed so VNC
                #       has a desktop to show after a reboot with nobody
                #       logging in at the Pi. no = leave login as it is.
REBOOT="${PI_VNC_REBOOT:-ask}"   # by hand: ask | yes | no.  Automatic mode always reboots once.
VNC_PORT=5900   # used by the X11 path; wayvnc uses its own config (5900)
VNC_USER=""     # leave blank to use the normal Pi user (uid 1000)
# ---------------------------------------------------------------------

UNATTENDED="${PI_VNC_UNATTENDED:-0}"     # set to 1 by the boot-time service
BOOT_DIR=/boot/firmware; [[ -d $BOOT_DIR ]] || BOOT_DIR=/boot
export DEBIAN_FRONTEND=noninteractive

# Re-launch with root rights if needed (keeps track of who ran it).
if [[ $EUID -ne 0 ]]; then
  exec sudo bash "$(readlink -f "$0")" "$@"
fi

say()  { printf '\n[+] %s\n' "$*"; }
warn() { printf '\n[!] %s\n' "$*"; }
die()  { printf '\n[X] %s\n' "$*" >&2; exit 1; }
unit_exists() { systemctl cat "$1" >/dev/null 2>&1; }

# apt with retries: at boot the network can take a while to come up.
apt_install() {
  local i
  for i in 1 2 3 4 5 6 7 8 9 10; do
    if apt-get update && apt-get install -y "$@"; then return 0; fi
    warn "apt failed (attempt $i/10) - network may not be up yet. Retrying in 30 s."
    sleep 30
  done
  return 1
}

echo "=== pi-vnc-setup $(date '+%F %T') (unattended=$UNATTENDED) ==="

# ---- Who is the desktop user? ---------------------------------------
DESK_USER="${VNC_USER:-${SUDO_USER:-}}"
if [[ -z $DESK_USER || $DESK_USER == root ]]; then
  DESK_USER="$(getent passwd 1000 | cut -d: -f1 || true)"
fi
[[ -n $DESK_USER ]] || die "Could not work out the desktop user. Set VNC_USER at the top of the script."
DESK_HOME="$(getent passwd "$DESK_USER" | cut -d: -f6)"

# ---- Is there a desktop at all? -------------------------------------
if [[ ! -x /usr/sbin/lightdm ]]; then
  die "No desktop (lightdm) found - this looks like Raspberry Pi OS Lite, so there is no desktop to view. Use the 'Raspberry Pi OS (with desktop)' image."
fi

# ---- Wayland or X11? ------------------------------------------------
# The configured session (what the next boot will use) wins; otherwise
# look at what is running now; otherwise assume the default (Wayland).
SESSION="$(grep -hsE '^[[:space:]]*(autologin-session|user-session)[[:space:]]*=' \
            /etc/lightdm/lightdm.conf /etc/lightdm/lightdm.conf.d/*.conf 2>/dev/null \
            | tail -n1 | cut -d= -f2 | tr -d '[:space:]')" || true

case "$SESSION" in
  *labwc*|*wayfire*)        MODE=wayland ;;
  *-x|*openbox*|LXDE-pi)    MODE=x11 ;;
  *)
    if   pgrep -x labwc >/dev/null || pgrep -x wayfire >/dev/null; then MODE=wayland
    elif pgrep -x Xorg  >/dev/null;                                    then MODE=x11
    else MODE=wayland
    fi ;;
esac

# ---- Wayland: wayvnc ------------------------------------------------
setup_wayvnc() {
  say "Desktop: Wayland (${SESSION:-default}). Using wayvnc, Raspberry Pi's own VNC server."
  if [[ $SESSION == *wayfire* ]]; then
    warn "Old 'wayfire' desktop detected. If VNC fails, run: sudo apt full-upgrade, then sudo raspi-config > Advanced Options > Wayland > Labwc, reboot, and re-run this script."
  fi

  dpkg -s wayvnc >/dev/null 2>&1 || apt_install wayvnc || die "Could not install wayvnc (no network?)."

  # Clear anything that would fight for the VNC port.
  rm -f /etc/xdg/autostart/wayvnc.desktop "$DESK_HOME/.config/autostart/x0vncserver.desktop"
  if unit_exists vncserver-x11-serviced.service; then
    systemctl disable vncserver-x11-serviced.service || true
    [[ $UNATTENDED == 1 ]] || systemctl stop vncserver-x11-serviced.service || true
  fi

  unit_exists wayvnc.service || die "wayvnc.service not found after install. Run: sudo apt full-upgrade, reboot, then re-run this script."

  # If the service has no auto-restart, add one so a crash recovers itself.
  if [[ "$(systemctl show -p Restart --value wayvnc.service)" == no &&
        "$(systemctl show -p Type --value wayvnc.service)" != oneshot ]]; then
    mkdir -p /etc/systemd/system/wayvnc.service.d
    printf '[Service]\nRestart=on-failure\nRestartSec=5\n' \
      > /etc/systemd/system/wayvnc.service.d/10-restart.conf
    systemctl daemon-reload
  fi

  systemctl enable wayvnc.service
  # At boot the reboot below starts it; by hand, start it now.
  if [[ $UNATTENDED != 1 ]]; then
    systemctl restart wayvnc.service || warn "wayvnc will start once the desktop is running (after a reboot)."
  fi

  AUTH_NOTE="your Pi username and password (${DESK_USER}). Needs TigerVNC Viewer 1.13 or newer."
}

# ---- X11: TigerVNC x0vncserver --------------------------------------
setup_x0vnc() {
  say "Desktop: X11 (${SESSION:-detected}). Using TigerVNC x0vncserver to share the real screen."

  command -v x0vncserver >/dev/null || apt_install tigervnc-scraping-server \
    || die "Could not install tigervnc-scraping-server (no network?)."
  command -v vncpasswd >/dev/null || apt_install tigervnc-tools \
    || apt_install tigervnc-common || die "Could not install vncpasswd."

  # Clear anything that would fight for the VNC port.
  local u
  for u in vncserver-x11-serviced.service wayvnc.service; do
    if unit_exists "$u"; then
      systemctl disable "$u" || true
      [[ $UNATTENDED == 1 ]] || systemctl stop "$u" || true
    fi
  done

  # VNC password (separate from the Pi login, max 8 characters).
  local passfile="$DESK_HOME/.vnc/passwd" pwfile="$BOOT_DIR/vnc-password.txt"
  install -d -m 700 -o "$DESK_USER" -g "$DESK_USER" "$DESK_HOME/.vnc"
  if [[ ! -s $passfile ]]; then
    if [[ -s $pwfile ]]; then
      say "Using the VNC password from vnc-password.txt (file deleted afterwards)."
      head -n1 "$pwfile" | tr -d '\r\n' | vncpasswd -f > "$passfile"
      rm -f "$pwfile"
    elif [[ -t 0 ]]; then
      say "Set the VNC password (max 8 characters). Answer 'n' to the view-only question."
      vncpasswd "$passfile"
    else
      die "X11 desktop needs a VNC password. Put it (max 8 characters) in vnc-password.txt on the SD card's boot partition and boot again."
    fi
    chown "$DESK_USER:$DESK_USER" "$passfile"
    chmod 600 "$passfile"
  fi

  # Start with the desktop on every login; restart if it ever exits.
  local autostart="$DESK_HOME/.config/autostart"
  install -d -o "$DESK_USER" -g "$DESK_USER" "$DESK_HOME/.config" "$autostart"
  cat > "$autostart/x0vncserver.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=VNC screen share (TigerVNC x0vncserver)
Exec=sh -c 'sleep 3; while true; do x0vncserver -display "\$DISPLAY" -rfbport ${VNC_PORT} -rfbauth ${passfile}; sleep 5; done'
X-GNOME-Autostart-enabled=true
EOF
  chown "$DESK_USER:$DESK_USER" "$autostart/x0vncserver.desktop"

  AUTH_NOTE="the VNC password you set (not your Pi login)."
}

if [[ $MODE == wayland ]]; then setup_wayvnc; else setup_x0vnc; fi

# ---- Firewall (only if ufw is installed and on) ---------------------
if command -v ufw >/dev/null && ufw status | grep -q 'Status: active'; then
  ufw allow "${VNC_PORT}/tcp"
fi

# ---- Boot straight to the desktop -----------------------------------
if [[ $AUTOLOGIN == yes ]]; then
  if command -v raspi-config >/dev/null; then
    say "Setting the Pi to boot to the desktop and log in as ${DESK_USER} automatically."
    SUDO_USER="$DESK_USER" timeout 120 raspi-config nonint do_boot_behaviour B4 \
      || warn "Could not set desktop autologin. Set it in: sudo raspi-config > System Options > Boot / Auto Login."
  else
    warn "raspi-config not found; set desktop autologin yourself."
  fi
fi

# ---- Summary --------------------------------------------------------
HN="$(hostname)"
IPS="$(hostname -I 2>/dev/null | xargs || true)"
cat <<EOF

==============================================================
 VNC is set up (${MODE}). It starts on every boot.

 On the PC, connect TigerVNC Viewer to:
     ${HN}.local::5900
   or, if that name doesn't work, the IP address:
     ${IPS:-<run 'hostname -I' on the Pi>}  (add ::5900)

 Log in with ${AUTH_NOTE}
==============================================================
EOF

# ---- Automatic mode: remove the one-time boot service, reboot -------
if [[ $UNATTENDED == 1 ]]; then
  rm -f /etc/systemd/system/multi-user.target.wants/pi-vnc-setup.service \
        /etc/systemd/system/pi-vnc-setup.service
  systemctl daemon-reload || true
  say "Done. Rebooting once to start the desktop and VNC."
  sync
  systemctl --no-block reboot
  exit 0
fi

case "$REBOOT" in
  yes) reboot ;;
  ask)
    if [[ -t 0 ]]; then
      read -r -p "Reboot now to finish? [y/N] " ans
      if [[ $ans =~ ^[Yy] ]]; then reboot; fi
    fi ;;
esac
exit 0

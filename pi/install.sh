#!/usr/bin/env bash
# =====================================================================
#  install.sh  -  turns Raspberry Pi OS (with desktop) into an MFD
#                 display for the MFD Hub running on the gaming PC.
#
#  Normally run for you by "Add Pi Display.bat" on the PC, over SSH:
#     sudo env MFD_HUB=http://<PC IP>:8080 MFD_SCREEN1=<id> [MFD_SCREEN2=<id>] bash install.sh
#  Safe to re-run. Without MFD_* values the current settings are kept.
# =====================================================================
set -euo pipefail
[[ $EUID -eq 0 ]] || exec sudo bash "$(readlink -f "$0")" "$@"

SRC="$(dirname "$(readlink -f "$0")")"
MFD_USER="${SUDO_USER:-}"
[[ -n $MFD_USER && $MFD_USER != root ]] || MFD_USER="$(getent passwd 1000 | cut -d: -f1)"
MFD_HOME="$(getent passwd "$MFD_USER" | cut -d: -f6)"
export DEBIAN_FRONTEND=noninteractive

STEP=0
step() { STEP=$((STEP + 1)); printf '\n[%d/8] %s\n' "$STEP" "$*"; }
say()  { printf '      %s\n' "$*"; }
warn() { printf '  [!] %s\n' "$*"; }
die()  { printf '\n[X] %s\n' "$*" >&2; exit 1; }

[[ -n $MFD_USER && -d $MFD_HOME ]] || die "Could not work out the Pi user."
[[ -x /usr/sbin/lightdm ]] || die "This needs 'Raspberry Pi OS (64-bit)' WITH desktop, not Lite. Re-flash with that image."
for f in kiosk.sh waiting.html mfd pi-vnc-setup.sh; do
  [[ -f $SRC/$f ]] || die "Missing $f next to install.sh."
done
sed -i 's/\r$//' "$SRC"/*.sh "$SRC/mfd"

echo "=== MFD display install for '$MFD_USER' on $(hostname) - $(date '+%F %T') ==="

# ---------------------------------------------------------------------
step "SSH access from the PC (no password needed after this)"
if [[ -s $SRC/pc_key.pub ]]; then
  install -d -m 700 -o "$MFD_USER" -g "$MFD_USER" "$MFD_HOME/.ssh"
  ak="$MFD_HOME/.ssh/authorized_keys"
  touch "$ak"; chown "$MFD_USER:$MFD_USER" "$ak"; chmod 600 "$ak"
  key="$(tr -d '\r' < "$SRC/pc_key.pub" | head -n1)"
  if grep -qxF -- "$key" "$ak"; then say "PC key already allowed."
  else printf '%s\n' "$key" >> "$ak"; say "PC key added."; fi
fi
systemctl enable --now ssh.service >/dev/null 2>&1 || warn "Could not enable SSH."

# ---------------------------------------------------------------------
step "Software"
need=()
command -v chromium >/dev/null || command -v chromium-browser >/dev/null || need+=(chromium)
command -v wlr-randr >/dev/null || need+=(wlr-randr)
command -v python3   >/dev/null || need+=(python3)
command -v flock     >/dev/null || need+=(util-linux)
if ((${#need[@]})); then
  apt-get update
  for pkg in "${need[@]}"; do
    apt-get install -y "$pkg" && continue
    if [[ $pkg == chromium ]] && apt-get install -y chromium-browser; then continue; fi
    warn "Could not install $pkg."
  done
fi
apt-get install -y lswt >/dev/null 2>&1 || true   # optional troubleshooting tool
say "Browser: $(command -v chromium || command -v chromium-browser || echo MISSING)"

# ---------------------------------------------------------------------
step "MFD display files (/opt/mfd)"
install -d -m 755 /opt/mfd
install -m 755 "$SRC/kiosk.sh" /opt/mfd/kiosk.sh
install -m 644 "$SRC/waiting.html" /opt/mfd/waiting.html
install -m 755 "$SRC/mfd" /usr/local/bin/mfd
CONF=/opt/mfd/screens.conf
# Current value of a setting; empty (not an error) when the file or the setting doesn't exist yet.
get() { [[ -f $CONF ]] || return 0; { grep -E "^$1=" "$CONF" || true; } | tail -n1 | cut -d= -f2-; }
HUB="${MFD_HUB:-$(get HUB)}"
S1="${MFD_SCREEN1:-$(get SCREEN1)}"
if [[ -n ${MFD_SCREEN1:-} ]]; then S2="${MFD_SCREEN2:-}"; else S2="$(get SCREEN2)"; fi
O1="$(get OUTPUT1)"; O2="$(get OUTPUT2)"
cat > "$CONF" <<EOF
# MFD display settings for this Pi.
# Change with: mfd set-hub / mfd set-screens / mfd set-outputs  (or edit, then: mfd restart)
HUB=${HUB}
SCREEN1=${S1}
SCREEN2=${S2}
OUTPUT1=${O1:-auto}
OUTPUT2=${O2:-auto}
EOF
chmod 644 "$CONF"
say "Hub: ${HUB:-NOT SET}   screen 1: ${S1:-NOT SET}   screen 2: ${S2:-none}"
[[ -n $HUB && -n $S1 ]] || warn "Hub or screen not set - run 'Add Pi Display.bat' on the PC again, or: mfd set-hub / mfd set-screens"

# Older all-in-one version ran its own server on the Pi: remove it.
if systemctl cat mfd-server.service >/dev/null 2>&1; then
  systemctl disable --now mfd-server.service >/dev/null 2>&1 || true
  rm -f /etc/systemd/system/mfd-server.service; systemctl daemon-reload
  say "Removed the old on-Pi MFD server (the hub now runs on the PC)."
fi

# ---------------------------------------------------------------------
step "Start the MFD display at login"
install -d -o "$MFD_USER" -g "$MFD_USER" "$MFD_HOME/.config" "$MFD_HOME/.config/labwc" \
  "$MFD_HOME/.config/autostart" "$MFD_HOME/.cache"
AS="$MFD_HOME/.config/labwc/autostart"
if [[ -f $AS ]] && ! grep -q 'MFD-INSTALLER' "$AS"; then
  cp "$AS" "$AS.before-mfd"; say "Old labwc autostart saved as autostart.before-mfd"
fi
cat > "$AS" <<'EOF'
#!/bin/sh
# MFD-INSTALLER: starts the MFD display when the desktop session starts.
# labwc runs only the first autostart file it finds unless started with
# --merge-config, so also run the system one (panel, screen layout).
if ! tr '\0' ' ' < "/proc/${LABWC_PID:-0}/cmdline" 2>/dev/null | grep -Eq -- '(^| )(-m|--merge-config)( |$)'; then
  OLDIFS=$IFS; IFS=:
  for d in ${XDG_CONFIG_DIRS:-/etc/xdg}; do
    if [ -f "$d/labwc/autostart" ]; then IFS=$OLDIFS; sh "$d/labwc/autostart" & break; fi
  done
  IFS=$OLDIFS
fi
/opt/mfd/kiosk.sh >>"$HOME/.cache/mfd-kiosk.log" 2>&1 &
EOF
cat > "$MFD_HOME/.config/autostart/mfd-kiosk.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=MFD display
Exec=sh -c '/opt/mfd/kiosk.sh >>"$HOME/.cache/mfd-kiosk.log" 2>&1'
X-GNOME-Autostart-enabled=true
EOF
chmod 755 "$AS"
chown "$MFD_USER:$MFD_USER" "$AS" "$MFD_HOME/.config/autostart/mfd-kiosk.desktop"
say "MFD display set to start at login."

# ---------------------------------------------------------------------
step "Remote control (VNC) and automatic login"
PI_VNC_REBOOT=no SUDO_USER="$MFD_USER" bash "$SRC/pi-vnc-setup.sh"

# ---------------------------------------------------------------------
step "Keep the screen on"
if raspi-config nonint do_blanking 1; then say "Screen blanking off."
else warn "Could not turn screen blanking off (Control Centre > Display)."; fi

# ---------------------------------------------------------------------
step "Check the hub can be reached"
if [[ -n $HUB ]] && python3 -c "import urllib.request,sys; urllib.request.urlopen(sys.argv[1]+'/api/info', timeout=4)" "$HUB" 2>/dev/null; then
  say "Hub answering at $HUB"
else
  warn "Hub not answering at ${HUB:-?}. The Pi will wait for it; check the hub is running and the PC's firewall/network is Private."
fi

# ---------------------------------------------------------------------
step "Done"
say "Command on the Pi: mfd   (lists what it can do)"
if [[ ${MFD_NO_REBOOT:-0} != 1 ]]; then
  systemd-run --quiet --on-active=5 /bin/systemctl reboot
  say "The Pi reboots in 5 seconds and comes up on the MFD display."
fi
exit 0

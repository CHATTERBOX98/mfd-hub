#!/bin/bash
# =====================================================================
#  /opt/mfd/kiosk.sh  -  shows this Pi's MFD screen(s) full-screen.
#  Started by the desktop session at login (and by "mfd restart").
#  Settings: /opt/mfd/screens.conf  (HUB, SCREEN1, SCREEN2, OUTPUT1, OUTPUT2)
#
#  One screen : Chromium --kiosk on the main display.
#  Two screens: two Chromium windows, each given its own Wayland app_id
#               (via CHROME_DESKTOP); labwc window rules move each one to
#               its display and make it full screen.
#  A window that closes or crashes is reopened after 2 seconds.
# =====================================================================
CONF=/opt/mfd/screens.conf
RUNDIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
PAUSE_FLAG="$RUNDIR/mfd-kiosk-paused"
log() { echo "$(date '+%F %T') $*"; }

exec 9>"$RUNDIR/mfd-kiosk.lock"
flock -n 9 || { log "already running"; exit 0; }

HUB="" SCREEN1="" SCREEN2="" OUTPUT1=auto OUTPUT2=auto
if [[ -f $CONF ]]; then
  while IFS='=' read -r key value; do
    case "$key" in
      HUB|SCREEN1|SCREEN2|OUTPUT1|OUTPUT2) printf -v "$key" '%s' "${value//[$'\r\"']/}" ;;
    esac
  done < "$CONF"
fi
HUB="${HUB%/}"

BROWSER="$(command -v chromium || command -v chromium-browser)"
[[ -n $BROWSER ]] || { log "chromium not installed"; exit 1; }
if [[ -n $WAYLAND_DISPLAY ]]; then OZONE=wayland; else OZONE=x11; fi

urlenc() { python3 -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$1"; }
page_url() {  # waiting page that opens the MFD page as soon as the hub answers
  echo "file:///opt/mfd/waiting.html?go=$(urlenc "$HUB/?d=$1")"
}

COMMON=(--ozone-platform="$OZONE" --noerrdialogs --disable-infobars --no-first-run
        --password-store=basic --disable-translate --disable-features=Translate
        --disable-pinch --overscroll-history-navigation=0 --check-for-update-interval=31536000
        --allow-file-access-from-files)

run_screen() {  # run_screen <n> <display id> <kiosk|window>
  local n=$1 id=$2 mode=$3 profile="$HOME/.config/mfd-chromium-$1" url
  url="$(page_url "$id")"
  while true; do
    if [[ -e $PAUSE_FLAG ]]; then sleep 2; continue; fi
    local prefs="$profile/Default/Preferences"
    [[ -f $prefs ]] && sed -i 's/"exit_type":"Crashed"/"exit_type":"Normal"/; s/"exited_cleanly":false/"exited_cleanly":true/' "$prefs"
    log "screen $n: opening '$id' ($mode, $OZONE)"
    if [[ $mode == kiosk ]]; then
      "$BROWSER" --user-data-dir="$profile" "${COMMON[@]}" --kiosk "$url"
    else
      # Normal window (not --app: app windows get a URL-based app_id). labwc's rule
      # matches the app_id taken from CHROME_DESKTOP and makes the window full screen.
      CHROME_DESKTOP="mfd-screen-$n.desktop" "$BROWSER" --user-data-dir="$profile" "${COMMON[@]}" \
        --class="mfd-screen-$n" --new-window "$url"
    fi
    log "screen $n: browser exited ($?)"
    sleep 2
  done
}

# ---- outputs (displays) connected to this Pi --------------------------
outputs() { wlr-randr 2>/dev/null | awk '/^[^ ]/{name=$1} /^ +Enabled: yes/{print name}'; }

# ---- labwc window rules for two screens -------------------------------
write_rules() {  # write_rules <output for screen 1> <output for screen 2>
  python3 - "$1" "$2" <<'PY'
import os, re, sys, glob
out1, out2 = sys.argv[1], sys.argv[2]
home = os.path.expanduser("~")
cfg_dir = os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.join(home, ".config"), "labwc")
rc = os.path.join(cfg_dir, "rc.xml")
os.makedirs(cfg_dir, exist_ok=True)
merge = False
try:
    cmd = open(f"/proc/{os.environ.get('LABWC_PID', '0')}/cmdline", "rb").read().split(b"\0")
    merge = b"-m" in cmd or b"--merge-config" in cmd
except OSError:
    pass
if os.path.exists(rc):
    text = open(rc, encoding="utf-8").read()
else:
    text = "<?xml version=\"1.0\"?>\n<labwc_config>\n</labwc_config>\n"
    if not merge:   # start from the system file so nothing else changes
        for d in (os.environ.get("XDG_CONFIG_DIRS") or "/etc/xdg").split(":"):
            p = os.path.join(d, "labwc", "rc.xml")
            if os.path.exists(p):
                text = open(p, encoding="utf-8").read()
                break
text = re.sub(r"\s*<!-- MFD-BEGIN.*?MFD-END -->", "", text, flags=re.S)
rule = ('    <windowRule identifier="mfd-screen-{n}*">\n'
        '      <action name="MoveToOutput" output="{o}" />\n'
        '      <action name="ToggleFullscreen" />\n'
        '    </windowRule>\n')
block = ("\n  <!-- MFD-BEGIN (written by /opt/mfd/kiosk.sh - do not edit) -->\n"
         "  <windowRules>\n" + rule.format(n=1, o=out1) + rule.format(n=2, o=out2) +
         "  </windowRules>\n  <!-- MFD-END -->\n")
if "</labwc_config>" not in text:
    text = text.rstrip() + "\n<labwc_config>\n</labwc_config>\n"
i = text.rfind("</labwc_config>")
text = text[:i].rstrip() + block + text[i:]
open(rc, "w", encoding="utf-8").write(text)
print("window rules written to", rc)
PY
}

reconfigure_labwc() {
  if [[ -n $LABWC_PID ]]; then kill -HUP "$LABWC_PID" 2>/dev/null && return; fi
  pkill -HUP -x -u "$(id -u)" labwc 2>/dev/null
}

# ---- start ------------------------------------------------------------
[[ -n $HUB && -n $SCREEN1 ]] || log "screens.conf has no HUB/SCREEN1 - showing the waiting page (run: mfd set-hub / mfd set-screens)"
log "hub $HUB  screen1=$SCREEN1  screen2=${SCREEN2:-none}"

if [[ -n $SCREEN2 && -n $WAYLAND_DISPLAY ]]; then
  mapfile -t OUTS < <(outputs)
  [[ $OUTPUT1 == auto ]] && OUTPUT1="${OUTS[0]}"
  [[ $OUTPUT2 == auto ]] && OUTPUT2="${OUTS[1]}"
  if [[ -n $OUTPUT1 && -n $OUTPUT2 && $OUTPUT1 != "$OUTPUT2" ]]; then
    log "two screens: $OUTPUT1 <- $SCREEN1, $OUTPUT2 <- $SCREEN2"
    write_rules "$OUTPUT1" "$OUTPUT2" && reconfigure_labwc
    sleep 1
    run_screen 1 "$SCREEN1" window &
    sleep 3
    run_screen 2 "$SCREEN2" window &
    wait
    exit 0
  fi
  log "second screen set but only ${#OUTS[@]} display(s) found (${OUTS[*]}) - showing screen 1 only"
fi
run_screen 1 "$SCREEN1" kiosk

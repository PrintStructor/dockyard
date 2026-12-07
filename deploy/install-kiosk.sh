#!/usr/bin/env bash
set -euo pipefail

# DOCKYARD 800x480 Touch HMI DSI Kiosk Installer & Switcher
# Usage:
#   sudo ~/dockyard/deploy/install-kiosk.sh [--printer=stormtrooper] [--host=http://127.0.0.1:4173] [--sleep=300]
#   sudo ~/dockyard/deploy/install-kiosk.sh --restore-helix
#   sudo ~/dockyard/deploy/install-kiosk.sh --switch-dockyard

if [[ "${EUID}" -ne 0 ]]; then
  echo "Bitte mit sudo ausführen: sudo $0 $*" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
TARGET_USER="${SUDO_USER:-$(stat -c '%U' "$APP_DIR" 2>/dev/null || echo pi)}"
if [[ -z "$TARGET_USER" || "$TARGET_USER" == "root" ]]; then
  TARGET_USER="pi"
fi
TARGET_UID="$(id -u "$TARGET_USER")"
TARGET_GROUP="$(id -gn "$TARGET_USER")"
SERVICE_PATH="/etc/systemd/system/dockyard-kiosk.service"
ENV_FILE="$APP_DIR/kiosk.env"

MODE="install"
PRINTER=""
HOST="http://127.0.0.1:4173"
SLEEP="300"
WIDTH="800"
HEIGHT="480"

for arg in "$@"; do
  case "$arg" in
    --restore-helix) MODE="restore-helix" ;;
    --switch-dockyard) MODE="switch-dockyard" ;;
    --printer=*) PRINTER="${arg#*=}" ;;
    --host=*) HOST="${arg#*=}" ;;
    --sleep=*) SLEEP="${arg#*=}" ;;
    --width=*) WIDTH="${arg#*=}" ;;
    --height=*) HEIGHT="${arg#*=}" ;;
    -h|--help)
      echo "Verwendung:"
      echo "  sudo $0 [--printer=<id>] [--host=http://127.0.0.1:4173] [--sleep=300]"
      echo "  sudo $0 --restore-helix"
      echo "  sudo $0 --switch-dockyard"
      exit 0
      ;;
    *)
      echo "Unbekannte Option: $arg" >&2
      exit 1
      ;;
  esac
done

stop_competing_screens() {
  for unit in helixscreen.service helixscreen-update.path helixscreen-update.service KlipperScreen.service; do
    if systemctl list-unit-files "$unit" >/dev/null 2>&1; then
      systemctl stop "$unit" 2>/dev/null || true
      systemctl disable "$unit" 2>/dev/null || true
    fi
  done
}

if [[ "$MODE" == "restore-helix" ]]; then
  echo "==> Stoppe DOCKYARD Kiosk und starte HelixScreen wieder …"
  systemctl stop dockyard-kiosk.service 2>/dev/null || true
  systemctl disable dockyard-kiosk.service 2>/dev/null || true
  for unit in helixscreen-update.path helixscreen-update.service; do
    if systemctl list-unit-files "$unit" >/dev/null 2>&1; then
      systemctl enable "$unit" 2>/dev/null || true
      systemctl start "$unit" 2>/dev/null || true
    fi
  done
  systemctl enable helixscreen.service
  systemctl start helixscreen.service
  systemctl is-active helixscreen.service
  echo "Fertig: HelixScreen läuft wieder auf dem Display."
  exit 0
fi

if [[ "$MODE" == "switch-dockyard" ]]; then
  echo "==> Wechsle auf DOCKYARD Touch HMI …"
  stop_competing_screens
  systemctl enable dockyard-kiosk.service
  systemctl restart dockyard-kiosk.service
  sleep 1
  systemctl is-active dockyard-kiosk.service
  echo "Fertig: DOCKYARD Touch HMI läuft auf dem Display."
  exit 0
fi

echo "==> Prüfe benötigte Pakete (chromium, xinit, x11-xserver-utils) …"
MISSING=()
if [[ ! -x /usr/bin/chromium && ! -x /usr/bin/chromium-browser ]]; then
  MISSING+=(chromium)
fi
if ! command -v xinit >/dev/null 2>&1; then
  MISSING+=(xinit xserver-xorg)
fi
if ! command -v xset >/dev/null 2>&1; then
  MISSING+=(x11-xserver-utils)
fi

if [[ "${#MISSING[@]}" -gt 0 ]]; then
  apt-get update || true
  apt-get install -y --no-install-recommends "${MISSING[@]}"
fi

chmod +x "$SCRIPT_DIR/start-kiosk.sh" "$SCRIPT_DIR/install-kiosk.sh"

echo "==> Schreibe $ENV_FILE (Drucker: ${PRINTER:-<Standard>}, Host: $HOST) …"
cat > "$ENV_FILE" <<EOF
DOCKYARD_HOST="$HOST"
DOCKYARD_PRINTER="$PRINTER"
DOCKYARD_SLEEP="$SLEEP"
DOCKYARD_LOCK="1"
DOCKYARD_CURSOR="0"
DOCKYARD_WIDTH="$WIDTH"
DOCKYARD_HEIGHT="$HEIGHT"
EOF
chown "$TARGET_USER:$TARGET_GROUP" "$ENV_FILE"

echo "==> Installiere DSI-Backlight udev-Regel (video-Gruppe) …"
VIDEO_GROUP_ADDED=0
if ! id -nG "$TARGET_USER" 2>/dev/null | grep -qw video; then
  usermod -aG video "$TARGET_USER" 2>/dev/null || true
  VIDEO_GROUP_ADDED=1
fi
cat > /etc/udev/rules.d/99-dockyard-backlight.rules <<'EOF'
SUBSYSTEM=="backlight", ACTION=="add|change", RUN+="/bin/chgrp video /sys/class/backlight/%k/brightness /sys/class/backlight/%k/bl_power", RUN+="/bin/chmod g+w /sys/class/backlight/%k/brightness /sys/class/backlight/%k/bl_power"
EOF
udevadm control --reload-rules 2>/dev/null || true
udevadm trigger --action=change --subsystem-match=backlight 2>/dev/null || true
for bl_file in /sys/class/backlight/*/brightness /sys/class/backlight/*/bl_power; do
  if [[ -e "$bl_file" ]]; then
    chgrp video "$bl_file" 2>/dev/null || true
    chmod g+w "$bl_file" 2>/dev/null || true
  fi
done

echo "==> Installiere $SERVICE_PATH …"
cat > "$SERVICE_PATH" <<EOF
[Unit]
Description=DOCKYARD 800x480 Touch HMI Kiosk
StartLimitIntervalSec=0
After=systemd-user-sessions.service plymouth-quit-wait.service network-online.target moonraker.service dockyard.service
Wants=dbus.socket systemd-logind.service network-online.target
After=dbus.socket systemd-logind.service
ConditionPathExists=/dev/tty0

[Service]
Type=simple
User=${TARGET_USER}
Group=${TARGET_GROUP}
SupplementaryGroups=video render input tty
WorkingDirectory=${APP_DIR}
Environment=XDG_RUNTIME_DIR=/run/user/${TARGET_UID}
UtmpIdentifier=tty7
UtmpMode=user
PAMName=login
TTYPath=/dev/tty7
TTYReset=yes
TTYVHangup=yes
TTYVTDisallocate=yes
Nice=5
OOMScoreAdjust=500
MemoryHigh=512M
MemoryMax=768M
ExecStart=/usr/bin/xinit ${SCRIPT_DIR}/start-kiosk.sh -- :0 vt7 -nocursor -nolisten tcp
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

# Ensure Xorg allows non-root user launch on tty7 (both lines required!)
mkdir -p /etc/X11
if [[ ! -f /etc/X11/Xwrapper.config ]] || ! grep -q "allowed_users=anybody" /etc/X11/Xwrapper.config || ! grep -q "needs_root_rights=yes" /etc/X11/Xwrapper.config; then
  cat > /etc/X11/Xwrapper.config <<EOF
needs_root_rights=yes
allowed_users=anybody
EOF
fi

echo "==> Pausiere konkurrierende Display-Dienste (HelixScreen / KlipperScreen) …"
stop_competing_screens

echo "==> Aktiviere und starte dockyard-kiosk.service …"
systemctl daemon-reload
if systemctl is-active --quiet dockyard.service 2>/dev/null; then
  systemctl restart dockyard.service || true
fi
systemctl enable dockyard-kiosk.service
systemctl restart dockyard-kiosk.service
sleep 2
systemctl --no-pager status dockyard-kiosk.service | head -n 15 || true

echo ""
echo "FERTIG! DOCKYARD 800x480 Touch HMI startet jetzt auf dem DSI-Display."
if [[ "$VIDEO_GROUP_ADDED" -eq 1 ]]; then
  echo "Hinweis: $TARGET_USER wurde der video-Gruppe hinzugefügt. Falls der Dockyard-Server als User-Service läuft, greift die Hardware-Helligkeit erst nach einem Neustart des Pi."
fi
echo "Zurück zu HelixScreen jederzeit mit:"
echo "  sudo $SCRIPT_DIR/install-kiosk.sh --restore-helix"

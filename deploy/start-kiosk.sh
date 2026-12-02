#!/usr/bin/env bash
set -euo pipefail

# X11 Kiosk Launcher for DOCKYARD 800x480 Touch HMI
# Optional overrides can be placed in ~/dockyard/kiosk.env:
#   DOCKYARD_HOST="http://127.0.0.1:4173"
#   DOCKYARD_PRINTER=""
#   DOCKYARD_SLEEP="300"
#   DOCKYARD_LOCK="1"
#   DOCKYARD_CURSOR="0"
#   DOCKYARD_LANG=""
#   DOCKYARD_WIDTH="800"
#   DOCKYARD_HEIGHT="480"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="${DOCKYARD_KIOSK_ENV:-$APP_DIR/kiosk.env}"

if [[ -f "$ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$ENV_FILE"
fi

DOCKYARD_HOST="${DOCKYARD_HOST:-http://127.0.0.1:4173}"
DOCKYARD_PRINTER="${DOCKYARD_PRINTER:-}"
DOCKYARD_SLEEP="${DOCKYARD_SLEEP:-300}"
DOCKYARD_LOCK="${DOCKYARD_LOCK:-1}"
DOCKYARD_CURSOR="${DOCKYARD_CURSOR:-0}"
DOCKYARD_LANG="${DOCKYARD_LANG:-}"
DOCKYARD_WIDTH="${DOCKYARD_WIDTH:-800}"
DOCKYARD_HEIGHT="${DOCKYARD_HEIGHT:-480}"

QUERY="touch=1&lock=${DOCKYARD_LOCK}&cursor=${DOCKYARD_CURSOR}&sleep=${DOCKYARD_SLEEP}"
if [[ -n "$DOCKYARD_PRINTER" ]]; then
  QUERY="${QUERY}&printer=${DOCKYARD_PRINTER}"
fi
if [[ -n "$DOCKYARD_LANG" ]]; then
  QUERY="${QUERY}&lang=${DOCKYARD_LANG}"
fi

TARGET_URL="${DOCKYARD_HOST%/}/?${QUERY}"

# Disable X11 screen blanking & DPMS so DOCKYARD TouchScreensaver + Backlight API handle standby cleanly
if command -v xset >/dev/null 2>&1; then
  xset s off || true
  xset -dpms || true
  xset s noblank || true
fi

# Wait on cold boot for DOCKYARD server; exit non-zero if still unreachable so systemd RestartSec=3 retries
# cleanly instead of landing on a permanent Chrome ERR_CONNECTION_REFUSED page.
if command -v curl >/dev/null 2>&1; then
  SERVER_READY=0
  for _ in $(seq 1 30); do
    if curl -fsS --max-time 1 "${DOCKYARD_HOST%/}/api/settings" >/dev/null 2>&1; then
      SERVER_READY=1
      break
    fi
    sleep 0.5
  done
  if [[ "$SERVER_READY" -ne 1 ]]; then
    echo "WARN: DOCKYARD server at ${DOCKYARD_HOST} not reachable yet; exiting for systemd retry." >&2
    exit 1
  fi
fi

CHROMIUM_BIN=""
for candidate in /usr/bin/chromium /usr/bin/chromium-browser; do
  if [[ -x "$candidate" ]]; then
    CHROMIUM_BIN="$candidate"
    break
  fi
done

if [[ -z "$CHROMIUM_BIN" ]]; then
  echo "ERROR: Chromium binary not found. Install with: sudo apt install -y chromium" >&2
  exit 1
fi

PROFILE_DIR="${HOME}/.cache/dockyard-kiosk"
CACHE_DIR="/tmp/dockyard-chromium-cache"
mkdir -p "$PROFILE_DIR/Default" "$CACHE_DIR"

# Remove stale Chromium singleton locks after abrupt PSU power-off so kiosk never gets stuck
rm -f "$PROFILE_DIR/SingletonLock" "$PROFILE_DIR/SingletonSocket" "$PROFILE_DIR/SingletonCookie"

# Prevent Chromium 'Restore pages?' crash bubble AND Google Translate bubble over E-Stop
PREFS_FILE="$PROFILE_DIR/Default/Preferences"
if command -v node >/dev/null 2>&1; then
  node -e '
    const fs = require("fs");
    const p = process.argv[1];
    let data = {};
    try { data = JSON.parse(fs.readFileSync(p, "utf8")); } catch {}
    data.profile = { ...(data.profile || {}), exited_cleanly: true, exit_type: "Normal" };
    data.translate = { ...(data.translate || {}), enabled: false };
    fs.writeFileSync(p, JSON.stringify(data));
  ' "$PREFS_FILE" || true
elif [[ -f "$PREFS_FILE" ]]; then
  sed -i 's/"exited_cleanly":false/"exited_cleanly":true/g; s/"exit_type":"Crashed"/"exit_type":"Normal"/g' "$PREFS_FILE" || true
fi

exec "$CHROMIUM_BIN" \
  --user-data-dir="$PROFILE_DIR" \
  --disk-cache-dir="$CACHE_DIR" \
  --disk-cache-size=16777216 \
  --media-cache-size=1048576 \
  --kiosk \
  --start-fullscreen \
  --noerrdialogs \
  --disable-infobars \
  --disable-pinch \
  --touch-events=enabled \
  --disable-dev-shm-usage \
  --overscroll-history-navigation=0 \
  --disable-session-crashed-bubble \
  --disable-features=Translate,TranslateUI,OptimizationHints,MediaRouter,DialMediaRouteProvider,BackForwardCache,AutofillServerCommunication \
  --disable-background-networking \
  --disable-component-update \
  --disable-extensions \
  --disable-sync \
  --disable-crash-reporter \
  --disable-breakpad \
  --no-pings \
  --disable-domain-reliability \
  --no-default-browser-check \
  --password-store=basic \
  --renderer-process-limit=1 \
  --js-flags="--max-old-space-size=96" \
  --no-first-run \
  --force-device-scale-factor=1 \
  --check-for-update-interval=31536000 \
  --autoplay-policy=no-user-gesture-required \
  --window-size="${DOCKYARD_WIDTH},${DOCKYARD_HEIGHT}" \
  --window-position=0,0 \
  "$TARGET_URL"

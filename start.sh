#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="${PORT:-8765}"

if command -v node >/dev/null 2>&1; then
  exec node "$DIR/server.js"
elif command -v python3 >/dev/null 2>&1; then
  echo "Starting Multi-Bluetooth Connector at http://localhost:${PORT}"
  (sleep 1 && (open -a "Google Chrome" "http://localhost:${PORT}" 2>/dev/null || open "http://localhost:${PORT}" 2>/dev/null || xdg-open "http://localhost:${PORT}" 2>/dev/null || true)) &
  cd "$DIR"
  exec python3 -m http.server "$PORT" --bind 127.0.0.1
else
  echo "Error: Please install Node.js or Python 3 to run the local server."
  exit 1
fi

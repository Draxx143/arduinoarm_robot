#!/bin/sh
# AXIS-5 offline exhibition simulator — no install, no Arduino, no network.
set -eu
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
DEMO="$DIR/AXIS5-Exhibition-Simulator.html"
[ -f "$DEMO" ] || { echo "Demo file not found: $DEMO" >&2; exit 1; }
if command -v xdg-open >/dev/null 2>&1; then
  exec xdg-open "$DEMO"
elif command -v sensible-browser >/dev/null 2>&1; then
  exec sensible-browser "$DEMO"
elif command -v x-www-browser >/dev/null 2>&1; then
  exec x-www-browser "$DEMO"
else
  echo "Open this file in Chrome, Edge or Firefox:" >&2
  echo "  $DEMO" >&2
  exit 1
fi

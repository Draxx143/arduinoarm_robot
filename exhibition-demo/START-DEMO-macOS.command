#!/bin/sh
# AXIS-5 offline exhibition simulator — no install, no Arduino, no network.
set -eu
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
DEMO="$DIR/AXIS5-Exhibition-Simulator.html"
[ -f "$DEMO" ] || { echo "Demo file not found: $DEMO" >&2; exit 1; }
exec open "$DEMO"

#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Requires a complete AVR GCC toolchain and an ArduinoCore-avr checkout.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
: "${ARDUINO_AVR_ROOT:?Set ARDUINO_AVR_ROOT to ArduinoCore-avr}"
CXX=${AVR_CXX:-avr-g++}
CC=${AVR_CC:-${CXX%g++}gcc}
NM=${AVR_NM:-${CXX%g++}nm}
OBJCOPY=${AVR_OBJCOPY:-${CXX%g++}objcopy}
MCU=${AVR_MCU:-atmega2560}
CORE=$ARDUINO_AVR_ROOT/cores/arduino
SKETCH=$ROOT/firmware/RobotArm_Firmware
OUT=$ROOT/tools/hosttest/build/avr-timing
mkdir -p "$OUT"
FLAGS=(-mmcu="$MCU" -DF_CPU=16000000UL -DARDUINO=10819 -Os -flto
       -ffunction-sections -fdata-sections -I"$CORE"
       -I"$ARDUINO_AVR_ROOT/variants/mega" -I"$SKETCH")
OBJS=()
for f in "$CORE"/*.c; do
  o="$OUT/$(basename "$f").o"; "$CC" "${FLAGS[@]}" -std=gnu11 -c "$f" -o "$o"; OBJS+=("$o")
done
for f in "$CORE"/*.cpp "$SKETCH"/Axis.cpp "$SKETCH"/MotorController.cpp; do
  [[ $(basename "$f") == main.cpp ]] && continue
  o="$OUT/$(basename "$f").o"
  "$CXX" "${FLAGS[@]}" -std=gnu++11 -fno-exceptions -fno-threadsafe-statics -c "$f" -o "$o"; OBJS+=("$o")
done
# Extra libraries/flags support externally provisioned toolchains.
read -r -a EXTRA <<< "${AVR_EXTRA_LIBS:--lm}"
HZ=$(awk '$2 == "STEP_TICK_FREQ" {gsub(/L/, "", $3); print $3}' "$SKETCH/Config.h")
for MODE in normal follow; do
  MODE_FLAGS=()
  [[ $MODE == follow ]] && MODE_FLAGS=(-DLIVE_FOLLOW_BENCH)
  "$CXX" "${FLAGS[@]}" "${MODE_FLAGS[@]}" -std=gnu++11 -c "$ROOT/tools/avrtest/timing_main.cpp" -o "$OUT/harness.o"
  "$CXX" -mmcu="$MCU" -flto -Wl,--gc-sections "${OBJS[@]}" "$OUT/harness.o" "${EXTRA[@]}" -o "$OUT/timing.elf"
  "$OBJCOPY" -O binary "$OUT/timing.elf" "$OUT/timing.bin"
  ADDR=$("$NM" "$OUT/timing.elf" | awk '$3 == "benchmarkPhase" {print $1}')
  node "$ROOT/tools/avrtest/timing.js" "$OUT/timing.bin" "$ADDR" "$HZ" "$MCU" "$MODE"
done

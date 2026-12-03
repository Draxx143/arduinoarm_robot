# AVR interrupt-budget regression

The native host tests advance a fake timer **without charging CPU cycles**.
They cannot detect interrupt starvation on a 16 MHz Mega. This benchmark
compiles the real Axis/MotorController and Timer1 ISR with `-Os -flto`, then
executes AVR instructions in avr8js. It commands five 2000-step moves and
records 10,000 ISR calls, including the ISR register save/restore overhead.
It does not model USB, motor power, or interrupt contention with other ISRs.
**The harness is emulator-only; do not flash it to a robot.**

```sh
npm ci --prefix tools
ARDUINO_AVR_ROOT=/path/to/ArduinoCore-avr \
AVR_CXX=/path/to/avr-g++ bash tools/avrtest/run.sh
```

Use a **complete** AVR GCC/avr-libc toolchain. Default MCU: `atmega2560`.
`AVR_MCU=atmega1280` selects the equivalent Mega datapath with two-byte
return addresses; its timing is a conservative lower bound, not a measured
ATmega2560 hardware result. With `ARDUINO_AVR_ROOT` set, the normal host suite
also runs this check. Without a cross toolchain it explicitly reports SKIP.

Reproduction in the sandbox used GCC 7.3, ArduinoCore-avr, avr8js 0.21.1,
and **ATmega1280** (the available compiler package lacks the AVR6 libgcc).
At the default NORMAL speed profile:

| Source | Tick period / CPU budget | Worst 500-tick mean ISR cost |
|---|---:|---:|
| v1.0.46 | 50 us / 800 cycles | 862.9 cycles (**108%**, starvation) |
| v1.0.47 | 100 us / 1600 cycles | 960.5 cycles (**60%**) |

These are instruction-emulator results, not oscilloscope measurements. The
patched ISR's single worst simultaneous-step burst in this scenario was
2543 cycles (~159 us), so it can exceed one timer period. This patch does
not promise zero step/servo jitter. The test reserves at least 30% sustained
CPU time for foreground/UART/servo work and checks that the longest burst
is shorter than two 115200-baud byte times. It is a regression scenario,
not an exhaustive worst-case proof for arbitrary runtime speed settings.

The native tests still verify step counts, endstops, homing, limits,
retargeting and quantized ramp timing. Actual hardware validation remains
necessary, especially with high custom speeds and simultaneous servo loads.

## Live-follow regression (v1.0.48)

The script now compiles/runs both `normal` and `follow` scenarios. The latter
services five real foreground `updateFollow()` controllers every 10ms, sets
five 2000-step targets and measures their cost separately from the real Timer1
ISR. The harness advances `timer0_millis` explicitly; it still does not model
UART interrupts, power electronics, or all foreground tasks. The supervisor
runs the actual 1kHz live watchdog from MotorController, not a fake test stop.

On the same ATmega1280 / GCC7.3 setup, the updated normal scenario's peak
500-tick mean was about **67.2%** of the ISR budget. The follow scenario was
about **59.7%**, with **69.5% average CPU** for ISR plus all five foreground
controllers. These supersede the v1.0.47 numbers for the current sources.
The combined-work assertion reserves at least 15% average CPU in this scenario;
the ISR-only sustained reserve remains 30%. High custom profiles and real
Mega2560 hardware still need separate validation.

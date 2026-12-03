// SPDX-License-Identifier: MIT
// Emulator-only benchmark. Do NOT flash this test harness to a robot.
// Uses the actual Timer1 ISR, including register save/restore and RETI.
#include "MotorController.h"
#include <avr/io.h>
volatile uint8_t benchmarkPhase;
extern "C" void TIMER1_COMPA_vect(void);
extern volatile unsigned long timer0_millis;
int main() {
 cli();
 // Pretend all pull-up inputs are high (including E-STOP/endstops).
 PINA=PINB=PINC=PIND=PINE=PINF=PING=PINH=PINJ=PINK=PINL=255;
 MotorController c;
 c.init();
 for (uint8_t i=0;i<NUM_AXES;i++) {
#ifdef LIVE_FOLLOW_BENCH
  c.getAxis(i)->restoreState(0, true);
  c.getAxis(i)->followTo(2000);
#else
  c.getAxis(i)->moveTo(2000);
#endif
 }
 for(uint16_t i=0;i<10000;i++) {
#ifdef LIVE_FOLLOW_BENCH
  if (i % (STEP_TICK_FREQ / 100) == 0) {
   timer0_millis += 10;
   benchmarkPhase=4;
   for (uint8_t axis=0;axis<NUM_AXES;axis++) c.getAxis(axis)->updateFollow();
   benchmarkPhase=5;
  }
#endif
  benchmarkPhase=1;
  TIMER1_COMPA_vect();
  benchmarkPhase=2;
 }
 benchmarkPhase=3;
 for(;;){}
}

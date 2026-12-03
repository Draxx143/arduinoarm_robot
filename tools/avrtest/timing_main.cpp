// SPDX-License-Identifier: MIT
// Emulator-only benchmark. Do NOT flash this test harness to a robot.
// Uses the actual Timer1 ISR, including register save/restore and RETI.
#include "MotorController.h"
#include <avr/io.h>
volatile uint8_t benchmarkPhase;
extern "C" void TIMER1_COMPA_vect(void);
int main() {
 cli();
 // Pretend all pull-up inputs are high (including E-STOP/endstops).
 PINA=PINB=PINC=PIND=PINE=PINF=PING=PINH=PINJ=PINK=PINL=255;
 MotorController c;
 c.init();
 for (uint8_t i=0;i<NUM_AXES;i++) c.getAxis(i)->moveTo(2000);
 for(uint16_t i=0;i<10000;i++) {
  benchmarkPhase=1;
  TIMER1_COMPA_vect();
  benchmarkPhase=2;
 }
 benchmarkPhase=3;
 for(;;){}
}

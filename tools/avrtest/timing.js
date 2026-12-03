/* SPDX-License-Identifier: MIT */
"use strict";
const assert = require("assert");
const fs = require("fs");
const { CPU, avrInstruction } = require("../node_modules/avr8js");
const [, , file, symbol, freq, mcu, mode] = process.argv;
const code = fs.readFileSync(file);
// avr8js selects the return-address width from flash size, not ELF metadata.
const flash = new Uint16Array(mcu === "atmega2560" ? 131072 : 65536);
new Uint8Array(flash.buffer).set(code);
// Mega's SRAM begins at 0x200 (avr8js's generic IO prefix is 0x100).
const cpu = new CPU(flash, 8448);
const addr = parseInt(symbol, 16) & 65535;
assert(Number.isInteger(addr) && addr >= 0x200, "benchmark symbol not found");
let last = 0, start = 0, controlStart = 0, controlCycles = 0;
const samples = [];
for (let i = 0; i < 100000000; i++) {
  avrInstruction(cpu);
  const phase = cpu.data[addr];
  if (phase === last) continue;
  if (phase === 4) controlStart = cpu.cycles;
  if (phase === 5) controlCycles += cpu.cycles - controlStart;
  if (phase === 1) start = cpu.cycles;
  if (phase === 2) samples.push(cpu.cycles - start);
  if (phase === 3) break;
  last = phase;
}
assert.equal(samples.length, 10000, "benchmark did not finish all ticks");
let rolling = 0, peak = 0;
samples.forEach((n, i) => {
  rolling += n;
  if (i >= 500) rolling -= samples[i - 500];
  if (i >= 499) peak = Math.max(peak, rolling / 500);
});
const budget = 16000000 / Number(freq);
const worst = Math.max(...samples);
console.log(`${mode}: ${mcu} -Os/-flto: five axes, ${freq} Hz; peak 500-tick mean ${peak.toFixed(1)}/${budget} cycles (${(100*peak/budget).toFixed(1)}%); worst ${worst} cycles`);
// Reserve at least 30% for foreground work, UART, Timer0 and the servo.
assert(peak < budget * 0.70, "ISR starvation: sustained step load leaves too little CPU time");
// A simultaneous five-step ramp update can span one tick, not two UART bytes.
assert(worst < 16000000 * 20 / 115200, "ISR blocks more than two 115200-baud UART byte times");

const totalWork = samples.reduce((a, b) => a + b, 0) + controlCycles;
console.log(`ISR + foreground follow controller: ${(100 * totalWork / (samples.length * budget)).toFixed(1)}% average CPU`);
assert(totalWork < samples.length * budget * 0.85, "Motion leaves too little average CPU for UART and other foreground tasks");

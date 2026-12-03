/* SPDX-License-Identifier: MIT */
"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const root = path.resolve(__dirname, "..");
for (const file of ["gui/js/firmware.js", "desktop-app/renderer/js/core.js"]) {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(root, file), "utf8"), context);
  const parse = vm.runInContext("Parse", context);
  for (const bad of [".", "1..2", "9".repeat(400)]) {
    assert.equal(parse.line(`>> POS ${bad},0,0,0,0`), null);
    assert.equal(parse.line(`>> GRIP ${bad}`), null);
    assert.equal(parse.line(`Axis 1: 0 (${bad}°), Homed=Y, En=Y, Mov=N, ES=Open`), null);
  }
  assert.equal(parse.line(">> POS 10.0,20.0,30.0,-40.0,50.0").deg[3], -40);
  console.log(`${file}: rejects malformed/nonfinite telemetry; accepts valid POS`);
}
const context = vm.createContext({window: {devicePixelRatio: 1, addEventListener() {}}});
vm.runInContext(fs.readFileSync(path.join(root, "gui/js/firmware.js"), "utf8"), context);
vm.runInContext(fs.readFileSync(path.join(root, "gui/js/viz.js"), "utf8"), context);
const ArmViz = vm.runInContext("ArmViz", context);
const FW = vm.runInContext("FW", context);
const viz = new ArmViz({getContext: () => ({setTransform() {}}),
  getBoundingClientRect: () => ({width: 600, height: 300})});
viz._render = () => {};
viz.setAngles([1e20, -1e20, 1e20, -1e20, 1e20]);
for (let i = 0; i < 5; i++) {
  assert(viz.current[i] >= FW.AXES[i].min && viz.current[i] <= FW.AXES[i].max);
}
const lastGood = Array.from(viz.current);
for (const bad of [[], [NaN,0,0,0,0], [Infinity,0,0,0,0], null, [1,2]]) {
  viz.setAngles(bad, true);
  assert.deepStrictEqual(Array.from(viz.current), lastGood);
}
viz.setTargets([1e20, -1e20, 1e20, -1e20, 1e20]);
for (const dt of [-1000, Infinity, NaN, 1e10, 16, 16]) viz.frame(dt);
for (let i = 0; i < 5; i++) {
  assert(Number.isFinite(viz.display[i]));
  assert(viz.display[i] >= FW.AXES[i].min && viz.display[i] <= FW.AXES[i].max);
  assert(viz.target[i] >= FW.AXES[i].min && viz.target[i] <= FW.AXES[i].max);
}
console.log("ArmViz: homing/noisy counters bounded; invalid samples retain pose; frame timing stays finite");

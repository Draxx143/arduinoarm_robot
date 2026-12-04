#!/usr/bin/env node
/* SPDX-License-Identifier: MIT
 * Visitor-level smoke test for the standalone offline exhibition demo.
 * Loads the actual generated HTML in a real DOM (jsdom), with no server and
 * no Electron shim. Optional: skips cleanly when jsdom is not installed. */
"use strict";
const fs = require("fs");
const path = require("path");
const { createRequire } = require("module");
const ROOT = path.resolve(__dirname, "..");
const DEMO = path.join(ROOT, "exhibition-demo", "AXIS5-Exhibition-Simulator.html");

function findJsdom() {
  for (const base of [path.join(ROOT, "tools", "node_modules"), path.join(ROOT, "node_modules")]) {
    try { return createRequire(path.join(base, "_x.js"))("jsdom"); } catch (e) { /* next */ }
  }
  try { return require("jsdom"); } catch (e) { return null; }
}
const jsdom = findJsdom();
if (!jsdom) {
  console.log("SKIP: jsdom is not installed (cd tools && npm install)");
  process.exit(0);
}
if (!fs.existsSync(DEMO)) {
  console.error("FAIL: generated demo missing — run python3 tools/build_exhibition_demo.py");
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log("  ✔ " + label); }
  else { fail++; console.log("  ✘ " + label + (extra ? " — " + extra : "")); }
}

(async () => {
  const errors = [];
  const vc = new jsdom.VirtualConsole();
  vc.on("jsdomError", (e) => {
    const msg = String((e && e.message) || e);
    if (!/Not implemented: HTMLCanvasElement|Not implemented: navigation|Could not load img/i.test(msg)) errors.push(msg);
  });
  vc.on("error", (e) => errors.push(String(e)));

  const dom = await jsdom.JSDOM.fromFile(DEMO, {
    runScripts: "dangerously",
    resources: "usable",
    pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse(w) {
      /* Three.js scene graph and URDF math are exercised without a GPU.
       * Production uses the real WebGLRenderer; the test renderer only
       * records calls so the same standalone HTML runs in jsdom. */
      w.__ARM3D_TEST__ = {
        rendererFactory: function () {
          return {
            calls: 0,
            setPixelRatio: function () {},
            setClearColor: function () {},
            setSize: function () {},
            render: function () { this.calls++; },
          };
        },
      };
      const f = function () { return A; };
      const A = new Proxy(f, {
        get: (t, k) => {
          if (k === "clearRect") return () => {};
          if (k === Symbol.toPrimitive) return () => 0;
          if (k === Symbol.iterator) return function* () {};
          if (k === "length") return 0;
          if (k === "then") return undefined;
          return A;
        },
        apply: () => A,
        set: () => true,
        has: () => true,
      });
      w.HTMLCanvasElement.prototype.getContext = () => A;
      w.HTMLElement.prototype.scrollIntoView = () => {};
    },
  });
  const w = dom.window;
  const d = w.document;
  const $ = (id) => d.getElementById(id);
  const click = (id) => { const el = $(id); if (!el) throw new Error("missing #" + id); el.click(); };
  const tab = async (name) => {
    const b = d.querySelector('.tab-btn[data-tab="' + name + '"]');
    b.click();
    await sleep(40);
    return b.classList.contains("active") && $("tab-" + name).classList.contains("active");
  };

  await sleep(650);
  console.log("\n── Standalone package ──");
  ok(w.eval("EXHIBITION_MODE === true"), "loads in exhibition mode from file://");
  ok(w.eval("S.mode") === "sim" && !!w.eval("S.sim"), "simulator starts automatically without Electron or hardware");
  ok($("exhibitGuide") && /EXHIBITION SIMULATOR/.test($("simBanner").textContent), "visitor guide and simulated-hardware banner are visible");
  ok($("appVersion").textContent === "offline exhibition", "footer identifies the offline exhibition build");
  ok(!d.querySelector("script[src], link[rel=stylesheet][href], img[src]"), "no external scripts, stylesheets or images are requested");

  console.log("\n── URDF 3D digital twin ──");
  ok(w.eval("arm3d && arm3d.ready === true"), "3D digital twin initialises from the embedded URDF model");
  ok(w.eval("arm3d.model.source") === "arm5_description/urdf/arm5.urdf.xacro", "model identifies its arm5_description xacro source");
  ok(w.eval("arm3d.model.links.length") === 7 && w.eval("arm3d.model.joints.length") === 6,
     "all 7 URDF links and 6 joints are present");
  ok(w.eval("arm3d.jointPivots.length") === 5, "five movable URDF joints are bound to the five UI axes");
  ok(/^[0-9a-f]{64}$/.test(w.eval("arm3d.model.sourceSha256")), "model carries a source fingerprint");
  w.eval("arm3d.setAngles([10, 30, 20, -15, 40], true)");
  const mapped = w.eval("arm3d.getJointAngles()");
  const expected = [10, 60, 20, -15, 40];
  ok(mapped.every((v, i) => Math.abs(v - expected[i]) < 0.05),
     "firmware angles map onto URDF axes with the shoulder zero-pose offset",
     mapped.map((v) => v.toFixed(1)).join(", "));
  click("btn3dTop");
  ok(w.eval("arm3d.view.phi") < 0.1, "Top view button drives the 3D camera");
  click("btn3dFront");
  ok(Math.abs(w.eval("arm3d.view.phi") - Math.PI / 2) < 0.05, "Front view button drives the 3D camera");
  click("btn3dIso");
  ok(Math.abs(w.eval("arm3d.view.radius") - w.eval("arm3d.homeRadius")) < 0.001, "Iso button restores the home view");
  ok($("arm3dCanvas").style.display !== "none", "3D viewport is visible in the Motion tab");

  console.log("\n── Exhibition controls ──");
  click("btnConnect");
  await sleep(80);
  ok(w.eval("S.mode") === "sim" && /simulated hardware only/.test($("consoleBox").textContent),
     "Connect Arduino is safely blocked; the simulator keeps running");

  console.log("\n── All tabs ──");
  for (const name of ["motion", "kin", "memory", "sched", "help"]) {
    ok(await tab(name), "visitor can open the " + name + " tab");
  }
  for (const name of ["motion", "kin", "memory", "sched", "help"]) {
    const guideButton = d.querySelector('[data-exhibit-tab="' + name + '"]');
    guideButton.click();
    await sleep(30);
    ok($("tab-" + name).classList.contains("active"), "guide shortcut opens " + name);
  }

  console.log("\n── Motion & safety ──");
  await tab("motion");
  w.eval("send(Cmd.homeAll())");
  let homed = false;
  for (let i = 0; i < 120; i++) {
    await sleep(100);
    if (w.eval("S.sim.allHomed()")) { homed = true; break; }
  }
  ok(homed, "Home All runs the simulator homing sequence to completion");
  const sliders = d.querySelectorAll("#jointsList input[type=range]");
  ok(sliders.length === 5, "all five joint sliders are present");
  $("swLive").checked = true;
  const j1 = $("jSlider0");
  j1.value = "35";
  j1.dispatchEvent(new w.Event("input", { bubbles: true }));
  await sleep(700);
  const j1deg = w.eval("S.sim.getAnglesDeg()[0]");
  ok(j1deg > 5 && j1deg <= 35.1, "dragging J1 moves the simulated joint smoothly", "J1=" + j1deg.toFixed(1));
  ok(Math.abs(w.eval("arm3d.currentDeg[0]") - j1deg) < 0.2,
     "3D digital twin follows the same live simulator joint angles", "3D J1=" + w.eval("arm3d.currentDeg[0]").toFixed(1));
  click("gripOpen");
  await sleep(400);
  const openGrip = w.eval("S.sim.getGripDeg()");
  click("gripClose");
  await sleep(1600);

  const closeGrip = w.eval("S.sim.getGripDeg()");
  ok(Math.abs(openGrip - w.eval("FW.GRIP.open")) < 0.5 && Math.abs(closeGrip - w.eval("FW.GRIP.close")) < 0.5,
     "gripper Open/Close drives simulated servo endpoints", openGrip.toFixed(1) + " -> " + closeGrip.toFixed(1));
  click("btnGotoCalc");
  await sleep(60);
  ok($("gotoResult").textContent.trim() !== "—" && /IK|solution|reachable|Joint|°/i.test($("gotoResult").textContent),
     "Go to XYZ solves against simulated joint state", $("gotoResult").textContent.trim().slice(0, 90));
  click("btnGotoGo");
  await sleep(900);
  ok(w.eval("S.mode") === "sim", "Go to XYZ executes through the simulator without a serial link");
  click("btnMoveAll");
  await sleep(200);
  ok(w.eval("S.mode") === "sim", "Move All executes in simulator mode");
  const poseRun = d.querySelector("#demoPosesList button.amber");
  ok(!!poseRun, "firmware demo poses are populated");
  if (poseRun) { poseRun.click(); await sleep(250); }
  ok(w.eval("S.sim.target").some((v, i) => Math.abs(v - w.eval("S.sim.pos[" + i + "]")) > 1), "a demo pose commands simulated motion");

  click("btnEstop");
  await sleep(100);
  ok(w.eval("S.sim.estopped") === true, "E-STOP latches simulated safety state");
  w.eval("send(Cmd.reset())");
  await sleep(80);
  ok(w.eval("S.sim.estopped") === false, "RESET clears simulated E-STOP");

  console.log("\n── Kinematics ──");
  await tab("kin");
  $("ikX").value = "210"; $("ikY").value = "20"; $("ikZ").value = "40";
  click("btnIKCalc");
  await sleep(80);
  ok(/°|IK|solution|reachable|joint/i.test($("ikResult").textContent) && $("ikResult").textContent.trim() !== "—",
     "IK calculator returns a solution");
  click("btnFKFromCurrent");
  click("btnFKSend");
  await sleep(80);
  ok($("fkResult").textContent.trim() !== "—", "FK calculator reports the simulated tool position");
  click("btnIKSend");
  await sleep(200);
  ok(w.eval("S.mode") === "sim", "IK target can be sent to the simulated arm");

  console.log("\n── Memory, sequencer & teach ──");
  await tab("memory");
  const save = d.querySelector("#slotsGrid button.green");
  const load = d.querySelector("#slotsGrid button.teal");
  ok(!!save && !!load, "position slots expose SAVE and LOAD");
  if (save) { save.click(); await sleep(100); }
  if (load) { load.click(); await sleep(250); }
  ok(w.eval("S.mode") === "sim", "slot save/load uses simulator state");
  click("btnSeqAdd");
  click("btnSeqAdd");
  await sleep(80);
  const seqItems = w.eval("S.seq.items.length");
  ok(seqItems >= 2, "program sequencer accepts multiple poses", "items=" + seqItems);
  click("btnSeqPlay");
  await sleep(350);
  ok(w.eval("S.seq.playing") === true || /step|run/i.test($("seqProgress").textContent), "program sequencer starts playback");
  click("btnSeqStop");
  click("btnTeachStart");
  click("btnTeachStep");
  await sleep(100);
  click("btnTeachCount");
  click("btnTeachStop");
  await sleep(100);
  ok(w.eval("S.mode") === "sim", "teach record/step/count/finish commands are accepted");

  console.log("\n── Scheduler, power & console ──");
  await tab("sched");
  $("timMs").value = "1000";
  $("timAxis").value = "1";
  $("timDeg").value = "12";
  click("btnTimerSet");
  await sleep(100);
  ok(w.eval("S.timersLocal.length") > 0 || w.eval("S.sim.timers.length") > 0, "timer is scheduled in the simulator");
  click("btnTimersCount");
  click("btnClearTimers");
  click("btnSleep");
  await sleep(100);
  ok(w.eval("S.sim.sleeping") === true, "Sleep puts the simulated controller to sleep");
  click("btnWake");
  await sleep(100);
  ok(w.eval("S.sim.sleeping") === false, "Wake restores the simulated controller");
  click("btnAck");
  await sleep(60);
  ok(w.eval("S.sim.ackMode") === true, "ACK toggle round-trips through the simulator protocol");
  click("btnAck");
  $("cmdInput").value = "status";
  click("btnSend");
  await sleep(120);
  ok(/System Status|State:|Axis 1/.test($("consoleBox").textContent), "serial console returns a simulated status report");
  $("cmdInput").value = "deg 2 18";
  click("btnSend");
  let consoleJ2 = w.eval("S.sim.getAnglesDeg()[1]");
  for (let i = 0; i < 40; i++) {
    await sleep(100);
    consoleJ2 = w.eval("S.sim.getAnglesDeg()[1]");
    if (Math.abs(consoleJ2 - 18) < 0.5) break;
  }
  ok(Math.abs(consoleJ2 - 18) < 1, "console command moves the simulated joint", "J2=" + consoleJ2.toFixed(1));
  if (Math.abs(consoleJ2 - 18) >= 1) {
    console.log("DEBUG", w.eval("JSON.stringify({state:S.sim.state,target:S.sim.target,pos:S.sim.pos,vel:S.sim.vel,estop:S.sim.estopped,sleep:S.sim.sleeping,playing:S.sim.playing,enabled:S.sim.enabled})"));
    console.log("CONSOLE", $("consoleBox").textContent.slice(-1800));
  }

  console.log("\n── Exhibition reset ──");
  const beforeReset = w.eval("S.sim.getAnglesDeg()[1]");
  ok(Math.abs(beforeReset - 18) < 1, "visitor action changed state before reset", "J2=" + beforeReset.toFixed(1));
  // jsdom does not implement navigation. Verify the reset control is wired and
  // that a fresh simulator instance is the same clean path used after reload.
  ok(!!$("exhibitReset"), "Reset demo control is present for the next visitor");
  w.eval("stopSim(); startSim(); syncSimFrame(true)");
  await sleep(100);
  ok(w.eval("S.sim.getAnglesDeg()").every((v) => Math.abs(v) < 0.01) && w.eval("S.sim.homed").every((v) => v === false),
     "fresh simulator restores the initial un-homed zero pose");

  click("exhibitWelcome");
  let welcomeHomed = false;
  for (let i = 0; i < 150; i++) {
    await sleep(100);
    if (w.eval("S.sim.allHomed()") && /welcome pose/i.test($("exhibitStatus").textContent)) {
      welcomeHomed = true;
      break;
    }
  }
  ok(welcomeHomed, "Welcome motion homes the arm and starts a visible demo pose");

  ok(errors.length === 0, "no uncaught browser/script errors during the visitor session",
     errors.slice(0, 3).join(" | "));
  console.log("\nResult: " + pass + " passed, " + fail + " failed");
  dom.window.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error("FAIL:", e && e.stack || e);
  process.exit(1);
});

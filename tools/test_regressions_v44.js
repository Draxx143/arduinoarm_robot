#!/usr/bin/env node
/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Draxx143 — AXIS-5 Robot Arm
 * https://github.com/Draxx143/arduinoarm_robot */
/* =====================================================================
 * Regression test suite for v1.0.44 GUI + Simulator + Serial Hardening:
 *  1) CRC-8-ATM framing/unframing parity in both core.js & firmware.js
 *  2) Smooth continuous C0 simulator motion (no teleporting on move/deg,
 *     mid-flight retargeting preserves velocity, quintic traj line,
 *     smooth gripper servo physics, degree-based timer)
 *  3) Real JSDOM Web GUI + Desktop App checks:
 *     - ArmViz 60 FPS direct sync (viz.setAngles fixed, _dirty idle skip)
 *     - Live slider input streaming in simulator mode
 *     - ACK toggle (default OFF, clean toggle, non-inverted feedback)
 *     - Legacy board compatibility (v1.0.35: plain unframed TX, local ACK
 *       fallback without Unknown toast, status-block slider sync, auto
 *       reset-before-home under ESTOP)
 *     - Physical USB unplug / disconnect hygiene (zero error spam, clean
 *       state transition to off, timers cleared, post-disconnect write()
 *       resolves false cleanly)
 * ===================================================================== */
"use strict";

const fs = require("fs");
const http = require("http");
const path = require("path");
const { createRequire } = require("module");

const ROOT = path.resolve(__dirname, "..");

let PASS = 0, FAIL = 0;
const fails = [];
function ok(cond, msg, extra) {
  if (cond) {
    PASS++;
    console.log("  ✔ " + msg);
  } else {
    FAIL++;
    fails.push(msg + (extra ? ` (${extra})` : ""));
    console.log("  ✘ " + msg + (extra ? ` — ${extra}` : ""));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadSimBundle(fwFile, simFile) {
  const fwSrc = fs.readFileSync(path.join(ROOT, fwFile), "utf8");
  const simSrc = fs.readFileSync(path.join(ROOT, simFile), "utf8");
  /* eslint-disable-next-line no-new-func */
  return new Function(fwSrc + "\n" + simSrc + "\nreturn { FW, Kin, Cmd, Parse, SimFirmware };")();
}

function findJsdom() {
  const candidates = [
    path.join(ROOT, "node_modules"),
    path.join(ROOT, "tools", "node_modules"),
    path.join(process.env.HOME || "/root", "guitest", "node_modules"),
    path.join(process.env.HOME || "/root", "node_modules"),
  ];
  for (const base of candidates) {
    try {
      const req = createRequire(path.join(base, "_x.js"));
      return req("jsdom");
    } catch (e) { /* next */ }
  }
  try { return require("jsdom"); } catch (e) { return null; }
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
};

function startStatic() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let p = decodeURIComponent(req.url.split("?")[0]);
      if (p.endsWith("/")) p += "index.html";
      const file = path.join(ROOT, p);
      if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404); res.end("nope"); return;
      }
      res.writeHead(200, {
        "Content-Type": MIME[path.extname(file)] || "application/octet-stream",
        "Cache-Control": "no-store",
      });
      res.end(fs.readFileSync(file));
    });
    srv.listen(0, "127.0.0.1", () => resolve({ srv, port: srv.address().port }));
  });
}

async function testSimAndProtocol(label, fwFile, simFile) {
  console.log(`\n── ${label}: CRC-8 & Continuous Physics ──`);
  const { FW, Parse, SimFirmware } = loadSimBundle(fwFile, simFile);

  /* 1. CRC-8-ATM standard check ("123456789" -> 0xF4) & frame/unframe */
  ok(FW.crc8("123456789") === 0xF4, `${label}: CRC-8-ATM("123456789") === 0xF4`);
  const framed = FW.frameCmd("deg 1 45");
  const unframed = FW.unframeCmd(framed);
  ok(framed.startsWith("$deg 1 45*") && unframed.framed && unframed.ok && unframed.cmd === "deg 1 45",
     `${label}: frameCmd/unframeCmd round-trip (${framed})`);
  ok(FW.unframeCmd("$deg 1 45*00").ok === false, `${label}: tampered CRC rejected`);
  const capsEv = Parse.line("Caps: CRC8,ACK,POS,GRIP,NVM");
  ok(capsEv && capsEv.type === "caps" && capsEv.caps.includes("CRC8") &&
     capsEv.caps.includes("ACK") && capsEv.caps.includes("NVM"),
     `${label}: Parse.line parses Caps: header including NVM`);
  const nvmEv = Parse.line(">> NVM: restored (EEPROM, homed=5/5)");
  ok(nvmEv && nvmEv.type === "nvmRestored" && nvmEv.source === "EEPROM" && nvmEv.homed === 5 && nvmEv.total === 5,
     `${label}: Parse.line parses >> NVM: restored (...)`);
  ok(Parse.line(">> NVM: state saved")?.type === "nvmSaved" &&
     Parse.line(">> NVM: saved state cleared - re-home required")?.type === "nvmCleared",
     `${label}: Parse.line parses nvmSaved and nvmCleared`);

  /* 1b. +50% joint speed, acceleration & homing speed across all 5 axes */
  const maxSpeeds = FW.AXES.map((a) => a.maxSpeed).join(",");
  const accels = FW.AXES.map((a) => a.accel).join(",");
  const homeSpeeds = FW.AXES.map((a) => a.homingSpeed).join(",");
  ok(maxSpeeds === "3000,3000,1500,1500,1500" &&
     accels === "9000,7500,4500,6000,6000" &&
     homeSpeeds === "1350,1350,900,1050,1050",
     `${label}: +50% joint speeds/accels/homingSpeeds synced (${maxSpeeds})`);

  /* 2. Smooth continuous C0 motion & non-teleporting POS */
  const rx = [];
  const sim = new SimFirmware((l) => rx.push(l));
  ok(sim.ackMode === false, `${label}: SimFirmware ackMode defaults to false`);
  sim.handle("deg 1 60");
  ok(Math.abs(sim.getAnglesDeg()[0]) < 0.01,
     `${label}: 'deg 1 60' does NOT teleport immediately before tick()`);

  /* Step at 60 FPS for 0.3s -> should be smoothly mid-flight with positive velocity */
  let prevDeg = 0;
  let monotonic = true;
  let maxJumpDeg = 0;
  for (let k = 0; k < 18; k++) {
    sim.tick(1 / 60);
    const d = sim.getAnglesDeg()[0];
    if (d < prevDeg - 1e-6) monotonic = false;
    maxJumpDeg = Math.max(maxJumpDeg, d - prevDeg);
    prevDeg = d;
  }
  const midDeg = sim.getAnglesDeg()[0];
  const midVel = sim.vel[0];
  ok(monotonic && midDeg > 2 && midDeg < 58 && maxJumpDeg < 2.0,
     `${label}: smooth 60 FPS ramp without jumps (mid=${midDeg.toFixed(1)}°, maxStep=${maxJumpDeg.toFixed(2)}°)`);

  /* Mid-flight POS query must report ACTUAL position, not target! */
  rx.length = 0;
  sim.handle("pos");
  const posLine = rx.find((l) => l.startsWith(">> POS "));
  const reportedJ1 = posLine ? parseFloat(posLine.replace(">> POS ", "").split(",")[0]) : NaN;
  ok(Math.abs(reportedJ1 - midDeg) < 0.2,
     `${label}: mid-flight 'pos' reports actual pos (${reportedJ1}°) instead of teleporting to 60°`);

  /* Mid-flight retarget preserves velocity C0 continuity */
  sim.handle("deg 1 45");
  sim.tick(1 / 60);
  ok(midVel > 0 && Math.abs(sim.vel[0] - midVel) < FW.AXES[0].accel * (1 / 60) * 1.5,
     `${label}: mid-flight retarget preserves C0 velocity continuity`);

  for (let k = 0; k < 180; k++) sim.tick(1 / 60);
  ok(Math.abs(sim.getAnglesDeg()[0] - 45) < 0.05 && sim.vel[0] === 0,
     `${label}: settles cleanly on retargeted 45°`);

  /* 3. Smooth minimum-jerk traj line */
  sim.handle("traj line 0 40 20 10 -10 1000");
  ok(Math.abs(sim.getAnglesDeg()[1]) < 0.05, `${label}: 'traj line' starts smoothly from current pose`);
  for (let k = 0; k < 30; k++) sim.tick(1 / 60); // ~0.5s
  const halfJ2 = sim.getAnglesDeg()[1];
  ok(halfJ2 > 10 && halfJ2 < 30, `${label}: 'traj line' interpolates smoothly at t=0.5s (J2=${halfJ2.toFixed(1)}°)`);
  for (let k = 0; k < 40; k++) sim.tick(1 / 60);
  ok(Math.abs(sim.getAnglesDeg()[1] - 40) < 0.1 && Math.abs(sim.getAnglesDeg()[0] - 0) < 0.1,
     `${label}: 'traj line' reaches exact multi-axis endpoint`);

  /* 4. Smooth Gripper physics */
  const g0 = sim.getGripDeg();
  sim.handle("close");
  ok(Math.abs(sim.getGripDeg() - g0) < 0.01, `${label}: gripper 'close' does not teleport`);
  for (let k = 0; k < 30; k++) sim.tick(1 / 60);
  const gMid = sim.getGripDeg();
  ok(gMid > g0 + 2 && gMid < FW.GRIP.close - 2, `${label}: gripper glides smoothly (mid=${gMid.toFixed(1)}°)`);

  /* 5. CRC-framed command in SimFirmware */
  rx.length = 0;
  sim.handle(FW.frameCmd("ack on"));
  ok(sim.ackMode === true && rx.some((l) => l.includes(">> Ack mode ON")),
     `${label}: SimFirmware accepts CRC-framed commands & enables ACK`);
  rx.length = 0;
  sim.handle("$deg 1 10*00");
  ok(rx.some((l) => l.includes("!! CRC_ERR")), `${label}: SimFirmware rejects bad CRC with !! CRC_ERR`);
}

async function testLiveFollow(w, label) {
  const saved = w.eval("({mode:S.mode,caps:S.caps,crc:S.crcCapable,deg:S.degMode,write:S.serial.write,live:document.getElementById('swLive').checked})");
  w.__followWrites = [];
  w.eval("S.mode='serial'; S.caps=new Set(['FOLLOW']); S.crcCapable=false; S.degMode=true; S.serial.write=async function(line){window.__followWrites.push(line);return true;};");
  const live = w.document.getElementById("swLive");
  live.checked = true;
  const slider = w.document.getElementById("jSlider0");
  const input = (value) => { slider.value = String(value); slider.dispatchEvent(new w.Event('input', {bubbles:true})); };
  const follows = () => w.__followWrites.filter(line => /^follow /.test(line));
  input(10);
  ok(follows().length === 1 && /^follow 1 10$/.test(follows()[0]), `${label}: first input sends FOLLOW immediately, without waiting for release`);
  input(20); input(30);
  ok(Math.abs(w.eval("S.targets[0]") - 30) < 0.01, `${label}: every slider input updates target immediately`);
  await sleep(190);
  ok(follows().length === 2 && follows()[1] === 'follow 1 30', `${label}: unchanged 160ms coalescer transmits newest target (not old positions)`);
  input(40); input(50);
  w.eval("send('stop')");
  const afterStop = follows().length;
  await sleep(190);
  ok(follows().length === afterStop, `${label}: STOP drops unsent trailing live targets`);
  input(60); input(70);
  live.checked = false; live.dispatchEvent(new w.Event('change'));
  const afterOff = follows().length;
  await sleep(190);
  ok(follows().length === afterOff, `${label}: turning live follow off drops pending targets`);
  w.eval("S.degMode=false; sendJointTarget(0,500)");
  const stepAngle = Number(follows().slice(-1)[0].split(' ')[2]);
  ok(Math.abs(w.eval(`Kin.degToSteps(0,${stepAngle})`) - 500) < 0.01, `${label}: steps-mode target is converted without tenth-degree rounding loss`);
  w.eval("S.caps=null; S.degMode=true; sendJointTarget(0,10)");
  ok(w.__followWrites.some(line => /^deg 1 10$/.test(line)), `${label}: firmware without FOLLOW receives legacy deg, never unsupported follow`);
  w.eval("cancelLiveJointSends()");
  w.__savedFollow = saved;
  w.eval("S.mode=window.__savedFollow.mode; S.caps=window.__savedFollow.caps; S.crcCapable=window.__savedFollow.crc; S.degMode=window.__savedFollow.deg; S.serial.write=window.__savedFollow.write; document.getElementById('swLive').checked=window.__savedFollow.live;");
}

async function testDomScenarios(JSDOM, VirtualConsole, port) {
  async function openPage(page, beforeFn) {
    const vc = new VirtualConsole();
    let renderCount = 0;
    const dom = await JSDOM.fromURL(`http://127.0.0.1:${port}/${page}`, {
      runScripts: "dangerously",
      resources: "usable",
      pretendToBeVisual: true,
      virtualConsole: vc,
      beforeParse(w) {
        const f = function () { return A; };
        const A = new Proxy(f, {
          get: (t, k) => {
            if (k === "clearRect") return () => { renderCount++; };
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
        if (beforeFn) beforeFn(w);
      },
    });
    await sleep(700);
    return { dom, getRenderCount: () => renderCount };
  }

  /* ---- A. Web GUI: ArmViz direct sync, idle skip, live slider drag, ACK, unplug ---- */
  console.log("\n── Web GUI (gui/index.html) DOM Regressions ──");
  {
    let loseDevice = null;
    const written = [];
    const { dom, getRenderCount } = await openPage("gui/index.html", (w) => {
      let ctrl = null;
      const fakePort = {
        getInfo: () => ({ usbVendorId: 0x2341, usbProductId: 0x0042 }),
        open: async () => {},
        setSignals: async () => {},
        close: async () => {},
        readable: new ReadableStream({
          start(c) {
            ctrl = c;
            setTimeout(() => {
              c.enqueue(new TextEncoder().encode(
                "AXIS-5 Firmware v1.0.48\n" +
                "Caps: CRC8,ACK,POS,GRIP,NVM\n" +
                ">> NVM: restored (EEPROM, homed=5/5)\n" +
                ">> POS 25.0,30.0,20.0,-15.0,40.0\n" +
                ">> GRIP 95.0\n" +
                ">> System ready!\n"
              ));
            }, 20);
          },
        }),
        writable: new WritableStream({
          write(chunk) {
            written.push(new TextDecoder().decode(chunk));
          },
        }),
      };
      loseDevice = () => {
        if (ctrl) ctrl.error(new Error("NetworkError: The device has been lost."));
      };
      w.navigator.serial = {
        getPorts: async () => [fakePort],
        requestPort: async () => fakePort,
        addEventListener: () => {},
      };
    });
    const w = dom.window;
    const doc = w.document;

    /* Start simulator & verify viz.setAngles actually drives ArmViz! */
    if (w.eval("S.mode") !== "sim") w.eval("startSim()");
    await sleep(150);
    const sl0 = doc.getElementById("jSlider0");
    doc.getElementById("swLive").checked = true;
    sl0.value = "35";
    sl0.dispatchEvent(new w.Event("input", { bubbles: true }));
    await sleep(300);
    const vizTarg0 = w.eval("viz.target[0]");
    const simDeg0 = w.eval("S.sim.getAnglesDeg()[0]");
    ok(Math.abs(vizTarg0 - 35) < 0.5 && simDeg0 > 3,
       `Web GUI: live slider 'input' streams smoothly to SimFirmware & ArmViz (sim=${simDeg0.toFixed(1)}°, vizTarget=${vizTarg0.toFixed(1)}°)`);

    /* Wait until stationary, then verify ArmViz _dirty skips idle canvas redraws */
    await sleep(1200);
    const rc1 = getRenderCount();
    await sleep(300);
    const rc2 = getRenderCount();
    ok(rc2 - rc1 <= 2, `Web GUI: ArmViz skips redundant canvas redraws when stationary (renders=${rc2 - rc1})`);

    await testLiveFollow(w, "Web GUI");

    /* ACK button toggle in simulator */
    doc.getElementById("btnAck").click();
    await sleep(80);
    ok(w.eval("S.ackOn === true && S.sim.ackMode === true"), "Web GUI: btnAck enables ACK mode cleanly");
    doc.getElementById("btnAck").click();
    await sleep(80);
    ok(w.eval("S.ackOn === false && S.sim.ackMode === false"), "Web GUI: btnAck disables ACK mode cleanly");

    /* Connect Web Serial v1.0.48 -> verify Caps + NVM restore keeps READY + pose without re-homing */
    w.eval("stopSim()");
    await w.eval("toggleSerial()");
    await sleep(250);
    ok(w.eval("S.mode === 'serial' && S.crcCapable === true"),
       "Web GUI: Caps header enables automatic CRC-8 command framing");
    ok(w.eval("S.state === 'READY' && S.axes.every((a) => a.homed === true)"),
       "Web GUI: board NVM restore during boot keeps UI in READY with all 5 axes homed (no re-homing needed)");
    ok(w.eval("Math.abs(S.axes[0].deg - 25) < 0.2 && Math.abs(S.axes[4].deg - 40) < 0.2 && Math.abs(S.gripDeg - 95) < 0.2"),
       "Web GUI: boot POS + GRIP restore syncs joint & gripper sliders immediately on reconnect");
    written.length = 0;
    w.eval("send('deg 1 15')");
    await sleep(60);
    ok(written.some((s) => /^\$deg 1 15\*[0-9A-F]{2}\r?\n$/.test(s)),
       `Web GUI: serial TX uses $cmd*CRC8 framing (${JSON.stringify(written[0] || "").trim()})`);

    /* Verify an unrelated Unknown command within <330ms of a pos poll NEVER falsely disables POS */
    w.eval("S._lastPosPollAt = Date.now(); rxLine('> bogus'); rxLine(\"Unknown command - send 'help'\");");
    ok(w.eval("S.posUnsupported === false && S.posTimer !== null"),
       "Web GUI: unrelated 'Unknown command' never triggers false \"no 'pos' channel\" warning");

    /* Simulate physical USB unplug */
    const errsBefore = Array.from(doc.querySelectorAll("#consoleBox .err")).length;
    loseDevice();
    await sleep(200);
    const errsAfter = Array.from(doc.querySelectorAll("#consoleBox .err")).length;
    const writeAfterUnplug = await w.eval("S.serial.write('status')");
    ok(w.eval("S.mode === 'off' && S.pollTimer === null && S.posTimer === null"),
       "Web GUI: physical USB unplug transitions cleanly to 'off' and stops all poll timers");
    ok(errsAfter === errsBefore && writeAfterUnplug === false,
       "Web GUI: physical USB unplug produces zero error spam and write() returns false cleanly");
    dom.window.close();
  }

  /* ---- B. Desktop App: Legacy Firmware Compatibility + IPC Unplug Hygiene ---- */
  console.log("\n── Desktop App (desktop-app/renderer/index.html) Legacy Compat & Unplug ──");
  {
    const txLog = [];
    const ipcListeners = {};
    const { dom } = await openPage("desktop-app/renderer/index.html", (w) => {
      w.electronAPI = {
        isElectron: true,
        appVersion: "1.0.62",
        serialDriverAvailable: async () => false,
        serialStats: async () => ({ mainRx: 120, kind: "py" }),
        portHolders: async () => ({ pids: [], procs: [] }),
        listSystemPorts: async () => ["/dev/ttyUSB0"],
        expectPort: () => {}, onPortList: () => {}, onPortAdded: () => {}, onPortRemoved: () => {},
        choosePort: () => {}, cancelChoose: () => {},
        versions: { electron: "test", node: "test", chrome: "test" },
        ipcSerial: {
          list: async () => ({ ports: [{ path: "/dev/ttyUSB0", friendly: "CH340", vid: "1a86", pid: "7523" }] }),
          open: async () => {
            setTimeout(() => {
              const emit = (s) => ipcListeners.data && ipcListeners.data(Buffer.from(s, "utf8").toString("base64"));
              emit("AXIS-5 Firmware v1.0.35\n=== System Status ===\nState: Emergency Stop\nFW: v1.0.35\n");
              emit("Axis 1: 444 (10.0°), Homed=Y, En=Y, Mov=N, ES=Open\n");
              emit("======================\n");
            }, 30);
            return { id: 77 };
          },
          write: async (id, data) => {
            const line = String(data).trim();
            txLog.push(line);
            setTimeout(() => {
              const emit = (s) => ipcListeners.data && ipcListeners.data(Buffer.from(s, "utf8").toString("base64"));
              if (line === "pos") emit("Unknown command - send 'help'\n");
              else if (/^ack\b/i.test(line)) emit("Unknown command - send 'help'\n");
            }, 15);
            return {};
          },
          close: async () => ({}),
          onData: (fn) => { ipcListeners.data = fn; },
          onError: (fn) => { ipcListeners.error = fn; },
          onClosed: (fn) => { ipcListeners.closed = fn; },
          onNotice: (fn) => { ipcListeners.notice = fn; },
        },
      };
    });
    const w = dom.window;
    const doc = w.document;

    await testLiveFollow(w, "Desktop App");
    await w.eval("connectSystemPort('/dev/ttyUSB0')");
    await sleep(300);
    ok(w.eval("S.mode === 'serial' && S.legacyFw === true && S.crcCapable === false"),
       "Desktop App: detects legacy firmware (v1.0.35) and keeps unframed plain TX");
    ok(txLog.includes("speed 150"),
       "Desktop App: automatically sends 'speed 150' (+50% speed boost) to legacy firmware on connect");
    ok(!/no 'pos' channel/i.test((doc.getElementById("portHint") || {}).textContent || ""),
       "Desktop App: pre-POS legacy firmware syncs via status without false \"no 'pos' channel\" error");
    ok(Math.abs(parseFloat(doc.getElementById("jSlider0").value) - 10) < 0.5,
       "Desktop App: syncs joint sliders from legacy status block when POS is unavailable");

    /* Clicking ACK on legacy firmware falls back to localAckMode cleanly without Unknown command toast */
    doc.getElementById("btnAck").click();
    await sleep(150);
    ok(w.eval("S.localAckMode === true"),
       "Desktop App: falls back to localAckMode when legacy firmware rejects 'ack on'");

    /* Sending 'home' under ESTOP on legacy firmware auto-prepends 'reset' */
    txLog.length = 0;
    w.eval("send('home')");
    await sleep(100);
    ok(txLog[0] === "reset" && txLog[1] === "home",
       `Desktop App: auto-sends 'reset' before 'home' under ESTOP on legacy firmware (${JSON.stringify(txLog)})`);

    /* Abrupt USB device-lost error followed by close -> zero error spam */
    const errCount0 = Array.from(doc.querySelectorAll("#consoleBox .err")).length;
    if (ipcListeners.error) ipcListeners.error("Input/output error [Errno 5]");
    if (ipcListeners.closed) ipcListeners.closed({ unexpected: true, reason: "disconnected" });
    await sleep(120);
    const errCount1 = Array.from(doc.querySelectorAll("#consoleBox .err")).length;
    ok(w.eval("S.mode === 'off' && S.pollTimer === null && S.posTimer === null") && errCount1 === errCount0,
       "Desktop App: abrupt EIO disconnect closes cleanly without console error spam");
    dom.window.close();
  }
}

async function main() {
  console.log("=== Regression Suite v1.0.44: Physics, CRC-8, ACK, Legacy Compat & Unplug ===");
  await testSimAndProtocol("Desktop Core/Sim", "desktop-app/renderer/js/core.js", "desktop-app/renderer/js/sim.js");
  await testSimAndProtocol("Web Firmware/Sim", "gui/js/firmware.js", "gui/js/sim.js");

  const jsdom = findJsdom();
  if (jsdom) {
    const { srv, port } = await startStatic();
    try {
      await testDomScenarios(jsdom.JSDOM, jsdom.VirtualConsole, port);
    } finally {
      srv.close();
    }
  } else {
    console.log("  (jsdom not installed — DOM scenarios skipped)");
  }

  console.log(`\n#  نتیجه: ${PASS} PASS / ${FAIL} FAIL`);
  if (FAIL > 0) {
    for (const f of fails) console.log("  - " + f);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

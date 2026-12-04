/* SPDX-License-Identifier: MIT
 * Offline exhibition layer for the real AXIS-5 desktop renderer.
 * This file is inlined into AXIS5-Exhibition-Simulator.html by
 * tools/build_exhibition_demo.py. It never talks to hardware. */
(function () {
  "use strict";

  let welcomeWatch = null;

  function byId(id) { return document.getElementById(id); }

  function setStatus(text) {
    const el = byId("exhibitStatus");
    if (el) el.textContent = text;
  }

  function gotoTab(name) {
    const btn = document.querySelector('.tab-btn[data-tab="' + name + '"]');
    if (!btn) return;
    btn.click();
    const nav = byId("tabsNav");
    if (nav && typeof nav.scrollIntoView === "function") {
      try { nav.scrollIntoView({ behavior: "smooth", block: "start" }); } catch (e) {}
    }
  }

  function stopWelcomeWatch() {
    if (welcomeWatch) {
      clearInterval(welcomeWatch);
      welcomeWatch = null;
    }
  }

  /* One button that always gives a visitor a visible result: home the
   * simulated arm, wait for the real homing state machine, then run a
   * firmware demo pose. */
  function welcomeMotion() {
    stopWelcomeWatch();
    if (typeof S === "undefined" || typeof send !== "function") return;
    if (S.mode !== "sim") startSim();
    setStatus("Homing all five simulated joints…");
    send(Cmd.homeAll());
    const started = Date.now();
    welcomeWatch = setInterval(function () {
      if (!S.sim || S.mode !== "sim") {
        stopWelcomeWatch();
        setStatus("Simulator stopped — press Simulator in the header.");
        return;
      }
      if (S.sim.allHomed()) {
        stopWelcomeWatch();
        const pose = (FW.DEMO_MOVES[1] || FW.DEMO_MOVES[0]).angles.slice();
        setStatus("Running a welcome pose — watch the arm and joint readouts.");
        goMoveAll(pose);
      } else if (Date.now() - started > 30000) {
        stopWelcomeWatch();
        setStatus("Still working — press E-STOP if you need to interrupt motion.");
      }
    }, 150);
  }

  function resetDemo() {
    stopWelcomeWatch();
    setStatus("Resetting the simulated robot…");
    /* A reload restores every control and all simulator state, not just the
     * joint angles. Nothing is written to a robot or to the network. */
    window.location.reload();
  }

  function buildGuide() {
    if (byId("exhibitGuide")) return;
    const banner = byId("simBanner");
    if (banner) {
      banner.innerHTML = '<span class="pulse-dot"></span>' +
        'EXHIBITION SIMULATOR — the controls below are live; no robot is connected.';
    }

    const guide = document.createElement("section");
    guide.id = "exhibitGuide";
    guide.className = "card exhibit-guide";
    guide.innerHTML = [
      '<div class="exhibit-head">',
      '  <div>',
      '    <span class="exhibit-kicker">OFFLINE EXHIBITION · SIMULATED HARDWARE</span>',
      '    <h2>Try the real AXIS-5 control software</h2>',
      '    <p>Every slider, button, tab and console command drives the built-in firmware simulator. No Arduino, cable, internet or installation is required.</p>',
      '  </div>',
      '  <div class="exhibit-actions">',
      '    <button class="btn green" id="exhibitWelcome" type="button">▶ Welcome motion</button>',
      '    <button class="btn" id="exhibitReset" type="button" title="Restore the starting pose and clear this visitor\'s actions">↻ Reset demo</button>',
      '  </div>',
      '</div>',
      '<div class="exhibit-tour" aria-label="Visitor tour">',
      '  <button type="button" data-exhibit-tab="motion"><b>1 · Motion</b><span>Home, jog joints, gripper, XYZ &amp; poses</span></button>',
      '  <button type="button" data-exhibit-tab="kin"><b>2 · Kinematics</b><span>Solve IK/FK and test reachability</span></button>',
      '  <button type="button" data-exhibit-tab="memory"><b>3 · Memory &amp; Teach</b><span>Save poses, sequence and record motion</span></button>',
      '  <button type="button" data-exhibit-tab="sched"><b>4 · Scheduler &amp; Power</b><span>Timers, sleep/wake and event log</span></button>',
      '  <button type="button" data-exhibit-tab="help"><b>5 · Reference</b><span>Commands and keyboard shortcuts</span></button>',
      '</div>',
      '<div class="exhibit-foot">',
      '  <span><b>Start here:</b> press <b>Welcome motion</b>, then open any tab. Try the console too: <code>status</code>, <code>deg 1 30</code>, <code>home</code>.</span>',
      '  <span class="exhibit-status" id="exhibitStatus">Simulator starting…</span>',
      '</div>',
    ].join("");

    if (banner && banner.parentNode) banner.parentNode.insertBefore(guide, banner.nextSibling);
    else {
      const main = document.querySelector("main.stack") || document.querySelector("main");
      if (main) main.insertBefore(guide, main.firstChild);
    }

    Array.prototype.forEach.call(guide.querySelectorAll("[data-exhibit-tab]"), function (btn) {
      btn.addEventListener("click", function () { gotoTab(btn.getAttribute("data-exhibit-tab")); });
    });
    byId("exhibitWelcome").addEventListener("click", welcomeMotion);
    byId("exhibitReset").addEventListener("click", resetDemo);

    const connect = byId("btnConnect");
    if (connect) connect.title = "Disabled in the offline exhibition build — the simulator is already running.";
    const appVersion = byId("appVersion");
    if (appVersion) appVersion.textContent = "offline exhibition";

    setInterval(function () {
      if (typeof S === "undefined") return;
      if (S.mode === "sim" && S.sim) {
        const homed = S.sim.homed.filter(Boolean).length;
        setStatus("● Simulator live · " + homed + "/5 joints homed · hardware disconnected");
      } else {
        setStatus("Simulator stopped — press ▦ Simulator in the header.");
      }
    }, 1000);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", buildGuide);
  else buildGuide();
})();

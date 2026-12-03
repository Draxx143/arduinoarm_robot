/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Draxx143 — AXIS-5 Robot Arm
 * https://github.com/Draxx143/arduinoarm_robot */
/* ============================================================
 * sim.js — In-app firmware simulator for RobotArm_Firmware.ino
 * High-precision 60 FPS continuous motion physics + 100% parity
 * with v1.0.44 serial protocol (CRC-8, ACK, POS, GRIP, guards).
 * ============================================================ */
"use strict";

class SimFirmware {
  constructor(onLine) {
    this.onLine = onLine;
    this.bootAt = this._monoNow();
    this.resetAll();
  }

  _monoNow() {
    return (typeof performance !== "undefined" && typeof performance.now === "function")
      ? performance.now()
      : Date.now();
  }

  resetAll() {
    this.ackMode = false;
    this.pos = [0, 0, 0, 0, 0];        // steps (float for smooth 60 FPS integration)
    this.target = [0, 0, 0, 0, 0];
    this.vel = [0, 0, 0, 0, 0];
    this.enabled = [true, true, true, true, true];
    this.homed = [false, false, false, false, false];
    this.homingOrder = [...FW.HOMING_ORDER];
    this.state = "INIT";
    this.profile = 1; // NORMAL
    this.speedScale = 1.0;
    this.axisMaxSpeed = FW.AXES.map((a) => a.maxSpeed);
    this.axisAccel = FW.AXES.map((a) => a.accel);
    this.axisHomeSpeed = FW.AXES.map((a) => a.homingSpeed);
    this.sleeping = false;
    this.autoSleep = false;
    this._clockMs = this._monoNow();
    this.lastActivity = this._clockMs;
    this.grip = FW.GRIP.def;
    this.gripTarget = FW.GRIP.def;
    this.gripVel = 0;
    this.gripOn = true;

    this.slots = new Array(FW.MAX_POSITIONS).fill(null);
    this.timers = [];
    this.teachSteps = [];
    this.recording = false;
    this.playing = false;
    this.playIdx = 0;
    this.playNextAt = 0;

    this.demoRunning = false;
    this.demoStep = 0;
    this.demoRepeat = 0;
    this.lastDemoAt = 0;

    this.traj = null; // { startSteps, endSteps, startAt, durationMs }

    this.logEnabled = false;
    this.logRing = [];

    this.homingQueue = [];
    this.homingPhase = null; // {phase:'seek'|'back'|'offset', axis, until, steps}
    this.estopped = false;
    this.nudge = null;
    this._nudgeDone = false;
    this._lastTick = this._clockMs;
  }

  /* ---------- Helpers ---------- */
  emit(line) { if (this.onLine) this.onLine(line); }
  emitMany(lines) { lines.forEach((l) => this.emit(l)); }
  millis() { return Math.max(0, Math.round(this._clockMs - this.bootAt)); }
  mult() { return this.speedScale; }
  isMoving() {
    if (this.traj) return true;
    return this.pos.some((p, i) => Math.abs(p - this.target[i]) > 0.05);
  }
  allHomed() { return this.homed.every((h) => h); }
  setState(s) { this.state = s; }

  getAnglesDeg() {
    return this.pos.map((st, i) => st / FW.AXES[i].stepsPerDeg);
  }

  getGripDeg() {
    return this.grip;
  }

  motionReady() {
    if (this.estopped || this.state === "ESTOP") {
      this.emit("!! E-STOP active - send 'reset' or 'home' first.");
      return false;
    }
    if (this.state === "HOMING" || this.homingPhase) {
      this.emit("!! Busy homing - wait or send 'stop' first.");
      return false;
    }
    if (this.sleeping) {
      this.emit("!! Sleeping - send 'wake' before moving");
      return false;
    }
    return true;
  }

  moveToAxis(i, steps) {
    if (!this.motionReady()) return false;
    const a = FW.AXES[i];
    steps = Math.max(a.soft.min, Math.min(a.soft.max, Math.round(steps)));
    this.traj = null;
    this.target[i] = steps;
    this.lastActivity = this._clockMs;
    return true;
  }

  moveAll(steps5) {
    if (!this.motionReady()) return false;
    this.traj = null;
    for (let i = 0; i < 5; i++) {
      const a = FW.AXES[i];
      this.target[i] = Math.max(a.soft.min, Math.min(a.soft.max, Math.round(steps5[i])));
    }
    this.lastActivity = this._clockMs;
    return true;
  }

  /* Live 60 FPS slider drag target update without flooding console echoes */
  streamAxisDeg(axisIdx, deg) {
    if (axisIdx < 0 || axisIdx >= 5) return false;
    if (this.estopped || this.state === "ESTOP" || this.sleeping || !this.enabled[axisIdx]) {
      return false;
    }
    const a = FW.AXES[axisIdx];
    const clamped = Math.max(a.min, Math.min(a.max, +deg || 0));
    const steps = Math.max(a.soft.min, Math.min(a.soft.max, Math.round(clamped * a.stepsPerDeg)));
    this.demoRunning = false;
    this.traj = null;
    this.target[axisIdx] = steps;
    this.lastActivity = this._clockMs;
    return true;
  }

  streamGripDeg(deg) {
    if (this.estopped || this.state === "ESTOP" || this.sleeping || !this.gripOn) return false;
    const clamped = Math.max(FW.GRIP.min, Math.min(FW.GRIP.max, +deg || 0));
    this.gripTarget = clamped;
    this.lastActivity = this._clockMs;
    return true;
  }

  degToSteps(i, deg) { return Math.round(deg * FW.AXES[i].stepsPerDeg); }

  emitPosFromSteps(steps5) {
    const d = steps5.map((st, i) => (st / FW.AXES[i].stepsPerDeg).toFixed(1));
    this.emit(">> POS " + d.join(","));
    this.emitGripCurrent();
  }
  emitGripCurrent() { this.emit(">> GRIP " + this.grip.toFixed(1)); }
  gripReady() {
    if (!this.motionReady()) return false;
    if (!this.gripOn) { this.emit("!! Gripper is DISABLED - send 'enable' first"); return false; }
    return true;
  }
  emitPosCurrent() { this.emitPosFromSteps(this.pos.map(Math.round)); }

  /* ---------- High-frequency physics update (60 FPS rAF or explicit dt) ---------- */
  tick(dtOverride) {
    let dt;
    if (typeof dtOverride === "number" && dtOverride >= 0) {
      dt = Math.min(0.1, dtOverride);
      this._clockMs += dt * 1000;
      this._lastTick = this._clockMs;
    } else {
      const nowMono = this._monoNow();
      dt = Math.min(0.05, Math.max(0, (nowMono - this._lastTick) / 1000));
      this._lastTick = nowMono;
      this._clockMs = nowMono;
    }
    const now = this._clockMs;

    /* Coordinated timed trajectory (traj line) */
    if (this.traj) {
      const elapsed = now - this.traj.startAt;
      const u = Math.min(1, Math.max(0, elapsed / this.traj.durationMs));
      /* Smooth minimum-jerk / cosine S-curve interpolation */
      const s = u * u * (3 - 2 * u);
      for (let i = 0; i < 5; i++) {
        if (!this.enabled[i]) continue;
        const prev = this.pos[i];
        const next = this.traj.startSteps[i] + (this.traj.endSteps[i] - this.traj.startSteps[i]) * s;
        this.vel[i] = dt > 1e-6 ? (next - prev) / dt : 0;
        this.pos[i] = next;
        this.target[i] = this.traj.endSteps[i];
      }
      if (u >= 1) {
        for (let i = 0; i < 5; i++) {
          if (this.enabled[i]) this.pos[i] = this.traj.endSteps[i];
          this.vel[i] = 0;
        }
        this.traj = null;
      }
    } else {
      /* Continuous C0 trapezoidal/parabolic velocity profile per joint */
      for (let i = 0; i < 5; i++) {
        if (!this.enabled[i]) { this.vel[i] = 0; continue; }
        if (this.homingPhase && this.homingPhase.axis === i) continue;
        if (this.nudge && i === 1) continue;
        const diff = this.target[i] - this.pos[i];
        if (Math.abs(diff) <= 0.05) {
          this.pos[i] = this.target[i];
          this.vel[i] = 0;
          continue;
        }
        const maxV = Math.max(1, this.axisMaxSpeed[i] * this.mult());
        const acc = Math.max(1, this.axisAccel[i] * this.mult());
        const dir = Math.sign(diff);
        const vAllow = Math.sqrt(2 * acc * Math.abs(diff));
        const vDesired = dir * Math.min(maxV, vAllow);
        const maxDv = acc * dt;
        const v = this.vel[i] + Math.max(-maxDv, Math.min(maxDv, vDesired - this.vel[i]));
        const step = v * dt;
        if ((dir > 0 && this.pos[i] + step >= this.target[i]) ||
            (dir < 0 && this.pos[i] + step <= this.target[i]) ||
            (Math.abs(diff) < 0.5 && Math.abs(v) < 5)) {
          this.pos[i] = this.target[i];
          this.vel[i] = 0;
        } else {
          this.pos[i] += step;
          this.vel[i] = v;
        }
      }
    }

    /* Gripper servo trajectory (mirrors Gripper.cpp) */
    if (this.gripOn && Math.abs(this.grip - this.gripTarget) > 0.01) {
      const G = FW.GRIP;
      let vmax = G.speed;
      if (G.closeSpeed > 0 && Math.abs(this.gripTarget - G.close) < Math.abs(this.grip - G.close)) {
        vmax = G.closeSpeed;
      }
      const gdiff = this.gripTarget - this.grip;
      const gdir = Math.sign(gdiff);
      if (G.accel > 0) {
        const vAllow = Math.sqrt(2 * G.accel * Math.abs(gdiff));
        const want = gdir * Math.min(vmax, vAllow);
        const maxDv = G.accel * dt;
        this.gripVel += Math.max(-maxDv, Math.min(maxDv, want - this.gripVel));
        this.grip += this.gripVel * dt;
        if ((gdir > 0 && this.grip >= this.gripTarget) || (gdir < 0 && this.grip <= this.gripTarget)) {
          this.grip = this.gripTarget;
          this.gripVel = 0;
        }
      } else {
        const gstep = vmax * dt;
        this.grip = (gstep >= Math.abs(gdiff)) ? this.gripTarget : this.grip + gdir * gstep;
        this.gripVel = (this.grip === this.gripTarget) ? 0 : gdir * vmax;
      }
    } else {
      if (this.gripOn) this.grip = this.gripTarget;
      this.gripVel = 0;
    }

    /* Sequential homing */
    if (this.homingPhase) this._tickHoming(now, dt);
    else if (this.nudge) this._tickNudge(dt);
    else if (this.state === "HOMING" && !this.homingPhase && this.homingQueue.length === 0) {
      this._startHoming();
    }

    /* Motion state transitions (matches RobotArm_Firmware.ino updateSystemState) */
    if ((this.state === "READY" || this.state === "INIT") && this.isMoving()) {
      this.setState("MOVING");
    }
    if (this.state === "MOVING" && !this.isMoving()) {
      this.setState(this.allHomed() ? "READY" : "INIT");
      this.emit(">> Move complete.");
      this.emitPosCurrent();
    }

    if (this.demoRunning) this._tickDemo(now);
    if (this.playing) this._tickPlay(now);

    /* Scheduled timers */
    for (const t of this.timers) {
      if (!t.fired && now >= t.fireAt) {
        t.fired = true;
        this.moveToAxis(t.axis, t.target);
        this.emit(`>> Timer fired: axis ${t.axis + 1}`);
      }
    }
    this.timers = this.timers.filter((t) => !t.fired);

    /* Idle auto-sleep */
    if (this.autoSleep && !this.sleeping && !this.isMoving() &&
        now - this.lastActivity > 600000) {
      this.sleeping = true;
      this.enabled = this.enabled.map(() => false);
      this.gripOn = false;
      this.emit(">> Going to SLEEP");
    }
  }

  /* ---------- Homing ---------- */
  _startHoming() {
    this.homingQueue = [...this.homingOrder];
    this.nudge = null;
    this._nudgeDone = false;
    this._singleHoming = false;
    this._nextHomingAxis();
  }

  _nextHomingAxis() {
    const axis = this.homingQueue.shift();
    if (axis === undefined) {
      this.homingPhase = null;
      if (this._singleHoming) {
        this._singleHoming = false;
        this.setState(this.allHomed() ? "READY" : "INIT");
        this.emit(">> Single axis homing complete - backoff verified!");
      } else {
        this.setState("READY");
        this.emit(">> ALL JOINTS HOMED in priority order - backoff done for every axis");
        this.emit(">> System ready!");
      }
      this.emitPosCurrent();
      return;
    }
    const a = FW.AXES[axis];
    if (!this.enabled[axis]) this.enabled[axis] = true;
    this.emit(`>> Homing axis ${axis + 1} (${a.id}) ...`);
    this.homingPhase = { phase: "seek", axis, until: this._clockMs + 350 };
    this.setState("HOMING");
  }

  _tickHoming(now, dt) {
    const hp = this.homingPhase;
    const a = FW.AXES[hp.axis];
    const stepDt = dt > 0 ? dt : 0.016;
    if (hp.phase === "seek") {
      /* Visually glide toward negative endstop during seek without teleporting */
      const seekExcursion = -Math.min(a.backoff, Math.round(12 * a.stepsPerDeg));
      const seekV = Math.max(this.axisHomeSpeed[hp.axis], 900) * this.mult();
      if (this.pos[hp.axis] > seekExcursion) {
        this.pos[hp.axis] = Math.max(seekExcursion, this.pos[hp.axis] - seekV * stepDt);
      }
      if (now >= hp.until) {
        hp.phase = "back";
      }
    } else if (hp.phase === "back") {
      const diff = 0 - this.pos[hp.axis];
      const v = Math.max(this.axisMaxSpeed[hp.axis], 1800) * this.mult();
      const step = v * stepDt * (diff === 0 ? 1 : Math.sign(diff));
      if (Math.abs(diff) <= 0.5 || Math.abs(step) >= Math.abs(diff)) {
        this.pos[hp.axis] = 0;
        this.target[hp.axis] = 0;
        this.vel[hp.axis] = 0;
        this.emit(`>> Axis ${hp.axis + 1} (${a.id}) homed, backed off ${a.backoff} steps (park position = 0 deg)`);
        if (a.zeroOffsetDeg) {
          this.homingPhase = {
            phase: "offset", axis: hp.axis,
            steps: Math.round(a.zeroOffsetDeg * a.stepsPerDeg),
          };
          this.emit(`>> Joint ${hp.axis + 1} zero-offset: moving ${(+a.zeroOffsetDeg).toFixed(1)}° forward, that spot becomes the new 0 ...`);
          return;
        }
        this.homed[hp.axis] = true;
        if (!this._singleHoming && hp.axis === 1 && !this._nudgeDone) {
          this._nudgeDone = true;
          this.nudge = { stage: "out" };
          this.target[1] = 250;
          this.emit(">> J2 nudged forward for J3 homing");
          this.homingPhase = null;
          return;
        }
        if (!this._singleHoming && hp.axis === 2 && this.nudge && this.nudge.stage === "hold") {
          this.nudge = { stage: "back" };
          this.target[1] = 0;
          this.emit(">> J2 returned to its back-off position");
          this.homingPhase = null;
          return;
        }
        this._nextHomingAxis();
      } else {
        this.pos[hp.axis] += step;
      }
    } else if (hp.phase === "offset") {
      const diff = hp.steps - this.pos[hp.axis];
      const v = Math.max(this.axisMaxSpeed[hp.axis] * 2, 2500) * this.mult();
      const step = v * stepDt * (diff === 0 ? 1 : Math.sign(diff));
      if (Math.abs(diff) <= 0.5 || Math.abs(step) >= Math.abs(diff)) {
        this.pos[hp.axis] = 0;
        this.target[hp.axis] = 0;
        this.vel[hp.axis] = 0;
        this.homed[hp.axis] = true;
        this.emit(`>> Joint ${hp.axis + 1} zero re-set ${(+a.zeroOffsetDeg).toFixed(1)}° ahead of the endstop (position = 0)`);
        this.emitPosCurrent();
        this._nextHomingAxis();
      } else {
        this.pos[hp.axis] += step;
      }
    }
  }

  _tickNudge(dt) {
    const stepDt = dt > 0 ? dt : 0.016;
    const v = this.axisMaxSpeed[1] * this.mult();
    const diff = this.target[1] - this.pos[1];
    if (Math.abs(diff) > 0.5) {
      const step = v * stepDt * Math.sign(diff);
      this.pos[1] += Math.abs(step) >= Math.abs(diff) ? diff : step;
      return;
    }
    this.pos[1] = this.target[1];
    if (this.nudge.stage === "out") {
      this.nudge = { stage: "hold" };
      this._nextHomingAxis();
    } else if (this.nudge.stage === "back") {
      this.nudge = null;
      this._nextHomingAxis();
    }
  }

  /* ---------- Demo ---------- */
  _tickDemo(now) {
    if (this.isMoving()) return;
    if (now - this.lastDemoAt < FW.DEMO_DELAY_MS) return;
    const pose = FW.DEMO_MOVES[this.demoStep].angles;
    for (let i = 0; i < 5; i++) {
      if (pose[i] < FW.AXES[i].min || pose[i] > FW.AXES[i].max) { this._advanceDemo(now); return; }
    }
    this.emit(`>> Demo step ${this.demoStep + 1}/${FW.DEMO_MOVES.length}`);
    const stepsAll = pose.map((d, i) => this.degToSteps(i, d));
    this.moveAll(stepsAll);
    this.lastDemoAt = now;
    this._advanceDemo(now);
  }
  _advanceDemo(now) {
    this.demoStep++;
    if (this.demoStep >= FW.DEMO_MOVES.length) {
      this.demoStep = 0;
      this.demoRepeat++;
      if (this.demoRepeat >= FW.DEMO_MAX_REPEATS) {
        this.demoRunning = false;
        this.demoRepeat = 0;
        this.emit(">> Demo complete!");
      }
    }
    this.lastDemoAt = now;
  }

  /* ---------- Teach Playback ---------- */
  _tickPlay(now) {
    if (now < this.playNextAt) return;
    if (this.playIdx >= this.teachSteps.length) {
      this.playing = false;
      this.emit(">> Playback complete");
      return;
    }
    const st = this.teachSteps[this.playIdx];
    if (!this.moveAll([...st.positions])) {
      this.playing = false;
      return;
    }
    this.emit(`>> Step ${this.playIdx + 1}/${this.teachSteps.length}`);
    this.playIdx++;
    this.playNextAt = now + (st.delayAfter || 1000);
  }

  /* ---------- Command Processing (supports plain & $cmd*CRC8) ---------- */
  handle(raw) {
    const rawStr = String(raw || "").trim();
    if (!rawStr) return;

    const u = FW.unframeCmd(rawStr);
    if (!u.ok) {
      if (u.framed) this.emit("!! CRC_ERR");
      return;
    }
    const cmd = u.cmd.trim();
    if (!cmd) return;
    const lower = cmd.toLowerCase();
    if (!u.framed && /^(p|po|s|st|sta|stat|statu)$/.test(lower)) return;

    let known = true;
    const origEmit = this.emit;
    this.emit = (m) => {
      if (String(m).startsWith("Unknown command")) known = false;
      origEmit.call(this, m);
    };
    try {
      this._dispatch(cmd);
    } finally {
      this.emit = origEmit;
    }

    if (this.ackMode && known &&
        lower !== "pos" && lower !== "status" &&
        lower !== "ack" && lower !== "ack on" && lower !== "ack off") {
      this.emit(">> ACK: " + cmd + " - executed");
    }
  }

  _dispatch(raw) {
    const cmd = raw.trim();
    if (!cmd) return;
    this.lastActivity = this._clockMs;
    const lower = cmd.toLowerCase();

    if (lower !== "pos") this.emit("> " + cmd);
    if (this.logEnabled && lower !== "pos") {
      this.logRing.push({ time: this.millis(), msg: cmd.slice(0, 63) });
      if (this.logRing.length > FW.MAX_LOGS) this.logRing.shift();
    }

    /* --- Homing --- */
    if (lower === "home") {
      if (this.estopped || this.state === "ESTOP") {
        this.estopped = false;
        this.emit(">> E-STOP cleared by homing request");
      }
      this.demoRunning = false;
      this.playing = false;
      this.traj = null;
      this.emit("Starting homing of ALL joints (priority order J1 -> J5)...");
      this.homingQueue = [];
      this.homingPhase = null;
      this.nudge = null;
      this._singleHoming = false;
      this.setState("HOMING");
      return;
    }
    if (lower === "homeorder" || lower === "home order") {
      this.emit(">> Homing priority: " + this.homingOrder.map((j) => `J${j + 1}`).join(" -> "));
      return;
    }
    if (lower.startsWith("homeorder ")) {
      const nums = cmd.slice(10).trim().split(/\s+/).map((x) => parseInt(x, 10));
      if (nums.length !== 5 || nums.some((n) => !(n >= 1 && n <= 5))) {
        this.emit("!! homeorder needs 5 valid joint numbers (1..5)");
        return;
      }
      if (new Set(nums).size !== 5) {
        this.emit("!! homeorder: duplicate joint number");
        return;
      }
      this.homingOrder = nums.map((n) => n - 1);
      this.emit(">> Homing order is now: " + nums.map((n) => `J${n}`).join(" -> "));
      return;
    }
    if (lower.startsWith("home ")) {
      const n = parseInt(cmd.slice(5), 10);
      if (n >= 1 && n <= 5) {
        if (this.estopped || this.state === "ESTOP") {
          this.estopped = false;
          this.emit(">> E-STOP cleared by homing request");
        }
        this.demoRunning = false;
        this.playing = false;
        this.traj = null;
        this._singleHoming = true;
        this.emit(`>> Smart homing axis ${n} at ${this.axisHomeSpeed[n - 1]} steps/s`);
        this.homingQueue = [n - 1];
        this.homingPhase = null;
        this.nudge = null;
        this.setState("HOMING");
        this._nextHomingAxis();
      } else this.emit("Invalid axis");
      return;
    }
    if (lower === "abort") {
      this.homingQueue = [];
      this.homingPhase = null;
      this.nudge = null;
      this.demoRunning = false;
      this.traj = null;
      this.target = [...this.pos];
      this.vel = [0, 0, 0, 0, 0];
      if (this.state === "HOMING" || this.state === "MOVING") {
        this.setState(this.allHomed() ? "READY" : "INIT");
      }
      this.emit(">> Homing/motion aborted");
      this.emitPosCurrent();
      return;
    }

    /* --- Status & Sync --- */
    if (lower === "status") { this._printStatus(); return; }
    if (lower === "pos") { this.emitPosCurrent(); return; }
    if (lower === "speeds") { this._printSpeeds(); return; }
    if (lower === "help") { this._printSpeeds(); return; }

    /* --- ACK Confirmations --- */
    if (lower === "ack on") {
      this.ackMode = true;
      this.emit(">> Ack mode ON - every command will be confirmed");
      return;
    }
    if (lower === "ack off") {
      this.ackMode = false;
      this.emit(">> Ack mode OFF - commands run without extra ACK");
      return;
    }
    if (lower === "ack") {
      this.emit(this.ackMode ? ">> Ack mode ON" : ">> Ack mode OFF");
      return;
    }

    /* --- Motors --- */
    if (lower === "enable") {
      this.enabled = this.enabled.map(() => true);
      this.gripOn = true;
      this.emit("All motors enabled");
      return;
    }
    if (lower === "disable") {
      this.enabled = this.enabled.map(() => false);
      this.gripOn = false;
      this.emit("All motors disabled");
      return;
    }
    if (lower.startsWith("enable ")) {
      const n = parseInt(cmd.slice(7), 10);
      if (n >= 1 && n <= 5) { this.enabled[n - 1] = true; this.emit(`Axis ${n} enabled`); }
      else this.emit("Invalid axis");
      return;
    }
    if (lower.startsWith("disable ")) {
      const n = parseInt(cmd.slice(8), 10);
      if (n >= 1 && n <= 5) { this.enabled[n - 1] = false; this.emit(`Axis ${n} disabled`); }
      else this.emit("Invalid axis");
      return;
    }

    /* --- Safety --- */
    if (lower === "estop") {
      this.emergencyStop();
      return;
    }
    if (lower === "reset") {
      this.estopped = false;
      this.setState("READY");
      this.emit("Emergency stop cleared");
      this.emitPosCurrent();
      return;
    }

    /* --- Demo / Stop --- */
    if (lower === "demo") {
      if (this.motionReady()) this._startDemo();
      return;
    }
    if (lower === "stopdemo") { this.demoRunning = false; this.emit(">> Demo stopped"); return; }
    if (lower === "stop") {
      this.demoRunning = false;
      this.playing = false;
      this.traj = null;
      this.homingQueue = [];
      this.homingPhase = null;
      this.nudge = null;
      this.target = [...this.pos];
      this.vel = [0, 0, 0, 0, 0];
      this.gripTarget = this.grip;
      this.gripVel = 0;
      if (this.state === "MOVING" || this.state === "HOMING") {
        this.setState(this.allHomed() ? "READY" : "INIT");
      }
      this.emit(">> Stopped (motors still enabled)");
      this.emitPosCurrent();
      return;
    }

    /* --- Motion --- */
    if (lower.startsWith("moveall ")) {
      this.demoRunning = false;
      const parts = cmd.slice(8).trim().split(/\s+/);
      const deg = [];
      for (let i = 0; i < 5; i++) {
        if (!parts[i]) { this.emit(`!! Missing degree for axis ${i + 1}`); return; }
        const d = parseFloat(parts[i]);
        if (isNaN(d) || d < FW.AXES[i].min || d > FW.AXES[i].max) {
          this.emit(`!! Axis ${i + 1} out of range`); return;
        }
        deg.push(d);
      }
      const stepsAll = deg.map((d, i) => this.degToSteps(i, d));
      if (!this.moveAll(stepsAll)) return;
      this.emit("Moving all: " + this.target.join(", ") + " steps");
      return;
    }
    if (lower === "moveall") { this.emit("Format: moveall <d1> <d2> <d3> <d4> <d5>"); return; }
    if (lower.startsWith("deg ")) {
      this.demoRunning = false;
      const parts = cmd.slice(4).trim().split(/\s+/);
      if (parts.length < 2) { this.emit("Format: deg <axis> <degrees>"); return; }
      const n = parseInt(parts[0], 10), d = parseFloat(parts[1]);
      if (!(n >= 1 && n <= 5)) { this.emit("Invalid axis"); return; }
      if (isNaN(d) || d < FW.AXES[n - 1].min || d > FW.AXES[n - 1].max) {
        this.emit(`!! Axis ${n} out of range (${FW.AXES[n - 1].min.toFixed(1)}° to ${FW.AXES[n - 1].max.toFixed(1)}°)`);
        return;
      }
      if (!this.motionReady()) return;
      if (!this.enabled[n - 1]) { this.emit(`!! Axis ${n} is DISABLED - send 'enable' first`); return; }
      const steps = this.degToSteps(n - 1, d);
      if (this.moveToAxis(n - 1, steps)) {
        this.emit(`Moving axis ${n} to ${d.toFixed(1)}° (${steps} steps)`);
      }
      return;
    }
    if (lower === "deg") { this.emit("Format: deg <axis 1-5> <degrees>"); return; }
    if (lower.startsWith("move ")) {
      this.demoRunning = false;
      const parts = cmd.slice(5).trim().split(/\s+/);
      if (parts.length < 2) { this.emit("Format: move <axis> <steps>"); return; }
      const n = parseInt(parts[0], 10), s = parseInt(parts[1], 10);
      if (n >= 1 && n <= 5) {
        if (!this.motionReady()) return;
        if (!this.enabled[n - 1]) { this.emit(`!! Axis ${n} is DISABLED - send 'enable' first`); return; }
        if (this.moveToAxis(n - 1, s)) {
          this.emit(`Moving axis ${n} to ${s} steps`);
        }
      } else this.emit("Invalid axis");
      return;
    }
    if (lower === "move") { this.emit("Format: move <axis 1-5> <steps>"); return; }

    /* --- Gripper --- */
    if (lower === "grip") {
      this.emit(`Format: grip <degrees ${FW.GRIP.min.toFixed(1)}..${FW.GRIP.max.toFixed(1)}>  (open/close = presets)`);
      return;
    }
    if (lower.startsWith("grip ")) {
      const d = parseFloat(cmd.slice(5));
      if (isNaN(d) || d < FW.GRIP.min || d > FW.GRIP.max) {
        this.emit(`!! Gripper out of range (${FW.GRIP.min.toFixed(1)}° to ${FW.GRIP.max.toFixed(1)}°)`);
        return;
      }
      if (!this.gripReady()) return;
      this.gripTarget = d;
      this.lastActivity = this._clockMs;
      this.emit(`Moving gripper to ${d.toFixed(1)}°`);
      return;
    }
    if (lower === "open") {
      if (!this.gripReady()) return;
      this.gripTarget = FW.GRIP.open;
      this.lastActivity = this._clockMs;
      this.emit(`>> Gripper opening (${FW.GRIP.open.toFixed(1)}°)`);
      return;
    }
    if (lower === "close") {
      if (!this.gripReady()) return;
      this.gripTarget = FW.GRIP.close;
      this.lastActivity = this._clockMs;
      this.emit(`>> Gripper closing (${FW.GRIP.close.toFixed(1)}°)`);
      return;
    }

    /* --- Speed & Profile --- */
    if (lower.startsWith("speed ")) {
      let pct = parseInt(cmd.slice(6), 10);
      if (isNaN(pct)) pct = 100;
      pct = Math.max(5, Math.min(400, pct));
      this.speedScale = pct / 100;
      this.emit(`>> Global speed scale: ${pct}% (applies to the next move)`);
      this._printSpeeds();
      return;
    }
    if (lower === "speed") {
      this.emit(`>> Current speed scale: ${Math.round(this.speedScale * 100)}%`);
      return;
    }
    if (lower.startsWith("profile ")) {
      const p = cmd.slice(8).trim().toLowerCase();
      const idx = FW.PROFILES.findIndex((x) => x.key === p);
      if (idx !== -1) {
        this.profile = idx;
        this.speedScale = FW.PROFILES[idx].mult;
        const m = this.speedScale;
        this.emit(`>> Applied: speed x${m.toFixed(2)}, accel x${m.toFixed(2)}`);
      } else this.emit("Use: profile slow/normal/fast");
      return;
    }
    if (lower === "profile") {
      this.emit(`>> Current profile: ${FW.PROFILES[this.profile].name}`);
      return;
    }
    if (lower.startsWith("maxspeed ") || lower.startsWith("accel ") || lower.startsWith("homespeed ")) {
      const parts = cmd.trim().split(/\s+/);
      if (parts.length < 3) { this.emit("Format: <cmd> <axis 1-5> <value>"); return; }
      const ax = parseInt(parts[1], 10) - 1;
      const val = Math.max(1, Math.min(20000, parseInt(parts[2], 10) || 1));
      if (ax < 0 || ax >= 5) { this.emit("Invalid axis"); return; }
      if (parts[0].toLowerCase() === "maxspeed") this.axisMaxSpeed[ax] = val;
      else if (parts[0].toLowerCase() === "accel") this.axisAccel[ax] = val;
      else this.axisHomeSpeed[ax] = val;
      this.emit(`>> Axis ${ax + 1} updated. (applies to the next move)`);
      return;
    }

    /* --- Position Store --- */
    if (lower.startsWith("savepos ")) {
      const slot = parseInt(cmd.slice(8), 10);
      if (slot >= 0 && slot < FW.MAX_POSITIONS) {
        this.slots[slot] = { name: `Pos${slot}`, positions: this.pos.map(Math.round) };
        this.emit(`>> Position saved in slot ${slot} as 'Pos${slot}'`);
      } else this.emit(`!! Slot ${slot} is invalid (0-${FW.MAX_POSITIONS - 1})`);
      return;
    }
    if (lower.startsWith("loadpos ")) {
      const slot = parseInt(cmd.slice(8), 10);
      const s = this.slots[slot];
      if (!s) { this.emit(`!! Slot ${slot} is empty`); return; }
      if (!this.moveAll([...s.positions])) return;
      this.emit(`>> Loaded position from slot ${slot} ('${s.name}')`);
      this.emit(">> Moving to saved position");
      return;
    }
    if (lower === "listpos") {
      this.emit(">> Saved positions:");
      let count = 0;
      this.slots.forEach((s, i) => {
        if (s) { this.emit(`  Slot ${i}: ${s.name}`); count++; }
      });
      if (count === 0) this.emit("  (no saved positions)");
      return;
    }
    if (lower.startsWith("clearpos ")) {
      const slot = parseInt(cmd.slice(9), 10);
      if (slot >= 0 && slot < FW.MAX_POSITIONS) {
        this.slots[slot] = null;
        this.emit(`>> Position slot ${slot} cleared`);
      }
      return;
    }
    if (lower === "savestate") {
      this._savedNvm = {
        pos: [...this.pos],
        homed: [...this.homed],
        grip: this.grip,
        homingOrder: [...this.homingOrder],
        profile: this.profile,
        speedScale: this.speedScale,
        autoSleep: this.autoSleep,
      };
      this.emit(">> NVM: state saved");
      return;
    }
    if (lower === "clearstate") {
      this._savedNvm = null;
      this.homed = [false, false, false, false, false];
      if (this.state === "READY") this.setState("INIT");
      this.emit(">> NVM: saved state cleared - re-home required");
      return;
    }

    /* --- Timer (degrees, matching RobotArm_Firmware.ino) --- */
    if (lower.startsWith("timer ")) {
      const parts = cmd.slice(6).trim().split(/\s+/);
      if (parts.length >= 2) {
        const ms = Math.max(0, parseInt(parts[0], 10) || 0);
        const axis = parseInt(parts[1], 10) - 1;
        const degrees = parts.length >= 3 ? parseFloat(parts[2]) : 0;
        if (axis < 0 || axis >= 5) {
          this.emit("Invalid axis");
        } else if (isNaN(degrees) || degrees < FW.AXES[axis].min || degrees > FW.AXES[axis].max) {
          this.emit("!! Timer target out of range");
        } else {
          const target = this.degToSteps(axis, degrees);
          this.timers.push({ fireAt: this._clockMs + ms, axis, target, fired: false });
          this.emit(`>> Timer set: axis ${axis + 1} -> ${degrees.toFixed(1)}° in ${ms} ms`);
        }
      } else this.emit("Format: timer <ms> <axis 1-5> <degrees>");
      return;
    }
    if (lower === "timers") { this.emit(`>> Active timers: ${this.timers.length}`); return; }
    if (lower === "cleartimers") { this.timers = []; this.emit(">> All timers cleared"); return; }

    /* --- Teach Mode --- */
    if (lower === "teach") {
      this.recording = true;
      this.emit(">> Teach mode: RECORDING started");
      return;
    }
    if (lower === "teach stop") {
      this.recording = false;
      this.emit(`>> Teach mode: RECORDING stopped. ${this.teachSteps.length} steps recorded.`);
      return;
    }
    if (lower === "teach step") {
      if (this.teachSteps.length >= FW.MAX_TEACH_STEPS) {
        this.emit("!! Max teach steps reached");
        return;
      }
      this.teachSteps.push({ positions: this.pos.map(Math.round), delayAfter: 1000 });
      this.emit(`>> Step ${this.teachSteps.length} recorded`);
      return;
    }
    if (lower === "teach count") {
      this.emit(`>> Recorded steps: ${this.teachSteps.length}`);
      return;
    }
    if (lower === "play") {
      if (!this.teachSteps.length) { this.emit("!! No recorded steps"); return; }
      if (!this.motionReady()) return;
      this.playing = true;
      this.playIdx = 0;
      this.playNextAt = 0;
      this.emit(`>> Playing back ${this.teachSteps.length} steps`);
      return;
    }
    if (lower === "play stop") {
      this.playing = false;
      this.emit(">> Playback stopped");
      return;
    }

    /* --- Logger --- */
    if (lower === "log on") { this.logEnabled = true; this.emit(">> Logging ENABLED"); return; }
    if (lower === "log off") { this.logEnabled = false; this.emit(">> Logging DISABLED"); return; }
    if (lower === "log show") {
      this.emit(">> Log entries:");
      if (!this.logRing.length) { this.emit("  (no entries)"); return; }
      for (const e of this.logRing) this.emit(`  [${e.time}ms] ${e.msg}`);
      return;
    }
    if (lower === "log clear") { this.logRing = []; this.emit(">> Log cleared"); return; }

    /* --- Coordinated Trajectory --- */
    if (lower.startsWith("traj line ")) {
      const parts = cmd.slice(10).trim().split(/\s+/);
      if (parts.length < 6) {
        this.emit("Format: traj line <d1> <d2> <d3> <d4> <d5> <ms>");
        return;
      }
      const deg = [];
      for (let i = 0; i < 5; i++) {
        const d = parseFloat(parts[i]);
        if (isNaN(d) || d < FW.AXES[i].min || d > FW.AXES[i].max) {
          this.emit(`!! Axis ${i + 1} out of range`);
          return;
        }
        deg.push(d);
      }
      const durationMs = Math.max(50, parseInt(parts[5], 10) || 1000);
      if (!this.motionReady()) return;
      this.demoRunning = false;
      const endSteps = deg.map((d, i) => this.degToSteps(i, d));
      this.traj = {
        startSteps: [...this.pos],
        endSteps,
        startAt: this._clockMs,
        durationMs,
      };
      this.target = [...endSteps];
      this.emit(`>> Trajectory line in ${durationMs} ms`);
      return;
    }
    if (lower === "traj stop") {
      this.traj = null;
      this.target = [...this.pos];
      this.vel = [0, 0, 0, 0, 0];
      this.emit(">> Trajectory stopped");
      return;
    }
    if (lower === "traj") {
      this.emit("Format: traj line <d1> <d2> <d3> <d4> <d5> <ms> | traj stop");
      return;
    }

    /* --- Kinematics --- */
    if (lower.startsWith("ik ")) {
      const parts = cmd.slice(3).trim().split(/\s+/);
      if (parts.length >= 3) {
        const x = parseFloat(parts[0]), y = parseFloat(parts[1]), z = parseFloat(parts[2]);
        const angles = Kin.ik(x, y, z);
        if (angles) {
          let clamped = false;
          for (let i = 0; i < 5; i++) {
            const c = Math.max(FW.AXES[i].min, Math.min(FW.AXES[i].max, angles[i]));
            if (c !== angles[i]) { angles[i] = c; clamped = true; }
          }
          if (clamped) this.emit(">> Angles clamped to joint limits");
          this.emit(">> IK solution: " + angles.map((a) => a.toFixed(1) + "°").join(", "));
          this.moveAll(angles.map((a, i) => this.degToSteps(i, a)));
        } else this.emit("!! Position out of reach");
      } else this.emit("Format: ik <x> <y> <z>");
      return;
    }
    if (lower.startsWith("fk ")) {
      const parts = cmd.slice(3).trim().split(/\s+/);
      const angles = [0, 0, 0, 0, 0];
      for (let i = 0; i < 5; i++) angles[i] = parseFloat(parts[i]) || 0;
      const p = Kin.fk(angles);
      this.emit(`>> FK result: X=${p.x.toFixed(1)}, Y=${p.y.toFixed(1)}, Z=${p.z.toFixed(1)}`);
      return;
    }

    /* --- Energy --- */
    if (lower === "sleep") {
      this.sleeping = true;
      this.enabled = this.enabled.map(() => false);
      this.gripOn = false;
      this.emit(">> Going to SLEEP");
      return;
    }
    if (lower === "wake") {
      this.sleeping = false;
      this.enabled = this.enabled.map(() => true);
      this.gripOn = true;
      this.emit(">> Waking up");
      return;
    }
    if (lower === "autosleep on") { this.autoSleep = true; this.emit(">> Auto-sleep ENABLED"); return; }
    if (lower === "autosleep off") { this.autoSleep = false; this.emit(">> Auto-sleep DISABLED"); return; }

    if (lower === "savepos" || lower === "loadpos" || lower === "clearpos" ||
        lower === "ik" || lower === "fk" || lower === "timer" || lower === "log" ||
        lower === "maxspeed" || lower === "accel" || lower === "homespeed") {
      this.emit(`Format: ${lower} ...`);
      return;
    }

    this.emit("Unknown command - send 'help'");
  }

  emergencyStop() {
    this.demoRunning = false;
    this.playing = false;
    this.traj = null;
    this.homingQueue = [];
    this.homingPhase = null;
    this.nudge = null;
    this.target = [...this.pos];
    this.vel = [0, 0, 0, 0, 0];
    this.gripTarget = this.grip;
    this.gripVel = 0;
    this.estopped = true;
    this.setState("ESTOP");
    this.emit("EMERGENCY STOP!");
    this.emitPosCurrent();
  }

  _startDemo() {
    if (this.demoRunning) { this.emit("!! Demo already running"); return; }
    if (!this.allHomed()) { this.emit("!! Not all axes are homed"); return; }
    this.demoRunning = true;
    this.demoStep = 0;
    this.demoRepeat = 0;
    this.lastDemoAt = 0;
    this.emit(">> Starting demo");
  }

  _printSpeeds() {
    this.emit("=== Speed settings (effective) ===");
    this.emit(`Step engine tick: 20000 Hz  |  scale: ${Math.round(this.speedScale * 100)}%  |  profile: ${FW.PROFILES[this.profile].name}`);
    this.emit("==================================");
  }

  _printStatus() {
    const L = [];
    L.push("=== System Status ===");
    L.push("State: " + this._stateEn());
    if (this.demoRunning) L.push(`Demo: RUNNING (${this.demoStep + 1}/${FW.DEMO_MOVES.length})`);
    L.push("FW: v" + FW.EXPECTED_FW);
    L.push("Caps: CRC8,ACK,POS,GRIP,NVM");
    L.push("Ack: " + (this.ackMode ? "ON" : "OFF"));
    L.push(`Profile: ${FW.PROFILES[this.profile].name}`);
    L.push(`Gripper: ${this.grip.toFixed(1)}° (target ${this.gripTarget.toFixed(1)}°), Attached=${this.gripOn ? "Y" : "N"}`);
    if (this.estopped) L.push("!! EMERGENCY STOP ACTIVE - send 'reset'");
    if (this.sleeping) L.push("Status: SLEEPING");
    for (let i = 0; i < 5; i++) {
      const deg = this.pos[i] / FW.AXES[i].stepsPerDeg;
      const es = (this.homingPhase && this.homingPhase.axis === i &&
                  this.homingPhase.phase === "back" && this.homingPhase.until > this._clockMs) ? "Trig" : "Open";
      const moving = Math.abs(this.pos[i] - this.target[i]) > 0.05 || !!this.traj;
      L.push(
        `Axis ${i + 1}: ${Math.round(this.pos[i])} (${deg.toFixed(1)}°), ` +
        `Homed=${this.homed[i] ? "Y" : "N"}, En=${this.enabled[i] ? "Y" : "N"}, ` +
        `Mov=${moving ? "Y" : "N"}, V=${Math.round(Math.abs(this.vel[i]))}/${Math.round(this.axisMaxSpeed[i] * this.mult())}, ES=${es}`
      );
    }
    L.push("======================");
    this.emitMany(L);
    this.emitPosCurrent();
  }

  _stateEn() {
    return {
      INIT: "Initializing", HOMING: "Homing", READY: "Ready",
      MOVING: "Moving", ERROR: "Error", ESTOP: "Emergency Stop",
    }[this.state] || "Ready";
  }
}

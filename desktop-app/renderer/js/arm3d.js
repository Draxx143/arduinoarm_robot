/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Draxx143 — AXIS-5 Robot Arm
 * https://github.com/Draxx143/arduinoarm_robot */
/* ============================================================
 * arm3d.js — URDF-driven 3D digital twin (Three.js, offline)
 *
 * Geometry and joint hierarchy come from ARM5_MODEL, generated from
 * arm5_description/urdf/arm5.urdf.xacro. No meshes, CDN, ROS or network
 * are required. The same file is inlined into the Android exhibition HTML.
 *
 * Firmware <-> URDF zero-pose mapping:
 *   J1 yaw      : same angle
 *   J2 shoulder : URDF zero is straight up, firmware zero is horizontal
 *   J3 elbow    : same bend direction
 *   J4/J5       : follow the URDF wrist-roll / wrist-pitch axes
 * ============================================================ */
(function (global) {
  "use strict";

  const D2R = Math.PI / 180;
  const R2D = 180 / Math.PI;

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  function rpyQuaternion(rpy) {
    /* URDF fixed-axis roll/pitch/yaw: Rz(yaw) * Ry(pitch) * Rx(roll). */
    return new global.THREE.Quaternion().setFromEuler(
      new global.THREE.Euler(rpy[0], rpy[1], rpy[2], "ZYX")
    );
  }

  function materialFor(model, name) {
    const rgba = (model.materials && model.materials[name]) || [0.65, 0.68, 0.72, 1];
    return new global.THREE.MeshStandardMaterial({
      color: new global.THREE.Color(rgba[0], rgba[1], rgba[2]),
      roughness: 0.58,
      metalness: 0.22,
      transparent: rgba[3] < 1,
      opacity: rgba[3],
    });
  }

  function makeGeometry(g) {
    const T = global.THREE;
    if (g.type === "cylinder") {
      /* Three cylinders are Y-axis; URDF cylinders are Z-axis. */
      const geo = new T.CylinderGeometry(g.radius, g.radius, g.length, 28, 1, false);
      geo.rotateX(Math.PI / 2);
      return geo;
    }
    if (g.type === "box") return new T.BoxGeometry(g.size[0], g.size[1], g.size[2]);
    if (g.type === "sphere") return new T.SphereGeometry(g.radius, 24, 16);
    throw new Error("Unsupported URDF geometry: " + g.type);
  }

  class Arm3D {
    constructor(canvas, options) {
      this.canvas = canvas;
      this.options = options || {};
      this.model = global.ARM5_MODEL;
      this.ready = false;
      this.error = null;
      this.currentDeg = [0, 0, 0, 0, 0];
      this.jointPivots = [];
      this.jointBases = [];
      this.linkGroups = {};
      this._raf = 0;
      this._pointers = new Map();
      this._pinch = 0;
      this._dirty = true;
      this._init();
    }

    _fallback(message) {
      this.error = message;
      this.ready = false;
      const box = document.getElementById("arm3dFallback");
      if (box) {
        box.hidden = false;
        box.textContent = message;
      }
      const st = document.getElementById("arm3dStatus");
      if (st) st.textContent = "3D unavailable";
      if (this.canvas) this.canvas.style.display = "none";
    }

    _init() {
      const T = global.THREE;
      if (!T) return this._fallback("Three.js did not load — the 2D controls and simulator still work.");
      if (!this.model || !this.model.links || !this.model.joints) {
        return this._fallback("URDF model data is missing — run tools/build_robot_model.py.");
      }
      try {
        const test = global.__ARM3D_TEST__;
        this.renderer = test && typeof test.rendererFactory === "function"
          ? test.rendererFactory(this.canvas)
          : new T.WebGLRenderer({ canvas: this.canvas, antialias: true, alpha: false });
        if (!this.renderer) throw new Error("renderer factory returned nothing");
      } catch (e) {
        return this._fallback("WebGL is not available in this browser — the live controls and simulator still work.");
      }

      const r = this.renderer;
      if (r.setPixelRatio) r.setPixelRatio(Math.min(global.devicePixelRatio || 1, 2));
      if (r.setClearColor) r.setClearColor(0x0b0e13, 1);
      if ("outputColorSpace" in r && T.SRGBColorSpace) r.outputColorSpace = T.SRGBColorSpace;
      if ("toneMapping" in r && T.ACESFilmicToneMapping) {
        r.toneMapping = T.ACESFilmicToneMapping;
        r.toneMappingExposure = 1.12;
      }

      this.scene = new T.Scene();
      this.camera = new T.PerspectiveCamera(42, 1, 0.01, 20);
      this.camera.up.set(0, 0, 1);

      this.scene.add(new T.HemisphereLight(0xe8f4ff, 0x253040, 1.7));
      const key = new T.DirectionalLight(0xffffff, 2.2);
      key.position.set(0.45, -0.65, 1.1);
      this.scene.add(key);
      const rim = new T.DirectionalLight(0x79d9e6, 0.9);
      rim.position.set(-0.6, 0.5, 0.55);
      this.scene.add(rim);

      const grid = new T.GridHelper(1.2, 24, 0x385065, 0x202b38);
      grid.rotation.x = Math.PI / 2; /* XZ (Y-up) -> XY (Z-up) */
      this.scene.add(grid);
      const axes = new T.AxesHelper(0.12);
      this.scene.add(axes);

      this.modelRoot = new T.Group();
      this.modelRoot.name = "arm5_urdf";
      this.scene.add(this.modelRoot);
      this._buildRobot();

      const box = new T.Box3().setFromObject(this.modelRoot);
      const size = box.getSize(new T.Vector3());
      const center = box.getCenter(new T.Vector3());
      this.homeTarget = new T.Vector3(0, 0, Math.max(0.18, center.z));
      this.homeRadius = clamp(Math.max(size.x, size.y, size.z) * 1.75, 0.48, 1.5);
      this.view = { theta: -Math.PI / 2, phi: 1.02, radius: this.homeRadius };
      this._applyCamera();

      this._bindControls();
      this.ready = true;
      const st = document.getElementById("arm3dStatus");
      if (st) st.textContent = "URDF · 5 joints · live";
      this.setAngles(this.currentDeg, true);
      this.resize();
      this.requestRender();
    }

    _buildRobot() {
      const T = global.THREE;
      const model = this.model;
      const visualsByLink = {};
      model.links.forEach((link) => { visualsByLink[link.name] = link.visuals || []; });

      const children = new Set(model.joints.map((j) => j.child));
      const roots = model.links.filter((l) => !children.has(l.name));
      if (!roots.length) throw new Error("URDF has no root link");

      model.links.forEach((link) => {
        const group = new T.Group();
        group.name = link.name;
        (link.visuals || []).forEach((v) => {
          const mesh = new T.Mesh(makeGeometry(v.geometry), materialFor(model, v.material));
          mesh.name = link.name + "_visual";
          mesh.position.set(v.xyz[0], v.xyz[1], v.xyz[2]);
          mesh.quaternion.copy(rpyQuaternion(v.rpy || [0, 0, 0]));
          group.add(mesh);
        });
        this.linkGroups[link.name] = group;
      });

      model.joints.forEach((joint) => {
        const pivot = new T.Group();
        pivot.name = joint.name;
        pivot.position.set(joint.xyz[0], joint.xyz[1], joint.xyz[2]);
        const baseQ = rpyQuaternion(joint.rpy || [0, 0, 0]);
        pivot.quaternion.copy(baseQ);
        pivot.userData.baseQuaternion = baseQ.clone();
        pivot.userData.urdf = joint;
        const parent = this.linkGroups[joint.parent];
        const child = this.linkGroups[joint.child];
        if (!parent || !child) throw new Error("Broken URDF joint: " + joint.name);
        parent.add(pivot);
        pivot.add(child);
        if (joint.type === "revolute" || joint.type === "continuous") {
          this.jointPivots.push(pivot);
          this.jointBases.push(baseQ);
        }
      });

      roots.forEach((link) => this.modelRoot.add(this.linkGroups[link.name]));
    }

    _bindControls() {
      const el = this.canvas;
      if (!el || !el.addEventListener) return;
      const points = this._pointers;
      const pos = (e) => ({ x: e.clientX, y: e.clientY });
      const spacing = () => {
        const p = Array.from(points.values());
        return p.length < 2 ? 0 : Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y);
      };
      el.addEventListener("pointerdown", (e) => {
        points.set(e.pointerId, pos(e));
        if (points.size === 2) this._pinch = spacing();
        try { el.setPointerCapture(e.pointerId); } catch (err) {}
        e.preventDefault();
      });
      el.addEventListener("pointermove", (e) => {
        if (!points.has(e.pointerId)) return;
        const prev = points.get(e.pointerId);
        const next = pos(e);
        points.set(e.pointerId, next);
        if (points.size === 1) {
          this.view.theta -= (next.x - prev.x) * 0.009;
          this.view.phi = clamp(this.view.phi - (next.y - prev.y) * 0.009, 0.06, Math.PI - 0.06);
          this._applyCamera();
        } else if (points.size === 2) {
          const d = spacing();
          if (d > 8 && this._pinch > 8) {
            this.view.radius = clamp(this.view.radius * this._pinch / d, 0.22, 3.5);
            this._applyCamera();
          }
          this._pinch = d;
        }
        e.preventDefault();
      });
      const end = (e) => {
        points.delete(e.pointerId);
        this._pinch = points.size === 2 ? spacing() : 0;
      };
      el.addEventListener("pointerup", end);
      el.addEventListener("pointercancel", end);
      el.addEventListener("pointerleave", (e) => { if (points.size && e.buttons === 0) end(e); });
      el.addEventListener("wheel", (e) => {
        this.view.radius = clamp(this.view.radius * Math.exp(e.deltaY * 0.001), 0.22, 3.5);
        this._applyCamera();
        e.preventDefault();
      }, { passive: false });
      el.addEventListener("dblclick", () => this.setView("iso"));
      el.addEventListener("webglcontextlost", (e) => {
        e.preventDefault();
        this._fallback("The 3D graphics context was lost — reload to restore the digital twin.");
      });
      if (global.ResizeObserver) {
        this._ro = new global.ResizeObserver(() => this.resize());
        this._ro.observe(el.parentElement || el);
      } else {
        global.addEventListener("resize", () => this.resize());
      }
    }

    _applyCamera() {
      if (!this.camera || !this.homeTarget) return;
      const v = this.view;
      const sinPhi = Math.sin(v.phi);
      this.camera.position.set(
        this.homeTarget.x + v.radius * sinPhi * Math.cos(v.theta),
        this.homeTarget.y + v.radius * sinPhi * Math.sin(v.theta),
        this.homeTarget.z + v.radius * Math.cos(v.phi)
      );
      this.camera.lookAt(this.homeTarget);
      this.requestRender();
    }

    setView(name) {
      if (!this.view) return;
      if (name === "top") {
        this.view.phi = 0.035;
        this.view.theta = -Math.PI / 2;
      } else if (name === "front") {
        this.view.phi = Math.PI / 2;
        this.view.theta = -Math.PI / 2;
      } else {
        this.view.phi = 1.02;
        this.view.theta = -Math.PI / 2;
        this.view.radius = this.homeRadius;
      }
      this._applyCamera();
    }

    resize() {
      if (!this.renderer || !this.canvas) return;
      const parent = this.canvas.parentElement;
      const w = Math.max(1, (parent && parent.clientWidth) || this.canvas.clientWidth || 640);
      const h = Math.max(1, (parent && parent.clientHeight) || this.canvas.clientHeight || 320);
      if (this.renderer.setSize) this.renderer.setSize(w, h, false);
      if (this.camera) {
        this.camera.aspect = w / h;
        this.camera.updateProjectionMatrix();
      }
      this.requestRender();
    }

    /* deg5: firmware/UI angles in degrees. */
    setAngles(deg5, force) {
      if (!this.ready || !Array.isArray(deg5)) return;
      for (let i = 0; i < 5; i++) {
        const pivot = this.jointPivots[i];
        if (!pivot) continue;
        const value = Number(deg5[i]);
        if (!Number.isFinite(value)) continue;
        this.currentDeg[i] = value;
        let radians;
        if (i === 1) radians = (90 - value) * D2R;       // URDF zero is vertical
        else radians = value * D2R;
        const joint = pivot.userData.urdf;
        if (joint.limit && joint.type !== "continuous") {
          radians = clamp(radians, joint.limit.lower, joint.limit.upper);
        }
        const axis = joint.axis || [0, 0, 1];
        const q = new global.THREE.Quaternion().setFromAxisAngle(
          new global.THREE.Vector3(axis[0], axis[1], axis[2]).normalize(),
          radians
        );
        pivot.quaternion.copy(this.jointBases[i]).multiply(q);
      }
      this.requestRender();
    }

    getJointAngles() {
      return this.jointPivots.map((p, i) => {
        const joint = p.userData.urdf;
        const q = this.jointBases[i].clone().invert().multiply(p.quaternion);
        const axis = new global.THREE.Vector3(joint.axis[0], joint.axis[1], joint.axis[2]).normalize();
        const angle = 2 * Math.atan2(
          new global.THREE.Vector3(q.x, q.y, q.z).dot(axis),
          q.w
        );
        return angle * R2D;
      });
    }

    requestRender() {
      if (!this.ready || this._raf) return;
      const raf = global.requestAnimationFrame || function (fn) { return setTimeout(fn, 16); };
      this._raf = raf(() => { this._raf = 0; this.render(); });
    }

    render() {
      if (!this.ready || !this.renderer) return;
      if (this.renderer.render) this.renderer.render(this.scene, this.camera);
    }
  }

  global.Arm3D = Arm3D;
})(typeof window !== "undefined" ? window : this);

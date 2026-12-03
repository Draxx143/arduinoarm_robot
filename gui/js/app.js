/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Draxx143 — AXIS-5 Robot Arm
 * https://github.com/Draxx143/arduinoarm_robot */
/* ============================================================
 * app.js — منطق اصلی کنترل‌پنل
 * اتصال (Web Serial / شبیه‌ساز) + همه‌ی اجزای UI + پارس پاسخ‌ها
 * ============================================================ */
"use strict";

/* ---------- ذخیره‌سازی امن ---------- */
const Store = {
  mem: {},
  get(k, d) {
    try { const v = localStorage.getItem("arm_" + k); return v === null ? d : v; }
    catch (e) { return (k in this.mem) ? this.mem[k] : d; }
  },
  set(k, v) {
    try { localStorage.setItem("arm_" + k, v); } catch (e) { this.mem[k] = v; }
  },
};

const $ = (id) => document.getElementById(id);

/* ---------- وضعیت کلی ---------- */
const S = {
  mode: "off",                 // off | serial | sim
  serial: new SerialLink(),
  sim: null,
  state: "INIT",
  profileName: "—",
  sleeping: false,
  autoSleep: false,
  demo: { running: false, step: 0, total: FW.DEMO_MOVES.length },
  axes: FW.AXES.map(() => ({ steps: 0, deg: 0, homed: false, enabled: false, moving: false, endstop: "Open" })),
  targets: [0, 0, 0, 0, 0],
  gripDeg: null,               /* v1.0.42: آخرین موقعیت پنجه از کانال GRIP */
  teachLocal: [],
  teachCountFw: null,
  timersFw: null,
  timersLocal: [],
  slots: new Array(FW.MAX_POSITIONS).fill(null),
  history: [],
  histIdx: -1,
  pollTimer: null,
  degMode: true,
  lastWarnAt: 0,
  lastJointInputAt: 0,
  inStatus: false,
  tmpDemo: null,
  tmpSleep: false,
  pendingSlots: null,
  consoleLines: 0,
  caps: null,
  crcCapable: false,
  ackCapable: false,
  ackOn: false,
  localAckMode: false,
  sawPosLine: false,
  legacyFw: false,
  _lastSentCmd: null,
  _lastSentAt: 0,
  _crcRetries: 0,
};

const AXCOLORS = ["#22d3ee", "#a78bfa", "#fb923c", "#34d399", "#f472b6"];
const viz = new ArmViz($("vizCanvas"));
viz.setTargets(S.targets);

/* ============================================================
 * کنسول و رویدادها
 * ============================================================ */
function addConsole(cls, text) {
  const box = $("consoleBox");
  const near = box.scrollTop + box.clientHeight >= box.scrollHeight - 50;
  const div = document.createElement("div");
  div.className = "ln " + cls;
  const ts = document.createElement("span");
  ts.className = "ts";
  ts.textContent = Fmt.time(Date.now());
  div.appendChild(ts);
  div.appendChild(document.createTextNode(text));
  box.appendChild(div);
  if (++S.consoleLines > 600) {
    box.removeChild(box.firstChild);
    S.consoleLines--;
  }
  if (near) box.scrollTop = box.scrollHeight;
}

function addFeed(cls, text) {
  const box = $("feedBox");
  const div = document.createElement("div");
  div.className = "f-line " + cls;
  div.textContent = text;
  box.prepend(div);
  while (box.children.length > 26) box.removeChild(box.lastChild);
}

function toast(msg, type = "info", ms = 3200) {
  const box = $("toasts");
  const t = document.createElement("div");
  t.className = "toast " + type;
  t.textContent = msg;
  box.appendChild(t);
  setTimeout(() => { t.classList.add("hide"); setTimeout(() => t.remove(), 400); }, ms);
  while (box.children.length > 4) box.removeChild(box.firstChild);
}

function confirmModal(title, body) {
  return new Promise((res) => {
    $("modalTitle").textContent = title;
    $("modalBody").textContent = body;
    $("modalBack").classList.add("show");
    const ok = $("modalOk"), cancel = $("modalCancel");
    const done = (v) => {
      $("modalBack").classList.remove("show");
      ok.onclick = cancel.onclick = null;
      res(v);
    };
    ok.onclick = () => done(true);
    cancel.onclick = () => done(false);
  });
}

/* ============================================================
 * کارت انتخاب پورت — اسکن/انتخاب/اتصال خودکار
 * ============================================================ */
const hex4 = (v) => (v || 0).toString(16).padStart(4, "0");
const escH = (t) => String(t == null ? "" : t).replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/* بردها و مبدل‌های رایج — به‌جای VID:PID خام نمایش داده می‌شوند */
const USB_NAMES = {
  "2341:0042": "آردوینو مگا 2560",
  "2341:0010": "آردوینو مگا (ADK)",
  "2341:0043": "آردوینو UNO",
  "2341:0044": "آردوینو میکرو",
  "1a86:7523": "مبدل CH340 (برد کپی)",
  "1a86:5523": "مبدل CH341",
  "10c4:ea60": "مبدل CP210x",
  "0403:6001": "مبدل FTDI FT232",
};
function portLabelFor(info) {
  const key = hex4(info && info.usbVendorId) + ":" + hex4(info && info.usbProductId);
  return USB_NAMES[key] ||
    (info && info.usbVendorId ? "دستگاه USB " + hex4(info.usbVendorId) + ":" + hex4(info.usbProductId) : "پورت سریال");
}
const isBestMatch = (name) => /مگا|آردوینو|CH340|CH341|CP210|FTDI/i.test(name || "");
const PORT_TROUBLE_HTML =
  `<div class="p-none" style="line-height:1.9">&bull; کابل <b>داده</b> استفاده کن نه کابل فقط‌شارژ — یک سوکت دیگر هم امتحان کن
   <br>&bull; در ترمینال: <code dir="ltr">lsusb | grep -i 2341</code> و <code dir="ltr">ls /dev/ttyACM* /dev/ttyUSB*</code>
   <br>&bull; رفع دسترسی: <code dir="ltr">sudo usermod -aG dialout $USER</code> و بعد <b>خروج و ورود دوباره</b>
   <br>&bull; اگر dmesg گفت <i>brltty</i>: <code dir="ltr">sudo apt purge brltty</code> و دوباره وصل کن</div>`;
function connErrorHint(e) {
  const m = e && e.message ? e.message : String(e);
  if (/Permission|Access denie|Unauthorized|cannot open/i.test(m))
    return "لینوکس اجازه نداد — دستور `sudo usermod -aG dialout $USER` را بزن، «خروج و ورود» کن و دوباره وصل شو.";
  if (/No such device|disconnected|not configured|unplugged|break/i.test(m))
    return "برد قطع شد — کابل USB را جدا و دوباره وصل کن و اسکن بزن.";
  return null;
}

async function renderConnCard() {
  const rows = $("portRows");
  if (!rows) return;
  const scan = $("btnScanPorts"), disc = $("btnDiscPort"), chk = $("chkAutoPort");
  const supported = SerialLink.supported;
  if (chk) chk.checked = Store.get("auto_port", "0") === "1";
  if (disc) disc.style.display = S.mode === "serial" ? "" : "none";
  if (scan) {
    scan.style.display = S.mode === "serial" ? "none" : "";
    scan.disabled = !supported;
  }

  if (!supported) {
    rows.innerHTML = `<div class="p-none">این مرورگر از Web Serial پشتیبانی نمی‌کند — از Chrome یا Edge استفاده کن.</div>`;
    const hint = $("portHint");
    if (hint) hint.textContent = S.mode === "sim" ? "شبیه‌ساز فعال است — پورت واقعی لازم نیست." : "برای اتصال واقعی Chrome/Edge دسکتاپ را باز کن.";
    return;
  }

  if (S.mode === "serial") {
    let info = {};
    try { info = S.serial.port && S.serial.port.getInfo ? S.serial.port.getInfo() : {}; } catch (e) {}
    const name = S.serial._label || portLabelFor(info);
    rows.innerHTML = `<div class="port-row on"><span class="p-dot"></span>
      <div class="p-info"><span class="p-name">${escH(name)}</span>
      <span class="p-meta">متصل @ ${S.serial.baud} باود</span></div>
      <span class="p-badge">متصل</span></div>`;
    $("portHint").textContent = "برد متصل است — دستورات به فریم‌ور واقعی می‌روند.";
    return;
  }

  let granted = [];
  try { granted = await S.serial.previouslyGranted(); } catch (e) {}
  rows.innerHTML = "";
  if (!granted.length) {
    rows.innerHTML = `<div class="p-none">هنوز پورتی شناخته نشده — آردوینو را وصل کن و «اسکن پورت‌ها» را بزن.</div>` + PORT_TROUBLE_HTML;
  } else {
    granted.forEach((port) => {
      let info = {};
      try { info = port.getInfo ? port.getInfo() : {}; } catch (e) {}
      const label = portLabelFor(info);
      const last = Store.get("last_port", "") === hex4(info.usbVendorId) + ":" + hex4(info.usbProductId);
      const row = document.createElement("div");
      row.className = "port-row";
      row.innerHTML = `<span class="p-dot"></span>
        <div class="p-info"><span class="p-name">${escH(label)}</span>
        <span class="p-meta">آماده${info.usbVendorId ? " · USB " + hex4(info.usbVendorId) + ":" + hex4(info.usbProductId) : ""}${last ? " · <b>آخرین پورت</b>" : ""}</span></div>
        ${isBestMatch(label) ? '<span class="p-badge">پیشنهادی</span>' : ""}`;
      const b = document.createElement("button");
      b.className = "btn small";
      b.textContent = "اتصال";
      b.onclick = () => connectDirect(port, label);
      row.appendChild(b);
      rows.appendChild(row);
    });
  }
  $("portHint").textContent = S.mode === "sim"
    ? "شبیه‌ساز فعال است — برای برد واقعی اسکن کن."
    : "پورت را انتخاب کن یا «اسکن پورت‌ها» را بزن.";
}

async function connectDirect(port, label) {
  if (S.mode === "serial" || !SerialLink.supported) return;
  stopSim();
  const baud = parseInt($("selBaud").value, 10);
  try {
    addConsole("sys", `[SYS] باز کردن ${label || "پورت"} @ ${baud} …`);
    await S.serial.connectPort(port, baud, label || null);
  } catch (e) {
    const hint = connErrorHint(e);
    const msg = hint || "اتصال ناموفق: " + (e && e.message);
    addConsole("err", "!! " + msg);
    $("portHint").textContent = msg;
    toast(msg, "err", 6000);
    renderConnCard();
  }
}

/* ============================================================
 * ارسال و دریافت
 * ============================================================ */
function send(text, opts = {}) {
  if (!text) return false;
  const clean = String(text).trim();
  if (!clean) return false;
  if (!opts._liveJoint && /^(?:stop|estop|home|disable|sleep|reset|abort|clearstate|move|deg|follow|moveall|ik|demo|play|loadpos|traj)(?:\s|$)/i.test(clean)) cancelLiveJointSends();
  /* auto = پرسش خودکار (poll). کنسول و فید را شلوغ نکند و وقتی وصل نیست
     بی‌صدا رد شود — وگرنه هر ۳۳۰ms یک خط «» pos» و یک هشدار می‌آمد. */
  const auto = !!opts.auto;
  if (S.mode === "off") {
    if (auto) return false;
    const now = Date.now();
    addConsole("warn", "⛔ ارسال نشد («" + clean + "») — ابتدا متصل شو یا شبیه‌ساز را روشن کن");
    if (now - S.lastWarnAt > 3000) {
      toast("ابتدا به آردوینو وصل شو یا شبیه‌ساز را روشن کن", "warn");
      S.lastWarnAt = now;
    }
    return false;
  }
  /* سازگاری با فریم‌ور قدیمی: قبل از home در حالت ESTOP، ابتدا reset بفرست */
  if (!auto && !opts._resetPreSent && S.mode === "serial" && S.legacyFw &&
      S.state === "ESTOP" && /^home(?:\s+\d+)?$/i.test(clean)) {
    send(Cmd.reset(), { auto: true, _resetPreSent: true });
  }
  if (clean.toLowerCase() === "status") S._statusFromPoll = auto;
  if (auto) {
    S._autoEcho = clean.toLowerCase();
    S._autoEchoAt = Date.now();
  } else {
    S._autoEcho = null;   /* دستورِ دستی: اکویش دیده شود */
  }
  if (!auto && !opts._retry) {
    addConsole("tx", "» " + clean);
    addFeed("tx", "» " + clean);
    S._pollBlock = false;
    S.manualAt = Date.now();
    S._lastSentCmd = clean;
    S._lastSentAt = Date.now();
    S._crcRetries = 0;
    if (/^pos\b/i.test(clean)) { S._posManual = true; S._posManualAt = Date.now(); }
    if (/^ack(?:\s+(on|off))?$/i.test(clean)) { S._ackProbeAt = Date.now(); }
  }
  if (S.mode === "serial") {
    const wire = (S.crcCapable && !opts._plain) ? FW.frameCmd(clean) : clean;
    S.serial.write(wire).catch((e) => {
      if (S.mode !== "serial" || SerialLink._isDeviceLostError(e)) return;
      addConsole("err", "!! خطای ارسال: " + e.message);
      toast("خطای ارسال: " + e.message, "err");
    });
    if (!auto && S.localAckMode && !/^(ack|pos|status)\b/i.test(clean)) {
      addConsole("rx", `>> ACK: ${clean} - sent (local)`);
    }
  } else if (S.sim) {
    S.sim.handle(clean);
  }
  return true;
}

/* نشانه‌های قطعیِ خودِ فریم‌ور. با baudِ غلط هم بایت می‌آید — ولی بی‌معنی؛
   پس «RX > 0» به‌تنهایی دلیلِ سالم بودنِ اتصال نیست. */
const BOARD_MARKERS = /AXIS-5 Firmware|System Status|>>\s*POS|>>\s*NVM:|State:|Homed:|Unknown command|System initialized/i;

function rxLine(line, fromSim = false) {
  const trimmed = line.trim();
  if (BOARD_MARKERS.test(trimmed)) S._sawBoardText = true;
  const isPosSync = /^>>\s*POS\s/.test(trimmed);
  const isGripSync = /^>>\s*GRIP\s/.test(trimmed);   /* v1.0.42: جفتِ POS */
  const isCrcErr = /^!!\s*CRC_ERR\b/.test(trimmed);

  const RE_STATUS_HEADER = /^=*\s*System Status/;
  const RE_STATUS_FOOTER = /^={6,}$/;   /* هر ردیفِ بلندِ «=» بلوک را می‌بندد */
  const RE_BLOCK_BREAKER = /^(Moving |>> (?!POS\b|GRIP\b)|!!(?!\s*EMERGENCY STOP ACTIVE)|Format:|Invalid|Unknown|Saved |Loaded |Slot )/;
  /* اکوی دستوری که خودِ GUI فرستاده (poll) — نه اکوی دستورِ کاربر */
  const echoOf = /^>(?!>)\s*(.+)$/.exec(trimmed);
  if (echoOf) {
    S._lastBoardEcho = echoOf[1].trim().toLowerCase();
    S._lastBoardEchoAt = Date.now();
  }
  const isAutoEcho = !!echoOf && S._autoEcho != null &&
    Date.now() - (S._autoEchoAt || 0) < 1500 &&
    echoOf[1].trim().toLowerCase() === S._autoEcho;

  if (/^>>\s*ALL JOINTS HOMED/i.test(trimmed)) zeroHomedSliders();

  const ev = Parse.line(line);

  /* بلوک status */
  if (trimmed.startsWith(">> Ack mode ON")) { S.ackOn = true; S.localAckMode = false; setAckUI(true); }
  else if (trimmed.startsWith(">> Ack mode OFF")) { S.ackOn = false; S.localAckMode = false; setAckUI(false); }

  if (RE_STATUS_HEADER.test(trimmed)) {
    S.inStatus = true;
    S._pollBlock = S._statusFromPoll === true;
    S._statusFromPoll = false;
    S._blockLines = 0;
    if (!S._pollBlock) addConsole("rx", line);
    S.tmpDemo = null;
    S.tmpSleep = false;
    S.pendingSlots = null;
    return;
  }
  if (S.inStatus && RE_STATUS_FOOTER.test(trimmed)) {
    S.inStatus = false;
    const show = !S._pollBlock;
    S._pollBlock = false;
    if (show) addConsole("rx", line);
    S.demo = S.tmpDemo || { running: false, step: 0, total: FW.DEMO_MOVES.length };
    S.sleeping = S.tmpSleep;
    if (S.mode === "serial" && (S.posUnsupported || !S.sawPosLine)) {
      applyJointPos(S.axes.map((a) => a.deg));
    }
    renderStats();
    renderEnergy();
    renderSlots();
    return;
  }
  if (S.inStatus && S._pollBlock) {
    /* داخلِ بلوکِ poll: فقط پردازش، بدون چاپ */
    S._blockLines = (S._blockLines || 0) + 1;
    if (S._blockLines > 30 || RE_BLOCK_BREAKER.test(trimmed)) {
      S.inStatus = false;
      S._pollBlock = false;
      if (!isCrcErr) addConsole("rx", line);
    }
  } else if (isAutoEcho || isCrcErr) {
    /* «> status» و «> pos» ی که poll فرستاده یا CRC_ERR بازپخش‌شده: بی‌صدا */
  } else if (isPosSync) {
    /* خط POS هیچ‌وقت چاپ نمی‌شود — مگر یک «pos» دستیِ خودِ کاربر.
       پرچم اینجا پاک نمی‌شود: خط GRIP بلافاصله بعدش می‌آید و مال همان
       پاسخ است؛ هر دو با هم نشان داده می‌شوند. مهلت ۲ ثانیه‌ای هم هست تا
       اگر فریم‌ور قدیمی GRIP نفرستاد، پرچم برای poll بعدی نماند. */
    if (S._posManual && Date.now() - (S._posManualAt || 0) < 2000) addConsole("rx", line);
  } else if (isGripSync) {
    /* جفتِ POS: همان قانون سکوت، ولی اینجا پرچمِ «pos دستی» پاک می‌شود */
    if (S._posManual && Date.now() - (S._posManualAt || 0) < 2000) addConsole("rx", line);
    S._posManual = false;
  } else {
    addConsole("rx", line);
  }
  if (/^>(?!>)/.test(trimmed)) return; /* اکوی خود فریم‌ور (تک >) */
  if (!ev) return;

  switch (ev.type) {
    case "axis": {
      const a = S.axes[ev.axis];
      if (!a) break;
      a.steps = ev.steps; a.deg = ev.deg; a.homed = ev.homed;
      a.enabled = ev.enabled; a.moving = ev.moving; a.endstop = ev.endstop;
      renderAxisCard(ev.axis);
      viz.setAngles(S.axes.map((x) => x.deg), S.mode === "sim");
      break;
    }
    case "state": setStateUI(ev.key); break;
    case "profile":
      S.profileName = ev.name;
      $("profileNow").textContent = ev.name;
      syncProfileRadios(ev.name);
      break;
    case "sleeping": S.tmpSleep = true; break;
    case "demoRun": S.tmpDemo = { running: true, step: ev.step, total: ev.total }; break;
    case "demoStep":
      S.demo = { running: true, step: ev.step, total: ev.total };
      renderStats(); highlightDemoPose(ev.step);
      addFeed("rx-ok", `🎬 دمو: حرکت ${ev.step}/${ev.total}`);
      break;
    case "posSaved":
      S.slots[ev.slot] = { name: "Pos" + ev.slot };
      renderSlots();
      toast(`موقعیت در اسلات ${ev.slot} ذخیره شد`, "ok");
      break;
    case "posLoaded":
      toast(`اسلات ${ev.slot} فراخوانی شد — بازو در حرکت`, "info");
      setTimeout(() => send(Cmd.status(), { auto: true }), 900);
      break;
    case "slotEmpty": toast(`اسلات ${ev.slot} خالی است`, "warn"); break;
    case "slotsListStart": S.pendingSlots = {}; break;
    case "slotItem":
      if (S.pendingSlots) S.pendingSlots[ev.slot] = { name: ev.name };
      break;
    case "teachCount":
      S.teachCountFw = ev.count;
      $("teachCountLabel").textContent = ev.count;
      $("statTeach").textContent = ev.count;
      break;
    case "teachStepSaved":
      S.teachLocal.push(currentDegs());
      renderTeachTimeline();
      break;
    case "teachStart":
      S.teachLocal = [];
      renderTeachTimeline();
      toast("ضبط آموزش شروع شد — با «ثبت استپ» نقاط را ثبت کن", "info");
      break;
    case "teachStopped":
      S.teachCountFw = ev.count;
      $("teachCountLabel").textContent = ev.count;
      toast(`ضبط پایان یافت — ${ev.count} استپ ثبت شد`, "ok");
      break;
    case "playStart": toast(`پخش ${ev.count} استپ شروع شد`, "info"); break;
    case "playDone": toast("پخش آموزش کامل شد ✓", "ok"); break;
    case "sleepNow": S.sleeping = true; renderEnergy(); break;
    case "wakeNow": S.sleeping = false; renderEnergy(); break;
    case "autoSleepOn": S.autoSleep = true; renderEnergy(); break;
    case "autoSleepOff": S.autoSleep = false; renderEnergy(); break;
    case "timers":
      S.timersFw = ev.count;
      renderTimersLocal();
      break;
    case "ikResult":
      $("ikResult").textContent = "IK ⇒ " + ev.angles.map((a) => a.toFixed(1) + "°").join(" | ");
      toast("کینماتیک معکوس حل شد — بازو حرکت می‌کند", "ok");
      break;
    case "fkResult":
      $("fkResult").textContent = `FK ⇒ X=${ev.x}  Y=${ev.y}  Z=${ev.z} (mm)`;
      break;
    case "ready":
      toast("✅ سیستم آماده است!", "ok");
      setStateUI("READY");
      break;
    case "moveDone": addFeed("rx-ok", "✔ حرکت کامل شد"); break;
    case "estop":
      S._estopAckAt = Date.now();   /* v1.0.36 */
      toast("⛔ توقف اضطراری فعال شد!", "err", 5000);
      setStateUI("ESTOP");
      S.demo.running = false;
      break;
    case "pos":                       /* v1.0.36: همگام‌سازی اسلایدرها از سمت برد */
      S.sawPosLine = true;
      S.posUnsupported = false;
      enablePosPollIfNeeded();
      applyJointPos(ev.deg);
      break;
    case "grip":                      /* v1.0.42: همگام‌سازی اسلایدر پنجه */
      applyGripPos(ev.deg);
      break;
    case "caps":
      S.caps = new Set(ev.caps);
      S.crcCapable = S.caps.has("CRC8");
      S.ackCapable = S.caps.has("ACK");
      if (S.caps.has("POS")) {
        S.sawPosLine = true;
        enablePosPollIfNeeded();
      }
      break;
    case "ackMode":
      S.ackOn = ev.on;
      S.localAckMode = false;
      setAckUI(ev.on);
      break;
    case "ackExec":
      addFeed("rx-ok", "✓ ACK: " + ev.cmd);
      break;
    case "crcError":
      if (S.mode === "serial" && S._lastSentCmd &&
          Date.now() - (S._lastSentAt || 0) < 1500 &&
          (S._crcRetries || 0) < 2) {
        S._crcRetries = (S._crcRetries || 0) + 1;
        send(S._lastSentCmd, { _retry: true });
      } else {
        addConsole("warn", "!! نویز سریال باعث خطای CRC شد — فرمان را دوباره بفرست");
        toast("نویز سریال (CRC_ERR)", "warn");
      }
      break;
    case "nvmRestored":
      S._nvmRestored = { source: ev.source, homed: ev.homed, total: ev.total, at: Date.now() };
      if (ev.total > 0 && ev.homed === ev.total) {
        S.axes.forEach((ax, i) => { ax.homed = true; ax.enabled = true; renderAxisCard(i); });
        setStateUI("READY");
        toast(`✅ وضعیت هوم و موقعیت بازو از حافظه برد (${ev.source}) بازیابی شد — نیازی به هوم مجدد نیست`, "ok", 4500);
      } else if (ev.homed > 0) {
        toast(`بخشی از وضعیت از حافظه برد بازیابی شد (${ev.source}: ${ev.homed}/${ev.total})`, "info", 4000);
      }
      break;
    case "nvmSaved":
      addFeed("rx-ok", "💾 وضعیت برد در حافظه ذخیره شد");
      toast("وضعیت مفاصل و هوم در حافظه برد ذخیره شد ✓", "ok");
      break;
    case "nvmCleared":
      S._nvmRestored = null;
      S.axes.forEach((ax, i) => { ax.homed = false; renderAxisCard(i); });
      if (S.state === "READY") setStateUI("INIT");
      addFeed("warn", "⌫ حافظه وضعیت برد پاک شد");
      toast("حافظه وضعیت برد پاک شد — پیش از حرکت دوباره هوم کن", "warn", 4500);
      break;
    case "axisHomed":
      toast("✅ محور هوم شد", "ok");
      break;
    case "fw":                        /* v1.0.38: گیت نسخهٔ فریم‌ور */
      S.fwVersion = ev.version;
      S.legacyFw = !FW.versionOk(ev.version);
      enablePosPollIfNeeded();
      if (FW.cmpVersion(ev.version, "1.0.45") < 0 && !S._speedBoostedLegacy && S.mode === "serial") {
        S._speedBoostedLegacy = true;
        send("speed 150", { auto: true });
      }
      if (S.legacyFw && !S._fwWarned) {
        S._fwWarned = true;
        const boostNote = FW.cmpVersion(ev.version, "1.0.45") < 0 ? " + سرعت ۱۵۰٪" : "";
        toast(`فریم‌ور برد v${ev.version} است — v${FW.EXPECTED_FW}+ توصیه می‌شود (حالت سازگاری${boostNote} فعال شد).`, "warn", 7000);
        const h = $("portHint");
        if (h) h.innerHTML = `<b style="color:#ff9b9e">⚠ فریم‌ور برد قدیمی است (v${ev.version})</b> — برای حفظ موقعیت بعد از قطع USB، CRC ضدنویز و سرعت پیش‌فرض جدید، فریم‌ور v${FW.EXPECTED_FW} را از <b>firmware/RobotArm_Firmware/</b> روی Mega فلش کن.`;
      }
      break;
    case "rangeError":
      toast(`زاویه‌ی محور ${ev.axis + 1} خارج از محدوده مجاز است!`, "err");
      break;
    case "unknown":
      if (S._ackProbeAt && Date.now() - S._ackProbeAt < 1500) {
        S._ackProbeAt = 0;
        S.localAckMode = !!S.ackOn;
        setAckUI(S.localAckMode);
        addConsole("sys", `[SYS] فریم‌ور برد دستور ack ندارد — حالت تاییدیه محلی ${S.localAckMode ? "روشن" : "خاموش"} شد`);
        break;
      }
      /* اگر این «ناشناخته» مالِ poll همگام‌سازی روی برد قدیمی است، خاموشش کن */
      if (disablePosIfUnsupported()) break;
      toast("دستور ناشناخته — راهنما را ببین", "warn");
      break;
    case "homingStart": toast("هومینگ هوشمند شروع شد…", "info"); break;
    case "demoStart": S.demo.running = true; renderStats(); break;
    case "demoStop": S.demo.running = false; renderStats(); break;
    case "demoDone":
      S.demo.running = false; renderStats();
      toast("🎬 دمو کامل شد", "ok");
      break;
    case "error": addFeed("rx-err", "!! " + ev.msg); break;
  }
}

function setStateUI(key) {
  S.state = key;
  const st = FW.STATES[key] || FW.STATES.INIT;
  const badge = $("stateBadge");
  $("stateLabel").textContent = st.label;
  badge.querySelector(".dot").style.background = st.color;
  badge.style.borderColor = st.color + "88";
  badge.style.color = st.color;
  badge.classList.toggle("estop", key === "ESTOP");
  viz.setState(key);
  renderStats();
}

/* ---- v1.0.33: جداکننده — بکش تا عرض کنسول عوض شود؛ پنل کناری هم‌زمان جابه‌جا می‌شود ----
 * ⚠ این دو بلوکِ «{ … }» عمداً در سطحِ بالای فایل‌اند: در زمانِ بارگذاریِ صفحه
 * اجرا می‌شوند. قبلاً اشتباهاً **داخلِ بدنه‌ی setAckUI** گیر افتاده بودند، پس
 * (۱) جداکننده و پنجره‌ی آزادِ کنسول هیچ‌وقت راه نمی‌افتادند و (۲) هر بار که
 * setAckUI صدا می‌شد — یعنی هر اتصال و هر تغییرِ ACK — یک دست listenerِ تازه
 * روی همان المان‌ها ثبت می‌شد. */
{
  const split = $("colSplit");
  const root = document.documentElement;
  const clampW = (w) => Math.max(320, Math.min(820, w));
  const saved = parseInt(Store.get("side_w", "0"), 10);
  if (saved >= 320 && saved <= 820) root.style.setProperty("--sideW", saved + "px");
  let drag = null;
  split.addEventListener("pointerdown", (e) => {
    const cur = root.style.getPropertyValue("--sideW") || "392px";
    drag = { x: e.clientX, w: parseFloat(cur) || 392 };
    split.classList.add("dragging");
    document.body.classList.add("col-dragging");
    try { split.setPointerCapture(e.pointerId); } catch (err) {}
    e.preventDefault();
  });
  split.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const w = clampW(drag.w + (drag.x - e.clientX));
    root.style.setProperty("--sideW", w + "px");
  });
  const endDrag = () => {
    if (!drag) return;
    drag = null;
    split.classList.remove("dragging");
    document.body.classList.remove("col-dragging");
    const w = parseInt(root.style.getPropertyValue("--sideW"), 10) || 0;
    if (w) Store.set("side_w", String(w));
  };
  split.addEventListener("pointerup", endDrag);
  split.addEventListener("pointercancel", endDrag);
}

/* ---- v1.0.34: کنسول = پنجره‌ی واقعی (جابه‌جایی با هدر، اندازه با گوشه، ذخیره‌ی موقعیت) ---- */
{
  const card = (function () {
    const b = $("btnFloatConsole");
    return b ? b.closest(".card") : null;
  })();
  const head = card ? card.querySelector("h3") : null;
  const grip = $("winGrip");
  const btnF = $("btnFloatConsole");
  const clamp = (v, a, b2) => Math.max(a, Math.min(b2, v));
  const save = () => {
    if (!card) return;
    const f = card.classList.contains("float-win");
    const g = f ? {
      x: parseInt(card.style.left, 10) || 0,
      y: parseInt(card.style.top, 10) || 0,
      w: parseInt(card.style.width, 10) || 0,
      h: parseInt(card.style.height, 10) || 0,
    } : (r => ({ x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }))(card.getBoundingClientRect());
    Store.set("win_console", JSON.stringify({ f: f ? 1 : 0, x: g.x, y: g.y, w: g.w, h: g.h }));
  };
  const load = () => { try { return JSON.parse(Store.get("win_console", "{}") || "{}"); } catch (e) { return {}; } };
  const setFloat = (on, geom) => {
    if (!card) return;
    card.classList.toggle("float-win", on);
    if (btnF) btnF.classList.toggle("on", on);
    if (on) {
      const g = geom || load();
      const W = g.w || clamp(Math.round(window.innerWidth * 0.4), 420, 1000);
      const H = g.h || Math.round(window.innerHeight * 0.8);
      const X = (g.x === undefined || g.x === null) ? Math.max(8, window.innerWidth - W - 24) : g.x;
      const Y = (g.y === undefined || g.y === null) ? 90 : g.y;
      card.style.width = W + "px";
      card.style.height = H + "px";
      card.style.left = clamp(X, 4, Math.max(4, window.innerWidth - W - 4)) + "px";
      card.style.top = clamp(Y, 4, Math.max(4, window.innerHeight - H - 4)) + "px";
      if (btnF) btnF.textContent = "⇤ سنجاق";
    } else {
      card.style.cssText = "";
      if (btnF) btnF.textContent = "⤢ آزاد";
    }
    save();
  };
  const g0 = load();
  if (g0 && g0.f === 1) setFloat(true, g0);
  if (btnF) btnF.onclick = () => setFloat(!card.classList.contains("float-win"));
  if (head) {
    head.addEventListener("dblclick", () => { if (card.classList.contains("float-win")) setFloat(false); });
    let drag = null;
    head.addEventListener("pointerdown", (e) => {
      if (!card.classList.contains("float-win") || (e.target.closest && e.target.closest("button"))) return;
      const r = card.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      document.body.classList.add("win-dragging");
      try { head.setPointerCapture(e.pointerId); } catch (er) {}
      e.preventDefault();
    });
    head.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const W = card.offsetWidth, H = card.offsetHeight;
      card.style.left = clamp(e.clientX - drag.dx, 4, Math.max(4, window.innerWidth - W - 4)) + "px";
      card.style.top = clamp(e.clientY - drag.dy, 4, Math.max(4, window.innerHeight - H - 4)) + "px";
    });
    const endD = () => { if (drag) { drag = null; document.body.classList.remove("win-dragging"); save(); } };
    head.addEventListener("pointerup", endD);
    head.addEventListener("pointercancel", endD);
  }
  if (grip) {
    let rz = null;
    grip.addEventListener("pointerdown", (e) => {
      if (!card.classList.contains("float-win")) return;
      rz = { x: e.clientX, y: e.clientY, w: card.offsetWidth, h: card.offsetHeight };
      document.body.classList.add("win-resizing");
      try { grip.setPointerCapture(e.pointerId); } catch (er) {}
      e.preventDefault();
    });
    grip.addEventListener("pointermove", (e) => {
      if (!rz) return;
      card.style.width = clamp(rz.w + (e.clientX - rz.x), 380, Math.max(380, window.innerWidth - 8)) + "px";
      card.style.height = clamp(rz.h + (e.clientY - rz.y), 280, Math.max(280, window.innerHeight - 8)) + "px";
    });
    const endR = () => { if (rz) { rz = null; document.body.classList.remove("win-resizing"); save(); } };
    grip.addEventListener("pointerup", endR);
    grip.addEventListener("pointercancel", endR);
  }
}

/* ============================================================
 * حالت اتصال: سریال / شبیه‌ساز / خاموش
 * ============================================================ */
/* دکمه تاییدیه (ACK) — وضعیت از جواب خود برد همگام می‌شود */
function setAckUI(on) {
  const b = $("btnAck");
  if (!b) return;
  b.textContent = on ? "\u2713 تاییدیه: روشن" : "\u2713 تاییدیه: خاموش";
  b.classList.toggle("on", on);
}

function setMode(mode) {
  S.mode = mode;
  document.body.classList.toggle("sim-mode", mode === "sim");
  if (mode === "off") {
    for (const k in _jtPending) {
      if (_jtPending[k] && _jtPending[k].t) clearTimeout(_jtPending[k].t);
      _jtPending[k] = null;
    }
    if (_gripLiveT) { clearTimeout(_gripLiveT); _gripLiveT = null; }
    S.caps = null;
    S.crcCapable = false;
    S.ackCapable = false;
    S.ackOn = false;
    S.localAckMode = false;
    S.sawPosLine = false;
    S.legacyFw = false;
    S.fwVersion = null;
    S._fwWarned = false;
    S._speedBoostedLegacy = false;
    S._lastBoardEcho = null;
    S._nvmRestored = null;
  }
  renderConnCard();
  const led = $("led");
  led.className = "led" + (mode === "serial" ? " on" : mode === "sim" ? " sim" : "");
  $("connText").textContent = mode === "serial" ? "متصل (سریال)" : mode === "sim" ? "شبیه‌ساز" : "قطع";
  $("connMode").textContent = mode === "serial" ? ("Web Serial @ " + S.serial.baud) : mode === "sim" ? "شبیه‌سازی فریم‌ور" : "—";
  $("simBanner").classList.toggle("show", mode === "sim");
  $("btnConnect").textContent = mode === "serial" ? "⛔ قطع اتصال" : "🔗 اتصال به آردوینو";
  $("btnSim").textContent = mode === "sim" ? "⏹ خاموش کردن شبیه‌ساز" : "🎛 شبیه‌ساز";
  restartPoll();
}

function startSim() {
  if (S.mode === "serial") { toast("اول اتصال سریال را قطع کن", "warn"); return; }
  S.sim = new SimFirmware((l) => rxLine(l, true));
  S.ackOn = false;
  S.localAckMode = false;
  setAckUI(false);
  setMode("sim");
  setStateUI("INIT");
  syncSimFrame(true);
  /* بنر راه‌اندازی مثل خود آردوینو */
  ["======================================",
   "5 DOF Robot Arm - TEST MODE (No ROS)",
   "======================================",
   "[SIM] شبیه‌ساز فریم‌ور در مرورگر اجرا شد",
   "System initialized.",
   "======================================"].forEach((l) => addConsole("sys", l));
  addFeed("warn", "🎛 شبیه‌ساز فعال شد");
  toast("شبیه‌ساز فعال شد — همه‌چیز مثل آردوینو واقعی جواب می‌دهد", "info", 4200);
  Store.set("prefer_hw", "0");
}

function stopSim() {
  S.sim = null;
  if (S.mode === "sim") setMode("off");
}

async function toggleSerial() {
  if (S.mode === "serial") {
    await S.serial.disconnect();
    return;
  }
  if (!SerialLink.supported) {
    toast("مرورگرت Web Serial ندارد — از Chrome/Edge استفاده کن یا شبیه‌ساز را روشن کن", "err", 5000);
    return;
  }
  stopSim();
  const baud = parseInt($("selBaud").value, 10);
  try {
    addConsole("sys", `[SYS] در حال اتصال با باودریت ${baud} …`);
    await S.serial.connect(baud);
    Store.set("prefer_hw", "1");
  } catch (e) {
    if (/No port selected|select/i.test(e.message)) {
      addConsole("sys", "[SYS] انتخاب پورت لغو شد");
      const hint = $("portHint");
      if (hint) hint.textContent = "چوزر بسته شد. اگر پورتت در لیست نبود، چک‌لیست پایین را اجرا کن: " ;
      toast("اگر پورت در چوزر نبود: کابل داده، دسترسی dialout، و حذف brltty را چک کن", "warn", 7000);
    } else {
      const hint = connErrorHint(e);
      const msg = hint || "اتصال ناموفق: " + e.message;
      addConsole("err", "!! " + msg);
      const hint2 = $("portHint");
      if (hint2) hint2.textContent = msg;
      toast(msg, "err", 6000);
    }
  }
}

S.serial.onConnect = (baud) => {
  setMode("serial");
  addConsole("sys", `[SYS] پورت باز شد @ ${baud} — برد ریست شد و در حالِ بالا آمدن است…`);
  addFeed("rx-ok", "🔗 پورت باز شد @" + baud);
  toast("پورت باز شد — منتظرِ پاسخِ برد…", "ok");
  const restoredAllHomed = Boolean(S._nvmRestored && S._nvmRestored.total > 0 && S._nvmRestored.homed === S._nvmRestored.total);
  setStateUI(restoredAllHomed ? "READY" : "INIT");
  S._connAt = Date.now(); S._rxWarned = false;
  if (!S.fwVersion && !S._nvmRestored) S._sawBoardText = false;
  S._diagDone = false;
  if (S.fwVersion && FW.cmpVersion(S.fwVersion, "1.0.45") < 0 && !S._speedBoostedLegacy) {
    S._speedBoostedLegacy = true;
    setTimeout(() => { if (S.mode === "serial") send("speed 150", { auto: true }); }, 400);
  }
  try {
    const info = S.serial.port && S.serial.port.getInfo ? S.serial.port.getInfo() : {};
    Store.set("last_port", hex4(info.usbVendorId) + ":" + hex4(info.usbProductId));
  } catch (e) {}
  setAckUI(false); /* برد موقع اتصال ریست شده — ack به پیش‌فرض (خاموش) برگشته */
  renderConnCard();
  setTimeout(() => { if (S.mode === "serial") send(Cmd.status(), { auto: true }); }, 600);
  setTimeout(() => { if (S.mode === "serial") send(Cmd.status(), { auto: true }); }, 3000);
};
S.serial.onDisconnect = (info) => {
  const was = S.mode === "serial";
  if (was) setMode("off");
  addConsole("sys", "[SYS] اتصال قطع شد");
  if (was && info && info.unexpected) {
    toast("اتصال آردوینو قطع شد", "warn", 3500);
  }
  renderConnCard();
};
S.serial.onLine = (l) => rxLine(l);
S.serial.onError = (m) => {
  if (S.mode !== "serial") return;
  if (SerialLink._isDeviceLostError({ message: m })) return;
  const now = Date.now();
  if (S._lastSerialErrMsg === m && now - (S._lastSerialErrAt || 0) < 3000) return;
  S._lastSerialErrMsg = m;
  S._lastSerialErrAt = now;
  addConsole("err", "!! " + m);
  toast(m, "err");
};

/* ============================================================
 * استعلام وضعیت (Polling)
 * ============================================================ */
function enablePosPollIfNeeded() {
  if (S.mode !== "serial" || S.posUnsupported || S.posTimer) return;
  if (S.sawPosLine || (S.caps && S.caps.has("POS"))) {
    S.posTimer = setInterval(pollPos, 330);
  }
}

function restartPoll() {
  /* هر اتصال تازه یک شانس دوباره به کانال POS می‌دهد: شاید در این فاصله
     فریم‌ور برد را فلش کرده باشی. */
  S.posUnsupported = false;
  if (S.pollTimer) clearInterval(S.pollTimer);
  S.pollTimer = null;
  if (S.posTimer) clearInterval(S.posTimer);
  S.posTimer = null;
  if (S.mode === "off") return;
  const v = parseInt($("selPoll").value, 10);
  if (v > 0) S.pollTimer = setInterval(pollStatus, v);
  if (S.mode === "serial") enablePosPollIfNeeded();
}

/* ایمنی اضافه برای بردهای قدیمی پیش از v1.0.36 که دستور «pos» نداشتند.
   اگر قبلاً «>> POS» دیده شده یا خطای ناشناخته مربوط به دستور دیگری است،
   هرگز به اشتباه کانال POS را از کار نمی‌اندازد. */
function disablePosIfUnsupported() {
  if (!S.posTimer || S.posUnsupported) return false;
  if (S.sawPosLine || (S.caps && S.caps.has("POS"))) return false;
  if (Date.now() - (S._lastPosPollAt || 0) > 1500) return false;  /* مالِ pos نبود */
  if (S._lastBoardEcho && Date.now() - (S._lastBoardEchoAt || 0) < 1500 &&
      S._lastBoardEcho !== "pos") {
    return false;
  }
  clearInterval(S.posTimer);
  S.posTimer = null;
  S.posUnsupported = true;
  addConsole("sys", "[SYS] فریم‌ور برد دستور «pos» ندارد — همگام‌سازی اسلایدر از راه status انجام می‌شود.");
  const h = $("portHint");
  if (h) h.innerHTML = `<b style="color:#ff9b9e">⚠ فریم‌ورِ برد «pos» ندارد</b> — اسلایدرها با نرخ status همگام می‌شوند؛ برای همگام‌سازی زنده و آخرین اصلاحات، <b>firmware/RobotArm_Firmware/</b> (v${FW.EXPECTED_FW}) را روی Mega فلش کن.`;
  return true;
}

function pollStatus() {
  if (S.mode === "off") return;
  if (S.inStatus) return;
  if (Date.now() - (S.manualAt || 0) < 900) return;
  send(Cmd.status(), { auto: true });
}

function pollPos() {
  if (S.mode !== "serial") return;
  if (S.inStatus) return;
  if (Date.now() - (S.manualAt || 0) < 900) return;
  /* drag-safe: وسط کار با اسلایدر/کادر عدد، عدد زیر دست کاربر نپرد */
  const ae = document.activeElement;
  if (ae && typeof ae.id === "string" && /^(jSlider|jNum|grip|ma|ik|fk|gt)/.test(ae.id)) return;
  if (S.jHeld && S.jHeld.some(Boolean)) return;
  if (S.gripHeld) return;
  if (Date.now() - (S.lastJointInputAt || 0) < 900) return;
  S._lastPosPollAt = Date.now();
  send(Cmd.pos(), { auto: true });
}

/* ============================================================
 * برو به مختصات (GO TO XYZ)
 *
 * مدل هندسی دقیقاً همانی است که فریم‌ور در IK.cpp حل می‌کند: ساعدِ مؤثر
 * L2+L3، چون مچ صفر نگه داشته می‌شود و ابزار در امتداد ساعد است.
 * Kin.ik در firmware.js هم همان مدل است، پس «فقط محاسبه» همان چیزی را
 * نشان می‌دهد که برد انجام می‌دهد.
 *
 * نکته‌ی مهم: قبل از فرستادن، زوایای حل‌شده با محدوده‌ی درجه‌ی هر جوینت
 * (Config.h) چک می‌شوند. قبلاً GUI مختصاتی را پیشنهاد می‌داد که فریم‌ور
 * با «Axis 3 out of range» رد می‌کرد و از دید کاربر «کار نمی‌کرد».
 * ============================================================ */
/* بستن امن دکمه‌ها: اگر id نبود، به‌جای شکستنِ کل سیم‌کشی، هشدار بده */
function bindClick(id, fn) {
  const el = typeof id === "string" ? $(id) : id;
  if (!el) { console.warn("[bind] id پیدا نشد:", id); return; }
  el.addEventListener("click", fn);
  return el;
}

function gotoGeom() {
  const { L1, L2, L3 } = FW.LINKS;
  const L2e = L2 + L3;                       /* ساعد مؤثر (مچ صفر) */
  return { L1, L2e, max: L1 + L2e, min: Math.abs(L1 - L2e) };
}

/* حداقل فاصله‌ای که آرنج (J3) از سقف درجه‌اش رد نشود */
function gotoMinReach() {
  const g = gotoGeom();
  const j3max = (FW.AXES[2].max * Math.PI) / 180;
  const sq = g.L1 * g.L1 + g.L2e * g.L2e + 2 * g.L1 * g.L2e * Math.cos(j3max);
  return Math.sqrt(Math.max(0, sq));
}

function gotoRead() {
  const x = parseFloat($("gtX").value), y = parseFloat($("gtY").value), z = parseFloat($("gtZ").value);
  if (![x, y, z].every((v) => isFinite(v))) {
    toast("مختصات X/Y/Z را کامل و عددی وارد کن", "warn");
    return null;
  }
  return { x, y, z };
}

/* بررسی کامل یک هدف: دسترس + محدوده‌ی هر جوینت */
function gotoCheck(t) {
  const g = gotoGeom();
  const L = Math.hypot(Math.hypot(t.x, t.y), t.z);
  const lo = Math.max(g.min, gotoMinReach());
  const base = { L, lo, hi: g.max };
  if (L > g.max + 0.001) {
    return Object.assign(base, { ok: false,
      why: `فاصله‌ی نوک تا پایه ${L.toFixed(0)}mm است؛ بیشترین امتداد بازو ${g.max.toFixed(0)}mm` });
  }
  if (L < lo - 0.001) {
    return Object.assign(base, { ok: false,
      why: `فاصله‌ی نوک تا پایه ${L.toFixed(0)}mm است؛ کمتر از ${lo.toFixed(0)}mm یعنی آرنج بیش از ${FW.AXES[2].max}° خم می‌شود` });
  }
  const ang = Kin.ik(t.x, t.y, t.z);
  if (!ang) return Object.assign(base, { ok: false, why: "خارج از فضای کاری بازو" });
  const bad = [];
  ang.forEach((d, i) => {
    const a = FW.AXES[i];
    if (d < a.min - 0.001 || d > a.max + 0.001) bad.push(`J${i + 1}=${d.toFixed(1)}° (مجاز ${a.min}..${a.max}°)`);
  });
  if (bad.length) {
    return Object.assign(base, { ok: false, ang, why: "خارج از محدوده‌ی جوینت: " + bad.join(" · ") });
  }
  return Object.assign(base, { ok: true, ang });
}

/* نزدیک‌ترین نقطه‌ی قابل‌دسترس در همان جهت (با حفظ زاویه‌ی پایه و ارتفاع) */
function gotoNearest(t) {
  const g = gotoGeom();
  const L = Math.hypot(Math.hypot(t.x, t.y), t.z) || 1e-6;
  const lo = Math.max(g.min, gotoMinReach()) + 1.0;
  const hi = g.max - 1.0;
  const Lc = Math.max(lo, Math.min(hi, L));
  const k = Lc / L;
  return { x: t.x * k, y: t.y * k, z: t.z * k };
}

function gotoShow(res, t) {
  const box = $("gotoResult");
  if (!box) return;
  if (!res.ok) {
    box.innerHTML = `<b style="color:var(--red,#ff9b9e)">✖ ${res.why}</b><br>` +
      (res.ang ? `زوایا: ${res.ang.map((d, i) => `J${i + 1}=${d.toFixed(1)}°`).join(" · ")}` : "") +
      `<br><span class="tiny">«↔ نزدیک‌ترین نقطه» هدف را در همان جهت به بازه‌ی مجاز می‌آورد.</span>`;
    return;
  }
  box.innerHTML =
    `<b style="color:var(--ok,#7ee787)">✔ قابل‌دسترس</b> — فاصله تا پایه ${res.L.toFixed(1)}mm<br>` +
    res.ang.map((d, i) => `J${i + 1}=<b>${d.toFixed(1)}°</b>`).join(" · ") +
    `<br><span class="tiny">دستور: <code>ik ${t.x.toFixed(1)} ${t.y.toFixed(1)} ${t.z.toFixed(1)}</code></span>`;
}

function gotoCalc() {
  const t = gotoRead();
  if (!t) return null;
  const res = gotoCheck(t);
  gotoShow(res, t);
  return res.ok ? { t, res } : null;
}

function gotoInit() {
  const g = gotoGeom();
  const lo = Math.max(g.min, gotoMinReach());
  const h = $("gotoHint");
  if (h) {
    h.innerHTML = `بازه‌ی قابل‌دسترس: فاصله‌ی نوک از پایه بین <b>${lo.toFixed(0)}</b> و <b>${g.max.toFixed(0)}</b> میلی‌متر` +
      ` (L1=${g.L1}mm، ساعد مؤثر L2+L3=${g.L2e}mm). زیرِ ${lo.toFixed(0)}mm آرنج از ${FW.AXES[2].max}° بیشتر خم می‌شود و فریم‌ور حرکت را رد می‌کند.`;
  }
}

/* اسلایدر/کارت جوینت‌های هوم‌شده را صفر می‌کند */
function zeroHomedSliders() {
  const d = S.axes.map((a) => (a.homed ? 0 : a.deg));
  applyJointPos(d);
  S.axes.forEach((a, i) => {
    if (!a.homed) return;
    a.deg = 0; a.steps = 0;
    renderAxisCard(i);
  });
}

/* ============================================================
 * داشبورد — کارت محورها
 * ============================================================ */
function buildAxisCards() {
  const row = $("axesRow");
  row.innerHTML = "";
  FW.AXES.forEach((ax, i) => {
    const c = document.createElement("div");
    c.className = "axis-card";
    c.id = "axisCard" + i;
    c.innerHTML = `
      <div class="head"><span class="jid" style="color:${AXCOLORS[i]}">J${ax.joint}</span>
      <span class="jname">${ax.name}</span></div>
      <div class="deg" id="axDeg${i}">0.0°</div>
      <div class="steps" id="axSteps${i}">0 steps</div>
      <div class="bar"><i id="axBar${i}" style="width:0%"></i></div>
      <div class="flags" id="axFlags${i}"></div>`;
    row.appendChild(c);
  });
}

function renderAxisCard(i) {
  const ax = FW.AXES[i], a = S.axes[i];
  const degTxt = a.deg.toFixed(1) + "°";
  const stTxt = a.steps + " steps";
  const pct = Math.max(0, Math.min(100, ((a.deg - ax.min) / (ax.max - ax.min)) * 100)).toFixed(2) + "%";
  const flagKey = `${a.homed ? 1 : 0}|${a.enabled ? 1 : 0}|${a.moving ? 1 : 0}|${a.endstop}`;
  const degEl = $("axDeg" + i), stEl = $("axSteps" + i), barEl = $("axBar" + i);
  if (degEl && degEl.textContent !== degTxt) degEl.textContent = degTxt;
  if (stEl && stEl.textContent !== stTxt) stEl.textContent = stTxt;
  if (barEl && barEl.style.width !== pct) barEl.style.width = pct;
  if (a._flagKey !== flagKey) {
    a._flagKey = flagKey;
    const fl = (txt, ok) => `<span class="flag ${ok ? "y" : "n"}">${txt}</span>`;
    $("axFlags" + i).innerHTML =
      fl("هوم", a.homed) + fl("برق", a.enabled) +
      (a.moving ? `<span class="flag info">حرکت</span>` : "") +
      `<span class="flag ${a.endstop === "Open" ? "" : "n"}">ES:${a.endstop === "Open" ? "OK" : "Trig"}</span>`;
    $("axisCard" + i).classList.toggle("moving", a.moving);
    renderStats();
  }
}

function renderStats() {
  $("statHomed").textContent = S.axes.filter((a) => a.homed).length + "/5";
  $("statMoving").textContent = S.axes.filter((a) => a.moving).length;
  $("statEnabled").textContent = S.axes.filter((a) => a.enabled).length + "/5";
  $("statProfile").textContent = S.profileName;
  $("statDemo").textContent = S.demo.running ? `در حال اجرا (${S.demo.step}/${S.demo.total})` : "غیرفعال";
  $("statEnergy").textContent = S.sleeping ? "😴 خواب" : (S.autoSleep ? "خواب خودکار ✓" : "عادی");
}

/* ============================================================
 * تب حرکت — اسلایدرها
 * ============================================================ */
function buildJoints() {
  const list = $("jointsList");
  list.innerHTML = "";
  FW.AXES.forEach((ax, i) => {
    const deg = S.axes[i].deg;
    const lo = S.degMode ? ax.min : ax.soft.min;
    const hi = S.degMode ? ax.max : ax.soft.max;
    const row = document.createElement("div");
    row.className = "joint-row";
    /* آفست نقطه‌ی صفر این جوینت (Config.h: HOMING_ZERO_OFFSET_DEG).
       برای J5 = ۹۰ درجه: بعد از هوم، ۹۰° جلو می‌رود و آنجا صفر می‌شود. */
    const offNote = ax.zeroOffsetDeg
      ? ` · صفر ${ax.zeroOffsetDeg > 0 ? "+" : ""}${ax.zeroOffsetDeg}° از endstop` : "";
    /* عدد آبیِ «jCur» از این ردیف حذف شد: همیشه صفر نشان می‌داد و تکراریِ
       کارت‌های J1..J5 بود. موقعیتِ زنده را هم خودِ اسلایدر (کانال POS)
       دنبال می‌کند و هم آن کارت‌ها. ردیف حالا دقیقاً ۴ ستون دارد:
       نام | اسلایدر | کادر عدد | دکمه‌ها — هر گره‌ی اضافه یک ستونِ
       ضمنیِ گرید می‌سازد و اسلایدر را له می‌کند، پس هیچ متن/کامنتی
       نباید داخل این رشته باشد. */
    row.innerHTML = `
      <div class="jl"><b style="color:${AXCOLORS[i]}">${ax.name} <span class="tiny">J${ax.joint}</span></b>
        <span>${ax.id} · ${lo}..${hi}${S.degMode ? "°" : " st"}${offNote}</span></div>
      <input type="range" id="jSlider${i}" min="${lo}" max="${hi}" step="${S.degMode ? 0.5 : 1}"
        value="${S.degMode ? deg.toFixed(1) : Kin.degToSteps(i, deg)}" style="--axc:${AXCOLORS[i]}">
      <input type="number" id="jNum${i}" step="${S.degMode ? 0.5 : 1}"
        min="${lo}" max="${hi}"
        value="${S.degMode ? deg.toFixed(1) : Kin.degToSteps(i, deg)}">
      <div style="display:flex;gap:4px">
        <button class="btn small cyan" id="jGo${i}" title="ارسال حرکت">GO ➤</button>
        <button class="btn small" id="jHome${i}" title="هوم این محور">🏠</button>
      </div>`;
    list.appendChild(row);

    const slider = $("jSlider" + i), num = $("jNum" + i);
    /* FIX: نوار اسلایدر در بار اول با درصد درست رنگ شود */
    const initV = S.degMode ? deg : Kin.degToSteps(i, deg);
    slider.style.setProperty("--val", (((initV - lo) / (hi - lo)) * 100) + "%");
    const sync = (v, fromSlider) => {
      v = Math.max(+slider.min, Math.min(+slider.max, v));
      const pct = ((v - slider.min) / (slider.max - slider.min)) * 100;
      slider.style.setProperty("--val", pct + "%");
      if (fromSlider) num.value = S.degMode ? (+v).toFixed(1) : Math.round(v);
      else slider.value = v;
      if (S.degMode) {
        S.targets[i] = +v;
      } else {
        S.targets[i] = Kin.stepsToDeg(i, v);
      }
      viz.setTargets(S.targets);
      S.lastJointInputAt = Date.now();
      return v;
    };
    slider.addEventListener("pointerdown", () => { S.jHeld = S.jHeld || []; S.jHeld[i] = true; });
    window.addEventListener("pointerup", () => { if (S.jHeld) S.jHeld[i] = false; });
    slider.addEventListener("pointercancel", () => { if (S.jHeld) S.jHeld[i] = false; });
    slider.addEventListener("blur", () => { if (S.jHeld) S.jHeld[i] = false; });
    slider.addEventListener("input", () => {
      const v = sync(+slider.value, true);
      if ($("swLive") && $("swLive").checked) {
        if (S.mode === "sim" && S.sim) {
          S.sim.streamAxisDeg(i, S.degMode ? v : Kin.stepsToDeg(i, v));
        } else if (S.mode === "serial") {
          sendJointLive(i, v);
        }
      }
    });
    slider.addEventListener("change", () => {
      const v = sync(+slider.value, true);
      if ($("swLive") && $("swLive").checked) {
        if (S.mode === "sim" && S.sim) {
          S.sim.streamAxisDeg(i, S.degMode ? v : Kin.stepsToDeg(i, v));
        } else {
          sendJointLive(i, v);
        }
      }
    });
    num.addEventListener("change", () => {
      const v = sync(+num.value || 0, false);
      if ($("swLive").checked) sendJointLive(i, v);
    });
    $("jGo" + i).addEventListener("click", () => sendJoint(i, +num.value || 0));
    $("jHome" + i).addEventListener("click", () => send(Cmd.homeAxis(i + 1)));
  });
}

/* v1.0.36: اسلایدر دنبال برد می‌رود — جوینتی که در حال درگ است دست نمی‌خورد */
function applyJointPos(deg5) {
  for (let i = 0; i < 5; i++) {
    if (S.jHeld && S.jHeld[i]) continue;
    const sl = $("jSlider" + i);
    if (!sl) continue;
    if (document.activeElement === sl) continue;
    const num = $("jNum" + i);
    const ax = FW.AXES[i];
    const deg = Math.max(ax.min, Math.min(ax.max, deg5[i]));
    const v = S.degMode ? deg : Kin.degToSteps(i, deg);
    sl.value = v;
    sl.style.setProperty("--val", (((v - +sl.min) / (+sl.max - +sl.min)) * 100) + "%");
    if (num && document.activeElement !== num) num.value = S.degMode ? deg.toFixed(1) : Math.round(v);
    const a = S.axes[i];
    if (a && Math.abs(a.deg - deg) > 0.05) {
      a.deg = deg;
      a.steps = Math.round(Kin.degToSteps(i, deg));
      renderAxisCard(i);
    }
  }
  viz.setAngles(deg5, S.mode === "sim");
}

/* Live slider coalescer. FOLLOW firmware gets a fast target stream
 * (40Hz) and does the smoothing itself; legacy deg/move firmware keeps
 * the slow 160ms rate so its UART/planner is never flooded. */
const _jtPending = {};
function sendJointLive(i, v) {
  const pr = _jtPending[i] || (_jtPending[i] = { t: null, last: 0, fired: false, sent: null });
  pr.last = v;
  if (pr.fired) return;
  pr.fired = true;
  pr.sent = v;
  sendJointTarget(i, v);
  const followStream = S.mode === "serial" && S.caps && S.caps.has("FOLLOW");
  pr.t = setTimeout(() => {
    const val = pr.last, sent = pr.sent;
    pr.t = null; pr.fired = false; pr.last = 0; pr.sent = null;
    _jtPending[i] = null;
    if (val !== sent) sendJointTarget(i, val);
  }, followStream ? 25 : 160);
}

// Input sampling stays in the UI; the firmware owns trajectory continuity.
// Old firmware is never sent an unsupported command.
function cancelLiveJointSends() {
  for (const k in _jtPending) {
    const pending = _jtPending[k];
    if (pending && pending.t) clearTimeout(pending.t);
    _jtPending[k] = null;
  }
}

function sendJointTarget(i, v) {
  const degrees = S.degMode ? v : Kin.stepsToDeg(i, v);
  if (!Number.isFinite(degrees)) return;
  if (S.mode === "serial" && S.caps && S.caps.has("FOLLOW")) {
    const ax = FW.AXES[i];
    if (degrees < ax.min || degrees > ax.max) return;
    send(Cmd.follow(i + 1, degrees), { _liveJoint: true });
  } else {
    sendJoint(i, v, true);
  }
}

function sendJoint(i, v, live = false) {
  if (!live) cancelLiveJointSends();
  if (S.degMode) {
    const ax = FW.AXES[i];
    if (v < ax.min || v > ax.max) {
      toast(`محدوده محور ${i + 1}: ${ax.min}° تا ${ax.max}°`, "err");
      return;
    }
    send(Cmd.deg(i + 1, v), { _liveJoint: live });
  } else {
    send(Cmd.move(i + 1, Math.round(v)), { _liveJoint: live });
  }
  viz.setTargets(S.targets);
}


/* ---------- v1.0.42: پنجه (سرووی درجه‌ای روی پین ۱۹) ---------- */
function buildGripper() {
  const G = FW.GRIP;
  const slider = $("gripSlider"), num = $("gripNum");
  if (!slider || !num) return;
  if (S.gripDeg === null || S.gripDeg === undefined) S.gripDeg = G.def;
  slider.min = G.min; slider.max = G.max;
  num.min = G.min; num.max = G.max;
  const rng = $("gripRange");
  if (rng) rng.textContent = `${G.min}..${G.max}° · pin ${G.pin}`;
  const sync = (v, fromSlider) => {
    v = Math.max(G.min, Math.min(G.max, v));
    slider.style.setProperty("--val", (((v - G.min) / (G.max - G.min)) * 100) + "%");
    if (fromSlider) num.value = (+v).toFixed(1);
    else slider.value = v;
    S.lastJointInputAt = Date.now();
    return v;
  };
  sync(S.gripDeg, false);
  num.value = (+S.gripDeg).toFixed(1);
  slider.addEventListener("pointerdown", () => { S.gripHeld = true; });
  window.addEventListener("pointerup", () => { S.gripHeld = false; });
  slider.addEventListener("pointercancel", () => { S.gripHeld = false; });
  slider.addEventListener("blur", () => { S.gripHeld = false; });
  slider.addEventListener("input", () => {
    const v = sync(+slider.value, true);
    if ($("swLive") && $("swLive").checked) {
      if (S.mode === "sim" && S.sim) S.sim.streamGripDeg(v);
      else if (S.mode === "serial") sendGripLive(v);
    }
  });
  slider.addEventListener("change", () => {
    const v = sync(+slider.value, true);
    if ($("swLive") && $("swLive").checked) {
      if (S.mode === "sim" && S.sim) S.sim.streamGripDeg(v);
      else sendGripLive(v);
    }
  });
  num.addEventListener("change", () => {
    const v = sync(+num.value || 0, false);
    if ($("swLive").checked) sendGripLive(v);
  });
  $("gripGo").addEventListener("click", () => sendGrip(+num.value || 0));
  $("gripOpen").addEventListener("click", () => { num.value = G.open; sync(G.open, false); sendGrip(G.open); });
  $("gripClose").addEventListener("click", () => { num.value = G.close; sync(G.close, false); sendGrip(G.close); });
}

/* اسلایدر پنجه، موقعیت گزارش‌شده‌ی برد را دنبال می‌کند (کانال GRIP) */
function applyGripPos(deg) {
  const G = FW.GRIP;
  S.gripDeg = Math.max(G.min, Math.min(G.max, deg));
  if (S.gripHeld) return;
  const slider = $("gripSlider");
  if (!slider || document.activeElement === slider) return;
  slider.value = S.gripDeg;
  slider.style.setProperty("--val", (((S.gripDeg - G.min) / (G.max - G.min)) * 100) + "%");
  const num = $("gripNum");
  if (num && document.activeElement !== num) num.value = S.gripDeg.toFixed(1);
}

let _gripLiveT = null, _gripLiveLast = 0;
function sendGripLive(v) {
  _gripLiveLast = v;
  if (_gripLiveT) return;
  sendGrip(v);
  _gripLiveT = setTimeout(() => {
    _gripLiveT = null;
    if (_gripLiveLast !== v) sendGrip(_gripLiveLast);
  }, 160);
}

function sendGrip(v) {
  const G = FW.GRIP;
  if (v < G.min || v > G.max) {
    toast(`محدوده پنجه: ${G.min}° تا ${G.max}°`, "err");
    return;
  }
  send(Cmd.grip(v));
}

function rebuildJointsMode() {
  buildJoints();
}

/* ---------- moveall ---------- */
function buildMoveAll() {
  const box = $("moveAllInputs");
  box.innerHTML = "";
  FW.AXES.forEach((ax, i) => {
    const f = document.createElement("div");
    f.className = "field";
    f.innerHTML = `<label style="color:${AXCOLORS[i]}">J${ax.joint} ${ax.name}</label>
      <input type="number" id="ma${i}" value="0" min="${ax.min}" max="${ax.max}" step="1">`;
    box.appendChild(f);
  });
  const sel = $("selPreset");
  FW.DEMO_MOVES.forEach((p, i) => {
    const o = document.createElement("option");
    o.value = "demo" + i;
    o.textContent = `🎬 ${p.label} [${p.angles.join(", ")}]`;
    sel.appendChild(o);
  });
}

function readMoveAll() {
  const vals = [];
  for (let i = 0; i < 5; i++) {
    let v = parseFloat($("ma" + i).value);
    if (isNaN(v)) v = 0;
    const ax = FW.AXES[i];
    if (v < ax.min || v > ax.max) {
      toast(`J${i + 1} (${ax.name}) خارج از محدوده ${ax.min}..${ax.max} است`, "err");
      return null;
    }
    vals.push(v);
  }
  return vals;
}

function goMoveAll(vals) {
  send(Cmd.moveAll(vals));
  S.targets = vals.slice();
  viz.setTargets(S.targets);
  toast("moveall ارسال شد → " + vals.map((v) => v + "°").join(" "), "info");
}

/* ---------- پروفایل ---------- */
function syncProfileRadios(name) {
  const key = FW.PROFILES.find((p) => name.includes(p.name.split(" ")[0]))?.key
    || (name.includes("SLOW") ? "slow" : name.includes("FAST") ? "fast" : "normal");
  const r = document.querySelector(`#profileSeg input[value="${key}"]`);
  if (r) r.checked = true;
}

/* ============================================================
 * تب کینماتیک
 * ============================================================ */
function buildFkInputs() {
  const box = $("fkInputs");
  box.innerHTML = "";
  FW.AXES.forEach((ax, i) => {
    const f = document.createElement("div");
    f.className = "field";
    f.innerHTML = `<label style="color:${AXCOLORS[i]}">J${ax.joint} ${ax.id} (°)</label>
      <input type="number" id="fkA${i}" value="0" min="${ax.min}" max="${ax.max}" step="1">`;
    box.appendChild(f);
  });
}

function calcIKLocal(move) {
  const x = parseFloat($("ikX").value) || 0;
  const y = parseFloat($("ikY").value) || 0;
  const z = parseFloat($("ikZ").value) || 0;
  const res = Kin.ik(x, y, z);
  const box = $("ikResult");
  if (!res) {
    box.textContent = `⛔ خارج از دسترس! برد لازم = ${Math.round(Math.hypot(Math.hypot(x, y), z))}mm (حداکثر 250mm)`;
    box.style.color = "#fca5a5";
    return null;
  }
  /* FIX: همان چیزی که نمایش داده می‌شود = همان چیزی که اجرا می‌شود */
  const clamped = res.map((a, i) => Math.max(FW.AXES[i].min, Math.min(FW.AXES[i].max, a)));
  const wasClamped = clamped.some((a, i) => a !== res[i]);
  box.style.color = "#a5f3fc";
  box.textContent = "IK ⇒ " + clamped.map((a) => a.toFixed(1) + "°").join(" | ") + (wasClamped ? "  (محدود شد)" : "");
  if (move) {
    S.targets = clamped.slice();
    viz.setTargets(S.targets);
  }
  return clamped;
}

function calcFKLocal() {
  const angles = [];
  for (let i = 0; i < 5; i++) angles.push(parseFloat($("fkA" + i).value) || 0);
  const p = Kin.fk(angles);
  $("fkResult").style.color = "#ddd6fe";
  $("fkResult").textContent = `FK ⇒ X=${p.x.toFixed(1)}  Y=${p.y.toFixed(1)}  Z=${p.z.toFixed(1)} (mm) — برد ${Math.round(p.reach)}mm`;
  S.targets = angles.slice();
  viz.setTargets(S.targets);
  return p;
}

/* ============================================================
 * تب حافظه — اسلات‌ها، آموزش، دمو
 * ============================================================ */
function buildSlots() {
  const g = $("slotsGrid");
  g.innerHTML = "";
  for (let i = 0; i < FW.MAX_POSITIONS; i++) {
    const d = document.createElement("div");
    d.className = "slot";
    d.id = "slot" + i;
    d.innerHTML = `
      <div class="s-num">اسلات ${i}</div>
      <div class="s-name" id="slotName${i}">—</div>
      <div class="s-btns">
        <button class="btn small green" title="savepos">💾</button>
        <button class="btn small cyan" title="loadpos">↥</button>
        <button class="btn small red" title="clearpos">🗑</button>
      </div>`;
    const [bSave, bLoad, bClear] = d.querySelectorAll("button");
    bSave.onclick = () => send(Cmd.savePos(i));
    bLoad.onclick = () => send(Cmd.loadPos(i));
    bClear.onclick = async () => {
      if (await confirmModal("پاک کردن اسلات", `اسلات ${i} پاک شود؟`)) send(Cmd.clearPos(i));
    };
    g.appendChild(d);
  }
}

function renderSlots() {
  if (S.pendingSlots) {
    S.slots = new Array(FW.MAX_POSITIONS).fill(null);
    for (const k in S.pendingSlots) S.slots[+k] = S.pendingSlots[k];
    S.pendingSlots = null;
  }
  for (let i = 0; i < FW.MAX_POSITIONS; i++) {
    const s = S.slots[i];
    $("slot" + i).classList.toggle("saved", !!s);
    $("slotName" + i).textContent = s ? s.name : "—";
  }
}

function renderTeachTimeline() {
  const tl = $("teachTimeline");
  tl.innerHTML = "";
  S.teachLocal.forEach((d, i) => {
    const s = document.createElement("span");
    s.className = "t-step";
    s.textContent = `#${i + 1} [${d.map((v) => v.toFixed(0)).join(",")}]`;
    tl.appendChild(s);
  });
  $("statTeach").textContent = S.teachLocal.length;
}

function currentDegs() {
  return S.axes.map((a) => Math.round(a.deg * 10) / 10);
}

function buildDemoPoses() {
  const box = $("demoPosesList");
  box.innerHTML = "";
  FW.DEMO_MOVES.forEach((p, i) => {
    const row = document.createElement("div");
    row.className = "row";
    row.id = "demoPose" + (i + 1);
    row.style.cssText = "border:1px dashed rgba(148,163,184,.2);border-radius:10px;padding:6px 10px;transition:.3s";
    row.innerHTML = `
      <b style="font-size:12px">${p.label}</b>
      <span class="tiny" style="direction:ltr;font-family:var(--mono)">[${p.angles.join(", ")}]°</span>
      <span style="margin-inline-start:auto;display:flex;gap:5px">
        <button class="btn small cyan">↧ درج</button>
        <button class="btn small orange">▶ اجرا</button>
      </span>`;
    const [bIns, bGo] = row.querySelectorAll("button");
    bIns.onclick = () => {
      p.angles.forEach((v, j) => ($("ma" + j).value = v));
      toast("درج شد در moveall — برای اعمال، «اجرای moveall» را بزن", "info");
    };
    bGo.onclick = () => goMoveAll(p.angles.slice());
    box.appendChild(row);
  });
}

function highlightDemoPose(step) {
  FW.DEMO_MOVES.forEach((_, i) => {
    const el = $("demoPose" + (i + 1));
    if (el) el.style.borderColor = i + 1 === step ? "rgba(251,146,60,.8)" : "rgba(148,163,184,.2)";
  });
}

/* ============================================================
 * تب زمان‌بند
 * ============================================================ */
function buildTimerAxis() {
  const sel = $("timAxis");
  FW.AXES.forEach((ax, i) => {
    const o = document.createElement("option");
    o.value = i + 1;
    o.textContent = `J${ax.joint} — ${ax.name} (${ax.id})`;
    sel.appendChild(o);
  });
}

function renderTimersLocal() {
  const box = $("timersList");
  box.innerHTML = "";
  const now = Date.now();
  S.timersLocal = S.timersLocal.filter((t) => t.fireAt > now);
  S.timersLocal.forEach((t) => {
    const s = document.createElement("span");
    s.className = "t-step";
    s.textContent = `⏱ ${Math.ceil((t.fireAt - now) / 1000)}s → J${t.axis}`;
    box.appendChild(s);
  });
  $("timersLocalCount").textContent =
    S.timersLocal.length + (S.timersFw !== null && S.timersFw !== undefined ? ` (فریم‌ور: ${S.timersFw})` : "");
}

/* ============================================================
 * تب کنسول
 * ============================================================ */
function buildChips() {
  const box = $("chipsBox");
  box.innerHTML = "";
  /* فقط دستورات پرکاربرد و «کامل» — هر رشته عیناً توسط پارسر فریم‌ور پذیرفته می‌شود */
  const QUICK_CMDS = [
    { cmd: "home", cls: "" },
    { cmd: "status", cls: "" },
    { cmd: "estop", cls: "danger" },
    { cmd: "reset", cls: "" },
    { cmd: "enable", cls: "" },
    { cmd: "disable", cls: "" },
    { cmd: "demo", cls: "" },
    { cmd: "stopdemo", cls: "" },
    { cmd: "stop", cls: "" },
    { cmd: "teach", cls: "" },
    { cmd: "teach step", cls: "" },
    { cmd: "teach stop", cls: "" },
    { cmd: "play", cls: "" },
    { cmd: "play stop", cls: "" },
    { cmd: "listpos", cls: "" },
    { cmd: "savestate", cls: "" },
    { cmd: "clearstate", cls: "" },
    { cmd: "timers", cls: "" },
    { cmd: "cleartimers", cls: "" },
    { cmd: "profile slow", cls: "warn" },
    { cmd: "profile normal", cls: "warn" },
    { cmd: "profile fast", cls: "warn" },
    { cmd: "log on", cls: "" },
    { cmd: "log off", cls: "" },
    { cmd: "log show", cls: "" },
    { cmd: "log clear", cls: "" },
    { cmd: "sleep", cls: "" },
    { cmd: "wake", cls: "" },
    { cmd: "autosleep on", cls: "" },
    { cmd: "autosleep off", cls: "" },
  ];
  QUICK_CMDS.forEach((it) => {
    const b = document.createElement("button");
    b.className = "chip " + it.cls;
    b.textContent = it.cmd;
    b.onclick = () => send(it.cmd);
    box.appendChild(b);
  });
}

function sendFromInput() {
  const inp = $("cmdInput");
  const v = inp.value.trim();
  if (!v) return;
  S.history.push(v);
  if (S.history.length > 60) S.history.shift();
  S.histIdx = S.history.length;
  inp.value = "";
  send(v);
}

/* ============================================================
 * تب راهنما
 * ============================================================ */
function buildHelp() {
  const tb = $("refTableBody");
  tb.innerHTML = "";
  COMMAND_REF.forEach((c) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td><code>${c.cmd}${c.args ? " " + c.args : ""}</code></td><td>${c.desc}</td><td><span class="flag info">${c.cat}</span></td>`;
    tb.appendChild(tr);
  });
  const ab = $("axisCfgBody");
  ab.innerHTML = "";
  FW.AXES.forEach((ax) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td><b style="color:${AXCOLORS[ax.joint - 1]}">J${ax.joint} ${ax.id}</b> ${ax.name}</td>
      <td class="tiny">${ax.role}</td>
      <td><code>${ax.min}..${ax.max}°</code></td>
      <td><code>${ax.stepsPerDeg}</code></td>
      <td><code>${ax.gear}</code></td>
      <td><code>${ax.maxSpeed}</code></td>
      <td><code>${ax.accel}</code></td>
      <td><code>${ax.pins.step}/${ax.pins.dir}/${ax.pins.enable}/${ax.pins.endstop}</code></td>`;
    ab.appendChild(tr);
  });
}

/* ============================================================
 * سینی کمکی
 * ============================================================ */
function fmtBytes(n) {
  return n < 1024 ? n + " B" : (n / 1024).toFixed(1) + " KB";
}

/* ---- عیب‌یابیِ «پورت باز است ولی برد جواب نمی‌دهد» ----------------------
   این دقیقاً همان حالتی است که کاربر «وصل نمی‌شود» می‌نامد. قبلاً GUI فقط
   «متصل شد 🎉» می‌گفت و بعد تا ابد ساکت می‌ماند: RX = 0، بدون یک کلمه
   راهنما. حالا **یک بار** (نه پشتِ سرِ هم) علت‌های واقعی را به ترتیبِ
   احتمال می‌گوید. مهم‌تر از همه: پورت را باز و بسته **نمی‌کند** — روی
   CH340 همان باز و بسته‌کردنِ پشتِ سرِ هم خودش افتِ تغذیه و بیرون‌افتادنِ
   دستگاه از BUS می‌سازد، یعنی ابزارِ عیب‌یابی مشکل را بدتر می‌کرد. */
function linkDiagnosis() {
  const silentMs = S._connAt ? Date.now() - S._connAt : 0;
  if (silentMs < 6000 || S._diagDone) return;
  const h = $("portHint");
  if (S.serial.rxCount === 0) {
    S._diagDone = true;
    addConsole("err", "!! ۶ ثانیه است یک بایت هم از برد نیامده (RX = 0) — پورت باز است، ولی برد حرف نمی‌زند.");
    addConsole("warn", "   → ۱) برنامه‌ی دیگری پورت را گرفته؟ در لینوکس tty انحصاری نیست: Arduino IDE / Serial Monitor / minicom / screen / یک نسخه‌ی دوم از همین GUI همه‌ی بایت‌ها را می‌بلعند (دستور می‌رود، جواب برنمی‌گردد). چک کن: sudo fuser -v /dev/ttyUSB0");
    addConsole("warn", "   → ۲) ModemManager یا brltty پورت را قاپیده‌اند (روی چیپ CH340 رایج است). یک بار برای همیشه: bash <(curl -fsSL https://raw.githubusercontent.com/Draxx143/arduinoarm_robot/arena/01a09f8f-arduinoarm-robot/tools/fix-serial-port-ownership.sh) و بعد کابل را دوباره بزن.");
    addConsole("warn", "   → ۳) دکمه‌ی RESET روی برد را بزن — GUI وصل می‌ماند و گوش می‌دهد (پورت را نمی‌بندد).");
    addConsole("warn", "   → ۴) باودریت باید " + FW.BAUD + " باشد؛ فریم‌ور با همان Serial.begin(" + FW.BAUD + ") کامپایل شده.");
    addConsole("warn", "   → ۵) اگر موتورهای استپ سفت/وزوز‌کنان‌اند و یک بایت هم نمی‌آید: تغذیه‌ی موتورها را بکش (فقط USB بماند) و برد را خاموش/روشن کن — یعنی ریل ۵ ولت افت کرده و AVR در brown-out است.");
    toast("برد جواب نمی‌دهد — RESET را بزن و کنسول را بخوان", "err", 9000);
    if (h) h.textContent = "پورت باز است ولی RX = 0: یا برنامه‌ی دیگری پورت را گرفته (sudo fuser -v /dev/ttyUSB0) یا برد در حالِ اجرا نیست. RESET را بزن؛ GUI وصل می‌ماند.";
  } else if (!S._sawBoardText) {
    S._diagDone = true;
    addConsole("err", "!! " + S.serial.rxCount + " بایت رسید ولی هیچ‌کدام شبیهِ فریم‌ور نیست — یعنی باودریت غلط است، نه بردِ خراب.");
    addConsole("warn", "   → باودریت را روی " + FW.BAUD + " بگذار و دوباره وصل شو (فریم‌ور با همان سرعت حرف می‌زند).");
    toast("کاراکترِ بی‌معنی = باودریتِ غلط (" + FW.BAUD + " را انتخاب کن)", "err", 9000);
    if (h) h.textContent = "بایت می‌آید ولی بی‌معنی است: باودریت غلط. این فریم‌ور " + FW.BAUD + " است — همان را انتخاب کن و دوباره وصل شو.";
  }
}

function updateLinkStats() {
  if (S.mode === "serial") {
    $("txCount").textContent = fmtBytes(S.serial.txCount);
    $("rxCount").textContent = fmtBytes(S.serial.rxCount);
    const led = $("led");
    if (S.serial.rxCount !== updateLinkStats._lastRx) {
      led.classList.remove("blink"); void led.offsetWidth; led.classList.add("blink");
      updateLinkStats._lastRx = S.serial.rxCount;
    }
    linkDiagnosis();
  } else {
    $("txCount").textContent = "—";
    $("rxCount").textContent = "—";
  }
  renderTimersLocal();
}

/* ---------- تب‌ها ---------- */
function initTabs() {
  document.querySelectorAll(".tab-btn").forEach((b) => {
    b.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((x) => x.classList.remove("active"));
      document.querySelectorAll(".tab-panel").forEach((x) => x.classList.remove("active"));
      b.classList.add("active");
      $("tab-" + b.dataset.tab).classList.add("active");
      if (b.dataset.tab === "console") $("cmdInput").focus();
    });
  });
}

/* ---------- اتصال دکمه‌ها ---------- */
function bindActions() {
  $("btnConnect").onclick = toggleSerial;
  $("btnSim").onclick = () => (S.mode === "sim" ? stopSim() || toast("شبیه‌ساز خاموش شد", "info") : startSim());
  $("selBaud").onchange = () => {};
  $("selPoll").onchange = restartPoll;

  $("btnEstop").onclick = () => {
    /* v1.0.36: ارسال‌های معلق اسلایدر باطل تا E-STOP اول از صف برود + تایید برد */
    for (const k in _jtPending) {
      const pr = _jtPending[k];
      if (pr && pr.t) clearTimeout(pr.t);
      _jtPending[k] = null;
    }
    if (!send(Cmd.estop())) return;
    toast("⛔ ESTOP ارسال شد", "err"); addFeed("rx-err", "⛔ ESTOP");
    S._estopSentAt = Date.now();
    [1, 2].forEach((n) => setTimeout(() => {
      if (S._estopAckAt && S._estopAckAt >= S._estopSentAt) return;
      if (S.mode === "off") return;
      send(Cmd.estop());
      addFeed("rx-err", "⛔ ESTOP (تکرار " + n + ")");
    }, n * 450));
  };
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("modalBack").classList.contains("show")) $("btnEstop").click();
    if (e.ctrlKey && e.key.toLowerCase() === "k") { e.preventDefault(); $("cmdInput").focus(); }
  });
  $("btnResetEstop").onclick = () => send(Cmd.reset());

  /* داشبورد */
  $("qaHome").onclick = () => send(Cmd.homeAll());
  $("qaDemo").onclick = () => send(Cmd.demo());
  $("qaStopDemo").onclick = () => send(Cmd.stopDemo());
  $("qaStop").onclick = () => send(Cmd.stop());
  $("qaEnable").onclick = () => send(Cmd.enableAll());
  $("qaDisable").onclick = () => send(Cmd.disableAll());
  $("qaListPos").onclick = () => send(Cmd.listPos());

  /* حرکت */
  $("swDegMode").onchange = () => { cancelLiveJointSends(); S.degMode = $("swDegMode").checked; rebuildJointsMode(); };
  $("btnMoveAll").onclick = () => { const v = readMoveAll(); if (v) goMoveAll(v); };
  $("btnGoHomePose").onclick = () => { FW.DEMO_MOVES[0].angles.forEach((v, i) => ($("ma" + i).value = v)); goMoveAll([0, 0, 0, 0, 0]); };
  $("btnApplyPreset").onclick = () => {
    const v = $("selPreset").value;
    if (!v) return;
    const idx = parseInt(v.replace("demo", ""), 10);
    FW.DEMO_MOVES[idx].angles.forEach((a, i) => ($("ma" + i).value = a));
  };
  document.querySelectorAll('#profileSeg input[name="profile"]').forEach((r) => {
    r.addEventListener("change", () => send(Cmd.profile(r.value)));
  });
  $("btnTrajStop").onclick = () => send(Cmd.trajStop());

  /* کینماتیک */
  $("btnIKSend").onclick = () => {
    const x = parseFloat($("ikX").value) || 0, y = parseFloat($("ikY").value) || 0, z = parseFloat($("ikZ").value) || 0;
    if (calcIKLocal(true) !== null) send(Cmd.ik(x, y, z));
  };
  $("btnIKCalc").onclick = () => calcIKLocal(true);
  $("btnFKSend").onclick = () => {
    calcFKLocal();
    send(Cmd.fk([0, 1, 2, 3, 4].map((i) => parseFloat($("fkA" + i).value) || 0)));
  };
  $("btnFKFromCurrent").onclick = () => {
    currentDegs().forEach((d, i) => ($("fkA" + i).value = d));
    calcFKLocal();
  };

  /* برو به مختصات */
  bindClick("btnGotoCalc", () => gotoCalc());
  bindClick("btnGotoGo", () => {
    const r = gotoCalc();
    if (!r) return;
    if (send(Cmd.ik(r.t.x, r.t.y, r.t.z))) {
      toast(`رفتن به (${r.t.x.toFixed(0)}, ${r.t.y.toFixed(0)}, ${r.t.z.toFixed(0)}) mm`, "ok");
    }
  });
  bindClick("btnGotoNear", () => {
    const t = gotoRead();
    if (!t) return;
    const n = gotoNearest(t);
    $("gtX").value = n.x.toFixed(1);
    $("gtY").value = n.y.toFixed(1);
    $("gtZ").value = n.z.toFixed(1);
    const r = gotoCalc();
    if (r) toast("هدف به نزدیک‌ترین نقطه‌ی قابل‌دسترس منتقل شد", "ok");
  });

  /* حافظه */
  $("btnListPos").onclick = () => send(Cmd.listPos());
  bindClick("btnSaveState", () => send(Cmd.saveState()));
  bindClick("btnClearState", () => send(Cmd.clearState()));
  $("btnTeachStart").onclick = () => { S.teachLocal = []; renderTeachTimeline(); send(Cmd.teachStart()); toast("ضبط شروع شد — با اسلایدرها حرکت بده و «ثبت استپ» بزن", "info"); };
  $("btnTeachStep").onclick = () => send(Cmd.teachStep());
  $("btnTeachStop").onclick = () => send(Cmd.teachStop());
  $("btnTeachCount").onclick = () => send(Cmd.teachCount());
  $("btnPlay").onclick = () => send(Cmd.play());
  $("btnPlayStop").onclick = () => send(Cmd.playStop());

  /* زمان‌بند */
  /* وقتی محور عوض می‌شود، زاویه‌ی فعلیِ همان محور به‌عنوان پیش‌فرض هدف بنشیند */
  $("timAxis").onchange = () => {
    const ax = parseInt($("timAxis").value, 10);
    const el = $("timDeg");
    if (ax >= 1 && ax <= FW.AXES.length && el) el.value = currentDegs()[ax - 1];
  };
  $("btnTimerSet").onclick = () => {
    const ms = parseInt($("timMs").value, 10) || 0;
    const axis = parseInt($("timAxis").value, 10);
    const degEl = $("timDeg");
    const deg = degEl ? (parseFloat(degEl.value) || 0) : currentDegs()[axis - 1];
    if (ms < 100) { toast("تأخیر باید حداقل ۱۰۰ میلی‌ثانیه باشد", "warn"); return; }
    if (!(axis >= 1 && axis <= FW.AXES.length)) { toast("اول محور را انتخاب کن", "warn"); return; }
    const lim = FW.AXES[axis - 1];
    if (deg < lim.min || deg > lim.max) {
      toast(`هدف J${axis} یعنی ${deg}° خارج از محدوده‌ی ${lim.min}..${lim.max}° است`, "err");
      return;
    }
    S.timersLocal.push({ fireAt: Date.now() + ms, axis, ms, deg });
    renderTimersLocal();
    /* هر سه آرگومان لازم‌اند — وگرنه فریم‌ور هدف را صفر درجه می‌گیرد */
    send(Cmd.timer(ms, axis, deg));
  };
  $("btnTimersCount").onclick = () => send(Cmd.timers());
  $("btnClearTimers").onclick = async () => {
    if (await confirmModal("پاک کردن تایمرها", "همه‌ی تایمرهای فعال پاک شوند؟")) {
      S.timersLocal = [];
      renderTimersLocal();
      send(Cmd.clearTimers());
    }
  };

  /* انرژی */
  $("btnSleep").onclick = () => send(Cmd.sleep());
  $("btnWake").onclick = () => send(Cmd.wake());
  $("swAutoSleep").onchange = () => {
    S.autoSleep = $("swAutoSleep").checked;
    send(Cmd.autoSleep(S.autoSleep));
    renderEnergy();
  };

  /* لاگر */
  $("btnLogOn").onclick = () => send(Cmd.logOn());
  $("btnLogOff").onclick = () => send(Cmd.logOff());
  $("btnLogShow").onclick = () => send(Cmd.logShow());
  $("btnLogClear").onclick = () => send(Cmd.logClear());

  /* کنسول */
  $("btnSend").onclick = sendFromInput;
  $("cmdInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") sendFromInput();
    else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (S.histIdx > 0) { S.histIdx--; $("cmdInput").value = S.history[S.histIdx] || ""; }
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (S.histIdx < S.history.length) { S.histIdx++; $("cmdInput").value = S.history[S.histIdx] || ""; }
    }
  });
  $("btnClearConsole").onclick = () => { $("consoleBox").innerHTML = ""; S.consoleLines = 0; };
  $("btnExportLog").onclick = () => {
    const text = Array.from($("consoleBox").children).map((d) => d.innerText).join("\n");
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "robotarm-log-" + new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-") + ".txt";
    a.click();
    URL.revokeObjectURL(a.href);
  };

  /* موتورها */
  FW.AXES.forEach((ax, i) => {
    $("mEn" + i).onclick = () => send(Cmd.enableAxis(i + 1));
    $("mDis" + i).onclick = () => send(Cmd.disableAxis(i + 1));
  });
}

function buildMotors() {
  const g = $("motorsGrid");
  FW.AXES.forEach((ax, i) => {
    const d = document.createElement("div");
    d.className = "row";
    d.style.cssText = "border:1px dashed rgba(148,163,184,.2);border-radius:10px;padding:6px 10px";
    d.innerHTML = `
      <b style="color:${AXCOLORS[i]};font-size:12.5px">J${ax.joint} ${ax.name}</b>
      <button class="btn small green" id="mEn${i}">🔌 enable</button>
      <button class="btn small" id="mDis${i}">🔲 disable</button>`;
    g.appendChild(d);
  });
}

function renderEnergy() {
  $("energyStatus").textContent = S.sleeping ? "😴 خواب" : (S.autoSleep ? "عادی + خواب خودکار" : "عادی");
  $("swAutoSleep").checked = S.autoSleep;
}

/* ============================================================
 * حلقه‌ی اصلی + همگام‌سازی ۶۰ فریم‌برثانیه‌ی شبیه‌ساز
 * ============================================================ */
function syncSimFrame(force = false) {
  if (S.mode !== "sim" || !S.sim) return;
  const sim = S.sim;
  if (force || S.state !== sim.state) setStateUI(sim.state);
  if (force || S.sleeping !== sim.sleeping || S.autoSleep !== sim.autoSleep) {
    S.sleeping = sim.sleeping;
    S.autoSleep = sim.autoSleep;
    renderEnergy();
  }
  const degs = sim.getAnglesDeg();
  const targDegs = sim.target.map((st, i) => st / FW.AXES[i].stepsPerDeg);
  viz.setTargets(targDegs);
  let posChanged = force;
  for (let i = 0; i < 5; i++) {
    const a = S.axes[i];
    const st = Math.round(sim.pos[i]);
    const dg = degs[i];
    const mov = Math.abs(sim.pos[i] - sim.target[i]) > 0.05 || !!sim.traj;
    const homed = sim.homed[i];
    const en = sim.enabled[i];
    if (force || Math.abs(a.deg - dg) > 0.02 || a.steps !== st ||
        a.homed !== homed || a.enabled !== en || a.moving !== mov) {
      a.deg = dg;
      a.steps = st;
      a.homed = homed;
      a.enabled = en;
      a.moving = mov;
      renderAxisCard(i);
      posChanged = true;
    }
  }
  if (posChanged) applyJointPos(degs);
  else viz.setAngles(degs, true);
  const g = sim.getGripDeg();
  if (force || S.gripDeg === null || Math.abs((S.gripDeg || 0) - g) > 0.05) {
    applyGripPos(g);
  }
}

let _lastT = performance.now();
let _hudT = 0;
function mainLoop(t) {
  const dt = Math.min(100, t - _lastT);
  _lastT = t;
  if (S.sim) {
    S.sim.tick(dt / 1000);
    syncSimFrame(false);
  }
  viz.frame(dt);
  if (t - _hudT > 100) { _hudT = t; updateHud(); }
  requestAnimationFrame(mainLoop);
}

/* نسخه‌ی نمایش‌داده‌شده از FW می‌آید تا با کد هم‌خوان بماند */
function showVersion() {
  const e = $("appVersion");
  if (e && typeof FW !== "undefined" && FW.EXPECTED_FW) e.textContent = FW.EXPECTED_FW;
}

function updateHud() {
  const p = Kin.fk(S.axes.map((a) => a.deg));
  const set = (id, txt) => { const e = $(id); if (e) e.textContent = txt; };
  set("hudX", "X " + p.x.toFixed(0));
  set("hudY", "Y " + p.y.toFixed(0));
  set("hudZ", "Z " + p.z.toFixed(0));
  set("hudReach", "\u2300 " + p.reach.toFixed(0) + " / " + p.maxReach.toFixed(0));
}

/* ---------- راه‌اندازی ---------- */
function init() {
  if (window.__armPanelInit) return; /* گارد اجرای دوباره */
  window.__armPanelInit = true;
  $("swLive").addEventListener("change", () => {
    if (!$("swLive").checked) cancelLiveJointSends();
  });
  showVersion();
  buildAxisCards();
  gotoInit();
  buildJoints();
  buildGripper();
  buildMoveAll();
  buildFkInputs();
  buildSlots();
  buildDemoPoses();
  buildTimerAxis();
  buildChips();
  buildMotors();
  buildHelp();
  initTabs();
  bindActions();
  renderStats();
  renderEnergy();
  renderSlots();
  renderTimersLocal();
  FW.AXES.forEach((_, i) => renderAxisCard(i));

  /* راهنمای سریال */
  if (!SerialLink.supported) {
    $("serialHint").textContent = "⚠️ این مرورگر از Web Serial پشتیبانی نمی‌کند. Chrome یا Edge (دسکتاپ) را استفاده کن — فعلاً شبیه‌ساز در دسترس است.";
    $("btnConnect").disabled = true;
  } else {
    $("serialHint").textContent = "از کارت «انتخاب پورت» در سایدبار استفاده کن — یا دکمه‌ی اتصال بالای صفحه.";
  }

  /* ---------- اتصال کارت انتخاب پورت ---------- */
  $("btnAck").onclick = () => {
    if (S.mode === "off") { toast("اول به آردوینو وصل شو یا شبیه‌ساز را روشن کن", "warn"); return; }
    const on = !$("btnAck").classList.contains("on");
    S.ackOn = on;
    setAckUI(on); /* بازخورد فوری — جواب برد دوباره همگامش می‌کند */
    if (on) toast("تاییدیه روشن شد — برد پس از هر دستور >> ACK می‌فرستد", "ok", 3500);
    else toast("تاییدیه خاموش شد — خروجی فشرده‌ی سریال", "info", 3000);
    send(Cmd.ack(on));
  };
  $("btnScanPorts").onclick = toggleSerial;   /* در مرورگر، اسکن همان چوزر native است */
  $("btnDiscPort").onclick = () => { if (S.mode === "serial") S.serial.disconnect(); };
  $("chkAutoPort").onchange = () => Store.set("auto_port", $("chkAutoPort").checked ? "1" : "0");
  renderConnCard();

  /* اتصال خودکار آخرین پورت مجازشده در شروع */
  if (Store.get("auto_port", "0") === "1") {
    setTimeout(async () => {
      if (S.mode !== "off" || !SerialLink.supported) return;
      try {
        const ports = await S.serial.previouslyGranted();
        if (ports.length) {
          const hit = ports[ports.length - 1];
          let info = {};
          try { info = hit.getInfo ? hit.getInfo() : {}; } catch (e) {}
          addConsole("sys", "[SYS] اتصال خودکار پورت…");
          connectDirect(hit, portLabelFor(info));
        }
      } catch (e) {}
    }, 900);
  }

  /* شروع خودکار شبیه‌ساز برای تجربه‌ی فوری */
  if (Store.get("prefer_hw", "0") !== "1") {
    setTimeout(() => {
      if (S.mode === "off") startSim();
    }, 600);
  } else {
    addConsole("sys", "[SYS] آماده. برای شروع، به آردوینو وصل شو یا شبیه‌ساز را روشن کن.");
  }

  addConsole("sys", "[SYS] کنترل‌پنل بازوی رباتیک ۵ محوره بارگذاری شد — Esc = ESTOP");
  setInterval(updateLinkStats, 1000);
  requestAnimationFrame(mainLoop);
}

document.addEventListener("DOMContentLoaded", init);

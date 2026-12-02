/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Draxx143 — AXIS-5 Robot Arm
 * https://github.com/Draxx143/arduinoarm_robot */
/* ============================================================
 * serial.js — Web Serial transport with an Electron bridge.
 * In the browser (Chrome/Edge) the native chooser is used.
 * Inside the Electron app, main.js forwards the system port
 * list and the renderer shows its own picker dialog.
 * ============================================================ */
"use strict";

class SerialLink {
  constructor() {
    this.port = null;
    this.reader = null;
    this.connected = false;
    this.baud = FW.BAUD;
    this.onLine = null;
    this.onConnect = null;
    this.onDisconnect = null;
    this.onError = null;
    this.txCount = 0;
    this.rxCount = 0;
    this._buff = "";
    this._electronPortHandler = null;
    this._activeLabel = null;
    this._activeInfo = {};
    /* دست‌دادنِ بوت: onConnect فقط وقتی می‌آید که بنرِ بوتِ برد دیده شده
     * باشد (یا readyWaitMs گذشته باشد) — مثلِ «R:» در پلِ پایتون. */
    this._sawBanner = false;
    this.readyWaitMs = 5000;
    this._closing = false;
    this._onNavDisconnect = (ev) => {
      if (!this.connected) return;
      if (ev && ev.target && this.port && ev.target !== this.port) return;
      this._handleDeviceLost();
    };
  }

  static _isDeviceLostError(err) {
    if (!err) return false;
    const name = String(err.name || "");
    if (name === "NetworkError" || name === "NotFoundError" || name === "InvalidStateError") {
      return true;
    }
    const msg = String(err.message || err || "");
    return /device has been lost|disconnected|unplugged|port is not open|port not open|the port is closed|input\/output error|no such device|broken pipe|aborted|device.*not functioning|getoverlappedresult/i.test(msg);
  }

  static _sanitizeLine(raw) {
    return String(raw || "").replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\uFFFD]/g, "");
  }

  _attachDisconnectListeners(port) {
    try {
      if (typeof navigator !== "undefined" && navigator.serial &&
          typeof navigator.serial.addEventListener === "function") {
        navigator.serial.addEventListener("disconnect", this._onNavDisconnect);
      }
    } catch (e) {}
    try {
      if (port && typeof port.addEventListener === "function") {
        port.addEventListener("disconnect", this._onNavDisconnect);
      }
    } catch (e) {}
  }

  _detachDisconnectListeners(port) {
    try {
      if (typeof navigator !== "undefined" && navigator.serial &&
          typeof navigator.serial.removeEventListener === "function") {
        navigator.serial.removeEventListener("disconnect", this._onNavDisconnect);
      }
    } catch (e) {}
    try {
      if (port && typeof port.removeEventListener === "function") {
        port.removeEventListener("disconnect", this._onNavDisconnect);
      }
    } catch (e) {}
  }

  async _handleDeviceLost() {
    if (!this.connected || this._closing) return;
    this._closing = true;
    this.connected = false;
    const port = this.port;
    const reader = this.reader;
    this.port = null;
    this.reader = null;
    this._detachDisconnectListeners(port);
    try { if (reader) await reader.cancel(); } catch (e) {}
    try { if (reader) reader.releaseLock(); } catch (e) {}
    try { if (port) await port.close(); } catch (e) {}
    this._closing = false;
    if (this.onDisconnect) this.onDisconnect({ unexpected: true });
  }

  get activeLabel() { return this._activeLabel; }
  get activeInfo() { return this._activeInfo; }

  static get supported() {
    return typeof navigator !== "undefined" && !!navigator.serial;
  }

  async connect(baud) {
    if (!SerialLink.supported) {
      throw new Error("This environment has no Web Serial support");
    }
    if (this.connected) throw new Error("Already connected");
    this.baud = baud || FW.BAUD;

    /* Electron: register the custom chooser before requesting a port */
    if (window.electronAPI && window.electronAPI.onPortList) {
      this._electronPortHandler = (ports) => this._showElectronChooser(ports);
      window.electronAPI.onPortList(this._electronPortHandler);
    }

    let port;
    try {
      port = await navigator.serial.requestPort();
    } catch (e) {
      this._removeElectronHandler();
      if (/No port selected|cancelled|Canceled/i.test(e.message || "")) {
        throw new Error("PORT_CANCELLED");
      }
      throw e;
    }
    this._removeElectronHandler();
    this._activeLabel = null;
    this._activeInfo = SerialLink._safeInfo(port);
    await this._openPort(port, this.baud);
  }

  /* Directly open an already-granted port (Connection card / auto-connect) */
  async connectPort(port, baud, label) {
    if (!SerialLink.supported) {
      throw new Error("This environment has no Web Serial support");
    }
    if (this.connected) throw new Error("Already connected");
    this.baud = baud || FW.BAUD;
    this._activeLabel = label || null;
    this._activeInfo = SerialLink._safeInfo(port);
    await this._openPort(port, this.baud);
  }

  static _safeInfo(port) {
    try { return (port && port.getInfo()) || {}; } catch (e) { return {}; }
  }

  async _openPort(port, baud) {
    await port.open({
      baudRate: baud,
      dataBits: 8,
      stopBits: 1,
      parity: "none",
      bufferSize: 4096,
      flowControl: "none",
    });

    this.port = port;
    this.connected = true;
    this._closing = false;
    this._buff = "";
    this._sawBanner = false;
    this._attachDisconnectListeners(port);
    await this._assertLines(port);
    /* ترتیب مهم است: حلقه‌ی خواندن **پیش از** onConnect شروع می‌شود. اگر
     * هندلری در onConnect استثنا بدهد، قبلاً پورت باز می‌ماند ولی هیچ
     * خواننده‌ای نداشت → RX برای همیشه صفر و UI روی «متصل». یعنی بدترین
     * حالتِ ممکن: یک اتصالِ مرده‌ی بی‌صدا که هیچ خطایی هم نشان نمی‌دهد. */
    this._readLoop();
    /* پالسِ بالا برد را ری‌بوت می‌کند (بوت‌لودر ~۱ ثانیه + ‎delay(500)‎ و
     * چاپِ بنر در ‎setup()‎). اگر onConnect بی‌درنگ می‌آمد، اولین status
     * ممکن بود داخلِ پنجره‌ی بوت‌لودر بیفتد و بوت‌لودر آن را بخورد — یعنی
     * «اتصال» به شانس وابسته می‌شد. پس تا دیدنِ بنرِ واقعیِ بوت صبر می‌کنیم
     * (حداکثر readyWaitMs)؛ اگر برد ساکت ماند، با همان مهلت ادامه می‌دهیم تا
     * اتصال hang نشود. تا onConnect نیامده، اپ هیچ فرمانی نمی‌فرستد. */
    await this._waitForBanner();
    if (!this.connected) return;   /* وسطِ انتظار disconnect شد — خبرِ اتصال نه */
    if (this.onConnect) this.onConnect(this.baud);
  }

  /* انتظارِ بنرِ بوت — همان BANNER_MARKERS در bridge/serial_bridge.py
   * (رشته‌های واقعیِ بنرِ setup() در فریم‌ور، نه پروتکلِ تازه). حلقه‌ی
   * خواندن هیچ بایتی را نگه نمی‌دارد؛ فقط _sawBanner را ست می‌کند. */
  async _waitForBanner() {
    const t0 = Date.now();
    const limit = Math.max(0, Number(this.readyWaitMs) || 0);
    while (!this._sawBanner && this.connected && Date.now() - t0 < limit) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /* Web Serial خطوطِ مودم را در وضعیتِ پیش‌فرضِ درایور رها می‌کند، و دو مکانیزمِ
   * ریستِ متفاوت روی این بردها هست که یک پالس باید **هر دو** را بزند:
   *   · بردهای Rev3 (Uno/Mega) تا وقتی DTR و RTS در سطحِ **متفاوت** باشند RESET
   *     را پایین نگه می‌دارند (جفتِ ترانزیستور)، پس پایانِ پالس باید هم‌سطح باشد
   *     وگرنه AVR تا آخرِ نشست در ریست می‌ماند؛
   *   · چیپ‌های USBِ 16U2/32U4 روی Mega 2560 / Leonardo / Micro AVR را **فقط با
   *     لبه‌ی RISINGِ DTR (۰→۱)** ریست می‌کنند — فریم‌ورِ CDCشان
   *     «if (!prevDTR && curDTR) ResetTimer=…» است. پالسی که DTR را هرگز پایین
   *     نبرد لبه‌ی rising نمی‌سازد، پس برد اصلاً ری‌بوت نمی‌شود: پورت بی‌خطا باز
   *     می‌شود، هیچ بایتی نمی‌آید، و Arduino IDE (که اول DTR را می‌اندازد و بعد
   *     بالا می‌برد) سالم وصل می‌شود. همان «IDE کار می‌کند، اپ ساکت است».
   *   · بردهای USB بومی تا DTR asserted نباشد «میزبان وصل نیست» فرض می‌کنند و هر
   *     Serial.print را بی‌صدا دور می‌ریزند → RX=0.
   * پس: (۰,۰) → (۰,۱) → (۱,۱). لبه‌ی falling دارد، **دقیقاً یک** لبه‌ی risingِ
   * DTR دارد (مستقل از سطحی که کرنل موقعِ open جا گذاشته)، و با هر دو خطِ
   * asserted تمام می‌شود. شروع از (۱,۱) دو بار غلط است: لبه‌ی falling ندارد، و
   * اگر کرنل DTR را پایین جا گذاشته باشد همان قدمِ اول خودش یک rising می‌سازد و
   * ریستِ دوم وسطِ بنرِ بوت می‌افتد و متن نصفه cut می‌شود. */
  async _assertLines(port) {
    if (!port || typeof port.setSignals !== "function") return;
    const nap = (ms) => new Promise((r) => setTimeout(r, ms));
    const sig = (dtr, rts) => ({ dataTerminalReady: dtr, requestToSend: rts });
    try {
      await port.setSignals(sig(false, false));  /* DTR پایین → لبه‌ی falling */
      await nap(50);
      await port.setSignals(sig(false, true));   /* متفاوت → RESET پایین (Rev3) */
      await nap(120);                            /* نگه‌داشتنِ ریست (بوت‌لودر ≥ ۵۰ms) */
      await port.setSignals(sig(true, true));    /* لبه‌ی RISINGِ DTR → ریستِ 16U2/32U4 */
      await nap(50);
    } catch (e) {
      /* برخی مبدل‌ها setSignals را پس می‌زنند — نباید اتصال را بشکند */
    }
  }

  _removeElectronHandler() {
    this._electronPortHandler = null; /* listener is one-shot per request */
  }

  /* In-app port picker used inside Electron (renderer shows the dialog) */
  _showElectronChooser(ports) {
    const ev = new CustomEvent("arm-choose-serial-port", { detail: ports || [] });
    window.dispatchEvent(ev);
  }

  async _readLoop() {
    const dec = new TextDecoder("utf-8", { fatal: false });
    let lostDevice = false;
    try {
      while (this.port && this.port.readable && this.connected) {
        this.reader = this.port.readable.getReader();
        try {
          for (;;) {
            const { value, done } = await this.reader.read();
            if (done) break;
            this.rxCount += value.length;
            this._buff += dec.decode(value, { stream: true });
            if (this._buff.length > 8192) {
              this._buff = this._buff.slice(-2048);
            }
            let idx;
            while ((idx = this._buff.search(/[\r\n]/)) !== -1) {
              const rawLine = this._buff.slice(0, idx).replace(/\r/g, "");
              this._buff = this._buff.slice(idx + 1);
              const line = SerialLink._sanitizeLine(rawLine);
              /* دست‌دادنِ بوت (غیرفعال/منفعل): همه‌ی بایت‌ها مثلِ قبل به
               * onLine می‌رسند؛ این فقط برای _waitForBanner علامت می‌گذارد. */
              if (line.indexOf("AXIS-5 Firmware") !== -1 ||
                  line.indexOf("System initialized.") !== -1) this._sawBanner = true;
              if (line.trim() && this.onLine) this.onLine(line);
            }
          }
        } catch (e) {
          if (!this.connected || this._closing) break;
          if (SerialLink._isDeviceLostError(e) || !this.port || !this.port.readable) {
            lostDevice = true;
            break;
          }
          if (this.onError) this.onError("Read error: " + e.message);
          break;
        } finally {
          try { if (this.reader) this.reader.releaseLock(); } catch (e) {}
        }
      }
    } finally {
      if (this.connected && !this._closing && (lostDevice || !this.port || !this.port.readable)) {
        await this._handleDeviceLost();
      }
    }
  }

  async write(text) {
    if (!this.connected || !this.port || !this.port.writable) {
      if (this.connected) await this._handleDeviceLost();
      return false;
    }
    const enc = new TextEncoder();
    const data = enc.encode(text + "\n");
    let writer = null;
    try {
      writer = this.port.writable.getWriter();
      await writer.write(data);
      this.txCount += data.length;
      return true;
    } catch (e) {
      try { if (writer) writer.releaseLock(); } catch (_) {}
      writer = null;
      if (SerialLink._isDeviceLostError(e) || !this.port || !this.port.writable) {
        await this._handleDeviceLost();
        return false;
      }
      throw e;
    } finally {
      try { if (writer) writer.releaseLock(); } catch (e) {}
    }
  }

  async disconnect() {
    if (!this.connected && !this.port) return;
    this._closing = true;
    const wasConnected = this.connected;
    this.connected = false;
    const port = this.port;
    const reader = this.reader;
    this._detachDisconnectListeners(port);
    try {
      if (reader) { try { await reader.cancel(); } catch (e) {} }
      if (reader) { try { reader.releaseLock(); } catch (e) {} }
      if (port) { try { await port.close(); } catch (e) {} }
    } finally {
      this.port = null;
      this.reader = null;
      this._closing = false;
      if (wasConnected && this.onDisconnect) this.onDisconnect({ unexpected: false });
    }
  }
}

/* ============================================================
 * IpcSerialLink — main-process serial transport.
 * Opens the port via node-serialport in the Electron main
 * process, completely bypassing Chromium's Web Serial stack
 * (which can fail to enumerate devices on some Linux setups).
 * Same surface as SerialLink: connectVia/write/disconnect +
 * onConnect/onLine/onDisconnect/onError/txCount/rxCount/baud.
 * ============================================================ */
class IpcSerialLink {
  constructor() {
    this.bridge = (typeof window !== "undefined" && window.electronAPI && window.electronAPI.ipcSerial) || null;
    this.id = null;
    this.connected = false;
    this.baud = FW.BAUD;
    this.onLine = null;
    this.onConnect = null;
    this.onDisconnect = null;
    this.onError = null;
    this.onNotice = null;
    this.lastOpen = null;
    this.txCount = 0;
    this.rxCount = 0;
    this._pend = new Uint8Array(0);
    this._early = null;      /* بایت‌هایی که پیش از connected شدن رسیدند */
    this._bound = false;
    this._activeLabel = null;
    this.transport = "system";
  }

  static get supported() {
    return typeof window !== "undefined" && !!(window.electronAPI && window.electronAPI.ipcSerial);
  }

  get activeLabel() { return this._activeLabel; }
  get activeInfo() { return {}; }

  async list() {
    if (!this.bridge) throw new Error("system serial bridge unavailable");
    const res = await this.bridge.list();
    if (res && res.err) throw new Error(res.err);
    return (res && res.ports) || [];
  }

  async connectVia(portPath, baud) {
    if (!IpcSerialLink.supported) throw new Error("system serial bridge unavailable");
    if (this.connected) throw new Error("Already connected");
    this.baud = baud || FW.BAUD;
    this._pend = new Uint8Array(0);
    /* FIX: listener ها **پیش از** open بسته شوند. پل به محضِ بازکردنِ پورت
     * یک پالسِ ریست به برد می‌زند و بنرِ بوت می‌تواند چند صد میلی‌ثانیه بعد
     * برسد — یعنی پیش از آنکه این promise حل شود و onData ثبت گردد. رویدادِ
     * IPC بدونِ listener برای همیشه دور ریخته می‌شد، پس کاربر بنرِ بوت و نسخه‌ی
     * فریم‌ور را نمی‌دید (و اگر برد فقط یک‌بار حرف می‌زد، RX=0 می‌ماند). */
    this._early = [];
    this._bind();
    const res = await this.bridge.open(String(portPath), this.baud);
    if (res && res.err) { this._early = null; throw new Error(res.err); }
    this.id = res.id;
    this.lastOpen = res;                       /* برای گزارش در کنسول */
    this.connected = true;
    this._activeLabel = String(portPath);
    const early = this._early || [];
    this._early = null;
    early.forEach((b64) => this._feed(b64));   /* هیچ بایتی گم نمی‌شود */
    if (this.onConnect) this.onConnect(this.baud);
  }

  _bind() {
    if (this._bound) return;
    this._bound = true;
    this.bridge.onData((b64) => {
      if (this.connected) this._feed(b64);
      else if (this._early) this._early.push(b64);   /* حینِ open: نگهش دار */
    });
    this.bridge.onClosed(() => {
      if (this.connected) {
        this.connected = false;
        this.id = null;
        if (this.onDisconnect) this.onDisconnect({ unexpected: true });
      }
    });
    this.bridge.onError((m) => {
      if (!this.connected) return;
      if (SerialLink._isDeviceLostError({ message: m })) {
        this.connected = false;
        this.id = null;
        if (this.onDisconnect) this.onDisconnect({ unexpected: true });
        return;
      }
      if (this.onError) this.onError(m);
    });
    if (this.bridge.onNotice) this.bridge.onNotice((m) => { if (this.onNotice) this.onNotice(m); });
  }

  _feed(b64) {
    try {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      this.rxCount += bytes.length;
      const buf = new Uint8Array(this._pend.length + bytes.length);
      buf.set(this._pend);
      buf.set(bytes, this._pend.length);
      let start = 0;
      const dec = new TextDecoder("utf-8", { fatal: false });
      for (let i = 0; i < buf.length; i++) {
        if (buf[i] === 10 || buf[i] === 13) {
          if (i > start) {
            const line = SerialLink._sanitizeLine(dec.decode(buf.subarray(start, i)));
            if (line.trim() && this.onLine) this.onLine(line);
          }
          start = i + 1;
        }
      }
      this._pend = buf.slice(start);
      if (this._pend.length > 8192) {
        this._pend = this._pend.slice(-2048);
      }
    } catch (e) {
      if (this.onError) this.onError("decode: " + e.message);
    }
  }

  async write(text) {
    if (!this.connected || this.id == null) return false;
    const data = text + "\n";
    const res = await this.bridge.write(this.id, data);
    if (res && res.err) {
      if (SerialLink._isDeviceLostError({ message: res.err })) {
        if (this.connected) {
          this.connected = false;
          this.id = null;
          if (this.onDisconnect) this.onDisconnect({ unexpected: true });
        }
        return false;
      }
      throw new Error(res.err);
    }
    this.txCount += data.length;
    return true;
  }

  async disconnect() {
    const was = this.connected;
    this.connected = false;   /* guard first: the closed-event must not double-fire */
    if (this.id != null) {
      try { await this.bridge.close(this.id); } catch (e) {}
    }
    this.id = null;
    if (was && this.onDisconnect) this.onDisconnect({ unexpected: false });
  }
}

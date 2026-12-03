// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Draxx143 — AXIS-5 Robot Arm
// https://github.com/Draxx143/arduinoarm_robot
#include "StateStore.h"
#include "MotorController.h"
#include "Gripper.h"
#include "SpeedProfile.h"
#include "EnergyManager.h"

#ifdef __AVR__
#include <avr/eeprom.h>
static inline uint8_t nvmReadByte(uint16_t addr) {
    return eeprom_read_byte((const uint8_t*)(uintptr_t)addr);
}
static inline void nvmUpdateByte(uint16_t addr, uint8_t val) {
    eeprom_update_byte((uint8_t*)(uintptr_t)addr, val);
}
static inline bool nvmIsReady() {
    return eeprom_is_ready();
}
#else
static inline uint8_t nvmReadByte(uint16_t addr) {
    return sim_eeprom_read_byte(addr);
}
static inline void nvmUpdateByte(uint16_t addr, uint8_t val) {
    sim_eeprom_update_byte(addr, val);
}
static inline bool nvmIsReady() {
    return sim_eeprom_is_ready();
}
#endif

static const uint32_t STATE_EEPROM_MAGIC = 0x41583550UL;  // "AX5P"
static const uint32_t STATE_LIVE_MAGIC   = 0x4158354CUL;  // "AX5L"

// متغیر .noinit در SRAM روی AVR هنگام ریست خارجی (DTR هنگام قطع/وصل سریال)
// توسط کد راه‌اندازی C صفر نمی‌شود؛ آخرین نمونه‌ی اسمی ۱۰ms را نگه می‌دارد.
#ifdef __AVR__
static PersistentArmRecord g_liveVault __attribute__((section(".noinit")));
#else
static PersistentArmRecord g_liveVault;
static uint8_t g_simLastSlot = 0;

void sim_nvm_corrupt_ram() {
    uint8_t* p = (uint8_t*)&g_liveVault;
    for (size_t i = 0; i < sizeof(g_liveVault); i++) {
        p[i] = (uint8_t)(0xA5U ^ (uint8_t)(i * 17U));
    }
}

void sim_nvm_reset_all() {
    sim_nvm_corrupt_ram();
    sim_eeprom_reset();
    g_simLastSlot = 0;
}

uint8_t sim_nvm_last_slot() {
    return g_simLastSlot;
}
#endif

static inline bool seqNewer(uint32_t a, uint32_t b) {
    return (int32_t)(a - b) > 0;
}

uint16_t StateStore::calcCrc16(const uint8_t* data, size_t len) {
    uint16_t crc = 0xFFFFU;
    for (size_t i = 0; i < len; i++) {
        crc ^= (uint16_t)data[i] << 8;
        for (uint8_t b = 0; b < 8; b++) {
            if (crc & 0x8000U) crc = (uint16_t)((crc << 1) ^ 0x1021U);
            else               crc = (uint16_t)(crc << 1);
        }
    }
    return crc;
}

StateStore::StateStore()
    : _hasCommitted(false)
    , _dirty(false)
    , _immediate(false)
    , _writeActive(false)
    , _writeSlot(0)
    , _writeStep(0)
    , _lastEepromSeq(0)
    , _lastMotionMs(0)
    , _lastLiveSyncMs(0) {
    memset(&_lastLive, 0, sizeof(_lastLive));
    memset(&_lastCommitted, 0, sizeof(_lastCommitted));
    memset(&_writeBuf, 0, sizeof(_writeBuf));
}

bool StateStore::payloadEqual(const PersistentArmRecord& a, const PersistentArmRecord& b) {
    if (a.homedMask != b.homedMask) return false;
    if (a.gripDegX10 != b.gripDegX10) return false;
    if (a.speedProfile != b.speedProfile) return false;
    if (a.flags != b.flags) return false;
    if (a.speedScalePct != b.speedScalePct) return false;
    for (uint8_t i = 0; i < NUM_AXES; i++) {
        if (a.posSteps[i] != b.posSteps[i]) return false;
        if (a.homingOrder[i] != b.homingOrder[i]) return false;
    }
    return true;
}

bool StateStore::validateRecord(const PersistentArmRecord& rec,
                                uint32_t expectedMagic,
                                MotorController* controller) {
    if (rec.magic != expectedMagic) return false;
    const uint16_t wantCrc = calcCrc16((const uint8_t*)&rec,
                                       sizeof(PersistentArmRecord) - sizeof(uint16_t));
    if (rec.crc16 != wantCrc) return false;

    if (rec.speedProfile > 3) return false;
    if (rec.speedScalePct < 5 || rec.speedScalePct > 400) return false;

    const int16_t minGrip = (int16_t)(GRIP_MIN_DEG * 10.0f - 1.0f);
    const int16_t maxGrip = (int16_t)(GRIP_MAX_DEG * 10.0f + 1.0f);
    if (rec.gripDegX10 < minGrip || rec.gripDegX10 > maxGrip) return false;

    bool seen[NUM_AXES];
    for (uint8_t i = 0; i < NUM_AXES; i++) seen[i] = false;
    for (uint8_t i = 0; i < NUM_AXES; i++) {
        uint8_t ord = rec.homingOrder[i];
        if (ord >= NUM_AXES || seen[ord]) return false;
        seen[ord] = true;

        if (controller) {
            Axis* ax = controller->getAxis(i);
            if (ax) {
                if (rec.posSteps[i] < ax->getSoftMin() || rec.posSteps[i] > ax->getSoftMax()) {
                    return false;
                }
            }
        }
    }
    return true;
}

void StateStore::captureRecord(PersistentArmRecord& out,
                               uint32_t magic,
                               uint32_t seq,
                               MotorController* controller,
                               Gripper* gripper,
                               SpeedProfileManager* speedProfile,
                               const EnergyManager* energyManager,
                               bool ackMode) const {
    memset(&out, 0, sizeof(out));
    out.magic = magic;
    out.seq   = seq;

    uint8_t hmask = 0;
    const uint8_t* ord = controller ? controller->getHomingOrder() : nullptr;
    for (uint8_t i = 0; i < NUM_AXES; i++) {
        Axis* ax = controller ? controller->getAxis(i) : nullptr;
        if (ax) {
            int32_t p = ax->getCurrentPosition();
            if (p < ax->getSoftMin()) p = ax->getSoftMin();
            if (p > ax->getSoftMax()) p = ax->getSoftMax();
            out.posSteps[i] = p;
            if (ax->isHomed() && !ax->isHoming()) {
                hmask |= (uint8_t)(1U << i);
            }
        }
        out.homingOrder[i] = ord ? ord[i] : i;
    }
    out.homedMask = hmask;

    float gdeg = gripper ? gripper->getCurrentDegrees() : (float)GRIP_DEFAULT_DEG;
    if (gdeg < GRIP_MIN_DEG) gdeg = GRIP_MIN_DEG;
    if (gdeg > GRIP_MAX_DEG) gdeg = GRIP_MAX_DEG;
    out.gripDegX10 = (int16_t)(gdeg >= 0.0f ? (gdeg * 10.0f + 0.5f) : (gdeg * 10.0f - 0.5f));

    out.speedProfile = speedProfile ? (uint8_t)speedProfile->getProfile() : (uint8_t)PROFILE_NORMAL;
    float mult = speedProfile ? speedProfile->getMaxSpeedMultiplier() : 1.0f;
    int pct = (int)(mult * 100.0f + 0.5f);
    if (pct < 5) pct = 5;
    if (pct > 400) pct = 400;
    out.speedScalePct = (uint16_t)pct;

    uint8_t fl = 0;
    if (energyManager && energyManager->isAutoSleepEnabled()) fl |= 0x01U;
    if (ackMode) fl |= 0x02U;
    out.flags = fl;

    // CRC is calculated only when the payload changes, not on every loop.
    // On 16 MHz AVR the bitwise CRC is not free (host tests hide that cost).
}

NvmRestoreSource StateStore::restore(MotorController* controller,
                                     SpeedProfileManager* speedProfile,
                                     EnergyManager* energyManager,
                                     bool* ackModeOut,
                                     float* gripDegOut,
                                     uint8_t* homedCountOut) {
    _writeActive = false;
    _dirty = false;
    _immediate = false;
    _lastEepromSeq = 0;

    // ۱) اسکن تمام ۱۶ اسلات حلقه‌ای EEPROM برای یافتن جدیدترین رکورد سالم
    bool hasEeprom = false;
    PersistentArmRecord bestEeprom;
    memset(&bestEeprom, 0, sizeof(bestEeprom));

    for (uint8_t slot = 0; slot < NVM_STATE_SLOTS; slot++) {
        PersistentArmRecord cand;
        const uint16_t base = (uint16_t)(NVM_STATE_BASE_ADDR + (uint16_t)slot * sizeof(PersistentArmRecord));
        uint8_t* dst = (uint8_t*)&cand;
        for (size_t b = 0; b < sizeof(PersistentArmRecord); b++) {
            dst[b] = nvmReadByte((uint16_t)(base + b));
        }
        if (validateRecord(cand, STATE_EEPROM_MAGIC, controller)) {
            if (!hasEeprom || seqNewer(cand.seq, bestEeprom.seq)) {
                bestEeprom = cand;
                hasEeprom = true;
            }
        }
    }

    if (hasEeprom) {
        _lastEepromSeq = bestEeprom.seq;
        _lastCommitted = bestEeprom;
        _hasCommitted  = true;
    } else {
        _hasCommitted = false;
    }

    // ۲) بررسی حافظه‌ی زنده‌ی .noinit SRAM (که حتی وسط حرکت در ریست DTR سالم است)
    bool hasLive = validateRecord(g_liveVault, STATE_LIVE_MAGIC, controller);

    NvmRestoreSource src = NVM_RESTORE_NONE;
    PersistentArmRecord chosen;
    if (hasLive && (!hasEeprom || !seqNewer(bestEeprom.seq, g_liveVault.seq))) {
        chosen = g_liveVault;
        src = NVM_RESTORE_RAM;
    } else if (hasEeprom) {
        chosen = bestEeprom;
        src = NVM_RESTORE_EEPROM;
    } else {
        if (gripDegOut) *gripDegOut = (float)GRIP_DEFAULT_DEG;
        if (homedCountOut) *homedCountOut = 0;
        return NVM_RESTORE_NONE;
    }

    if (chosen.homedMask == 0) {
        if (gripDegOut) *gripDegOut = (float)GRIP_DEFAULT_DEG;
        if (homedCountOut) *homedCountOut = 0;
        return NVM_RESTORE_NONE;
    }

    // ۳) اعمال ایمن وضعیت بازیابی‌شده بدون تکان دادن استپرها یا سروو
    if (controller) {
        controller->setHomingOrderSilent(chosen.homingOrder, NUM_AXES);
        uint8_t hCount = 0;
        for (uint8_t i = 0; i < NUM_AXES; i++) {
            Axis* ax = controller->getAxis(i);
            if (!ax) continue;
            bool wantHomed = (chosen.homedMask & (1U << i)) != 0;
            ax->restoreState(chosen.posSteps[i], wantHomed);
            if (ax->isHomed()) hCount++;
        }
        controller->syncAllHomed();
        if (homedCountOut) *homedCountOut = hCount;
    }

    if (speedProfile) {
        speedProfile->restoreProfile((SpeedProfile)chosen.speedProfile,
                                     (float)chosen.speedScalePct / 100.0f);
    }

    if (energyManager) {
        energyManager->restoreAutoSleep((chosen.flags & 0x01U) != 0);
    }

    if (ackModeOut) {
        *ackModeOut = false; // در نشست سریال تازه، ACK طبق قرارداد پروتکل خاموش شروع می‌شود
    }

    if (gripDegOut) {
        *gripDegOut = (float)chosen.gripDegX10 / 10.0f;
    }

    // همگام‌سازی خود g_liveVault با وضعیت بازیابی‌شده؛ اگر از RAM آمده بود و
    // هنوز در EEPROM ثبت نشده بود، در اولین فرصتِ سکون در EEPROM هم ثبت شود.
    g_liveVault = chosen;
    g_liveVault.magic = STATE_LIVE_MAGIC;
    g_liveVault.seq   = _lastEepromSeq + 1U;
    g_liveVault.crc16 = calcCrc16((const uint8_t*)&g_liveVault,
                                  sizeof(PersistentArmRecord) - sizeof(uint16_t));
    _lastLive = g_liveVault;

    if (!hasEeprom || !payloadEqual(chosen, bestEeprom)) {
        _dirty = true;
        _immediate = true;
    }
    return src;
}

void StateStore::requestImmediateSave() {
    _dirty = true;
    _immediate = true;
}

void StateStore::beginSlotWrite(const PersistentArmRecord& rec) {
    _writeBuf = rec;
    _writeBuf.magic = STATE_EEPROM_MAGIC;
    _writeBuf.seq   = ++_lastEepromSeq;
    if (_writeBuf.seq == 0) _writeBuf.seq = ++_lastEepromSeq;
    _writeBuf.crc16 = calcCrc16((const uint8_t*)&_writeBuf,
                                sizeof(PersistentArmRecord) - sizeof(uint16_t));
    _writeSlot   = (uint8_t)(_writeBuf.seq % NVM_STATE_SLOTS);
    _writeStep   = 0;
    _writeActive = true;
#ifndef __AVR__
    g_simLastSlot = _writeSlot;
#endif
}

// نوشتن اتمیک چندمرحله‌ای در اسلات EEPROM (۱ بایت تغییریافته در هر فراخوانی):
//   گام ۰        : باطل کردن بایت اول magic در همین اسلات (اسلات قبلی سالم می‌ماند)
//   گام ۱..۳۸    : نوشتن بایت‌های ۴ تا ۴۱ (بدنه + crc16)
//   گام ۳۹..۴۲   : نوشتن ۴ بایت magic در самом آخر (تأیید اتمیک رکورد!)
void StateStore::stepSlotWrite() {
    if (!_writeActive || !nvmIsReady()) return;

    const uint16_t base = (uint16_t)(NVM_STATE_BASE_ADDR +
                          (uint16_t)_writeSlot * sizeof(PersistentArmRecord));
    const uint8_t* src = (const uint8_t*)&_writeBuf;
    const uint8_t bodyBytes = (uint8_t)(sizeof(PersistentArmRecord) - 4U); // 38 bytes (offset 4..41)

    while (_writeActive) {
        if (_writeStep == 0) {
            _writeStep = 1;
            if (nvmReadByte(base) != 0x00U) {
                nvmUpdateByte(base, 0x00U);
                return;
            }
            continue;
        }
        if (_writeStep <= bodyBytes) {
            uint8_t off = (uint8_t)(3U + _writeStep); // 4 .. 41
            _writeStep++;
            if (nvmReadByte((uint16_t)(base + off)) != src[off]) {
                nvmUpdateByte((uint16_t)(base + off), src[off]);
                return;
            }
            continue;
        }
        uint8_t mIdx = (uint8_t)(_writeStep - (bodyBytes + 1U)); // 0 .. 3
        if (mIdx < 4U) {
            _writeStep++;
            if (nvmReadByte((uint16_t)(base + mIdx)) != src[mIdx]) {
                nvmUpdateByte((uint16_t)(base + mIdx), src[mIdx]);
                if (mIdx == 3U) {
                    _lastCommitted = _writeBuf;
                    _hasCommitted  = true;
                    _writeActive   = false;
                }
                return;
            }
            if (mIdx == 3U) {
                _lastCommitted = _writeBuf;
                _hasCommitted  = true;
                _writeActive   = false;
                return;
            }
            continue;
        }
        _lastCommitted = _writeBuf;
        _hasCommitted  = true;
        _writeActive   = false;
        return;
    }
}

void StateStore::update(MotorController* controller,
                        Gripper* gripper,
                        SpeedProfileManager* speedProfile,
                        const EnergyManager* energyManager,
                        bool ackMode) {
    if (!controller) return;

    const unsigned long now = millis();
    const bool moving = controller->isAnyActive() || (gripper && gripper->isMoving());
    if (moving) {
        _lastMotionMs = now;
    }

    // در حال نوشتن تدریجی در EEPROM؟ فقط وقتی موتورها ساکن‌اند ادامه بده
    if (_writeActive && !moving) {
        stepSlotWrite();
    }

    // Bound foreground work too: sampling/CRC at 1 kHz competes with the
    // step/UART ISRs on AVR. Important stop/home events bypass the throttle.
    if (!_immediate && (now - _lastLiveSyncMs < NVM_LIVE_SYNC_MS)) {
        return;
    }
    _lastLiveSyncMs = now;

    PersistentArmRecord snap;
    captureRecord(snap, STATE_LIVE_MAGIC, _lastEepromSeq + 1U,
                  controller, gripper, speedProfile, energyManager, ackMode);

    // بدون محور هوم‌شده، فقط RAM را نامعتبرسازی کن؛ EEPROM را بازنویسی نکن
    if (snap.homedMask == 0) {
        // Do not let a reset during re-homing resurrect the old RAM pose.
        snap.crc16 = calcCrc16((const uint8_t*)&snap, sizeof(snap) - sizeof(uint16_t));
        g_liveVault = snap;
        _lastLive = snap;
        _dirty = false;
        _immediate = false;
        return;
    }

    if (!payloadEqual(snap, _lastLive) || g_liveVault.magic != STATE_LIVE_MAGIC) {
        snap.crc16 = calcCrc16((const uint8_t*)&snap, sizeof(snap) - sizeof(uint16_t));
        g_liveVault = snap;
        _lastLive   = snap;
    }

    if (!_hasCommitted || !payloadEqual(snap, _lastCommitted)) {
        _dirty = true;
    } else {
        _dirty = false;
        _immediate = false;
    }

    if (_dirty && !_writeActive && !moving) {
        if (_immediate || (now - _lastMotionMs >= NVM_SETTLE_SAVE_MS)) {
            _dirty = false;
            _immediate = false;
            beginSlotWrite(snap);
            stepSlotWrite();
        }
    }
}

void StateStore::saveNow(MotorController* controller,
                         Gripper* gripper,
                         SpeedProfileManager* speedProfile,
                         const EnergyManager* energyManager,
                         bool ackMode) {
    if (!controller) return;

    // اگر نوشتن قبلی نیمه‌کاره بود، اول تمامش کن
    while (_writeActive) {
        stepSlotWrite();
    }

    PersistentArmRecord snap;
    captureRecord(snap, STATE_LIVE_MAGIC, _lastEepromSeq + 1U,
                  controller, gripper, speedProfile, energyManager, ackMode);
    snap.crc16 = calcCrc16((const uint8_t*)&snap, sizeof(snap) - sizeof(uint16_t));
    g_liveVault = snap;
    _lastLive   = snap;

    if (!_hasCommitted || !payloadEqual(snap, _lastCommitted)) {
        beginSlotWrite(snap);
        while (_writeActive) {
            stepSlotWrite();
        }
    }
    _dirty = false;
    _immediate = false;
}

void StateStore::clearAll(MotorController* controller) {
    _writeActive = false;
    _dirty = false;
    _immediate = false;
    _hasCommitted = false;

    memset(&g_liveVault, 0, sizeof(g_liveVault));
    memset(&_lastLive, 0, sizeof(_lastLive));
    memset(&_lastCommitted, 0, sizeof(_lastCommitted));

    // باطل کردن بایت‌های magic تمام ۱۶ اسلات در EEPROM
    for (uint8_t slot = 0; slot < NVM_STATE_SLOTS; slot++) {
        const uint16_t base = (uint16_t)(NVM_STATE_BASE_ADDR +
                              (uint16_t)slot * sizeof(PersistentArmRecord));
        for (uint8_t b = 0; b < 4U; b++) {
            nvmUpdateByte((uint16_t)(base + b), 0xFFU);
        }
    }

    if (controller) {
        for (uint8_t i = 0; i < NUM_AXES; i++) {
            Axis* ax = controller->getAxis(i);
            if (ax) ax->clearHomed();
        }
        controller->syncAllHomed();
    }
}

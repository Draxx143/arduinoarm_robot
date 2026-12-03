// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Draxx143 — AXIS-5 Robot Arm
// https://github.com/Draxx143/arduinoarm_robot
#ifndef STATE_STORE_H
#define STATE_STORE_H

#include <Arduino.h>
#include "Config.h"

class MotorController;
class Gripper;
class SpeedProfileManager;
class EnergyManager;

enum NvmRestoreSource : uint8_t {
    NVM_RESTORE_NONE   = 0,
    NVM_RESTORE_RAM    = 1,   // بازیابی از .noinit SRAM (ریست DTR هنگام ریکانکت کابل)
    NVM_RESTORE_EEPROM = 2    // بازیابی از حلقه‌ی ۱۶ خانه‌ای EEPROM (قطع کامل برق/کابل)
};

struct __attribute__((packed)) PersistentArmRecord {
    uint32_t magic;                  // STATE_EEPROM_MAGIC یا STATE_LIVE_MAGIC
    uint32_t seq;                    // شمارنده‌ی یکنواخت افزایشی برای پخش استهلاک
    int32_t  posSteps[NUM_AXES];     // شمارنده‌ی استپ واقعی J1..J5
    uint8_t  homedMask;              // بیت‌های 0..4: وضعیت هوم تأییدشده‌ی هر محور
    uint8_t  homingOrder[NUM_AXES];  // ترتیب اولویت هومینگ (0..4)
    int16_t  gripDegX10;             // زاویه‌ی پنجه × ۱۰ (دقت ۰.۱ درجه)
    uint8_t  speedProfile;           // SpeedProfile (0..3)
    uint8_t  flags;                  // bit0 = autoSleep, bit1 = ackMode
    uint16_t speedScalePct;          // ضریب سرعت کل (درصد، مثلاً 100 یا 150)
    uint16_t crc16;                  // CRC-16-CCITT روی تمام بایت‌های قبل
};

class StateStore {
public:
    StateStore();

    // فراخوانی در setup(): اگر داده‌ی معتبری در .noinit SRAM یا EEPROM باشد،
    // موقعیت مفصل‌ها، وضعیت هوم، ترتیب هومینگ، پروفایل سرعت و پنجه را بدون
    // تکان دادن موتورها بازیابی می‌کند.
    NvmRestoreSource restore(MotorController* controller,
                             SpeedProfileManager* speedProfile,
                             EnergyManager* energyManager,
                             bool* ackModeOut,
                             float* gripDegOut,
                             uint8_t* homedCountOut = nullptr);

    // فراخوانی در هر دور loop(): به‌روزرسانی دوره‌ای .noinit SRAM (اسماً هر ۱۰ms) و ذخیره‌ی
    // غیرمسدودکننده (۱ بایت در هر دور) در حلقه‌ی ۱۶ خانه‌ای EEPROM پس از توقف حرکت
    void update(MotorController* controller,
                Gripper* gripper,
                SpeedProfileManager* speedProfile,
                const EnergyManager* energyManager,
                bool ackMode);

    // درخواست ذخیره‌ی فوری پس از رویدادهای مهم (اتمام هومینگ، stop، estop، sleep)
    void requestImmediateSave();

    // ذخیره‌ی کامل و همگام همین لحظه در EEPROM (دستور savestate)
    void saveNow(MotorController* controller,
                 Gripper* gripper,
                 SpeedProfileManager* speedProfile,
                 const EnergyManager* energyManager,
                 bool ackMode);

    // پاک کردن کامل حافظه‌ی ماندگار برد و برداشتن پرچم هوم (دستور clearstate)
    void clearAll(MotorController* controller);

    bool isWriting() const { return _writeActive; }
    uint32_t commitSequence() const { return _lastEepromSeq; }

    static uint16_t calcCrc16(const uint8_t* data, size_t len);

private:
    PersistentArmRecord _lastLive;
    PersistentArmRecord _lastCommitted;
    PersistentArmRecord _writeBuf;
    bool          _hasCommitted;
    bool          _dirty;
    bool          _immediate;
    bool          _writeActive;
    uint8_t       _writeSlot;
    uint8_t       _writeStep;
    uint32_t      _lastEepromSeq;
    unsigned long _lastMotionMs;
    unsigned long _lastLiveSyncMs;

    void captureRecord(PersistentArmRecord& out,
                       uint32_t magic,
                       uint32_t seq,
                       MotorController* controller,
                       Gripper* gripper,
                       SpeedProfileManager* speedProfile,
                       const EnergyManager* energyManager,
                       bool ackMode) const;

    static bool payloadEqual(const PersistentArmRecord& a, const PersistentArmRecord& b);
    static bool validateRecord(const PersistentArmRecord& rec,
                               uint32_t expectedMagic,
                               MotorController* controller);

    void beginSlotWrite(const PersistentArmRecord& rec);
    void stepSlotWrite();
};

#ifndef __AVR__
void    sim_nvm_corrupt_ram();
void    sim_nvm_reset_all();
uint8_t sim_nvm_last_slot();
#endif

#endif // STATE_STORE_H

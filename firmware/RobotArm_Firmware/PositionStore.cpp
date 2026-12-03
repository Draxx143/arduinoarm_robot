// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Draxx143 — AXIS-5 Robot Arm
// https://github.com/Draxx143/arduinoarm_robot
#include "PositionStore.h"
#include "StateStore.h"

#ifdef __AVR__
#include <avr/eeprom.h>
static inline uint8_t posEepromRead(uint16_t addr) {
    return eeprom_read_byte((const uint8_t*)(uintptr_t)addr);
}
static inline void posEepromUpdate(uint16_t addr, uint8_t val) {
    eeprom_update_byte((uint8_t*)(uintptr_t)addr, val);
}
#else
static inline uint8_t posEepromRead(uint16_t addr) {
    return sim_eeprom_read_byte(addr);
}
static inline void posEepromUpdate(uint16_t addr, uint8_t val) {
    sim_eeprom_update_byte(addr, val);
}
#endif

static const uint16_t POS_SLOT_MAGIC = 0x5053U; // "PS"

struct __attribute__((packed)) EepromPosSlot {
    uint16_t magic;
    int32_t  positions[NUM_AXES];
    char     name[16];
    uint16_t crc16;
};

static uint16_t slotBaseAddr(uint8_t slot) {
    return (uint16_t)(NVM_POS_BASE_ADDR + (uint16_t)slot * sizeof(EepromPosSlot));
}

PositionStore::PositionStore() {
    for (int i = 0; i < MAX_POSITIONS; i++) {
        _positions[i].saved = false;
        _positions[i].name[0] = '\0';
        for (int a = 0; a < NUM_AXES; a++) _positions[i].positions[a] = 0;
    }
}

void PositionStore::begin() {
    for (uint8_t slot = 0; slot < MAX_POSITIONS; slot++) {
        EepromPosSlot rec;
        const uint16_t base = slotBaseAddr(slot);
        uint8_t* dst = (uint8_t*)&rec;
        for (size_t b = 0; b < sizeof(EepromPosSlot); b++) {
            dst[b] = posEepromRead((uint16_t)(base + b));
        }
        if (rec.magic == POS_SLOT_MAGIC) {
            const uint16_t want = StateStore::calcCrc16(
                (const uint8_t*)&rec, sizeof(EepromPosSlot) - sizeof(uint16_t));
            if (rec.crc16 == want) {
                _positions[slot].saved = true;
                for (int a = 0; a < NUM_AXES; a++) {
                    _positions[slot].positions[a] = rec.positions[a];
                }
                memcpy(_positions[slot].name, rec.name, 15);
                _positions[slot].name[15] = '\0';
                continue;
            }
        }
        _positions[slot].saved = false;
    }
}

bool PositionStore::save(uint8_t slot, const int32_t positions[], const char* name) {
    if (slot >= MAX_POSITIONS) return false;

    _positions[slot].saved = true;
    for (int i = 0; i < NUM_AXES; i++) {
        _positions[slot].positions[i] = positions[i];
    }

    if (name != nullptr) {
        strncpy(_positions[slot].name, name, 15);
        _positions[slot].name[15] = '\0';
    } else {
        snprintf(_positions[slot].name, 16, "Pos%d", slot);
    }

    EepromPosSlot rec;
    memset(&rec, 0, sizeof(rec));
    rec.magic = POS_SLOT_MAGIC;
    for (int i = 0; i < NUM_AXES; i++) {
        rec.positions[i] = _positions[slot].positions[i];
    }
    memcpy(rec.name, _positions[slot].name, 16);
    rec.crc16 = StateStore::calcCrc16(
        (const uint8_t*)&rec, sizeof(EepromPosSlot) - sizeof(uint16_t));

    const uint16_t base = slotBaseAddr(slot);
    const uint8_t* src = (const uint8_t*)&rec;
    // نوشتن بدنه و سپس magic تا اسلات نیمه‌کاره معتبر دیده نشود
    posEepromUpdate(base, 0x00U);
    for (size_t b = 2; b < sizeof(EepromPosSlot); b++) {
        posEepromUpdate((uint16_t)(base + b), src[b]);
    }
    posEepromUpdate(base, src[0]);
    posEepromUpdate((uint16_t)(base + 1), src[1]);

    Serial.print(">> Position saved in slot ");
    Serial.print(slot);
    Serial.print(" as '");
    Serial.print(_positions[slot].name);
    Serial.println("'");

    return true;
}

bool PositionStore::load(uint8_t slot, int32_t positions[]) {
    if (slot >= MAX_POSITIONS || !_positions[slot].saved) {
        Serial.print("!! Slot ");
        Serial.print(slot);
        Serial.println(" is empty");
        return false;
    }

    for (int i = 0; i < NUM_AXES; i++) {
        positions[i] = _positions[slot].positions[i];
    }

    Serial.print(">> Loaded position from slot ");
    Serial.print(slot);
    Serial.print(" ('");
    Serial.print(_positions[slot].name);
    Serial.println("')");

    return true;
}

bool PositionStore::clear(uint8_t slot) {
    if (slot >= MAX_POSITIONS) return false;
    _positions[slot].saved = false;
    const uint16_t base = slotBaseAddr(slot);
    posEepromUpdate(base, 0xFFU);
    posEepromUpdate((uint16_t)(base + 1), 0xFFU);
    return true;
}

void PositionStore::list() {
    Serial.println(">> Saved positions:");
    int count = 0;
    for (int i = 0; i < MAX_POSITIONS; i++) {
        if (_positions[i].saved) {
            Serial.print("  Slot ");
            Serial.print(i);
            Serial.print(": ");
            Serial.println(_positions[i].name);
            count++;
        }
    }
    if (count == 0) {
        Serial.println("  (no saved positions)");
    }
}

bool PositionStore::isSaved(uint8_t slot) {
    if (slot >= MAX_POSITIONS) return false;
    return _positions[slot].saved;
}

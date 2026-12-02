// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Draxx143 — AXIS-5 Robot Arm
// https://github.com/Draxx143/arduinoarm_robot
#include "EnergyManager.h"

EnergyManager::EnergyManager() {
    _sleeping = false;
    _autoSleepEnabled = false;
    _autoSleepTimeout = 600000;  // ۱۰ دقیقه پیش‌فرض
    _lastActivityTime = millis();
    _sleepCallback = nullptr;
    _wakeCallback = nullptr;
}

void EnergyManager::setAutoSleepTimeout(unsigned long timeoutMs) {
    _autoSleepTimeout = timeoutMs;
}

void EnergyManager::setCallbacks(void (*onSleep)(), void (*onWake)()) {
    _sleepCallback = onSleep;
    _wakeCallback = onWake;
}

void EnergyManager::enableAutoSleep() {
    _autoSleepEnabled = true;
    Serial.println(">> Auto-sleep ENABLED");
}

void EnergyManager::disableAutoSleep() {
    _autoSleepEnabled = false;
    Serial.println(">> Auto-sleep DISABLED");
}

void EnergyManager::update(bool isMoving) {
    if (isMoving) {
        _lastActivityTime = millis();
        if (_sleeping) wake();
        return;
    }
    
    if (_autoSleepEnabled && !_sleeping) {
        if (millis() - _lastActivityTime > _autoSleepTimeout) {
            sleep();
        }
    }
}

void EnergyManager::sleep() {
    if (_sleeping) return;
    _sleeping = true;
    Serial.println(">> Going to SLEEP");
    if (_sleepCallback) _sleepCallback();
}

void EnergyManager::wake() {
    if (!_sleeping) return;
    _sleeping = false;
    _lastActivityTime = millis();
    Serial.println(">> Waking up");
    if (_wakeCallback) _wakeCallback();
}

bool EnergyManager::isSleeping() {
    return _sleeping;
}
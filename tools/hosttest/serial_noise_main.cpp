// =====================================================================
//  Regression suite for v1.0.44 firmware hardening:
//    - 256-byte RX ring buffer & overflow drop without executing fragments
//    - EMI high-bit / control-byte filtering + '$' frame boundary reset
//    - CRC-8-ATM ($cmd*XX) validation & tamper rejection (!! CRC_ERR)
//    - Clipped reconnect poll suppression ("os", "tatus")
//    - Real firmware ACK mode (ack / ack on / ack off -> >> ACK: <cmd>)
//    - E-STOP & Homing motion guards + sleep/wake hardware callbacks
// =====================================================================
#include "Arduino.h"
#include "Config.h"
#include "MotorController.h"
#include "Gripper.h"
#include "StateStore.h"
#include <cstdio>
#include <cstring>
#include <cmath>
#include <string>
#include <unistd.h>

extern uint64_t sim_micros;
extern Gripper gripper;
extern StateStore stateStore;
void setup();
void loop();

static float axisDeg(int idx) {
    Axis* ax = globalController->getAxis(idx);
    return (float)ax->getCurrentPosition() / ax->getStepsPerDegree();
}

static int g_pass = 0;
static int g_fail = 0;

static void check(bool ok, const char* msg) {
    if (ok) {
        g_pass++;
        fprintf(stderr, "  ✔ %s\n", msg);
    } else {
        g_fail++;
        fprintf(stderr, "  ✘ %s\n", msg);
    }
}

static uint8_t crc8_atm(const char* s) {
    uint8_t crc = 0x00;
    while (*s) {
        crc ^= (uint8_t)(*s++);
        for (uint8_t b = 0; b < 8; b++) {
            crc = (crc & 0x80) ? (uint8_t)((crc << 1) ^ 0x07) : (uint8_t)(crc << 1);
        }
    }
    return crc;
}

static std::string frameCmd(const char* cmd) {
    char buf[300];
    snprintf(buf, sizeof(buf), "$%s*%02X\n", cmd, (unsigned)crc8_atm(cmd));
    return std::string(buf);
}

static void tickSim(int steps) {
    for (int i = 0; i < steps; i++) {
        if (globalController) globalController->update();
        sim_micros += 1000000ULL / (uint64_t)STEP_TICK_FREQ;
    }
}

// Capture stdout emitted during fn()
class CaptureStdout {
    int saved_fd;
    int pipe_fd[2];
public:
    CaptureStdout() : saved_fd(-1) {
        fflush(stdout);
        if (pipe(pipe_fd) == 0) {
            saved_fd = dup(STDOUT_FILENO);
            dup2(pipe_fd[1], STDOUT_FILENO);
        }
    }
    std::string finish() {
        fflush(stdout);
        std::string out;
        if (saved_fd >= 0) {
            dup2(saved_fd, STDOUT_FILENO);
            close(saved_fd);
            close(pipe_fd[1]);
            char buf[1024];
            ssize_t n;
            while ((n = read(pipe_fd[0], buf, sizeof(buf))) > 0) {
                out.append(buf, (size_t)n);
            }
            close(pipe_fd[0]);
            saved_fd = -1;
        }
        return out;
    }
};

static std::string feedAndRun(const char* data, size_t len, int ticks = 200) {
    CaptureStdout cap;
    host_feed_raw(data, len);
    for (int i = 0; i < 8; i++) {
        loop();
        tickSim(ticks / 8);
    }
    return cap.finish();
}

int main() {
    fprintf(stderr, "=== Firmware v1.0.48 Serial Noise, CRC-8, ACK, NVM Persistence & Safety Tests ===\n");

    std::string bootOut;
    {
        CaptureStdout cap;
        setup();
        bootOut = cap.finish();
    }
    check(bootOut.find("AXIS-5 Firmware v1.0.48") != std::string::npos,
          "Boot banner reports v1.0.48");
    check(bootOut.find("Caps: CRC8,ACK,POS,GRIP,NVM") != std::string::npos,
          "Boot banner advertises Caps: CRC8,ACK,POS,GRIP,NVM");

    // 1. Clipped reconnect poll fragments ("os\n", "tatus\n") must be silently ignored
    {
        const char clipped[] = "os\ntatus\n";
        std::string out = feedAndRun(clipped, sizeof(clipped) - 1);
        check(out.find("Unknown command") == std::string::npos,
              "Clipped poll fragments ('os', 'tatus') suppressed without Unknown command");
    }

    // 2. Valid CRC-8 framed command preceded by raw EMI garbage bytes
    {
        std::string framed = frameCmd("deg 1 20");
        std::string noisy("\xFF\xFE\x81\x13\x00\x9B", 6);
        noisy += framed;
        std::string out = feedAndRun(noisy.data(), noisy.size(), 40000);
        float deg1 = axisDeg(0);
        check(out.find("CRC_ERR") == std::string::npos,
              "'$' frame boundary cleanly resets preceding EMI noise");
        check(std::fabs(deg1 - 20.0f) < 0.2f,
              "Valid CRC-8 framed command executes accurately after EMI noise");
    }

    // 3. Corrupted CRC-8 frame must emit !! CRC_ERR and NEVER move the robot
    {
        float before = axisDeg(0);
        const char bad1[] = "$deg 1 80*00\n";
        std::string out1 = feedAndRun(bad1, sizeof(bad1) - 1, 10000);
        const char bad2[] = "$deg 1 80*ZZ\n";
        std::string out2 = feedAndRun(bad2, sizeof(bad2) - 1, 10000);
        const char bad3[] = "$deg 1 80\n";
        std::string out3 = feedAndRun(bad3, sizeof(bad3) - 1, 10000);
        float after = axisDeg(0);
        check(out1.find("!! CRC_ERR") != std::string::npos &&
              out2.find("!! CRC_ERR") != std::string::npos &&
              out3.find("!! CRC_ERR") != std::string::npos,
              "Tampered, non-hex, and truncated '$' frames all emit !! CRC_ERR");
        check(std::fabs(after - before) < 0.01f,
              "Corrupted CRC-8 commands never alter axis target or position");
    }

    // 4. Unframed EMI burst with high-bit noise drops dirty line silently without moving or Unknown command
    {
        float before = axisDeg(0);
        const char dirty[] = "\xFF" "deg 1 75\n";
        std::string out = feedAndRun(dirty, sizeof(dirty) - 1, 10000);
        float after = axisDeg(0);
        check(out.find("Unknown command") == std::string::npos && std::fabs(after - before) < 0.01f,
              "Unframed command contaminated by EMI noise byte is dropped without moving axis");
    }

    // 5. >SERIAL_LINE_MAX line overflow protection
    {
        std::string huge(310, 'x');
        huge += "deg 1 -40\n";
        float before = axisDeg(0);
        std::string out = feedAndRun(huge.data(), huge.size(), 10000);
        float after = axisDeg(0);
        check(out.find("!! CRC_ERR: line overflow") != std::string::npos && std::fabs(after - before) < 0.01f,
              "Oversized line overflow emits !! CRC_ERR: line overflow without executing trailing tail");
    }

    // 6. Real firmware ACK mode
    {
        std::string q = feedAndRun("ack\n", 4);
        check(q.find(">> Ack mode OFF") != std::string::npos, "ACK mode defaults to OFF");
        std::string onOut = feedAndRun("ack on\n", 7);
        check(onOut.find(">> Ack mode ON") != std::string::npos, "'ack on' enables ACK mode");
        std::string cmdOut = feedAndRun("profile fast\n", 13);
        check(cmdOut.find(">> ACK: profile fast") != std::string::npos,
              "Commands emit '>> ACK: <cmd>' when ACK mode is ON");
        std::string posOut = feedAndRun("pos\n", 4);
        check(posOut.find(">> ACK:") == std::string::npos,
              "Silent 'pos' poll never spams '>> ACK:' even when ACK mode is ON");
        std::string offOut = feedAndRun("ack off\nprofile normal\n", 23);
        check(offOut.find(">> Ack mode OFF") != std::string::npos &&
              offOut.find(">> ACK: profile normal") == std::string::npos,
              "'ack off' disables subsequent '>> ACK:' lines");
    }

    // 7. E-STOP guards ALL motion paths and recovers cleanly via reset
    {
        feedAndRun("estop\n", 6);
        float p0 = axisDeg(0);
        std::string rej1 = feedAndRun("deg 1 60\n", 9, 5000);
        std::string rej2 = feedAndRun("moveall 10 10 10 0 0\n", 21, 5000);
        std::string rej3 = feedAndRun("traj line 10 10 10 0 0 1000\n", 28, 5000);
        std::string rej4 = feedAndRun("ik 230 0 60\n", 12, 5000);
        float pAfter = axisDeg(0);
        check(rej1.find("!! E-STOP active") != std::string::npos &&
              rej2.find("!! E-STOP active") != std::string::npos &&
              rej3.find("!! E-STOP active") != std::string::npos &&
              rej4.find("!! E-STOP active") != std::string::npos &&
              std::fabs(pAfter - p0) < 0.01f,
              "E-STOP blocks deg, moveall, traj line, and ik without moving axes");
        std::string rec = feedAndRun("reset\ndeg 1 10\n", 15, 30000);
        check(std::fabs(axisDeg(0) - 10.0f) < 0.2f,
              "'reset' clears E-STOP and allows subsequent motion");

        std::string hBusy = feedAndRun("home 1\ndeg 1 45\nabort\n", 22, 1000);
        check(hBusy.find("!! Busy homing") != std::string::npos,
              "Motion commands during active homing are guarded ('!! Busy homing')");
    }

    // 8. Sleep & Wake callbacks actually power down/up steppers & gripper servo
    {
        feedAndRun("sleep\n", 6);
        bool anyEnabled = false;
        for (int i = 0; i < NUM_AXES; i++) {
            if (globalController->getAxis(i)->isEnabled()) anyEnabled = true;
        }
        check(!anyEnabled && !gripper.isAttached(),
              "'sleep' disables all stepper drivers and detaches gripper servo");
        feedAndRun("wake\n", 5);
        bool allEnabled = true;
        for (int i = 0; i < NUM_AXES; i++) {
            if (!globalController->getAxis(i)->isEnabled()) allEnabled = false;
        }
        check(allEnabled && gripper.isAttached(),
              "'wake' re-enables all stepper drivers and re-attaches gripper servo");
    }

    // 9. Board-side NVM persistence across warm DTR reset (mid-motion exact step retention!)
    {
        for (int i = 0; i < NUM_AXES; i++) {
            globalController->getAxis(i)->restoreState(0, true);
        }
        globalController->syncAllHomed();
        feedAndRun("moveall 25 30 20 -15 40\ngrip 95\nprofile fast\n", 45, 50000);
        feedAndRun("savepos 3\nsavestate\n", 20, 4000);
        // Settle + drain non-blocking EEPROM commit
        for (int k = 0; k < 120; k++) {
            loop();
            tickSim(200); // 10 ms per iteration
        }
        check(stateStore.commitSequence() >= 1 && !stateStore.isWriting(),
              "StateStore commits homed pose to EEPROM non-blockingly after settle");

        // Start a new move and interrupt it mid-flight with a USB DTR reset (setup())
        feedAndRun("deg 1 -35\n", 10, 800); // ~40 ms into motion
        loop(); // refreshes 10ms live .noinit RAM vault
        long midSteps[NUM_AXES];
        for (int i = 0; i < NUM_AXES; i++) {
            midSteps[i] = globalController->getAxis(i)->getCurrentPosition();
        }
        std::string warmBoot;
        {
            CaptureStdout cap;
            setup(); // Simulates USB unplug/replug DTR reset while 12V/SRAM stayed alive
            warmBoot = cap.finish();
        }
        bool exactMatch = true;
        for (int i = 0; i < NUM_AXES; i++) {
            if (globalController->getAxis(i)->getCurrentPosition() != midSteps[i] ||
                !globalController->getAxis(i)->isHomed() ||
                !globalController->getAxis(i)->isEnabled()) {
                exactMatch = false;
            }
        }
        check(warmBoot.find(">> NVM: restored (RAM, homed=5/5)") != std::string::npos &&
              warmBoot.find(">> System ready!") != std::string::npos &&
              globalController->allHomed() && exactMatch,
              "Warm USB DTR reset restores homed=5/5 & exact mid-motion step counts from .noinit RAM without re-homing");

        // Verify commands that require allHomed() ('demo') execute immediately without re-homing!
        std::string demoOut = feedAndRun("demo\nstopdemo\n", 14, 1000);
        check(demoOut.find(">> Starting demo") != std::string::npos &&
              demoOut.find("Not all axes are homed") == std::string::npos,
              "After USB reconnect, 'demo' works immediately without re-homing");
    }

    // 10. Cold power-loss USB disconnect (.noinit SRAM wiped -> EEPROM journal + savepos restore)
    {
        feedAndRun("moveall -20 45 15 30 -25\ngrip 120\n", 34, 60000);
        // Advance >350ms idle settle + drain byte-by-byte EEPROM state machine
        for (int k = 0; k < 150; k++) {
            loop();
            tickSim(200); // 10 ms per step
        }
        long savedSteps[NUM_AXES];
        for (int i = 0; i < NUM_AXES; i++) {
            savedSteps[i] = globalController->getAxis(i)->getCurrentPosition();
        }

        // Wipe .noinit SRAM completely to simulate full power loss!
        sim_nvm_corrupt_ram();
        std::string coldBoot;
        {
            CaptureStdout cap;
            setup();
            coldBoot = cap.finish();
        }
        bool eepMatch = true;
        for (int i = 0; i < NUM_AXES; i++) {
            if (globalController->getAxis(i)->getCurrentPosition() != savedSteps[i] ||
                !globalController->getAxis(i)->isHomed()) {
                eepMatch = false;
            }
        }
        check(coldBoot.find(">> NVM: restored (EEPROM, homed=5/5)") != std::string::npos &&
              eepMatch && std::fabs(gripper.getCurrentDegrees() - 120.0f) < 0.2f,
              "Cold power-loss reset restores exact 5-axis steps, homed=5/5, and gripper=120° from EEPROM");

        std::string profOut = feedAndRun("profile\n", 8, 200);
        check(profOut.find("FAST") != std::string::npos,
              "Cold power-loss reset restores speed profile (FAST) from EEPROM");

        std::string loadOut = feedAndRun("loadpos 3\n", 10, 60000);
        for (int k = 0; k < 150; k++) {
            loop();
            tickSim(200);
        }
        check(loadOut.find(">> Loaded position from slot 3") != std::string::npos &&
              std::fabs(axisDeg(0) - 25.0f) < 0.3f &&
              std::fabs(axisDeg(4) - 40.0f) < 0.3f,
              "PositionStore ('savepos 3' / 'loadpos 3') persists across full power loss in EEPROM");
    }

    // 11. Torn-write immunity: corrupting newest EEPROM slot falls back to previous valid slot
    {
        feedAndRun("deg 1 50\n", 9, 50000);
        for (int k = 0; k < 150; k++) {
            loop();
            tickSim(200);
        }
        uint32_t newestSeq = stateStore.commitSequence();
        uint8_t newestSlot = sim_nvm_last_slot();
        check(newestSeq >= 2, "Wear-leveled ring journal advanced sequence across multiple saves");

        // Corrupt a payload byte inside newestSlot to simulate power cut mid-EEPROM-write
        uint16_t corruptAddr = (uint16_t)(NVM_STATE_BASE_ADDR + (uint16_t)newestSlot * sizeof(PersistentArmRecord) + 12);
        sim_eeprom[corruptAddr] ^= 0xFF;
        sim_nvm_corrupt_ram();

        std::string fallbackBoot;
        {
            CaptureStdout cap;
            setup();
            fallbackBoot = cap.finish();
        }
        bool ok11 = fallbackBoot.find(">> NVM: restored (EEPROM, homed=5/5)") != std::string::npos &&
                    stateStore.commitSequence() == newestSeq - 1 &&
                    std::fabs(axisDeg(0) - 25.0f) < 0.3f;
        if (!ok11) {
            fprintf(stderr, "    [diag11] newestSeq=%u gotSeq=%u deg0=%.2f slot=%u\n",
                    (unsigned)newestSeq, (unsigned)stateStore.commitSequence(), axisDeg(0), (unsigned)newestSlot);
        }
        check(ok11,
              "Torn EEPROM write is rejected by CRC-16 and seamlessly falls back to previous valid ring slot");
    }

    // 12. 'clearstate' wipes both .noinit RAM and EEPROM so next boot requires homing
    {
        std::string clrOut = feedAndRun("clearstate\n", 11, 400);
        check(clrOut.find(">> NVM: saved state cleared") != std::string::npos &&
              !globalController->allHomed(),
              "'clearstate' clears homed flags and invalidates NVM storage");
        std::string freshBoot;
        {
            CaptureStdout cap;
            setup();
            freshBoot = cap.finish();
        }
        check(freshBoot.find(">> NVM: restored") == std::string::npos &&
              !globalController->allHomed(),
              "Boot after 'clearstate' starts unhomed (INIT) as expected");
    }

    // A DTR reset just after a new home must not resurrect the old RAM mask.
    {
        for (int i = 0; i < NUM_AXES; i++) globalController->getAxis(i)->restoreState(0, true);
        globalController->syncAllHomed();
        feedAndRun("savestate\n", 10, 0);
        feedAndRun("home\n", 5, 0); // no 10ms sampling interval has elapsed
        std::string boot;
        { CaptureStdout cap; setup(); boot = cap.finish(); }
        check(boot.find(">> NVM: restored") == std::string::npos && !globalController->allHomed(),
              "Immediate reset during re-homing does not resurrect stale homed RAM state");
    }

    // FOLLOW serial contract: strict finite parsing, CRC, guards and STOP.
    {
        Axis* a = globalController->getAxis(0);
        std::string rejected = feedAndRun("follow 1 20\n", 12, 0);
        check(rejected.find("requires a homed") != std::string::npos && !a->isFollowing(),
              "FOLLOW rejects unhomed joint through serial handler");
        a->restoreState(0, true);
        const char* invalid[] = {"follow 0 20\n", "follow 6 20\n", "follow 1 nan\n", "follow 1 inf\n",
                                 "follow 1 20junk\n", "follow 1 999\n", "follow 1 20 30\n", "follow 1.5 20\n"};
        bool invalidRejected = true;
        for (const char* cmd : invalid) {
            feedAndRun(cmd, strlen(cmd), 0);
            if (a->isFollowing() || a->getTargetPosition() != 0) invalidRejected = false;
        }
        check(invalidRejected, "FOLLOW rejects invalid axis, nonfinite, out-of-range and trailing tokens");
        std::string framed = frameCmd("follow 1 25");
        std::string accepted = feedAndRun(framed.c_str(), framed.size(), 200);
        check(accepted.find("CRC_ERR") == std::string::npos && a->isFollowing() &&
              labs(a->getTargetPosition() - lroundf(25.0f * a->getStepsPerDegree())) <= 1,
              "CRC-framed FOLLOW sets latest target without old ramp command");
        feedAndRun("follow 1 110\n", 13, 0);
        check(a->getTargetPosition() == a->getSoftMax(), "FOLLOW accepts degree endpoint without one-step rounding overflow");
        feedAndRun("stop\n", 5, 200);
        check(!a->isFollowing(), "Serial STOP cancels FOLLOW mode");
        feedAndRun("estop\n", 6, 0);
        feedAndRun("follow 1 30\n", 12, 0);
        check(!a->isFollowing(), "Serial E-STOP blocks FOLLOW target");
        feedAndRun("reset\n", 6, 0);
    }

    fprintf(stderr, "\n#  نتیجه: %d PASS / %d FAIL\n", g_pass, g_fail);
    return g_fail == 0 ? 0 : 1;
}

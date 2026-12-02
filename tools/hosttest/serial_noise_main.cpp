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
#include <cstdio>
#include <cstring>
#include <cmath>
#include <string>
#include <unistd.h>

extern uint64_t sim_micros;
extern Gripper gripper;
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
    fprintf(stderr, "=== Firmware v1.0.44 Serial Noise, CRC-8, ACK, Sleep & Safety Tests ===\n");

    std::string bootOut;
    {
        CaptureStdout cap;
        setup();
        bootOut = cap.finish();
    }
    check(bootOut.find("AXIS-5 Firmware v1.0.44") != std::string::npos,
          "Boot banner reports v1.0.44");
    check(bootOut.find("Caps: CRC8,ACK,POS,GRIP") != std::string::npos,
          "Boot banner advertises Caps: CRC8,ACK,POS,GRIP");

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

    fprintf(stderr, "\n#  نتیجه: %d PASS / %d FAIL\n", g_pass, g_fail);
    return g_fail == 0 ? 0 : 1;
}

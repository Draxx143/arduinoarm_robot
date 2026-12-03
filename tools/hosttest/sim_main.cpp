// =====================================================================
//  شبیه‌ساز رفتاری فریم‌ور روی host.
//  کد واقعی Axis/MotorController اجرا می‌شود؛ تیک تایمر 20kHz مجازی است
//  و استپ‌ها مستقل از کد فریم‌ور، از روی پین STEP شمرده می‌شوند.
//
//  تمرکز این فایل: اولویت هومینگ (J1 -> J5)، بک‌آف اجباری و تأیید
//  آزاد شدن endstop، به‌علاوه‌ی صحت پروفایل سرعت/زمان‌بندی حرکت.
// =====================================================================
// اوررایدهای کالیبراسیون پنجه (فقط باینری sim) — پیش از هر هدر فریم‌ور.
// (همان هدر با -include به کامپایل Gripper.cpp هم تزریق می‌شود؛ توضیح کامل
// داخل خود grip_test_config.h است.)
#include "grip_test_config.h"
#include "Arduino.h"
#include "MotorController.h"
#include "Gripper.h"
#include "SpeedProfile.h"
#include "IK.h"
#include <math.h>

static const uint8_t STEP_PIN[NUM_AXES] = {
    AXIS_X_STEP_PIN, AXIS_Y_STEP_PIN, AXIS_Z_STEP_PIN,
    AXIS_A_STEP_PIN, AXIS_B_STEP_PIN
};
static const uint8_t ENDSTOP_PIN[NUM_AXES] = {
    AXIS_X_ENDSTOP_PIN, AXIS_Y_ENDSTOP_PIN, AXIS_Z_ENDSTOP_PIN,
    AXIS_A_ENDSTOP_PIN, AXIS_B_ENDSTOP_PIN
};
static const int32_t AXIS_BACKOFF[NUM_AXES] = {
    AXIS_X_BACKOFF, AXIS_Y_BACKOFF, AXIS_Z_BACKOFF, AXIS_A_BACKOFF, AXIS_B_BACKOFF
};

static const uint64_t TICK_US = 1000000ULL / STEP_TICK_FREQ;

// ================= اندازه‌گیری مستقل =================
static uint64_t g_steps[NUM_AXES];          // کل استپ‌های صادرشده
static uint64_t g_backoffSteps[NUM_AXES];   // استپ‌های فاز بک‌آف
static uint64_t g_searchSteps[NUM_AXES];    // استپ‌های فاز جست‌وجو
static uint64_t g_firstStepTick[NUM_AXES];  // اولین استپ هر محور (شماره تیک)
static uint64_t g_tick;                     // شماره‌ی تیک مجازی
static uint64_t g_pulseWithoutPin;          // tick() گفت استپ ولی پین بالا نرفت!

// مدل فیزیکی endstop: موقعیت (در دستگاه مختصات قبل از هوم) که سوئیچ در آن
// فشرده می‌شود. هارنس بعد از هر تیک پین را بر اساس موقعیت محور ست می‌کند.
static int32_t g_switchAt[NUM_AXES];
static bool    g_switchStuck[NUM_AXES];      // سوئیچ خراب: همیشه فشرده
static bool    g_switchBroken[NUM_AXES];     // سوئیچ خراب: هیچ‌وقت فشرده نمی‌شود
static bool    g_emulateEndstops = true;

static void resetCounters() {
    for (int i = 0; i < NUM_AXES; i++) {
        g_steps[i] = g_backoffSteps[i] = g_searchSteps[i] = 0;
        g_firstStepTick[i] = 0;
    }
    g_pulseWithoutPin = 0;
}

static void updateEndstopModel() {
    if (!g_emulateEndstops) return;
    for (int i = 0; i < NUM_AXES; i++) {
        if (g_switchBroken[i]) { sim_set_input(ENDSTOP_PIN[i], true); continue; }
        if (g_switchStuck[i])  { sim_set_input(ENDSTOP_PIN[i], false); continue; }
        int32_t pos = globalController->getAxis(i)->getCurrentPosition();
        // سوئیچ در g_switchAt فشرده می‌شود (حرکت هوم به سمت منفی است)
        bool pressed = (pos <= g_switchAt[i]);
        sim_set_input(ENDSTOP_PIN[i], !pressed);
    }
}

// یک تیک ISR — دقیقاً کاری که MotorController::update() با محورها می‌کند،
// ولی با شمارش مستقل استپ‌ها از روی پین STEP.
static void isr_tick() {
    g_tick++;
    for (int i = 0; i < NUM_AXES; i++) {
        Axis* a = globalController->getAxis(i);
        if (a->tick()) {
            // بررسی مستقل: پین STEP باید همین حالا بالا رفته باشد
            if (sim_read_output(STEP_PIN[i])) {
                g_steps[i]++;
                if (g_firstStepTick[i] == 0) g_firstStepTick[i] = g_tick;
                uint8_t st = a->homeState();
                if (st == HOME_BACKOFF) g_backoffSteps[i]++;
                else if (st == HOME_SEARCH || st == HOME_RELEASE) g_searchSteps[i]++;
            } else {
                g_pulseWithoutPin++;
            }
            a->endPulse();
        }
    }
    updateEndstopModel();
    sim_micros += TICK_US;
    // Foreground controller, not ISR: native harness advances it every 1ms.
    if (g_tick % (STEP_TICK_FREQ / 1000) == 0) {
        for (int i = 0; i < NUM_AXES; i++) {
            globalController->getAxis(i)->superviseFollow();
            globalController->getAxis(i)->updateFollow();
        }
    }
}

static void runTicks(uint64_t n) { for (uint64_t i = 0; i < n; i++) isr_tick(); }

// اجرای حلقه‌ی اصلی (همان کاری که loop() می‌کند) همراه با تیک‌ها
static void runFor(double seconds) {
    uint64_t n = (uint64_t)(seconds * (double)STEP_TICK_FREQ);
    for (uint64_t i = 0; i < n; i++) {
        isr_tick();
        if ((i % (STEP_TICK_FREQ / 100)) == 0) globalController->processHoming();
    }
    globalController->processHoming();
}

static double elapsed() { return (double)g_tick / (double)STEP_TICK_FREQ; }

// ================= ابزار گزارش =================
static int g_pass = 0, g_fail = 0;
static void check(bool ok, const char* what) {
    if (ok) { g_pass++; printf("   [PASS] %s\n", what); }
    else    { g_fail++; printf("   [FAIL] %s\n", what); }
}
static void header(const char* t) {
    printf("\n================ %s ================\n", t);
}

// شروع fresh: همه‌چیز ریست
static void freshStart() {
    sim_reset_pins();
    sim_micros = 0;
    g_tick = 0;
    resetCounters();
    for (int i = 0; i < NUM_AXES; i++) {
        g_switchStuck[i] = false;
        g_switchBroken[i] = false;
        g_switchAt[i] = -2000 - 300 * i;   // هر سوئیچ در فاصله‌ی متفاوت
    }
    g_emulateEndstops = true;

    MotorController* mc = new MotorController();
    mc->init();
    mc->enableAllMotors();
    mc->clearEmergencyStop();
    // همه‌ی endstop ها آزاد
    for (int i = 0; i < NUM_AXES; i++) sim_set_input(ENDSTOP_PIN[i], true);
    runTicks(200);
    resetCounters();
}

// ترتیبی که محورها هوم شدن را تمام کردند
static int      g_doneOrder[NUM_AXES];
static int      g_doneCount = 0;
static double   g_doneTime[NUM_AXES];
static bool     g_wasHomed[NUM_AXES];

static void watchHomingOrder() {
    for (int i = 0; i < NUM_AXES; i++) {
        bool h = globalController->getAxis(i)->isHomed();
        if (h && !g_wasHomed[i]) {
            g_wasHomed[i] = true;
            if (g_doneCount < NUM_AXES) {
                g_doneOrder[g_doneCount] = i;
                g_doneTime[g_doneCount] = elapsed();
                g_doneCount++;
            }
        }
        if (!h) g_wasHomed[i] = false;
    }
}

// هومینگ کامل با ثبت ترتیب
static void runHomingWithOrder(double maxSeconds = 200.0) {
    g_doneCount = 0;
    for (int i = 0; i < NUM_AXES; i++) g_wasHomed[i] = false;
    globalController->smartHoming();
    uint64_t n = (uint64_t)(maxSeconds * (double)STEP_TICK_FREQ);
    for (uint64_t i = 0; i < n; i++) {
        isr_tick();
        if ((i % (STEP_TICK_FREQ / 100)) == 0) {
            globalController->processHoming();
            watchHomingOrder();
        }
        // تا وقتی خودِ توالی هومینگ بسته نشده بیرون نرو: بعد از اینکه
        // آخرین جوینت «هوم‌شده» علامت خورد، هنوز فاز آفستِ نقطه‌ی صفر
        // (برای J5 = ۹۰ درجه جلو رفتن و صفر شدن) در جریان است. اگر اینجا
        // با g_doneCount بیرون برویم، هومینگ بعدی روی _homingInProgress=true
        // می‌خورد و بی‌صدا رد می‌شود.
        if (g_doneCount >= NUM_AXES && !globalController->isHoming()) break;
        if (!globalController->isHoming() && i > 1000) break;
    }
    globalController->processHoming();
    watchHomingOrder();
}

// =====================================================================
int main() {
    printf("################################################################\n");
    printf("#  شبیه‌ساز فریم‌ور — اولویت هومینگ + بک‌آف اجباری + حرکت\n");
    printf("#  تیک مجازی: %u Hz   (%llu us)\n", (unsigned)STEP_TICK_FREQ, (unsigned long long)TICK_US);
    printf("################################################################\n");

    // ------------------------------------------------------------------
    header("تست ۱: ترتیب اولویت هومینگ = جوینت ۱، ۲، ۳، ۴، ۵");
    // ------------------------------------------------------------------
    freshStart();
    printf("   ترتیب پیکربندی‌شده: ");
    globalController->printHomingOrder();

    runHomingWithOrder();

    printf("   ترتیب واقعی تمام شدن هومینگ: ");
    for (int i = 0; i < g_doneCount; i++) {
        if (i) printf(" -> ");
        printf("J%d(%.1fs)", g_doneOrder[i] + 1, g_doneTime[i]);
    }
    printf("\n   زمان کل: %.2f ثانیه\n", elapsed());

    check(g_doneCount == NUM_AXES, "هر ۵ جوینت هوم شدند");
    bool orderOK = (g_doneCount == NUM_AXES);
    for (int i = 0; i < g_doneCount && orderOK; i++) if (g_doneOrder[i] != i) orderOK = false;
    check(orderOK, "ترتیب دقیقاً J1 -> J2 -> J3 -> J4 -> J5 است");

    // ترتیب شروع: اولین استپ هر محور باید به همان ترتیب باشد
    bool startOrderOK = true;
    for (int i = 1; i < NUM_AXES; i++) {
        if (g_firstStepTick[i] != 0 && g_firstStepTick[i] < g_firstStepTick[i-1]) startOrderOK = false;
    }
    printf("   اولین استپ هر محور در تیک: ");
    for (int i = 0; i < NUM_AXES; i++) printf("J%d=%llu ", i + 1, (unsigned long long)g_firstStepTick[i]);
    printf("\n");
    check(startOrderOK, "محورها به‌ترتیب اولویت شروع به حرکت کردند (نه هم‌زمان)");

    // ------------------------------------------------------------------
    header("تست ۲: بک‌آف اجباری برای هر محور + تأیید آزاد شدن endstop");
    // ------------------------------------------------------------------
    bool allBackoff = true, allVerified = true, enoughSteps = true;
    for (int i = 0; i < NUM_AXES; i++) {
        Axis* a = globalController->getAxis(i);
        printf("   J%d: استپ جست‌وجو=%llu  استپ بک‌آف=%llu  (حداقل لازم=%d)  "
               "backoffDone=%d  endstop آزاد=%d  موقعیت=%d\n",
               i + 1,
               (unsigned long long)g_searchSteps[i],
               (unsigned long long)g_backoffSteps[i],
               (int)abs(AXIS_BACKOFF[i]),
               (int)a->backoffDone(),
               (int)!a->endstopPressed(),
               (int)a->getCurrentPosition());
        if (g_backoffSteps[i] == 0) allBackoff = false;
        if (!a->backoffDone()) allVerified = false;
        if ((int32_t)g_backoffSteps[i] < abs(AXIS_BACKOFF[i])) enoughSteps = false;
    }
    check(allBackoff,   "هیچ محوری بدون بک‌آف صفر نشد");
    check(enoughSteps,  "بک‌آف هر محور حداقل به اندازه‌ی BACKOFF پیکربندی‌شده بود");
    check(allVerified,  "آزاد شدن endstop بعد از بک‌آف برای همه تأیید شد");

    bool endsReleased = true;
    for (int i = 0; i < NUM_AXES; i++)
        if (globalController->getAxis(i)->endstopPressed()) endsReleased = false;
    check(endsReleased, "در پایان هومینگ هیچ endstop ای فشرده نیست");

    bool posZero = true;
    for (int i = 0; i < NUM_AXES; i++)
        if (globalController->getAxis(i)->getCurrentPosition() != 0) posZero = false;
    check(posZero, "موقعیت همه‌ی محورها صفر شد");
    check(g_pulseWithoutPin == 0, "هر پالسی که tick() اعلام کرد واقعاً روی پین STEP رفت");

    // ------------------------------------------------------------------
    header("تست ۳: سوئیچ چسبیده حین بک‌آف -> هومینگ باید خطا بدهد");
    // ------------------------------------------------------------------
    freshStart();
    for (int i = 0; i < NUM_AXES; i++) g_switchStuck[i] = true;   // همیشه فشرده
    g_emulateEndstops = true;
    globalController->smartHoming();
    runFor(30.0);

    Axis* a0 = globalController->getAxis(0);
    printf("   J1: homed=%d  failed=%d  faultCode=%d (باید %d=BACKOFF_STUCK باشد)\n",
           (int)a0->isHomed(), (int)a0->homingFailed(),
           (int)a0->homingFaultCode(), (int)HOME_FAULT_BACKOFF_STUCK);
    check(a0->homingFailed(), "هومینگ با سوئیچ چسبیده شکست خورد (بی‌سروصدا صفر نشد)");
    check(!a0->isHomed(), "محور «هوم‌شده» علامت نخورد");
    check(!a0->backoffDone(), "بک‌آف تأیید‌شده ثبت نشد");
    check(a0->homingFaultCode() == HOME_FAULT_BACKOFF_STUCK, "کد خطا = BACKOFF_STUCK");
    check(!globalController->isHoming(), "توالی هومینگ متوقف شد (بی‌نهایت ادامه نیافت)");

    // ------------------------------------------------------------------
    header("تست ۴: endstop قطع/پیدا نشد -> NOT_FOUND");
    // ------------------------------------------------------------------
    freshStart();
    for (int i = 0; i < NUM_AXES; i++) g_switchBroken[i] = true;  // هیچ‌وقت فشرده نمی‌شود
    globalController->smartHoming();
    runFor(120.0);
    Axis* b0 = globalController->getAxis(0);
    printf("   J1: failed=%d faultCode=%d (باید %d=NOT_FOUND)  استپ جست‌وجو=%llu\n",
           (int)b0->homingFailed(), (int)b0->homingFaultCode(),
           (int)HOME_FAULT_NOT_FOUND, (unsigned long long)g_searchSteps[0]);
    check(b0->homingFailed(), "هومینگ با endstop خراب شکست خورد");
    check(b0->homingFaultCode() == HOME_FAULT_NOT_FOUND, "کد خطا = NOT_FOUND");
    check(!b0->isHomed(), "محور هوم‌شده علامت نخورد");

    // ------------------------------------------------------------------
    header("تست ۵: home دوباره روی محورهای قبلاً هوم‌شده (هومینگ اجباری)");
    // ------------------------------------------------------------------
    freshStart();
    runHomingWithOrder();
    double t1 = elapsed();
    check(g_doneCount == NUM_AXES, "هومینگ اول کامل شد");

    // بار دوم: باید دوباره همه از اول و به همان ترتیب هوم شوند
    resetCounters();
    runHomingWithOrder();
    printf("   هومینگ دوم: %d جوینت، %.2f ثانیه، ترتیب: ", g_doneCount, elapsed() - t1);
    for (int i = 0; i < g_doneCount; i++) printf("J%d ", g_doneOrder[i] + 1);
    printf("\n");
    check(g_doneCount == NUM_AXES, "home دوباره همه‌ی جوینت‌ها را هوم کرد (رد نکرد)");
    bool order2 = (g_doneCount == NUM_AXES);
    for (int i = 0; i < g_doneCount && order2; i++) if (g_doneOrder[i] != i) order2 = false;
    check(order2, "ترتیب در هومینگ دوم هم J1 -> J5 بود");
    bool bo2 = true;
    for (int i = 0; i < NUM_AXES; i++) if (g_backoffSteps[i] == 0) bo2 = false;
    check(bo2, "در هومینگ دوم هم بک‌آف برای همه انجام شد");

    // ------------------------------------------------------------------
    header("تست ۶: تغییر ترتیب در زمان اجرا (homeorder 3 2 1 4 5)");
    // ------------------------------------------------------------------
    freshStart();
    uint8_t custom[NUM_AXES] = {2, 1, 0, 3, 4};
    bool accepted = globalController->setHomingOrder(custom, NUM_AXES);
    check(accepted, "ترتیب سفارشی پذیرفته شد");
    printf("   ترتیب جدید: ");
    globalController->printHomingOrder();

    runHomingWithOrder();
    printf("   ترتیب واقعی: ");
    for (int i = 0; i < g_doneCount; i++) printf("J%d ", g_doneOrder[i] + 1);
    printf("\n");
    bool orderCustom = (g_doneCount == NUM_AXES);
    const uint8_t* ord = globalController->getHomingOrder();
    for (int i = 0; i < g_doneCount && orderCustom; i++)
        if (g_doneOrder[i] != ord[i]) orderCustom = false;
    check(orderCustom, "ترتیب اجرا مطابق ترتیب تنظیم‌شده بود (J3 -> J2 -> J1 -> J4 -> J5)");

    // ترتیب نامعتبر باید رد شود
    uint8_t bad1[NUM_AXES] = {0, 0, 1, 2, 3};        // تکراری
    uint8_t bad2[NUM_AXES] = {0, 1, 2, 3, 9};        // خارج از محدوده
    check(!globalController->setHomingOrder(bad1, NUM_AXES), "ترتیب با جوینت تکراری رد شد");
    check(!globalController->setHomingOrder(bad2, NUM_AXES), "ترتیب با جوینت نامعتبر رد شد");
    check(globalController->getHomingOrder()[0] == 2, "ترتیب معتبر قبلی دست‌نخورده ماند");

    // ------------------------------------------------------------------
    header("تست ۷: هوم وقتی endstop از قبل فشرده است (آزادسازی خودکار)");
    // ------------------------------------------------------------------
    freshStart();
    // محور 1 را جایی می‌گذاریم که سوئیچش فشرده باشد
    for (int i = 0; i < NUM_AXES; i++) g_switchAt[i] = 0;   // سوئیچ دقیقاً در موقعیت ۰
    updateEndstopModel();
    bool anyPressed = globalController->getAxis(0)->endstopPressed();
    printf("   قبل از هوم: endstop J1 فشرده=%d\n", (int)anyPressed);
    runHomingWithOrder();
    check(g_doneCount == NUM_AXES, "با endstop فشرده هم هومینگ کامل شد");
    bool allbo = true;
    for (int i = 0; i < NUM_AXES; i++) if (!globalController->getAxis(i)->backoffDone()) allbo = false;
    check(allbo, "بک‌آف برای همه تأیید شد");

    // ------------------------------------------------------------------
    header("تست ۸: دقت پروفایل حرکت (ذوزنقه‌ای بلند)");
    // ------------------------------------------------------------------
    freshStart();
    for (int i = 0; i < NUM_AXES; i++) g_switchAt[i] = -2000 - 300 * i;
    runHomingWithOrder();

    Axis* ax = globalController->getAxis(0);
    const int32_t TARGET = 4888;
    double t0 = elapsed();
    ax->moveTo(TARGET);
    uint64_t peak = 0;
    while (ax->isMoving() && (elapsed() - t0) < 30.0) {
        isr_tick();
        uint32_t sp = ax->getCurrentSpeed();
        if (sp > peak) peak = sp;
    }
    double dt = elapsed() - t0;
    // تئوری مطابق پروفایل واقعی فریم‌ور: رمپ‌ها تا RAMP_MIN_SPEED پایین
    // می‌آیند (نه تا صفر)، و در فاز کروز سرعت به STEP_TICK_FREQ / ceil(STEP_TICK_FREQ / v)
    // گسسته می‌شود (مشابه تست ۹).
    double v    = (double)ax->getMaxSpeed();
    uint32_t cTicks = (uint32_t)ceil((double)STEP_TICK_FREQ / v);
    double vcruise  = (double)STEP_TICK_FREQ / (double)cTicks;
    double acc  = (double)ax->getAcceleration();
    double vmin = (double)RAMP_MIN_SPEED;
    double rampSteps = (v * v - vmin * vmin) / (2.0 * acc);
    // Integrate independently quantized analytic ramp speeds, rather than
    // comparing a discrete timer ramp with an unquantized continuous ramp.
    // The latter is already >2% wrong at 10 kHz even for a correct profile.
    double rampTicks = 0;
    for (uint32_t st = 0; st < (uint32_t)rampSteps; st++) {
        double speed = sqrt(vmin * vmin + 2.0 * acc * st);
        uint32_t sp = (uint32_t)(speed + 0.5);
        uint32_t iv = STEP_TICK_FREQ / sp;
        uint32_t rem = STEP_TICK_FREQ % sp;
        if (rem && (iv < 8 || rem * 2 >= sp)) iv++;
        if (iv < cTicks) iv = cTicks;
        rampTicks += iv;
    }
    double theory = ((double)TARGET - 2.0 * (uint32_t)rampSteps) / vcruise
                    + 2.0 * rampTicks / STEP_TICK_FREQ;
    printf("   مسافت=%d  زمان=%.3f s  تئوری=%.3f s  خطا=%.1f%%  اوج سرعت=%llu (MAX=%u, قابل‌دستیابی=%.0f)  رمپ=%d استپ\n",
           (int)TARGET, dt, theory, 100.0 * fabs(dt - theory) / theory,
           (unsigned long long)peak, (unsigned)ax->getMaxSpeed(), vcruise, (int)rampSteps);
    check(ax->getCurrentPosition() == TARGET, "دقیقاً به هدف رسید");
    check(fabs(dt - theory) / theory < 0.02, "زمان حرکت با تئوری زیر ۲٪ اختلاف دارد");
    check(peak >= (uint64_t)(vcruise * 0.98) && peak <= (uint64_t)v,
          "به سرعت بیشینه‌ی قابل‌دستیابی رسید (بدون عبور از سقف)");

    // ------------------------------------------------------------------
    header("تست ۹: سقف سرعت — MAX_SPEED واقعاً اعمال می‌شود");
    // ------------------------------------------------------------------
    freshStart();
    for (int i = 0; i < NUM_AXES; i++) g_switchAt[i] = -2000 - 300 * i;
    runHomingWithOrder();
    Axis* ax2 = globalController->getAxis(0);
    const uint32_t SPEEDS[] = {1000, 2000, 4000, 8000};
    for (int k = 0; k < 4; k++) {
        globalController->setAxisSpeed(0, SPEEDS[k]);
        globalController->setAxisAcceleration(0, SPEEDS[k] * 2);
        int32_t from = (k % 2) ? 1999 : 0, to = (k % 2) ? 0 : 1999;
        double s0 = elapsed();
        ax2->moveTo(to);
        uint64_t pk = 0;
        while (ax2->isMoving() && (elapsed() - s0) < 30.0) {
            isr_tick();
            uint32_t sp = ax2->getCurrentSpeed();
            if (sp > pk) pk = sp;
        }
        (void)from;
        // اوج قابل دستیابی: برای مسیر کوتاه، پروفایل مثلثی است و هیچ‌وقت
        // به MAX_SPEED نمی‌رسد. ضمن اینکه تیک 20kHz سرعت را گسسته می‌کند:
        // تنها سرعت‌های 20000/t ممکن‌اند.
        double accd  = (double)(SPEEDS[k] * 2);
        double dist  = 1999.0;
        double ideal = (double)SPEEDS[k];
        double vtri  = sqrt(accd * dist);            // اوج مثلثی (تقریبی)
        if (vtri < ideal) ideal = vtri;
        uint32_t tt  = (uint32_t)ceil((double)STEP_TICK_FREQ / ideal);
        double achievable = (double)STEP_TICK_FREQ / (double)tt;

        printf("   MAX_SPEED=%5u ACCEL=%6u -> زمان=%.3f s  اوج=%llu steps/s"
               "  (ایده‌آل=%.0f  قابل‌دستیابی=%.0f)\n",
               (unsigned)SPEEDS[k], (unsigned)(SPEEDS[k] * 2), elapsed() - s0,
               (unsigned long long)pk, ideal, achievable);

        // ایمنی: هرگز سریع‌تر از سقف تنظیم‌شده نباشد
        check(pk <= (uint64_t)SPEEDS[k], "از سقف تنظیم‌شده سریع‌تر نرفت (ایمنی)");
        check(pk >= (uint64_t)(achievable * 0.97), "به سرعت قابل‌دستیابی رسید");
        check(ax2->getCurrentPosition() == to, "به هدف رسید");
    }

    // ------------------------------------------------------------------
    header("تست ۱۰: توقف اضطراری وسط حرکت");
    // ------------------------------------------------------------------
    globalController->clearEmergencyStop();
    Axis* ax3 = globalController->getAxis(0);
    int32_t estopTarget = ax3->getSoftMax() - 500;   // داخل محدوده‌ی مجاز
    ax3->moveTo(estopTarget);
    runTicks(4000);                      // کمی حرکت کند
    check(ax3->getCurrentPosition() != 0, "حرکت واقعاً شروع شد (وگرنه تست بی‌معنی است)");
    int32_t posAtEstop = ax3->getCurrentPosition();
    globalController->emergencyStop();
    runTicks(2000);
    printf("   موقعیت هنگام استپ=%d  بعد از ۰.۱ ثانیه=%d  estop=%d\n",
           (int)posAtEstop, (int)ax3->getCurrentPosition(),
           (int)globalController->emergencyStopActive());
    check(ax3->getCurrentPosition() == posAtEstop, "بلافاصله متوقف شد");
    check(!ax3->isMoving(), "حرکت متوقف علامت خورد");
    globalController->clearEmergencyStop();

    // ------------------------------------------------------------------
    header("تست ۱۱: soft limit — هدف خارج از محدوده رد می‌شود");
    // ------------------------------------------------------------------
    Axis* ax4 = globalController->getAxis(0);
    int32_t before = ax4->getCurrentPosition();
    ax4->moveTo(ax4->getSoftMax() + 5000);
    runTicks(1000);
    check(ax4->getCurrentPosition() == before, "حرکت خارج از محدوده رد شد");

    // ------------------------------------------------------------------
    header("تست ۱۲: retarget وسط حرکت (بدون ریست رمپ)");
    // ------------------------------------------------------------------
    freshStart();
    for (int i = 0; i < NUM_AXES; i++) g_switchAt[i] = -2000 - 300 * i;
    runHomingWithOrder();
    Axis* ax5 = globalController->getAxis(0);
    int32_t first  = ax5->getSoftMax() / 2;          // ~2444
    int32_t second = ax5->getSoftMax() - 200;        // ~4688
    ax5->moveTo(first);
    runTicks(STEP_TICK_FREQ / 2);        // 0.5 seconds, independent of timer frequency
    uint32_t spBefore = ax5->getCurrentSpeed();
    int32_t posAtRetarget = ax5->getCurrentPosition();
    ax5->moveTo(second);                 // تغییر هدف وسط حرکت
    runTicks(200);
    uint32_t spAfter = ax5->getCurrentSpeed();
    printf("   موقعیت هنگام retarget=%d  هدف اول=%d  هدف دوم=%d  سرعت قبل=%u بعد=%u\n",
           (int)posAtRetarget, (int)first, (int)second, (unsigned)spBefore, (unsigned)spAfter);
    check(posAtRetarget > 0 && posAtRetarget < first, "وسط حرکت بود (نه قبل و نه بعد از آن)");
    check(spAfter >= spBefore * 0.9, "سرعت حفظ شد (رمپ از نو شروع نشد)");
    while (ax5->isMoving() && elapsed() < 200.0) isr_tick();
    printf("   موقعیت نهایی=%d\n", (int)ax5->getCurrentPosition());
    check(ax5->getCurrentPosition() == second, "به هدف جدید رسید");

    // ------------------------------------------------------------------
    header("تست ۱۳: هومینگ وسط حرکت (حرکت قبلی تمیز متوقف می‌شود)");
    // ------------------------------------------------------------------
    freshStart();
    for (int i = 0; i < NUM_AXES; i++) g_switchAt[i] = -2000 - 300 * i;
    Axis* ax6 = globalController->getAxis(0);
    ax6->moveTo(3000);                   // داخل soft limit محور X (=4888)
    runTicks(2000);
    printf("   وسط حرکت (موقعیت=%d) دستور home داده می‌شود\n", (int)ax6->getCurrentPosition());
    runHomingWithOrder();
    check(g_doneCount == NUM_AXES, "هومینگ با وجود حرکت در جریان کامل شد");
    check(globalController->getAxis(0)->getCurrentPosition() == 0, "موقعیت J1 صفر شد");

    // ------------------------------------------------------------------
    header("تست ۱۴: پروفایل‌های سرعت (slow / normal / fast)");
    // ------------------------------------------------------------------
    freshStart();
    for (int i = 0; i < NUM_AXES; i++) g_switchAt[i] = -2000 - 300 * i;
    runHomingWithOrder();

    SpeedProfileManager spm;
    spm.attach(globalController);
    Axis* axp = globalController->getAxis(0);
    const SpeedProfile PROFS[3] = { PROFILE_SLOW, PROFILE_NORMAL, PROFILE_FAST };
    const char* NAMES[3] = { "slow", "normal", "fast" };
    double profTime[3] = {0, 0, 0};

    for (int k = 0; k < 3; k++) {
        spm.setProfile(PROFS[k]);
        int32_t from = (k % 2) ? 1999 : 0;
        int32_t to   = (k % 2) ? 0 : 1999;
        if (axp->getCurrentPosition() != from) {
            axp->moveTo(from);
            while (axp->isMoving() && elapsed() < 200.0) isr_tick();
        }
        double t0 = elapsed();
        axp->moveTo(to);
        uint64_t pk = 0;
        while (axp->isMoving() && elapsed() < 200.0) {
            isr_tick();
            uint32_t sp = axp->getCurrentSpeed();
            if (sp > pk) pk = sp;
        }
        profTime[k] = elapsed() - t0;
        printf("   profile %-7s -> MAX مؤثر=%5u steps/s  زمان=%.3f s  اوج=%llu\n",
               NAMES[k], (unsigned)axp->getMaxSpeed(), profTime[k],
               (unsigned long long)pk);
        check(pk <= (uint64_t)axp->getMaxSpeed(), "از سقف پروفایل سریع‌تر نرفت");
        check(axp->getCurrentPosition() == to, "به هدف رسید");
    }
    check(profTime[0] > profTime[1] && profTime[1] > profTime[2],
          "slow کندتر از normal و normal کندتر از fast است");

    // ------------------------------------------------------------------
    header("تست ۱۵: آفست نقطه‌ی صفر J5 — بعد از هوم ۹۰° جلو، همان‌جا صفر");
    // ------------------------------------------------------------------
    // Config.h: HOMING_ZERO_OFFSET_DEG = {0,0,0,0,90}
    // یعنی جوینت ۵ بعد از هومینگ ۹۰ درجه جلو می‌رود و آنجا نقطه‌ی صفرش
    // می‌شود؛ در نتیجه endstop دقیقاً در ۹۰- درجه می‌نشیند و دامنه‌ی مچ
    // قرینه است.
    {
        static const float ZOD[NUM_AXES] = HOMING_ZERO_OFFSET_DEG;
        freshStart();
        for (int i = 0; i < NUM_AXES; i++) g_switchAt[i] = -2000 - 300 * i;
        runHomingWithOrder();
        check(g_doneCount == NUM_AXES, "هومینگ کامل شد (۵ جوینت)");
        check(!globalController->isHoming(),
              "توالی هومینگ بعد از فاز آفست بسته شد");

        Axis* a5 = globalController->getAxis(4);
        float spd5 = a5->getStepsPerDegree();
        int32_t wantOff = (int32_t)(ZOD[4] * spd5 + 0.5f);
        uint64_t extra5 = g_steps[4] - g_searchSteps[4] - g_backoffSteps[4];
        printf("   J5: stepsPerDeg=%.2f  استپِ آفست=%llu  انتظار=%d\n",
               spd5, (unsigned long long)extra5, wantOff);
        check(a5->getCurrentPosition() == 0,
              "J5 بعد از آفست دقیقاً روی صفرِ جدید است");
        check((int32_t)extra5 == wantOff,
              "J5 واقعاً ۹۰ درجه جلو رفت (نه فقط شمارنده صفر شد)");

        bool othersClean = true;
        for (int i = 0; i < 4; i++) {
            uint64_t e = g_steps[i] - g_searchSteps[i] - g_backoffSteps[i];
            if (e != 0) { othersClean = false; printf("   محور %d: %llu استپ اضافی\n", i + 1, (unsigned long long)e); }
        }
        check(othersClean, "جوینت‌های ۱ تا ۴ آفست نگرفتند (فقط J5)");

        // ۹۰- درجه روی J5 باید دقیقاً همان نقطه‌ی endstopِ قدیمی باشد
        a5->moveTo(-wantOff);
        runFor(8.0);
        printf("   J5 بعد از حرکت به ۹۰- درجه: %d استپ\n", (int)a5->getCurrentPosition());
        check(a5->getCurrentPosition() == -wantOff,
              "۹۰- درجه = نقطه‌ی endstop قبلی (صفرِ جدید ۹۰° جلوتر است)");
        check(!a5->homingFailed(), "آفست صفر باعث خطای هومینگ نشد");
    }

    // ------------------------------------------------------------------
    header("تست ۱۶: home 5 (تک‌محوری) هم آفست صفر می‌گیرد");
    // ------------------------------------------------------------------
    {
        static const float ZOD[NUM_AXES] = HOMING_ZERO_OFFSET_DEG;
        freshStart();
        for (int i = 0; i < NUM_AXES; i++) g_switchAt[i] = -2000 - 300 * i;
        resetCounters();
        globalController->smartHomingAxis(4);
        runFor(90.0);
        Axis* a5 = globalController->getAxis(4);
        int32_t wantOff = (int32_t)(ZOD[4] * a5->getStepsPerDegree() + 0.5f);
        uint64_t extra5 = g_steps[4] - g_searchSteps[4] - g_backoffSteps[4];
        printf("   home 5: استپِ آفست=%llu  انتظار=%d  موقعیت=%d\n",
               (unsigned long long)extra5, wantOff, (int)a5->getCurrentPosition());
        check(!globalController->isHoming(), "هوم تک‌محوری J5 تمام شد");
        check(a5->isHomed(), "J5 هوم‌شده علامت خورد");
        check(a5->getCurrentPosition() == 0, "home 5 هم روی صفرِ جدید نشست");
        check((int32_t)extra5 == wantOff, "home 5 هم ۹۰ درجه جلو رفت");
    }

    // ------------------------------------------------------------------
    header("تست ۱۷: IK/FK — بدون nan و یک مدل واحد با GUI");
    // ------------------------------------------------------------------
    {
        // GUI (Kin.ik) ساعد مؤثر را L2+L3 می‌گیرد؛ فریم‌ور هم حالا همان را.
        // قبلاً بین ۲۰۰ و ۲۵۰ میلی‌متر زاویه‌ی شانه «nan» می‌شد.
        IK ik;
        float ang[NUM_AXES];
        struct { float x, y, z; } pts[] = {
            {230.0f, 0.0f, 60.0f},   // داخل بازه‌ی قابل‌دسترس
            {210.0f, 0.0f, 30.0f},   // قبلاً nan می‌داد
            {245.0f, 20.0f, 10.0f},  // نزدیک بیشترین امتداد
            {150.0f, 0.0f, 80.0f},   // پیش‌فرض قدیمی GUI
            { 60.0f, 0.0f, 20.0f},   // نزدیک‌تر از حداقل دسترس
        };
        bool noNan = true, reachableSeen = false;
        for (unsigned k = 0; k < sizeof(pts) / sizeof(pts[0]); k++) {
            bool ok = ik.solveIK(pts[k].x, pts[k].y, pts[k].z, ang);
            printf("   IK(%.0f,%.0f,%.0f) -> ", pts[k].x, pts[k].y, pts[k].z);
            if (ok) {
                reachableSeen = true;
                for (int i = 0; i < NUM_AXES; i++) printf("J%d=%.1f° ", i + 1, ang[i]);
                for (int i = 0; i < NUM_AXES; i++) if (isnan(ang[i])) noNan = false;
            } else {
                printf("خارج از دسترس (درست)");
            }
            printf("\n");
        }
        check(noNan, "هیچ زاویه‌ای nan نشد (باگ قدیمی acos)");
        check(reachableSeen, "حداقل یک هدف قابل‌دسترس حل شد");

        // IK باید هدفِ ۲۳۰,۰,۶۰ را داخل محدودیتِ درجه‌ی همه‌ی محورها بدهد
        bool solved = ik.solveIK(230.0f, 0.0f, 60.0f, ang);
        check(solved, "IK(230,0,60) حل شد");
        if (solved) {
            static const float DMIN[NUM_AXES] = {-110.0f, 0.0f, 0.0f, -90.0f, -90.0f};
            static const float DMAX[NUM_AXES] = { 110.0f, 100.0f, 55.0f, 90.0f, 90.0f};
            bool inRange = true;
            for (int i = 0; i < NUM_AXES; i++) {
                if (ang[i] < DMIN[i] || ang[i] > DMAX[i]) {
                    inRange = false;
                    printf("   J%d=%.1f° خارج از %.0f..%.0f\n", i + 1, ang[i], DMIN[i], DMAX[i]);
                }
            }
            check(inRange, "زوایای IK(230,0,60) داخل محدوده‌ی همه‌ی جوینت‌هاست");

            // FK باید همان نقطه را برگرداند (رفت و برگشت یکسان)
            float fx, fy, fz;
            ik.solveFK(ang, fx, fy, fz);
            printf("   FK( IK(230,0,60) ) = %.1f, %.1f, %.1f\n", fx, fy, fz);
            check(fabsf(fx - 230.0f) < 1.0f && fabsf(fy) < 1.0f && fabsf(fz - 60.0f) < 1.0f,
                  "FK همان مختصات هدف را برمی‌گرداند (L3/نوک حساب می‌شود)");
        }
    }

    // ------------------------------------------------------------------
    header("تست پنجه: سرووی درجه‌ای روی پین ۱۹ (غیرمسدودکننده)");
    // ------------------------------------------------------------------
    {
        // NOTE: این باینری با اوررایدهای کالیبراسیون بالای فایل کامپایل
        // شده (INVERT/TRIM/DEADBAND/REFRESH/CLOSE_SPEED/ACCEL/IDLE/BOOT)
        // تا همه‌ی دستگیره‌های تنظیم سرووی حلقه‌باز تست شوند.
        sim_micros = 0;
        Gripper gr;
        gr.begin();
        check(gr.isAttached(), "بعد از begin سروو متصل است");
        check(gr.getCurrentDegrees() == GRIP_DEFAULT_DEG, "شروع از GRIP_DEFAULT_DEG");

        // نگاشت درجه→پالس با INVERT=true: آینه‌ای شده
        check(Gripper::degreesToMicros(GRIP_MIN_DEG) == GRIP_MAX_US, "معکوس: کران پایین درجه = GRIP_MAX_US");
        check(Gripper::degreesToMicros(GRIP_MAX_DEG) == GRIP_MIN_US, "معکوس: کران بالای درجه = GRIP_MIN_US");
        check(Gripper::degreesToMicros(90.0f) == (GRIP_MIN_US + GRIP_MAX_US) / 2, "وسط بازه = وسط پالس (۱۵۰۰µs)");
        check(Gripper::degreesToMicros(GRIP_MAX_DEG + 50.0f) == GRIP_MIN_US, "نگاشت معکوس هم به بازه کلمپ می‌شود");

        // تأخیر بوت: پالس ۱۵۰ms دیرتر شروع می‌شود
        check(!gr.isPulseActive(), "بلافاصله بعد از begin هنوز پالسی نیست (BOOT_DELAY)");
        gr.update();
        check(!gr.isPulseActive(), "در زمان صفر پالس هنوز شروع نشده");
        sim_micros += 200ULL * 1000ULL;
        gr.update();
        check(gr.isPulseActive(), "بعد از BOOT_DELAY پالس شروع شد");
        // پالس نقطه‌ی شروع: نگاشت ۲۰° (=۲۲۷۸µs) + تریم ۲۰ = ۲۲۹۸
        printf("   gripper: pulse@20deg=%d (expect 2298 = map 2278 + trim 20)\n",
               gr.getLastPulseUs());
        check(gr.getLastPulseUs() == 2298, "تریم به پالس اضافه شد (۲۲۷۸+۲۰)");
        // فریم ۱۰۰Hz: OCR5A باید ۱۹۹۹۹ باشد و وقفه‌ها مسلح
        check(OCR5A == 19999, "فریم ۱۰۰Hz در OCR5A (۱۹۹۹۹ تیک)");
        check((TIMSK5 & ((1 << OCIE5A) | (1 << OCIE5B))) != 0,
              "وقفه‌های COMPA/COMPB تایمر ۵ مسلح‌اند");

        // ددبند: حرکت ۰.۲ درجه‌ای (≈۲µs) پالس را عوض نمی‌کند، ولی حرکت می‌کند
        gr.moveTo(GRIP_DEFAULT_DEG + 0.2f);
        for (int i = 0; i < 10; i++) { sim_micros += 50ULL * 1000ULL; gr.update(); }
        check(gr.getCurrentDegrees() == GRIP_DEFAULT_DEG + 0.2f, "حرکت ریز انجام شد");
        check(gr.getLastPulseUs() == 2298, "ددبند: تغییر ۲µs‌ای پالس نفرستاد");
        // حرکت درشت به ۳۰°: پالس تازه فرستاده می‌شود، در حد ددبندِ مقدار
        // ایده‌آل ۲۱۸۷ (= نگاشت ۲۱۶۷ + تریم ۲۰)
        gr.moveTo(30.0f);
        for (int i = 0; i < 40; i++) { sim_micros += 50ULL * 1000ULL; gr.update(); }
        check(gr.getCurrentDegrees() == 30.0f, "رسیدن به ۳۰ درجه");
        {
            int ideal30 = Gripper::degreesToMicros(30.0f) + GRIP_TRIM_US;
            int pdiff = gr.getLastPulseUs() - ideal30;
            if (pdiff < 0) pdiff = -pdiff;
            printf("   gripper: pulse@30deg=%d ideal=%d\n", gr.getLastPulseUs(), ideal30);
            check(gr.getLastPulseUs() != 2298, "پالس تازه بعد از عبور از ددبند فرستاده شد");
            check(ideal30 == 2187, "مقدار ایده‌آل ۳۰° همان ۲۱۸۷ است (۲۱۶۷+۲۰)");
            check(pdiff < GRIP_DEADBAND_US, "پالس نهایی در حد ددبندِ مقدار ایده‌آل است");
        }

        // کلمپ هدف به بازه‌ی مجاز (فقط هدف؛ حرکتی لازم نیست)
        gr.moveTo(GRIP_MAX_DEG + 100.0f);
        check(gr.getTargetDegrees() == GRIP_MAX_DEG, "هدف بالای سقف به MAX کلمپ شد");
        gr.moveTo(GRIP_MIN_DEG - 100.0f);
        check(gr.getTargetDegrees() == GRIP_MIN_DEG, "هدف زیر کف به MIN کلمپ شد");

        // estop: فریز درجا (هدف = همان‌جا) + نادیده گرفتن فرمان تازه
        gr.emergencyStop();
        float parked = gr.getCurrentDegrees();
        gr.moveTo(GRIP_MAX_DEG);
        for (int i = 0; i < 50; i++) { sim_micros += 50ULL * 1000ULL; gr.update(); }
        check(gr.getCurrentDegrees() == parked, "زیر estop پنجه تکان نخورد");
        check(gr.getTargetDegrees() == parked, "زیر estop فرمان تازه نادیده گرفته شد");
        gr.clearEmergencyStop();

        // قطع پالس در بیکاری: اول توقف کامل، بعد ۱ ثانیه سکون
        gr.stop();
        for (int i = 0; i < 20; i++) { sim_micros += 50ULL * 1000ULL; gr.update(); }
        check(!gr.isPulseActive(), "بعد از ۱s بیکاری پالس قطع شد (IDLE_RELEASE)");
        // بیدار شدن با فرمان بعدی
        gr.moveTo(100.0f);
        gr.update();
        check(gr.isPulseActive(), "با فرمان تازه پالس برگشت");
        for (int i = 0; i < 60; i++) { sim_micros += 50ULL * 1000ULL; gr.update(); }
        check(gr.getCurrentDegrees() == 100.0f, "بعد از بیداری به هدف رسید");

        // زیر estop پالس نگه داشته می‌شود (اگر چیزی گرفته، ول نکند)؛ اول
        // مطمئن شو پالس روشن است (ممکن است ته حرکت قبلی آزاد شده باشد)
        gr.moveTo(100.0f);
        gr.update();
        check(gr.isPulseActive(), "پیش از estop پالس روشن است");
        gr.emergencyStop();
        for (int i = 0; i < 20; i++) { sim_micros += 50ULL * 1000ULL; gr.update(); }
        check(gr.isPulseActive(), "زیر estop پالس در بیکاری هم قطع نشد");
        check(gr.getCurrentDegrees() == 100.0f, "زیر estop موقعیت ثابت ماند");
        gr.clearEmergencyStop();

        // detach/attach: مثل محورِ disableشده + احترام به BOOT_DELAY
        gr.detach();
        check(!gr.isAttached(), "بعد از detach سروو آزاد است");
        check(!gr.isPulseActive(), "بعد از detach پالسی نیست");
        gr.moveTo(GRIP_MAX_DEG);
        check(gr.getTargetDegrees() == gr.getCurrentDegrees(),
              "وقتی سروو آزاد است فرمان تازه نادیده گرفته می‌شود");
        gr.attach();
        check(gr.isAttached(), "attach دوباره وصل شد");
        check(!gr.isPulseActive(), "بعد از attach پالس تا BOOT_DELAY صبر می‌کند");
        sim_micros += 200ULL * 1000ULL;
        gr.update();
        check(gr.isPulseActive(), "بعد از BOOT_DELAY پالس برگشت");
    }

    // ------------------------------------------------------------------
    // رمپ شتاب + سرعت جداگانه‌ی بستن (نمونه‌ی مستقل، همان اوررایدها)
    // ------------------------------------------------------------------
    {
        Gripper gc;
        gc.begin();
        sim_micros += 200ULL * 1000ULL;
        gc.update();
        // حرکت بلند به‌سمت «بسته»: سرعت پایا باید ≈ ۳۰ باشد (نه ۱۲۰)
        gc.moveTo(GRIP_CLOSE_DEG);
        for (int i = 0; i < 20; i++) { sim_micros += 50ULL * 1000ULL; gc.update(); }
        float vClose = gc.getVelocityDegS();
        printf("   gripper: vClose(1s)=%.1f (expect ~30), cur=%.1f\n",
               vClose, gc.getCurrentDegrees());
        check(vClose > 25.0f && vClose < 35.0f, "سرعت پایای بستن ≈ ۳۰ درجه/ثانیه");
        check(gc.isMoving(), "هنوز در حال حرکت به‌سمت بسته است");
        // ادامه تا رسیدن: دقیق، بدون رد شدن از هدف
        for (int i = 0; i < 120; i++) { sim_micros += 50ULL * 1000ULL; gc.update(); }
        check(!gc.isMoving(), "با رمپ شتاب به هدف رسید و ایستاد");
        check(gc.getCurrentDegrees() == GRIP_CLOSE_DEG, "رسیدن دقیق به CLOSE، بدون رد شدن");
        check(gc.getVelocityDegS() == 0.0f, "سرعت نهایی صفر است");
        // برگشت به‌سمت «باز»: سرعت پایه ۱۲۰
        gc.moveTo(GRIP_OPEN_DEG);
        for (int i = 0; i < 12; i++) { sim_micros += 50ULL * 1000ULL; gc.update(); }
        float vOpen = gc.getVelocityDegS();
        if (vOpen < 0) vOpen = -vOpen;
        printf("   gripper: vOpen(0.6s)=%.1f (expect ~120)\n", vOpen);
        check(vOpen > 110.0f && vOpen < 130.0f, "سرعت پایای باز شدن ≈ ۱۲۰ درجه/ثانیه");
    }

    // ------------------------------------------------------------------
    header("Live follower: retarget continuity, reversal braking, limits & cancellation");
    freshStart();
    Axis* live = globalController->getAxis(0);
    check(!live->followTo(1000), "Live follow rejects an unhomed axis");
    live->restoreState(0, true);
    check(live->followTo(3500), "Homed/enabled joint accepts live target");
    runTicks(STEP_TICK_FREQ / 2);
    int32_t beforeLive = live->getCurrentPosition();
    uint32_t speedLive = live->getCurrentSpeed();
    check(beforeLive > 0 && speedLive > 1000, "Live follow accelerates from rest (not a position teleport)");
    live->followTo(4000);
    check(live->getCurrentSpeed() == speedLive && live->getCurrentPosition() == beforeLive,
          "Retarget preserves pulse rate and actual position synchronously");
    for (int n = 0; n < 30; n++) { live->followTo(4000); runTicks(STEP_TICK_FREQ / 1000); }
    check(live->getCurrentSpeed() >= speedLive * 0.95,
          "Repeated slider samples do not restart the ramp or reset speed");
    const uint32_t reversingSpeed = live->getCurrentSpeed();
    live->followTo(-1000);
    int32_t previous = live->getCurrentPosition();
    uint64_t reverseTick = 0;
    for (uint64_t n = 1; n < STEP_TICK_FREQ; n++) {
        isr_tick();
        int32_t current = live->getCurrentPosition();
        if (current < previous) { reverseTick = n; break; }
        previous = current;
    }
    check(reverseTick > (uint64_t)((float)reversingSpeed / live->getAcceleration() * STEP_TICK_FREQ * 0.90f),
          "Opposite target brakes to zero before the first reverse pulse");
    runTicks(STEP_TICK_FREQ * 5);
    printf("   follow final=%ld target=%ld following=%d speed=%lu\n", (long)live->getCurrentPosition(),
           (long)live->getTargetPosition(), (int)live->isFollowing(), (unsigned long)live->getCurrentSpeed());
    check(live->getCurrentPosition() == -1000 && !live->isMoving(), "Latest live target reached exactly and settled");
    live->followTo(live->getSoftMax());
    runTicks(STEP_TICK_FREQ * 6);
    check(live->getCurrentPosition() == live->getSoftMax(), "Follower can reach the upper soft limit exactly");
    live->followTo(0);
    runTicks(STEP_TICK_FREQ * 4);
    check(live->getCurrentPosition() == 0, "Follower can depart from the upper soft limit");
    check(!live->followTo(live->getSoftMax() + 1), "Out-of-range live target rejected");
    live->followTo(3000);
    runTicks(STEP_TICK_FREQ / 10);
    // Deliberately omit foreground servicing for 100ms (ISR-only execution).
    for (uint32_t n = 0; n < STEP_TICK_FREQ / 10; n++) {
        if (live->tick()) live->endPulse();
        if (n % (STEP_TICK_FREQ / 1000) == 0) live->superviseFollow();
        sim_micros += TICK_US;
    }
    check(!live->isFollowing() && !live->isMoving(), "Foreground stall triggers bounded 50ms live protective stop");
    const int32_t stalledLive = live->getCurrentPosition();
    runTicks(STEP_TICK_FREQ / 10);
    check(live->getCurrentPosition() == stalledLive, "Foreground recovery cannot resume a timed-out follower automatically");
    live->followTo(3000);
    runTicks(STEP_TICK_FREQ / 10);
    live->stop();
    int32_t stoppedLive = live->getCurrentPosition();
    runTicks(STEP_TICK_FREQ / 2);
    check(!live->isFollowing() && live->getCurrentPosition() == stoppedLive,
          "STOP cancels pending live motion permanently (no automatic restart)");
    live->followTo(3000);
    runTicks(STEP_TICK_FREQ / 10);
    globalController->emergencyStop();
    int32_t emergencyLive = live->getCurrentPosition();
    runTicks(STEP_TICK_FREQ / 2);
    check(!live->followTo(-1000) && !live->isFollowing() && live->getCurrentPosition() == emergencyLive,
          "E-STOP overrides follower and rejects new live targets");
    globalController->clearEmergencyStop();
    // Fast back-and-forth slider targets: the S-curve follower must brake,
    // reverse and settle exactly, without a limit-cycle around the target.
    live->restoreState(0, true);
    live->followTo(2500);
    runTicks(STEP_TICK_FREQ / 2);
    for (int n = 0; n < 8; n++) {
        live->followTo((n & 1) ? -2500 : 2500);
        runTicks(STEP_TICK_FREQ / 4);
    }
    live->followTo(1234);
    runTicks(STEP_TICK_FREQ * 4);
    check(live->getCurrentPosition() == 1234 && !live->isMoving(),
          "Rapid slider reversals settle exactly (no jitter/oscillation)");
    live->followTo(1235);
    runTicks(STEP_TICK_FREQ / 2);
    check(live->getCurrentPosition() == 1235 && !live->isMoving(),
          "A one-step live target lands exactly without dithering");
    live->followTo(3000);
    runTicks(STEP_TICK_FREQ / 10);
    globalController->disableAxis(0);
    int32_t disabledLive = live->getCurrentPosition();
    runTicks(STEP_TICK_FREQ / 2);
    check(!live->followTo(0) && live->getCurrentPosition() == disabledLive,
          "Disabled motor cannot be restarted by the live controller");

    printf("\n################################################################\n");
    printf("#  نتیجه: %d PASS / %d FAIL\n", g_pass, g_fail);
    printf("################################################################\n");
    return g_fail ? 1 : 0;
}

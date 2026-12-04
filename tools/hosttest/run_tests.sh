#!/bin/bash
# =====================================================================
#  اجرای همه‌ی تست‌های host:
#    بخش ۱) کامپایل + لینک + اسموک‌تست همه‌ی دستورات سریال
#    بخش ۲) شبیه‌سازی رفتاری: اولویت هومینگ، بک‌آف اجباری، پروفایل حرکت
#
#  اجرا:  bash tools/hosttest/run_tests.sh
# =====================================================================
set -u
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SKETCH="$ROOT/firmware/RobotArm_Firmware"      # پوشه‌ی اسکچ آردوینو
HT="$ROOT/tools/hosttest"
OUT="$HT/build"
rm -rf "$OUT"; mkdir -p "$OUT"

CXXFLAGS="-std=gnu++11 -O1 -g0 -Wall -Wextra -Wno-unused-parameter -Wno-unused-function"
INC="-I$HT -I$HT/ros_stub -I$HT/ros_stub/ros -I$SKETCH -I$OUT"
FAIL=0

# ---------------------------------------------------------------------
# ۰) ساخت نسخه‌ی قابل کامپایل از .ino با prototype خودکار
#    (دقیقاً همان کاری که Arduino IDE انجام می‌دهد)
# ---------------------------------------------------------------------
python3 - "$SKETCH/RobotArm_Firmware.ino" "$OUT/sketch.cpp" <<'PY'
import sys, re
lines = open(sys.argv[1], encoding='utf-8').read().split('\n')
last_inc = max(i for i, l in enumerate(lines) if l.strip().startswith('#include'))
skip = {'if','for','while','switch','return','else','do','case','class','struct','enum','namespace'}
protos, seen = [], set()
for l in lines:
    m = re.match(r'^([A-Za-z_][\w\s\*]*?)\s+\**(\w+)\s*\(([^;{]*)\)\s*\{?\s*$', l)
    if not m: continue
    ret, name, args = m.group(1).strip(), m.group(2), m.group(3).strip()
    if name in skip or ret in skip or name in seen: continue
    seen.add(name)
    protos.append(f"{ret} {name}({args});")
body = "\n".join(lines[:last_inc+1]) + \
       "\n// --- auto-generated prototypes (like Arduino IDE) ---\n" + \
       "\n".join(protos) + "\n" + "\n".join(lines[last_inc+1:])
open(sys.argv[2], 'w', encoding='utf-8').write(body)
print(f"  generated sketch.cpp with {len(protos)} prototypes")
PY

# ---------------------------------------------------------------------
# ۱) کامپایل همه‌ی ماژول‌ها
# ---------------------------------------------------------------------
if [ ! -f "$SKETCH/RobotArm_Firmware.ino" ]; then
    echo "!! اسکچ پیدا نشد: $SKETCH" >&2
    exit 1
fi

echo
echo "===== [1/16] compiling all modules ====="
OBJS=""
for f in "$SKETCH"/*.cpp "$OUT/sketch.cpp" "$HT/stubs.cpp"; do
    b=$(basename "$f" | tr '.-' '__')
    printf "  %-24s " "$(basename "$f")"
    if g++ $CXXFLAGS $INC -c "$f" -o "$OUT/$b.o" 2> "$OUT/$b.log"; then
        echo "OK"; OBJS="$OBJS $OUT/$b.o"
    else
        echo "COMPILE FAIL"; FAIL=1
    fi
done

# ---------------------------------------------------------------------
# ۲) لینک + اجرای اسموک‌تست دستورات سریال
# ---------------------------------------------------------------------
if [ $FAIL -eq 0 ]; then
    echo
    echo "===== [2/16] link + serial smoke test ====="
    printf "  %-24s " "compiling link_main"
    if g++ $CXXFLAGS $INC -c "$HT/link_main.cpp" -o "$OUT/link_main.o" 2> "$OUT/lm.log"; then echo OK; else echo FAIL; FAIL=1; fi

    if [ $FAIL -eq 0 ]; then
        printf "  %-24s " "LINK (undefined refs?)"
        if g++ -o "$OUT/firmware" $OBJS "$OUT/link_main.o" 2> "$OUT/link.log"; then
            echo "OK"
            printf "  %-24s " "RUN smoke test"
            if "$OUT/firmware" > "$OUT/smoke.log" 2>&1; then
                echo "OK — $(grep -c '^> ' "$OUT/smoke.log") commands"
            else
                echo "RUNTIME FAIL"; FAIL=1
            fi
        else
            echo "LINK FAIL"; FAIL=1
        fi
    fi
fi

# ---------------------------------------------------------------------
# ۳) شبیه‌سازی رفتاری هومینگ/حرکت
# ---------------------------------------------------------------------
if [ $FAIL -eq 0 ]; then
    echo
    echo "===== [3/16] behavioural simulation (homing order + backoff + motion) ====="
    SIM_OBJS=""
    for m in Axis MotorController SpeedProfile TimerManager Trajectory IK Logger Macro PositionStore StateStore TeachMode EnergyManager; do
        SIM_OBJS="$SIM_OBJS $OUT/${m}_cpp.o"
    done
    # گریپرِ شبیه‌ساز با اوررایدهای grip_test_config.h کامپایل می‌شود تا همه‌ی
    # دستگیره‌های GRIP_* تست شوند؛ باینری لینک همان Gripper_cpp.o پیش‌فرض را دارد.
    printf "  %-24s " "compiling Gripper(sim)"
    if g++ $CXXFLAGS $INC -include grip_test_config.h -c "$SKETCH/Gripper.cpp" -o "$OUT/Gripper_sim.o" 2> "$OUT/Gripper_sim.log"; then echo OK; else echo FAIL; cat "$OUT/Gripper_sim.log"; FAIL=1; fi
    SIM_OBJS="$SIM_OBJS $OUT/Gripper_sim.o"
    printf "  %-24s " "compiling sim_main"
    if g++ $CXXFLAGS $INC -c "$HT/sim_main.cpp" -o "$OUT/sim_main.o" 2> "$OUT/sm.log"; then echo OK; else echo FAIL; FAIL=1; fi

    if [ $FAIL -eq 0 ]; then
        printf "  %-24s " "LINK sim"
        if g++ -o "$OUT/sim" "$OUT/sim_main.o" "$OUT/stubs_cpp.o" $SIM_OBJS 2> "$OUT/simlink.log"; then
            echo "OK"
            echo "  ----------------------------------------"
            "$OUT/sim" > "$OUT/sim.log" 2>&1
            RC=$?
            cat "$OUT/sim.log"
            echo "  ----------------------------------------"
            if [ $RC -ne 0 ]; then FAIL=1; fi
        else
            echo "LINK FAIL"; FAIL=1
        fi
    fi
fi

# ---------------------------------------------------------------------
# ۴) انطباق GUI ↔ فریم‌ور: هر دستوری که GUI می‌سازد باید شناخته شود
# ---------------------------------------------------------------------
if [ $FAIL -eq 0 ]; then
    echo
    echo "===== [4/16] GUI -> firmware command conformance ====="
    if command -v node >/dev/null 2>&1; then
        printf "  %-24s " "generating GUI commands"
        if node "$ROOT/tools/gui_cmds.js" > "$OUT/gui_cmds.txt" 2> "$OUT/gui_cmds.err"; then
            echo "OK — $(wc -l < "$OUT/gui_cmds.txt") commands"
        else
            echo "FAIL"; cat "$OUT/gui_cmds.err"; FAIL=1
        fi

        if [ $FAIL -eq 0 ]; then
            printf "  %-24s " "feeding them to firmware"
            if "$OUT/firmware" "$OUT/gui_cmds.txt" > "$OUT/gui_run.log" 2>&1; then
                UNK=$(grep -c "^Unknown command" "$OUT/gui_run.log" || true)
                REJ=$(grep -c "^!! " "$OUT/gui_run.log" || true)
                if [ "$UNK" = "0" ]; then
                    echo "OK — همه شناخته شدند (پیام‌های '!!' وابسته به وضعیت دستگاه: $REJ)"
                else
                    echo "FAIL — $UNK دستور ناشناخته"
                    grep -B1 "^Unknown command" "$OUT/gui_run.log" | grep "^> " | sort -u | sed 's/^/      /'
                    FAIL=1
                fi
            else
                echo "RUNTIME FAIL"; FAIL=1
            fi
        fi
    else
        echo "  (node پیدا نشد — این بخش رد شد)"
    fi
fi

# ---------------------------------------------------------------------
# ۵) کانال همگام‌سازی POS — اسلایدرها باید حرکتِ برد را دنبال کنند
# ---------------------------------------------------------------------
if [ $FAIL -eq 0 ]; then
    echo
    echo "===== [5/16] POS sync channel (sliders follow the board) ====="
    printf 'pos\ndeg 3 30\npos\nik 210 0 30\npos\nstatus\n' > "$OUT/pos_cmds.txt"
    if "$OUT/firmware" "$OUT/pos_cmds.txt" > "$OUT/pos_run.log" 2>&1; then
        N_POS=$(grep -c '^>> POS ' "$OUT/pos_run.log" || true)
        N_OK=$(grep -cE '^>> POS -?[0-9]+\.[0-9],-?[0-9]+\.[0-9],-?[0-9]+\.[0-9],-?[0-9]+\.[0-9],-?[0-9]+\.[0-9]$' "$OUT/pos_run.log" || true)
        N_ECHO=$(grep -c '^> pos$' "$OUT/pos_run.log" || true)
        N_NAN=$(grep -ci 'nan' "$OUT/pos_run.log" || true)

        printf "  %-34s " "lines with the exact POS format"
        if [ "$N_POS" -ge 4 ] && [ "$N_POS" = "$N_OK" ]; then echo "OK — $N_POS/$N_OK"; else echo "FAIL ($N_OK از $N_POS)"; FAIL=1; fi

        printf "  %-34s " "'pos' is not echoed (quiet poll)"
        if [ "$N_ECHO" = "0" ]; then echo "OK"; else echo "FAIL — $N_ECHO echo"; FAIL=1; fi

        printf "  %-34s " "no nan/inf anywhere"
        if [ "$N_NAN" = "0" ]; then echo "OK"; else echo "FAIL — $N_NAN مورد"; FAIL=1; fi

        printf "  %-34s " "status also ends with a POS line"
        if awk '/^======================$/{f=1;next} f&&/^>> POS /{found=1} END{exit !found}' "$OUT/pos_run.log"; then echo "OK"; else echo "FAIL"; FAIL=1; fi

        printf "  %-34s " "POS follows a move (deg 3 30)"
        if grep -qE '^>> POS [^,]*,[^,]*,(0\.[1-9]|[1-9])' "$OUT/pos_run.log"; then echo "OK"; else echo "FAIL — J3 تکان نخورد"; FAIL=1; fi

        # --- نسخه‌ی فریم‌ور: برد باید بگوید کدام نسخه است، و GUIها هم همان را
        # --- انتظار بکشند؛ وگرنه بعد از فلشِ درست، GUI بی‌دلیل «قدیمی» می‌گوید.
        FW_VER=$(sed -n 's/^#define FIRMWARE_VERSION[[:space:]]*"\([^"]*\)".*/\1/p' \
                 "$ROOT/firmware/RobotArm_Firmware/Config.h")
        printf "  %-34s " "boot banner + status report version"
        if [ -n "$FW_VER" ] && grep -q "Firmware v$FW_VER" "$OUT/pos_run.log" \
           && grep -q "^FW: v$FW_VER$" "$OUT/pos_run.log"; then
            echo "OK — v$FW_VER"
        else
            echo "FAIL — انتظار «AXIS-5 Firmware v$FW_VER» و «FW: v$FW_VER»"; FAIL=1
        fi

        printf "  %-34s " "GUIs + app expect that version"
        N_EXP=$(grep -ho 'EXPECTED_FW: *"[0-9.]*"' "$ROOT/gui/js/firmware.js" \
                "$ROOT/desktop-app/renderer/js/core.js" | grep -c "\"$FW_VER\"" || true)
        N_MAIN=$(grep -c "EXPECTED_FW = \"$FW_VER\"" "$ROOT/desktop-app/main.js" || true)
        if [ "$N_EXP" = "2" ] && [ "$N_MAIN" = "1" ]; then
            echo "OK — هر دو GUI و اپِ دسکتاپ: $FW_VER"
        else
            echo "FAIL — GUIها $N_EXP از ۲، main.js $N_MAIN از ۱"; FAIL=1
        fi
    else
        echo "  RUNTIME FAIL"; FAIL=1
    fi
fi

# ---------------------------------------------------------------------
# ۶) کینماتیک: ریاضی GUI + برابریِ آن با فریم‌ور
# ---------------------------------------------------------------------
if [ $FAIL -eq 0 ] && command -v node >/dev/null 2>&1; then
    echo
    echo "===== [6/16] kinematics: GUI math + IK parity with the firmware ====="
    printf "  %-34s " "Go-to-XYZ reachable band / round-trip"
    if node "$ROOT/tools/test_goto.js" > "$OUT/goto.log" 2>&1; then
        echo "OK — $(tail -1 "$OUT/goto.log")"
    else
        echo "FAIL"; sed 's/^/      /' "$OUT/goto.log"; FAIL=1
    fi
    printf "  %-34s " "GUI IK == firmware IK (both GUIs)"
    if node "$ROOT/tools/test_ik_parity.js" "$OUT/firmware" > "$OUT/ik_parity.log" 2>&1; then
        echo "OK — $(tail -1 "$OUT/ik_parity.log")"
    else
        echo "FAIL"; sed 's/^/      /' "$OUT/ik_parity.log" | tail -12; FAIL=1
    fi
fi

# ---------------------------------------------------------------------
# ۷) خودِ GUI در DOM واقعی (jsdom): چیدمانِ ردیفِ اسلایدر، بی‌شلوغیِ
#    کنسول زیرِ poll، و دنبال‌کردنِ موقعیتِ برد توسط اسلایدرها.
#    jsdom اختیاری است: نصب نباشد این مرحله SKIP می‌شود (نه FAIL).
# ---------------------------------------------------------------------
if [ $FAIL -eq 0 ] && command -v node >/dev/null 2>&1; then
    echo
    echo "===== [7/16] both GUIs in a real DOM (jsdom) ====="
    printf "  %-34s " "layout + quiet console + POS sync"
    if node "$ROOT/tools/test_gui_dom.js" > "$OUT/gui_dom.log" 2>&1; then
        if grep -q "SKIP" "$OUT/gui_dom.log"; then
            echo "SKIP — jsdom نصب نیست (cd tools && npm install)"
        else
            echo "OK — $(grep -m1 'نتیجه:' "$OUT/gui_dom.log")"
        fi
    else
        echo "FAIL"; sed 's/^/      /' "$OUT/gui_dom.log" | tail -20; FAIL=1
    fi
fi

# ---------------------------------------------------------------------
# ۸) پلِ سریالِ اپ دسکتاپ — همان مسیری که «بورد شناسایی می‌شود ولی
#    وصل نمی‌شود» از آن می‌آمد. باید در هر شکستی {err} بدهد، نه hang.
#    روی یک pty واقعی (tools/pty_holder.py) باز/RX/TX/بسته آزمایش می‌شود.
# ---------------------------------------------------------------------
if [ $FAIL -eq 0 ] && command -v node >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then
    echo
    echo "===== [8/16] desktop serial bridge (real pty, no hang on failure) ====="
    printf "  %-34s " "openBridge resolves + pty RX/TX"
    if node "$ROOT/tools/test_pybridge.js" > "$OUT/pybridge.log" 2>&1; then
        echo "OK — $(grep -m1 'نتیجه:' "$OUT/pybridge.log")"
    else
        echo "FAIL"; sed 's/^/      /' "$OUT/pybridge.log" | tail -20; FAIL=1
    fi
fi

# ---------------------------------------------------------------------
# ۹) پالسِ ریستِ برد — ریشه‌ی «پورت شناسایی می‌شود ولی RX=0 می‌ماند».
#     در بردهای Rev3 تا وقتی DTR و RTS هم‌سطح نباشند AVR در ریست می‌ماند؛
#     این تست همان فایلِ واقعیِ پل را با fcntlِ شبیه‌سازی‌شده اجرا می‌کند.
# ---------------------------------------------------------------------
if [ $FAIL -eq 0 ] && command -v python3 >/dev/null 2>&1; then
    echo
    echo "===== [9/16] reset pulse leaves the board RUNNING (DTR==RTS) ====="
    printf "  %-34s " "bridge + diagnose script"
    if python3 "$ROOT/tools/test_reset_lines.py" > "$OUT/reset.log" 2>&1; then
        echo "OK — $(grep -m1 'نتیجه:' "$OUT/reset.log")"
    else
        echo "FAIL"; sed 's/^/      /' "$OUT/reset.log" | tail -22; FAIL=1
    fi
fi

# ---------------------------------------------------------------------
# ۱۰) مسیرهای اتصالِ رندر — علت‌های واقعیِ «شناسایی می‌شود ولی RX=0»:
#     پالسِ خطوط در وب‌سریال، پیش‌فرض شدنِ پلِ سیستمی با کشوی خالی، اصلاحِ
#     خودکارِ baud، وصلِ دوباره‌ی خودکار بعد از افتِ USB، و این‌که بردِ ساکت
#     فقط یک بار درخواستِ RESET بگیرد و پورت مدام باز و بسته نشود.
# ---------------------------------------------------------------------
if [ $FAIL -eq 0 ] && command -v node >/dev/null 2>&1; then
    echo
    echo "===== [10/16] connect paths in a real DOM (Web Serial lines, IPC default, auto-reconnect) ====="
    printf "  %-34s " "renderer connect logic"
    if node "$ROOT/tools/test_connect_paths.js" > "$OUT/connect.log" 2>&1; then
        if grep -q "SKIP" "$OUT/connect.log"; then
            echo "SKIP — jsdom نصب نیست (cd tools && npm install)"
        else
            echo "OK — $(grep -m1 'نتیجه:' "$OUT/connect.log")"
        fi
    else
        echo "FAIL"; sed 's/^/      /' "$OUT/connect.log" | tail -25; FAIL=1
    fi
fi


# ---------------------------------------------------------------------
# ۱۱) مالکیتِ پورت — ریشه‌ی «دستور می‌رود ولی جواب برنمی‌گردد». در لینوکس
#     tty انحصاری نیست: ModemManager، brltty یا یک serial_bridge.pyِ
#     جامانده همه‌ی بایت‌های برد را می‌بلعند. این تست نام‌گذاریِ پورت
#     (حذفِ شبحی‌ها + نامِ ثابتِ /dev/axis5)، کشتنِ پل‌های یتیم، و اینکه
#     قاعده‌ی udev واقعاً در بسته و هر دو نصب‌کننده هست را پین می‌کند.
# ---------------------------------------------------------------------
if [ $FAIL -eq 0 ] && command -v node >/dev/null 2>&1; then
    echo
    echo "===== [11/16] port ownership (stable node, phantom ports, orphan bridges, udev rule) ====="
    printf "  %-34s " "who owns the serial port"
    if node "$ROOT/tools/test_portnames.js" > "$OUT/portnames.log" 2>&1; then
        echo "OK — $(grep -m1 'نتیجه:' "$OUT/portnames.log")"
    else
        echo "FAIL"; sed 's/^/      /' "$OUT/portnames.log" | tail -22; FAIL=1
    fi
fi

# ---------------------------------------------------------------------
# ۱۲) زنجیره‌ی واقعیِ پروسه‌ی اصلی — تنها جایی که داده می‌تواند بی‌صدا گم
#     شود و تا امروز تست نشده بود: main.js واقعی + pybridge واقعی +
#     serial_bridge.py واقعی با بردِ جعلی روی pty، با electronِ بدل.
#     open → RX (بنرِ برد به webContents.send می‌رسد) → TX (دستور به برد
#     می‌رسد) → close، به‌همراهِ فهرستِ پورت‌ها و کشتنِ پل‌های یتیم.
# ---------------------------------------------------------------------
if [ $FAIL -eq 0 ] && command -v node >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then
    echo
    echo "===== [12/16] main-process chain end to end (real main.js + pybridge + bridge on a pty) ====="
    printf "  %-34s " "open → RX → TX → close"
    if node "$ROOT/tools/test_main_ipc.js" > "$OUT/mainipc.log" 2>&1; then
        echo "OK — $(grep -m1 'نتیجه:' "$OUT/mainipc.log")"
    else
        echo "FAIL"; sed 's/^/      /' "$OUT/mainipc.log" | tail -22; FAIL=1
    fi
fi

# ---------------------------------------------------------------------
# ۱۳) مسیرِ اتصالِ **GUI مرورگر** (Web Serial مستقیم) — جایی که گزارشِ
#     «آردوینو به نرم‌افزار وصل نمی‌شود» از آن می‌آمد: این مسیر هیچ پالسِ
#     DTR/RTS نمی‌زد، پس بردِ Rev3 لبه‌ی ریست نمی‌گرفت (بنرِ بوت و نسخه‌ی
#     فریم‌ور هرگز نمی‌آمد) و بردهای USB بومی هر Serial.print را بی‌صدا
#     دور می‌ریختند → RX = 0 با UIِ «متصل شد». سه مسیرِ اتصالِ پروژه باید
#     یکسان رفتار کنند.
# ---------------------------------------------------------------------
if [ $FAIL -eq 0 ] && command -v node >/dev/null 2>&1; then
    echo
    echo "===== [13/16] browser GUI connect path (Web Serial: reset pulse, boot banner, silent board) ====="
    printf "  %-34s " "connect from Chrome/Edge"
    if node "$ROOT/tools/test_browser_connect.js" > "$OUT/browser_connect.log" 2>&1; then
        if grep -q "SKIP" "$OUT/browser_connect.log"; then
            echo "SKIP — jsdom نصب نیست (cd tools && npm install)"
        else
            echo "OK — $(grep -m1 'نتیجه:' "$OUT/browser_connect.log")"
        fi
    else
        echo "FAIL"; sed 's/^/      /' "$OUT/browser_connect.log" | tail -25; FAIL=1
    fi
fi

# ---------------------------------------------------------------------
# ۱۴) استحکام سریال فریم‌ور v1.0.44 — فریم‌بندی CRC-8-ATM، فیلتر نویز EMI،
#     بافر حلقوی ۲۵۶ بایتی، دستور ack، گاردهای E-STOP و خواب/بیداری واقعی.
# ---------------------------------------------------------------------
if [ $FAIL -eq 0 ]; then
    echo
    echo "===== [14/16] firmware serial noise, CRC-8, ACK, E-STOP & sleep hardening ====="
    printf "  %-34s " "compile & run serial_noise_main"
    if g++ $CXXFLAGS $INC -c "$HT/serial_noise_main.cpp" -o "$OUT/serial_noise_main.o" 2> "$OUT/sn_c.log" \
       && g++ -o "$OUT/serial_noise" $OBJS "$OUT/serial_noise_main.o" 2> "$OUT/sn_l.log" \
       && "$OUT/serial_noise" > "$OUT/serial_noise_out.log" 2> "$OUT/serial_noise.log"; then
        echo "OK — $(grep -m1 'نتیجه:' "$OUT/serial_noise.log")"
    else
        echo "FAIL"
        cat "$OUT/sn_c.log" "$OUT/sn_l.log" "$OUT/serial_noise.log" 2>/dev/null | sed 's/^/      /' | tail -25
        FAIL=1
    fi
fi

# ---------------------------------------------------------------------
# ۱۵) فیزیک پیوسته‌ی شبیه‌ساز ۶۰FPS، همگام‌سازی ArmViz، استریم اسلایدر،
#     سازگاری با بردهای قدیمی و قطعِ تمیزِ کابل USB بدون اسپم خطا.
# ---------------------------------------------------------------------
if [ $FAIL -eq 0 ] && command -v node >/dev/null 2>&1; then
    echo
    echo "===== [15/16] smooth 60FPS simulator physics, ArmViz sync, legacy compat & unplug ====="
    printf "  %-34s " "v1.0.44 GUI/Sim regressions"
    if node "$ROOT/tools/test_regressions_v44.js" > "$OUT/regressions_v44.log" 2>&1; then
        echo "OK — $(grep -m1 'نتیجه:' "$OUT/regressions_v44.log")"
    else
        echo "FAIL"; sed 's/^/      /' "$OUT/regressions_v44.log" | tail -25; FAIL=1
    fi
fi

# Numeric telemetry/visualization guards always run; AVR cycle test is opt-in
# because it requires the real cross compiler and Arduino core sources.
if [ $FAIL -eq 0 ] && command -v node >/dev/null 2>&1; then
    echo
    echo "===== [16/16] bounded telemetry / AVR timing regression ====="
    if node "$ROOT/tools/test_regressions_v47.js" > "$OUT/regressions_v47.log" 2>&1; then
        echo "  numeric telemetry + ArmViz guards  OK"
    else
        cat "$OUT/regressions_v47.log"; FAIL=1
    fi
    if [ -n "${ARDUINO_AVR_ROOT:-}" ]; then
        if bash "$ROOT/tools/avrtest/run.sh" > "$OUT/avr_timing.log" 2>&1; then
            cat "$OUT/avr_timing.log"
        else
            cat "$OUT/avr_timing.log"; FAIL=1
        fi
    else
        echo "  AVR cycle budget SKIP — set ARDUINO_AVR_ROOT and AVR_CXX (tools/avrtest/README.md)"
    fi
fi

# ---------------------------------------------------------------------
# ۱۶+) بسته‌ی نمایشگاه آفلاین — the generated single-file demo must be
#      current, self-contained, auto-start the simulator and let a visitor
#      exercise every tab without Electron or an Arduino.
# ---------------------------------------------------------------------
if [ $FAIL -eq 0 ] && command -v python3 >/dev/null 2>&1 && command -v node >/dev/null 2>&1; then
    echo
    echo "===== [17/17] offline exhibition demo (standalone real UI + simulator) ====="
    printf "  %-34s " "URDF model matches xacro"
    if python3 "$ROOT/tools/build_robot_model.py" --check > "$OUT/robot_model.log" 2>&1; then
        echo "OK — $(cat "$OUT/robot_model.log")"
    else
        echo "FAIL"; cat "$OUT/robot_model.log"; FAIL=1
    fi
    printf "  %-34s " "generated HTML is current"
    if python3 "$ROOT/tools/build_exhibition_demo.py" --check > "$OUT/exhibition_build.log" 2>&1; then
        echo "OK — $(cat "$OUT/exhibition_build.log")"
    else
        echo "FAIL"; cat "$OUT/exhibition_build.log"; FAIL=1
    fi
    printf "  %-34s " "visitor walkthrough"
    if node "$ROOT/tools/test_exhibition_demo.js" > "$OUT/exhibition_demo.log" 2>&1; then
        if grep -q "SKIP" "$OUT/exhibition_demo.log"; then
            echo "SKIP — jsdom نصب نیست (cd tools && npm install)"
        else
            echo "OK — $(grep -m1 'Result:' "$OUT/exhibition_demo.log")"
        fi
    else
        echo "FAIL"; tail -35 "$OUT/exhibition_demo.log"; FAIL=1
    fi
    printf "  %-34s " "launcher shell syntax"
    if sh -n "$ROOT/exhibition-demo/start-demo-linux.sh" \
       && sh -n "$ROOT/exhibition-demo/START-DEMO-macOS.command"; then
        echo "OK"
    else
        echo "FAIL"; FAIL=1
    fi
fi

echo
if [ $FAIL -ne 0 ]; then
    echo "########## خطاها ##########"
    for l in "$OUT"/*.log; do
        case "$l" in *smoke.log|*sim.log) continue;; esac
        if [ -s "$l" ]; then echo "--- $l ---"; head -30 "$l"; fi
    done
    exit 1
fi
echo "########## همه‌ی تست‌ها پاس شدند: کامپایل + لینک + اسموک‌تست + شبیه‌سازی + دموِ نمایشگاه ##########"

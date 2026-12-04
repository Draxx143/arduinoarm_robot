# AXIS-5 Offline Exhibition Simulator

This folder is a **ready-to-run offline demo of the real AXIS-5 robot-arm
software**. The screen is the actual desktop-app interface and the behaviour is
the same `SimFirmware` used by the application. It is not a video, a set of
screenshots, or a simplified mock-up.

Visitors can open all five tabs, jog the simulated joints, use the gripper,
solve kinematics, save/replay poses, run programs, set timers, change power
state, send console commands, and use E-STOP — **without an Arduino or robot
attached**. The tablet edition is intentionally **2D only**: it contains no
3D engine, robot-description data, canvas scene or external assets. The layout
is a single scrolling, touch-friendly page so controls do not overlap on
Android tablets.

## Quick start (Windows exhibition laptop)

1. Copy this whole `exhibition-demo` folder to the laptop (or copy just
   `AXIS5-Exhibition-Simulator.html` to the Desktop).
2. Double-click **`START-DEMO-Windows.bat`**.
   - Equivalent: double-click `AXIS5-Exhibition-Simulator.html` directly.
3. The simulator starts automatically. The orange **EXHIBITION SIMULATOR**
   banner confirms that no hardware is connected.
4. Press **▶ Welcome motion**, then let visitors explore the tabs.
5. Between visitors, press **↻ Reset demo** to restore a fresh simulated robot.

No installation, administrator rights, local server, Node.js, Python, internet
connection, USB driver, or Arduino is needed. Chrome, Edge and Firefox all work.
For a clean exhibition display, use the browser's full-screen mode (`F11` on
Windows/Linux).

### Android tablet

1. Copy only `AXIS5-Exhibition-Simulator.html` to the tablet's Download folder.
2. In **Files / My Files**, tap it and choose **Open with → Chrome** (or Firefox).
   If a text/HTML preview opens instead, use the browser's *Open with* action.
3. Rotate to landscape for the widest control layout. The simulator starts
   automatically; every tab and control remains usable in portrait too.

No app install or network connection is required. The Windows `.bat` launcher
is not used on Android. This tablet edition is 2D only; the desktop app keeps
its separate URDF viewer.

### Other operating systems

- **Linux:** run `./start-demo-linux.sh` (or open the HTML file directly).
- **macOS:** double-click `START-DEMO-macOS.command` (or open the HTML file).

## A five-minute visitor route

The guide at the top of the application is clickable and jumps to each tab.

1. **Motion** — press **Welcome motion**. Drag a joint slider with **Smooth
   live follow** enabled and watch the joint readouts. Try the gripper
   Open/Close buttons, enter an XYZ target, and run a demo pose. `F2` homes all
   joints.
2. **Kinematics** — enter a reachable XYZ position, use **Solve only**,
   **Nearest point**, and **Go to this point**, then try the forward-kinematics
   inputs.
3. **Memory & Teach** — save/load a position slot, add poses to the program
   sequencer and run it, or record teach steps and play them back.
4. **Scheduler & Power** — set a short timer (for example `2000` ms), inspect
   the countdown, try Sleep/Wake, and toggle the event log.
5. **Reference** — browse the command and shortcut reference.

The serial console is live too: type `status`, `pos`, `deg 1 30`, `moveall 10
20 15 -10 25`, `open`, `close`, or `home` and press Enter. This is the same
command path used with a real controller.

Safety controls remain demonstrable: **E-STOP** (the red header button or
`Esc`) latches the simulated safety state; `F4`/RESET or homing clears it.

## Offline and safety behaviour

- The single HTML file contains all UI CSS, JavaScript and simulator code. It
  makes **no network requests** and loads no fonts, CDN scripts, 3D engines,
  robot-description data, meshes, images, or other external assets.
- The tablet layout uses one page scroll rather than the desktop's fixed-height
  split panes. Joint rows, tabs, grids, sequencer items and the console reflow
  for narrow/coarse-pointer screens.
- Physical serial connection attempts are deliberately blocked in this build.
  The Connect Arduino button explains that the exhibition uses simulated
  hardware. There is no path from this demo to a motor or physical robot.
- The simulator starts even if the browser previously remembered a preference
  for real hardware, and automatic hardware connection is disabled.
- **↻ Reset demo** reloads the page, restoring the initial pose, simulator
  state, and controls for the next visitor.

## Rebuilding after source changes

The HTML is generated from the real application sources so it cannot drift into
a separate imitation. From the repository root:

```bash
python3 tools/build_exhibition_demo.py
python3 tools/build_exhibition_demo.py --check   # verify it is current
```

Sources used:

- `desktop-app/renderer/index.html` and `css/industrial.css`
- `desktop-app/renderer/js/core.js`, `serial.js`, `sim.js`, `app.js`
- `exhibition-demo/src/exhibit.js` and `exhibit.css` (visitor guide and
  responsive tablet layout)

The builder removes the desktop-only marked 3D card, styles and integration
blocks. The desktop app itself keeps its URDF viewer.

The build embeds a short source fingerprint in an HTML comment. The generated
file is intentionally committed so exhibition staff do not need any development
tools.

## Troubleshooting

- **Nothing happens on double-click:** right-click the HTML file and choose
  Chrome, Edge, or Firefox. On Windows, ensure the `.bat` and `.html` files are
  in the same folder.
- **The page looks like an old version:** press `Ctrl+F5`. If a copy of only the
  HTML was made, copy the newly generated HTML again.
- **Motion was interrupted:** press **↻ Reset demo**, or `F4` then `F2`.
- **No robot moves:** this is expected — all motion is on screen. The demo never
  controls physical hardware.

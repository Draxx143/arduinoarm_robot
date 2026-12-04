#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Build the one-file, offline AXIS-5 exhibition simulator.

The generated HTML is the real desktop-app renderer (same DOM, CSS, command
builder, parser, kinematics and SimFirmware), not a screenshot or a separate
mock-up. All JavaScript and CSS are inlined so it runs from file:// with no
server, Node, Python, Arduino or network connection.

The tablet/exhibition build is deliberately **2D only**. The desktop URDF
viewer, Three.js, its model data and their marked integration blocks are
removed; the responsive exhibition stylesheet is then applied to the real
controls and simulator.

Usage:
    python3 tools/build_exhibition_demo.py            # write the demo
    python3 tools/build_exhibition_demo.py --check    # fail if stale
    python3 tools/build_exhibition_demo.py -o /tmp/demo.html
"""
from __future__ import annotations

import argparse
import hashlib
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RENDERER = ROOT / "desktop-app" / "renderer"
DEMO_DIR = ROOT / "exhibition-demo"
DEFAULT_OUT = DEMO_DIR / "AXIS5-Exhibition-Simulator.html"
# The standalone tablet build is 2D only. Do not inline Three.js, the URDF
# model or the desktop 3D renderer.
JS_FILES = [
    "core.js",
    "serial.js",
    "sim.js",
    "app.js",
]
EXCLUDED_3D_SCRIPTS = [
    "vendor/three.min.js",
    "robot-model.js",
    "arm3d.js",
]


def _read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def _strip_marked(source: str, start: str, end: str, label: str) -> str:
    """Remove all marked desktop-only blocks from a demo source."""
    pattern = re.escape(start) + r" .*?" + re.escape(end)
    stripped, count = re.subn(pattern, "", source, flags=re.S)
    if count == 0:
        raise ValueError(f"{label}: no marked 3D blocks found")
    if start in stripped or end in stripped:
        raise ValueError(f"{label}: unbalanced 3D markers")
    return stripped


def _inline_script(source: str, label: str) -> str:
    # A literal closing script tag would terminate the inline block even when
    # it appears inside a JavaScript string. Refuse it rather than silently
    # producing a broken standalone file.
    if re.search(r"</script", source, re.I):
        raise ValueError(f"{label}: contains a literal </script tag")
    return f"<script>\n/* ---- inlined from {label} ---- */\n{source}\n</script>"


def build() -> str:
    html = _read(RENDERER / "index.html")
    css = _read(RENDERER / "css" / "industrial.css")
    exhibit_css = _read(DEMO_DIR / "src" / "exhibit.css")
    exhibit_js = _read(DEMO_DIR / "src" / "exhibit.js")
    sources = {name: _read(RENDERER / "js" / name) for name in JS_FILES}

    # Strip the desktop-only 3D card, stylesheet and JS integration. The
    # tablet build keeps the real controls and simulator but no 3D engine,
    # model, canvas or URDF strings.
    html = _strip_marked(html, "<!-- @3d:start", "<!-- @3d:end -->", "index.html")
    css = _strip_marked(css, "/* @3d:start", "/* @3d:end */", "industrial.css")
    sources["app.js"] = _strip_marked(
        sources["app.js"], "/* @3d:start", "/* @3d:end */", "app.js"
    )
    for name in EXCLUDED_3D_SCRIPTS:
        tag = f'<script src="js/{name}"></script>'
        if html.count(tag) != 1:
            raise ValueError(f"renderer 3D script marker missing exactly once: {tag}")
        html = html.replace(tag, "")

    # Deterministic fingerprint: lets a visitor/support person verify which
    # source revision produced this file without requiring git.
    digest = hashlib.sha256()
    for name in ["index.html", "css/industrial.css"] + [f"js/{n}" for n in JS_FILES]:
        digest.update(name.encode())
        digest.update(b"\0")
        digest.update(_read(RENDERER / name).encode())
    for name in ["src/exhibit.css", "src/exhibit.js"]:
        digest.update(name.encode())
        digest.update(b"\0")
        digest.update(_read(DEMO_DIR / name).encode())
    fingerprint = digest.hexdigest()[:16]

    # Inline code needs script-src 'unsafe-inline'. The file has no remote
    # resources, form posts or hardware bridge, so it remains self-contained.
    csp_old = "script-src 'self'"
    if html.count(csp_old) != 1:
        raise ValueError("renderer CSP marker not found exactly once")
    html = html.replace(csp_old, "script-src 'self' 'unsafe-inline'")

    viewport_old = '<meta name="viewport" content="width=device-width, initial-scale=1.0">'
    if html.count(viewport_old) != 1:
        raise ValueError("renderer viewport marker not found exactly once")
    html = html.replace(
        viewport_old,
        '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    )
    if html.count("<body>") != 1:
        raise ValueError("renderer body marker not found exactly once")
    html = html.replace("<body>", '<body class="exhibition">', 1)

    css_tag = '<link rel="stylesheet" href="css/industrial.css">'
    if html.count(css_tag) != 1:
        raise ValueError("renderer stylesheet marker not found exactly once")
    html = html.replace(
        css_tag,
        "<style>\n" + css + "\n/* ---- exhibition layer ---- */\n" + exhibit_css + "\n</style>",
    )

    boot = (
        "<script>\n"
        "/* Must be set before app.js: forces safe simulator-only demo mode. */\n"
        "window.AXIS5_EXHIBITION = true;\n"
        f"window.AXIS5_DEMO_BUILD = \"{fingerprint}\";\n"
        "</script>"
    )
    html = html.replace("</head>", boot + "\n</head>", 1)

    for name in JS_FILES:
        tag = f'<script src="js/{name}"></script>'
        if html.count(tag) != 1:
            raise ValueError(f"renderer script marker missing exactly once: {tag}")
        html = html.replace(tag, _inline_script(sources[name], f"js/{name}"))

    html = html.replace(
        "</body>",
        _inline_script(exhibit_js, "exhibition-demo/src/exhibit.js") + "\n</body>",
        1,
    )
    html = html.replace(
        "<title>AXIS-5 · Robot Arm Control</title>",
        "<title>AXIS-5 · Offline Robot Simulator</title>",
        1,
    )

    # Removing the marked desktop blocks can leave whitespace-only lines.
    html = re.sub(r"^[ \t]+$", "", html, flags=re.M)

    banner = (
        "<!--\n"
        "  AXIS-5 OFFLINE EXHIBITION SIMULATOR (2D tablet edition)\n"
        "  Generated by tools/build_exhibition_demo.py — do not edit this file.\n"
        "  Real desktop UI + real simulator, inlined for offline file:// use.\n"
        "  No spatial viewer, robot-description data or external resources.\n"
        f"  Source fingerprint: {fingerprint}\n"
        "-->\n"
    )
    html = banner + html

    # Acceptance invariants: double-clicking must not fetch anything, and the
    # tablet edition must not contain the desktop 3D viewer or its data.
    leftovers = re.findall(r"<(?:script|link|img|iframe)\b[^>]*(?:src|href)=[\"']([^\"']+)", html, re.I)
    leftovers = [u for u in leftovers if not u.startswith("data:")]
    if leftovers:
        raise ValueError(f"standalone demo still has external resources: {leftovers}")
    for token in ("arm3d", "ARM5_MODEL", "three.min.js", "3D Digital Twin", "URDF 3D"):
        if token in html:
            raise ValueError(f"standalone demo still contains 3D artifact: {token}")
    return html


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("-o", "--output", type=Path, default=DEFAULT_OUT)
    ap.add_argument("--check", action="store_true", help="verify the committed demo is up to date")
    args = ap.parse_args()

    rendered = build()
    if args.check:
        if not args.output.exists():
            print(f"MISSING: {args.output} — run python3 tools/build_exhibition_demo.py", file=sys.stderr)
            return 1
        current = _read(args.output)
        if current != rendered:
            print(
                f"STALE: {args.output} does not match the current UI/simulator sources.\n"
                "Run: python3 tools/build_exhibition_demo.py",
                file=sys.stderr,
            )
            return 1
        print(f"OK: {args.output.name} is current ({len(rendered):,} bytes)")
        return 0

    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(rendered, encoding="utf-8")
    print(f"Built {args.output} ({len(rendered):,} bytes)")
    print("Open it with any modern browser — no server or network needed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Turn arm5_description/urdf/arm5.urdf.xacro into the JSON model used by
the desktop/Android 3D digital twin.

The exhibition app must work offline from file://, so it cannot invoke ROS,
xacro, or a network service. This small build-time xacro subset expander
handles the constructs used by arm5_description (properties, the cyl_link
macro, origins, axes, limits and primitive geometry) and emits a plain JSON
object as a classic browser script.

Usage:
    python3 tools/build_robot_model.py           # regenerate robot-model.js
    python3 tools/build_robot_model.py --check   # fail if it is stale
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
import math
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
XACRO = ROOT / "arm5_description" / "urdf" / "arm5.urdf.xacro"
OUT = ROOT / "desktop-app" / "renderer" / "js" / "robot-model.js"
NS = "{http://www.ros.org/wiki/xacro}"


def _expr(text, env):
    """Evaluate a ${...} expression with a deliberately tiny environment."""
    return eval(text, {"__builtins__": {}}, dict(env, radians=math.radians, pi=math.pi))


def _subst(value, env):
    if value is None:
        return None
    value = value.strip()
    whole = re.fullmatch(r"\$\{(.+)\}", value)
    if whole:
        return _expr(whole.group(1), env)
    return re.sub(
        r"\$\{([^}]+)\}",
        lambda m: str(_expr(m.group(1), env)),
        value,
    )


def _floats(value, count, default=0.0):
    if value is None:
        return [float(default)] * count
    vals = [float(x) for x in str(value).split()]
    if len(vals) != count:
        raise ValueError(f"expected {count} numbers, got {value!r}")
    return vals


def _local(tag):
    return tag.rsplit("}", 1)[-1]


def _expand(root):
    """Expand the xacro property/macro subset used by arm5.urdf.xacro."""
    env = {}
    macros = {}

    for node in list(root):
        if node.tag == NS + "property":
            value = _subst(node.attrib.get("value"), env)
            if isinstance(value, str):
                try:
                    value = float(value)
                except ValueError:
                    pass
            env[node.attrib["name"]] = value
        elif node.tag == NS + "macro":
            macros[node.attrib["name"]] = (node.attrib.get("params", ""), list(node))

    def bind_params(spec, call, caller_env):
        local = dict(caller_env)
        for token in spec.split():
            if ":=" in token:
                name, default = token.split(":=", 1)
                local[name] = _subst(call.attrib[name] if name in call.attrib else default, caller_env if name in call.attrib else local)
            else:
                name = token
                if name not in call.attrib:
                    raise ValueError(f"missing macro argument {name!r}")
                local[name] = _subst(call.attrib[name], caller_env)
        return local

    def expand_node(template, local_env):
        node = copy.deepcopy(template)
        for key, value in list(node.attrib.items()):
            node.attrib[key] = str(_subst(value, local_env))
        if node.text and "${" in node.text:
            node.text = str(_subst(node.text, local_env))
        for child in list(node):
            if child.tag.startswith(NS):
                raise ValueError(f"nested xacro tag not supported inside macro: {child.tag}")
            expanded = expand_node(child, local_env)
            node.remove(child)
            node.append(expanded)
        return node

    def walk(parent, scope):
        for child in list(parent):
            if child.tag == NS + "property":
                parent.remove(child)
                continue
            if child.tag == NS + "macro":
                parent.remove(child)
                continue
            if child.tag == NS + "arg":
                parent.remove(child)
                continue
            if child.tag.startswith(NS):
                name = _local(child.tag)
                if name not in macros:
                    raise ValueError(f"unknown xacro macro {name!r}")
                spec, template_nodes = macros[name]
                local_env = bind_params(spec, child, scope)
                idx = list(parent).index(child)
                parent.remove(child)
                for offset, tmpl in enumerate(template_nodes):
                    parent.insert(idx + offset, expand_node(tmpl, local_env))
                continue
            for key, value in list(child.attrib.items()):
                child.attrib[key] = str(_subst(value, scope))
            if child.text and "${" in child.text:
                child.text = str(_subst(child.text, scope))
            walk(child, scope)

    walk(root, env)
    return env


def build_model():
    source = XACRO.read_bytes()
    root = ET.fromstring(source)
    props = _expand(root)
    if root.tag != "robot":
        raise ValueError("xacro root must be <robot>")

    materials = {}
    for mat in root.findall("material"):
        color = mat.find("color")
        if color is not None:
            materials[mat.attrib["name"]] = _floats(color.attrib.get("rgba"), 4, 1.0)

    links = []
    for link in root.findall("link"):
        visuals = []
        for visual in link.findall("visual"):
            origin = visual.find("origin")
            geom = visual.find("geometry")
            if geom is None or len(list(geom)) == 0:
                continue
            shape = list(geom)[0]
            kind = _local(shape.tag)
            geometry = {"type": kind}
            if kind == "cylinder":
                geometry["radius"] = float(shape.attrib["radius"])
                geometry["length"] = float(shape.attrib["length"])
            elif kind == "box":
                geometry["size"] = _floats(shape.attrib["size"], 3)
            elif kind == "sphere":
                geometry["radius"] = float(shape.attrib["radius"])
            elif kind == "mesh":
                geometry["filename"] = shape.attrib.get("filename", "")
                if shape.attrib.get("scale"):
                    geometry["scale"] = _floats(shape.attrib["scale"], 3)
            else:
                raise ValueError(f"unsupported geometry {kind!r}")
            mat = visual.find("material")
            material = mat.attrib.get("name") if mat is not None else None
            visuals.append({
                "xyz": _floats(origin.attrib.get("xyz") if origin is not None else None, 3),
                "rpy": _floats(origin.attrib.get("rpy") if origin is not None else None, 3),
                "geometry": geometry,
                "material": material,
            })
        links.append({"name": link.attrib["name"], "visuals": visuals})

    joints = []
    for joint in root.findall("joint"):
        parent = joint.find("parent")
        child = joint.find("child")
        origin = joint.find("origin")
        axis = joint.find("axis")
        limit = joint.find("limit")
        item = {
            "name": joint.attrib["name"],
            "type": joint.attrib["type"],
            "parent": parent.attrib["link"] if parent is not None else "",
            "child": child.attrib["link"] if child is not None else "",
            "xyz": _floats(origin.attrib.get("xyz") if origin is not None else None, 3),
            "rpy": _floats(origin.attrib.get("rpy") if origin is not None else None, 3),
            "axis": _floats(axis.attrib.get("xyz") if axis is not None else None, 3),
        }
        if limit is not None:
            item["limit"] = {
                "lower": float(limit.attrib.get("lower", "0")),
                "upper": float(limit.attrib["upper"]) if "upper" in limit.attrib else 0.0,
                "effort": float(limit.attrib.get("effort", "0")),
                "velocity": float(limit.attrib.get("velocity", "0")),
            }
        joints.append(item)

    link_names = {link["name"] for link in links}
    for joint in joints:
        if joint["parent"] not in link_names or joint["child"] not in link_names:
            raise ValueError(f"joint {joint['name']} refers to an unknown link")

    return {
        "name": root.attrib.get("name", "arm5"),
        "source": "arm5_description/urdf/arm5.urdf.xacro",
        "sourceSha256": hashlib.sha256(source).hexdigest(),
        "units": "meters",
        "properties": {k: props[k] for k in sorted(props)},
        "materials": materials,
        "links": links,
        "joints": joints,
    }


def render():
    model = build_model()
    payload = json.dumps(model, indent=2, ensure_ascii=False)
    return (
        "/* SPDX-License-Identifier: MIT\n"
        " * GENERATED by tools/build_robot_model.py — do not edit.\n"
        " * Source: arm5_description/urdf/arm5.urdf.xacro\n"
        f" * Source SHA-256: {model['sourceSha256']}\n"
        " * Units: metres. The 3D renderer maps firmware joint angles onto this\n"
        " * URDF hierarchy; no ROS/xacro runtime is needed in the browser.\n"
        " */\n"
        f"const ARM5_MODEL = {payload};\n"
        "if (typeof window !== \"undefined\") window.ARM5_MODEL = ARM5_MODEL;\n"
    )


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--check", action="store_true")
    args = ap.parse_args()
    rendered = render()
    if args.check:
        if not OUT.exists():
            print(f"MISSING: {OUT} — run python3 tools/build_robot_model.py", file=sys.stderr)
            return 1
        if OUT.read_text(encoding="utf-8") != rendered:
            print(f"STALE: {OUT} — run python3 tools/build_robot_model.py", file=sys.stderr)
            return 1
        print(f"OK: {OUT.name} matches arm5.urdf.xacro")
        return 0
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(rendered, encoding="utf-8")
    model = build_model()
    print(f"Built {OUT} ({len(model['links'])} links, {len(model['joints'])} joints)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

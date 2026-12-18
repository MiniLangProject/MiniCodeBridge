#!/usr/bin/env python3
"""Build native clients with an explicitly selected MiniLang compiler.

Python is a build-time helper only. The generated connector is native MiniLang.
No compiler or dependency is fetched implicitly.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import struct
import subprocess
import sys
from pathlib import Path


def build() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--compiler", default=os.environ.get("MINILANG_COMPILER"))
    parser.add_argument("--stdlib", default=os.environ.get("MINILANG_STDLIB"))
    parser.add_argument("--target", choices=("linux-x64", "windows-x64", "all"), default="all")
    parser.add_argument("--output-dir", type=Path, default=Path(__file__).parent / "build")
    parser.add_argument("--test", action="store_true", help="Build and run native protocol tests on the host target")
    options = parser.parse_args()
    if not options.compiler:
        parser.error("pass --compiler or set MINILANG_COMPILER to a native compiler or mlc_win64.py")
    root = Path(__file__).resolve().parent
    compiler = Path(options.compiler).resolve()
    if not compiler.is_file():
        parser.error(f"compiler does not exist: {compiler}")
    stdlib = Path(options.stdlib).resolve() if options.stdlib else compiler.parent
    if not (stdlib / "std" / "tls.ml").is_file():
        parser.error("--stdlib must name the directory containing the matching std/ library")
    command = [sys.executable, str(compiler)] if compiler.suffix == ".py" else [str(compiler)]
    version = subprocess.run(command + ["--version"], capture_output=True, text=True, check=True).stdout.strip()
    revision = subprocess.run(["git", "-C", str(stdlib), "rev-parse", "HEAD"], capture_output=True, text=True)
    options.output_dir.mkdir(parents=True, exist_ok=True)
    output_dir = options.output_dir.resolve()
    targets = ["linux-x64", "windows-x64"] if options.target == "all" else [options.target]
    artifacts = []
    jobs = []
    for target in targets:
        jobs.append((target, "minicodebridge-agent" + (".exe" if target == "windows-x64" else ""), "main.ml", "connector", []))
        if target == "windows-x64":
            jobs.append((target, "minicodebridge.exe", "tray.ml", "tray", ["--subsystem", "windows"]))
    for target, name, source, role, extra in jobs:
        output = output_dir / name
        temporary = output_dir / (name + ".building")
        subprocess.run(command + [str(root / "src" / source), str(temporary), "--target", target,
                                  "-I", str(stdlib), "-I", str(root / "src"), *extra], check=True)
        raw = temporary.read_bytes()
        if target == "linux-x64":
            temporary.chmod(0o755)
            if not raw.startswith(b"\x7fELF"):
                raise RuntimeError("compiler did not emit ELF")
        else:
            if not raw.startswith(b"MZ"):
                raise RuntimeError("compiler did not emit PE")
            pe = struct.unpack_from("<I", raw, 0x3C)[0]
            subsystem = struct.unpack_from("<H", raw, pe + 24 + 68)[0]
            if subsystem != (2 if role == "tray" else 3):
                raise RuntimeError(f"incorrect Windows subsystem for {name}: {subsystem}")
        temporary.replace(output)
        artifacts.append({"file": name, "target": target, "role": role, "bytes": len(raw),
                          "sha256": hashlib.sha256(raw).hexdigest()})
    info = {"project": "MiniCodeBridge", "version": "0.1.9", "compiler": version,
            "compiler_commit": revision.stdout.strip() if revision.returncode == 0 else None,
            "artifacts": artifacts}
    (output_dir / "build-info.json").write_text(json.dumps(info, indent=2) + "\n")
    if options.test:
        if platform.machine().lower() not in {"x86_64", "amd64"}:
            parser.error("native tests require an x64 host")
        host_target = "windows-x64" if os.name == "nt" else "linux-x64"
        tests = ["protocol", "desktop_protocol", "monitoring", "codex_policy", "media", "policy"]
        if host_target == "windows-x64":
            tests.append("desktop_text")
        for source in tests:
            test = output_dir / (source + "-tests" + (".exe" if os.name == "nt" else ""))
            subprocess.run(command + [str(root / "tests" / (source + ".ml")), str(test), "--target", host_target,
                                      "-I", str(stdlib), "-I", str(root / "src")], check=True)
            if os.name != "nt":
                test.chmod(0o755)
            subprocess.run([str(test)], check=True)
    print(json.dumps(info, indent=2))


if __name__ == "__main__":
    build()

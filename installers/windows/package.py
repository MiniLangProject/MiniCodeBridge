#!/usr/bin/env python3
"""Create the Windows portable/setup ZIP from verified native build outputs.

This is a release-time helper; neither it nor Python is an installed runtime.
Only the explicit payload below can enter a package. User configuration, logs,
compiler outputs other than the two named executables, and transcripts are not
discovered or copied.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import struct
import tempfile
import zipfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = Path(__file__).resolve().parent
GUI_NAME = "minicodebridge.exe"
CLI_NAME = "minicodebridge-agent.exe"


def read_regular(path: Path) -> bytes:
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"Expected a regular, non-symlink file: {path}")
    return path.read_bytes()


def validate_pe(raw: bytes, name: str, subsystem: int) -> None:
    """Check the architecture/subsystem without executing the supplied binary."""
    if len(raw) < 64 or raw[:2] != b"MZ":
        raise ValueError(f"{name} is not a PE executable")
    pe = struct.unpack_from("<I", raw, 60)[0]
    if pe < 64 or pe + 94 > len(raw) or raw[pe:pe + 4] != b"PE\0\0":
        raise ValueError(f"{name} has an invalid PE header")
    machine, optional_size = struct.unpack_from("<H", raw, pe + 4)[0], struct.unpack_from("<H", raw, pe + 20)[0]
    if optional_size < 70 or pe + 24 + optional_size > len(raw):
        raise ValueError(f"{name} has a truncated PE optional header")
    magic = struct.unpack_from("<H", raw, pe + 24)[0]
    actual_subsystem = struct.unpack_from("<H", raw, pe + 24 + 68)[0]
    if machine != 0x8664 or magic != 0x20B or actual_subsystem != subsystem:
        raise ValueError(f"{name} must be native x64 PE32+ with subsystem {subsystem}")


def collect_payload(build_dir: Path) -> tuple[str, dict[str, bytes]]:
    manifest_raw = read_regular(build_dir / "build-info.json")
    manifest = json.loads(manifest_raw)
    if not isinstance(manifest, dict):
        raise ValueError("build-info.json must contain a JSON object")
    version = manifest.get("version")
    if manifest.get("project") != "MiniCodeBridge" or not isinstance(version, str) or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise ValueError("build-info.json must identify MiniCodeBridge and a numeric release version")
    artifacts = manifest.get("artifacts")
    if not isinstance(artifacts, list) or not all(isinstance(item, dict) for item in artifacts):
        raise ValueError("build-info.json has no valid artifact list")
    payload = {"build-info.json": manifest_raw}
    for name, subsystem, required in ((GUI_NAME, 2, True), (CLI_NAME, 3, False)):
        path = build_dir / name
        if not required and not path.exists() and not path.is_symlink():
            continue
        raw = read_regular(path)
        matches = [item for item in artifacts if item.get("file") == name]
        if len(matches) != 1:
            raise ValueError(f"build-info.json must contain exactly one entry for {name}")
        entry = matches[0]
        if (entry.get("target") != "windows-x64" or entry.get("bytes") != len(raw)
                or entry.get("sha256") != hashlib.sha256(raw).hexdigest()):
            raise ValueError(f"{name} does not match build-info.json; rebuild before packaging")
        validate_pe(raw, name, subsystem)
        payload[name] = raw
    for name in ("install.ps1", "uninstall.ps1", "common.ps1", "README.md"):
        payload[name] = read_regular(SCRIPTS / name)
    for name in ("LICENSE", "NOTICE"):
        payload[name] = read_regular(ROOT / name)
    package_manifest = {"format": 1, "project": "MiniCodeBridge", "version": version,
                        "files": {name: hashlib.sha256(raw).hexdigest() for name, raw in sorted(payload.items())}}
    payload["package-manifest.json"] = (json.dumps(package_manifest, indent=2) + "\n").encode("utf-8")
    return version, payload


def create_package(build_dir: Path, output_dir: Path) -> Path:
    version, payload = collect_payload(build_dir)
    basename = f"MiniCodeBridge-native{version}-windows-x64"
    output_dir.mkdir(parents=True, exist_ok=True)
    destination = output_dir / f"{basename}.zip"
    handle, temporary = tempfile.mkstemp(prefix=".minicodebridge-package-", suffix=".zip", dir=output_dir)
    os.close(handle)
    try:
        with zipfile.ZipFile(temporary, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
            for name, raw in sorted(payload.items()):
                item = zipfile.ZipInfo(f"{basename}/{name}", (1980, 1, 1, 0, 0, 0))
                item.create_system = 3
                item.compress_type = zipfile.ZIP_DEFLATED
                item.external_attr = 0o100644 << 16
                archive.writestr(item, raw)
        Path(temporary).replace(destination)
    finally:
        Path(temporary).unlink(missing_ok=True)
    digest = hashlib.sha256(destination.read_bytes()).hexdigest()
    destination.with_suffix(".zip.sha256").write_text(f"{digest}  {destination.name}\n", encoding="ascii")
    return destination


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build-dir", type=Path, default=ROOT / "client" / "build")
    parser.add_argument("--output-dir", type=Path,
                        help="Defaults to BUILD_DIR/packages (normally ignored by git)")
    options = parser.parse_args()
    try:
        output = create_package(options.build_dir, options.output_dir or options.build_dir / "packages")
    except (OSError, ValueError, KeyError, TypeError) as error:
        parser.exit(1, f"Packaging failed: {error}\n")
    print(output)
    print(output.with_suffix(".zip.sha256"))


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Create a deterministic Linux native/service tar.gz from verified build outputs.

This is a release-time helper; Python is neither packaged nor needed by the
installed connector. The archive keeps the repository's relative layout so
installers/linux/install.sh finds client/build/minicodebridge-agent by default.
Only the explicit payload below is read. No executable is run by this helper.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import json
import os
import re
import stat
import struct
import tarfile
import tempfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
BINARY_NAME = "minicodebridge-agent"
BINARY_PATH = "client/build/" + BINARY_NAME
MANIFEST_PATH = "client/build/build-info.json"
SOURCE_FILES = (
    "LICENSE", "NOTICE", "client/README.md", "installers/linux/README.md",
    "installers/linux/install.sh", "installers/linux/uninstall.sh",
    "installers/linux/common.sh", "installers/linux/minicodebridge-agent.service.in",
)
EXECUTABLE_FILES = {BINARY_PATH, "installers/linux/install.sh", "installers/linux/uninstall.sh"}
MAX_SOURCE_BYTES = 128 * 1024 * 1024


def reject_symlinks(path: Path) -> None:
    """Keep explicit package inputs and output directories off symlink paths."""
    for component in (path, *path.parents):
        if component.is_symlink():
            raise ValueError(f"Expected a non-symlink path: {component}")


def read_regular(path: Path, limit: int = MAX_SOURCE_BYTES) -> bytes:
    path = path.absolute()
    reject_symlinks(path)
    before = path.stat()
    if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_size > limit:
        raise ValueError(f"Expected a bounded regular file with one link: {path}")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    descriptor = os.open(path, flags)
    with os.fdopen(descriptor, "rb") as source:
        opened = os.fstat(source.fileno())
        if (not stat.S_ISREG(opened.st_mode) or opened.st_nlink != 1
                or (opened.st_dev, opened.st_ino) != (before.st_dev, before.st_ino)):
            raise ValueError(f"Package source changed while opening: {path}")
        raw = source.read(limit + 1)
        after = os.fstat(source.fileno())
    if len(raw) > limit or after.st_size != len(raw) or opened.st_mtime_ns != after.st_mtime_ns:
        raise ValueError(f"Package source changed or exceeded its limit: {path}")
    return raw


def validate_elf(raw: bytes) -> None:
    """Check x64 executable headers and load ranges without executing the file."""
    if len(raw) < 64 or raw[:4] != b"\x7fELF":
        raise ValueError("minicodebridge-agent is not an ELF executable")
    if raw[4:7] != b"\x02\x01\x01" or raw[7] not in (0, 3):
        raise ValueError("minicodebridge-agent must be a little-endian Linux ELF64 executable")
    (_, kind, machine, version, entry, program_offset, _, _, header_size,
     program_size, program_count, _, _, _) = struct.unpack_from("<16sHHIQQQIHHHHHH", raw)
    if kind not in (2, 3) or machine != 62 or version != 1 or header_size != 64:
        raise ValueError("minicodebridge-agent must be a native x64 ELF executable")
    if (program_size != 56 or not 0 < program_count < 65535 or program_offset < 64
            or program_offset + program_count * program_size > len(raw)):
        raise ValueError("minicodebridge-agent has an invalid or truncated ELF program table")
    executable_entry = False
    for index in range(program_count):
        segment, flags, offset, virtual, _, size, memory_size, alignment = struct.unpack_from(
            "<IIQQQQQQ", raw, program_offset + index * program_size)
        if offset > len(raw) or size > len(raw) - offset:
            raise ValueError("minicodebridge-agent has a truncated ELF segment")
        if segment == 1:
            if size > memory_size or virtual + memory_size > 2**64:
                raise ValueError("minicodebridge-agent has an invalid ELF load range")
            if alignment > 1 and (alignment & (alignment - 1) or offset % alignment != virtual % alignment):
                raise ValueError("minicodebridge-agent has an invalid ELF segment alignment")
            if flags & 1 and virtual <= entry < virtual + size:
                executable_entry = True
    if not executable_entry:
        raise ValueError("minicodebridge-agent has no entry point in a file-backed executable ELF segment")


def unique_json_object(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("build-info.json contains a duplicate JSON key")
        result[key] = value
    return result


def collect_payload(build_dir: Path, *, source_root: Path = ROOT) -> tuple[str, dict[str, bytes]]:
    manifest_raw = read_regular(build_dir / "build-info.json", 1024 * 1024)
    manifest = json.loads(manifest_raw, object_pairs_hook=unique_json_object)
    if not isinstance(manifest, dict):
        raise ValueError("build-info.json must contain a JSON object")
    version = manifest.get("version")
    if (manifest.get("project") != "MiniCodeBridge" or not isinstance(version, str)
            or not re.fullmatch(r"[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}", version)):
        raise ValueError("build-info.json must identify MiniCodeBridge and a numeric release version")
    artifacts = manifest.get("artifacts")
    if not isinstance(artifacts, list) or not all(isinstance(item, dict) for item in artifacts):
        raise ValueError("build-info.json has no valid artifact list")
    matches = [item for item in artifacts if item.get("file") == BINARY_NAME]
    if len(matches) != 1:
        raise ValueError("build-info.json must contain exactly one entry for minicodebridge-agent")
    entry = matches[0]
    raw = read_regular(build_dir / BINARY_NAME)
    if (entry.get("target") != "linux-x64" or entry.get("role") != "connector"
            or type(entry.get("bytes")) is not int or entry["bytes"] != len(raw)
            or entry.get("sha256") != hashlib.sha256(raw).hexdigest()):
        raise ValueError("minicodebridge-agent does not match build-info.json; rebuild before packaging")
    validate_elf(raw)
    payload = {BINARY_PATH: raw, MANIFEST_PATH: manifest_raw}
    for name in SOURCE_FILES:
        payload[name] = read_regular(source_root / name)
    integrity = {"format": 1, "project": "MiniCodeBridge", "version": version, "target": "linux-x64",
                 "files": {name: hashlib.sha256(data).hexdigest() for name, data in sorted(payload.items())}}
    payload["package-manifest.json"] = (json.dumps(integrity, indent=2) + "\n").encode("utf-8")
    return version, payload


def tar_member(name: str, mode: int, size: int = 0, *, directory: bool = False) -> tarfile.TarInfo:
    item = tarfile.TarInfo(name + "/" if directory else name)
    item.type = tarfile.DIRTYPE if directory else tarfile.REGTYPE
    item.mode = mode
    item.size = size
    item.mtime = 0
    item.uid = item.gid = 0
    item.uname = item.gname = ""
    return item


def create_package(build_dir: Path, output_dir: Path, *, source_root: Path = ROOT) -> Path:
    version, payload = collect_payload(build_dir, source_root=source_root)
    basename = f"MiniCodeBridge-native{version}-linux-x64"
    output_dir = output_dir.absolute()
    reject_symlinks(output_dir)
    destination = output_dir / f"{basename}.tar.gz"
    checksum = destination.with_suffix(".gz.sha256")
    for path in (destination, checksum):
        reject_symlinks(path)
        if path.exists() and not path.is_file():
            raise ValueError(f"Package output is not a regular file: {path}")
    output_dir.mkdir(parents=True, exist_ok=True)
    reject_symlinks(output_dir)
    temporary_paths = []
    try:
        descriptor, temporary = tempfile.mkstemp(prefix=".minicodebridge-package-", suffix=".tar.gz", dir=output_dir)
        temporary_paths.append(Path(temporary))
        directories = {basename}
        for name in payload:
            directories.update(f"{basename}/{parent.as_posix()}" for parent in Path(name).parents if str(parent) != ".")
        with os.fdopen(descriptor, "wb") as target:
            # Empty gzip filename and zero mtime prevent host paths/times from
            # changing the bytes. Explicit TarInfo avoids filesystem metadata.
            with gzip.GzipFile(filename="", mode="wb", fileobj=target, compresslevel=9, mtime=0) as compressed:
                with tarfile.open(fileobj=compressed, mode="w", format=tarfile.USTAR_FORMAT) as archive:
                    for directory in sorted(directories):
                        archive.addfile(tar_member(directory, 0o755, directory=True))
                    for name, raw in sorted(payload.items()):
                        mode = 0o755 if name in EXECUTABLE_FILES else 0o644
                        archive.addfile(tar_member(f"{basename}/{name}", mode, len(raw)), io.BytesIO(raw))
        digest = hashlib.sha256(Path(temporary).read_bytes()).hexdigest()
        descriptor, checksum_temporary = tempfile.mkstemp(prefix=".minicodebridge-checksum-", dir=output_dir)
        temporary_paths.append(Path(checksum_temporary))
        with os.fdopen(descriptor, "w", encoding="ascii", newline="\n") as target:
            target.write(f"{digest}  {destination.name}\n")
        for path in temporary_paths:
            path.chmod(0o644)
        Path(temporary).replace(destination)
        Path(checksum_temporary).replace(checksum)
    finally:
        for path in temporary_paths:
            path.unlink(missing_ok=True)
    return destination


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build-dir", type=Path, default=ROOT / "client" / "build")
    parser.add_argument("--output-dir", type=Path, help="Defaults to BUILD_DIR/packages (normally ignored by git)")
    options = parser.parse_args()
    try:
        output = create_package(options.build_dir, options.output_dir or options.build_dir / "packages")
    except (OSError, ValueError, TypeError, tarfile.TarError) as error:
        parser.exit(1, f"Packaging failed: {error}\n")
    print(output)
    print(output.with_suffix(".gz.sha256"))


if __name__ == "__main__":
    main()

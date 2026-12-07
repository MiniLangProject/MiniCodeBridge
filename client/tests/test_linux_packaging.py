"""Linux release archive checks using synthetic ELF bytes, never executed."""
from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import shutil
import struct
import tarfile
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("mcb_linux_package", ROOT / "installers/linux/package.py")
PACKAGE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PACKAGE)


def elf_fixture(*, machine: int = 62, kind: int = 2) -> bytes:
    raw = bytearray(256)
    identity = b"\x7fELF\x02\x01\x01" + bytes(9)
    struct.pack_into("<16sHHIQQQIHHHHHH", raw, 0, identity, kind, machine, 1,
                     0x400080, 64, 0, 0, 64, 56, 1, 0, 0, 0)
    struct.pack_into("<IIQQQQQQ", raw, 64, 1, 5, 0, 0x400000, 0x400000, len(raw), len(raw), 4096)
    return bytes(raw)


class LinuxPackage(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="minicodebridge-linux-package-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.source = self.root / "source checkout"
        for name in PACKAGE.SOURCE_FILES:
            destination = self.source / name
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / name, destination)
        self.build = self.root / "build with spaces [fixture]"
        self.build.mkdir()
        self.manifest = {"project": "MiniCodeBridge", "version": "0.1.3", "compiler": "fixture-compiler",
                         "compiler_commit": "fixture-revision", "artifacts": []}
        self.binary = self.build / "minicodebridge-agent"
        self.add_binary(elf_fixture())

    def save_manifest(self):
        (self.build / "build-info.json").write_text(json.dumps(self.manifest), encoding="utf-8")

    def add_binary(self, raw):
        self.binary.write_bytes(raw)
        self.manifest["artifacts"] = [{"file": "minicodebridge-agent", "target": "linux-x64", "role": "connector",
                                       "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}]
        self.save_manifest()

    def create_package(self, output=None):
        return PACKAGE.create_package(self.build, output or self.root / "packages", source_root=self.source)

    def collect_payload(self):
        return PACKAGE.collect_payload(self.build, source_root=self.source)

    def test_exact_allowlisted_layout_checksums_and_permissions(self):
        for name in ("agent.json", "service.env", "debug.log", "protocol-tests", "minicodebridge.exe"):
            (self.build / name).write_bytes(b"private fixture never to be packaged")
        output = self.create_package()
        expected = set(PACKAGE.SOURCE_FILES) | {PACKAGE.BINARY_PATH, PACKAGE.MANIFEST_PATH, "package-manifest.json"}
        prefix = "MiniCodeBridge-native0.1.3-linux-x64/"
        with tarfile.open(output, "r:gz") as archive:
            files = {member.name: member for member in archive.getmembers() if member.isfile()}
            self.assertEqual(set(files), {prefix + name for name in expected})
            self.assertEqual(len(files), len(expected))
            integrity = json.loads(archive.extractfile(prefix + "package-manifest.json").read())
            self.assertEqual(set(integrity["files"]), expected - {"package-manifest.json"})
            self.assertEqual(integrity["target"], "linux-x64")
            for name, digest in integrity["files"].items():
                raw = archive.extractfile(prefix + name).read()
                self.assertEqual(digest, hashlib.sha256(raw).hexdigest())
                self.assertNotIn(b"private fixture", raw)
            for member in archive.getmembers():
                self.assertTrue(member.isfile() or member.isdir())
                self.assertEqual((member.uid, member.gid, member.mtime, member.uname, member.gname), (0, 0, 0, "", ""))
                relative = member.name.removeprefix(prefix)
                self.assertEqual(member.mode, 0o755 if member.isdir() or relative in PACKAGE.EXECUTABLE_FILES else 0o644)
                self.assertFalse(member.name.startswith("/"))
                self.assertNotIn("..", Path(member.name).parts)
        digest = hashlib.sha256(output.read_bytes()).hexdigest()
        self.assertEqual(output.with_suffix(".gz.sha256").read_text(), f"{digest}  {output.name}\n")
        self.assertEqual(list(output.parent.glob(".minicodebridge-*")), [])

    def test_repo_layout_preserves_default_installer_binary_path(self):
        output = self.create_package()
        prefix = "MiniCodeBridge-native0.1.3-linux-x64/"
        with tarfile.open(output, "r:gz") as archive:
            installer = Path(prefix + "installers/linux/install.sh")
            default_binary = os.path.normpath(installer.parent / "../../client/build/minicodebridge-agent")
            self.assertEqual(archive.extractfile(default_binary).read(), elf_fixture())
            self.assertNotIn("package.py", [Path(member.name).name for member in archive.getmembers()])

    def test_repeated_builds_ignore_source_metadata_and_output_directory(self):
        first = self.create_package(self.root / "first").read_bytes()
        for name in PACKAGE.SOURCE_FILES:
            path = self.source / name
            os.utime(path, (123456, 123456))
            path.chmod(0o600)
        os.utime(self.binary, (654321, 654321))
        self.binary.chmod(0o600)
        second = self.create_package(self.root / "second").read_bytes()
        self.assertEqual(first, second)
        self.assertEqual(first[4:8], bytes(4), "gzip timestamp must be fixed")
        self.assertEqual(first[3] & 8, 0, "gzip must not leak the temporary archive filename")

    def test_tampered_binary_fails_before_output_directory_creation(self):
        self.binary.write_bytes(elf_fixture() + b"tampering")
        with self.assertRaisesRegex(ValueError, "does not match"):
            self.create_package()
        self.assertFalse((self.root / "packages").exists())

    def test_wrong_target_role_size_and_hash_are_rejected(self):
        original = dict(self.manifest["artifacts"][0])
        for key, value in (("target", "windows-x64"), ("role", "tray"), ("bytes", True),
                           ("bytes", 0), ("sha256", "0" * 64)):
            with self.subTest(key=key, value=value):
                self.manifest["artifacts"][0] = {**original, key: value}
                self.save_manifest()
                with self.assertRaisesRegex(ValueError, "does not match"):
                    self.collect_payload()

    def test_wrong_architecture_class_byte_order_and_kind_are_rejected(self):
        variants = [elf_fixture(machine=183), elf_fixture(kind=1), b"not an executable"]
        for offset, value in ((4, 1), (5, 2), (6, 0), (7, 9)):
            changed = bytearray(elf_fixture())
            changed[offset] = value
            variants.append(bytes(changed))
        for raw in variants:
            with self.subTest(prefix=raw[:20]):
                self.add_binary(raw)
                with self.assertRaisesRegex(ValueError, "ELF"):
                    self.collect_payload()

    def test_truncated_headers_segments_and_invalid_entry_are_rejected(self):
        variants = [elf_fixture()[:63], elf_fixture()[:119], elf_fixture()[:200]]
        for offset, format_, value in ((32, "Q", 999999), (54, "H", 0), (56, "H", 0),
                                        (24, "Q", 0), (96, "Q", 500), (104, "Q", 1), (112, "Q", 3)):
            changed = bytearray(elf_fixture())
            struct.pack_into("<" + format_, changed, offset, value)
            variants.append(bytes(changed))
        for raw in variants:
            with self.subTest(length=len(raw), header=raw[24:64]):
                self.add_binary(raw)
                with self.assertRaisesRegex(ValueError, "ELF"):
                    self.collect_payload()

    def test_missing_duplicate_and_external_artifact_names_are_rejected(self):
        entry = self.manifest["artifacts"][0]
        for artifacts in ([], [entry, entry], [{**entry, "file": "../private.json"}]):
            with self.subTest(artifacts=artifacts):
                self.manifest["artifacts"] = artifacts
                self.save_manifest()
                with self.assertRaisesRegex(ValueError, "exactly one entry"):
                    self.collect_payload()

    def test_unrelated_manifest_artifacts_are_metadata_only(self):
        self.manifest["artifacts"].append({"file": "../private.json", "target": "windows-x64"})
        self.save_manifest()
        _, payload = self.collect_payload()
        self.assertNotIn("../private.json", payload)
        self.assertEqual(payload[PACKAGE.MANIFEST_PATH], (self.build / "build-info.json").read_bytes())

    def test_invalid_project_version_and_duplicate_json_fields_are_rejected(self):
        for changes in ({"project": "AnotherProject"}, {"version": "../../escape"},
                        {"version": "1.2.3\n"}, {"version": "1" * 100 + ".2.3"}):
            with self.subTest(changes=changes):
                original = self.manifest.copy()
                self.manifest.update(changes)
                self.save_manifest()
                with self.assertRaisesRegex(ValueError, "release version"):
                    self.collect_payload()
                self.manifest = original
        (self.build / "build-info.json").write_text('{"project":"MiniCodeBridge","project":"Other"}')
        with self.assertRaisesRegex(ValueError, "duplicate JSON key"):
            self.collect_payload()

    def test_symlinked_artifact_and_parent_are_rejected(self):
        external = self.root / "external-binary"
        external.write_bytes(elf_fixture())
        self.binary.unlink()
        self.binary.symlink_to(external)
        with self.assertRaisesRegex(ValueError, "non-symlink"):
            self.collect_payload()
        self.binary.unlink()
        self.add_binary(elf_fixture())
        alias = self.root / "aliased-build"
        alias.symlink_to(self.build, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "non-symlink"):
            PACKAGE.collect_payload(alias, source_root=self.source)

    def test_hardlinked_and_missing_distribution_files_are_rejected(self):
        notice = self.source / "NOTICE"
        duplicate = self.root / "notice-copy"
        os.link(notice, duplicate)
        with self.assertRaisesRegex(ValueError, "one link"):
            self.collect_payload()
        duplicate.unlink()
        notice.unlink()
        with self.assertRaises(FileNotFoundError):
            self.create_package()
        self.assertFalse((self.root / "packages").exists())

    def test_checksum_symlink_cannot_overwrite_an_external_file(self):
        output = self.root / "packages"
        output.mkdir()
        external = self.root / "keep.txt"
        external.write_text("keep this file")
        (output / "MiniCodeBridge-native0.1.3-linux-x64.tar.gz.sha256").symlink_to(external)
        with self.assertRaisesRegex(ValueError, "non-symlink"):
            self.create_package()
        self.assertEqual(external.read_text(), "keep this file")
        self.assertFalse((output / "MiniCodeBridge-native0.1.3-linux-x64.tar.gz").exists())


if __name__ == "__main__":
    unittest.main()

"""Exercise archive boundaries without installing or running the Windows app."""
from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import shutil
import struct
import subprocess
import tempfile
import unittest
import zipfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
WINDOWS = ROOT / "installers" / "windows"
SPEC = importlib.util.spec_from_file_location("mcb_windows_package", WINDOWS / "package.py")
PACKAGE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PACKAGE)
POWERSHELL = shutil.which("pwsh") or shutil.which("powershell")


def pe_fixture(subsystem: int, *, machine: int = 0x8664) -> bytes:
    raw = bytearray(512)
    raw[:2] = b"MZ"
    struct.pack_into("<I", raw, 60, 64)
    raw[64:68] = b"PE\0\0"
    struct.pack_into("<H", raw, 68, machine)
    struct.pack_into("<H", raw, 84, 240)
    struct.pack_into("<H", raw, 88, 0x20B)
    struct.pack_into("<H", raw, 156, subsystem)
    return bytes(raw)


class WindowsPackage(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.build = self.root / "build with spaces [fixture]"
        self.build.mkdir()
        self.manifest = {"project": "MiniCodeBridge", "version": "0.1.3", "compiler": "fixture-compiler",
                         "compiler_commit": "fixture-revision", "artifacts": []}
        self.add_binary("minicodebridge.exe", pe_fixture(2))

    def save_manifest(self):
        (self.build / "build-info.json").write_text(json.dumps(self.manifest), encoding="utf-8")

    def add_binary(self, name, raw):
        (self.build / name).write_bytes(raw)
        self.manifest["artifacts"] = [entry for entry in self.manifest["artifacts"] if entry["file"] != name]
        self.manifest["artifacts"].append({"file": name, "target": "windows-x64", "bytes": len(raw),
                                           "sha256": hashlib.sha256(raw).hexdigest()})
        self.save_manifest()

    def test_gui_only_zip_has_exact_payload_and_no_configuration(self):
        (self.build / "agent.json").write_text('"secret fixture must not be copied"', encoding="utf-8")
        (self.build / "setup-transcript.txt").write_text("private fixture", encoding="utf-8")
        (self.build / "old-output.exe").write_bytes(pe_fixture(3))
        output = PACKAGE.create_package(self.build, self.root / "packages")
        expected = {"minicodebridge.exe", "build-info.json", "package-manifest.json", "install.ps1",
                    "uninstall.ps1", "common.ps1", "README.md", "LICENSE", "NOTICE"}
        prefix = "MiniCodeBridge-native0.1.3-windows-x64/"
        with zipfile.ZipFile(output) as archive:
            self.assertEqual(set(archive.namelist()), {prefix + name for name in expected})
            integrity = json.loads(archive.read(prefix + "package-manifest.json"))
            self.assertEqual(set(integrity["files"]), expected - {"package-manifest.json"})
            for name, digest in integrity["files"].items():
                self.assertEqual(digest, hashlib.sha256(archive.read(prefix + name)).hexdigest())
        self.assertEqual(output.with_suffix(".zip.sha256").read_text().split()[0],
                         hashlib.sha256(output.read_bytes()).hexdigest())
        self.assertNotIn(b"secret fixture", output.read_bytes())

    def test_optional_cli_is_verified_and_packaged(self):
        self.add_binary("minicodebridge-agent.exe", pe_fixture(3))
        version, payload = PACKAGE.collect_payload(self.build)
        self.assertEqual(version, "0.1.3")
        self.assertEqual(payload["minicodebridge-agent.exe"], pe_fixture(3))

    def test_repeated_build_inputs_produce_identical_archive(self):
        first = PACKAGE.create_package(self.build, self.root / "first").read_bytes()
        second = PACKAGE.create_package(self.build, self.root / "second").read_bytes()
        self.assertEqual(first, second)

    def test_tampered_binary_is_rejected_before_output(self):
        (self.build / "minicodebridge.exe").write_bytes(pe_fixture(2) + b"changed")
        with self.assertRaisesRegex(ValueError, "does not match"):
            PACKAGE.create_package(self.build, self.root / "output")
        self.assertFalse((self.root / "output").exists())

    def test_console_binary_cannot_be_packaged_as_tray(self):
        self.add_binary("minicodebridge.exe", pe_fixture(3))
        with self.assertRaisesRegex(ValueError, "subsystem 2"):
            PACKAGE.collect_payload(self.build)

    def test_gui_binary_cannot_be_packaged_as_cli(self):
        self.add_binary("minicodebridge-agent.exe", pe_fixture(2))
        with self.assertRaisesRegex(ValueError, "subsystem 3"):
            PACKAGE.collect_payload(self.build)

    def test_wrong_architecture_and_truncated_pe_are_rejected(self):
        for raw in (pe_fixture(2, machine=0x14C), b"MZ" + bytes(70), pe_fixture(2)[:100]):
            with self.subTest(length=len(raw)):
                self.add_binary("minicodebridge.exe", raw)
                with self.assertRaises(ValueError):
                    PACKAGE.collect_payload(self.build)

    def test_untrusted_artifact_path_never_selects_an_external_file(self):
        secret = self.root / "agent.json"
        secret.write_text("secret fixture", encoding="utf-8")
        self.manifest["artifacts"][0]["file"] = "../agent.json"
        self.save_manifest()
        with self.assertRaisesRegex(ValueError, "exactly one entry"):
            PACKAGE.collect_payload(self.build)

    def test_duplicate_native_manifest_entry_is_rejected(self):
        self.manifest["artifacts"].append(dict(self.manifest["artifacts"][0]))
        self.save_manifest()
        with self.assertRaisesRegex(ValueError, "exactly one entry"):
            PACKAGE.collect_payload(self.build)

    def test_version_cannot_escape_archive_directory(self):
        self.manifest["version"] = "../../outside"
        self.save_manifest()
        with self.assertRaisesRegex(ValueError, "release version"):
            PACKAGE.collect_payload(self.build)

    def test_symlinked_artifact_is_rejected(self):
        outside = self.root / "outside.exe"
        outside.write_bytes(pe_fixture(2))
        executable = self.build / "minicodebridge.exe"
        executable.unlink()
        try:
            executable.symlink_to(outside)
        except (OSError, NotImplementedError):
            self.skipTest("Host cannot create symlinks for this fixture")
        with self.assertRaisesRegex(ValueError, "non-symlink"):
            PACKAGE.collect_payload(self.build)


@unittest.skipUnless(POWERSHELL, "PowerShell is unavailable; script parsing/helper execution requires pwsh or powershell")
class PowerShellHelpers(unittest.TestCase):
    """No registry writes, process shutdown, installation, or Win32 invocation."""

    def run_powershell(self, source):
        environment = dict(os.environ, MCB_PS_FIXTURE_ROOT=str(WINDOWS))
        result = subprocess.run([POWERSHELL, "-NoProfile", "-NonInteractive", "-Command", source],
                                env=environment, capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_all_setup_scripts_parse_without_execution(self):
        self.run_powershell(r"""
$ErrorActionPreference = 'Stop'
foreach ($name in @('install.ps1', 'uninstall.ps1', 'common.ps1')) {
    $tokens = $null
    $errors = $null
    $path = Join-Path $env:MCB_PS_FIXTURE_ROOT $name
    $null = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errors)
    if ($errors.Count -ne 0) { throw ($errors | Out-String) }
}
""")

    def test_run_ownership_uses_complete_quoted_executable(self):
        self.run_powershell(r"""
$ErrorActionPreference = 'Stop'
. (Join-Path $env:MCB_PS_FIXTURE_ROOT 'common.ps1')
$exe = 'C:\Users\A $dollar & [name]\Programs\MiniCodeBridge\minicodebridge.exe'
$owned = '"' + $exe + '"'
if (-not (Test-McbOwnedRunCommand $owned $exe)) { throw 'Own executable was rejected' }
$customArguments = '--config "C:\private\an apostrophe''s [path] & $dollar\agent.json"'
if (-not (Test-McbOwnedRunCommand ($owned + ' ' + $customArguments) $exe)) { throw 'Custom config was rejected' }
if ((Get-McbRunArguments ($owned + ' ' + $customArguments) $exe) -cne $customArguments) { throw 'Native arguments were changed' }
if ((Get-McbRunArguments $owned $exe) -ne '') { throw 'Default arguments were changed' }
$uncArguments = '--config "\\server\share\private\agent.json"'
if ((Get-McbRunArguments ($owned + ' ' + $uncArguments) $exe) -cne $uncArguments) { throw 'UNC config was changed' }
foreach ($invalid in @(
    ' --desktop-worker connect',
    ' --config "relative.json"',
    ' --config "C:\private\agent.json" --desktop-worker connect',
    ' --config "C:\private\..\agent.json"',
    ' --config "C:\private\.. \agent.json"',
    ' --config "C:\private\agent.json:stream"',
    ' --config "C:\private\"',
    ' --config "\\?\C:\private\agent.json"',
    ' --config "C:\private\agent*.json"',
    ' --config "\\server\share"',
    ' & unexpected.exe'
)) {
    $accepted = $false
    try { $null = Get-McbRunArguments ($owned + $invalid) $exe; $accepted = $true } catch { }
    if ($accepted) { throw 'Unsupported startup arguments were accepted' }
}
foreach ($other in @(
    $exe,
    '"C:\other\minicodebridge.exe"',
    ('"' + $exe + '.other"'),
    ($owned + 'unexpected'),
    'minicodebridge.exe',
    '',
    $null
)) {
    if (Test-McbOwnedRunCommand $other $exe) { throw 'A foreign command was accepted' }
}
""")

    def test_native_shutdown_helper_compiles_without_win32_calls(self):
        self.run_powershell(r"""
$ErrorActionPreference = 'Stop'
$text = [IO.File]::ReadAllText((Join-Path $env:MCB_PS_FIXTURE_ROOT 'common.ps1'))
$match = [regex]::Match($text, "(?s)Add-Type -TypeDefinition @'\r?\n(.*?)\r?\n'@")
if (-not $match.Success) { throw 'Native shutdown helper was not found' }
Add-Type -TypeDefinition $match.Groups[1].Value
""")


if __name__ == "__main__":
    unittest.main()

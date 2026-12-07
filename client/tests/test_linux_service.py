"""Linux user-service installer checks; never start a real host service.

Run with: python3 -m unittest discover -s client/tests -p test_linux_service.py -v
The install/uninstall scripts are exercised against a fake systemctl and a
temporary HOME. systemd-analyze, when available, only parses the generated unit.
Python is a development-test dependency, not an installed connector runtime.
"""
from __future__ import annotations

import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
INSTALLER = ROOT / "installers" / "linux"
UNIT = "minicodebridge-agent.service"
SYNTHETIC_SECRET = "fixture-opencode-secret-do-not-print"


@unittest.skipUnless(sys.platform.startswith("linux") and os.geteuid() != 0,
                     "The per-user installer tests run as an ordinary Linux user")
class LinuxServiceInstaller(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="minicodebridge-service-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.home = self.root / "home space $literal %h"
        self.home.mkdir(mode=0o700)
        self.fake_bin = self.root / "fake-bin"
        self.fake_bin.mkdir(mode=0o700)
        self.systemctl_log = self.root / "systemctl.jsonl"
        self.source = self.root / "source agent"
        self.source.write_text("#!/bin/sh\n# fixture executable; installer must not execute it\nexit 97\n")
        self.source.chmod(0o755)
        fake_systemctl = self.fake_bin / "systemctl"
        fake_systemctl.write_text(f"#!{sys.executable}\n" + '''
import json, os, pathlib, sys
args = sys.argv[1:]
if len(args) < 2 or args[0] != "--user":
    raise SystemExit("The installer attempted a non-user systemctl operation")
with open(os.environ["MCB_TEST_SYSTEMCTL_LOG"], "a") as output:
    output.write(json.dumps(args) + "\\n")
command = args[1]
if os.environ.get("MCB_TEST_SYSTEMCTL_FAILURE") == command:
    raise SystemExit(1)
if command == "show-environment":
    print("UNRELATED_SECRET=fixture-opencode-secret-do-not-print")
elif command not in {"daemon-reload", "enable", "restart", "stop", "disable"}:
    raise SystemExit("Unexpected systemctl command: " + command)
''')
        fake_systemctl.chmod(0o755)
        self.environment = dict(os.environ)
        self.environment.update({"HOME": str(self.home),
                                 "PATH": str(self.fake_bin) + os.pathsep + os.environ.get("PATH", ""),
                                 "MCB_TEST_SYSTEMCTL_LOG": str(self.systemctl_log)})
        self.environment.pop("XDG_CONFIG_HOME", None)
        self.environment.pop("MCB_TEST_SYSTEMCTL_FAILURE", None)
        self.config_home = self.home / ".config"
        self.config = self.config_home / "minicodebridge" / "agent.json"
        self.env_file = self.config_home / "minicodebridge" / "service.env"
        self.unit = self.config_home / "systemd" / "user" / UNIT
        self.manifest = self.unit.parent / ".minicodebridge-agent.install"
        self.binary = self.home / ".local" / "bin" / "minicodebridge-agent"

    def run_script(self, script, *arguments, success=True):
        result = subprocess.run(["bash", str(INSTALLER / script), *map(str, arguments)],
                                env=self.environment, capture_output=True, text=True, timeout=15)
        self.assertNotIn(SYNTHETIC_SECRET, result.stdout + result.stderr)
        if success:
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        else:
            self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        return result

    def install(self, *arguments, **kwargs):
        return self.run_script("install.sh", "--binary", self.source, *arguments, **kwargs)

    def commands(self):
        if not self.systemctl_log.exists():
            return []
        return [json.loads(line) for line in self.systemctl_log.read_text().splitlines()]

    def private_file(self, path, text="fixture-pairing-identity\n"):
        path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
        path.write_text(text)
        path.chmod(0o600)
        return path

    def assert_no_install(self):
        self.assertFalse(self.unit.exists())
        self.assertFalse(self.manifest.exists())
        self.assertFalse(self.binary.exists())
        self.assertEqual(self.commands(), [])

    def test_default_install_is_stopped_native_and_private(self):
        self.install()
        self.assertEqual(self.binary.read_bytes(), self.source.read_bytes())
        self.assertEqual(stat.S_IMODE(self.binary.stat().st_mode), 0o755)
        for path in (self.unit, self.env_file, self.manifest):
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        self.assertFalse(self.config.exists(), "Install must not invent or replace a pairing")
        contents = self.unit.read_text()
        self.assertIn('ExecStart=":' + str(self.binary).replace("%", "%%") + '" connect --config "', contents)
        self.assertIn(str(self.config).replace("%", "%%"), contents)
        self.assertIn("Restart=on-failure\n", contents)
        self.assertIn("WantedBy=default.target\n", contents)
        self.assertNotIn("User=", contents)
        self.assertNotIn("python", contents.lower())
        self.assertEqual(self.commands(), [["--user", "show-environment"], ["--user", "daemon-reload"]])
        self.assertEqual(list(self.home.rglob(".minicodebridge-install.*")), [])

    def test_start_and_login_enable_are_separate_explicit_options(self):
        self.private_file(self.config)
        self.install("--enable")
        self.assertEqual(self.commands()[-1], ["--user", "enable", UNIT])
        self.assertNotIn(["--user", "restart", UNIT], self.commands())
        self.systemctl_log.unlink()
        self.install("--start")
        self.assertEqual(self.commands(), [["--user", "show-environment"],
                                          ["--user", "daemon-reload"], ["--user", "restart", UNIT]])
        self.systemctl_log.unlink()
        self.install("--start", "--enable")
        self.assertEqual(self.commands()[-2:], [["--user", "enable", UNIT], ["--user", "restart", UNIT]])

    def test_start_requires_existing_pairing_before_modifying_files(self):
        self.install("--start", success=False)
        self.assert_no_install()
        self.assertFalse(self.env_file.exists())

    def test_upgrade_preserves_pairing_and_password_file_bytes(self):
        original_pairing = '{"device_id":"original-identity","device_token":"fixture-token"}\n'
        original_env = "CUSTOM_PASSWORD='" + SYNTHETIC_SECRET + "'\n"
        self.private_file(self.config, original_pairing)
        self.private_file(self.env_file, original_env)
        self.install()
        self.source.write_text("#!/bin/sh\n# newer native-executable fixture\nexit 96\n")
        self.systemctl_log.unlink()
        self.install()
        self.assertEqual(self.binary.read_bytes(), self.source.read_bytes())
        self.assertEqual(self.config.read_text(), original_pairing)
        self.assertEqual(self.env_file.read_text(), original_env)
        self.assertEqual(self.commands(), [["--user", "show-environment"], ["--user", "daemon-reload"]])

    def test_uninstall_stops_disables_and_preserves_user_data(self):
        self.private_file(self.config)
        self.private_file(self.env_file, "OPENCODE_PASSWORD='" + SYNTHETIC_SECRET + "'\n")
        opencode_data = self.home / ".local" / "share" / "opencode" / "existing-session.json"
        self.private_file(opencode_data, '{"id":"original-session"}\n')
        snapshots = {path: path.read_bytes() for path in (self.config, self.env_file, opencode_data)}
        self.install("--enable", "--start")
        self.systemctl_log.unlink()
        self.run_script("uninstall.sh")
        self.assertEqual(self.commands(), [["--user", "show-environment"], ["--user", "stop", UNIT],
                                          ["--user", "disable", UNIT], ["--user", "daemon-reload"]])
        self.assertFalse(self.binary.exists())
        self.assertFalse(self.unit.exists())
        self.assertFalse(self.manifest.exists())
        for path, contents in snapshots.items():
            self.assertEqual(path.read_bytes(), contents)
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        self.systemctl_log.unlink()
        self.run_script("uninstall.sh")
        self.assertEqual(self.commands(), [])

    def test_custom_paths_and_xdg_directory_are_recorded_and_removed(self):
        xdg = self.home / "custom settings"
        self.environment["XDG_CONFIG_HOME"] = str(xdg)
        binary_directory = self.home / "custom bin $literal %n"
        config = self.home / 'pairing $USER %n "quoted" \\file.json'
        environment = self.home / 'local auth $USER %n "quoted" file.env'
        self.private_file(config)
        self.private_file(environment, "PRIVATE_PASSWORD='" + SYNTHETIC_SECRET + "'\n")
        self.install("--bin-dir", binary_directory, "--config", config, "--env-file", environment, "--start")
        unit = xdg / "systemd" / "user" / UNIT
        contents = unit.read_text()
        self.assertIn('pairing $USER %%n \\"quoted\\" \\\\file.json', contents)
        self.assertIn('EnvironmentFile=' + str(environment).replace("%", "%%") + '\n', contents)
        self.assertEqual(config.read_text(), "fixture-pairing-identity\n")
        self.assertTrue((binary_directory / "minicodebridge-agent").exists())
        self.run_script("uninstall.sh")
        self.assertFalse((binary_directory / "minicodebridge-agent").exists())
        self.assertFalse(unit.exists())
        self.assertTrue(config.exists())
        self.assertTrue(environment.exists())

    def test_symlink_targets_are_rejected_without_touching_target(self):
        for option, name in (("--config", "config-link"), ("--env-file", "env-link"),
                             ("--binary", "binary-link")):
            with self.subTest(option=option):
                target = self.private_file(self.root / (name + "-target"), "keep this file\n")
                target.chmod(0o700 if option == "--binary" else 0o600)
                link = self.root / name
                link.symlink_to(target)
                result = self.install(option, link, success=False)
                self.assertIn("Symlink", result.stderr)
                self.assertEqual(target.read_text(), "keep this file\n")
                self.assert_no_install()

    def test_upgrade_remembers_custom_paths_when_options_are_omitted(self):
        binary_directory = self.home / "chosen binary directory"
        config = self.private_file(self.home / "chosen config.json", "original custom identity\n")
        environment = self.private_file(self.home / "chosen service.env", "PASSWORD='" + SYNTHETIC_SECRET + "'\n")
        self.install("--bin-dir", binary_directory, "--config", config, "--env-file", environment)
        original_unit = self.unit.read_bytes()
        self.source.write_text("#!/bin/sh\n# upgraded fixture\nexit 95\n")
        self.install("--start")
        self.assertEqual(self.unit.read_bytes(), original_unit)
        self.assertFalse(self.binary.exists())
        self.assertFalse(self.env_file.exists())
        self.assertEqual((binary_directory / "minicodebridge-agent").read_bytes(), self.source.read_bytes())
        self.assertEqual(config.read_text(), "original custom identity\n")

    def test_symlink_parent_and_service_unit_are_rejected(self):
        target = self.root / "outside"
        target.mkdir()
        link = self.home / "linked-bin"
        link.symlink_to(target, target_is_directory=True)
        self.install("--bin-dir", link, success=False)
        self.assertEqual(list(target.iterdir()), [])
        self.assert_no_install()
        self.unit.parent.mkdir(parents=True)
        outside = self.private_file(self.root / "outside-unit", "unrelated unit\n")
        self.unit.symlink_to(outside)
        self.install(success=False)
        self.assertEqual(outside.read_text(), "unrelated unit\n")
        self.assertFalse(self.binary.exists())
        self.assertEqual(self.commands(), [])

    def test_hardlinked_secret_is_rejected(self):
        target = self.private_file(self.root / "original-secret", "keep this file\n")
        self.env_file.parent.mkdir(parents=True)
        os.link(target, self.env_file)
        self.install(success=False)
        self.assertEqual(target.read_text(), "keep this file\n")
        self.assert_no_install()

    def test_nonprivate_credentials_are_refused_without_chmod_or_disclosure(self):
        for path in (self.config, self.env_file):
            with self.subTest(path=path):
                self.private_file(path, SYNTHETIC_SECRET)
                path.chmod(0o644)
                result = self.install(success=False)
                self.assertIn("0600", result.stderr)
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o644)
                self.assert_no_install()
                path.unlink()

    def test_writable_parent_directory_is_rejected(self):
        parent = self.home / "shared-bin"
        parent.mkdir(mode=0o777)
        parent.chmod(0o777)
        self.install("--bin-dir", parent, success=False)
        self.assertEqual(list(parent.iterdir()), [])
        self.assert_no_install()

    def test_existing_unmanaged_binary_is_not_overwritten(self):
        self.binary.parent.mkdir(parents=True)
        self.binary.write_text("user-owned existing program\n")
        self.binary.chmod(0o755)
        self.install(success=False)
        self.assertEqual(self.binary.read_text(), "user-owned existing program\n")
        self.assertFalse(self.unit.exists())
        self.assertEqual(self.commands(), [])

    def test_existing_unmanaged_unit_is_not_overwritten(self):
        self.private_file(self.unit, "[Service]\nExecStart=/bin/true\n")
        self.install(success=False)
        self.assertEqual(self.unit.read_text(), "[Service]\nExecStart=/bin/true\n")
        self.assertFalse(self.binary.exists())
        self.assertEqual(self.commands(), [])

    def test_external_binary_edit_is_preserved_on_uninstall(self):
        self.install()
        self.binary.write_text("a manually updated executable\n")
        self.install(success=False)
        self.run_script("uninstall.sh")
        self.assertEqual(self.binary.read_text(), "a manually updated executable\n")
        self.assertFalse(self.unit.exists())

    def test_keep_binary_option_preserves_installed_executable(self):
        self.install()
        self.run_script("uninstall.sh", "--keep-binary")
        self.assertEqual(self.binary.read_bytes(), self.source.read_bytes())
        self.assertFalse(self.unit.exists())

    def test_binary_directory_cannot_change_without_uninstall(self):
        self.install()
        other = self.home / "another-bin"
        self.install("--bin-dir", other, success=False)
        self.assertFalse(other.exists())
        self.assertTrue(self.binary.exists())

    def test_unsafe_path_syntax_and_overlapping_files_are_rejected(self):
        cases = [("--config", self.home / "bad\nExecStart=/bin/false"),
                 ("--env-file", self.home / "glob*.env"),
                 ("--env-file", self.home / "back\\slash.env"),
                 ("--env-file", self.home / "trailing-space.env "),
                 ("--bin-dir", self.home / 'quote"bin'),
                 ("--bin-dir", self.home / "back\\slash"),
                 ("--env-file", self.config),
                 ("--config", self.binary.parent)]
        for option, value in cases:
            with self.subTest(option=option, value=value):
                self.install(option, value, success=False)
                self.assert_no_install()

    def test_relative_xdg_configuration_home_is_rejected(self):
        self.environment["XDG_CONFIG_HOME"] = "relative-config"
        self.install(success=False)
        self.assert_no_install()

    def test_unavailable_manager_leaves_no_installation_files(self):
        self.environment["MCB_TEST_SYSTEMCTL_FAILURE"] = "show-environment"
        self.install(success=False)
        self.assertFalse(self.unit.exists())
        self.assertFalse(self.env_file.exists())
        self.assertFalse(self.binary.exists())
        self.assertEqual(self.commands(), [["--user", "show-environment"]])

    def test_failed_stop_preserves_installation_for_recovery(self):
        self.install()
        self.environment["MCB_TEST_SYSTEMCTL_FAILURE"] = "stop"
        result = self.run_script("uninstall.sh", success=False)
        self.assertIn("retained", result.stderr)
        self.assertTrue(self.unit.exists())
        self.assertTrue(self.manifest.exists())
        self.assertTrue(self.binary.exists())
        self.assertNotIn(["--user", "disable", UNIT], self.commands())

    @unittest.skipUnless(shutil.which("systemd-analyze"), "systemd-analyze is not installed")
    def test_real_systemd_parser_accepts_literal_custom_paths_and_safety_options(self):
        config = self.home / 'pairing $USER %n "quoted" \\file.json'
        environment = self.home / 'local auth $USER %n "quoted" file.env'
        self.install("--config", config, "--env-file", environment)
        runtime = self.root / "runtime"
        runtime.mkdir(mode=0o700)
        generators = self.root / "empty-generators"
        generators.mkdir(mode=0o700)
        result = subprocess.run([shutil.which("systemd-analyze"), "--user", "--generators=no", "verify", str(self.unit)],
                                env={"HOME": str(self.home), "PATH": os.defpath, "SYSTEMD_LOG_LEVEL": "debug",
                                     "XDG_RUNTIME_DIR": str(runtime), "SYSTEMD_GENERATOR_PATH": str(generators),
                                     "SYSTEMD_ENVIRONMENT_GENERATOR_PATH": str(generators)},
                                capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual([line for line in result.stderr.splitlines() if line.startswith(str(self.unit) + ":")], [])
        self.assertIn("\t\tEnvironmentFile: " + str(environment) + "\n", result.stdout)
        self.assertEqual(self.commands(), [["--user", "show-environment"], ["--user", "daemon-reload"]])


if __name__ == "__main__":
    unittest.main()

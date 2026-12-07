"""Run the production Windows field reader against small native API fixtures.

The Linux compiler does not implement WideCharToMultiByte. Its zero result
matches Windows for an empty input; nonempty decoding is deliberately tested
as a failure here. desktop_text.ml additionally covers real EDIT controls and
Unicode when compiled and executed on Windows. This is not a Windows UI test.
"""
from __future__ import annotations

import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


CLIENT = Path(__file__).resolve().parents[1]
COMPILER = os.environ.get("MINILANG_COMPILER")
CC = shutil.which("cc")

# Explicit handles select API responses without touching a real user desktop.
WIN32_TEXT_FIXTURE = r"""
#include <stdint.h>
#include <stddef.h>
int32_t GetWindowTextLengthW(uintptr_t window) {
    if (window == 1) return 0;
    if (window == 3) return 4097;
    if (window == 4) return -1;
    return 1;
}
int32_t GetWindowTextW(uintptr_t window, uint16_t *output, int32_t capacity) {
    if (capacity > 0) output[0] = 0;
    if (window == 2) return 0;
    if (window == 6) return capacity;
    if (capacity > 1) { output[0] = 'A'; output[1] = 0; }
    return 1;
}
"""


@unittest.skipUnless(sys.platform == "linux" and platform.machine().lower() in {"x86_64", "amd64"}
                     and COMPILER and CC,
                     "Set MINILANG_COMPILER on Linux x64 and provide cc to execute the native field-reader fixture")
class DesktopText(unittest.TestCase):
    def test_empty_optional_fields_and_invalid_reads(self):
        compiler = Path(COMPILER).resolve()
        stdlib = Path(os.environ.get("MINILANG_STDLIB", compiler.parent)).resolve()
        command = [sys.executable, str(compiler)] if compiler.suffix == ".py" else [str(compiler)]
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source = root / "text_fixture.c"
            source.write_text(WIN32_TEXT_FIXTURE, encoding="utf-8")
            subprocess.run([CC, "-shared", "-fPIC", "-O2", str(source), "-o", str(root / "libmcb_text_fixture.so")],
                           capture_output=True, text=True, check=True, timeout=30)
            # The compiler rejects Windows DLL declarations for a Linux target.
            # Redirect only extern library names; execute the production wrapper
            # unchanged, rather than duplicating its implementation in a test.
            shutil.copytree(CLIENT / "src", root / "src")
            module = root / "src" / "desktop" / "win32.ml"
            production = (CLIENT / "src" / "desktop" / "win32.ml").read_text(encoding="utf-8")
            module.write_text(re.sub(r'from "(?:kernel32|advapi32|user32|shell32|gdi32)\.dll"',
                                     'from "libmcb_text_fixture.so"', production), encoding="utf-8")
            binary = root / "desktop-text-tests"
            build = subprocess.run(command + [str(CLIENT / "tests" / "desktop_text.ml"), str(binary),
                                              "--target", "linux-x64", "-I", str(stdlib),
                                              "-I", str(root / "src")],
                                   capture_output=True, text=True, timeout=60)
            self.assertEqual(build.returncode, 0, build.stdout + build.stderr)
            binary.chmod(0o755)
            environment = dict(os.environ, LD_LIBRARY_PATH=str(root))
            result = subprocess.run([str(binary)], env=environment, capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertIn("Desktop text: 8 checks; 0 failures.", result.stdout)


if __name__ == "__main__":
    unittest.main()
